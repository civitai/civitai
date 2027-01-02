import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import {
  BOT_CACHE_PREFETCH_FAILED_REQ_KEY as FAILED,
  BOT_CACHE_REFUSAL_REQ_KEY as VERDICT_MARK,
  BOT_CACHE_REQ_KEY as ROUTE_MARK,
} from '~/shared/constants/bot-cache.constants';

/**
 * `botCacheRefusal`: which requests may get a cacheable render. Every case starts from one
 * request that gets it and changes ONE fact, so each refusal is reached on its own and must answer
 * with its own reason — a guard that is never reached cannot pass on an earlier one's verdict. The
 * kill switch is the real Flipt gate over a stub that answers per key, so a wrong key reads as off.
 */

const flipt = vi.hoisted(() => {
  // `serverDomainMap` is built from these at module load. Prod shape: .red is blue AND red.
  process.env.SERVER_DOMAIN_GREEN = 'civitai.com';
  process.env.SERVER_DOMAIN_GREEN_ALIASES = 'www.civitai.com';
  process.env.SERVER_DOMAIN_BLUE = 'civitai.red';
  process.env.SERVER_DOMAIN_BLUE_ALIASES = 'civitaired.com';
  process.env.SERVER_DOMAIN_RED = 'civitai.red';
  process.env.SERVER_DOMAIN_RED_ALIASES = '';
  return { on: new Set<string>(), calls: [] as unknown[][] };
});

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  ensureFliptInitialized: vi.fn(async () => undefined),
  getFliptClientSync: vi.fn(() => ({})),
  isFliptSync: vi.fn((key: string, ...rest: unknown[]) => {
    flipt.calls.push([key, ...rest]);
    return flipt.on.has(key) ? true : null;
  }),
}));

import {
  applyBotCachePrivateHeaders,
  botCacheRefusal,
  botCacheRefusalLabels,
  botCacheResponseRefusal,
  botCacheSeed,
  botCacheSource,
  resetBotCacheFlagGateForTests,
  resolveBotCacheRender,
} from '~/server/bot-cache/bot-cache';

const SECRET = 'bot-cache-unit-secret-7f3a';
const MODEL_ROUTE = '/models/[id]/[[...slug]]';
/** A person's browser: no crawler word in it, so only the edge header can make it one. */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36';
const GPTBOT_UA =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)';

type Req = { method: string; url: string; headers: Record<string, string> };

function eligible(over: Partial<Req> = {}, headers: Record<string, string> = {}): Req {
  return {
    method: 'GET',
    url: '/models/4201/some-model',
    ...over,
    headers: {
      host: 'civitai.com',
      'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)',
      'cf-ipcountry': 'US',
      'x-civ-cf-verified-bot': SECRET,
      ...headers,
    },
  };
}

const without = (req: Req, header: string): Req => {
  const headers = { ...req.headers };
  delete headers[header];
  return { ...req, headers };
};

const refusal = (req: Req, pathname = MODEL_ROUTE, degraded = false) =>
  botCacheRefusal(req as never, pathname, { degraded });

/** An eligible request from a person's browser: only the edge header makes it a crawler. */
const browser = (headers: Record<string, string> = {}) =>
  eligible({}, { 'user-agent': BROWSER_UA, ...headers });

/** A crawler that names itself in its User-Agent and carries no edge header. */
const selfDeclared = (over: Partial<Req> = {}, headers: Record<string, string> = {}) =>
  without(eligible(over, { 'user-agent': GPTBOT_UA, ...headers }), 'x-civ-cf-verified-bot');

beforeEach(() => {
  resetEnv();
  setEnv({ CF_VERIFIED_BOT_HEADER_SECRET: SECRET });
  flipt.on = new Set(['bot-html-edge-cache']);
  flipt.calls = [];
  resetBotCacheFlagGateForTests();
});

describe('botCacheRefusal', () => {
  it('allows a verified crawler on civitai.com when every condition holds', () => {
    expect(refusal(eligible())).toBeNull();
    expect(resolveBotCacheRender(eligible() as never, MODEL_ROUTE, { degraded: false }).route).toBe(
      'models'
    );
  });

  // A few representatives; that every allowlisted route is a createServerSideProps page is
  // `bot-cache-routes-pages.test.ts`.
  it.each([
    ['/models/[id]/[[...slug]]', 'models'],
    ['/images/[imageId]', 'images'],
    ['/posts/[postId]/[[...postSlug]]', 'posts'],
    ['/articles/[id]/[[...slug]]', 'articles'],
    ['/user/[username]', 'user'],
    ['/user/[username]/[list]', 'user'],
    ['/user/[username]/models', 'user'],
  ])('allows the route %s as %s', (pathname, name) => {
    expect(resolveBotCacheRender(eligible() as never, pathname, { degraded: false }).route).toBe(
      name
    );
  });

  it('allows a green alias', () => {
    expect(refusal(eligible({}, { host: 'www.civitai.com' }))).toBeNull();
  });

  it.each<[string, Req, string?, boolean?]>([
    ['method', eligible({ method: 'HEAD' })],
    ['method', eligible({ method: 'POST' })],
    ['route', eligible(), '/user/[username]/manage-categories'],
    ['route', eligible(), '/user/[username]/shop/manage'],
    ['route', eligible(), '/user/[username]/[[...slug]]'],
    ['route', eligible(), '/models/[id]/reviews'],
    ['route', eligible(), '/_error'],
    ['route', eligible(), '/404'],
    ['data-request', eligible({ url: '/_next/data/build/models/4201.json' })],
    ['data-request', eligible({}, { 'x-nextjs-data': '1' })],
    ['host', eligible({}, { host: 'civitai.red' })],
    ['host', eligible({}, { host: 'civitaired.com' })],
    ['host', eligible({}, { host: 'elsewhere.example' })],
    ['host', without(eligible(), 'host')],
    ['authorization', eligible({}, { authorization: 'Bearer key' })],
    ['authorization', eligible({}, { authorization: '' })],
    ['query-token', eligible({ url: '/models/4201?token=abc' })],
    ['query-token', eligible({ url: '/models/4201?modelVersionId=1&token=' })],
    ['cookie', eligible({}, { cookie: '__Secure-civ-token=a.b.c' })],
    ['cookie', eligible({}, { cookie: 'mantine-color-scheme=light' })],
    ['cookie', eligible({}, { cookie: 'civitai-consent=accepted' })],
    ['region', eligible({}, { 'cf-ipcountry': 'GB' })],
    ['region', eligible({}, { 'x-isuk': '1' })],
    // A person's browser: neither a verified nor a self-declared crawler.
    ['no-bot-header', without(browser(), 'x-civ-cf-verified-bot')],
    ['no-bot-header', browser({ 'x-civ-cf-verified-bot': '' })],
    ['no-bot-header', without(eligible({}, { 'user-agent': '' }), 'x-civ-cf-verified-bot')],
    ['no-bot-header', without(without(eligible(), 'user-agent'), 'x-civ-cf-verified-bot')],
    ['bot-header-mismatch', browser({ 'x-civ-cf-verified-bot': 'guess' })],
    ['bot-header-mismatch', browser({ 'x-civ-cf-verified-bot': `${SECRET}x` })],
    ['bot-header-mismatch', browser({ 'x-civ-cf-verified-bot': '1' })],
    // The origin's own IP-verified header is not the edge's.
    [
      'no-bot-header',
      without(browser({ 'x-civitai-verified-bot': 'googlebot' }), 'x-civ-cf-verified-bot'),
    ],
    ['degraded', eligible(), MODEL_ROUTE, true],
  ])('refuses with %s', (reason, req, pathname, degraded) => {
    expect(refusal(req, pathname ?? MODEL_ROUTE, degraded ?? false)).toBe(reason);
    expect(
      resolveBotCacheRender(req as never, pathname ?? MODEL_ROUTE, { degraded: degraded ?? false })
        .route
    ).toBeNull();
  });

  it('refuses with no-secret when the secret is unset or empty, whatever the header says', () => {
    for (const secret of [undefined, '']) {
      setEnv({ CF_VERIFIED_BOT_HEADER_SECRET: secret });
      expect(refusal(browser()), String(secret)).toBe('no-secret');
      expect(refusal(browser({ 'x-civ-cf-verified-bot': '' })), String(secret)).toBe(
        'no-bot-header'
      );
    }
  });

  it('refuses with kill-switch while bot-html-edge-cache is off, or Flipt has no answer', () => {
    flipt.on = new Set(['shell-master']);
    expect(refusal(eligible())).toBe('kill-switch');
  });

  it('reads the switch globally: no user, no entity, no context', () => {
    refusal(eligible());
    expect(flipt.calls).toEqual([['bot-html-edge-cache']]);
  });

  it('reads the switch only once every request fact has passed', () => {
    refusal(eligible({}, { cookie: 'a=1' }));
    refusal(eligible(), MODEL_ROUTE, true);
    expect(flipt.calls).toEqual([]);
  });
});

describe('botCacheRefusal: a self-declared crawler (User-Agent only, no edge header)', () => {
  it('qualifies, as a self_declared source', () => {
    const req = selfDeclared();
    expect(req.headers, 'precondition: no edge header').not.toHaveProperty('x-civ-cf-verified-bot');
    expect(refusal(req)).toBeNull();
    expect(resolveBotCacheRender(req as never, MODEL_ROUTE, { degraded: false }).route).toBe(
      'models'
    );
    expect(botCacheSource(req as never)).toBe('self_declared');
  });

  it.each([
    [
      'PerplexityBot',
      'Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
    ],
    [
      'Amazonbot',
      'Mozilla/5.0 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)',
    ],
    ['SemrushBot', 'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)'],
    ['AhrefsBot', 'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)'],
    ['DotBot', 'Mozilla/5.0 (compatible; DotBot/1.2; +https://opensiteexplorer.org/dotbot)'],
  ])('qualifies for %s', (_, ua) => {
    expect(refusal(selfDeclared({}, { 'user-agent': ua }))).toBeNull();
  });

  it('a header that does not verify still leaves it a self-declared crawler', () => {
    for (const presented of ['guess', `${SECRET}x`]) {
      const req = eligible({}, { 'user-agent': GPTBOT_UA, 'x-civ-cf-verified-bot': presented });
      expect(refusal(req), presented).toBeNull();
      expect(botCacheSource(req as never), presented).toBe('self_declared');
    }
    setEnv({ CF_VERIFIED_BOT_HEADER_SECRET: undefined });
    expect(refusal(selfDeclared())).toBeNull();
  });

  // Each case changes ONE fact of the self-declared request the first test allows, and that
  // request is re-checked as allowed first, so the refusal cannot come from somewhere else.
  it.each<[string, Req, string?, boolean?]>([
    ['cookie', selfDeclared({}, { cookie: 'civitai-consent=accepted' })],
    ['cookie', selfDeclared({}, { cookie: '__Secure-civ-token=a.b.c' })],
    ['authorization', selfDeclared({}, { authorization: 'Bearer key' })],
    ['query-token', selfDeclared({ url: '/models/4201?token=abc' })],
    ['method', selfDeclared({ method: 'POST' })],
    ['route', selfDeclared(), '/user/[username]/manage-categories'],
    ['data-request', selfDeclared({}, { 'x-nextjs-data': '1' })],
    ['host', selfDeclared({}, { host: 'civitai.red' })],
    ['host', selfDeclared({}, { host: 'civitaired.com' })],
    ['region', selfDeclared({}, { 'cf-ipcountry': 'GB' })],
    ['region', selfDeclared({}, { 'x-isuk': '1' })],
    ['degraded', selfDeclared(), MODEL_ROUTE, true],
  ])('refuses with %s', (reason, req, pathname, degraded) => {
    expect(refusal(selfDeclared()), 'precondition: the unchanged request qualifies').toBeNull();
    expect(refusal(req, pathname ?? MODEL_ROUTE, degraded ?? false)).toBe(reason);
  });

  it('refuses with kill-switch while bot-html-edge-cache is off', () => {
    expect(refusal(selfDeclared()), 'precondition: qualifies with the flag on').toBeNull();
    flipt.on = new Set(['shell-master']);
    resetBotCacheFlagGateForTests();
    expect(refusal(selfDeclared())).toBe('kill-switch');
  });
});

describe('botCacheRefusal: query params of a self-declared crawler (BOT_CACHE_QUERY_PARAMS)', () => {
  it.each<[string, string, string]>([
    ['the model version', '/models/4201/a?modelVersionId=9', MODEL_ROUTE],
    ['a comment deep link', '/models/4201/a?highlight=5&commentParentType=model', MODEL_ROUTE],
    ['image feed filters', '/images/1?postId=2&modelId=3&sort=Newest', '/images/[imageId]'],
    ['a storyline chapter', '/images/1?storylineChapter=4', '/images/[imageId]'],
    ['a list page', '/user/bob/followers?page=2', '/user/[username]/[list]'],
    [
      'a model feed filter on the profile',
      '/user/bob/models?sort=Newest',
      '/user/[username]/models',
    ],
  ])('allows %s, for a verified and a self-declared crawler', (_, url, pathname) => {
    expect(refusal(eligible({ url }), pathname)).toBeNull();
    expect(refusal(selfDeclared({ url }), pathname)).toBeNull();
  });

  it.each<[string, string, string]>([
    ['an unknown param', '/models/4201/a?x=1', MODEL_ROUTE],
    [
      'an unknown param beside an allowed one',
      '/models/4201/a?modelVersionId=9&utm_source=y',
      MODEL_ROUTE,
    ],
    ['a name that differs in case', '/models/4201/a?modelversionid=9', MODEL_ROUTE],
    [
      'an allowed param given twice',
      '/models/4201/a?modelVersionId=9&modelVersionId=10',
      MODEL_ROUTE,
    ],
    [
      'an allowed param given twice, both empty',
      '/models/4201/a?modelVersionId=&modelVersionId=',
      MODEL_ROUTE,
    ],
    ['an empty name', '/models/4201/a?=x', MODEL_ROUTE],
    ["another route's param", '/models/4201/a?postId=2', MODEL_ROUTE],
    ['a profile-tab param on the profile root', '/user/bob?sort=Newest', '/user/[username]'],
    ['an image filter on the article page', '/articles/4/a?postId=2', '/articles/[id]/[[...slug]]'],
    // A second literal `?` stays inside the first value: the check sees `modelVersionId` with the
    // value `1?x=y`, and `b`, exactly as the key does (`botCacheUrl`).
    ['a second ? hiding a param', '/models/4201/a?modelVersionId=1?x=y&b=2', MODEL_ROUTE],
  ])('refuses %s with query-param; a verified crawler still qualifies', (_, url, pathname) => {
    // The same path with no query qualifies: the refusal is the query's.
    const bare = url.split('?')[0]!;
    expect(refusal(selfDeclared({ url: bare }), pathname), 'precondition').toBeNull();
    expect(refusal(selfDeclared({ url }), pathname)).toBe('query-param');
    // Verified crawlers are keyed on their whole query, as before this cache took self-declared ones.
    expect(refusal(eligible({ url }), pathname)).toBeNull();
  });

  it('a second ? inside an allowed value: refused with query-value, not read as a clean id', () => {
    const url = '/models/4201/a?modelVersionId=1?x=y';
    expect(refusal(selfDeclared({ url }))).toBe('query-value');
    expect(refusal(eligible({ url }))).toBeNull();
  });

  it('an empty allowed value: a verified crawler qualifies (keyed as given), a self-declared one does not', () => {
    expect(refusal(eligible({ url: '/models/4201/a?modelVersionId=' }))).toBeNull();
    expect(refusal(selfDeclared({ url: '/models/4201/a?modelVersionId=' }))).toBe('query-value');
  });

  it('a token param keeps its own reason', () => {
    expect(refusal(eligible({ url: '/models/4201/a?x=1&token=abc' }))).toBe('query-token');
  });
});

describe('botCacheRefusal: query values of a self-declared crawler (SELF_DECLARED_QUERY_VALUE)', () => {
  it.each<[string, string, string]>([
    ['a 12-digit id', '/models/4201/a?modelVersionId=123456789012', MODEL_ROUTE],
    ['an enum word', '/images/1?sort=Newest&period=AllTime', '/images/[imageId]'],
    ['a boolean word', '/images/1?followed=true', '/images/[imageId]'],
    ['a word with digits', '/images/1?types=image', '/images/[imageId]'],
  ])('allows %s', (_, url, pathname) => {
    expect(refusal(selfDeclared({ url }), pathname)).toBeNull();
  });

  it.each<[string, string, string]>([
    ['a 13-digit id', '/models/4201/a?modelVersionId=1234567890123', MODEL_ROUTE],
    ['a negative id', '/models/4201/a?modelVersionId=-1', MODEL_ROUTE],
    ['a value with a space', '/images/1?sort=Most%20Reactions', '/images/[imageId]'],
    ['a word over 24 chars', `/images/1?sort=${'a'.repeat(25)}`, '/images/[imageId]'],
    ['a word starting with a digit', '/images/1?sort=1abc', '/images/[imageId]'],
    ['punctuation', '/images/1?tags=1,2', '/images/[imageId]'],
    ['an empty value', '/images/1?postId=', '/images/[imageId]'],
    ['a free-text param, even as a word', '/images/1?query=cats', '/images/[imageId]'],
    ['a free-text username', '/images/1?username=bob', '/images/[imageId]'],
    ['a free-text return url', '/posts/9/a?returnUrl=x', '/posts/[postId]/[[...postSlug]]'],
    ['a free-text model tag', '/user/bob/models?tag=anime', '/user/[username]/models'],
    [
      'one bad value beside good ones',
      '/images/1?postId=2&sort=Most%20Reactions',
      '/images/[imageId]',
    ],
  ])('refuses %s with query-value, but allows it for a verified crawler', (_, url, pathname) => {
    expect(refusal(selfDeclared({ url: url.split('?')[0] }), pathname), 'precondition').toBeNull();
    expect(refusal(selfDeclared({ url }), pathname)).toBe('query-value');
    expect(refusal(eligible({ url }), pathname)).toBeNull();
  });

  it('a self-declared crawler with a valid edge header is verified: no value rule', () => {
    const url = '/images/1?query=cats';
    expect(refusal(eligible({ url }, { 'user-agent': GPTBOT_UA }), '/images/[imageId]')).toBeNull();
    expect(refusal(selfDeclared({ url }), '/images/[imageId]')).toBe('query-value');
  });
});

describe('resolveBotCacheRender notes its first verdict on the request', () => {
  it('first write wins: a re-render keeps the original pattern and verdict', () => {
    const req = selfDeclared({}, { cookie: 'a=1' });
    expect(resolveBotCacheRender(req as never, MODEL_ROUTE, { degraded: false })).toEqual({
      route: null,
      refusal: 'cookie',
    });
    resolveBotCacheRender(req as never, '/_error', { degraded: false });
    expect((req as unknown as Record<string, unknown>)[VERDICT_MARK]).toEqual({
      pattern: MODEL_ROUTE,
      refusal: 'cookie',
    });
  });

  it('an allowed request is noted with a null refusal', () => {
    const req = eligible();
    expect(resolveBotCacheRender(req as never, MODEL_ROUTE, { degraded: false }).route).toBe(
      'models'
    );
    expect((req as unknown as Record<string, unknown>)[VERDICT_MARK]).toEqual({
      pattern: MODEL_ROUTE,
      refusal: null,
    });
  });
});

describe('botCacheRefusalLabels: which refusals are counted, under which labels', () => {
  // Each case's reason is the real `botCacheRefusal` verdict, pinned literally, so a label set can
  // only be right if the request really was refused for that reason.
  const labels = (req: Req, pathname = MODEL_ROUTE, degraded = false) =>
    botCacheRefusalLabels(req as never, pathname, refusal(req, pathname, degraded));

  it('a self-declared crawler with a cookie: cookie, self_declared', () => {
    expect(labels(selfDeclared({}, { cookie: 'a=1' }))).toEqual({
      reason: 'cookie',
      source: 'self_declared',
      route: 'models',
    });
  });

  it('a self-declared crawler with a param the page does not read: query-param', () => {
    expect(labels(selfDeclared({ url: '/models/4201?utm_source=x' }))).toEqual({
      reason: 'query-param',
      source: 'self_declared',
      route: 'models',
    });
  });

  it('a verified crawler: its own refusals, source verified', () => {
    expect(labels(eligible({}, { cookie: 'a=1' }))).toEqual({
      reason: 'cookie',
      source: 'verified',
      route: 'models',
    });
    expect(labels(eligible({}, { authorization: 'Bearer x' }))).toEqual({
      reason: 'authorization',
      source: 'verified',
      route: 'models',
    });
    expect(labels(eligible(), MODEL_ROUTE, true)).toEqual({
      reason: 'degraded',
      source: 'verified',
      route: 'models',
    });
  });

  it('a route outside the cache is labelled other, never by its pattern or URL', () => {
    expect(labels(selfDeclared({ url: '/search/models' }), '/search/models')).toEqual({
      reason: 'route',
      source: 'self_declared',
      route: 'other',
    });
    expect(
      labels(
        eligible({ url: '/user/someone/images' }, { cookie: 'a=1' }),
        '/user/[username]/images'
      )
    ).toEqual({
      reason: 'cookie',
      source: 'verified',
      route: 'user',
    });
  });

  it('the kill switch: kill-switch', () => {
    flipt.on = new Set();
    resetBotCacheFlagGateForTests();
    expect(labels(selfDeclared())).toEqual({
      reason: 'kill-switch',
      source: 'self_declared',
      route: 'models',
    });
  });

  it('a response refusal is labelled like a request refusal', () => {
    expect(botCacheRefusalLabels(selfDeclared() as never, MODEL_ROUTE, 'status')).toEqual({
      reason: 'status',
      source: 'self_declared',
      route: 'models',
    });
  });

  it('an ordinary browser is never counted, whatever refuses it', () => {
    const person = without(browser({ cookie: 'a=1' }), 'x-civ-cf-verified-bot');
    expect(refusal(person)).toBe('cookie');
    expect(labels(person)).toBeNull();
    const bare = without(browser(), 'x-civ-cf-verified-bot');
    expect(refusal(bare)).toBe('no-bot-header');
    expect(labels(bare)).toBeNull();
    // A header that does not verify leaves a browser UA no crawler.
    const forged = browser({ 'x-civ-cf-verified-bot': 'wrong', cookie: 'a=1' });
    expect(labels(forged)).toBeNull();
  });

  it('an allowed request is not counted', () => {
    expect(labels(eligible())).toBeNull();
    expect(labels(selfDeclared())).toBeNull();
  });
});

describe('botCacheSource', () => {
  it('verified whenever the edge header verifies, whatever the User-Agent', () => {
    expect(botCacheSource(eligible() as never)).toBe('verified');
    expect(botCacheSource(eligible({}, { 'user-agent': GPTBOT_UA }) as never)).toBe('verified');
    expect(botCacheSource(browser() as never)).toBe('verified');
  });
});

describe('botCacheSeed', () => {
  it('is the same for one URL and differs between URLs', () => {
    expect(botCacheSeed('/models/4201/a')).toBe(botCacheSeed('/models/4201/a'));
    expect(botCacheSeed('/models/4201/a')).not.toBe(botCacheSeed('/models/4202/a'));
    expect(botCacheSeed('/models/4201/a')).not.toBe(
      botCacheSeed('/models/4201/a?modelVersionId=9')
    );
    expect(Number.isInteger(botCacheSeed(undefined))).toBe(true);
  });
});

function fakeResponse(statusCode = 200, initial: Record<string, unknown> = {}) {
  const headers = new Map<string, unknown>(
    Object.entries(initial).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    statusCode,
    setHeader: (name: string, value: unknown) => void headers.set(name.toLowerCase(), value),
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    removeHeader: (name: string) => void headers.delete(name.toLowerCase()),
    getHeaders: () => Object.fromEntries(headers),
  };
}

describe('botCacheResponseRefusal', () => {
  const marked = (marks: Record<string, unknown>) => ({ headers: {}, ...marks });

  it('allows a 200 render of the route _app marked', () => {
    const req = marked({ [ROUTE_MARK]: 'models' });
    expect(botCacheResponseRefusal(req as never, fakeResponse() as never, MODEL_ROUTE)).toBeNull();
  });

  it.each<[string, Record<string, unknown>, number, string]>([
    ['not-eligible', {}, 200, MODEL_ROUTE],
    // `notFound` / a throw re-render the same request as `/404` / `/_error`.
    ['not-eligible', { [ROUTE_MARK]: 'models' }, 404, '/404'],
    ['not-eligible', { [ROUTE_MARK]: 'models' }, 500, '/_error'],
    ['not-eligible', { [ROUTE_MARK]: 'images' }, 200, MODEL_ROUTE],
    ['prefetch-failed', { [ROUTE_MARK]: 'models', [FAILED]: true }, 200, MODEL_ROUTE],
    ['status', { [ROUTE_MARK]: 'models' }, 500, MODEL_ROUTE],
  ])('refuses with %s', (reason, marks, status, pathname) => {
    expect(
      botCacheResponseRefusal(marked(marks) as never, fakeResponse(status) as never, pathname)
    ).toBe(reason);
  });
});

describe('applyBotCachePrivateHeaders', () => {
  it('private to browsers, drops any cookie, and adds no edge-cache directive', () => {
    const res = fakeResponse(200, {
      'Cache-Control': 'private, no-cache, no-store, max-age=0, must-revalidate',
      'Set-Cookie': ['a=1; Path=/'],
    });
    applyBotCachePrivateHeaders(res as never);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(res.getHeader('Set-Cookie')).toBeUndefined();
    expect(res.getHeader('Cloudflare-CDN-Cache-Control')).toBeUndefined();
    expect(res.getHeader('Cache-Tag')).toBeUndefined();
  });
});
