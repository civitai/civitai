import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `GET /api/v1/images` after Node's implementation was deleted: the route keeps its wrapper
 * (`PublicEndpoint`: request metrics, the CORS preflight, the default cache headers) and answers
 * through the thin forwarder to the Go feed service (feed-go-forwarder.ts, apps/feed-go DESIGN.md
 * §20.5). Driven through the real default export, the real wrapper and the real forwarder, on the
 * real `node:http` request and response classes; the Go service is a loopback server (the network is
 * the boundary). Nothing of the app's own is mocked: only the Axiom wrapper and the 5xx counter
 * (process boundaries). The region policy's 451 runs in the app's middleware before this route, and
 * is pinned for `/api/v1/images` in src/server/__tests__/feed-go-region-blocked-451.test.ts.
 */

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
import handler from '~/pages/api/v1/images/index';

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

/** The Go service's served page: its own body bytes and headers (§13.8). */
const SERVED_BODY =
  '{"items":[{"id":11,"url":"https://image.example/x.jpeg"}],"metadata":{"nextCursor":"feed:1:2","nextPage":"https://civitai.example/api/v1/images?limit=2&cursor=feed%3A1%3A2"}}';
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
  opts: { method?: string; query?: string; headers?: Record<string, string> } = {}
) {
  const query = opts.query ?? 'limit=2&sort=Newest';
  const { req, res, header } = createRealApiPair({
    method: opts.method ?? 'GET',
    url: `/api/v1/images${query ? `?${query}` : ''}`,
    query: Object.fromEntries(new URLSearchParams(query)),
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

describe('GET /api/v1/images through the forwarder', () => {
  it("writes the Go service's answer as it came, asking its public route with the request as sent", async () => {
    go.answer = goServed();
    const got = await call({ headers: { cookie: '__Secure-civitai-token=s' } });
    expect(got.status).toBe(200);
    expect(got.body).toBe(SERVED_BODY);
    expect(got.header('content-type')).toBe('application/json; charset=utf-8');
    expect(got.header('etag')).toBe('"go-etag"');
    expect(got.header('x-feed-go-served')).toBe('go');
    expect(go.seen).toHaveLength(1);
    const [seen] = go.seen;
    expect(seen.method).toBe('GET');
    expect(seen.url).toBe('/api/v1/images?limit=2&sort=Newest');
    expect(seen.headers['x-feed-go-no-handback']).toBe('1');
    expect(seen.headers.host).toBe('civitai.example');
    expect(seen.headers.cookie).toBe('__Secure-civitai-token=s');
    expect(seen.headers['cf-connecting-ip']).toBe('192.0.2.7');
  });

  it("the Go service's Cache-Control and Vary replace the wrapper's (its answer decides them)", async () => {
    go.answer = {
      ...goServed(),
      headers: { ...goServed().headers, 'cache-control': 'private, no-store' },
    };
    // A credentialed request: PublicEndpoint first writes its private arm, the Go answer then wins.
    const got = await call({ headers: { authorization: 'Bearer k-1' } });
    expect(got.header('cache-control')).toBe('private, no-store');
    expect(got.header('vary')).toBe('Authorization');
  });

  it('forwards an Authorization header as sent', async () => {
    go.answer = goServed();
    await call({ headers: { authorization: 'Bearer k-media-read' } });
    expect(go.seen[0].headers.authorization).toBe('Bearer k-media-read');
  });

  it('forwards a ?token= in the query as received, adding no Authorization header', async () => {
    go.answer = goServed();
    await call({ query: 'limit=2&token=k-query' });
    expect(go.seen[0].url).toBe('/api/v1/images?limit=2&token=k-query');
    expect(go.seen[0].headers.authorization).toBeUndefined();
  });

  it("keeps the Go service's own 400 (the schema's answer) with its status and body", async () => {
    const body = '{"error":{"name":"ZodError","message":"[]"}}';
    go.answer = {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-feed-go-served': 'go' },
      body,
    };
    const got = await call({ query: 'limit=not-a-number' });
    expect(got.status).toBe(400);
    expect(got.body).toBe(body);
  });

  it("keeps the Go service's hand-back-off 503 a 503 with its reason, never a 404", async () => {
    go.answer = goHandBackOff('v1-username-miss');
    const got = await call({ query: 'username=nobody' });
    expect(got.status).toBe(503);
    expect(got.header('x-feed-go-handback-reason')).toBe('v1-username-miss');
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
});
