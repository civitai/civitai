/**
 * Mod v3 offline training export: candidate image ids and labels through the Knights image gate, with a per-leg audit.
 * Read-only: one REPEATABLE READ READ ONLY transaction, every statement capped by `statement_timeout`. Never selects a
 * url, bytes or a prompt.
 *
 *   DATABASE_URL=<replica> pnpm exec tsx scripts/mod-v3/export.ts --out <dir>
 *     [--candidates <file.sql>]        one SELECT with an "imageId" column, read through a cursor in pages (each FETCH
 *                                      must fit the timeout, so the query must stream); default: the rating label sets
 *     [--locked-limit N]               default candidates only: moderator-locked images, most recently ruled first (default 50000)
 *     [--exclude-tag-ids-file <path>]  integer tag ids, one per line, kept off the repo; their images are dropped
 *     [--batch N]                      images per gate statement (default 10000)
 *     [--statement-timeout-ms N]       per-statement cap, set in the transaction (default 30000)
 *     [--max-batches N]                stop after N gate batches: a pilot, marked incomplete; the real run starts over
 *                                      in a new --out, so every row comes from one snapshot (no resume on purpose)
 *     [--print-sql]                    write <out>/batch.sql (the gate statement) for review and exit
 *     [--control-weak-gate]            positive control: keep on sweepServable instead; writes only audit.csv, whose
 *                                      `leaked` column must then go above 0 wherever the stricter legs have instances
 *
 * Kept = an Image row AND "KnightsImageGate"."sweepServable" AND "modReviewContent" AND none of the skill-check legs
 * in RULED_SKILL_CHECK_LEGS AND not a pHash twin of a CSAM-held image (`heldPHashTwinSql`) AND no child-browsing tag
 * AND none of the private tag ids. Each term is an existing gate
 * column, a skill-check exclusion compiled from `SKILL_CHECK_EXCLUSIONS` (the definitions the view is compiled from),
 * or a shared constant; nothing here restates the gate.
 *
 * Audit legs, each counted per image: dropped images it matches, the lowest such id (the control), and `leaked`, kept
 * images it matches. `leaked` must be 0 on every `exclusion` leg. On a leg that is itself a keep term that holds by
 * construction; on the legs built from shared fragments independently of the view it checks the database's view
 * against this repo's definitions on real rows. `info` legs are excluded by nothing here and are reported for their n.
 *
 * Outputs in <dir>: audit.csv, export.csv (candidate columns + splitKey, kept images only), meta.json, manifest.json
 * (path, sha256, rows of each output, and the directory). `node scripts/mod-v3/manifest.mjs absent` proves deletion.
 */
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { sql } from 'kysely';
import { childBrowsingTagIds } from '@civitai/shared';
import { csamInBlockedForSql } from '@civitai/shared/csam-blocked-for';
import {
  csamReportListedImageIdsSql,
  heldPHashTwinSql,
  sharedFileHeldImageSql,
} from '@civitai/shared/held-media';
import { KNIGHTS_VOTE_NSFW_LEVEL_REASON } from '@civitai/shared/new-order';
import { moderatorWithheldSql } from '@civitai/shared/retracted-media-tier';
import { inlineSql, offlineDb } from '../../apps/knights/src/lib/server/offline-sql';
import {
  gateExclusions,
  LIFTING_EXCLUSIONS,
  SKILL_CHECK_EXCLUSIONS,
} from '../../apps/knights/src/lib/server/skill-check/exclusions';

const RATING_QUESTION = 'knights.image.nsfwLevel';
/** The moderator rating activity (apps/knights trials/harvest.service.ts `MODERATOR_RULING_ACTIVITY`). */
const MODERATOR_RATING_ACTIVITY = 'setNsfwLevel';
/** Skill-check legs `sweepServable` lacks that the ruling adds (CSAM signals, report-listed urls, minors). */
const RULED_SKILL_CHECK_LEGS = [
  'csam-signal',
  'reported-image',
  'minor-signal',
  'minor-or-poi-model',
];
for (const name of RULED_SKILL_CHECK_LEGS)
  if (!SKILL_CHECK_EXCLUSIONS.some((e) => e.name === name))
    throw new Error(`No skill-check exclusion ${name}`);
/** Legs reported for n only: the ruling does not exclude on them, so a kept image may match. */
const INFO_LEGS = new Set(['gate:prompt-flag', 'gate:uploader-banned-or-muted', 'not_servable']);
/** Primary-key span one paging statement reads: bounded work per statement whatever the filter's selectivity. */
const ID_WINDOW = 200_000;

type Row = Record<string, unknown> & { imageId: number };
type Query = (text: string, values?: unknown[]) => Promise<pg.QueryResult>;

/** The lasting skill-check exclusions exactly as "KnightsImageGate" compiles them, as SQL over `img` and `p`. */
function skillCheckLegs(): Array<[string, string]> {
  const names = SKILL_CHECK_EXCLUSIONS.filter(({ name }) => !LIFTING_EXCLUSIONS.has(name)).map(
    ({ name }) => name
  );
  const clauses = gateExclusions(true);
  if (names.length !== clauses.length)
    throw new Error('gateExclusions(true) and its names disagree');
  return names.map((name, i) => {
    const text = inlineSql(
      offlineDb()
        .selectFrom('Image as img')
        .innerJoin('Post as p', 'p.id', 'img.postId')
        .select((eb) => sql<boolean>`${clauses[i](eb)}`.as('leg'))
        .compile()
    );
    const match = /^select ([\s\S]*) as "leg" from "Image" as "img"/.exec(text);
    if (!match) throw new Error(`Could not compile exclusion ${name}`);
    // A NULL clause reads as excluded, as the view reads a NULL pass condition as false.
    return [`gate:${name}`, `NOT COALESCE((${match[1]}), false)`];
  });
}

const tagExistsSql = (ids: number[]) =>
  ids.length
    ? `EXISTS (SELECT 1 FROM "TagsOnImageDetails" t WHERE t."imageId" = img."id" AND NOT t."disabled"
        AND t."tagId" IN (${ids.join(', ')}))`
    : 'false';

const modRatedSql = (image: string) => `EXISTS (
      SELECT 1 FROM "ModActivity" a
      WHERE a."entityType" = 'image' AND a."entityId" = ${image}
        AND a."activity" = '${MODERATOR_RATING_ACTIVITY}' AND a."userId" IS NOT NULL
    )`;

/** The gate statement: one row per image id in $1, with its keep decision, split key and every audit leg. */
export function buildGateSql({
  excludeTagIds,
  weakGate = false,
}: {
  excludeTagIds: number[];
  weakGate?: boolean;
}) {
  for (const id of [...excludeTagIds, ...childBrowsingTagIds])
    if (!Number.isInteger(id) || id < 0) throw new Error(`Bad tag id ${id}`);

  // `img` is the candidate's Image row, `p` its post: NULL columns when gone, so each leg reads false there.
  const legs: Array<[string, string]> = [
    ['no_image_row', `img."id" IS NULL`],
    ['needs_review_minor_poi', `img."needsReview" IN ('minor', 'poi')`],
    ['csam_needs_review', `img."needsReview" = 'csam'`],
    ['csam_blocked_for', csamInBlockedForSql('img."blockedFor"')],
    ['csam_listed_image', `(img."id")::text IN (${csamReportListedImageIdsSql()})`],
    ['csam_shared_file', sharedFileHeldImageSql('img')],
    // Any image whose pHash a CSAM-held image carries, on any url: the Moderation Lead's "CSAM out entirely".
    ['csam_phash_twin', heldPHashTwinSql('img')],
    ['person_flags', `img."minor" OR img."poi" OR img."acceptableMinor"`],
    ...skillCheckLegs(),
    ['not_servable', `img."id" IS NOT NULL AND NOT COALESCE(g."servable", false)`],
    ['moderator_withheld', moderatorWithheldSql('img', { csamReview: false })],
    ['child_browsing_tag', tagExistsSql(childBrowsingTagIds)],
    // The gate drops every review state, not only the ruled ones: this is the n that costs.
    ['needs_review_other', `img."needsReview" NOT IN ('minor', 'poi', 'csam')`],
    ['excluded_tag', tagExistsSql(excludeTagIds)],
  ];

  // The Moderation Lead's ruling: the gate's content column, the moderator-withheld column, and the skill-check legs
  // sweepServable lacks, each compiled from the definition the view itself is compiled from.
  const gateTerms = weakGate
    ? [`COALESCE(g."sweepServable", false)`]
    : [`COALESCE(g."sweepServable", false)`, `COALESCE(g."modReviewContent", false)`];
  const legTerms = weakGate
    ? []
    : [
        ...RULED_SKILL_CHECK_LEGS.map((name) => `gate:${name}`),
        'csam_phash_twin',
        'child_browsing_tag',
        'excluded_tag',
      ];

  const text = `WITH judged AS MATERIALIZED (
  SELECT ids."imageId",
    img."id" IS NOT NULL AND ${gateTerms.join(' AND ')} AS "_gateKeeps",
    -- contentHash as label_store.text_hash(url) computes it; the url never leaves the statement.
    hashtext(COALESCE(img."pHash"::text, encode(sha256(convert_to(img."url", 'UTF8')), 'hex'),
      'id:' || ids."imageId"::text)) & 2147483647 AS "_splitKey",
    (EXISTS (SELECT 1 FROM "KnightsInquisitorReview" r WHERE r."imageId" = ids."imageId")
      OR EXISTS (
        SELECT 1 FROM "KnightsQueueItem" o
        WHERE o."imageId" = ids."imageId" AND o."status" IN ('Inquisitor', 'Ruling')
      )
      OR ${modRatedSql('ids."imageId"')}) AS "_modTouched",
${legs
  .map(([name, predicate]) => `    COALESCE((${predicate}), false) AS "_leg:${name}"`)
  .join(',\n')}
  FROM (SELECT DISTINCT unnest($1::int[]) AS "imageId") ids
  LEFT JOIN "Image" img ON img."id" = ids."imageId"
  LEFT JOIN "Post" p ON p."id" = img."postId"
  LEFT JOIN "KnightsImageGate" g ON g."imageId" = ids."imageId"
)
SELECT j.*, j."_gateKeeps"${legTerms.map((n) => ` AND NOT j."_leg:${n}"`).join('')} AS "_kept"
FROM judged j
ORDER BY j."imageId"`;

  return {
    text,
    legNames: legs.map(([name]) => name),
    infoLegs: new Set(legs.map(([name]) => name).filter((name) => INFO_LEGS.has(name))),
  };
}

/** Rows of `select(lo, hi)` over consecutive primary-key windows (lo, hi] of `table`, oldest first. */
async function byIdWindows(
  query: Query,
  table: string,
  select: (lo: number, hi: number) => string
) {
  const { rows } = await query(`SELECT min(id) AS lo, max(id) AS hi FROM "${table}"`);
  const [lo, hi] = [Number(rows[0].lo ?? 0), Number(rows[0].hi ?? -1)];
  const out: Record<string, unknown>[] = [];
  for (let start = lo - 1; start < hi; start += ID_WINDOW)
    for (const row of (await query(select(start, start + ID_WINDOW))).rows) out.push(row);
  return out;
}

/**
 * The rating label sets, one row per (image, source): `knights` (the latest settled, written-back verdict),
 * `mod_confirmed` (the latest Inquisitor review two moderators confirmed) and `mod_locked` (a level a moderator set by
 * hand, newest `lockedLimit` images by rating activity). `scanner` is the site level when the Knights vote settled,
 * before any verdict overwrote it; NULL where not recorded. Read in bounded statements and joined here.
 */
async function ratingCandidates(query: Query, lockedLimit: number, batch: number): Promise<Row[]> {
  if (!Number.isInteger(lockedLimit) || lockedLimit < 0) throw new Error('Bad --locked-limit');
  const latest = new Map<string, { at: string; id: number; row: Row }>();
  const keep = (row: Row, at: string, id: number) => {
    const key = `${row.source}:${row.imageId}`;
    const seen = latest.get(key);
    if (!seen || at > seen.at || (at === seen.at && id > seen.id)) latest.set(key, { at, id, row });
  };

  for (const r of await byIdWindows(
    query,
    'KnightsQueueItem',
    (lo, hi) => `SELECT i."id", i."imageId", i."resolvedValue", i."resolvedFromLevel",
        to_char(i."resolvedAt", 'YYYYMMDDHH24MISSUS') AS at
      FROM "KnightsQueueItem" i
      WHERE i."id" > ${lo} AND i."id" <= ${hi} AND i."questionKey" = '${RATING_QUESTION}'
        AND i."status" = 'Resolved' AND i."appliedAt" IS NOT NULL AND NOT i."isHiddenCheck"
        AND i."resolvedValue" IS NOT NULL AND i."resolvedAt" IS NOT NULL`
  ))
    keep(
      {
        imageId: Number(r.imageId),
        source: 'knights',
        value: r.resolvedValue,
        scanner: r.resolvedFromLevel,
      },
      String(r.at),
      Number(r.id)
    );

  for (const r of await byIdWindows(
    query,
    'KnightsInquisitorReview',
    (lo, hi) => `SELECT r."id", r."imageId", r."confirmedValue", qi."resolvedFromLevel",
        COALESCE(to_char(r."closedAt", 'YYYYMMDDHH24MISSUS'), '') AS at
      FROM "KnightsInquisitorReview" r
      LEFT JOIN "KnightsQueueItem" qi ON qi."id" = r."queueItemId"
      WHERE r."id" > ${lo} AND r."id" <= ${hi} AND r."status" = 'confirmed' AND r."confirmedValue" IS NOT NULL`
  ))
    keep(
      {
        imageId: Number(r.imageId),
        source: 'mod_confirmed',
        value: r.confirmedValue,
        scanner: r.resolvedFromLevel,
      },
      String(r.at),
      Number(r.id)
    );

  return [...latest.values()]
    .map(({ row }) => row)
    .concat(await lockedRows(query, lockedLimit, batch));
}

/** Moderator-locked images, newest rating activity first, until `limit` pass the lock check. */
async function lockedRows(query: Query, limit: number, batch: number): Promise<Row[]> {
  const locked = new Map<number, Row>();
  const checked = new Set<number>();
  if (limit === 0) return [];
  const { rows } = await query(`SELECT min(id) AS lo, max(id) AS hi FROM "ModActivity"`);
  const [lo, hi] = [Number(rows[0].lo ?? 0), Number(rows[0].hi ?? -1)];
  for (let top = hi; top >= lo && locked.size < limit; top -= ID_WINDOW) {
    const window = await query(
      `SELECT a."entityId" AS id, max(a."id") AS last FROM "ModActivity" a
        WHERE a."id" > ${top - ID_WINDOW} AND a."id" <= ${top} AND a."entityType" = 'image'
          AND a."activity" = '${MODERATOR_RATING_ACTIVITY}' AND a."userId" IS NOT NULL
        GROUP BY a."entityId" ORDER BY last DESC`
    );
    const ids = window.rows.map((r) => Number(r.id)).filter((id) => !checked.has(id));
    for (let i = 0; i < ids.length && locked.size < limit; i += batch) {
      const slice = ids.slice(i, i + batch);
      slice.forEach((id) => checked.add(id));
      const pass = await query(
        `SELECT l."id", l."nsfwLevel" FROM "Image" l
          WHERE l."id" = ANY($1::int[]) AND l."nsfwLevelLocked"
            AND l."metadata"->>'nsfwLevelReason' IS DISTINCT FROM '${KNIGHTS_VOTE_NSFW_LEVEL_REASON}'`,
        [slice]
      );
      const passing = new Set(pass.rows.map((r) => Number(r.id)));
      const level = new Map(pass.rows.map((r) => [Number(r.id), r.nsfwLevel]));
      // Keep activity order (newest first) so the limit takes the newest.
      for (const id of slice) {
        if (locked.size >= limit) break;
        if (passing.has(id))
          locked.set(id, {
            imageId: id,
            source: 'mod_locked',
            value: String(level.get(id)),
            scanner: null,
          });
      }
    }
  }
  return [...locked.values()];
}

/** A custom candidates SELECT, read through a cursor so each FETCH is its own capped statement. */
async function customCandidates(query: Query, file: string, page: number): Promise<Row[]> {
  const body = readFileSync(file, 'utf8').trim().replace(/;\s*$/, '');
  if (body.includes(';')) throw new Error('--candidates must be a single SELECT');
  await query(`DECLARE mod_v3_candidates NO SCROLL CURSOR FOR ${body}`);
  const rows: Row[] = [];
  for (;;) {
    const { rows: got } = await query(`FETCH ${page} FROM mod_v3_candidates`);
    for (const r of got) {
      const imageId = Number(r.imageId);
      if (!Number.isInteger(imageId) || imageId <= 0)
        throw new Error('--candidates must return a positive "imageId"');
      rows.push({ ...r, imageId });
    }
    if (got.length < page) break;
  }
  await query('CLOSE mod_v3_candidates');
  return rows;
}

// ---------------------------------------------------------------------------------------------------- runner

type LegTotals = { images: number; controlId: number | null; leaked: number };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}
const flag = (name: string) => process.argv.includes(name);

function readTagIds(path: string | undefined): number[] {
  if (!path) return [];
  const ids = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const id of ids) if (!/^[0-9]{1,10}$/.test(id)) throw new Error(`Not a tag id: ${id}`);
  return ids.map(Number);
}

const csvCell = (v: unknown) => {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString() : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

async function main() {
  const outArg = arg('--out');
  if (!outArg) throw new Error('--out <dir> is required');
  const out = resolve(outArg);
  const weakGate = flag('--control-weak-gate');
  const candidatesFile = arg('--candidates');
  const {
    text: gateSql,
    legNames,
    infoLegs,
  } = buildGateSql({
    excludeTagIds: readTagIds(arg('--exclude-tag-ids-file')),
    weakGate,
  });
  mkdirSync(out, { recursive: true });
  if (flag('--print-sql')) {
    writeFileSync(join(out, 'batch.sql'), `${gateSql};\n`);
    console.log(`wrote ${join(out, 'batch.sql')} ($1 = the batch's image ids)`);
    return;
  }

  const batch = Number(arg('--batch') ?? 10000);
  const statementTimeoutMs = Number(arg('--statement-timeout-ms') ?? 30000);
  const maxBatches = Number(arg('--max-batches') ?? Infinity);
  if (!Number.isInteger(batch) || batch < 1) throw new Error('Bad --batch');
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 1000)
    throw new Error('Bad --statement-timeout-ms');
  if (flag('--resume'))
    throw new Error('--resume is not supported: start a fresh run in a new --out');
  const exportPath = join(out, 'export.csv');
  // Rows land here and are renamed only once the run finishes; a failed run leaves no export behind.
  const partialPath = join(out, 'export.csv.partial');
  const auditPath = join(out, 'audit.csv');
  if (existsSync(auditPath) || existsSync(exportPath) || existsSync(partialPath))
    throw new Error(`${out} already holds a run: use a new --out`);

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL (a replica) is required');
  const client = new pg.Client({ connectionString: url, application_name: 'mod-v3-export' });
  await client.connect();
  const query: Query = async (text, values) => {
    const started = Date.now();
    const result = await client.query(text, values);
    if (Date.now() - started > statementTimeoutMs / 2)
      console.error(
        `slow statement: ${Date.now() - started} ms: ${text.slice(0, 80).replace(/\s+/g, ' ')}`
      );
    return result;
  };
  try {
    await query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await query('SET LOCAL jit = off');
    await query(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
    const meta = (
      await query(
        `SELECT md5(pg_get_viewdef('"KnightsImageGate"'::regclass, true)) AS "viewdefMd5",
           current_setting('server_version') AS "serverVersion", pg_is_in_recovery() AS replica,
           current_setting('statement_timeout') AS "statementTimeout"`
      )
    ).rows[0];
    console.error(`snapshot: ${JSON.stringify(meta)}`);

    const started = Date.now();
    const candidates = candidatesFile
      ? await customCandidates(query, candidatesFile, batch)
      : await ratingCandidates(query, Number(arg('--locked-limit') ?? 50000), batch);
    const byImage = new Map<number, Row[]>();
    for (const row of candidates) {
      const rows = byImage.get(row.imageId);
      if (rows) rows.push(row);
      else byImage.set(row.imageId, [row]);
    }
    const ids = [...byImage.keys()].sort((a, b) => a - b);
    console.error(
      `candidates: ${candidates.length} rows, ${ids.length} images, ${Date.now() - started} ms`
    );

    const candidateCols = [
      ...new Set(candidates.flatMap((r) => Object.keys(r)).filter((k) => k !== 'imageId')),
    ];
    for (const reserved of ['modTouched', 'splitKey'])
      if (candidateCols.includes(reserved))
        throw new Error(`--candidates must not return "${reserved}"`);
    const header = ['imageId', ...candidateCols, 'modTouched', 'splitKey'];
    if (!weakGate) writeFileSync(partialPath, `${header.join(',')}\n`);

    const legs: Record<string, LegTotals> = Object.fromEntries(
      legNames.map((n) => [n, { images: 0, controlId: null, leaked: 0 }])
    );
    let [judgedImages, kept, gateDropped, exportRows, batches] = [0, 0, 0, 0, 0];
    let [keptControl, gateControl] = [null as number | null, null as number | null];
    const minOf = (a: number | null, b: number) => (a === null || b < a ? b : a);

    for (let cursor = 0; cursor < ids.length && batches < maxBatches; cursor += batch, batches++) {
      const slice = ids.slice(cursor, cursor + batch);
      const t = Date.now();
      const { rows } = await query(gateSql, [slice]);
      if (rows.length !== slice.length)
        throw new Error(`gate returned ${rows.length} rows for ${slice.length} ids`);
      let lines = '';
      for (const j of rows) {
        const id = Number(j.imageId);
        judgedImages++;
        if (j._kept) [kept, keptControl] = [kept + 1, minOf(keptControl, id)];
        if (!j._gateKeeps) [gateDropped, gateControl] = [gateDropped + 1, minOf(gateControl, id)];
        for (const n of legNames) {
          if (!j[`_leg:${n}`]) continue;
          if (j._kept) legs[n].leaked++;
          else
            [legs[n].images, legs[n].controlId] = [
              legs[n].images + 1,
              minOf(legs[n].controlId, id),
            ];
        }
        if (!j._kept || weakGate) continue;
        for (const row of byImage.get(id) ?? []) {
          const modTouched =
            row.source === 'mod_confirmed' || row.source === 'mod_locked' || j._modTouched;
          lines += `${[id, ...candidateCols.map((c) => row[c]), modTouched, j._splitKey]
            .map(csvCell)
            .join(',')}\n`;
          exportRows++;
        }
      }
      if (lines) appendFileSync(partialPath, lines);
      console.error(
        `batch ${batches + 1}: ${Math.min(cursor + batch, ids.length)}/${ids.length} images, ${
          Date.now() - t
        } ms`
      );
    }
    await query('COMMIT');

    const done = judgedImages === ids.length;
    const auditRows = [
      'leg,kind,images,control_id,leaked',
      ...legNames.map(
        (n) =>
          `${n},${infoLegs.has(n) ? 'info' : 'exclusion'},${legs[n].images},${
            legs[n].controlId ?? ''
          },${legs[n].leaked}`
      ),
      `gate,total,${gateDropped},${gateControl ?? ''},0`,
      `dropped,total,${judgedImages - kept},,0`,
      `kept,total,${kept},${keptControl ?? ''},0`,
      `candidates,total,${judgedImages},,0`,
      `complete,total,${done ? 1 : 0},,0`,
    ];
    writeFileSync(auditPath, `${auditRows.join('\n')}\n`);
    const metaPath = join(out, 'meta.json');
    writeFileSync(
      metaPath,
      JSON.stringify(
        { ...meta, done, weakGate, batches, candidateImages: ids.length, exportRows },
        null,
        2
      )
    );
    if (!weakGate) renameSync(partialPath, exportPath);
    const outputs = [auditPath, metaPath, ...(weakGate ? [] : [exportPath])];
    writeFileSync(
      join(out, 'manifest.json'),
      JSON.stringify(
        [
          ...outputs.map((path) => ({
            path,
            sha256: sha256(path),
            rows: readFileSync(path, 'utf8').trimEnd().split('\n').length,
          })),
          { path: out, sha256: null, rows: null },
        ],
        null,
        2
      )
    );
    const leaked = legNames.filter((n) => !infoLegs.has(n) && legs[n].leaked > 0);
    console.log(JSON.stringify({ done, ...meta, kept, candidates: judgedImages, leaked }));
    if (leaked.length && !weakGate) {
      console.error(`LEAK: kept images match ${leaked.join(', ')}. Do not use export.csv.`);
      process.exitCode = 2;
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    rmSync(partialPath, { force: true });
    throw error;
  } finally {
    await client.end();
  }
}

if (process.argv[1]?.endsWith('export.ts')) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
