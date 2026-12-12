import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `GET /api/v1/model-versions/[id]` after Node's implementation was deleted: the route keeps its
 * wrapper (`MixedAuthEndpoint` with the route's scope: request metrics, the CORS preflight, the 405,
 * the session read, the default cache headers) and the id's 400s (its schema, which reads no
 * database), and answers everything else through the thin forwarder to the Go feed service
 * (feed-go-forwarder.ts, apps/feed-go DESIGN.md §20.8). Driven through the real default export, the
 * real wrapper and the real forwarder, on the real `node:http` request and response classes; the Go
 * service is a loopback server (the network is the boundary). Nothing of the app's own is mocked:
 * only the Axiom wrapper and the 5xx counter (process boundaries), and the database client (the
 * canonical mock), which an API key's lookup reads and finds nothing in. The region policy's 451 runs
 * in the app's middleware before this route.
 */

// The real wrapper hashes an API key to look it up (generateSecretHash): set before anything loads
// the auth package's env.
vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET ??= 'test-nextauth-secret';
});

vi.mock('@civitai/next-axiom', () => ({
  withAxiom:
    (h: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      h(...args),
}));
vi.mock('~/server/prom/http-errors', () => ({ instrumentApiResponse: vi.fn() }));

import '~/__tests__/mocks/db.mock';
import { resetFeedGoForwarderForTests } from '~/server/trpc/feed-go-forwarder';
import { createRealApiPair } from '~/server/utils/__tests__/real-api-response';
import handler from '~/pages/api/v1/model-versions/[id]';

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders };
type Answer = { status: number; headers: Record<string, string>; body: string };
const go = {
  seen: [] as Seen[],
  answer: { status: 200, headers: {}, body: '' } as Answer,
};
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      go.seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      res.writeHead(go.answer.status, go.answer.headers);
      res.end(go.answer.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  delete process.env.FEED_GO_PUBLIC_URL;
  resetFeedGoForwarderForTests();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  go.seen = [];
  process.env.FEED_GO_PUBLIC_URL = base;
  resetFeedGoForwarderForTests();
});

/** The Go service's served version: its own body bytes and headers (§37). */
const SERVED_BODY =
  '{"id":7,"modelId":42,"name":"v1","files":[],"images":[],"downloadUrl":"https://civitai.example/api/download/models/7"}';
function goServed(): Answer {
  return {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, s-maxage=300, stale-while-revalidate=150',
      vary: 'Authorization',
      etag: '"go-etag"',
      'x-feed-go-served': 'go',
    },
    body: SERVED_BODY,
  };
}

/** The Go service's hand-back-off 503 (handback_off.go's REST answer). */
function goHandBackOff(reason: string): Answer {
  return {
    status: 503,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': '2',
      'x-feed-go-served': 'go',
      'x-feed-go-handback-reason': reason,
    },
    body: '{"error":"This service is temporarily unavailable — please retry."}',
  };
}

const UNAVAILABLE = '{"error":"This service is temporarily unavailable — please retry."}';

/** One request through the route; the answer's status, headers and body as written. */
async function call(
  opts: { method?: string; id?: string; query?: string; headers?: Record<string, string> } = {}
) {
  const id = opts.id ?? '7';
  const query = opts.query ?? '';
  const { req, res, header } = createRealApiPair({
    method: opts.method ?? 'GET',
    url: `/api/v1/model-versions/${id}${query ? `?${query}` : ''}`,
    // Next puts the dynamic segment beside the query's own keys.
    query: { ...Object.fromEntries(new URLSearchParams(query)), id },
    headers: { host: 'civitai.example', 'cf-connecting-ip': '192.0.2.7', ...opts.headers },
  });
  const chunks: Buffer[] = [];
  const end = res.end.bind(res) as (...args: unknown[]) => unknown;
  (res as unknown as { end: (...args: unknown[]) => unknown }).end = (...args: unknown[]) => {
    const [chunk] = args;
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
    return end(...args);
  };
  await (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return {
    status: res.statusCode,
    header,
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

describe('GET /api/v1/model-versions/[id] through the forwarder', () => {
  it("writes the Go service's answer as it came, asking its public route with the request as sent", async () => {
    go.answer = goServed();
    const got = await call({ headers: { cookie: 'theme=dark' } });
    expect(got.status).toBe(200);
    expect(got.body).toBe(SERVED_BODY);
    expect(got.header('content-type')).toBe('application/json; charset=utf-8');
    expect(got.header('etag')).toBe('"go-etag"');
    expect(got.header('x-feed-go-served')).toBe('go');
    expect(go.seen).toHaveLength(1);
    const [seen] = go.seen;
    expect(seen.method).toBe('GET');
    expect(seen.url).toBe('/api/v1/model-versions/7');
    expect(seen.headers['x-feed-go-no-handback']).toBe('1');
    expect(seen.headers.host).toBe('civitai.example');
    expect(seen.headers.cookie).toBe('theme=dark');
    expect(seen.headers['cf-connecting-ip']).toBe('192.0.2.7');
  });

  it("the Go service's Cache-Control and Vary replace the wrapper's (its answer decides them)", async () => {
    go.answer = {
      ...goServed(),
      headers: { ...goServed().headers, 'cache-control': 'max-age=0, private, no-cache' },
    };
    // A signed-out request: MixedAuthEndpoint first writes its public arm, the Go answer then wins.
    const got = await call();
    expect(got.header('cache-control')).toBe('max-age=0, private, no-cache');
    expect(got.header('vary')).toBe('Authorization');
  });

  // The Go route reads no credential today (v1modelversions.go: any Authorization header or non-empty
  // `token` is its bearer-token hand-back); the forwarder still sends it as received, never drops it.
  it('forwards an Authorization header as sent', async () => {
    go.answer = goServed();
    const got = await call({ headers: { authorization: 'Bearer k-models-read' } });
    expect(got.status).toBe(200);
    expect(go.seen[0].headers.authorization).toBe('Bearer k-models-read');
  });

  it('forwards a ?token= in the query as received, adding no Authorization header', async () => {
    go.answer = goServed();
    await call({ query: 'token=k-query' });
    expect(go.seen[0].url).toBe('/api/v1/model-versions/7?token=k-query');
    expect(go.seen[0].headers.authorization).toBeUndefined();
  });

  it("keeps the Go service's own not-found 404 with its body (an answer, never the app's 503)", async () => {
    const body = '{"error":"Model not found"}';
    go.answer = {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-feed-go-served': 'go' },
      body,
    };
    const got = await call({ id: '999999' });
    expect(got.status).toBe(404);
    expect(got.body).toBe(body);
    expect(go.seen[0].url).toBe('/api/v1/model-versions/999999');
  });

  it.each([
    ['a non-numeric id', 'abc'],
    ['the id 0', '0'],
  ])('answers %s with its own 400, forwarding nothing', async (_what, id) => {
    go.answer = goServed();
    const got = await call({ id });
    expect(got.status).toBe(400);
    expect(JSON.parse(got.body)).toHaveProperty('error');
    expect(go.seen).toEqual([]);
  });

  it("answers the id 0 with the deleted handler's own body", async () => {
    go.answer = goServed();
    const got = await call({ id: '0' });
    expect(JSON.parse(got.body)).toEqual({ error: 'Missing modelVersionId' });
    expect(go.seen).toEqual([]);
  });

  it("keeps the Go service's hand-back-off 503 a 503 with its reason, never a 404", async () => {
    go.answer = goHandBackOff('bearer-token');
    const got = await call({ headers: { authorization: 'Bearer k-scoped' } });
    expect(got.status).toBe(503);
    expect(got.header('x-feed-go-handback-reason')).toBe('bearer-token');
    expect(got.header('retry-after')).toBe('2');
    expect(got.body).toBe(UNAVAILABLE);
  });

  it('answers its own 503 for a 404 without x-feed-go-served (a release without the route)', async () => {
    go.answer = {
      status: 404,
      headers: { 'content-type': 'text/plain' },
      body: '404 page not found',
    };
    const got = await call();
    expect(got.status).toBe(503);
    expect(got.header('cache-control')).toBe('no-store');
    expect(got.header('retry-after')).toBe('2');
    expect(got.body).toBe(UNAVAILABLE);
    expect(go.seen).toHaveLength(1);
  });

  it('answers its own 503, sending nothing, with FEED_GO_PUBLIC_URL unset', async () => {
    delete process.env.FEED_GO_PUBLIC_URL;
    resetFeedGoForwarderForTests();
    go.answer = goServed();
    const got = await call();
    expect(got.status).toBe(503);
    expect(got.body).toBe(UNAVAILABLE);
    expect(go.seen).toEqual([]);
  });

  it('Node still answers the CORS preflight itself, forwarding nothing', async () => {
    go.answer = goServed();
    const got = await call({ method: 'OPTIONS' });
    expect(got.status).toBe(200);
    expect(got.header('access-control-allow-origin')).toBe('*');
    expect(got.header('access-control-allow-methods')).toBe('GET');
    expect(go.seen).toEqual([]);
  });

  it('Node still answers a method other than GET with its 405, forwarding nothing', async () => {
    go.answer = goServed();
    const got = await call({ method: 'POST' });
    expect(got.status).toBe(405);
    expect(JSON.parse(got.body)).toEqual({ error: 'Method not allowed' });
    expect(go.seen).toEqual([]);
  });
});
