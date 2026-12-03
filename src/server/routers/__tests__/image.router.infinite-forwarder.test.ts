import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetFeedGoForwarderForTests } from '~/server/trpc/feed-go-forwarder';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { imageRouter } from '../image.router';

/**
 * `image.getInfinite` after Node's implementation was deleted: the procedure keeps its input schema and
 * middleware, and answers through the thin forwarder to the Go feed service (feed-go-forwarder.ts,
 * apps/feed-go DESIGN.md §20.4). Driven through the real router and the real forwarder; the Go service
 * is a loopback server (the network is the only boundary).
 */

type Seen = { method: string; path: string; input: unknown; headers: http.IncomingHttpHeaders };
type Answer = { status: number; headers: Record<string, string>; body: string };

const go = {
  seen: [] as Seen[],
  answer: { status: 200, headers: {}, body: '' } as Answer,
};
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://go.test');
    const raw = url.searchParams.get('input');
    go.seen.push({
      method: req.method ?? '',
      path: url.pathname,
      input: raw === null ? undefined : JSON.parse(raw),
      headers: req.headers,
    });
    res.writeHead(go.answer.status, go.answer.headers);
    res.end(go.answer.body);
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

const PAGE = {
  nextCursor: '1767312000000|9001',
  source: 'feed',
  items: [
    {
      id: 9001,
      postId: 4401,
      nsfwLevel: 1,
      publishedAt: new Date('2026-11-02T03:04:05.000Z'),
      user: { id: 77, username: 'creator' },
    },
  ],
};

function goResult(value: unknown): Answer {
  return {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-feed-go-served': 'go' },
    body: JSON.stringify({ result: { data: superjson.serialize(value) } }),
  };
}

/** The Go service's tRPC error envelope, as trpc.WriteAppError writes it. */
function goError(status: number, code: string, headers: Record<string, string> = {}): Answer {
  return {
    status,
    headers: { 'content-type': 'application/json', 'x-feed-go-served': 'go', ...headers },
    body: JSON.stringify({
      error: {
        json: {
          message: 'This service is temporarily unavailable — please retry.',
          code: -32603,
          data: { code, httpStatus: status, path: 'image.getInfinite' },
        },
      },
    }),
  };
}

type Viewer = { user?: object; tokenScope?: bigint };

/** A caller of the procedure; `req` is what the context carries (an SSR request has no query). */
function call(
  input: object,
  req: object = { headers: { host: 'civitai.example' }, query: {} },
  viewer: Viewer = {}
) {
  const ctx = {
    user: viewer.user,
    acceptableOrigin: true,
    tokenScope: viewer.tokenScope ?? TokenScope.Full,
    apiKeyId: null,
    req,
    res: { setHeader: () => undefined },
    cache: { browserTTL: 60, edgeTTL: 60, staleWhileRevalidate: 30, canCache: true, skip: false },
    features: { canViewNsfw: true },
    track: {},
    ip: '127.0.0.1',
  };
  return imageRouter.createCaller(ctx as never).getInfinite(input as never);
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(TRPCError);
    return (err as TRPCError).code;
  }
  throw new Error('resolved; want a TRPCError');
}

const INPUT = {
  limit: 20,
  browsingLevel: 1,
  period: 'Week',
  sort: 'Newest',
  include: ['cosmetics'],
};

describe('image.getInfinite through the forwarder', () => {
  it("returns the Go service's answer decoded, asking its public route with the input as sent", async () => {
    go.answer = goResult(PAGE);
    const value = await call(INPUT);
    expect(value).toEqual(PAGE);
    expect(value.items[0].publishedAt).toBeInstanceOf(Date);
    expect(go.seen).toHaveLength(1);
    const [seen] = go.seen;
    expect(seen.method).toBe('GET');
    expect(seen.path).toBe('/api/trpc/image.getInfinite');
    // The raw input, not the schema's parsed output (which adds its defaults: types, withMeta...).
    expect(seen.input).toEqual({
      json: {
        limit: 20,
        browsingLevel: 1,
        period: 'Week',
        sort: 'Newest',
        include: ['cosmetics'],
      },
    });
    expect(seen.headers['x-feed-go-no-handback']).toBe('1');
    expect(seen.headers.host).toBe('civitai.example');
  });

  it('forwards the caller’s session cookie, and no other cookie', async () => {
    go.answer = goResult(PAGE);
    await call(INPUT, {
      headers: { host: 'civitai.example', cookie: 'theme=dark; __Secure-civ-token=a.b.c' },
      query: {},
    });
    expect(go.seen[0].headers.cookie).toBe('__Secure-civ-token=a.b.c');
  });

  it("throws the Go service's hand-back-off 503 as SERVICE_UNAVAILABLE, never NOT_FOUND", async () => {
    go.answer = goError(503, 'SERVICE_UNAVAILABLE', {
      'x-feed-go-handback-reason': 'input-include',
    });
    const code = await codeOf(call(INPUT));
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(code).not.toBe('NOT_FOUND');
    expect(go.seen).toHaveLength(1);
  });

  it("throws the Go service's own BAD_REQUEST with its code", async () => {
    go.answer = goError(400, 'BAD_REQUEST');
    expect(await codeOf(call(INPUT))).toBe('BAD_REQUEST');
    expect(go.seen).toHaveLength(1);
  });

  it('is SERVICE_UNAVAILABLE, never NOT_FOUND, on a 404 that is not the route', async () => {
    // The mux's own 404 (a release without the route): no x-feed-go-served.
    go.answer = {
      status: 404,
      headers: { 'content-type': 'text/plain' },
      body: '404 page not found',
    };
    const code = await codeOf(call(INPUT));
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(code).not.toBe('NOT_FOUND');
    expect(go.seen).toHaveLength(1);
  });

  it('is SERVICE_UNAVAILABLE with FEED_GO_PUBLIC_URL unset, and asks nothing', async () => {
    delete process.env.FEED_GO_PUBLIC_URL;
    resetFeedGoForwarderForTests();
    go.answer = goResult(PAGE);
    const code = await codeOf(call(INPUT));
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(code).not.toBe('NOT_FOUND');
    expect(go.seen).toHaveLength(0);
  });

  it('forwards a page SSR prefetch, whose request carries no parsed query', async () => {
    go.answer = goResult(PAGE);
    const value = await call(
      { postId: 4401, pending: false, withMeta: false, include: [] },
      {
        headers: { host: 'civitai.example' },
      }
    );
    expect(value).toEqual(PAGE);
    expect(go.seen).toHaveLength(1);
    // No Origin or Referer on an SSR call: the forwarder names the request's own site.
    expect(go.seen[0].headers.origin).toBe('https://civitai.example');
  });

  it('still refuses an input the schema rejects, without asking the Go service', async () => {
    go.answer = goResult(PAGE);
    // `limit` is at most 200 on image.getInfinite's input.
    const code = await codeOf(call({ ...INPUT, limit: 500 }));
    expect(code).toBe('BAD_REQUEST');
    expect(go.seen).toHaveLength(0);
  });

  it('still refuses a token without the media scope, without asking the Go service', async () => {
    go.answer = goResult(PAGE);
    const code = await codeOf(
      call(INPUT, undefined, {
        user: { id: 5, isModerator: false, username: 'viewer' },
        tokenScope: TokenScope.ModelsRead,
      })
    );
    expect(code).toBe('FORBIDDEN');
    expect(go.seen).toHaveLength(0);
  });
});
