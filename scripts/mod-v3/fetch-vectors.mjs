#!/usr/bin/env node
/**
 * Fetches the stored wemm-2b vector of every image id in an export CSV from Qdrant. Vectors only: no payload, no url, no
 * bytes. Writes <out>/ids.i32 and <out>/vectors.f32 (row i of one is row i of the other), <out>/state.json (the resume
 * cursor) and <out>/manifest.json (path, sha256, rows).
 *
 *   QDRANT_URL=... QDRANT_API_KEY=... node scripts/mod-v3/fetch-vectors.mjs --labels export.csv --out <dir>
 *     [--collection images_semantic] [--batch 256] [--concurrency 1] [--max-batches N] [--resume]
 *     [--sleep-ms 250] [--max-calls N] [--timeout-ms 30000] [--api-key-env QDRANT_API_KEY]
 *
 * Qdrant reads original vectors from its on-disk store, so these reads compete with live search. Pilot with
 * --max-batches while someone watches search latency, then continue with --resume.
 *
 * Pacing: --sleep-ms between calls; any non-2xx or a timeout stops the run (exit 1) with no retry, and only a
 * connection reset is retried, once. --max-calls counts every HTTP request, retries included; reaching it with ids
 * left exits 3. Either way state.json keeps the cursor for --resume.
 *
 * Preflight: GET <QDRANT_URL>/healthz, sent without the key, must answer 200 before anything is written or any
 * retrieve is sent; otherwise exit 5.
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
const sleepMs = Number(arg('--sleep-ms', 250));
const maxCalls = Number(arg('--max-calls', Infinity));
const timeoutMs = Number(arg('--timeout-ms', 30000));
const apiKeyEnv = arg('--api-key-env', 'QDRANT_API_KEY');
const apiKey = process.env[apiKeyEnv];
if (process.argv.includes('--api-key-env') && !apiKey) throw new Error(`${apiKeyEnv} is not set`);
const url = process.env.QDRANT_URL;
if (!labels || !out || !url) throw new Error('--labels, --out and QDRANT_URL are required');
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)
  throw new Error('Bad --batch (1-1000)');
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
  throw new Error('Bad --concurrency (1-8)');
if (!Number.isInteger(sleepMs) || sleepMs < 0) throw new Error('Bad --sleep-ms');
if (!(maxCalls >= 1)) throw new Error('Bad --max-calls');
if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('Bad --timeout-ms');

const [header, ...lines] = readFileSync(labels, 'utf8').trim().split(/\r?\n/);
const idColumn = header.split(',').indexOf('imageId');
if (idColumn === -1) throw new Error(`${labels} has no imageId column`);
const ids = [...new Set(lines.map((line) => Number(line.split(',')[idColumn])))].sort(
  (a, b) => a - b
);
for (const id of ids)
  if (!Number.isInteger(id) || id <= 0) throw new Error(`Bad image id in ${labels}`);

const RESET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);
const latencies = [];
let calls = 0;
const startedAt = Date.now();
class CallCapReached extends Error {}

function logProgress() {
  const sorted = [...latencies].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? null;
  console.error(
    JSON.stringify({
      calls,
      elapsedS: Math.round((Date.now() - startedAt) / 1000),
      p50Ms: pct(0.5),
      p95Ms: pct(0.95),
    })
  );
}

async function call(batch) {
  if (calls >= maxCalls) throw new CallCapReached(`--max-calls ${maxCalls} reached`);
  calls++;
  const started = Date.now();
  try {
    return await fetch(`${url}/collections/${encodeURIComponent(collection)}/points`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { 'api-key': apiKey } : {}),
      },
      body: JSON.stringify({ ids: batch, with_vector: true, with_payload: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } finally {
    latencies.push(Date.now() - started);
    if (calls % 100 === 0) logProgress();
  }
}

async function retrieve(batch) {
  let res;
  try {
    res = await call(batch);
  } catch (err) {
    if (!RESET_CODES.has(err?.cause?.code)) throw err;
    console.error(`connection reset (${err.cause.code}), retrying once`);
    res = await call(batch);
  }
  if (!res.ok) throw new Error(`Qdrant ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return (await res.json()).result;
}

try {
  const health = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
  if (health.status !== 200) throw new Error(`status ${health.status}`);
} catch (err) {
  console.error(
    `preflight failed: GET /healthz: ${err.message}`,
    err.cause ? `(cause: ${err.cause.code ?? err.cause.message})` : ''
  );
  process.exit(5);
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
  // Before any call, so a first call that fails still leaves every file the manifest hashes.
  writeFileSync(statePath, JSON.stringify(state));
}

let run = 0;
let failure = null;
try {
  while (state.cursor < ids.length && run < maxBatches) {
    if (run > 0 && sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
    const group = [];
    for (
      let c = 0;
      c < concurrency &&
      state.cursor + group.length * batchSize < ids.length &&
      run + c < maxBatches;
      c++
    )
      group.push(ids.slice(state.cursor + c * batchSize, state.cursor + (c + 1) * batchSize));
    // A failed call fails the whole group: nothing of it is written and the cursor stays.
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
  }
} catch (err) {
  failure = err;
  // First, so nothing after it can hide why the run stopped.
  console.error(
    `stopped: ${err.name}: ${err.message}`,
    err.cause ? `(cause: ${err.cause.code ?? err.cause.message})` : ''
  );
}
logProgress();

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
writeFileSync(
  join(out, 'manifest.json'),
  JSON.stringify(
    [
      // Rows from the files themselves: a crash-and-resume can repeat a group in both.
      ...[
        [idPath, 4],
        [vecPath, 4 * DIMENSIONS],
        [statePath, null],
      ]
        .filter(([path]) => existsSync(path))
        .map(([path, rowBytes]) => ({
          path,
          sha256: sha256(path),
          rows: rowBytes ? statSync(path).size / rowBytes : 1,
        })),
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
    calls,
    stopped: failure ? `${failure.name}: ${failure.message}` : null,
    requested: ids.length,
    fetchedThrough: state.cursor,
    found: state.found,
    missing: state.cursor - state.found - state.wrongSize,
    wrongSize: state.wrongSize,
  })
);
if (failure) process.exitCode = failure instanceof CallCapReached ? 3 : 1;
