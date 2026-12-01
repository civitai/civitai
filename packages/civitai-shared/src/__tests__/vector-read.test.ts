import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { readVectors, VectorReadError } from '../vector-read';

type Call = { url: string; body: { ids: number[]; with_payload: boolean; with_vector: boolean } };

/** A Qdrant retrieve endpoint holding a point for every id in `stored`. */
function qdrant(stored: Set<number>, answer?: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const inits: RequestInit[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetch = async (url: string, init: RequestInit) => {
    const call = { url, body: JSON.parse(String(init.body)) } as Call;
    calls.push(call);
    inits.push(init);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    if (answer) return answer(call);
    const result = call.body.ids.filter((id) => stored.has(id)).map((id) => ({ id, vector: [id] }));
    return new Response(JSON.stringify({ result }), { status: 200 });
  };
  return { fetch, calls, inits, maxInFlight: () => maxInFlight };
}

const base = { url: 'http://q:6333/', collection: 'images', timeoutMs: 100, maxIds: 1000 };

describe('readVectors', () => {
  it('returns stored vectors and leaves missing ids out', async () => {
    const q = qdrant(new Set([1, 3]));
    const got = await readVectors([1, 2, 3], { ...base, fetch: q.fetch });
    expect([...got.entries()]).toEqual([
      [1, [1]],
      [3, [3]],
    ]);
    expect(q.calls[0].url).toBe('http://q:6333/collections/images/points');
    expect(q.calls[0].body).toMatchObject({ with_payload: false, with_vector: true });
  });

  it('reads in batches, deduplicated, at most `concurrency` at once', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => i);
    const q = qdrant(new Set(ids));
    const got = await readVectors([...ids, ...ids], {
      ...base,
      batchSize: 3,
      concurrency: 2,
      fetch: q.fetch,
    });
    expect(got.size).toBe(10);
    expect(q.calls.map((c) => c.body.ids.length)).toEqual([3, 3, 3, 1]);
    expect(q.maxInFlight()).toBe(2);
  });

  it('refuses more ids than the cap without calling Qdrant', async () => {
    const q = qdrant(new Set());
    await expect(readVectors([1, 2, 3], { ...base, maxIds: 2, fetch: q.fetch })).rejects.toThrow(
      VectorReadError
    );
    expect(q.calls).toHaveLength(0);
  });

  it('times out on its own with the default fetch, against a server that never answers', async () => {
    const server = createServer(() => undefined); // accepts, never responds
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const read = readVectors([1], { ...base, url: `http://127.0.0.1:${port}`, timeoutMs: 50 });
      const hung = new Promise((r) => setTimeout(() => r('still waiting after 2s'), 2000));
      expect(await Promise.race([read.catch((e) => e), hung])).toBeInstanceOf(VectorReadError);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('throws on a timeout, so the caller skips its run', async () => {
    const q = qdrant(new Set([1]), () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    await expect(readVectors([1], { ...base, fetch: q.fetch })).rejects.toThrow(VectorReadError);
  });

  it('stops taking batches once one fails, and refuses redirects', async () => {
    // Only the first batch fails; every other batch would succeed.
    const q = qdrant(new Set(), (call) =>
      call.body.ids[0] === 0
        ? new Response('nope', { status: 503 })
        : new Response(JSON.stringify({ result: [] }))
    );
    const ids = Array.from({ length: 20 }, (_, i) => i);
    await expect(
      readVectors(ids, { ...base, batchSize: 2, concurrency: 2, fetch: q.fetch })
    ).rejects.toThrow('503');
    await new Promise((r) => setTimeout(r, 50));
    // The batch in flight beside the failure may finish; no worker takes another.
    expect(q.calls.length).toBeLessThanOrEqual(3);
    expect(q.inits[0].redirect).toBe('error');
  });

  it('throws on a non-2xx answer', async () => {
    const q = qdrant(new Set([1]), () => new Response('nope', { status: 503 }));
    await expect(readVectors([1], { ...base, fetch: q.fetch })).rejects.toThrow('503');
  });
});
