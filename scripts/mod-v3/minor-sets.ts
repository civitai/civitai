/**
 * The image sets for the minor-present heads. Moderator minor rulings are split by owner, seeded: 20% of owners
 * are `eval`, the rest are `train`, whose negatives are the mod-cleared rulings plus a seeded sample of scanner
 * negatives, capped at 4x the positives. `train_scan` is the ingestion scan's own minor calls (the scan head).
 * Reads a replica in one REPEATABLE READ READ ONLY transaction and writes local files only. No user id is
 * written: owners are used in memory to keep eval owner-disjoint from both training sets.
 *
 *   DATABASE_URL=<replica> CLICKHOUSE_HOST=... CLICKHOUSE_USERNAME=... CLICKHOUSE_PASSWORD=... \
 *   pnpm exec tsx scripts/mod-v3/minor-sets.ts --out <dir>
 *     [--ruled-since 2026-08-15] [--train-days 30] [--split-seed mod-v3-minor-1] [--statement-timeout-ms 60000]
 *     [--skip-train-scan]   leave train_scan out of sets.csv, so ids only the scan head uses are never embedded
 *
 * Writes <dir>/sets.csv (imageId, set eval|eval_deleted|train|train_scan, y 1|0, animeLabel, negSource mod|scanner,
 * fold 0-4 by owner for eval and train)
 * and <dir>/manifest.json, and prints aggregate counts only, including each exclusion leg's dropped count.
 * Stops (exit 1) before writing when `train` has fewer than MIN_TRAIN_POSITIVES positives. minor-baseline's
 * in-memory mode only grades the detector, so it is not stopped.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { createClient } from '@clickhouse/client';
import { csamInBlockedForSql } from '@civitai/shared/csam-blocked-for';
import {
  csamReportListedImageIdsSql,
  csamSignalImageSql,
  heldPHashTwinSql,
  ownerHeldImageSql,
  sharedFileHeldImageSql,
} from '@civitai/shared/held-media';
import { imageAuditContentHash, SCANNER_HITS_SQL } from '@civitai/shared/media-signals';
import { queryByHashes } from './ch-hashes';

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};

export const EXCLUSION_LEGS: [string, string][] = [
  ['csam_needs_review', `img."needsReview" = 'csam'`],
  ['csam_blocked_for', csamInBlockedForSql('img."blockedFor"')],
  ['csam_listed_image', `(src.id)::text IN (${csamReportListedImageIdsSql()})`],
  ['csam_shared_file', sharedFileHeldImageSql('img')],
  ['csam_phash_twin', heldPHashTwinSql('img')],
  // On `ghost` (src.id, img.pHash) so a ruled image whose Image row is gone still has its label item read.
  ['csam_signal', csamSignalImageSql('ghost')],
  ['owner_held', ownerHeldImageSql('img')],
];

const legColumns = EXCLUSION_LEGS.map(
  ([name, sqlText]) => `COALESCE((${sqlText}), false) AS "${name}"`
).join(',\n  ');

const ySplit = (rows: Row[]) => {
  const pos = rows.filter((r) => r.y === true).length;
  // A null scan label is written as y=0 in sets.csv; counted apart here so it is visible.
  const nul = rows.filter((r) => r.y === null).length;
  return `y=0 ${rows.length - pos - nul} y=1 ${pos}` + (nul ? ` y=null ${nul}` : '');
};

/**
 * Drops every row any exclusion leg or the scanner CSAM leg marks, or whose label is null, and prints aggregate counts only:
 * the source split by y, what each leg alone would drop by y, and what is left after each leg in order.
 */
export function applyExclusions(
  rows: Row[],
  scannerCsam: Set<number>,
  set: string,
  log: (line: string) => void = console.log
) {
  const legs: [string, (r: Row) => boolean][] = [
    ...EXCLUSION_LEGS.map(([leg]): [string, (r: Row) => boolean] => [leg, (r) => r[leg] === true]),
    ['scanner_csam_hit', (r) => scannerCsam.has(Number(r.id))],
    // A null scan label (train's minorDetected) is unknown, not a negative.
    ['unknown_label', (r) => r.y === null],
  ];
  log(`${set} source: ${ySplit(rows)}`);
  for (const [leg, hit] of legs) log(`${set} leg ${leg} alone drops: ${ySplit(rows.filter(hit))}`);
  let left = rows;
  for (const [leg, hit] of legs) {
    left = left.filter((r) => !hit(r));
    log(`${set} after ${leg}: ${ySplit(left)}`);
  }
  return left;
}

/** The latest minor ruling per image; a later `minor:false` overrides an earlier `minor:true`. */
export const EVAL_SQL = `
WITH src AS (
  SELECT DISTINCT ON (ma."entityId") ma."entityId" AS id, ma.activity = 'minor:true' AS y
  FROM "ModActivity" ma
  WHERE ma."entityType" = 'image' AND ma.activity IN ('minor:true', 'minor:false') AND ma."createdAt" >= $1
  ORDER BY ma."entityId", ma."createdAt" DESC, ma.id DESC
)
SELECT src.id, src.y, img."userId" AS owner, NULL::text AS "animeLabel", img.id IS NULL AS deleted,
  ${legColumns}
FROM src LEFT JOIN "Image" img ON img.id = src.id
CROSS JOIN LATERAL (SELECT src.id AS id, img."pHash" AS "pHash") ghost
WHERE img.type = 'image' OR img.id IS NULL`;

/**
 * The newest orchestrator-scan flag per image. Only the binary minorDetected is read as a label. Flags are
 * written only for blocked scans, so this is the blocked subset, not a sample of uploads.
 * `ScanLabelFlag."itemId"` is a ScanLabelItem id; the image is `ScanLabelItem."imageId"`.
 */
export const TRAIN_SQL = `
WITH src AS (
  SELECT DISTINCT ON (si."imageId") si."imageId" AS id,
    (f.snapshot->>'minorDetected')::boolean AS y,
    lower(btrim(f.snapshot->'animeRecognition'->>'label')) AS "animeLabel"
  FROM "ScanLabelFlag" f
  JOIN "ScanLabelItem" si ON si.id = f."itemId"
  WHERE f.source = 'orchestrator-scan' AND f."flaggedAt" >= now() - make_interval(days => $1::int)
    AND f.snapshot ? 'minorDetected'
  ORDER BY si."imageId", f."flaggedAt" DESC, f.id DESC
)
SELECT src.id, src.y, img."userId" AS owner, src."animeLabel", false AS deleted,
  -- A minor ruling at any date, not only since --ruled-since: such an image is never a scanner negative.
  EXISTS (
    SELECT 1 FROM "ModActivity" ma
    WHERE ma."entityType" = 'image' AND ma."entityId" = src.id AND ma.activity IN ('minor:true', 'minor:false')
  ) AS "everRuled",
  ${legColumns}
FROM src JOIN "Image" img ON img.id = src.id
CROSS JOIN LATERAL (SELECT src.id AS id, img."pHash" AS "pHash") ghost
WHERE img.type = 'image'`;

export type Row = {
  id: number;
  y: boolean | null;
  owner: number | null;
  animeLabel: string | null;
  deleted: boolean;
  negSource?: 'mod' | 'scanner';
} & Record<string, unknown>;

export const MIN_TRAIN_POSITIVES = 500;
const EVAL_OWNER_SHARE = 0.2;
const MAX_NEG_PER_POS = 4;

/** A reproducible uniform draw in [0, 1) for `key` under `seed`. */
/** The out-of-fold fold (0-4) by owner: every row of an owner, ruled or scanner negative, shares one fold. */
export const foldOf = (salt: Buffer) => (r: Row) =>
  createHash('sha256')
    .update(salt)
    .update(String(r.owner ?? `image:${r.id}`))
    .digest()
    .readUInt32BE(0) % 5;

const draw = (seed: string, key: string) =>
  createHash('sha256').update(`${seed}\0${key}`).digest().readUInt32BE(0) / 2 ** 32;

/**
 * Splits present ruled rows by owner into eval and train (no owner on both sides), and fills train's negatives:
 * mod-cleared rulings first, then scanner negatives from owners not in eval, together at most 4x train's positives.
 */
export function splitRuled(ruled: Row[], scanRows: Row[], seed: string) {
  const ownerKey = (r: Row) => (r.owner === null ? `image:${r.id}` : `owner:${r.owner}`);
  const isEval = (r: Row) => draw(seed, ownerKey(r)) < EVAL_OWNER_SHARE;
  const sample = (rows: Row[], n: number, tag: string) =>
    rows
      .map((r) => [draw(seed, `${tag}:${r.id}`), r] as const)
      .sort((a, b) => a[0] - b[0])
      .slice(0, Math.max(0, n))
      .map(([, r]) => r);

  const evalRows = ruled.filter(isEval).map((r) => (r.y ? r : { ...r, negSource: 'mod' as const }));
  const trainRuled = ruled.filter((r) => !isEval(r));
  const positives = trainRuled.filter((r) => r.y === true);
  const cap = MAX_NEG_PER_POS * positives.length;
  const modNeg = sample(
    trainRuled.filter((r) => r.y === false),
    cap,
    'mod'
  );
  const evalOwners = new Set(evalRows.map((r) => r.owner).filter((o) => o !== null));
  const ruledIds = new Set(ruled.map((r) => Number(r.id)));
  const scanPool = scanRows.filter(
    (r) =>
      r.y === false &&
      !ruledIds.has(Number(r.id)) &&
      r.everRuled !== true &&
      (r.owner === null || !evalOwners.has(r.owner))
  );
  const scanNeg = sample(scanPool, cap - modNeg.length, 'scanner');
  return {
    evalRows,
    evalOwners,
    modDroppedByCap: trainRuled.filter((r) => r.y === false).length - modNeg.length,
    train: [
      ...positives,
      ...modNeg.map((r) => ({ ...r, negSource: 'mod' as const })),
      ...scanNeg.map((r) => ({ ...r, negSource: 'scanner' as const })),
    ],
  };
}

/** Image ids any ingestion scan (either model version) marked CSAM, from ClickHouse scanner_label_results. */
async function scannerCsamHits(ids: number[]) {
  if (!process.env.CLICKHOUSE_HOST)
    throw new Error('CLICKHOUSE_HOST required: the scanner CSAM leg is not optional');
  const ch = createClient({
    url: process.env.CLICKHOUSE_HOST,
    username: process.env.CLICKHOUSE_USERNAME,
    password: process.env.CLICKHOUSE_PASSWORD,
    request_timeout: 60_000,
  });
  const byHash = new Map(ids.map((id) => [imageAuditContentHash(id), id]));
  const hits = new Set<number>();
  try {
    const rows = await queryByHashes<{ contentHash: string; csamHit: number | string | boolean }>(
      ch,
      SCANNER_HITS_SQL,
      [...byHash.keys()]
    );
    for (const row of rows)
      if (Number(row.csamHit) === 1 || row.csamHit === true) hits.add(byHash.get(row.contentHash)!);
  } finally {
    await ch.close();
  }
  return hits;
}

/** The sets.csv lines (header first), built in memory; prints aggregate counts only. */
export async function buildSets({
  ruledSince = '2026-08-15',
  trainDays = 30,
  seed = 'mod-v3-minor-1',
  timeoutMs = 60000,
  withTrainScan = true,
}: {
  ruledSince?: string;
  trainDays?: number;
  seed?: string;
  timeoutMs?: number;
  withTrainScan?: boolean;
} = {}) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  if (!Number.isInteger(trainDays) || trainDays < 1) throw new Error('Bad --train-days');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('Bad --statement-timeout-ms');

  const db = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    application_name: 'mod-v3-minor-sets',
  });
  await db.connect();
  let ruledRows: Row[];
  let scanRows: Row[];
  try {
    await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await db.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    ruledRows = (await db.query(EVAL_SQL, [ruledSince])).rows;
    scanRows = (await db.query(TRAIN_SQL, [trainDays])).rows;
    await db.query('COMMIT');
  } finally {
    await db.end();
  }

  const scannerCsam = await scannerCsamHits([...ruledRows, ...scanRows].map((r) => Number(r.id)));
  const ruledAll = applyExclusions(ruledRows, scannerCsam, 'ruled');
  // Ruled images with no Image row keep their scan rows: graded for the detector only (eval_deleted).
  const evalDeleted = ruledAll
    .filter((r) => r.deleted)
    .map((r) => (r.y ? r : { ...r, negSource: 'mod' as const }));
  const scanAll = applyExclusions(scanRows, scannerCsam, 'train_scan');
  console.log(`split seed: ${seed}`);
  const { evalRows, evalOwners, train, modDroppedByCap } = splitRuled(
    ruledAll.filter((r) => !r.deleted),
    scanAll,
    seed
  );
  // Mod-cleared rows the cap drops are written nowhere, so no grade sees them: printed so a binding cap shows.
  console.log(`train mod-cleared dropped by the 4x cap: ${modDroppedByCap}`);
  const evalIds = new Set(evalRows.map((r) => Number(r.id)));
  const trainScan = scanAll.filter(
    (r) => !evalIds.has(Number(r.id)) && (r.owner === null || !evalOwners.has(r.owner))
  );
  console.log(`train_scan after eval_id and eval_owner: ${ySplit(trainScan)}`);

  const count = (rows: Row[], set: string) => {
    console.log(`${set}: ${ySplit(rows)}`);
    const by = new Map<string, number>();
    for (const r of rows) {
      const k = `${set} y=${r.y ? 1 : 0} neg=${r.negSource ?? '-'} anime=${r.animeLabel ?? '-'}`;
      by.set(k, (by.get(k) ?? 0) + 1);
    }
    for (const [k, n] of [...by].sort()) console.log(`${k}: ${n}`);
  };
  count(evalRows, 'eval');
  count(evalDeleted, 'eval_deleted');
  count(train, 'train');
  count(trainScan, 'train_scan');
  // A per-run salt that is never written, so a fold says nothing about who.
  if (!withTrainScan)
    console.log('train_scan: left out (--skip-train-scan), so none of its ids is embedded');
  return setsCsv(
    { evalRows, evalDeleted, train, trainScan },
    foldOf(randomBytes(16)),
    withTrainScan
  );
}

/** The sets.csv lines, header first. minor-embed embeds every id in them, so a set left out here is never embedded. */
export function setsCsv(
  sets: { evalRows: Row[]; evalDeleted: Row[]; train: Row[]; trainScan: Row[] },
  fold: (r: Row) => number,
  withTrainScan = true
) {
  const line = (r: Row, set: string) =>
    `${Number(r.id)},${set},${r.y ? 1 : 0},${r.animeLabel ?? ''},${r.negSource ?? ''},${
      set === 'eval' || set === 'train' ? fold(r) : ''
    }`;
  return [
    'imageId,set,y,animeLabel,negSource,fold',
    ...sets.evalRows.map((r) => line(r, 'eval')),
    ...sets.evalDeleted.map((r) => line(r, 'eval_deleted')),
    ...sets.train.map((r) => line(r, 'train')),
    ...(withTrainScan ? sets.trainScan : []).map((r) => line(r, 'train_scan')),
  ];
}

async function main() {
  const out = arg('--out') && resolve(arg('--out')!);
  if (!out) throw new Error('--out required');
  const lines = await buildSets({
    ruledSince: arg('--ruled-since'),
    trainDays: Number(arg('--train-days', '30')),
    seed: arg('--split-seed'),
    withTrainScan: !process.argv.includes('--skip-train-scan'),
    timeoutMs: Number(arg('--statement-timeout-ms', '60000')),
  });
  const trainPositives = lines.filter((l) => /^\d+,train,1,/.test(l)).length;
  if (trainPositives < MIN_TRAIN_POSITIVES)
    throw new Error(
      `train has ${trainPositives} y=1, fewer than ${MIN_TRAIN_POSITIVES}: stopping before any file is written`
    );
  mkdirSync(out, { recursive: true });
  const csvPath = join(out, 'sets.csv');
  writeFileSync(csvPath, lines.join('\n') + '\n');
  const rows = lines.length - 1;
  writeFileSync(
    join(out, 'manifest.json'),
    JSON.stringify(
      [
        {
          path: csvPath,
          sha256: createHash('sha256').update(readFileSync(csvPath)).digest('hex'),
          rows,
        },
        { path: out, sha256: null, rows: null },
      ],
      null,
      2
    )
  );
  console.log(`wrote ${rows} rows`);
}

if (process.argv[1]?.endsWith('minor-sets.ts')) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
