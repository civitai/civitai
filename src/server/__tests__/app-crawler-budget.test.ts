/**
 * The crawler budget across its page seam: `_app.getInitialProps` counts a known crawler's render
 * and answers 429 past the budget, and the page's real `createServerSideProps` handler then does
 * none of its work. Each case replays Next's order on ONE real response: `_app`, then the page's
 * getServerSideProps, then `_app` again for the `/404` a `notFound` renders. Only the cache client
 * is mocked (by the shared setup); the window count is the cache's INCRBY reply.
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

const SOGOU = 'Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)';
const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const BROWSER =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const ARTICLE = '/articles/[id]/[[...slug]]';

/** The cache's INCRBY reply: this family's page renders in the window, including this one. */
let windowCount = 1;
const budgetKeys: string[] = [];

beforeEach(() => {
  resolver.mockClear();
  budgetKeys.length = 0;
  windowCount = 1;
  redisMock.redis.incrBy.mockImplementation(async (key: string) => {
    if (key.includes('crawler-budget')) budgetKeys.push(key);
    return windowCount;
  });
  redisMock.redis.ttl.mockImplementation(async () => 10);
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

async function serve(userAgent: string, url = '/articles/1/a', pathname = ARTICLE) {
  const { req, res } = createRealApiPair({
    url,
    headers: { host: 'civitai.com', 'cf-connecting-ip': '203.0.113.9', 'user-agent': userAgent },
  });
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
  if (result.notFound) await app('/404');
  return { response, result, app };
}

describe('_app crawler budget', () => {
  it('a crawler render over the budget is answered 429 and the page does no data work', async () => {
    windowCount = 21;
    const { response, result, app } = await serve(SOGOU);
    expect(response.statusCode).toBe(429);
    expect(response.getHeader('retry-after')).toBe('30');
    expect(response.getHeader('cache-control')).toBe('private, no-store');
    expect(resolver).not.toHaveBeenCalled();
    expect(result).toEqual({ props: {} });
    expect(budgetKeys).toEqual([expect.stringMatching(/crawler-budget:page:sogou$/)]);
    // A `/_error` re-entry returns at once and counts nothing.
    expect(await app('/_error')).toEqual({ pageProps: {} });
    expect(budgetKeys).toHaveLength(1);
  });

  it('a crawler render at the budget goes on to the page, counted once despite the /404 re-run', async () => {
    windowCount = 20;
    const { response, result } = await serve(SOGOU);
    expect(response.statusCode).toBe(200);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ notFound: true });
    expect(budgetKeys).toHaveLength(1);
  });

  it.each([
    ['Googlebot', GOOGLEBOT],
    ['a browser', BROWSER],
  ])('%s is never counted', async (_label, ua) => {
    windowCount = 1_000;
    const { response } = await serve(ua);
    expect(response.statusCode).toBe(200);
    expect(budgetKeys).toHaveLength(0);
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('a crawler fetching robots.txt is never counted', async () => {
    windowCount = 1_000;
    const { req, res } = createRealApiPair({
      url: '/robots.txt',
      headers: { host: 'civitai.com', 'user-agent': SOGOU },
    });
    await appFor(req, res, '/robots.txt')('/robots.txt');
    expect((res as unknown as ServerResponse).headersSent).toBe(false);
    expect(budgetKeys).toHaveLength(0);
  });
});
