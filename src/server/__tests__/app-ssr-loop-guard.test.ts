/**
 * The same-URL loop guard across its seam: `_app.getInitialProps` counts the render and answers 429,
 * and the page's real `createServerSideProps` handler then does none of its work. Each case replays
 * Next's order on ONE real response: `_app`, then the page's getServerSideProps, then `_app` again
 * for the `/404` a `notFound` renders. Only process boundaries are mocked (the cache client, by the
 * shared setup); the settings bootstrap runs for real and finds no session, so every request here
 * is anonymous and trips past the anonymous maximum (more than 60 per 10s window).
 *
 * Lives outside `src/pages` deliberately: Next treats every file under there as a route.
 */
import type { ServerResponse } from 'node:http';
import type { GetServerSidePropsContext } from 'next';
import type { AppContext } from 'next/app';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { createRealApiPair } from '~/server/utils/__tests__/real-api-response';

import type * as FliptClient from '~/server/flipt/client';

// A process boundary (the Flipt client), passed through unchanged: every call is logged, so a test
// can see which of `_app`'s flag reads ran while the guard's MULTI was in flight.
const flipCalls = vi.hoisted(() => ({ log: [] as string[] }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const real = await importOriginal<typeof FliptClient>();
  const wrapped: Record<string, unknown> = { ...real };
  for (const [name, value] of Object.entries(real)) {
    if (typeof value === 'function' && name !== 'FLIPT_FEATURE_FLAGS') {
      wrapped[name] = (...args: unknown[]) => {
        flipCalls.log.push(`flipt:${name}:${String(args[0])}`);
        return (value as (...a: unknown[]) => unknown)(...args);
      };
    }
  }
  return wrapped;
});

import AppWithTRPC from '~/pages/_app';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

const getInitialProps = (AppWithTRPC as unknown as { getInitialProps: (c: AppContext) => unknown })
  .getInitialProps;

const resolver = vi.fn(async () => ({ notFound: true as const }));
const page = createServerSideProps({ resolver });

/** The cache's answer to the guard's MULTI: this window's count, then the three before it. */
let counts: [number, number, number, number];
const multiCalls: string[] = [];
/** How long the cache takes to answer, in ms (under the guard's 50ms deadline). */
let execDelayMs = 0;
const realSetTimeout = globalThis.setTimeout;

const MULTI_START = 'multi:start';
const MULTI_END = 'multi:end';
const TRIPPING: [number, number, number, number] = [61, 61, 61, 0];
const ARTICLE = '/articles/[id]/[[...slug]]';

beforeEach(() => {
  resolver.mockClear();
  multiCalls.length = 0;
  execDelayMs = 0;
  flipCalls.log.length = 0;
  redisMock.redis.multi.mockImplementation(() => {
    let current = '';
    const chain = {
      incr: vi.fn((key: string) => {
        current = key;
        return chain;
      }),
      expire: vi.fn(() => chain),
      get: vi.fn(() => chain),
      exec: vi.fn(async () => {
        if (current.includes('same-url-loop')) multiCalls.push(current);
        flipCalls.log.push(MULTI_START);
        if (execDelayMs > 0) await new Promise((resolve) => realSetTimeout(resolve, execDelayMs));
        flipCalls.log.push(MULTI_END);
        const [c0, c1, c2, c3] = counts;
        return [c0, 1, String(c1), String(c2), String(c3)];
      }),
    };
    return chain;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 }))
  );
});

function appFor(req: unknown, res: unknown, url: string) {
  const noop = () => null;
  return (pathname: string) =>
    getInitialProps({
      Component: noop,
      AppTree: noop,
      router: { locales: ['en'] },
      ctx: { req, res, pathname, query: {}, asPath: url, AppTree: noop },
    } as unknown as AppContext);
}

function pairFor(url: string, headers: Record<string, string> = {}) {
  return createRealApiPair({
    url,
    headers: {
      host: 'civitai.com',
      'cf-connecting-ip': '203.0.113.9',
      'user-agent': 'UA',
      ...headers,
    },
  });
}

async function serve(url: string, headers: Record<string, string> = {}, pathname = ARTICLE) {
  const { req, res } = pairFor(url, headers);
  const response = res as unknown as ServerResponse;
  const app = appFor(req, res, url);

  await app(pathname);
  const result = (await page({
    req,
    res,
    params: { id: '1' },
    query: {},
    resolvedUrl: url,
  } as unknown as GetServerSidePropsContext)) as { notFound?: boolean; props?: unknown };
  // Next renders /404 through `_app` again on the same request.
  if (result.notFound) await app('/404');
  return { response, result, app };
}

describe('_app same-URL loop guard', () => {
  it('a tripped render is answered 429 and the page does no data work', async () => {
    counts = TRIPPING;
    const { response, result } = await serve('/articles/1/a');
    expect(response.statusCode).toBe(429);
    expect(response.getHeader('retry-after')).toBe('30');
    expect(response.headersSent).toBe(true);
    expect(resolver).not.toHaveBeenCalled();
    expect(result).toEqual({ props: {} });
    expect(multiCalls).toHaveLength(1);
  });

  it('an anonymous viewer under the anonymous maximum is not tripped', async () => {
    counts = [45, 45, 45, 45];
    const { response } = await serve('/articles/1/a');
    expect(response.statusCode).toBe(200);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(multiCalls).toHaveLength(1);
  });

  it('an untripped render goes on to the page, and is counted once despite the /404 re-run', async () => {
    counts = [5, 0, 0, 0];
    const { response, result } = await serve('/articles/1/a');
    expect(response.statusCode).toBe(200);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ notFound: true });
    expect(multiCalls).toHaveLength(1);
  });

  it('a /_next/data navigation is never counted', async () => {
    counts = TRIPPING;
    const { response } = await serve('/articles/1/a', { 'x-nextjs-data': '1' });
    expect(response.statusCode).toBe(200);
    expect(multiCalls).toHaveLength(0);
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('a page with its own getServerSideProps is never counted', async () => {
    counts = TRIPPING;
    const { req, res } = pairFor('/sitemap-models.xml');
    await appFor(req, res, '/sitemap-models.xml')('/sitemap-models.xml');
    expect((res as unknown as ServerResponse).statusCode).toBe(200);
    expect((res as unknown as ServerResponse).headersSent).toBe(false);
    expect(multiCalls).toHaveLength(0);
  });

  it('a re-entry after a trip (/_error) returns at once with empty props', async () => {
    counts = TRIPPING;
    const { response, app } = await serve('/articles/1/a');
    expect(response.statusCode).toBe(429);
    expect(await app('/_error')).toEqual({ pageProps: {} });
    expect(multiCalls).toHaveLength(1);
  });

  it("the count's round trip overlaps _app's own work instead of blocking it", async () => {
    counts = [5, 0, 0, 0];
    execDelayMs = 30;
    const { response } = await serve('/articles/1/a');
    expect(response.statusCode).toBe(200);
    expect(multiCalls).toHaveLength(1);
    // `_app`'s feature-flag reads ran while the MULTI was still in flight.
    const log = flipCalls.log;
    const start = log.indexOf(MULTI_START);
    const end = log.indexOf(MULTI_END);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const during = log
      .slice(start + 1, end)
      .filter((entry) => entry.startsWith('flipt:') && !entry.includes('ssr-same-url-loop-guard'));
    expect(during.length).toBeGreaterThan(0);
  });
});
