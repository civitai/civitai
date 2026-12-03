/**
 * Grades the ingestion scan's minor detector against moderator minor rulings: no vectors. Reads each eval
 * image's scan rows from ClickHouse `scanner_label_results` (written by recordImageScanningResult) and writes
 * the detector's call per eval id to the working directory, for minor-head.mjs to grade on the same rows.
 *
 *   CLICKHOUSE_HOST=... CLICKHOUSE_USERNAME=... CLICKHOUSE_PASSWORD=... \
 *   pnpm exec tsx scripts/mod-v3/minor-baseline.ts --sets <dir>/sets.csv --out <dir>/baseline \
 *     [--anime-labels anime] [--model-version 2]
 *
 * In-memory mode: with neither --sets nor --out, it builds the sets itself (minor-sets.ts, needs DATABASE_URL),
 * writes no file and prints aggregates only.
 *
 * Without --anime-labels it prints the anime_recognition labels seen on the eval set, with counts, and stops
 * before any rate (exit 3): the anime list is fixed from that print, then the run is repeated with it.
 * The under-18 score is read only to grade the detector; it never enters a training set.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createClient } from '@clickhouse/client';
import { imageAuditContentHash, SCANNER_HITS_SQL } from '@civitai/shared/media-signals';
import { aucCi, confusion, domainOf, MIN_CLASS_N } from './minor-metrics.mjs';
import { buildSets } from './minor-sets';

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};

/** modelVersion '2' is the imageScanning writer (minorDetected); '1' is the older mediaRating writer. */
const DETECTOR_SQL = `
SELECT contentHash,
  countIf(labelValue = 'nsfw_level') AS scans,
  countIf(label = 'minor') AS minorRows,
  argMaxIf(triggered, lastSeenAt, label = 'minor') AS triggered,
  argMaxIf(score, lastSeenAt, label = 'minor') AS score,
  argMaxIf(label, lastSeenAt, labelValue = 'anime_recognition') AS animeLabel
FROM scanner_label_results
WHERE contentHash IN {hashes:Array(String)} AND scanner = 'image_ingestion' AND entityType = 'image'
  AND modelVersion = {modelVersion:String}
GROUP BY contentHash`;

type DetectorRow = {
  contentHash: string;
  scans: string | number;
  minorRows: string | number;
  triggered: string | number;
  score: string | number;
  animeLabel: string;
};

async function main() {
  const setsPath = arg('--sets');
  const out = arg('--out') && resolve(arg('--out')!);
  const modelVersion = arg('--model-version', '2')!;
  const animeLabels = arg('--anime-labels')
    ?.split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!process.env.CLICKHOUSE_HOST || !setsPath !== !out)
    throw new Error('CLICKHOUSE_HOST, and --sets with --out (or neither, for in-memory) required');

  const [header, ...lines] = setsPath
    ? readFileSync(setsPath, 'utf8').trim().split(/\r?\n/)
    : await buildSets();
  const cols = header.split(',');
  const [idCol, setCol, yCol] = ['imageId', 'set', 'y'].map((c) => cols.indexOf(c));
  const evalRows = lines
    .map((l) => l.split(','))
    .filter((v) => v[setCol] === 'eval' || v[setCol] === 'eval_deleted')
    .map((v) => ({
      imageId: Number(v[idCol]),
      y: Number(v[yCol]),
      deleted: v[setCol] === 'eval_deleted',
    }));

  const ch = createClient({
    url: process.env.CLICKHOUSE_HOST,
    username: process.env.CLICKHOUSE_USERNAME,
    password: process.env.CLICKHOUSE_PASSWORD,
    request_timeout: 60_000,
  });
  const byHash = new Map<string, DetectorRow>();
  const csamHit = new Set<string>();
  try {
    for (let i = 0; i < evalRows.length; i += 1000) {
      const hashes = evalRows.slice(i, i + 1000).map((r) => imageAuditContentHash(r.imageId));
      const result = await ch.query({
        query: DETECTOR_SQL,
        query_params: { hashes, modelVersion },
        format: 'JSONEachRow',
        clickhouse_settings: { max_execution_time: 60, readonly: '1' },
      });
      for (const row of await result.json<DetectorRow>()) byHash.set(row.contentHash, row);
      // Any scan (either model version) that marked CSAM: out of every slice, as the Postgres legs are.
      const hits = await ch.query({
        query: SCANNER_HITS_SQL,
        query_params: { hashes },
        format: 'JSONEachRow',
        clickhouse_settings: { max_execution_time: 60, readonly: '1' },
      });
      for (const row of await hits.json<{
        contentHash: string;
        csamHit: number | string | boolean;
      }>())
        if (Number(row.csamHit) === 1 || row.csamHit === true) csamHit.add(row.contentHash);
    }
  } finally {
    await ch.close();
  }

  const kept = evalRows.filter((r) => !csamHit.has(imageAuditContentHash(r.imageId)));
  console.log(`eval leg scanner_csam_hit: dropped ${evalRows.length - kept.length}`);
  const rows = kept.map((r) => {
    const d = byHash.get(imageAuditContentHash(r.imageId));
    const scanned = !!d && Number(d.scans) > 0;
    // A scan with no age detections writes no minor row: the detector found no one, so it did not fire.
    const hasMinor = !!d && Number(d.minorRows) > 0;
    return {
      ...r,
      scanned,
      rescanned: !!d && Number(d.scans) > 1,
      triggered: hasMinor ? Number(d.triggered) : 0,
      score: hasMinor ? Number(d.score) : 0,
      ageRow: hasMinor,
      animeLabel: d?.animeLabel ? String(d.animeLabel).trim().toLowerCase() : '',
    };
  });
  const scanned = rows.filter((r) => r.scanned);
  for (const [name, part] of [
    ['present', rows.filter((r) => !r.deleted)],
    ['deleted', rows.filter((r) => r.deleted)],
  ] as const)
    console.log(
      `${name}: ${part.length} ids, ${part.filter((r) => r.scanned).length} with a scan (minor ${
        part.filter((r) => r.scanned && r.y).length
      }, cleared ${part.filter((r) => r.scanned && !r.y).length})`
    );
  console.log(
    `eval ids ${rows.length} (minor ${rows.filter((r) => r.y).length}, cleared ${
      rows.filter((r) => !r.y).length
    }); ` +
      `with a modelVersion ${modelVersion} scan ${scanned.length} (minor ${
        scanned.filter((r) => r.y).length
      }, cleared ${scanned.filter((r) => !r.y).length}); rescanned ${
        scanned.filter((r) => r.rescanned).length
      }`
  );

  if (out) {
    mkdirSync(out, { recursive: true });
    const csvPath = join(out, 'eval-detector.csv');
    writeFileSync(
      csvPath,
      [
        'imageId,y,deleted,scanned,triggered,score,animeLabel',
        ...rows.map(
          (r) =>
            `${r.imageId},${r.y},${r.deleted ? 1 : 0},${r.scanned ? 1 : 0},${r.triggered},${
              r.score
            },${r.animeLabel}`
        ),
      ].join('\n') + '\n'
    );
    writeFileSync(
      join(out, 'manifest.json'),
      JSON.stringify(
        [
          {
            path: csvPath,
            sha256: createHash('sha256').update(readFileSync(csvPath)).digest('hex'),
            rows: rows.length,
          },
          { path: out, sha256: null, rows: null },
        ],
        null,
        2
      )
    );
  }

  if (!animeLabels?.length) {
    const seen = new Map<string, number>();
    for (const r of scanned)
      seen.set(r.animeLabel || '(none)', (seen.get(r.animeLabel || '(none)') ?? 0) + 1);
    console.log('anime_recognition labels on scanned eval ids:', Object.fromEntries(seen));
    console.log('fix the anime list from these, then rerun with --anime-labels; no rates printed');
    process.exitCode = 3;
    return;
  }

  const report: Record<string, unknown> = { modelVersion, animeLabels, minClassN: MIN_CLASS_N };
  for (const [part, partRows] of [
    ['allRuled', scanned],
    ['present', scanned.filter((r) => !r.deleted)],
  ] as const) {
    const byDomain: Record<string, unknown> = {};
    for (const domain of ['all', 'anime', 'real', 'unknown']) {
      const set =
        domain === 'all'
          ? partRows
          : partRows.filter((r) => domainOf(r.animeLabel, animeLabels) === domain);
      const truth = set.map((r) => r.y);
      byDomain[domain] = {
        atDetectorPoint: confusion(
          truth,
          set.map((r) => r.triggered)
        ),
        scoreAuc: aucCi(
          truth,
          set.map((r) => r.score)
        ),
        positivesWithNoAgeRow: set.filter((r) => r.y && !r.ageRow).length,
      };
    }
    report[part] = byDomain;
  }
  if (out) writeFileSync(join(out, 'metrics.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1]?.endsWith('minor-baseline.ts')) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
