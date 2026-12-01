#!/usr/bin/env node
/**
 * Fetches the stored wemm-2b vector of every image id in an export CSV from Qdrant. Vectors only: no payload, no url, no
 * bytes. Writes <out>/ids.i32 and <out>/vectors.f32 (row i of one is row i of the other), <out>/state.json (the resume
 * cursor) and <out>/manifest.json (path, sha256, rows).
 *
 *   QDRANT_URL=... QDRANT_API_KEY=... node scripts/mod-v3/fetch-vectors.mjs --labels export.csv --out <dir>
 *     [--collection images_semantic] [--batch 256] [--concurrency 1] [--max-batches N] [--resume]
 *
 * Qdrant reads original vectors from its on-disk store, so these reads compete with live search. Pilot with
 * --max-batches while someone watches search latency, then continue with --resume.
 */
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const DIMENSIONS = 256;

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};

const labels = arg('--labels');
const out = arg('--out') && resolve(arg('--out'));
const collection = arg('--collection', 'images_semantic');
const batchSize = Number(arg('--batch', 256));
const concurrency = Number(arg('--concurrency', 1));
const maxBatches = Number(arg('--max-batches', Infinity));
const resume = process.argv.includes('--resume');
const url = process.env.QDRANT_URL;
if (!labels || !out || !url) throw new Error('--labels, --out and QDRANT_URL are required');
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)
  throw new Error('Bad --batch (1-1000)');
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
  throw new Error('Bad --concurrency (1-8)');

const [header, ...lines] = readFileSync(labels, 'utf8').trim().split(/\r?\n/);
const idColumn = header.split(',').indexOf('imageId');
if (idColumn === -1) throw new Error(`${labels} has no imageId column`);
const ids = [...new Set(lines.map((line) => Number(line.split(',')[idColumn])))].sort(
  (a, b) => a - b
);
for (const id of ids)
  if (!Number.isInteger(id) || id <= 0) throw new Error(`Bad image id in ${labels}`);

async function retrieve(batch) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${url}/collections/${encodeURIComponent(collection)}/points`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(process.env.QDRANT_API_KEY ? { 'api-key': process.env.QDRANT_API_KEY } : {}),
      },
      body: JSON.stringify({ ids: batch, with_vector: true, with_payload: false }),
    });
    if (res.ok) return (await res.json()).result;
    if (attempt >= 3) throw new Error(`Qdrant ${res.status}: ${await res.text()}`);
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
}

mkdirSync(out, { recursive: true });
const idPath = join(out, 'ids.i32');
const vecPath = join(out, 'vectors.f32');
const statePath = join(out, 'state.json');
if (!resume && existsSync(statePath))
  throw new Error(`${statePath} exists: pass --resume or use a new --out`);
const state = resume
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : { cursor: 0, batches: 0, found: 0, wrongSize: 0, requested: ids.length };
if (state.requested !== ids.length) throw new Error('labels changed since the run started');
if (!resume) {
  writeFileSync(idPath, '');
  writeFileSync(vecPath, '');
}

let run = 0;
while (state.cursor < ids.length && run < maxBatches) {
  const group = [];
  for (
    let c = 0;
    c < concurrency && state.cursor + group.length * batchSize < ids.length && run + c < maxBatches;
    c++
  )
    group.push(ids.slice(state.cursor + c * batchSize, state.cursor + (c + 1) * batchSize));
  const started = Date.now();
  const results = await Promise.all(group.map(retrieve));
  const idChunks = [];
  const vecChunks = [];
  for (const points of results)
    for (const point of points) {
      const vector = Array.isArray(point.vector) ? point.vector : null;
      if (!vector || vector.length !== DIMENSIONS) {
        state.wrongSize++;
        continue;
      }
      idChunks.push(Buffer.from(new Int32Array([Number(point.id)]).buffer));
      vecChunks.push(Buffer.from(Float32Array.from(vector).buffer));
      state.found++;
    }
  // Both files, then the cursor: a crash between them leaves the cursor behind, and a resume re-fetches that group.
  appendFileSync(idPath, Buffer.concat(idChunks));
  appendFileSync(vecPath, Buffer.concat(vecChunks));
  state.cursor = Math.min(state.cursor + group.length * batchSize, ids.length);
  state.batches += group.length;
  run += group.length;
  writeFileSync(statePath, JSON.stringify(state));
  if (state.batches % 50 < group.length || state.cursor >= ids.length)
    console.error(`${state.cursor}/${ids.length} ids, last group ${Date.now() - started} ms`);
}

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
writeFileSync(
  join(out, 'manifest.json'),
  JSON.stringify(
    [
      // Rows from the files themselves: a crash-and-resume can repeat a group in both.
      { path: idPath, sha256: sha256(idPath), rows: statSync(idPath).size / 4 },
      { path: vecPath, sha256: sha256(vecPath), rows: statSync(vecPath).size / (4 * DIMENSIONS) },
      { path: statePath, sha256: sha256(statePath), rows: 1 },
      { path: out, sha256: null, rows: null },
    ],
    null,
    2
  )
);
console.log(
  JSON.stringify({
    collection,
    done: state.cursor >= ids.length,
    requested: ids.length,
    fetchedThrough: state.cursor,
    found: state.found,
    missing: state.cursor - state.found - state.wrongSize,
    wrongSize: state.wrongSize,
  })
);
