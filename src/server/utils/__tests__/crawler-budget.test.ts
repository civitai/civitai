import type { IncomingMessage, ServerResponse } from 'http';
import type { FixedWindowCounter } from '@civitai/redis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crawlerBudgetStoreErrorCounter } from '~/server/prom/crawler-budget.metrics';
import {
  crawlerBudgetFlagOn,
  crawlerBudgetKey,
  finishCrawlerPageBudget,
  isCrawlerOverBudget,
  refuseCrawlerTrpcRequest,
  startCrawlerPageBudget,
} from '~/server/utils/crawler-budget.server';
import {
  CRAWLER_BUDGET_PER_WINDOW,
  CRAWLER_FAMILIES,
  matchCrawlerFamily,
} from '~/shared/constants/crawler-budget.constants';

/**
 * The crawler budget: which user agents it matches, how it counts a fixed window, the kill switch,
 * and that every failure lets the request through. Dependencies are injected (the window store,
 * the kill switch, the budgets); nothing of this repo is mocked.
 */

const SOGOU = 'Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)';
const BAIDU = 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)';
const BYTESPIDER =
  'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)';
const EXA = 'Mozilla/5.0 (compatible; ExaSearchBot/1.0; +https://exa.ai)';
const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const BINGBOT =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36';
const BROWSER =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

describe('matchCrawlerFamily', () => {
  it.each([
    [SOGOU, 'sogou'],
    [BAIDU, 'baidu'],
    [BYTESPIDER, 'bytespider'],
    [EXA, 'exa'],
    // Case-insensitive.
    ['SOGOU WEB SPIDER/4.0', 'sogou'],
    ['mozilla/5.0 (compatible; baiduspider-render/2.0)', 'baidu'],
    // A repeated header is matched across its values.
    [['Mozilla/5.0', 'ExaSearchBot/1.0'], 'exa'],
  ])('%j is %s', (ua, family) => {
    expect(matchCrawlerFamily(ua)).toBe(family);
  });

  it.each([
    [GOOGLEBOT],
    [BINGBOT],
    [BROWSER],
    // Another Sogou product token, not the web spider.
    ['Sogou Pic Spider/3.0(+http://www.sogou.com/docs/help/webmasters.htm#07)'],
    [''],
    [undefined],
    [null],
  ])('%j is no family', (ua) => {
    expect(matchCrawlerFamily(ua)).toBeNull();
  });

  it('lists exactly these families, and nothing like Googlebot or bingbot', () => {
    expect(CRAWLER_FAMILIES).toEqual([
      { family: 'sogou', userAgent: 'Sogou web spider' },
      { family: 'baidu', userAgent: 'Baiduspider' },
      { family: 'bytespider', userAgent: 'Bytespider' },
      { family: 'exa', userAgent: 'ExaSearchBot' },
    ]);
  });

  it('budgets 20 page renders and 200 tRPC requests per window', () => {
    expect(CRAWLER_BUDGET_PER_WINDOW).toEqual({ page: 20, trpc: 200 });
  });
});

/** An in-memory window store with Redis's INCRBY / EXPIRE / TTL contract over a fake clock. */
function memoryStore() {
  let nowMs = 1_765_000_000_000;
  const store = new Map<string, { count: number; expiresAt: number | null }>();
  const live = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= nowMs) store.delete(key);
    return store.get(key);
  };
  const counter = {
    incrBy: vi.fn(async (key: string, by: number) => {
      const entry = live(key) ?? { count: 0, expiresAt: null };
      entry.count += by;
      store.set(key, entry);
      return entry.count;
    }),
    expire: vi.fn(async (key: string, seconds: number) => {
      const entry = live(key);
      if (entry) entry.expiresAt = nowMs + seconds * 1000;
      return true;
    }),
    ttl: vi.fn(async (key: string) => {
      const entry = live(key);
      if (!entry) return -2;
      if (entry.expiresAt === null) return -1;
      return Math.ceil((entry.expiresAt - nowMs) / 1000);
    }),
  };
  return {
    counter: counter as unknown as FixedWindowCounter & typeof counter,
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

const ON = () => true;
// Distinct from each other and from the production budgets (20 / 200), so a budget read from the
// wrong surface or a hard-coded production number shows.
const FIXTURE_BUDGETS = { page: 3, trpc: 7 };

async function run(n: number, check: () => Promise<boolean>): Promise<boolean[]> {
  const out: boolean[] = [];
  for (let i = 0; i < n; i++) out.push(await check());
  return out;
}

describe('isCrawlerOverBudget', () => {
  it('admits exactly the budget per window and refuses the next request', async () => {
    const { counter } = memoryStore();
    const page = () =>
      isCrawlerOverBudget('sogou', 'page', { counter, enabled: ON, budgets: FIXTURE_BUDGETS });
    expect(await run(5, page)).toEqual([false, false, false, true, true]);

    const trpc = () =>
      isCrawlerOverBudget('sogou', 'trpc', { counter, enabled: ON, budgets: FIXTURE_BUDGETS });
    expect(await run(9, trpc)).toEqual([...Array(7).fill(false), true, true]);
  });

  it('uses the production budgets by default: the 21st page render and the 201st tRPC request', async () => {
    const { counter } = memoryStore();
    const page = () => isCrawlerOverBudget('baidu', 'page', { counter, enabled: ON });
    const pages = await run(22, page);
    expect(pages.indexOf(true)).toBe(20);
    expect(pages.slice(20)).toEqual([true, true]);

    const trpc = () => isCrawlerOverBudget('baidu', 'trpc', { counter, enabled: ON });
    const calls = await run(202, trpc);
    expect(calls.indexOf(true)).toBe(200);
  });

  it('starts a new window after 10 seconds, not before', async () => {
    const { counter, advance } = memoryStore();
    const page = () =>
      isCrawlerOverBudget('sogou', 'page', { counter, enabled: ON, budgets: FIXTURE_BUDGETS });
    expect(await run(4, page)).toEqual([false, false, false, true]);
    advance(9_000);
    expect(await page()).toBe(true);
    advance(1_500);
    expect(await run(4, page)).toEqual([false, false, false, true]);
  });

  it('counts each family and each surface on its own key', async () => {
    const { counter } = memoryStore();
    const check = (family: 'sogou' | 'exa', surface: 'page' | 'trpc') =>
      isCrawlerOverBudget(family, surface, { counter, enabled: ON, budgets: FIXTURE_BUDGETS });
    await run(4, () => check('sogou', 'page'));
    expect(await check('exa', 'page')).toBe(false);
    expect(await check('sogou', 'trpc')).toBe(false);
    expect(counter.incrBy.mock.calls.map(([key]) => key)).toEqual([
      ...Array(4).fill(crawlerBudgetKey('page', 'sogou')),
      crawlerBudgetKey('page', 'exa'),
      crawlerBudgetKey('trpc', 'sogou'),
    ]);
    expect(crawlerBudgetKey('trpc', 'sogou')).toMatch(/crawler-budget:trpc:sogou$/);
  });

  it('fails open on a store error', async () => {
    const { counter } = memoryStore();
    counter.incrBy.mockRejectedValue(new Error('CLUSTERDOWN'));
    expect(
      await isCrawlerOverBudget('sogou', 'page', {
        counter,
        enabled: ON,
        budgets: { page: 0, trpc: 0 },
      })
    ).toBe(false);
  });

  it('fails open on a reply that is not a count', async () => {
    const { counter } = memoryStore();
    counter.incrBy.mockResolvedValue(undefined as unknown as number);
    expect(
      await isCrawlerOverBudget('sogou', 'page', {
        counter,
        enabled: ON,
        budgets: { page: 0, trpc: 0 },
      })
    ).toBe(false);
  });

  describe('store failures are counted (crawler_budget_store_errors_total)', () => {
    const storeErrors = async (op?: string) =>
      (await crawlerBudgetStoreErrorCounter.get()).values
        .filter((v) => op === undefined || v.labels.op === op)
        .reduce((sum, v) => sum + v.value, 0);
    const check = (counter: FixedWindowCounter) =>
      isCrawlerOverBudget('sogou', 'page', { counter, enabled: ON, budgets: OVER_BUDGET });
    const OVER_BUDGET = { page: 0, trpc: 0 };

    it('an incrBy that throws: admitted, and counted once as op=incrBy', async () => {
      const { counter } = memoryStore();
      counter.incrBy.mockRejectedValue(new Error('WRONGTYPE'));
      const [all, incr] = [await storeErrors(), await storeErrors('incrBy')];
      expect(await check(counter)).toBe(false);
      expect((await storeErrors()) - all).toBe(1);
      expect((await storeErrors('incrBy')) - incr).toBe(1);
    });

    it('an incrBy that answers no count: admitted, and counted once as op=incrBy', async () => {
      const { counter } = memoryStore();
      counter.incrBy.mockResolvedValue('OK' as unknown as number);
      const [all, incr] = [await storeErrors(), await storeErrors('incrBy')];
      expect(await check(counter)).toBe(false);
      expect((await storeErrors()) - all).toBe(1);
      expect((await storeErrors('incrBy')) - incr).toBe(1);
    });

    it('a ttl that throws: admitted, and counted once as op=ttl', async () => {
      const { counter } = memoryStore();
      // A count past 1 makes the helper read the TTL.
      counter.incrBy.mockResolvedValue(5);
      counter.ttl.mockRejectedValue(new Error('WRONGTYPE'));
      const [all, ttl] = [await storeErrors(), await storeErrors('ttl')];
      expect(await check(counter)).toBe(false);
      expect((await storeErrors()) - all).toBe(1);
      expect((await storeErrors('ttl')) - ttl).toBe(1);
    });

    it('a healthy store, within and over the budget, counts nothing', async () => {
      const { counter } = memoryStore();
      const all = await storeErrors();
      const page = () =>
        isCrawlerOverBudget('sogou', 'page', { counter, enabled: ON, budgets: FIXTURE_BUDGETS });
      expect(await run(5, page)).toEqual([false, false, false, true, true]);
      expect((await storeErrors()) - all).toBe(0);
    });
  });

  describe('when the store never answers', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('fails open at the 50ms deadline: still waiting at 49ms, admitted at 50ms', async () => {
      const { counter } = memoryStore();
      counter.incrBy.mockImplementation(() => new Promise<number>(() => undefined));
      let over: boolean | undefined;
      void isCrawlerOverBudget('sogou', 'page', {
        counter,
        enabled: ON,
        budgets: { page: 0, trpc: 0 },
      }).then((v) => {
        over = v;
      });
      // On injected time, so the bound is exact: a shorter deadline settles by 49ms, a longer one
      // (100ms, 300ms) has not settled at 50ms.
      await vi.advanceTimersByTimeAsync(49);
      expect(counter.incrBy).toHaveBeenCalledTimes(1);
      expect(over).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(over).toBe(false);
    });
  });

  it('kill switch off: never counts', async () => {
    const { counter } = memoryStore();
    expect(
      await isCrawlerOverBudget('sogou', 'page', {
        counter,
        enabled: () => false,
        budgets: { page: 0, trpc: 0 },
      })
    ).toBe(false);
    expect(counter.incrBy).not.toHaveBeenCalled();
  });

  it('with no flag client (the flag unreadable), the default kill switch reads ON', async () => {
    const { counter } = memoryStore();
    expect(
      await isCrawlerOverBudget('sogou', 'page', { counter, budgets: { page: 0, trpc: 0 } })
    ).toBe(true);
    expect(counter.incrBy).toHaveBeenCalledTimes(1);
  });
});

describe('crawlerBudgetFlagOn', () => {
  it.each([
    ['missing (null)', () => null, true],
    ['missing (undefined)', () => undefined, true],
    [
      'unreadable (throws)',
      () => {
        throw new Error('flipt down');
      },
      true,
    ],
    ['true', () => true, true],
    ['false', () => false, false],
  ])('%s', (_label, read, on) => {
    expect(crawlerBudgetFlagOn(read as () => boolean | null)).toBe(on);
  });
});

function pair(url: string, headers: Record<string, string> = {}, method = 'GET') {
  const req = {
    method,
    url,
    headers: { 'user-agent': SOGOU, ...headers },
  } as unknown as IncomingMessage;
  const res = {
    statusCode: 200,
    headersSent: false,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body?: string) {
      this.body = body;
      this.headersSent = true;
    },
  };
  return { req, res };
}

const OVER = { page: 0, trpc: 0 };
const ARTICLE = '/articles/[id]/[[...slug]]';

describe('page renders', () => {
  it('answers 429 with Retry-After 30, never stored by a shared cache', async () => {
    const { counter } = memoryStore();
    const { req, res } = pair('/articles/1/a');
    const pending = startCrawlerPageBudget({
      req,
      pathname: ARTICLE,
      family: 'sogou',
      counter,
      enabled: ON,
      budgets: OVER,
    });
    expect(await finishCrawlerPageBudget(res as unknown as ServerResponse, pending)).toBe(true);
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toBe(
      'Too many requests from this crawler. Please slow down and try again later.'
    );
  });

  it('within the budget, does not answer', async () => {
    const { counter } = memoryStore();
    const { req, res } = pair('/articles/1/a');
    const pending = startCrawlerPageBudget({
      req,
      pathname: ARTICLE,
      family: 'sogou',
      counter,
      enabled: ON,
      budgets: FIXTURE_BUDGETS,
    });
    expect(await finishCrawlerPageBudget(res as unknown as ServerResponse, pending)).toBe(false);
    expect(res.headersSent).toBe(false);
    expect(counter.incrBy).toHaveBeenCalledTimes(1);
  });

  it('a response something else already answered wins', async () => {
    const { counter } = memoryStore();
    const { req, res } = pair('/articles/1/a');
    const pending = startCrawlerPageBudget({
      req,
      pathname: ARTICLE,
      family: 'sogou',
      counter,
      enabled: ON,
      budgets: OVER,
    });
    res.end();
    expect(await finishCrawlerPageBudget(res as unknown as ServerResponse, pending)).toBe(false);
    expect(res.statusCode).toBe(200);
  });

  it.each([
    ['/_next/data/build-1/articles/1/a.json', {}, ARTICLE, 'GET'],
    ['/articles/1/a', { 'x-nextjs-data': '1' }, ARTICLE, 'GET'],
    ['/articles/1/a', {}, ARTICLE, 'HEAD'],
    ['/robots.txt', {}, '/robots.txt', 'GET'],
    ['/sitemap-models.xml', {}, '/sitemap-models.xml', 'GET'],
  ])('never counts %s %j (%s, %s)', async (url, headers, pathname, method) => {
    const { counter } = memoryStore();
    const { req, res } = pair(url, headers, method);
    const pending = startCrawlerPageBudget({
      req,
      pathname,
      family: 'sogou',
      counter,
      enabled: ON,
      budgets: OVER,
    });
    expect(await finishCrawlerPageBudget(res as unknown as ServerResponse, pending)).toBe(false);
    expect(counter.incrBy).not.toHaveBeenCalled();
  });
});

describe('tRPC requests', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.clearAllMocks());

  it('answers 429 over the budget, and not within it', async () => {
    const { counter } = memoryStore();
    const answers: boolean[] = [];
    for (let i = 0; i < FIXTURE_BUDGETS.trpc + 1; i++) {
      const { res } = pair('/api/trpc/a');
      answers.push(
        await refuseCrawlerTrpcRequest(res as unknown as ServerResponse, 'bytespider', {
          counter,
          enabled: ON,
          budgets: FIXTURE_BUDGETS,
        })
      );
      if (i === FIXTURE_BUDGETS.trpc) {
        expect(res.statusCode).toBe(429);
        expect(res.headers['retry-after']).toBe('30');
        expect(res.headers['cache-control']).toBe('private, no-store');
      } else {
        expect(res.headersSent).toBe(false);
      }
    }
    expect(answers).toEqual([...Array(FIXTURE_BUDGETS.trpc).fill(false), true]);
  });

  it('fails open on a store error', async () => {
    const { counter } = memoryStore();
    counter.incrBy.mockRejectedValue(new Error('CLUSTERDOWN'));
    const { res } = pair('/api/trpc/a');
    expect(
      await refuseCrawlerTrpcRequest(res as unknown as ServerResponse, 'sogou', {
        counter,
        enabled: ON,
        budgets: OVER,
      })
    ).toBe(false);
    expect(res.headersSent).toBe(false);
  });
});
