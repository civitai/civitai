/**
 * The image sets for the minor-present head: an eval set of moderator minor rulings and a training set of
 * the ingestion scan's own minor calls. Reads a replica in one REPEATABLE READ READ ONLY transaction and
 * writes local files only. No user id is written: owners are used in memory to keep the sets owner-disjoint.
 *
 *   DATABASE_URL=<replica> CLICKHOUSE_HOST=... CLICKHOUSE_USERNAME=... CLICKHOUSE_PASSWORD=... \
 *   pnpm exec tsx scripts/mod-v3/minor-sets.ts --out <dir>
 *     [--ruled-since 2026-08-15] [--train-days 30] [--statement-timeout-ms 60000]
 *
 * Writes <dir>/sets.csv (imageId, set eval|eval_deleted|train, y 1|0, animeLabel, fold) and <dir>/manifest.json, and prints
 * aggregate counts only, including each exclusion leg's dropped count (0 means no instance to prove it).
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
} & Record<string, unknown>;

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
  timeoutMs = 60000,
}: { ruledSince?: string; trainDays?: number; timeoutMs?: number } = {}) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL required');
  if (!Number.isInteger(trainDays) || trainDays < 1) throw new Error('Bad --train-days');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('Bad --statement-timeout-ms');

  const db = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    application_name: 'mod-v3-minor-sets',
  });
  await db.connect();
  let evalRows: Row[];
  let trainRows: Row[];
  try {
    await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await db.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    evalRows = (await db.query(EVAL_SQL, [ruledSince])).rows;
    trainRows = (await db.query(TRAIN_SQL, [trainDays])).rows;
    await db.query('COMMIT');
  } finally {
    await db.end();
  }

  const scannerCsam = await scannerCsamHits([...evalRows, ...trainRows].map((r) => Number(r.id)));
  const evalAll = applyExclusions(evalRows, scannerCsam, 'eval');
  // Ruled images with no Image row keep their scan rows: graded for the detector only (eval_deleted).
  const evalKept = evalAll.filter((r) => !r.deleted);
  const evalDeleted = evalAll.filter((r) => r.deleted);
  const evalIds = new Set(evalKept.map((r) => Number(r.id)));
  const evalOwners = new Set(evalKept.map((r) => r.owner).filter((o) => o !== null));
  const trainAll = applyExclusions(trainRows, scannerCsam, 'train');
  const trainNotEvalId = trainAll.filter((r) => !evalIds.has(Number(r.id)));
  console.log(`train after eval_id: ${ySplit(trainNotEvalId)}`);
  const trainKept = trainNotEvalId.filter((r) => r.owner === null || !evalOwners.has(r.owner));
  console.log(`train after eval_owner: ${ySplit(trainKept)}`);

  const count = (rows: Row[], set: string) => {
    const by = new Map<string, number>();
    for (const r of rows) {
      const k = `${set} y=${r.y ? 1 : 0} anime=${r.animeLabel ?? '-'}`;
      by.set(k, (by.get(k) ?? 0) + 1);
    }
    for (const [k, n] of [...by].sort()) console.log(`${k}: ${n}`);
  };
  count(evalKept, 'eval');
  count(evalDeleted, 'eval_deleted');
  count(trainKept, 'train');

  // Eval cross-validation folds by owner: a per-run salt that is never written, so the fold says nothing about who.
  const salt = randomBytes(16);
  const fold = (r: Row) =>
    createHash('sha256')
      .update(salt)
      .update(String(r.owner ?? `image:${r.id}`))
      .digest()
      .readUInt32BE(0) % 5;
  const line = (r: Row, set: string) =>
    `${Number(r.id)},${set},${r.y ? 1 : 0},${r.animeLabel ?? ''},${set === 'eval' ? fold(r) : ''}`;
  return [
    'imageId,set,y,animeLabel,fold',
    ...evalKept.map((r) => line(r, 'eval')),
    ...evalDeleted.map((r) => line(r, 'eval_deleted')),
    ...trainKept.map((r) => line(r, 'train')),
  ];
}

async function main() {
  const out = arg('--out') && resolve(arg('--out')!);
  if (!out) throw new Error('--out required');
  const lines = await buildSets({
    ruledSince: arg('--ruled-since'),
    trainDays: Number(arg('--train-days', '30')),
    timeoutMs: Number(arg('--statement-timeout-ms', '60000')),
  });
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
