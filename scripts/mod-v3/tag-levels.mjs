#!/usr/bin/env node
/**
 * The scanner's level recomputed from an image's machine tags, for a baseline where the stored level is a ruling.
 *
 *   DATABASE_URL=<replica> node scripts/mod-v3/tag-levels.mjs --labels export.csv --out <dir> [--batch 10000]
 *     [--statement-timeout-ms 30000] [--sleep-ms 0]
 *
 * A moderator's setNsfwLevel overwrites Image.nsfwLevel and ModActivity keeps no old value, but the tags the scan wrote
 * stay: a ruling or a vote only flips `disabled`. So for every image in export.csv this recomputes the level the way
 * `update_nsfw_levels_new` does (highest tag level, floored by metadata.judgeRating) over tags whose source is not
 * `User`, twice:
 *   tagLevel         every machine tag, disabled or not (closest to what the scan said, before any human)
 *   tagLevelEnabled  only tags not disabled (what the function would set today, after votes and rulings)
 * An image with no machine tag gets neither. Tag.nsfwLevel is read as it is now, and a rescan since the ruling replaces
 * the tags, so both are a proxy: calibrate them on knights_heldout, where resolvedFromLevel is the recorded level.
 *
 * Read-only: one REPEATABLE READ READ ONLY transaction, every statement capped. --sleep-ms pauses between batches,
 * inside that transaction, so it holds its snapshot for the whole run. Writes tag-levels.csv and manifest.json to --out
 * (an absolute path); prints counts and control ids only.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

const CLASSES = ['1', '2', '4', '8', '16'];
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const labelsPath = arg('--labels');
const out = arg('--out') && resolve(arg('--out'));
const batch = Number(arg('--batch') ?? 10000);
const timeoutMs = Number(arg('--statement-timeout-ms') ?? 30000);
const sleepMs = Number(arg('--sleep-ms') ?? 0);
if (!labelsPath || !out || !process.env.DATABASE_URL)
  throw new Error('--labels, --out and DATABASE_URL required');
if (!Number.isInteger(batch) || batch < 1 || !Number.isInteger(timeoutMs) || timeoutMs < 1)
  throw new Error('Bad --batch or --statement-timeout-ms');
if (!Number.isInteger(sleepMs) || sleepMs < 0) throw new Error('Bad --sleep-ms');

const [header, ...lines] = readFileSync(labelsPath, 'utf8').trim().split(/\r?\n/);
const cols = header.split(',');
const at = (name) => {
  const i = cols.indexOf(name);
  if (i === -1) throw new Error(`export.csv has no ${name} column`);
  return i;
};
const [idCol, sourceCol, valueCol, scannerCol] = ['imageId', 'source', 'value', 'scanner'].map(at);
// imageId -> { <source>: { value, scanner } }
const labels = new Map();
for (const line of lines) {
  const v = line.split(',');
  const id = Number(v[idCol]);
  const image = labels.get(id) ?? {};
  image[v[sourceCol]] = { value: v[valueCol], scanner: v[scannerCol] };
  labels.set(id, image);
}
const ids = [...labels.keys()].sort((a, b) => a - b);

// Mirrors update_nsfw_levels_new (migrations/20270105120000_update_nsfw_levels_new_judge_rating_floor) except the
// source filter and the two `disabled` variants; that function, not this, is what sets a level.
const LEVEL_SQL = `
  WITH machine AS (
    SELECT toi."imageId", toi."disabled", t."nsfwLevel"
    FROM "TagsOnImageDetails" toi
    LEFT JOIN "Tag" t ON t.id = toi."tagId" AND t."nsfwLevel" > 1
    WHERE toi."imageId" = ANY($1::int[]) AND toi."source" <> 'User'
  ), levels AS (
    SELECT "imageId",
      COALESCE(max("nsfwLevel"), 1) AS "all",
      CASE WHEN bool_or(NOT "disabled") THEN COALESCE(max("nsfwLevel") FILTER (WHERE NOT "disabled"), 1) END AS "enabled"
    FROM machine GROUP BY "imageId"
  ), judge AS (
    SELECT i.id,
      CASE WHEN jsonb_typeof(i."metadata" -> 'judgeRating' -> 'nsfwLevel') = 'number'
        AND (i."metadata" -> 'judgeRating' -> 'nsfwLevel')::text IN ('1', '2', '4', '8', '16')
      THEN (i."metadata" -> 'judgeRating' -> 'nsfwLevel')::text::int ELSE 0 END AS floor
    FROM "Image" i WHERE i.id = ANY($1::int[])
  )
  SELECT l."imageId", GREATEST(l."all", j.floor) AS "tagLevel",
    CASE WHEN l."enabled" IS NOT NULL THEN GREATEST(l."enabled", j.floor) END AS "tagLevelEnabled"
  FROM levels l JOIN judge j ON j.id = l."imageId"`;

const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: 'mod-v3-tag-levels',
});
await client.connect();
const levels = new Map();
try {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
  for (let i = 0; i < ids.length; i += batch) {
    const { rows } = await client.query(LEVEL_SQL, [ids.slice(i, i + batch)]);
    for (const r of rows)
      levels.set(Number(r.imageId), {
        tagLevel: r.tagLevel == null ? '' : String(r.tagLevel),
        tagLevelEnabled: r.tagLevelEnabled == null ? '' : String(r.tagLevelEnabled),
      });
    console.error(`${Math.min(i + batch, ids.length)}/${ids.length}`);
    if (sleepMs && i + batch < ids.length) await sleep(sleepMs);
  }
  await client.query('COMMIT');
} finally {
  await client.end();
}

mkdirSync(out, { recursive: true });
const csvPath = join(out, 'tag-levels.csv');
writeFileSync(
  csvPath,
  ['imageId,tagLevel,tagLevelEnabled']
    .concat(
      ids
        .filter((id) => levels.has(id))
        .map((id) => {
          const l = levels.get(id);
          return `${id},${l.tagLevel},${l.tagLevelEnabled}`;
        })
    )
    .join('\n') + '\n'
);
writeFileSync(
  join(out, 'manifest.json'),
  JSON.stringify(
    [
      {
        path: csvPath,
        sha256: createHash('sha256').update(readFileSync(csvPath)).digest('hex'),
        rows: levels.size,
      },
      { path: out, sha256: null, rows: null },
    ],
    null,
    2
  )
);

// Coverage and agreement, counts and ids only. Calibration: on knights rows, how often each proxy equals the recorded
// pre-verdict level. Control: the lowest mod_locked id whose proxy differs from the ruling (the baseline can lose).
const summary = {};
for (const variant of ['tagLevel', 'tagLevelEnabled']) {
  const s = (summary[variant] = {});
  for (const [source, against] of [
    ['knights', 'scanner'],
    ['mod_confirmed', 'scanner'],
    ['mod_locked', 'value'],
  ]) {
    let n = 0;
    let covered = 0;
    let comparable = 0;
    let agree = 0;
    let control = null;
    for (const id of ids) {
      const row = labels.get(id)[source];
      if (!row) continue;
      n++;
      const level = levels.get(id)?.[variant];
      if (!CLASSES.includes(level)) continue;
      covered++;
      if (!CLASSES.includes(row[against])) continue;
      comparable++;
      if (level === row[against]) agree++;
      else if (control === null) control = id;
    }
    s[source] = {
      n,
      covered,
      againstColumn: against,
      comparable,
      agreement: comparable ? agree / comparable : null,
      [against === 'value' ? 'controlDiffersFromRuling' : 'controlDiffersFromRecorded']: control,
    };
  }
}
console.log(JSON.stringify(summary, null, 2));
