import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthSession from '~/server/auth/get-server-auth-session';
import type * as RegionBlocking from '~/server/utils/region-blocking';
import { resetFeedGoForwarderForTests } from '~/server/trpc/feed-go-forwarder';

/**
 * `POST /api/search/*` after Node's implementation of site search was deleted: the route keeps its
 * wrapper (MixedAuthEndpoint, POST only) and the request policy, and answers through the thin
 * forwarder to the Go feed service (feed-go-forwarder.ts, apps/feed-go DESIGN.md §20). Driven through
 * the real default export, the real wrapper and the real forwarder; the Go service is a loopback
 * server (the network is the boundary). Only the session read and the region rule are injected.
 */

const { mockGetServerAuthSession, mockRegionBlocked } = vi.hoisted(() => ({
  mockGetServerAuthSession: vi.fn(),
  mockRegionBlocked: vi.fn(),
}));

vi.mock('~/server/auth/get-server-auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof AuthSession>()),
  getServerAuthSession: mockGetServerAuthSession,
}));

vi.mock('~/server/utils/region-blocking', async (importOriginal) => ({
  ...(await importOriginal<typeof RegionBlocking>()),
  isAPIAccessBlocked: mockRegionBlocked,
}));

// `~/env/client` validates at import and throws on a missing NEXT_PUBLIC_* var.
vi.mock('~/env/client', () => ({
  env: { NEXT_PUBLIC_BASE_URL: 'http://localhost:3000' },
  formatErrors: () => [],
}));

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
type Answer = { status: number; headers: Record<string, string>; body: string };

const go = {
  seen: [] as Seen[],
  answer: { status: 200, headers: {}, body: '' } as Answer,
};
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      go.seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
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
  vi.clearAllMocks();
  go.seen = [];
  mockGetServerAuthSession.mockResolvedValue(null);
  mockRegionBlocked.mockReturnValue(false);
  process.env.FEED_GO_PUBLIC_URL = base;
  resetFeedGoForwarderForTests();
});

/** The Go service's served answer: its own body bytes and headers. */
const SERVED_BODY =
  '{"results":[{"indexUid":"models_v9","hits":[{"id":5001}],"processingTimeMs":1}]}';
function goServed(): Answer {
  return {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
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

const MULTI = { queries: [{ indexUid: 'models_v9', q: 'castle', limit: 20 }] };

async function call(
  opts: {
    method?: string;
    path?: string[];
    /** The raw query string, without the `?`. */
    query?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}
) {
  const path = opts.path ?? ['multi-search'];
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200,
    status: vi.fn(function (this: { statusCode: number }, code: number) {
      this.statusCode = code;
      return this;
    }),
    end: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn((name: string, value: string) => {
      headers[name.toLowerCase()] = String(value);
    }),
    getHeader: vi.fn((name: string) => headers[name.toLowerCase()]),
  } as unknown as NextApiResponse;
  const req = {
    method: opts.method ?? 'POST',
    headers: {
      host: 'civitai.example',
      'content-type': 'application/json',
      'cf-connecting-ip': '192.0.2.7',
      ...opts.headers,
    },
    url: `/api/search/${path.join('/')}${opts.query ? `?${opts.query}` : ''}`,
    cookies: {},
    query: { path, ...Object.fromEntries(new URLSearchParams(opts.query ?? '')) },
    body: opts.body ?? MULTI,
    socket: { remoteAddress: '10.0.0.1' },
  } as unknown as NextApiRequest;
  // The wrapper swaps response methods on entry; keep the spies from before the call.
  const spies = {
    json: res.json as unknown as ReturnType<typeof vi.fn>,
    end: res.end as unknown as ReturnType<typeof vi.fn>,
  };
  const handler = (await import('~/pages/api/search/[...path]')).default;
  await handler(req, res);
  const ended = spies.end.mock.calls.at(-1)?.[0];
  return {
    status: res.statusCode,
    headers,
    json: spies.json.mock.calls.at(-1)?.[0],
    ended: ended === undefined ? undefined : Buffer.from(ended).toString('utf8'),
  };
}

describe('POST /api/search/* through the forwarder', () => {
  it("writes the Go service's answer as it came, asking its public route with the request as sent", async () => {
    go.answer = goServed();
    const got = await call({ headers: { cookie: '__Secure-civitai-token=s' } });
    expect(got.status).toBe(200);
    expect(got.ended).toBe(SERVED_BODY);
    expect(got.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(got.headers['cache-control']).toBe('private, no-store');
    expect(go.seen).toHaveLength(1);
    const [seen] = go.seen;
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/api/search/multi-search');
    expect(JSON.parse(seen.body)).toEqual(MULTI);
    expect(seen.headers['x-feed-go-no-handback']).toBe('1');
    expect(seen.headers.host).toBe('civitai.example');
    expect(seen.headers['content-type']).toBe('application/json');
    expect(seen.headers.cookie).toBe('__Secure-civitai-token=s');
    expect(seen.headers['cf-connecting-ip']).toBe('192.0.2.7');
  });

  it('forwards an index search and a facet search on their own paths', async () => {
    go.answer = goServed();
    await call({ path: ['indexes', 'models_v9', 'search'], body: { q: 'x' } });
    await call({ path: ['indexes', 'models_v9', 'facet-search'], body: { facetName: 'type' } });
    expect(go.seen.map((s) => [s.url, JSON.parse(s.body)])).toEqual([
      ['/api/search/indexes/models_v9/search', { q: 'x' }],
      ['/api/search/indexes/models_v9/facet-search', { facetName: 'type' }],
    ]);
  });

  it("writes the Go service's own non-200 answer (a 422 refusal) with its status and body", async () => {
    go.answer = {
      status: 422,
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-feed-go-served': 'go' },
      body: '{"message":"This search is not allowed.","code":"search_refused","type":"invalid_request"}',
    };
    const got = await call();
    expect(got.status).toBe(422);
    expect(JSON.parse(got.ended!)).toEqual({
      message: 'This search is not allowed.',
      code: 'search_refused',
      type: 'invalid_request',
    });
  });

  it("writes the Go service's hand-back-off 503 as a 503, never a 404", async () => {
    go.answer = goHandBackOff('bearer-token');
    const got = await call();
    expect(got.status).toBe(503);
    expect(got.status).not.toBe(404);
    expect(got.headers['x-feed-go-handback-reason']).toBe('bearer-token');
    expect(JSON.parse(got.ended!)).toEqual({
      error: 'This service is temporarily unavailable — please retry.',
    });
    expect(go.seen).toHaveLength(1);
  });

  it('is its own 503, never a 404, on a 404 that is not the route', async () => {
    // The mux's own 404 (a release without the route): no x-feed-go-served.
    go.answer = {
      status: 404,
      headers: { 'content-type': 'text/plain' },
      body: '404 page not found',
    };
    const got = await call();
    expect(got.status).toBe(503);
    expect(got.headers['retry-after']).toBe('2');
    expect(JSON.parse(got.ended!)).toEqual({
      error: 'This service is temporarily unavailable — please retry.',
    });
    expect(go.seen).toHaveLength(1);
  });

  it('is a 503 with FEED_GO_PUBLIC_URL unset, and asks nothing', async () => {
    delete process.env.FEED_GO_PUBLIC_URL;
    resetFeedGoForwarderForTests();
    go.answer = goServed();
    const got = await call();
    expect(got.status).toBe(503);
    expect(got.status).not.toBe(404);
    expect(go.seen).toHaveLength(0);
  });
});

// The app reads `?token=` as the request's credential here (MixedAuthEndpoint's session read,
// readRequestBearerToken) and the Go route resolves an Authorization header (bearerToken), so the
// forwarder sends it as `Authorization: Bearer` (FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES).
describe('POST /api/search/* ?token= through the forwarder', () => {
  it('?token=k is forwarded as Authorization: Bearer k, the token taken out of the query', async () => {
    go.answer = goServed();
    await call({ query: 'token=k' });
    expect(go.seen).toHaveLength(1);
    expect(go.seen[0].url).toBe('/api/search/multi-search');
    expect(go.seen[0].headers.authorization).toBe('Bearer k');
  });

  it('control: with an Authorization header, the header is sent and ?token= is passed as received', async () => {
    go.answer = goServed();
    await call({ query: 'token=k', headers: { authorization: 'Bearer header-key' } });
    expect(go.seen).toHaveLength(1);
    expect(go.seen[0].url).toBe('/api/search/multi-search?token=k');
    expect(go.seen[0].headers.authorization).toBe('Bearer header-key');
  });
});

describe('what Node still answers before forwarding', () => {
  it("a method other than POST is the wrapper's 405, and nothing is forwarded", async () => {
    go.answer = goServed();
    const got = await call({ method: 'GET' });
    expect(got.status).toBe(405);
    expect(got.json).toEqual({ error: 'Method not allowed' });
    expect(go.seen).toHaveLength(0);
  });

  it("a banned session is the wrapper's 403, and nothing is forwarded", async () => {
    mockGetServerAuthSession.mockResolvedValue({
      user: { id: 9, bannedAt: new Date('2026-01-01T00:00:00.000Z') },
    });
    go.answer = goServed();
    const got = await call({ headers: { cookie: '__Secure-civitai-token=s' } });
    expect(got.status).toBe(403);
    expect(go.seen).toHaveLength(0);
  });

  // The Go service writes this answer itself (FEED_GO_SEARCH_ANSWER_REGION_BLOCKED,
  // writeSearchRegionBlocked in apps/feed-go/internal/server/sitesearch.go, whose test pins the same
  // literals): every header the wrapper and the policy set on a request with no credential, the
  // status and the body.
  it("a blocked region is the request policy's 451 with the wrapper's headers, and nothing is forwarded", async () => {
    mockRegionBlocked.mockReturnValue(true);
    go.answer = goServed();
    const got = await call({ path: ['indexes', 'tools_v2', 'search'], body: { q: 't' } });
    expect(got.status).toBe(451);
    expect(got.ended).toBe(
      '{"error":"Access to this service is not available in your region due to legal restrictions.","code":"REGION_BLOCKED"}'
    );
    expect(got.headers).toEqual({
      vary: 'Authorization',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'Authorization, Content-Type, *',
      'access-control-allow-methods': 'POST',
      'cache-control': 'public, s-maxage=300, stale-while-revalidate=150',
      'content-type': 'application/json',
    });
    expect(go.seen).toHaveLength(0);
  });

  it('control: the same request outside a blocked region is forwarded', async () => {
    go.answer = goServed();
    expect((await call()).status).toBe(200);
    expect(go.seen).toHaveLength(1);
  });
});
