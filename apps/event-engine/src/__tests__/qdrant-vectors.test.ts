// A real QdrantClient against a local HTTP server that answers point retrieves like Qdrant: the
// points that exist among the ids asked for, with a vector only when the request asked for one.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { QdrantClient } from '@qdrant/js-client-rest';
import { afterEach, expect, test } from 'vitest';
import { VectorStore } from '@/vector-sync/qdrant';

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers) s.closeAllConnections();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

test('vectors() asks for vectors, batches the ids, and skips points that do not exist', async () => {
  const bodies: { ids: number[]; with_vector: unknown; with_payload: unknown }[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      const points = (body.ids as number[])
        .filter((id) => id % 10 !== 0)
        .map((id) => ({ id, ...(body.with_vector ? { vector: [id, 0.5] } : {}) }));
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ result: points, status: 'ok' }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const store = new VectorStore(new QdrantClient({ url, checkCompatibility: false }), 'c');

  const ids = Array.from({ length: 25 }, (_, i) => i + 1);
  const vectors = await store.vectors(ids, 10);

  expect(bodies.map((b) => b.ids.length)).toEqual([10, 10, 5]);
  expect(bodies.every((b) => b.with_vector === true && b.with_payload === false)).toBe(true);
  expect([...vectors.keys()]).toEqual(ids.filter((id) => id % 10 !== 0));
  expect(vectors.get(7)).toEqual([7, 0.5]);
});
