import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import type * as AuthSession from '~/server/auth/get-server-auth-session';
import type * as FeatureFlags from '~/server/services/feature-flags.service';
import type * as RegionBlocking from '~/server/utils/region-blocking';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
import { siteSearchBackendCalls } from '~/server/prom/site-search.metrics';
import { NsfwLevel } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType } from '~/shared/utils/prisma/enums';
import {
  COLLECTIONS_SEARCH_INDEX,
  MODELS_SEARCH_INDEX,
  TOOLS_SEARCH_INDEX,
  USERS_SEARCH_INDEX,
} from '~/server/common/constants';

const {
  mockGetServerAuthSession,
  mockGetFeatureFlagsLazy,
  mockRateLimit,
  mockRegionBlocked,
  mockPassthroughOn,
} = vi.hoisted(() => ({
  mockGetServerAuthSession: vi.fn(),
  mockGetFeatureFlagsLazy: vi.fn(),
  mockRateLimit: vi.fn(),
  mockRegionBlocked: vi.fn(),
  mockPassthroughOn: vi.fn(),
}));

vi.mock('~/server/services/site-search-passthrough', () => ({
  isSiteSearchPassthroughOn: mockPassthroughOn,
}));

vi.mock('~/server/utils/region-blocking', async (importOriginal) => ({
  ...(await importOriginal<typeof RegionBlocking>()),
  isAPIAccessBlocked: mockRegionBlocked,
}));

vi.mock('~/server/utils/site-search-rate-limit', () => ({
  checkSiteSearchRateLimit: mockRateLimit,
}));

// `~/env/client` validates at import and throws on a missing NEXT_PUBLIC_* var.
vi.mock('~/env/client', () => ({
  env: { NEXT_PUBLIC_BASE_URL: 'http://localhost:3000' },
  formatErrors: () => [],
}));

vi.mock('~/server/auth/get-server-auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof AuthSession>()),
  getServerAuthSession: mockGetServerAuthSession,
}));

vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlags>()),
  getFeatureFlagsLazy: mockGetFeatureFlagsLazy,
}));

const fetchMock = vi.fn();

// A managed profanity list holding one synthetic token, on no real list.
const PROFANE = 'zqvoxprofanitytoken';
const managedList = {
  read: async () => ({ blocked: [PROFANE], allowed: null, source: 'managed' as const }),
};

async function post(
  path: string[],
  body: unknown,
  headers: Record<string, string> = {},
  context?: object
) {
  const res = {
    statusCode: 200,
    status: vi.fn().mockReturnThis(),
    end: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn().mockReturnThis(),
    getHeader: vi.fn(),
  } as unknown as NextApiResponse;
  const req = {
    method: 'POST',
    headers: { host: 'example.test', ...headers },
    url: `/api/search/${path.join('/')}`,
    cookies: {},
    query: { path },
    body,
    socket: { remoteAddress: '10.0.0.1' },
    context,
  } as unknown as NextApiRequest;
  // The wrapper swaps response methods on entry; keep the spies from before the call.
  const spies = {
    json: res.json as any,
    send: res.send as any,
    status: res.status as any,
    end: res.end as any,
    setHeader: res.setHeader as any,
  };
  const handler = (await import('~/pages/api/search/[...path]')).default;
  await handler(req, res);
  return {
    status: spies.status.mock.calls.at(-1)?.[0] ?? res.statusCode,
    ended: spies.end.mock.calls.at(-1)?.[0],
    body: spies.json.mock.calls.at(-1)?.[0],
    sent: spies.send.mock.calls.at(-1)?.[0],
    contentLength: spies.setHeader.mock.calls
      .filter(([name]: [string]) => name === 'Content-Length')
      .at(-1)?.[1],
    contentType: spies.setHeader.mock.calls
      .filter(([name]: [string]) => name === 'Content-Type')
      .at(-1)?.[1],
    cacheControl: spies.setHeader.mock.calls
      .filter(([name]: [string]) => name === 'Cache-Control')
      .at(-1)?.[1],
    retryAfter: spies.setHeader.mock.calls
      .filter(([name]: [string]) => name === 'Retry-After')
      .at(-1)?.[1],
  };
}

const sentQueries = () => JSON.parse(fetchMock.mock.calls.at(-1)[1].body).queries;

const personalKey = (tokenScope: bigint) => ({
  tokenScope,
  apiKeyId: 1,
  apiKeyType: ApiKeyType.User,
  subject: { type: 'apiKey', id: 1 },
});
const appToken = {
  tokenScope: TokenScope.Full,
  apiKeyId: 2,
  apiKeyType: ApiKeyType.Access,
  subject: { type: 'oauth', id: 'client-abc' },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(
    async () =>
      new Response(JSON.stringify({ results: [{ indexUid: MODELS_SEARCH_INDEX, hits: [] }] }))
  );
  mockGetServerAuthSession.mockResolvedValue(null);
  mockGetFeatureFlagsLazy.mockReturnValue({ canViewNsfw: true });
  mockRateLimit.mockResolvedValue({ allowed: true });
  mockRegionBlocked.mockReturnValue(false);
  mockPassthroughOn.mockReturnValue(false);
  setProfanityListReaderForTests(managedList);
  setEnv({ NEXT_PUBLIC_SEARCH_HOST: 'http://search.test', SEARCH_TOKEN_API_KEY: 'server-key' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetEnv();
});

describe('POST /api/search/multi-search', () => {
  it('holds an anonymous query to the viewer clauses and drops params the UI never sends', async () => {
    const { status, cacheControl } = await post(['multi-search'], {
      queries: [
        { indexUid: MODELS_SEARCH_INDEX, q: 'x', filter: 'type = LORA', hybrid: { embedder: 'e' } },
      ],
    });
    expect(status).toBe(200);
    expect(cacheControl).toBe('private, no-store');
    expect(fetchMock.mock.calls[0][0]).toBe('http://search.test/multi-search');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer server-key');
    const [query] = sentQueries();
    expect(query).not.toHaveProperty('hybrid');
    expect(query.filter).toEqual([
      'type = LORA',
      'poi != true',
      'availability != Private',
      'nsfwLevel=1',
    ]);
  });

  it('takes the moderator decision from the session, not from the request', async () => {
    mockGetServerAuthSession.mockResolvedValue({ user: { id: 42, isModerator: false } });
    await post(['multi-search'], {
      isModerator: true,
      queries: [{ indexUid: MODELS_SEARCH_INDEX, q: '', isModerator: true }],
    });
    expect(sentQueries()[0].filter).toContain('poi != true OR user.id = 42');

    mockGetServerAuthSession.mockResolvedValue({ user: { id: 7, isModerator: true } });
    await post(['multi-search'], { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: '' }] });
    expect(sentQueries()[0].filter).toBeUndefined();
  });

  it.each([
    ['a scoped key', TokenScope.ModelsRead, false],
    ['a full-access key', TokenScope.Full, true],
  ])(
    'a moderator on %s searches as a moderator only on full access',
    async (_, tokenScope, asMod) => {
      mockGetServerAuthSession.mockResolvedValue({ user: { id: 7, isModerator: true } });
      const context = {
        tokenScope,
        apiKeyId: 1,
        apiKeyType: ApiKeyType.User,
        subject: { type: 'apiKey', id: 1 },
      };
      await post(
        ['multi-search'],
        { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: '' }] },
        {},
        context
      );
      if (asMod) expect(sentQueries()[0].filter).toBeUndefined();
      else expect(sentQueries()[0].filter).toEqual(['poi != true', 'availability != Private']);
    }
  );

  // The caller's own poi and Private models come back only where tRPC would show them the owner view.
  it.each([
    ['a session', undefined, true],
    ['a full-access key', personalKey(TokenScope.Full), true],
    ['a scoped key', personalKey(TokenScope.ModelsRead), false],
    ['an app token', appToken, false],
  ])(
    'a signed-in viewer on %s sees their own models only with the owner view',
    async (_, context, own) => {
      mockGetServerAuthSession.mockResolvedValue({ user: { id: 42, isModerator: false } });
      await post(
        ['multi-search'],
        { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: '' }] },
        {},
        context
      );
      expect(sentQueries()[0].filter).toEqual(
        own
          ? ['poi != true OR user.id = 42', 'availability != Private OR user.id = 42']
          : ['poi != true', 'availability != Private']
      );
    }
  );

  it('caps a signed-in viewer on civitai.com to PG and PG-13', async () => {
    mockGetServerAuthSession.mockResolvedValue({ user: { id: 42, isModerator: true } });
    mockGetFeatureFlagsLazy.mockReturnValue({ canViewNsfw: false });
    await post(['multi-search'], { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: '' }] });
    expect(sentQueries()[0].filter).toEqual(['nsfwLevel=1 OR nsfwLevel=2']);
  });

  it('a client-sent verified-bot header does not lift the signed-out cap', async () => {
    await post(
      ['multi-search'],
      { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: '' }] },
      { 'x-civitai-verified-bot': 'googlebot' }
    );
    expect(sentQueries()[0].filter).toContain('nsfwLevel=1');
  });

  it('refuses an index the site does not search, without calling the backend', async () => {
    const { status } = await post(['multi-search'], {
      queries: [
        { indexUid: USERS_SEARCH_INDEX, q: '' },
        { indexUid: 'models', q: '' },
      ],
    });
    expect(status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([401, 403])(
    'reports a backend that refuses our key (%i) as a 502 with no Retry-After, not as a bad query',
    async (upstreamStatus) => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ code: 'invalid_api_key' }), { status: upstreamStatus })
      );
      const { status, body, retryAfter } = await post(['multi-search'], {
        queries: [{ indexUid: MODELS_SEARCH_INDEX, q: '' }],
      });
      expect(status).toBe(502);
      expect(body.code).toBe('search_unavailable');
      expect(retryAfter).toBeUndefined();
    }
  );
});

describe('search keys mid-rotation (SEARCH_TOKEN_API_KEY_NEXT)', () => {
  const query = { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: '' }] };
  const sentKeys = () =>
    fetchMock.mock.calls.map(([, init]) => init.headers.Authorization.replace('Bearer ', ''));

  /** The backend accepts only the `known` keys and answers any other with `refusal`. */
  const backendKnows = (known: string[], refusal = { status: 403, code: 'invalid_api_key' }) =>
    fetchMock.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) =>
      known.includes(init.headers.Authorization.replace('Bearer ', ''))
        ? new Response(JSON.stringify({ results: [{ indexUid: MODELS_SEARCH_INDEX, hits: [] }] }))
        : new Response(JSON.stringify({ code: refusal.code }), { status: refusal.status })
    );

  it.each([401, 403])(
    'a key the backend no longer knows (%i) is resent once with the other key, which then holds',
    async (refusedStatus) => {
      const [current, next] = [`route-old-${refusedStatus}`, `route-new-${refusedStatus}`];
      setEnv({ SEARCH_TOKEN_API_KEY: current, SEARCH_TOKEN_API_KEY_NEXT: next });
      backendKnows([next], { status: refusedStatus, code: 'invalid_api_key' });

      expect((await post(['multi-search'], query)).status).toBe(200);
      expect((await post(['multi-search'], query)).status).toBe(200);
      expect(sentKeys()).toEqual([current, next, next]);

      // A rollback to the old master: the pair goes back the same way.
      backendKnows([current], { status: refusedStatus, code: 'invalid_api_key' });
      fetchMock.mockClear();
      expect((await post(['multi-search'], query)).status).toBe(200);
      expect((await post(['multi-search'], query)).status).toBe(200);
      expect(sentKeys()).toEqual([next, current, current]);
    }
  );

  it.each([
    [500, 'internal', 503],
    [404, 'index_not_found', 404],
    [403, 'invalid_search_filter', 502],
    [401, 'missing_authorization_header', 502],
  ])('a %i %s is not resent', async (upstreamStatus, code, answered) => {
    setEnv({
      SEARCH_TOKEN_API_KEY: `route-old-${code}`,
      SEARCH_TOKEN_API_KEY_NEXT: `route-new-${code}`,
    });
    backendKnows([], { status: upstreamStatus, code });
    expect((await post(['multi-search'], query)).status).toBe(answered);
    expect(sentKeys()).toEqual([`route-old-${code}`]);
  });

  it('without a next key, a refused key is not resent', async () => {
    setEnv({ SEARCH_TOKEN_API_KEY: 'route-only', SEARCH_TOKEN_API_KEY_NEXT: undefined });
    backendKnows([]);
    expect((await post(['multi-search'], query)).status).toBe(502);
    expect(sentKeys()).toEqual(['route-only']);
  });

  it('a resend answered with a 5xx does not switch the pair', async () => {
    setEnv({ SEARCH_TOKEN_API_KEY: 'route-old-5xx', SEARCH_TOKEN_API_KEY_NEXT: 'route-new-5xx' });
    fetchMock.mockImplementation(async (_url: string, init: { headers: Record<string, string> }) =>
      init.headers.Authorization === 'Bearer route-new-5xx'
        ? new Response(JSON.stringify({ code: 'internal' }), { status: 500 })
        : new Response(JSON.stringify({ code: 'invalid_api_key' }), { status: 403 })
    );
    expect((await post(['multi-search'], query)).status).toBe(503);
    expect((await post(['multi-search'], query)).status).toBe(503);
    expect(sentKeys()).toEqual([
      'route-old-5xx',
      'route-new-5xx',
      'route-old-5xx',
      'route-new-5xx',
    ]);
  });

  it('a backend that refuses both keys leaves the pair on the current key', async () => {
    setEnv({ SEARCH_TOKEN_API_KEY: 'route-old-both', SEARCH_TOKEN_API_KEY_NEXT: 'route-new-both' });
    backendKnows([]);
    expect((await post(['multi-search'], query)).status).toBe(502);
    expect((await post(['multi-search'], query)).status).toBe(502);
    expect(sentKeys()).toEqual([
      'route-old-both',
      'route-new-both',
      'route-old-both',
      'route-new-both',
    ]);
  });
});

describe('search backend unavailable', () => {
  const query = { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }] };

  it.each([
    ['a network error', new TypeError('fetch failed')],
    ['a timeout', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
  ])('%s is a retryable 503 with Retry-After', async (_, error) => {
    fetchMock.mockRejectedValue(error);
    const { status, body, retryAfter, cacheControl } = await post(['multi-search'], query);
    expect(status).toBe(503);
    expect(retryAfter).toBe('2');
    expect(cacheControl).toBe('private, no-store');
    expect(body).toEqual({
      message: 'Search is temporarily unavailable',
      code: 'search_unavailable',
      type: 'system',
    });
  });

  it.each([500, 502, 503, 504])(
    'an upstream %i is a retryable 503 with Retry-After',
    async (upstreamStatus) => {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ code: 'internal' }), { status: upstreamStatus })
      );
      const { status, body, retryAfter } = await post(['indexes', MODELS_SEARCH_INDEX, 'search'], {
        q: 'x',
      });
      expect(status).toBe(503);
      expect(retryAfter).toBe('2');
      expect(body.code).toBe('search_unavailable');
    }
  );

  it('an upstream 5xx with a non-JSON body is still a 503', async () => {
    fetchMock.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }));
    const { status, retryAfter } = await post(['indexes', MODELS_SEARCH_INDEX, 'facet-search'], {
      facetName: 'type',
    });
    expect(status).toBe(503);
    expect(retryAfter).toBe('2');
  });

  it('a query the backend rejects is passed through as-is, with no Retry-After', async () => {
    const rejection = {
      message: 'Attribute `nope` is not filterable.',
      code: 'invalid_search_filter',
      type: 'invalid_request',
    };
    fetchMock.mockResolvedValue(new Response(JSON.stringify(rejection), { status: 400 }));
    const { status, body, retryAfter } = await post(['multi-search'], query);
    expect(status).toBe(400);
    expect(body).toEqual(rejection);
    expect(retryAfter).toBeUndefined();
  });

  it('a 2xx whose body cannot be read is a 502 with no Retry-After', async () => {
    fetchMock.mockResolvedValue(new Response('{"results": [', { status: 200 }));
    const { status, body, retryAfter } = await post(['multi-search'], query);
    expect(status).toBe(502);
    expect(body.code).toBe('search_unavailable');
    expect(retryAfter).toBeUndefined();
  });

  it('search with no host configured is a 503 with no Retry-After, and nothing is fetched', async () => {
    setEnv({ NEXT_PUBLIC_SEARCH_HOST: undefined });
    const { status, body, retryAfter } = await post(['multi-search'], query);
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: 'search_unavailable', message: 'Search is not configured' });
    expect(retryAfter).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('SEARCH_INTERNAL_HOST', () => {
  it('set, every search call goes to it with the same key, not to the public host', async () => {
    setEnv({ SEARCH_INTERNAL_HOST: 'http://search-internal.test:7700' });
    const cases: [string[], string][] = [
      [['multi-search'], 'http://search-internal.test:7700/multi-search'],
      [
        ['indexes', MODELS_SEARCH_INDEX, 'search'],
        `http://search-internal.test:7700/indexes/${MODELS_SEARCH_INDEX}/search`,
      ],
      [
        ['indexes', MODELS_SEARCH_INDEX, 'facet-search'],
        `http://search-internal.test:7700/indexes/${MODELS_SEARCH_INDEX}/facet-search`,
      ],
    ];
    for (const [path, url] of cases) {
      fetchMock.mockClear();
      const body =
        path[0] === 'multi-search'
          ? { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }] }
          : path[2] === 'facet-search'
          ? { facetName: 'type' }
          : { q: 'x' };
      if (path[0] !== 'multi-search')
        fetchMock.mockResolvedValueOnce(
          new Response(JSON.stringify(path[2] === 'search' ? { hits: [] } : { facetHits: [] }))
        );
      const { status } = await post(path, body);
      expect(status, path.join('/')).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(url);
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer server-key');
    }
  });

  it('set with no public host, search still works (the server needs only its own)', async () => {
    setEnv({
      SEARCH_INTERNAL_HOST: 'http://search-internal.test:7700',
      NEXT_PUBLIC_SEARCH_HOST: undefined,
    });
    const { status } = await post(['multi-search'], {
      queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }],
    });
    expect(status).toBe(200);
    expect(fetchMock.mock.calls[0][0]).toBe('http://search-internal.test:7700/multi-search');
  });

  it('unset, calls go to NEXT_PUBLIC_SEARCH_HOST as before', async () => {
    await post(['multi-search'], { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }] });
    expect(fetchMock.mock.calls[0][0]).toBe('http://search.test/multi-search');
  });
});

describe('SEARCH_INTERNAL_HOST fallback to the public host', () => {
  const INTERNAL = 'http://search-internal.test:7700';
  const multi = { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }] };
  const ok = () =>
    new Response(JSON.stringify({ results: [{ indexUid: MODELS_SEARCH_INDEX, hits: [] }] }));
  const calls = async () =>
    Object.fromEntries(
      (await siteSearchBackendCalls.get()).values.map((v) => [
        `${v.labels.backend}/${v.labels.outcome}`,
        v.value,
      ])
    );

  beforeEach(() => {
    siteSearchBackendCalls.reset();
    setEnv({ SEARCH_INTERNAL_HOST: INTERNAL });
  });

  it('a connection error on the internal host is retried once on the public host', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(ok());
    const { status } = await post(['multi-search'], multi);
    expect(status).toBe(200);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      `${INTERNAL}/multi-search`,
      'http://search.test/multi-search',
    ]);
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer server-key');
    expect(await calls()).toEqual({ 'internal/error': 1, 'public/ok': 1 });
  });

  it('no response headers from the internal host in 1 s: retried on the public host', async () => {
    fetchMock
      .mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          )
      )
      .mockResolvedValueOnce(ok());
    const started = Date.now();
    const { status } = await post(['multi-search'], multi);
    expect(status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(fetchMock.mock.calls[1][0]).toBe('http://search.test/multi-search');
    expect(await calls()).toEqual({ 'internal/timeout': 1, 'public/ok': 1 });
  });

  it('an internal 5xx is final: not retried, a 503 as before', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'internal' }), { status: 502 })
    );
    const { status, body } = await post(['multi-search'], multi);
    expect(status).toBe(503);
    expect(body.code).toBe('search_unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await calls()).toEqual({ 'internal/failed': 1 });
  });

  it('both hosts unreachable is a 503 after exactly two calls, internal then public', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const { status } = await post(['multi-search'], multi);
    expect(status).toBe(503);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      `${INTERNAL}/multi-search`,
      'http://search.test/multi-search',
    ]);
    expect(await calls()).toEqual({ 'internal/error': 1, 'public/error': 1 });
  });

  it('the public retry keeps the full bound: a 1.5 s answer from it is served', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve(ok()), 1_500);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(init.signal?.reason);
          });
        })
    );
    const { status } = await post(['multi-search'], multi);
    expect(status).toBe(200);
    expect(await calls()).toEqual({ 'internal/error': 1, 'public/ok': 1 });
  });

  it('the 1 s bound stops once headers arrive: the signal is not aborted later', async () => {
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return ok();
    });
    const { status } = await post(['multi-search'], multi);
    expect(status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(signal?.aborted).toBe(false);
  });

  it('with no public host there is nothing to fall back to: one call, then a 503', async () => {
    setEnv({ NEXT_PUBLIC_SEARCH_HOST: undefined });
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const { status } = await post(['multi-search'], multi);
    expect(status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('rate limit', () => {
  it('a viewer over the limit gets a 429 with Retry-After, and the backend is not called', async () => {
    mockGetServerAuthSession.mockResolvedValue({ user: { id: 42 } });
    mockRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
    const res = await post(['multi-search'], {
      queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }],
    });
    expect(res.status).toBe(429);
    expect(res.retryAfter).toBe('17');
    expect(res.body).toMatchObject({ code: 'too_many_requests' });
    expect(mockRateLimit).toHaveBeenCalledWith(expect.objectContaining({ userId: 42 }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('request policy', () => {
  it('a blocked region gets a 451, and the backend is not called', async () => {
    mockRegionBlocked.mockReturnValue(true);
    const res = await post(['multi-search'], {
      queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }],
    });
    expect(res.status).toBe(451);
    expect(String(res.ended)).toContain('not available in your region');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // feed-go writes this answer itself (FEED_GO_SEARCH_ANSWER_REGION_BLOCKED, writeSearchRegionBlocked
  // in apps/feed-go/internal/server/sitesearch.go, whose test pins the same literals): every header
  // the wrapper and the policy set on a request with no credential, the status and the body.
  it("a blocked region's 451 carries the wrapper's headers and the policy's body", async () => {
    mockRegionBlocked.mockReturnValue(true);
    const headers: Record<string, unknown> = {};
    const res = {
      statusCode: 200,
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
      end: vi.fn().mockReturnThis(),
      setHeader: vi.fn((name: string, value: unknown) => {
        headers[name.toLowerCase()] = value;
        return res;
      }),
      getHeader: vi.fn((name: string) => headers[name.toLowerCase()]),
    } as unknown as NextApiResponse;
    const end = res.end as unknown as ReturnType<typeof vi.fn>;
    const req = {
      method: 'POST',
      headers: { host: 'example.test', 'content-type': 'application/json' },
      url: '/api/search/indexes/tools_v2/search',
      cookies: {},
      query: { path: ['indexes', 'tools_v2', 'search'] },
      body: { q: 't' },
      socket: { remoteAddress: '10.0.0.1' },
    } as unknown as NextApiRequest;
    const handler = (await import('~/pages/api/search/[...path]')).default;
    await handler(req, res);
    expect(res.statusCode).toBe(451);
    expect(String(end.mock.calls.at(-1)?.[0])).toBe(
      '{"error":"Access to this service is not available in your region due to legal restrictions.","code":"REGION_BLOCKED"}'
    );
    expect(headers).toEqual({
      vary: 'Authorization',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'Authorization, Content-Type, *',
      'access-control-allow-methods': 'POST',
      'cache-control': 'public, s-maxage=300, stale-while-revalidate=150',
      'content-type': 'application/json',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('nested images', () => {
  it('a capped viewer never gets a model image above the cap', async () => {
    const images = [
      { id: 1, nsfwLevel: NsfwLevel.PG },
      { id: 2, nsfwLevel: NsfwLevel.R },
    ];
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              { indexUid: MODELS_SEARCH_INDEX, hits: [{ id: 9, images, _formatted: { images } }] },
            ],
          })
        )
    );
    const res = await post(['multi-search'], {
      queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }],
    });
    const [hit] = res.body.results[0].hits;
    expect(hit.images.map((image: { id: number }) => image.id)).toEqual([1]);
    expect(hit._formatted.images.map((image: { id: number }) => image.id)).toEqual([1]);
  });
});

describe('other paths', () => {
  it('only the three search paths exist', async () => {
    for (const path of [
      ['indexes', MODELS_SEARCH_INDEX, 'documents'],
      ['keys'],
      ['indexes', MODELS_SEARCH_INDEX, 'settings'],
    ]) {
      expect((await post(path, {})).status).toBe(404);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('passthrough (site-search-passthrough)', () => {
  // Spacing a parse and re-serialize would rewrite, so only the upstream bytes equal it.
  const upstream = '{ "results" : [ { "indexUid" : "tools_v2", "hits" : [ { "id" : 1 } ] } ] }';

  it('on: an unshaped response is sent as the upstream bytes, as JSON, still uncacheable', async () => {
    mockPassthroughOn.mockReturnValue(true);
    fetchMock.mockImplementation(async () => new Response(upstream));
    const res = await post(['multi-search'], {
      queries: [{ indexUid: TOOLS_SEARCH_INDEX, q: 'x' }],
    });
    expect(res.status).toBe(200);
    expect(res.sent).toBeUndefined();
    expect(Buffer.isBuffer(res.ended)).toBe(true);
    expect(res.ended.toString('utf8')).toBe(upstream);
    expect(res.contentLength).toBe(Buffer.byteLength(upstream));
    expect(res.contentType).toBe('application/json; charset=utf-8');
    expect(res.cacheControl).toBe('private, no-store');
    expect(res.body).toBeUndefined();
  });

  it('on: a response with model hits is still shaped and sent through res.json', async () => {
    mockPassthroughOn.mockReturnValue(true);
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              { indexUid: MODELS_SEARCH_INDEX, hits: [{ id: 9, name: 'Red', sfwName: 'Com' }] },
            ],
          })
        )
    );
    const res = await post(['multi-search'], {
      queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }],
    });
    expect(res.sent).toBeUndefined();
    expect(res.ended).toBeUndefined();
    expect(res.body.results[0].hits[0]).not.toHaveProperty('sfwName');
  });

  it('off: the same unshaped response goes through res.json, as before', async () => {
    fetchMock.mockImplementation(async () => new Response(upstream));
    const res = await post(['multi-search'], {
      queries: [{ indexUid: TOOLS_SEARCH_INDEX, q: 'x' }],
    });
    expect(res.sent).toBeUndefined();
    expect(res.ended).toBeUndefined();
    expect(res.body).toEqual({ results: [{ indexUid: TOOLS_SEARCH_INDEX, hits: [{ id: 1 }] }] });
  });

  it('on: the request body is still validated, so unknown params never reach the backend', async () => {
    mockPassthroughOn.mockReturnValue(true);
    fetchMock.mockImplementation(async () => new Response(upstream));
    await post(['multi-search'], {
      queries: [{ indexUid: TOOLS_SEARCH_INDEX, q: 'x', hybrid: { embedder: 'e' } }],
    });
    expect(sentQueries()[0]).not.toHaveProperty('hybrid');
  });
});

describe('collection covers for a signed-in viewer where the site caps nothing', () => {
  const cover = { id: 20, nsfwLevel: NsfwLevel.R };
  const search = async (user: object) => {
    mockGetServerAuthSession.mockResolvedValue({ user });
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            results: [{ indexUid: COLLECTIONS_SEARCH_INDEX, hits: [{ id: 1, image: cover }] }],
          })
        )
    );
    const { body } = await post(['multi-search'], {
      queries: [{ indexUid: COLLECTIONS_SEARCH_INDEX, q: '' }],
    });
    return body.results[0].hits[0].image;
  };

  it("drops a cover above the viewer's own level", async () => {
    expect(
      await search({ id: 42, isModerator: false, showNsfw: true, browsingLevel: NsfwLevel.PG })
    ).toBeNull();
  });

  it('control: a viewer whose level includes it keeps it', async () => {
    expect(
      await search({
        id: 42,
        isModerator: false,
        showNsfw: true,
        browsingLevel: NsfwLevel.PG | NsfwLevel.R,
      })
    ).toEqual(cover);
  });

  it('a moderator keeps what they see today', async () => {
    expect(
      await search({ id: 7, isModerator: true, showNsfw: true, browsingLevel: NsfwLevel.PG })
    ).toEqual(cover);
  });
});

describe('a request with no Host', () => {
  const modelName = async (headers: Record<string, string | undefined>) => {
    mockGetServerAuthSession.mockResolvedValue({
      user: {
        id: 42,
        isModerator: false,
        showNsfw: true,
        browsingLevel: NsfwLevel.PG | NsfwLevel.R,
      },
    });
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              { indexUid: MODELS_SEARCH_INDEX, hits: [{ id: 9, name: 'Red', sfwName: 'Com' }] },
            ],
          })
        )
    );
    const { body } = await post(
      ['multi-search'],
      { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'x' }] },
      headers as Record<string, string>
    );
    return body.results[0].hits[0].name;
  };

  it("gets the PG face, not the signed-in viewer's saved R level", async () => {
    expect(await modelName({ host: undefined })).toBe('Com');
  });

  it('control: the same viewer on a host keeps the saved level', async () => {
    expect(await modelName({})).toBe('Red');
  });
});

describe('profanity refusal', () => {
  const multi = { queries: [{ indexUid: MODELS_SEARCH_INDEX, q: `a ${PROFANE} b` }] };

  it('refuses a profane search on civitai.com without searching or naming the words', async () => {
    mockGetFeatureFlagsLazy.mockReturnValue({ canViewNsfw: true, isGreen: true });
    const result = await post(['multi-search'], multi);
    expect(result.status).toBe(422);
    expect(result.body).toEqual({
      message: 'This search is not allowed.',
      code: 'search_refused',
      type: 'invalid_request',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs a clean search on civitai.com', async () => {
    mockGetFeatureFlagsLazy.mockReturnValue({ canViewNsfw: true, isGreen: true });
    const result = await post(['multi-search'], {
      queries: [{ indexUid: MODELS_SEARCH_INDEX, q: 'ordinary words' }],
    });
    expect(result.status).toBe(200);
  });

  it('runs no profanity check off civitai.com', async () => {
    const result = await post(['multi-search'], multi);
    expect(result.status).toBe(200);
  });
});
