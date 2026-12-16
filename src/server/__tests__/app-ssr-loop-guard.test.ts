/**
 * The same-URL loop guard across its seam: `_app.getInitialProps` counts the render and answers 429,
 * and the page's real `createServerSideProps` handler then does none of its work. Each case replays
 * Next's order on ONE real response: `_app`, then the page's getServerSideProps, then `_app` again
 * for the `/404` a `notFound` renders. Only process boundaries are mocked (the cache client, by the
 * shared setup); the settings bootstrap runs for real and finds no session.
 *
 * Lives outside `src/pages` deliberately: Next treats every file under there as a route.
 */
import type { ServerResponse } from 'node:http';
import type { GetServerSidePropsContext } from 'next';
import type { AppContext } from 'next/app';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { createRealApiPair } from '~/server/utils/__tests__/real-api-response';

import AppWithTRPC from '~/pages/_app';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

const getInitialProps = (AppWithTRPC as unknown as { getInitialProps: (c: AppContext) => unknown })
  .getInitialProps;

const resolver = vi.fn(async () => ({ notFound: true as const }));
const page = createServerSideProps({ resolver });

/** The cache's answer to the guard's MULTI: this window's count, then the three before it. */
let counts: [number, number, number, number];
const multiCalls: string[] = [];

beforeEach(() => {
  resolver.mockClear();
  multiCalls.length = 0;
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

async function serve(url: string, headers: Record<string, string> = {}) {
  const { req, res } = createRealApiPair({
    url,
    headers: {
      host: 'civitai.com',
      'cf-connecting-ip': '203.0.113.9',
      'user-agent': 'UA',
      ...headers,
    },
  });
  const response = res as unknown as ServerResponse;
  const noop = () => null;
  const app = (pathname: string) =>
    getInitialProps({
      Component: noop,
      AppTree: noop,
      router: { locales: ['en'] },
      ctx: { req, res, pathname, query: {}, asPath: url, AppTree: noop },
    } as unknown as AppContext);

  await app('/articles/[id]/[[...slug]]');
  const result = (await page({
    req,
    res,
    params: { id: '1' },
    query: {},
    resolvedUrl: url,
  } as unknown as GetServerSidePropsContext)) as { notFound?: boolean; props?: unknown };
  // Next renders /404 through `_app` again on the same request.
  if (result.notFound) await app('/404');
  return { response, result };
}

describe('_app same-URL loop guard', () => {
  it('a tripped render is answered 429 and the page does no data work', async () => {
    counts = [31, 31, 31, 0];
    const { response, result } = await serve('/articles/1/a');
    expect(response.statusCode).toBe(429);
    expect(response.getHeader('retry-after')).toBe('30');
    expect(response.headersSent).toBe(true);
    expect(resolver).not.toHaveBeenCalled();
    expect(result).toEqual({ props: {} });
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
    counts = [31, 31, 31, 31];
    const { response } = await serve('/articles/1/a', { 'x-nextjs-data': '1' });
    expect(response.statusCode).toBe(200);
    expect(multiCalls).toHaveLength(0);
    expect(resolver).toHaveBeenCalledTimes(1);
  });
});
