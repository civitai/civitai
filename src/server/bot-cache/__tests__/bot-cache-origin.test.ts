import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BotCache from '~/server/bot-cache/bot-cache';
import type * as FliptClient from '~/server/flipt/client';
import type * as ShellResponse from '~/server/shell/shell-response';
import type * as Zlib from 'zlib';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { REDIS_KEYS } from '~/server/redis/client';
import { instrumentationRegistry } from '@civitai/telemetry/client';

/**
 * The proxy half of the bot HTML origin cache: a stored render is served only to a request
 * `botCacheRefusal` allows. Every refusal case starts from a request that IS served (the first
 * test) and changes one fact, with the entry that request would read already in the store, so a
 * case can only stay unserved because the request was refused.
 */

const h = vi.hoisted(() => {
  // `serverDomainMap` is built from these at module load. Prod shape: .red is blue AND red.
  process.env.SERVER_DOMAIN_GREEN = 'civitai.com';
  process.env.SERVER_DOMAIN_BLUE = 'civitai.red';
  process.env.SERVER_DOMAIN_RED = 'civitai.red';
  return { flagOn: true, buildId: 'build-a', predicateThrows: false };
});

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: vi.fn(async () => undefined),
  getFliptClientSync: vi.fn(() => ({})),
  isFliptSync: vi.fn((key: string) => (key === 'bot-html-edge-cache' && h.flagOn ? true : null)),
}));

vi.mock('~/server/bot-cache/bot-cache', async (importOriginal) => {
  const actual = await importOriginal<typeof BotCache>();
  return {
    ...actual,
    botCacheRefusal: (...args: Parameters<typeof actual.botCacheRefusal>) => {
      if (h.predicateThrows) throw new Error('predicate down');
      return actual.botCacheRefusal(...args);
    },
  };
});

vi.mock('~/server/shell/shell-response', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellResponse>()),
  shellBuildId: () => h.buildId,
}));

// The real codec, counted: a store calls it synchronously inside `res.end`, so a store not started
// by the time `res.end` returns never will be, and a test can say "not stored" without a wait.
vi.mock('zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof Zlib & { default?: typeof Zlib }>();
  const real = actual.default ?? actual;
  const brotliCompress = vi.fn(real.brotliCompress);
  return { ...actual, brotliCompress, default: { ...real, brotliCompress } };
});

import {
  botCacheResponseRefusal,
  resetBotCacheFlagGateForTests,
  resolveBotCacheRender,
} from '~/server/bot-cache/bot-cache';
import type { BotCacheEntry } from '~/server/bot-cache/bot-cache-origin';
import {
  BOT_CACHE_ORIGIN_METRIC,
  BOT_CACHE_REFUSED_METRIC,
  botCacheKey,
  recordBotCacheRefusal,
  SELF_DECLARED_STORE_WINDOW_S,
  SELF_DECLARED_STORES_PER_WINDOW,
  captureBotCacheRender,
  storeBotCacheRender,
} from '~/server/bot-cache/bot-cache-origin';
import { botCacheCandidatePattern, botCacheUrl } from '~/server/bot-cache/bot-cache-routes';
import { botCacheMiddleware } from '~/server/middleware/bot-cache.middleware';
import { runMiddlewares } from '~/server/middleware/index';
import { BOT_CACHE_LOOKUP_FAILED } from '~/shared/constants/bot-cache.constants';
import zlib from 'zlib';

const brotliCompress = vi.mocked(zlib.brotliCompress);

const SECRET = 'bot-cache-origin-secret-5d1e';
const IMAGE_ROUTE = '/images/[imageId]';
const HTML = '<!DOCTYPE html><html><body><main>stored image 1 é</main></body></html>';
const GPTBOT_UA =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36';
const STORED_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'private, no-store',
};

const store = new Map<string, unknown>();
/** The cache cluster stand-in behind the shared store budget (`takeClusterWindowCount`). */
let cache: ReturnType<typeof installFakeCacheRedis>;

/** The key under the current build id; throws when there is none. */
function keyFor(host: string, pathname: string, search = '', userAgent?: string) {
  const key = botCacheKey(host, `${pathname}${search}`, userAgent);
  if (!key) throw new Error('no key: the build id is the fallback');
  return key;
}

function crawler(url = 'https://civitai.com/images/1', headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    headers: {
      host: new URL(url).host,
      'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)',
      'cf-ipcountry': 'US',
      'x-civ-cf-verified-bot': SECRET,
      ...headers,
    },
  });
}

/** A crawler that only names itself in its User-Agent: no edge header. */
function selfDeclared(url = 'https://civitai.com/images/1', headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    headers: { host: new URL(url).host, 'user-agent': GPTBOT_UA, 'cf-ipcountry': 'US', ...headers },
  });
}

/** The counter's value for one label set (0 when the series does not exist). */
async function originCount(labels: Record<string, string>, name = BOT_CACHE_ORIGIN_METRIC) {
  const metric = instrumentationRegistry.getSingleMetric(name);
  if (!metric) return 0;
  const { values } = await metric.get();
  const match = values.find(
    (v) =>
      Object.keys(labels).length === Object.keys(v.labels).length &&
      Object.entries(labels).every(([k, value]) => v.labels[k] === value)
  );
  return match?.value ?? 0;
}

/** What the store path writes for `url` (host, path and query as the render would read them). */
async function seed(url = 'https://civitai.com/images/1', pattern: string = IMAGE_ROUTE) {
  const { host, pathname, search } = new URL(url);
  await storeBotCacheRender(
    keyFor(host, pathname, search),
    pattern as never,
    STORED_HEADERS,
    Buffer.from(HTML),
    'verified'
  );
  expect(store.size, 'the entry is in the store').toBeGreaterThan(0);
}

const serve = (request: NextRequest) => runMiddlewares(request, [botCacheMiddleware]);

async function expectServed(response: Response) {
  expect(response.headers.get('x-civ-bot-cache')).toBe('hit');
  expect(response.headers.get('x-middleware-next')).toBeNull();
  expect(await response.text()).toBe(HTML);
}

function expectRendered(response: Response) {
  expect(response.headers.get('x-civ-bot-cache')).not.toBe('hit');
  expect(response.headers.get('x-middleware-next')).toBe('1');
}

beforeEach(() => {
  resetEnv();
  setEnv({ CF_VERIFIED_BOT_HEADER_SECRET: SECRET });
  h.flagOn = true;
  h.buildId = 'build-a';
  h.predicateThrows = false;
  resetBotCacheFlagGateForTests();
  cache = installFakeCacheRedis();
  store.clear();
  brotliCompress.mockClear();
  redisMock.redis.packed.set.mockReset();
  redisMock.redis.packed.get.mockReset();
  redisMock.redis.packed.set.mockImplementation(async (key: string, value: unknown) => {
    store.set(key, value);
    return 'OK';
  });
  redisMock.redis.packed.get.mockImplementation(async (key: string) => store.get(key) ?? null);
});

describe('botCacheKey', () => {
  it('is build, device class, host, path and the sorted query', () => {
    expect(botCacheKey('civitai.com', '/images/1?b=2&a=1&a=0', undefined)).toBe(
      'botcache:v1:build-a:d:civitai.com:/images/1?a=0&a=1&b=2'
    );
    expect(botCacheKey('Civitai.COM', '/images/1', undefined, 'build-b')).toBe(
      'botcache:v1:build-b:d:civitai.com:/images/1?'
    );
  });

  it('keys allowed params sorted, and an empty value as given', () => {
    expect(botCacheKey('civitai.com', '/images/1?postId=2&modelId=1&sort=Newest', undefined)).toBe(
      'botcache:v1:build-a:d:civitai.com:/images/1?modelId=1&postId=2&sort=Newest'
    );
    expect(botCacheKey('civitai.com', '/models/1?modelVersionId=', undefined)).toBe(
      'botcache:v1:build-a:d:civitai.com:/models/1?modelVersionId='
    );
  });

  it('reads the query after the FIRST ?, as the predicate does: a second ? stays in the value', () => {
    expect(botCacheKey('civitai.com', '/models/1?modelVersionId=1?x=y&b=2', undefined)).toBe(
      'botcache:v1:build-a:d:civitai.com:/models/1?b=2&modelVersionId=1%3Fx%3Dy'
    );
    expect([...botCacheUrl('/models/1?modelVersionId=1?x=y&b=2').query]).toEqual([
      ['modelVersionId', '1?x=y'],
      ['b', '2'],
    ]);
  });

  it('keeps the smartphone crawler apart from the desktop one', () => {
    const phone =
      'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X) Chrome/142.0 Mobile Safari/537.36 (compatible; Googlebot/2.1)';
    expect(botCacheKey('civitai.com', '/models/1', phone)).toBe(
      'botcache:v1:build-a:m:civitai.com:/models/1?'
    );
  });

  it('keeps an Android tablet apart from a phone: the profile seeds its phone layout on "Mobi" alone', () => {
    // Both are `isMobileUserAgent`; only the phone is `isPhoneUserAgent`. One entry for both would
    // hand a phone crawler a tablet's profile render (or the reverse), whichever asked first.
    const tablet =
      'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36 (compatible; examplebot/1.0)';
    const phone =
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Mobile Safari/537.36 (compatible; examplebot/1.0)';
    expect(botCacheKey('civitai.com', '/user/bob', tablet)).toBe(
      'botcache:v1:build-a:t:civitai.com:/user/bob?'
    );
    expect(botCacheKey('civitai.com', '/user/bob', phone)).toBe(
      'botcache:v1:build-a:m:civitai.com:/user/bob?'
    );
    expect(botCacheKey('civitai.com', '/user/bob', GPTBOT_UA)).toBe(
      'botcache:v1:build-a:d:civitai.com:/user/bob?'
    );
  });
});

describe('botCacheCandidatePattern', () => {
  it.each([
    ['/models/4201', '/models/[id]/[[...slug]]'],
    ['/models/4201/a-slug', '/models/[id]/[[...slug]]'],
    ['/images/1', '/images/[imageId]'],
    ['/posts/9/a-slug', '/posts/[postId]/[[...postSlug]]'],
    ['/articles/4/a-slug', '/articles/[id]/[[...slug]]'],
    ['/user/bob', '/user/[username]'],
    ['/user/bob/models', '/user/[username]/models'],
    ['/user/bob/sticker-book', '/user/[username]/sticker-book'],
    ['/user/bob/likes', '/user/[username]/[list]'],
  ])('%s reads as %s', (path, pattern) => {
    expect(botCacheCandidatePattern(path)).toBe(pattern);
  });

  it.each(['/', '/models', '/images', '/user', '/user/bob/a/b', '/images/1/extra', '/api/x'])(
    '%s is none of them',
    (path) => {
      expect(botCacheCandidatePattern(path)).toBeNull();
    }
  );
});

describe('serving a stored render', () => {
  it('serves the stored bytes and headers, no cookie, and a hit header', async () => {
    await seed();
    const response = await serve(crawler());
    await expectServed(response);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('Cloudflare-CDN-Cache-Control')).toBeNull();
    expect(response.headers.get('Cache-Tag')).toBeNull();
  });

  it('a miss renders, marked as a miss', async () => {
    const response = await serve(crawler());
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBe('miss');
  });

  it('a self-declared crawler (no edge header) is served the entry a verified one stored', async () => {
    await seed();
    const response = await serve(selfDeclared());
    await expectServed(response);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('a different build id misses the entry an earlier build stored', async () => {
    await seed();
    h.buildId = 'build-b';
    const response = await serve(crawler());
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBe('miss');
  });
});

describe('never served to a request botCacheRefusal refuses, though its entry exists', () => {
  it.each<[string, string, Record<string, string>]>([
    ['a cookie', 'https://civitai.com/images/1', { cookie: 'civitai-consent=accepted' }],
    ['an Authorization header', 'https://civitai.com/images/1', { authorization: 'Bearer key' }],
    ['a token param', 'https://civitai.com/images/1?token=abc', {}],
    [
      'the wrong secret, from a browser',
      'https://civitai.com/images/1',
      { 'x-civ-cf-verified-bot': 'guess', 'user-agent': BROWSER_UA },
    ],
    ['the civitai.red host', 'https://civitai.red/images/1', {}],
    ['a blocked region', 'https://civitai.com/images/1', { 'cf-ipcountry': 'GB' }],
  ])('%s', async (_, url, headers) => {
    await seed(url);
    const response = await serve(crawler(url, headers));
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBeNull();
    expect(redisMock.redis.packed.get).not.toHaveBeenCalled();
  });

  it.each<[string, string, Record<string, string>]>([
    ['a cookie', 'https://civitai.com/images/1', { cookie: 'civitai-consent=accepted' }],
    ['the civitai.red host', 'https://civitai.red/images/1', {}],
    ['a blocked region', 'https://civitai.com/images/1', { 'cf-ipcountry': 'GB' }],
  ])('a self-declared crawler with %s', async (_, url, headers) => {
    await seed(url);
    // INSTRUMENT CHECK: the same crawler without the one change is served on civitai.com.
    await seed();
    await expectServed(await serve(selfDeclared()));
    redisMock.redis.packed.get.mockClear();
    const response = await serve(selfDeclared(url, headers));
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBeNull();
    expect(redisMock.redis.packed.get).not.toHaveBeenCalled();
  });

  it.each<[string, string]>([
    ['an unknown param', 'https://civitai.com/images/1?x=1'],
    ['an allowed param given twice', 'https://civitai.com/images/1?postId=2&postId=3'],
  ])(
    'a self-declared crawler carrying %s: no lookup, though an entry exists under its key',
    async (_, url) => {
      await seed(url);
      // INSTRUMENT CHECK: an allowed param's entry is served by the same path.
      await seed('https://civitai.com/images/1?postId=2');
      await expectServed(await serve(selfDeclared('https://civitai.com/images/1?postId=2')));
      redisMock.redis.packed.get.mockClear();
      const response = await serve(selfDeclared(url));
      expectRendered(response);
      expect(response.headers.get('x-civ-bot-cache')).toBeNull();
      expect(redisMock.redis.packed.get).not.toHaveBeenCalled();
      // A verified crawler's query is keyed as it comes, as before: served the same entry.
      await expectServed(await serve(crawler(url)));
    }
  );

  it('the flag off', async () => {
    await seed();
    h.flagOn = false;
    resetBotCacheFlagGateForTests();
    const response = await serve(crawler());
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBeNull();
  });

  it('INVARIANT GUARD: an entry stored under a non-allowlisted pattern is not served', async () => {
    // Production never stores one: only a render `botCacheResponseRefusal` allows is captured, and
    // it needs an allowlisted pattern. This pins the check against the entry's own pattern, which
    // is all that stands between a path that READS as `[list]` and a page that is not.
    const url = 'https://civitai.com/user/bob/manage-categories';
    await seed(url, '/user/[username]/manage-categories');
    const response = await serve(crawler(url));
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBe('miss');
  });

  it('a path that can be no allowlisted route', async () => {
    await seed('https://civitai.com/images', IMAGE_ROUTE);
    const response = await serve(crawler('https://civitai.com/images'));
    expectRendered(response);
    expect(redisMock.redis.packed.get).not.toHaveBeenCalled();
  });
});

describe('a failed lookup renders', () => {
  it('a redis error', async () => {
    await seed();
    redisMock.redis.packed.get.mockRejectedValue(new Error('connection reset'));
    const response = await serve(crawler());
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBe(BOT_CACHE_LOOKUP_FAILED);
  });

  it('a lookup that never answers is abandoned after the 25 ms cap', async () => {
    await seed();
    redisMock.redis.packed.get.mockImplementation(() => new Promise<never>(() => undefined));
    const startedAt = performance.now();
    const response = await serve(crawler());
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBe(BOT_CACHE_LOOKUP_FAILED);
  });

  it('an entry that does not decode', async () => {
    await seed();
    const [key, entry] = [...store.entries()][0]!;
    store.set(key, { ...(entry as BotCacheEntry), body: Buffer.from('not brotli') });
    const response = await serve(crawler());
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBe('miss');
  });
});

describe('storing', () => {
  it('skips a page whose compressed HTML is over 256 KB', async () => {
    // Random bytes do not compress, so 300 KB of them stays over the cap.
    const html = Buffer.from(
      Array.from({ length: 300 * 1024 }, () => Math.floor(Math.random() * 256))
    );
    await storeBotCacheRender(
      keyFor('civitai.com', '/images/1'),
      IMAGE_ROUTE as never,
      {},
      html,
      'verified'
    );
    expect(store.size).toBe(0);
    // INSTRUMENT CHECK: a page under the cap is stored by the same call.
    await storeBotCacheRender(
      keyFor('civitai.com', '/images/1'),
      IMAGE_ROUTE as never,
      {},
      Buffer.from(HTML),
      'verified'
    );
    expect(store.size).toBe(1);
  });

  it('stores for 300 s by default', async () => {
    await seed();
    expect(redisMock.redis.packed.set).toHaveBeenCalledWith(
      'botcache:v1:build-a:d:civitai.com:/images/1?',
      expect.objectContaining({ pattern: IMAGE_ROUTE }),
      { EX: 300 }
    );
  });

  it('stores for BOT_CACHE_ORIGIN_TTL_S when it is set', async () => {
    setEnv({ BOT_CACHE_ORIGIN_TTL_S: 3600 });
    await seed();
    expect(redisMock.redis.packed.set).toHaveBeenCalledWith(
      'botcache:v1:build-a:d:civitai.com:/images/1?',
      expect.objectContaining({ pattern: IMAGE_ROUTE }),
      { EX: 3600 }
    );
  });
});

/** A response `_document` allowed, captured as there, then ended the way Next ends it. */
function sendThroughCapture(
  url: string,
  change: (res: FakeResponse) => void = () => undefined,
  requestHeaders: Record<string, string> = {}
) {
  const headers = new Map<string, unknown>();
  const res = {
    statusCode: 200,
    setHeader: (name: string, value: unknown) => void headers.set(name.toLowerCase(), value),
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    removeHeader: (name: string) => void headers.delete(name.toLowerCase()),
    end: () => undefined,
  };
  captureBotCacheRender(
    // A verified crawler's render unless the case says otherwise: its store starts synchronously
    // (a self-declared store first awaits the shared budget).
    {
      url,
      headers: { host: 'civitai.com', 'x-civ-cf-verified-bot': SECRET, ...requestHeaders },
    } as never,
    res as never,
    IMAGE_ROUTE as never
  );
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  change(res);
  (res.end as (chunk: string) => void).call(res, HTML);
}

type FakeResponse = { statusCode: number; setHeader: (name: string, value: unknown) => void };

describe('capture stores only a response that ends as a 200 without a cookie', () => {
  it.each<[string, (res: FakeResponse) => void]>([
    [
      'a status set to 500 before the end',
      (res) => {
        res.statusCode = 500;
      },
    ],
    ['a Set-Cookie added before the end', (res) => res.setHeader('Set-Cookie', ['a=1; Path=/'])],
  ])('%s is not stored', async (_, change) => {
    sendThroughCapture('/images/1', change);
    expect(brotliCompress).not.toHaveBeenCalled();
    // INSTRUMENT CHECK: a response ended after it, through the same capture, is stored.
    sendThroughCapture('/images/2');
    expect(brotliCompress).toHaveBeenCalledTimes(1);
    const control = keyFor('civitai.com', '/images/2');
    await vi.waitFor(() => expect([...store.keys()]).toEqual([control]));
  });
});

/** The page request Next makes after the proxy: it copies the proxy's response headers onto it. */
function renderRequestHeaders(request: NextRequest, response: Response) {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    headers[name] = value;
  });
  response.headers.forEach((value, name) => {
    if (!name.startsWith('x-middleware-')) headers[name] = value;
  });
  return headers;
}

describe('the render after a failed lookup is not stored', () => {
  it.each<[string, () => void]>([
    [
      'a redis error',
      () => redisMock.redis.packed.get.mockRejectedValue(new Error('connection reset')),
    ],
    [
      'a lookup that never answers',
      () =>
        redisMock.redis.packed.get.mockImplementation(() => new Promise<never>(() => undefined)),
    ],
  ])('%s', async (_, fail) => {
    fail();
    const request = crawler();
    const response = await serve(request);
    expectRendered(response);
    sendThroughCapture('/images/1', undefined, renderRequestHeaders(request, response));
    expect(brotliCompress).not.toHaveBeenCalled();
  });

  it('INSTRUMENT CHECK: the render after a plain miss is stored', async () => {
    // Its own URL, and its own key awaited: a store an earlier case wrongly started can land here.
    const request = crawler('https://civitai.com/images/3');
    const response = await serve(request);
    expect(response.headers.get('x-civ-bot-cache')).toBe('miss');
    sendThroughCapture('/images/3', undefined, renderRequestHeaders(request, response));
    expect(brotliCompress).toHaveBeenCalledTimes(1);
    const control = keyFor('civitai.com', '/images/3');
    await vi.waitFor(() => expect([...store.keys()]).toContain(control));
  });
});

describe('the origin-cache counter carries the crawler source', () => {
  // Pins the label set (event × phase × source, each from a fixed list) so the series stay bounded.
  it('lookups: verified and self_declared hits and misses are counted apart', async () => {
    const before = {
      vHit: await originCount({ event: 'hit', phase: 'lookup', source: 'verified' }),
      sHit: await originCount({ event: 'hit', phase: 'lookup', source: 'self_declared' }),
      sMiss: await originCount({ event: 'miss', phase: 'lookup', source: 'self_declared' }),
    };
    await seed();
    await expectServed(await serve(crawler()));
    await expectServed(await serve(selfDeclared()));
    await expectServed(await serve(selfDeclared()));
    expectRendered(await serve(selfDeclared('https://civitai.com/images/404')));
    expect(await originCount({ event: 'hit', phase: 'lookup', source: 'verified' })).toBe(
      before.vHit + 1
    );
    expect(await originCount({ event: 'hit', phase: 'lookup', source: 'self_declared' })).toBe(
      before.sHit + 2
    );
    expect(await originCount({ event: 'miss', phase: 'lookup', source: 'self_declared' })).toBe(
      before.sMiss + 1
    );
  });

  it('stores: the source of the render request', async () => {
    const before = await originCount({ event: 'store', phase: 'store', source: 'self_declared' });
    sendThroughCapture('/images/7', undefined, {
      'user-agent': GPTBOT_UA,
      'x-civ-cf-verified-bot': '',
    });
    await vi.waitFor(async () =>
      expect(await originCount({ event: 'store', phase: 'store', source: 'self_declared' })).toBe(
        before + 1
      )
    );
  });
});

describe('refused crawler renders are counted by reason, source and route', () => {
  const MODEL_ROUTE = '/models/[id]/[[...slug]]';
  const refusedCount = (labels: Record<string, string>) =>
    originCount(labels, BOT_CACHE_REFUSED_METRIC);
  async function refusedTotal() {
    const metric = instrumentationRegistry.getSingleMetric(BOT_CACHE_REFUSED_METRIC);
    return metric ? (await metric.get()).values.reduce((sum, v) => sum + v.value, 0) : 0;
  }
  /** The render's request (`IncomingMessage` shape), fresh each call: it carries the marks. */
  const renderReq = (url: string, headers: Record<string, string>) => ({
    method: 'GET',
    url,
    headers: { host: 'civitai.com', 'cf-ipcountry': 'US', ...headers },
  });
  const verifiedReq = (url: string, headers: Record<string, string> = {}) =>
    renderReq(url, {
      'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)',
      'x-civ-cf-verified-bot': SECRET,
      ...headers,
    });
  const selfDeclaredReq = (url: string, headers: Record<string, string> = {}) =>
    renderReq(url, { 'user-agent': GPTBOT_UA, ...headers });
  /** What `_app` does: decide, which notes the verdict on the request. */
  const decide = (req: ReturnType<typeof renderReq>, pathname: string) =>
    resolveBotCacheRender(req as never, pathname, { degraded: false }).refusal;
  /** What `_app` then `_document` do for one render. */
  const renderOnce = (
    req: ReturnType<typeof renderReq>,
    pathname: string,
    responseRefusal: 'not-eligible' | 'prefetch-failed' | 'status' | null = null
  ) => {
    const refusal = decide(req, pathname);
    recordBotCacheRefusal(req as never, responseRefusal);
    return refusal;
  };

  it('a self-declared crawler with a cookie: reason cookie, source self_declared', async () => {
    const labels = { reason: 'cookie', source: 'self_declared', route: 'images' };
    const before = await refusedCount(labels);
    expect(renderOnce(selfDeclaredReq('/images/1', { cookie: 'a=1' }), IMAGE_ROUTE)).toBe('cookie');
    expect(await refusedCount(labels)).toBe(before + 1);
  });

  it('a self-declared crawler with a param the page does not read: query-param', async () => {
    const labels = { reason: 'query-param', source: 'self_declared', route: 'models' };
    const before = await refusedCount(labels);
    expect(renderOnce(selfDeclaredReq('/models/4201?utm_source=x'), MODEL_ROUTE)).toBe(
      'query-param'
    );
    expect(await refusedCount(labels)).toBe(before + 1);
  });

  it('a verified crawler refused: source verified (it carries a query as it comes)', async () => {
    const labels = { reason: 'authorization', source: 'verified', route: 'models' };
    const before = await refusedCount(labels);
    // The same junk param a self-declared crawler is refused for does not refuse it.
    expect(renderOnce(verifiedReq('/models/4201?utm_source=x'), MODEL_ROUTE)).toBeNull();
    expect(
      renderOnce(
        verifiedReq('/models/4201?utm_source=x', { authorization: 'Bearer x' }),
        MODEL_ROUTE
      )
    ).toBe('authorization');
    expect(await refusedCount(labels)).toBe(before + 1);
  });

  it('a non-cache route is labelled other', async () => {
    const labels = { reason: 'route', source: 'self_declared', route: 'other' };
    const before = await refusedCount(labels);
    expect(renderOnce(selfDeclaredReq('/search/models'), '/search/models')).toBe('route');
    expect(await refusedCount(labels)).toBe(before + 1);
  });

  it('an ordinary browser refused is not counted at all', async () => {
    const before = await refusedTotal();
    const browserCookie = renderReq('/images/1', { 'user-agent': BROWSER_UA, cookie: 'a=1' });
    expect(renderOnce(browserCookie, IMAGE_ROUTE, 'status')).toBe('cookie');
    const bare = renderReq('/images/1', { 'user-agent': BROWSER_UA });
    expect(renderOnce(bare, IMAGE_ROUTE, 'not-eligible')).toBe('no-bot-header');
    expect(await refusedTotal()).toBe(before);
  });

  it('once per document request: the request verdict wins and is counted once', async () => {
    const labels = { reason: 'cookie', source: 'self_declared', route: 'images' };
    const other = { reason: 'route', source: 'self_declared', route: 'other' };
    const before = [await refusedCount(labels), await refusedCount(other)];
    const req = selfDeclaredReq('/images/1', { cookie: 'a=1' });
    decide(req, IMAGE_ROUTE);
    decide(req, '/_error');
    recordBotCacheRefusal(req as never, 'not-eligible');
    recordBotCacheRefusal(req as never, 'not-eligible');
    expect([await refusedCount(labels), await refusedCount(other)]).toEqual([
      before[0] + 1,
      before[1],
    ]);
  });

  it('an allowed request whose response is refused: counted once, under its own route', async () => {
    const notEligible = { reason: 'not-eligible', source: 'verified', route: 'images' };
    const routeOther = { reason: 'route', source: 'verified', route: 'other' };
    const before = [await refusedCount(notEligible), await refusedCount(routeOther)];
    // `notFound`: `_app` allows `/images/[imageId]`, then the same request re-renders as `/404`.
    const req = verifiedReq('/images/404');
    expect(decide(req, IMAGE_ROUTE)).toBeNull();
    expect(decide(req, '/404')).toBe('route');
    const refusal = botCacheResponseRefusal(req as never, { statusCode: 404 } as never, '/404');
    expect(refusal).toBe('not-eligible');
    recordBotCacheRefusal(req as never, refusal);
    recordBotCacheRefusal(req as never, refusal);
    expect([await refusedCount(notEligible), await refusedCount(routeOther)]).toEqual([
      before[0] + 1,
      before[1],
    ]);
  });

  it('an allowed response, or a request _app never decided, is not counted', async () => {
    const before = await refusedTotal();
    expect(renderOnce(selfDeclaredReq('/images/1'), IMAGE_ROUTE, null)).toBeNull();
    recordBotCacheRefusal(selfDeclaredReq('/images/1', { cookie: 'a=1' }) as never, 'status');
    expect(await refusedTotal()).toBe(before);
  });

  it('never throws into the request', () => {
    expect(() => recordBotCacheRefusal(null as never, 'status')).not.toThrow();
  });
});

describe('the shared budget on self-declared stores', () => {
  const storeAs = (path: string, source: 'verified' | 'self_declared') =>
    storeBotCacheRender(
      keyFor('civitai.com', path),
      IMAGE_ROUTE as never,
      STORED_HEADERS,
      Buffer.from(HTML),
      source
    );
  const count = (event: string) => originCount({ event, phase: 'store', source: 'self_declared' });

  it('over the budget: skipped and counted; verified stores are unaffected', async () => {
    // Another server has already used all but one store of this window.
    cache.plant(
      REDIS_KEYS.BOT_CACHE.SELF_DECLARED_STORES,
      String(SELF_DECLARED_STORES_PER_WINDOW - 1),
      SELF_DECLARED_STORE_WINDOW_S
    );
    const before = await count('skip_rate_limited');
    await storeAs('/images/100', 'self_declared');
    await storeAs('/images/101', 'self_declared');
    expect([...store.keys()]).toEqual([keyFor('civitai.com', '/images/100')]);
    expect(await count('skip_rate_limited')).toBe(before + 1);

    await storeAs('/images/200', 'verified');
    expect([...store.keys()]).toContain(keyFor('civitai.com', '/images/200'));
    expect(await count('skip_rate_limited')).toBe(before + 1);
  });

  it('INSTRUMENT CHECK: under the budget every self-declared store lands, one count each', async () => {
    await storeAs('/images/110', 'self_declared');
    await storeAs('/images/111', 'self_declared');
    expect(store.size).toBe(2);
    expect(Number(cache.peek(REDIS_KEYS.BOT_CACHE.SELF_DECLARED_STORES))).toBe(2);
  });

  it('a budget that cannot be counted: fails closed, no store', async () => {
    redisMock.redis.multi.mockImplementationOnce(() => {
      throw new Error('cache cluster down');
    });
    const before = await count('error');
    await storeAs('/images/120', 'self_declared');
    expect(store.size).toBe(0);
    expect(await count('error')).toBe(before + 1);
    // A verified store right after does not touch the budget and lands.
    await storeAs('/images/121', 'verified');
    expect(store.size).toBe(1);
  });
});

describe('the middleware never rejects', () => {
  it('a predicate that throws renders the page as if there were no cache', async () => {
    await seed();
    h.predicateThrows = true;
    const response = await serve(crawler());
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBeNull();
    expect(redisMock.redis.packed.get).not.toHaveBeenCalled();
  });
});

describe('without a real build id (the `unknown` fallback)', () => {
  it('there is no key', () => {
    h.buildId = 'unknown';
    expect(botCacheKey('civitai.com', '/images/1', undefined)).toBeNull();
    expect(botCacheKey('civitai.com', '/images/1', undefined, '')).toBeNull();
  });

  it('nothing is served, though an entry exists under the fallback id', async () => {
    await seed();
    store.set('botcache:v1:unknown:d:civitai.com:/images/1?', [...store.values()][0]);
    h.buildId = 'unknown';
    const response = await serve(crawler());
    expectRendered(response);
    expect(response.headers.get('x-civ-bot-cache')).toBeNull();
    expect(redisMock.redis.packed.get).not.toHaveBeenCalled();
  });

  it('nothing is stored', async () => {
    h.buildId = 'unknown';
    sendThroughCapture('/images/1');
    expect(brotliCompress).not.toHaveBeenCalled();
    // INSTRUMENT CHECK: with a build id, the same capture stores.
    h.buildId = 'build-a';
    sendThroughCapture('/images/2');
    expect(brotliCompress).toHaveBeenCalledTimes(1);
    const control = keyFor('civitai.com', '/images/2');
    await vi.waitFor(() => expect([...store.keys()]).toEqual([control]));
  });
});
