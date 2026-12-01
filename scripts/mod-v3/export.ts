/**
 * Mod v3 offline training export: candidate image ids and labels through the Knights image gate, in keyset batches,
 * with a per-leg audit. Read-only (one REPEATABLE READ READ ONLY transaction). Never selects a url, bytes or a prompt.
 *
 *   DATABASE_URL=<replica> pnpm exec tsx scripts/mod-v3/export.ts --out <dir>
 *     [--candidates <file.sql>]        one SELECT with an "imageId" column; default: the rating label sets
 *     [--locked-limit N]               default candidates only: newest moderator-locked images (default 50000)
 *     [--exclude-tag-ids-file <path>]  integer tag ids, one per line, kept off the repo; their images are dropped
 *     [--batch N]                      images per statement (default 10000)
 *     [--statement-timeout-ms N]       per-statement cap, set in the transaction (default 30000)
 *     [--max-batches N]                stop after N batches: a pilot, marked incomplete; the real run starts over
 *                                      in a new --out, so every row comes from one snapshot (no resume on purpose)
 *     [--print-sql]                    write <out>/batch.sql for review and exit without connecting
 *     [--control-weak-gate]            positive control: keep on sweepServable instead; writes only audit.csv, whose
 *                                      `leaked` column must then go above 0 wherever the stricter legs have instances
 *
 * Kept = an Image row AND "KnightsImageGate"."sweepServable" AND "modReviewContent" AND none of the skill-check legs
 * in RULED_SKILL_CHECK_LEGS AND no child-browsing tag AND none of the private tag ids. Each term is an existing gate
 * column, a skill-check exclusion compiled from `SKILL_CHECK_EXCLUSIONS` (the definitions the view is compiled from),
 * or a shared constant; nothing here restates the gate.
 *
 * Audit legs, each counted per image: dropped images it matches, the lowest such id (the control), and `leaked`, kept
 * images it matches. `leaked` must be 0 on every `exclusion` leg: those built from shared fragments independent of the
 * view check the database's view against this repo's definitions on real rows. `info` legs are excluded by nothing
 * here and are reported for their n.
 *
 * Outputs in <dir>: audit.csv, export.csv (candidate columns + splitKey, kept images only), meta.json, manifest.json
 * (path, sha256, rows of each output). `node scripts/mod-v3/manifest.mjs absent <dir>/manifest.json` proves deletion.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { sql } from 'kysely';
import { childBrowsingTagIds } from '@civitai/shared';
import { csamInBlockedForSql } from '@civitai/shared/csam-blocked-for';
import { csamReportListedImageIdsSql, sharedFileHeldImageSql } from '@civitai/shared/held-media';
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

/**
 * The rating label sets, one row per (image, source): `knights` (the settled, written-back verdict), `mod_confirmed`
 * (an Inquisitor review two moderators confirmed) and `mod_locked` (a level a moderator set by hand). `scanner` is the
 * site level when the Knights vote settled, before any verdict overwrote it; NULL where not recorded. `modTouched` marks
 * an image a moderator ever rated or reviewed, in any outcome: it never goes into training.
 */
export function ratingCandidatesSql(lockedLimit: number): string {
  if (!Number.isInteger(lockedLimit) || lockedLimit < 0) throw new Error('Bad --locked-limit');
  const modRated = (image: string) => `EXISTS (
          SELECT 1 FROM "ModActivity" a
          WHERE a."entityType" = 'image' AND a."entityId" = ${image}
            AND a."activity" = '${MODERATOR_RATING_ACTIVITY}' AND a."userId" IS NOT NULL
        )`;
  return `
  SELECT * FROM (
    SELECT DISTINCT ON (i."imageId") i."imageId", 'knights'::text AS source, i."resolvedValue" AS value,
      i."resolvedFromLevel"::text AS scanner,
      (EXISTS (SELECT 1 FROM "KnightsInquisitorReview" r WHERE r."imageId" = i."imageId")
        OR EXISTS (
          SELECT 1 FROM "KnightsQueueItem" o
          WHERE o."imageId" = i."imageId" AND o."status" IN ('Inquisitor', 'Ruling')
        )
        OR ${modRated('i."imageId"')}) AS "modTouched"
    FROM "KnightsQueueItem" i
    WHERE i."questionKey" = '${RATING_QUESTION}' AND i."status" = 'Resolved' AND i."appliedAt" IS NOT NULL
      AND NOT i."isHiddenCheck" AND i."resolvedValue" IS NOT NULL
    ORDER BY i."imageId", i."resolvedAt" DESC, i."id" DESC
  ) k
  UNION ALL
  SELECT * FROM (
    SELECT DISTINCT ON (r."imageId") r."imageId", 'mod_confirmed'::text, r."confirmedValue",
      qi."resolvedFromLevel"::text, true
    FROM "KnightsInquisitorReview" r
    LEFT JOIN "KnightsQueueItem" qi ON qi."id" = r."queueItemId"
    WHERE r."status" = 'confirmed' AND r."confirmedValue" IS NOT NULL
    ORDER BY r."imageId", r."closedAt" DESC NULLS LAST, r."id" DESC
  ) c
  UNION ALL
  SELECT * FROM (
    SELECT l."id", 'mod_locked'::text, l."nsfwLevel"::text, NULL::text, true
    FROM "Image" l
    WHERE l."nsfwLevelLocked"
      AND l."metadata"->>'nsfwLevelReason' IS DISTINCT FROM '${KNIGHTS_VOTE_NSFW_LEVEL_REASON}'
      AND ${modRated('l."id"')}
    ORDER BY l."id" DESC
    LIMIT ${lockedLimit}
  ) m`;
}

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

export function buildBatchSql({
  candidates,
  excludeTagIds,
  weakGate = false,
}: {
  candidates: string;
  excludeTagIds: number[];
  weakGate?: boolean;
}) {
  for (const id of [...excludeTagIds, ...childBrowsingTagIds])
    if (!Number.isInteger(id) || id < 0) throw new Error(`Bad tag id ${id}`);
  const body = candidates.trim().replace(/;\s*$/, '');
  if (body.includes(';')) throw new Error('--candidates must be a single SELECT');

  // `img` is the candidate's Image row, `p` its post: NULL columns when gone, so each leg reads false there.
  const legs: Array<[string, string]> = [
    ['no_image_row', `img."id" IS NULL`],
    ['needs_review_minor_poi', `img."needsReview" IN ('minor', 'poi')`],
    ['csam_needs_review', `img."needsReview" = 'csam'`],
    ['csam_blocked_for', csamInBlockedForSql('img."blockedFor"')],
    ['csam_listed_image', `(img."id")::text IN (${csamReportListedImageIdsSql()})`],
    ['csam_shared_file', sharedFileHeldImageSql('img')],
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
  const keptTerms = weakGate
    ? [`COALESCE(g."sweepServable", false)`]
    : [
        `COALESCE(g."sweepServable", false)`,
        `COALESCE(g."modReviewContent", false)`,
        ...RULED_SKILL_CHECK_LEGS.map((name) => `NOT j."_leg:gate:${name}"`),
        `NOT j."_leg:child_browsing_tag"`,
        `NOT j."_leg:excluded_tag"`,
      ];
  const gateTerms = keptTerms.filter((t) => t.startsWith('COALESCE'));

  const sql = `WITH candidates AS (
  SELECT * FROM (${body}
  ) b WHERE b."imageId" = ANY($1::int[])
),
judged AS MATERIALIZED (
  SELECT ids."imageId",
    img."id" IS NOT NULL AND ${gateTerms.join(' AND ')} AS "_gateKeeps",
    hashtext(COALESCE(img."pHash"::text, 'id:' || ids."imageId"::text)) & 2147483647 AS "_splitKey",
${legs
  .map(([name, predicate]) => `    COALESCE((${predicate}), false) AS "_leg:${name}"`)
  .join(',\n')}
  FROM (SELECT DISTINCT "imageId" FROM candidates) ids
  LEFT JOIN "Image" img ON img."id" = ids."imageId"
  LEFT JOIN "Post" p ON p."id" = img."postId"
  LEFT JOIN "KnightsImageGate" g ON g."imageId" = ids."imageId"
)
SELECT c.*, j.*,
  j."_gateKeeps"${
    weakGate
      ? ''
      : keptTerms
          .filter((t) => t.startsWith('NOT'))
          .map((t) => ` AND ${t}`)
          .join('')
  } AS "_kept"
FROM candidates c
JOIN judged j ON j."imageId" = c."imageId"
ORDER BY c."imageId"`;

  return {
    sql,
    legNames: legs.map(([name]) => name),
    infoLegs: new Set(legs.map(([name]) => name).filter((name) => INFO_LEGS.has(name))),
  };
}

// ---------------------------------------------------------------------------------------------------- runner

type LegTotals = { images: number; controlId: number | null; leaked: number };
type State = {
  cursorIndex: number;
  batches: number;
  snapshots: number;
  candidates: number;
  kept: number;
  gateDropped: number;
  gateControl: number | null;
  keptControl: number | null;
  exportRows: number;
  legs: Record<string, LegTotals>;
};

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

function sha256(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function main() {
  const outArg = arg('--out');
  if (!outArg) throw new Error('--out <dir> is required');
  const out = resolve(outArg);
  const weakGate = flag('--control-weak-gate');
  const candidatesFile = arg('--candidates');
  const candidates = candidatesFile
    ? readFileSync(candidatesFile, 'utf8')
    : ratingCandidatesSql(Number(arg('--locked-limit') ?? 50000));
  const { sql, legNames, infoLegs } = buildBatchSql({
    candidates,
    excludeTagIds: readTagIds(arg('--exclude-tag-ids-file')),
    weakGate,
  });
  mkdirSync(out, { recursive: true });
  if (flag('--print-sql')) {
    writeFileSync(join(out, 'batch.sql'), `${sql};\n`);
    console.log(`wrote ${join(out, 'batch.sql')} ($1 = the batch's image ids)`);
    return;
  }

  const batch = Number(arg('--batch') ?? 10000);
  const statementTimeoutMs = Number(arg('--statement-timeout-ms') ?? 30000);
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 1000)
    throw new Error('Bad --statement-timeout-ms');
  const maxBatches = Number(arg('--max-batches') ?? Infinity);
  if (!Number.isInteger(batch) || batch < 1) throw new Error('Bad --batch');
  const statePath = join(out, 'state.json');
  const exportPath = join(out, 'export.csv');
  if (flag('--resume'))
    throw new Error('--resume is not supported: start a fresh run in a new --out');
  if (existsSync(statePath)) throw new Error(`${statePath} exists: use a new --out`);

  const state: State = {
    cursorIndex: 0,
    batches: 0,
    snapshots: 0,
    candidates: 0,
    kept: 0,
    gateDropped: 0,
    gateControl: null,
    keptControl: null,
    exportRows: 0,
    legs: Object.fromEntries(legNames.map((n) => [n, { images: 0, controlId: null, leaked: 0 }])),
  };

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL (a replica) is required');
  const client = new pg.Client({ connectionString: url, application_name: 'mod-v3-export' });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('SET LOCAL jit = off');
    await client.query(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
    state.snapshots++;
    const meta = (
      await client.query(
        `SELECT md5(pg_get_viewdef('"KnightsImageGate"'::regclass, true)) AS "viewdefMd5",
           current_setting('server_version') AS "serverVersion", pg_is_in_recovery() AS replica`
      )
    ).rows[0];
    console.error(`snapshot ${state.snapshots}: ${JSON.stringify(meta)}`);

    // Every candidate id, sorted, then batches of them: a statement's cost follows its batch, not the table.
    const ids: number[] = (
      await client.query(
        `SELECT DISTINCT "imageId" FROM (${candidates.trim().replace(/;\s*$/, '')}) b ORDER BY 1`
      )
    ).rows.map((r) => Number(r.imageId));

    let header: string[] | null = null;
    for (; state.cursorIndex < ids.length && state.batches < maxBatches; state.batches++) {
      const slice = ids.slice(state.cursorIndex, state.cursorIndex + batch);
      const started = Date.now();
      const { rows, fields } = await client.query(sql, [slice]);
      const candidateCols = fields
        .map((f) => f.name)
        .filter((n) => !n.startsWith('_') && n !== 'imageId');
      if (!header) {
        header = ['imageId', ...candidateCols.filter((n) => n !== 'imageId'), 'splitKey'];
        if (!weakGate) writeFileSync(exportPath, `${header.join(',')}\n`);
      }
      let lastImage: number | null = null;
      let lines = '';
      for (const r of rows) {
        const id = Number(r.imageId);
        if (id !== lastImage) {
          lastImage = id;
          state.candidates++;
          if (r._kept) {
            state.kept++;
            if (state.keptControl === null || id < state.keptControl) state.keptControl = id;
          }
          if (!r._gateKeeps) {
            state.gateDropped++;
            if (state.gateControl === null || id < state.gateControl) state.gateControl = id;
          }
          for (const n of legNames) {
            if (!r[`_leg:${n}`]) continue;
            const leg = state.legs[n];
            if (r._kept) leg.leaked++;
            else {
              leg.images++;
              if (leg.controlId === null || id < leg.controlId) leg.controlId = id;
            }
          }
        }
        if (r._kept && !weakGate) {
          lines += `${[
            r.imageId,
            ...candidateCols.filter((n) => n !== 'imageId').map((n) => r[n]),
            r._splitKey,
          ]
            .map(csvCell)
            .join(',')}\n`;
          state.exportRows++;
        }
      }
      if (lines) appendFileSync(exportPath, lines);
      state.cursorIndex += slice.length;
      writeFileSync(statePath, JSON.stringify(state));
      console.error(
        `batch ${state.batches + 1}: ${state.cursorIndex}/${ids.length} images, ${
          Date.now() - started
        } ms`
      );
    }
    await client.query('COMMIT');

    const done = state.cursorIndex >= ids.length;
    const auditPath = join(out, 'audit.csv');
    const auditRows = [
      'leg,kind,images,control_id,leaked',
      ...legNames.map((n) => {
        const l = state.legs[n];
        return `${n},${infoLegs.has(n) ? 'info' : 'exclusion'},${l.images},${l.controlId ?? ''},${
          l.leaked
        }`;
      }),
      `gate,total,${state.gateDropped},${state.gateControl ?? ''},0`,
      `dropped,total,${state.candidates - state.kept},,0`,
      `kept,total,${state.kept},${state.keptControl ?? ''},0`,
      `candidates,total,${state.candidates},,0`,
      `complete,total,${done ? 1 : 0},,0`,
    ];
    writeFileSync(auditPath, `${auditRows.join('\n')}\n`);
    const metaPath = join(out, 'meta.json');
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          ...meta,
          done,
          weakGate,
          batches: state.batches,
          snapshots: state.snapshots,
          exportRows: state.exportRows,
        },
        null,
        2
      )
    );
    const outputs = [auditPath, metaPath, statePath, ...(weakGate ? [] : [exportPath])];
    const manifest = [
      ...outputs.map((path) => ({
        path,
        sha256: sha256(path),
        rows: readFileSync(path, 'utf8').trimEnd().split('\n').length,
      })),
      { path: out, sha256: null, rows: null },
    ];
    writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
    const leaked = legNames.filter((n) => !infoLegs.has(n) && state.legs[n].leaked > 0);
    console.log(
      JSON.stringify({ done, ...meta, kept: state.kept, candidates: state.candidates, leaked })
    );
    if (leaked.length && !weakGate) {
      console.error(`LEAK: kept images match ${leaked.join(', ')}. Do not use export.csv.`);
      process.exitCode = 2;
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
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
