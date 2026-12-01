#!/usr/bin/env node
/**
 * Fetches the stored wemm-2b vector of every image id in an export CSV from Qdrant. Vectors only: no payload, no url, no
 * bytes. Writes <out>/ids.i32 and <out>/vectors.f32 (row i of one is row i of the other) and prints how many ids had no
 * point.
 *
 *   QDRANT_URL=... QDRANT_API_KEY=... node scripts/mod-v3/fetch-vectors.mjs --labels export.csv --out <dir>
 *     [--collection images_semantic]
 */
import { createWriteStream, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIMENSIONS = 256;
const BATCH = 256;
const IN_FLIGHT = 4;

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
};

const labels = arg('--labels');
const out = arg('--out');
const collection = arg('--collection', 'images_semantic');
const url = process.env.QDRANT_URL;
if (!labels || !out || !url) throw new Error('--labels, --out and QDRANT_URL are required');

const [header, ...lines] = readFileSync(labels, 'utf8').trim().split(/\r?\n/);
const idColumn = header.split(',').indexOf('imageId');
if (idColumn === -1) throw new Error(`${labels} has no imageId column`);
const ids = [...new Set(lines.map((line) => Number(line.split(',')[idColumn])))];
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
const idFile = createWriteStream(join(out, 'ids.i32'));
const vecFile = createWriteStream(join(out, 'vectors.f32'));
let found = 0;
let wrongSize = 0;

const batches = [];
for (let i = 0; i < ids.length; i += BATCH) batches.push(ids.slice(i, i + BATCH));
for (let i = 0; i < batches.length; i += IN_FLIGHT) {
  const results = await Promise.all(batches.slice(i, i + IN_FLIGHT).map(retrieve));
  for (const points of results) {
    for (const point of points) {
      const vector = Array.isArray(point.vector) ? point.vector : null;
      if (!vector || vector.length !== DIMENSIONS) {
        wrongSize++;
        continue;
      }
      idFile.write(Buffer.from(new Int32Array([Number(point.id)]).buffer));
      vecFile.write(Buffer.from(Float32Array.from(vector).buffer));
      found++;
    }
  }
  if ((i / IN_FLIGHT) % 50 === 0)
    console.error(`${Math.min((i + IN_FLIGHT) * BATCH, ids.length)}/${ids.length}`);
}
await Promise.all([idFile, vecFile].map((s) => new Promise((r) => s.end(r))));
console.log(
  JSON.stringify({
    collection,
    requested: ids.length,
    found,
    missing: ids.length - found - wrongSize,
    wrongSize,
  })
);
