import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerSideHelpers } from '@trpc/react-query/server';
import superjson from 'superjson';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { imageRouter } from '~/server/routers/image.router';
import { router } from '~/server/trpc';
import { resetFeedGoForwarderForTests } from '~/server/trpc/feed-go-forwarder';
import {
  SSR_PREFETCH_MAX_IN_FLIGHT,
  SSR_PREFETCH_TIMEOUT_MS,
  prefetchWithinSsrBound,
} from '~/server/trpc/ssr-prefetch-bound';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * A page's `image.getInfinite` prefetch is bounded (ssr-prefetch-bound.ts): the procedure's forwarded
 * call gives up after 400 ms inside the bound, and past 16 bounded prefetches at once the prefetch is
 * skipped. Driven as the pages drive it: `prefetchWithinSsrBound(() =>
 * ssg.image.getInfinite.prefetchInfinite(input))` over tRPC's real server-side helpers, the real
 * image router and the real forwarder; the Go feed service is a loopback server whose answer can be
 * held (the network is the only boundary).
 */

const go = {
  /** Milliseconds the Go service holds each answer. */
  delayMs: 0,
  seen: 0,
  /** The headers of each request the Go service received, in order. */
  headers: [] as http.IncomingHttpHeaders[],
};
let server: http.Server;

const PAGE = {
  nextCursor: '1767312000000|9001',
  items: [{ id: 9001, postId: 4401, nsfwLevel: 1, user: { id: 77, username: 'creator' } }],
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    go.seen++;
    go.headers.push(req.headers);
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json', 'x-feed-go-served': 'go' });
      res.end(JSON.stringify({ result: { data: superjson.serialize(PAGE) } }));
    }, go.delayMs);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.FEED_GO_PUBLIC_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  resetFeedGoForwarderForTests();
});

afterAll(async () => {
  delete process.env.FEED_GO_PUBLIC_URL;
  resetFeedGoForwarderForTests();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  go.delayMs = 0;
  go.seen = 0;
  go.headers = [];
});

/** A page's helpers, as getServerProxySSGHelpers builds them (signed out; no parsed query). */
function pageHelpers(headers: Record<string, string> = { host: 'civitai.example' }) {
  return createServerSideHelpers({
    router: router({ image: imageRouter }),
    ctx: {
      user: undefined,
      acceptableOrigin: true,
      tokenScope: TokenScope.Full,
      apiKeyId: null,
      features: { canViewNsfw: true },
      track: {},
      ip: null,
      res: { setHeader: () => undefined },
      cache: null,
      req: { headers },
      signal: new AbortController().signal,
    } as never,
    transformer: superjson,
  });
}

const INPUT = { postId: 4401, pending: false, withMeta: false, include: [], browsingLevel: 1 };

/**
 * The prefetched pages a render carries to the browser: the successful queries, as the pages'
 * `dehydrateSsgState` keeps them (`shouldDehydrateQuery: status === 'success'`).
 */
function prefetched(ssg: ReturnType<typeof pageHelpers>) {
  return ssg.queryClient
    .getQueryCache()
    .getAll()
    .filter((q) => q.state.status === 'success')
    .map((q) => (q.state.data as { pages: unknown[] }).pages);
}

describe('the page prefetch bound', () => {
  it('pins the bound and the cap', () => {
    expect(SSR_PREFETCH_TIMEOUT_MS).toBe(400);
    expect(SSR_PREFETCH_MAX_IN_FLIGHT).toBe(16);
  });

  it('control: a fast answer is prefetched, and reaches the page state', async () => {
    const ssg = pageHelpers();
    expect(await prefetchWithinSsrBound(() => ssg.image.getInfinite.prefetchInfinite(INPUT))).toBe(
      true
    );
    expect(go.seen).toBe(1);
    expect(prefetched(ssg)).toEqual([[PAGE]]);
  });

  it('a slow answer leaves the prefetch empty within the bound, and the page goes on', async () => {
    go.delayMs = 3_000;
    const ssg = pageHelpers();
    const started = Date.now();
    // Resolves (never rejects): the page's getServerSideProps carries on.
    const asked = await prefetchWithinSsrBound(() => ssg.image.getInfinite.prefetchInfinite(INPUT));
    const took = Date.now() - started;
    expect(asked).toBe(true);
    expect(go.seen).toBe(1);
    expect(took).toBeGreaterThanOrEqual(SSR_PREFETCH_TIMEOUT_MS - 50);
    expect(took).toBeLessThan(2_000);
    // Nothing for the browser to hydrate: it loads the feed itself.
    expect(prefetched(ssg)).toEqual([]);
  });

  it('only the page prefetch is bounded: the same slow answer is waited for outside it', async () => {
    go.delayMs = 900; // past the page bound, well inside the route's 91 s
    const ssg = pageHelpers();
    await ssg.image.getInfinite.prefetchInfinite(INPUT);
    expect(go.seen).toBe(1);
    expect(prefetched(ssg)).toEqual([[PAGE]]);
  });

  // A visitor who arrives from an external link brings its Referer to the page request. The Go
  // service's origin check refuses that, so the page prefetch names its own site instead (the app's
  // own render never applied that check to its in-process calls).
  it('a page prefetch names its own site, whatever Referer the visitor brought', async () => {
    const external = {
      host: 'civitai.example',
      referer: 'https://external.example/some/post',
      cookie: '__Secure-civ-token=a.b.c',
    };
    const ssg = pageHelpers(external);
    await prefetchWithinSsrBound(() => ssg.image.getInfinite.prefetchInfinite(INPUT));
    expect(go.seen).toBe(1);
    expect(go.headers[0].origin).toBe('https://civitai.example');
    expect(go.headers[0].referer).toBeUndefined();
    expect(go.headers[0].cookie).toBe('__Secure-civ-token=a.b.c');
    expect(prefetched(ssg)).toEqual([[PAGE]]);
  });

  it('control: a call outside a page prefetch forwards its own Origin and Referer as received', async () => {
    const crossSite = {
      host: 'civitai.example',
      origin: 'https://external.example',
      referer: 'https://external.example/some/post',
    };
    const ssg = pageHelpers(crossSite);
    await ssg.image.getInfinite.prefetchInfinite(INPUT);
    expect(go.seen).toBe(1);
    expect(go.headers[0].origin).toBe('https://external.example');
    expect(go.headers[0].referer).toBe('https://external.example/some/post');
  });

  it(`skips a prefetch past ${SSR_PREFETCH_MAX_IN_FLIGHT} at once, asking nothing for it`, async () => {
    go.delayMs = 3_000;
    const pages = Array.from({ length: SSR_PREFETCH_MAX_IN_FLIGHT + 1 }, () => pageHelpers());
    const runs = pages.map((ssg) =>
      prefetchWithinSsrBound(() => ssg.image.getInfinite.prefetchInfinite(INPUT))
    );
    const asked = await Promise.all(runs);
    expect(asked.filter(Boolean)).toHaveLength(SSR_PREFETCH_MAX_IN_FLIGHT);
    expect(asked[SSR_PREFETCH_MAX_IN_FLIGHT]).toBe(false);
    expect(go.seen).toBe(SSR_PREFETCH_MAX_IN_FLIGHT);
    for (const ssg of pages) expect(prefetched(ssg)).toEqual([]);
    // The slots are given back: the next prefetch asks again (a fast answer, used).
    go.delayMs = 0;
    const next = pageHelpers();
    expect(await prefetchWithinSsrBound(() => next.image.getInfinite.prefetchInfinite(INPUT))).toBe(
      true
    );
    expect(prefetched(next)).toEqual([[PAGE]]);
  });
});
