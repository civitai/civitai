import type { IncomingMessage, ServerResponse } from 'http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';

/**
 * The same-URL reload-loop guard: the threshold as a pure function, the counting over a clock, the
 * fail-open paths, the kill switch, and which requests it never counts.
 */

const h = vi.hoisted(() => ({ flag: { current: null as boolean | null } }));

// A process boundary (the Flipt client): the kill switch's value.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFliptSync: vi.fn((flag: string) =>
    flag === 'ssr-same-url-loop-guard' ? h.flag.current : null
  ),
}));

const {
  checkSsrLoop,
  isSsrLoopCandidate,
  isSsrLoopTripped,
  normalizeSsrLoopUrl,
  parseSsrLoopReply,
  SSR_LOOP_MAX_PER_WINDOW_ANON,
  SSR_LOOP_MAX_PER_WINDOW_SIGNED_IN,
  ssrLoopKey,
  ssrLoopMaxPerWindow,
  ssrLoopSubject,
} = await import('~/server/utils/ssr-loop-guard');
const { finishSsrLoopGuard, startSsrLoopCount } = await import(
  '~/server/utils/ssr-loop-guard.server'
);

/** `_app`'s two calls back to back, on a page built with `createServerSideProps` by default. */
function applySsrLoopGuard({
  res,
  pathname = '/articles/[id]/[[...slug]]',
  ...args
}: Omit<Parameters<typeof startSsrLoopCount>[0], 'pathname'> & {
  res: ServerResponse;
  pathname?: string;
}) {
  return finishSsrLoopGuard(res, startSsrLoopCount({ ...args, pathname }));
}

// An aligned window start, so the window a request lands in is plain arithmetic.
const T0 = 1_765_000_000_000;

/** An in-memory window store with the counter's contract: INCR current, read three previous. */
function memoryCounter() {
  const store = new Map<string, number>();
  const calls: string[] = [];
  const count = vi.fn(async (current: string, previous: readonly string[]) => {
    calls.push(current);
    const next = (store.get(current) ?? 0) + 1;
    store.set(current, next);
    return [next, ...previous.map((key) => store.get(key) ?? 0)];
  });
  return { count, store, calls };
}

/** Feeds `perSecond` evenly spaced renders of one URL for `seconds`; returns each verdict's time. */
async function drive(
  count: ReturnType<typeof memoryCounter>['count'],
  {
    perSecond,
    seconds,
    start = T0,
    url = '/articles/1/a',
    subject = 'u:7',
  }: {
    perSecond: number;
    seconds: number;
    start?: number;
    url?: string;
    subject?: string;
  }
) {
  const verdicts: { at: number; verdict: string }[] = [];
  const total = Math.round(perSecond * seconds);
  for (let i = 0; i < total; i++) {
    const at = start + Math.floor((i * 1000) / perSecond);
    const verdict = await checkSsrLoop({ prefix: 'p', subject, url, nowMs: at, count });
    verdicts.push({ at, verdict });
  }
  return verdicts;
}

describe('isSsrLoopTripped', () => {
  it('the anonymous maximum is twice the signed-in one', () => {
    expect(SSR_LOOP_MAX_PER_WINDOW_ANON).toBe(2 * SSR_LOOP_MAX_PER_WINDOW_SIGNED_IN);
    expect(ssrLoopMaxPerWindow('u:4417')).toBe(SSR_LOOP_MAX_PER_WINDOW_SIGNED_IN);
    expect(ssrLoopMaxPerWindow('a:203.0.113.9:abc')).toBe(SSR_LOOP_MAX_PER_WINDOW_ANON);
  });

  it.each([
    [[61, 61, 61, 0], true],
    [[60, 60, 60, 60], false], // exactly 6/s is not over
    [[45, 45, 45, 45], false], // over the signed-in maximum, under the anonymous one
  ])('anonymous maximum: %j -> %s', (counts, expected) => {
    expect(isSsrLoopTripped(counts, 60)).toBe(expected);
  });

  it.each([
    // [this window, 1 back, 2 back, 3 back]
    [[31, 31, 31, 0], true], // the third window crosses 30
    [[0, 31, 31, 31], true], // a new window of a loop still running stays tripped
    [[1, 100, 100, 100], true],
    [[30, 30, 30, 30], false], // exactly 3/s is not over
    [[31, 31, 30, 31], false], // no three in a row
    [[31, 31, 0, 31], false],
    [[100, 100, 0, 0], false], // 20s of looping is not 30s
    [[1, 0, 0, 0], false],
  ])('%j -> %s', (counts, expected) => {
    expect(isSsrLoopTripped(counts, 30)).toBe(expected);
  });
});

describe('counting over a clock', () => {
  it('a 10/s loop trips on the 31st render of its third window and stays tripped', async () => {
    const { count } = memoryCounter();
    const verdicts = await drive(count, { perSecond: 10, seconds: 60 });
    const firstTrip = verdicts.findIndex((v) => v.verdict === 'tripped');
    expect(firstTrip).toBe(230);
    expect(verdicts[firstTrip]!.at - T0).toBe(23_000);
    expect(verdicts.slice(firstTrip).every((v) => v.verdict === 'tripped')).toBe(true);
    expect(verdicts.slice(0, firstTrip).every((v) => v.verdict === 'pass')).toBe(true);
  });

  it('is released once a quiet window enters the lookback', async () => {
    const { count } = memoryCounter();
    await drive(count, { perSecond: 10, seconds: 60 });
    const at = (s: number) =>
      checkSsrLoop({
        prefix: 'p',
        subject: 'u:7',
        url: '/articles/1/a',
        nowMs: T0 + s * 1000,
        count,
      });
    // Windows 3, 4 and 5 were loop windows: still refused in window 6.
    expect(await at(65)).toBe('tripped');
    // Window 9 looks back at 8, 7 and 6 (one request): released.
    expect(await at(95)).toBe('pass');
  });

  it('3 renders a second for two minutes never trips; 3.1 a second does', async () => {
    const slow = memoryCounter();
    const atThree = await drive(slow.count, { perSecond: 3, seconds: 120 });
    expect(atThree.filter((v) => v.verdict === 'tripped')).toHaveLength(0);

    const fast = memoryCounter();
    const atThreeOne = await drive(fast.count, { perSecond: 3.1, seconds: 40 });
    expect(atThreeOne.some((v) => v.verdict === 'tripped')).toBe(true);
  });

  it('anonymous: 6/s for two minutes never trips; 6.1/s does; a 10/s loop trips on render 261', async () => {
    const anon = 'a:203.0.113.9:abc';
    const atSix = await drive(memoryCounter().count, { perSecond: 6, seconds: 120, subject: anon });
    expect(atSix.filter((v) => v.verdict === 'tripped')).toHaveLength(0);

    const atSixOne = await drive(memoryCounter().count, {
      perSecond: 6.1,
      seconds: 40,
      subject: anon,
    });
    expect(atSixOne.some((v) => v.verdict === 'tripped')).toBe(true);

    const atTen = await drive(memoryCounter().count, { perSecond: 10, seconds: 60, subject: anon });
    expect(atTen.findIndex((v) => v.verdict === 'tripped')).toBe(260);
  });

  it('the same 6/s trips a signed-in viewer', async () => {
    const atSix = await drive(memoryCounter().count, { perSecond: 6, seconds: 40 });
    expect(atSix.some((v) => v.verdict === 'tripped')).toBe(true);
  });

  it('a person reloading in bursts never trips', async () => {
    const { count } = memoryCounter();
    const verdicts: string[] = [];
    // Eight quick reloads every 5 seconds, for five minutes.
    for (let burst = 0; burst < 60; burst++) {
      for (let i = 0; i < 8; i++) {
        verdicts.push(
          await checkSsrLoop({
            prefix: 'p',
            subject: 'u:7',
            url: '/articles/1/a',
            nowMs: T0 + burst * 5000 + i * 150,
            count,
          })
        );
      }
    }
    expect(verdicts).toHaveLength(480);
    expect(verdicts.filter((v) => v !== 'pass')).toEqual([]);
  });

  it('counts each URL on its own: a loop on one page does not refuse another', async () => {
    const { count } = memoryCounter();
    await drive(count, { perSecond: 10, seconds: 40 });
    expect(
      await checkSsrLoop({
        prefix: 'p',
        subject: 'u:7',
        url: '/articles/2/b',
        nowMs: T0 + 40_000,
        count,
      })
    ).toBe('pass');
  });
});

describe('fail open', () => {
  it('a store error is failed-open, not tripped', async () => {
    const count = vi.fn(async () => {
      throw new Error('connection reset');
    });
    expect(await checkSsrLoop({ prefix: 'p', subject: 'u:7', url: '/a', nowMs: T0, count })).toBe(
      'failed-open'
    );
  });

  it.each([[[]], [[Number.NaN, 31, 31, 31]], [[0, 31, 31, 31]], [[31, 31, 31]]])(
    'a reply that is not four counts (%j) is failed-open',
    async (reply) => {
      const count = vi.fn(async () => reply as number[]);
      expect(await checkSsrLoop({ prefix: 'p', subject: 'u:7', url: '/a', nowMs: T0, count })).toBe(
        'failed-open'
      );
    }
  );

  it('parses the MULTI reply: a missing window is 0, a non-count is NaN', () => {
    expect(parseSsrLoopReply([42, 1, '31', null, '7'])).toEqual([42, 31, 0, 7]);
    expect(parseSsrLoopReply([42, 1, 'x', null, '7'])).toEqual([42, Number.NaN, 0, 7]);
    expect(parseSsrLoopReply(null)).toEqual([]);
    expect(parseSsrLoopReply([42, 1])).toEqual([]);
  });
});

describe('keys', () => {
  it('query order does not matter; the path and values do', () => {
    expect(normalizeSsrLoopUrl('/search/models?sort=new&query=cat')).toBe(
      '/search/models?query=cat&sort=new'
    );
    expect(normalizeSsrLoopUrl('/a?b=2&a=1#frag')).toBe('/a?a=1&b=2');
    expect(normalizeSsrLoopUrl('/a?')).toBe('/a');
    expect(ssrLoopKey('p', 's', '/a?b=2&a=1', 9)).toBe(ssrLoopKey('p', 's', '/a?a=1&b=2', 9));
    expect(ssrLoopKey('p', 's', '/a?a=1', 9)).not.toBe(ssrLoopKey('p', 's', '/a?a=2', 9));
    expect(ssrLoopKey('p', 's', '/a', 9)).not.toBe(ssrLoopKey('p', 's', '/b', 9));
    expect(ssrLoopKey('p', 's', '/a', 9)).toMatch(/^p:\{s\|[A-Za-z0-9_-]{16}\}:9$/);
  });

  it('keys a signed-in viewer by user, an anonymous one by address and user agent', () => {
    expect(ssrLoopSubject({ userId: 4417, ip: '203.0.113.9', userAgent: 'UA' })).toBe('u:4417');
    const anon = ssrLoopSubject({ userId: null, ip: '203.0.113.9', userAgent: 'UA-1' });
    expect(anon).toMatch(/^a:203\.0\.113\.9:/);
    expect(ssrLoopSubject({ userId: null, ip: '203.0.113.9', userAgent: 'UA-2' })).not.toBe(anon);
    expect(ssrLoopSubject({ userId: null, ip: '198.51.100.4', userAgent: 'UA-1' })).not.toBe(anon);
    // No address: not counted, rather than one bucket for every such request.
    expect(ssrLoopSubject({ userId: null, ip: 'unknown', userAgent: 'UA' })).toBeNull();
    expect(ssrLoopSubject({ userId: undefined, ip: null, userAgent: 'UA' })).toBeNull();
  });
});

describe('which requests are counted', () => {
  const page = { method: 'GET', url: '/articles/1/a', headers: {} };
  const ARTICLE = '/articles/[id]/[[...slug]]';
  it.each([
    ['a full page render', page, ARTICLE, false, true],
    ['a page with no getServerSideProps', { ...page, url: '/images' }, '/images', false, true],
    ['a verified crawler', page, ARTICLE, true, false],
    ['a HEAD', { ...page, method: 'HEAD' }, ARTICLE, false, false],
    [
      'a /_next/data navigation (url)',
      { ...page, url: '/_next/data/build-1/articles/1/a.json' },
      ARTICLE,
      false,
      false,
    ],
    [
      'a /_next/data navigation (header)',
      { ...page, headers: { 'x-nextjs-data': '1' } },
      ARTICLE,
      false,
      false,
    ],
    [
      'a page with its own getServerSideProps',
      { ...page, url: '/sitemap-models.xml' },
      '/sitemap-models.xml',
      false,
      false,
    ],
    [
      'a redirecting page with its own getServerSideProps',
      { ...page, url: '/user-link/5' },
      '/user-link/[userId]',
      false,
      false,
    ],
  ])('%s', (_name, req, pathname, verifiedBot, expected) => {
    expect(isSsrLoopCandidate(req, { verifiedBot, pathname })).toBe(expected);
  });
});

describe('applySsrLoopGuard', () => {
  const tripping = () => vi.fn(async () => [31, 31, 31, 0]);

  function pair(url: string, headers: Record<string, string> = {}) {
    const req = {
      method: 'GET',
      url,
      headers: { 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'UA', ...headers },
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

  let clock = T0;
  beforeEach(() => {
    // The kill switch is read at most once per 5s: move past it before each case.
    clock += 60_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clock);
    h.flag.current = null;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('an auth redirect that already answered wins over a trip', async () => {
    const { req, res } = pair('/articles/1/a');
    const pending = startSsrLoopCount({
      req,
      pathname: '/articles/[id]/[[...slug]]',
      userId: 4417,
      verifiedBot: false,
      count: tripping(),
    });
    res.end();
    expect(await finishSsrLoopGuard(res as unknown as ServerResponse, pending)).toBe(false);
    expect(res.statusCode).toBe(200);
  });

  it('answers 429 with Retry-After and a short body when tripped', async () => {
    const { req, res } = pair('/articles/1/a');
    const answered = await applySsrLoopGuard({
      req,
      res: res as unknown as ServerResponse,
      userId: 4417,
      verifiedBot: false,
      count: tripping(),
    });
    expect(answered).toBe(true);
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toBe('Too many requests for this page. Please wait a moment and try again.');
  });

  it('counts a signed-in viewer by user id and an anonymous one by address', async () => {
    const count = vi.fn(async () => [1, 0, 0, 0]);
    const signedIn = pair('/a');
    await applySsrLoopGuard({
      req: signedIn.req,
      res: signedIn.res as unknown as ServerResponse,
      userId: 4417,
      verifiedBot: false,
      count,
    });
    const anon = pair('/a');
    await applySsrLoopGuard({
      req: anon.req,
      res: anon.res as unknown as ServerResponse,
      userId: null,
      verifiedBot: false,
      count,
    });
    const [[signedInKey], [anonKey]] = count.mock.calls as unknown as [string][];
    expect(signedInKey).toContain(':{u:4417|');
    expect(anonKey).toContain(':{a:203.0.113.9:');
    expect(signedIn.res.statusCode).toBe(200);
  });

  it.each([
    ['/_next/data/build-1/articles/1/a.json', {}, '/articles/[id]/[[...slug]]'],
    ['/articles/1/a', { 'x-nextjs-data': '1' }, '/articles/[id]/[[...slug]]'],
    ['/sitemap-models.xml', {}, '/sitemap-models.xml'],
  ])('never counts %s %j (%s)', async (url, headers, pathname) => {
    const count = tripping();
    const { req, res } = pair(url, headers);
    const answered = await applySsrLoopGuard({
      req,
      res: res as unknown as ServerResponse,
      pathname,
      userId: 4417,
      verifiedBot: false,
      count,
    });
    expect(answered).toBe(false);
    expect(count).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  it('kill switch: false turns it off; a missing or unreadable flag leaves it on', async () => {
    h.flag.current = false;
    const off = tripping();
    const a = pair('/a');
    expect(
      await applySsrLoopGuard({
        req: a.req,
        res: a.res as unknown as ServerResponse,
        userId: 4417,
        verifiedBot: false,
        count: off,
      })
    ).toBe(false);
    expect(off).not.toHaveBeenCalled();

    // The gate holds a read for 5s.
    vi.setSystemTime((clock += 6_000));
    h.flag.current = null;
    const on = tripping();
    const b = pair('/a');
    expect(
      await applySsrLoopGuard({
        req: b.req,
        res: b.res as unknown as ServerResponse,
        userId: 4417,
        verifiedBot: false,
        count: on,
      })
    ).toBe(true);
    expect(on).toHaveBeenCalledTimes(1);
  });

  it('fails open on a cache error through the real counter', async () => {
    redisMock.redis.multi.mockImplementationOnce(() => {
      throw new Error('CLUSTERDOWN');
    });
    const { req, res } = pair('/a');
    const answered = await applySsrLoopGuard({
      req,
      res: res as unknown as ServerResponse,
      userId: 4417,
      verifiedBot: false,
    });
    expect(answered).toBe(false);
    expect(res.statusCode).toBe(200);
    expect(res.headersSent).toBe(false);
  });

  it('fails open within the deadline when the cache never answers', async () => {
    vi.useRealTimers();
    const exec = vi.fn(() => new Promise<never>(() => undefined));
    const chain = { incr: () => chain, expire: () => chain, get: () => chain, exec };
    redisMock.redis.multi.mockImplementationOnce(() => chain);
    const { req, res } = pair('/a');
    const started = performance.now();
    const answered = await applySsrLoopGuard({
      req,
      res: res as unknown as ServerResponse,
      userId: 4417,
      verifiedBot: false,
    });
    const waited = performance.now() - started;
    expect(answered).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);
    // Released by the 50ms deadline: not before it, and before a deadline ten times as long.
    expect(waited).toBeGreaterThanOrEqual(45);
    expect(waited).toBeLessThan(400);
    expect(res.headersSent).toBe(false);
  });

  it('trips through the real counter from the MULTI reply', async () => {
    const exec = vi.fn(async () => [31, 1, '31', '31', null]);
    const chain = {
      incr: vi.fn((_key: string) => chain),
      expire: vi.fn(() => chain),
      get: vi.fn(() => chain),
      exec,
    };
    redisMock.redis.multi.mockImplementationOnce(() => chain);
    const { req, res } = pair('/a?b=1&a=2');
    const answered = await applySsrLoopGuard({
      req,
      res: res as unknown as ServerResponse,
      userId: 4417,
      verifiedBot: false,
    });
    expect(answered).toBe(true);
    expect(res.statusCode).toBe(429);
    expect(chain.expire).toHaveBeenCalledWith(chain.incr.mock.calls[0]![0], 60);
    expect(chain.get).toHaveBeenCalledTimes(3);
  });
});
