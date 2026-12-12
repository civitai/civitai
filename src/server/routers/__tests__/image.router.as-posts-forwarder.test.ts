import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetFeedGoForwarderForTests } from '~/server/trpc/feed-go-forwarder';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { imageRouter } from '../image.router';

/**
 * `image.getImagesAsPostsInfinite` after Node's implementation was deleted: the procedure keeps its
 * input schema and middleware, and answers through the thin forwarder to the Go feed service
 * (feed-go-forwarder.ts, apps/feed-go DESIGN.md §20). Driven through the real router and the real
 * forwarder; the Go service is a loopback server (the network is the only boundary).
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
  nextCursor: '40|7',
  items: [
    {
      postId: 7,
      pinned: false,
      sponsored: false,
      nsfwLevel: 1,
      createdAt: new Date('2026-11-02T03:04:05.000Z'),
      images: [{ id: 70, postId: 7 }],
      review: undefined,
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
          data: { code, httpStatus: status, path: 'image.getImagesAsPostsInfinite' },
        },
      },
    }),
  };
}

type Cache = { browserTTL: number; edgeTTL: number };
let lastCache: Cache | undefined;

/** A caller of the procedure; `req` is what the context carries (an SSR request has no query). */
function call(
  input: object,
  req: object = { headers: { host: 'civitai.example' }, query: {} },
  canViewNsfw = true,
  domain = 'green'
) {
  const ctx = {
    domain,
    user: undefined,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req,
    res: { setHeader: () => undefined },
    cache: { browserTTL: 60, edgeTTL: 60, staleWhileRevalidate: 30, canCache: true, skip: false },
    features: { imageIndexFeed: false, canViewNsfw, datapacketRead: false },
    track: {},
    ip: '127.0.0.1',
  };
  lastCache = ctx.cache;
  return imageRouter.createCaller(ctx as never).getImagesAsPostsInfinite(input as never);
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

const INPUT = { modelId: 3, modelVersionId: 30, limit: 50, browsingLevel: 1 };

describe('image.getImagesAsPostsInfinite through the forwarder', () => {
  it("returns the Go service's answer decoded, asking its public route with the input as sent", async () => {
    go.answer = goResult(PAGE);
    const value = await call(INPUT);
    expect(value).toEqual(PAGE);
    expect(value.items[0].createdAt).toBeInstanceOf(Date);
    expect(go.seen).toHaveLength(1);
    const [seen] = go.seen;
    expect(seen.method).toBe('GET');
    expect(seen.path).toBe('/api/trpc/image.getImagesAsPostsInfinite');
    // The raw input, not the schema's parsed output (which adds its defaults).
    expect(seen.input).toEqual({
      json: { modelId: 3, modelVersionId: 30, limit: 50, browsingLevel: 1 },
    });
    expect(seen.headers['x-feed-go-no-handback']).toBe('1');
    expect(seen.headers.host).toBe('civitai.example');
  });

  it('forwards a Hot sort as Most Reactions, and every other sort as sent', async () => {
    go.answer = goResult(PAGE);
    await call({ ...INPUT, sort: 'Hot' });
    await call({ ...INPUT, sort: 'Newest' });
    expect(go.seen.map((seen) => (seen.input as { json: { sort: string } }).json.sort)).toEqual([
      'Most Reactions',
      'Newest',
    ]);
  });

  it('forwards Newest and Oldest as Most Reactions where mature content is not viewable', async () => {
    go.answer = goResult(PAGE);
    const req = { headers: { host: 'civitai.example' }, query: {} };
    await call({ ...INPUT, sort: 'Newest', browsingLevel: 31 }, req, false);
    await call({ ...INPUT, sort: 'Oldest' }, req, false);
    expect(go.seen.map((seen) => (seen.input as { json: { sort: string } }).json.sort)).toEqual([
      'Most Reactions',
      'Most Reactions',
    ]);
  });

  it('does not edge-cache a withheld sort on a mature host, whose answer turns on the region', async () => {
    go.answer = goResult(PAGE);
    const req = { headers: { host: 'civitai.example' }, query: {} };
    await call({ ...INPUT, sort: 'Oldest' }, req, false, 'blue');
    expect(lastCache).toMatchObject({ edgeTTL: 0, browserTTL: 0 });
    await call({ ...INPUT, sort: 'Most Reactions' }, req, false, 'blue');
    expect(lastCache).toMatchObject({ edgeTTL: 60, browserTTL: 60 });
    await call({ ...INPUT, sort: 'Oldest' }, req, false, 'green');
    expect(lastCache).toMatchObject({ edgeTTL: 60, browserTTL: 60 });
  });

  it("throws the Go service's hand-back-off 503 as SERVICE_UNAVAILABLE, never NOT_FOUND", async () => {
    go.answer = goError(503, 'SERVICE_UNAVAILABLE', {
      'x-feed-go-handback-reason': 'gallery-settings-miss',
    });
    const code = await codeOf(call(INPUT));
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(code).not.toBe('NOT_FOUND');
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

  it('forwards a page SSR call, whose request carries no parsed query', async () => {
    go.answer = goResult(PAGE);
    const value = await call(INPUT, { headers: { host: 'civitai.example' } });
    expect(value).toEqual(PAGE);
    expect(go.seen).toHaveLength(1);
    // No Origin or Referer on an SSR call: the forwarder names the request's own site.
    expect(go.seen[0].headers.origin).toBe('https://civitai.example');
  });

  it('still refuses an input the schema rejects, without asking the Go service', async () => {
    go.answer = goResult(PAGE);
    const code = await codeOf(call({ ...INPUT, limit: 'many' }));
    expect(code).toBe('BAD_REQUEST');
    expect(go.seen).toHaveLength(0);
  });
});
