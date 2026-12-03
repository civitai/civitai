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

type Row = {
  id: number;
  y: boolean;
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
    const hashes = [...byHash.keys()];
    for (let i = 0; i < hashes.length; i += 1000) {
      const result = await ch.query({
        query: SCANNER_HITS_SQL,
        query_params: { hashes: hashes.slice(i, i + 1000) },
        format: 'JSONEachRow',
        clickhouse_settings: { max_execution_time: 60, readonly: '1' },
      });
      for (const row of await result.json<{
        contentHash: string;
        csamHit: number | string | boolean;
      }>())
        if (Number(row.csamHit) === 1 || row.csamHit === true)
          hits.add(byHash.get(row.contentHash)!);
    }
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
  const keep = (rows: Row[], set: string) => {
    for (const [leg] of EXCLUSION_LEGS)
      console.log(`${set} leg ${leg}: dropped ${rows.filter((r) => r[leg] === true).length}`);
    console.log(
      `${set} leg scanner_csam_hit: dropped ${
        rows.filter((r) => scannerCsam.has(Number(r.id))).length
      }`
    );
    return rows.filter(
      (r) => !EXCLUSION_LEGS.some(([leg]) => r[leg] === true) && !scannerCsam.has(Number(r.id))
    );
  };
  const evalAll = keep(evalRows, 'eval');
  // Ruled images with no Image row keep their scan rows: graded for the detector only (eval_deleted).
  const evalKept = evalAll.filter((r) => !r.deleted);
  const evalDeleted = evalAll.filter((r) => r.deleted);
  const evalIds = new Set(evalKept.map((r) => Number(r.id)));
  const evalOwners = new Set(evalKept.map((r) => r.owner).filter((o) => o !== null));
  const trainAll = keep(trainRows, 'train');
  const trainNotEvalId = trainAll.filter((r) => !evalIds.has(Number(r.id)));
  const trainKept = trainNotEvalId.filter((r) => r.owner === null || !evalOwners.has(r.owner));
  console.log(`train dropped as eval ids: ${trainAll.length - trainNotEvalId.length}`);
  console.log(`train dropped as eval owners: ${trainNotEvalId.length - trainKept.length}`);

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
