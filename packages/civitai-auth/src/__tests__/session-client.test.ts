import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SessionClaims, SessionUser } from '../types';

// Zero-config: verifier + cache + env all come from module boundaries. Mock them (no injectable config).
const h = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  return {
    store,
    verifyToken: vi.fn<(t: string) => Promise<SessionClaims | null>>(),
    cacheGet: vi.fn(async (key: string) => store.get(key) ?? null),
    loadAuthEnv: vi.fn(),
  };
});

vi.mock('../verify', () => ({ createAuthVerifier: () => ({ verifyToken: h.verifyToken }) }));
vi.mock('../redis', () => ({
  getCacheRedis: () => ({ packed: { get: h.cacheGet, set: async () => {} } }),
  sessionCacheKey: (id: number) => `session:data2:${id}`,
}));
vi.mock('../env', () => ({ loadAuthEnv: h.loadAuthEnv }));

import { createSessionClient } from '../session-client';

const key = (id: number) => `session:data2:${id}`;
const richUser = (id: number, username = 'fresh'): SessionUser =>
  ({
    id,
    username,
    showNsfw: false,
    blurNsfw: true,
    browsingLevel: 1,
    onboarding: 0,
  } as SessionUser);

type Res = { ok: boolean; status: number; json: () => Promise<unknown> };
function stubFetch(impl: (url: string, init: unknown) => Promise<Res>) {
  const fn = vi.fn(impl);
  vi.stubGlobal('fetch', fn);
  return fn;
}

beforeEach(() => {
  h.store.clear();
  h.cacheGet.mockClear();
  h.cacheGet.mockImplementation(async (key: string) => h.store.get(key) ?? null);
  h.verifyToken.mockReset();
  h.verifyToken.mockImplementation(async (t: string) =>
    t === 'bad' ? null : { sub: t, iss: 'https://auth.test' }
  );
  h.loadAuthEnv.mockReturnValue({
    AUTH_JWT_ISSUER: 'https://auth.test',
    AUTH_INTERNAL_TOKEN: 'secret-123',
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('createSessionClient — getSessionUser (read)', () => {
  it('returns the cached user without fetching', async () => {
    h.store.set(key(7), richUser(7, 'bob'));
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => null }));
    expect(await createSessionClient().getSessionUser('7')).toMatchObject({
      id: 7,
      username: 'bob',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('on a miss fetches the hub identity and returns it (no write-through)', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().getSessionUser('7')).toMatchObject({
      id: 7,
      username: 'fresh',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(h.store.has(key(7))).toBe(false); // consumer does NOT write — the producer does
  });

  it('fetches the verified token iss + /api/auth/identity with a Bearer (bounded by an AbortSignal)', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    await createSessionClient().getSessionUser('7');
    expect(fetch).toHaveBeenCalledWith('https://auth.test/api/auth/identity', {
      headers: { authorization: 'Bearer 7' },
      signal: expect.any(AbortSignal), // the new identity-fetch timeout — armed on every read
    });
  });

  it('treats a clearedAt tombstone as a miss', async () => {
    h.store.set(key(7), { id: 7, clearedAt: 1 });
    const fetch = stubFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => richUser(7, 'new'),
    }));
    expect(await createSessionClient().getSessionUser('7')).toMatchObject({ username: 'new' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns null when the hub reports no session (401)', async () => {
    const fetch = stubFetch(async () => ({ ok: false, status: 401, json: async () => null }));
    expect(await createSessionClient().getSessionUser('7')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns null for an invalid token without reading cache or fetching', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => null }));
    expect(await createSessionClient().getSessionUser('bad')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.cacheGet).not.toHaveBeenCalled();
  });

  it('single-flights concurrent misses for the same user (one fetch)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = stubFetch(async () => {
      await gate;
      return { ok: true, status: 200, json: async () => richUser(7, 'one') };
    });
    const client = createSessionClient();
    const a = client.getSessionUser('7');
    const b = client.getSessionUser('7');
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect(await a).toMatchObject({ username: 'one' });
    expect(await b).toMatchObject({ username: 'one' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails open to a fetch when the cache read throws', async () => {
    h.cacheGet.mockImplementationOnce(async () => {
      throw new Error('redis down');
    });
    const fetch = stubFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => richUser(7, 'db'),
    }));
    expect(await createSessionClient().getSessionUser('7')).toMatchObject({ username: 'db' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns null when the hub fetch throws (no warm cache to fall back to)', async () => {
    const fetch = stubFetch(async () => {
      throw new Error('hub unreachable');
    });
    expect(await createSessionClient().getSessionUser('7')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns null when the token has no issuer to resolve against', async () => {
    h.verifyToken.mockImplementation(async (t: string) => ({ sub: t })); // no iss
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => null }));
    expect(await createSessionClient().getSessionUser('7')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

// SPOF FIX — the identity read routes IN-CLUSTER via AUTH_HUB_INTERNAL_URL, but the anti-spoof
// trustedHubBase(iss) guard is UNCHANGED: validate against the public trusted issuer, fetch from the internal
// address. These tests pin both halves.
describe('createSessionClient — internal identity routing (AUTH_HUB_INTERNAL_URL)', () => {
  it('routes the identity fetch to AUTH_HUB_INTERNAL_URL when set + iss is trusted', async () => {
    h.loadAuthEnv.mockReturnValue({
      AUTH_JWT_ISSUER: 'https://auth.test',
      AUTH_INTERNAL_TOKEN: 'secret-123',
      AUTH_HUB_INTERNAL_URL: 'http://auth-hub.internal.svc.cluster.local:3000',
    });
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().getSessionUser('7')).toMatchObject({ id: 7 });
    // FETCH target is the internal svc; the bearer is still the user's token.
    expect(fetch).toHaveBeenCalledWith(
      'http://auth-hub.internal.svc.cluster.local:3000/api/auth/identity',
      { headers: { authorization: 'Bearer 7' }, signal: expect.any(AbortSignal) }
    );
  });

  it('falls back to the public iss base when AUTH_HUB_INTERNAL_URL is unset (backward-compatible)', async () => {
    // beforeEach env has NO AUTH_HUB_INTERNAL_URL.
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    await createSessionClient().getSessionUser('7');
    expect(fetch).toHaveBeenCalledWith(
      'https://auth.test/api/auth/identity',
      expect.objectContaining({ headers: { authorization: 'Bearer 7' } })
    );
  });

  it('STILL rejects a spoofed/untrusted iss even with AUTH_HUB_INTERNAL_URL set (no bypass, no fetch)', async () => {
    // The internal override must NEVER let an untrusted issuer through — trustedHubBase(iss) runs first.
    h.loadAuthEnv.mockReturnValue({
      AUTH_JWT_ISSUER: 'https://auth.test',
      AUTH_INTERNAL_TOKEN: 'secret-123',
      AUTH_HUB_INTERNAL_URL: 'http://auth-hub.internal.svc.cluster.local:3000',
    });
    h.verifyToken.mockImplementation(async (t: string) => ({
      sub: t,
      iss: 'https://evil.example',
    }));
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().getSessionUser('7')).toBeNull(); // fail closed
    expect(fetch).not.toHaveBeenCalled(); // bearer never left for the untrusted issuer
  });
});

// A fetch that never settles on its own: it rejects only when its AbortSignal fires, like real fetch.
const hungFetch = (_url: string, init: unknown) =>
  new Promise((_resolve, reject) => {
    const signal = (init as { signal: AbortSignal }).signal;
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason));
  }) as Promise<Res>;

describe('createSessionClient — resolveSessionUser (why a token did not resolve)', () => {
  afterEach(() => vi.useRealTimers());
  const UNAVAILABLE = { user: null, reason: 'unavailable' };
  const INVALID = { user: null, reason: 'invalid' };

  it('cache hit → the user', async () => {
    h.store.set(key(7), richUser(7, 'cached'));
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => null }));
    expect(await createSessionClient().resolveSessionUser('7')).toEqual({
      user: richUser(7, 'cached'),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('cold cache + hub timeout → unavailable', async () => {
    vi.useFakeTimers();
    stubFetch(hungFetch);
    const p = createSessionClient().resolveSessionUser('7');
    await vi.advanceTimersByTimeAsync(1500);
    expect(await p).toEqual(UNAVAILABLE);
  });

  it.each([
    ['hub 500', async () => ({ ok: false, status: 500, json: async () => null })],
    ['hub 429', async () => ({ ok: false, status: 429, json: async () => null })],
    [
      'unparseable 200 body',
      async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token');
        },
      }),
    ],
    [
      'network error',
      async (): Promise<Res> => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('%s → unavailable, and getSessionUser still returns null', async (_name, impl) => {
    stubFetch(impl);
    const client = createSessionClient();
    expect(await client.resolveSessionUser('7')).toEqual(UNAVAILABLE);
    expect(await client.getSessionUser('7')).toBeNull();
  });

  it.each([401, 404])('hub %i → invalid', async (status) => {
    stubFetch(async () => ({ ok: false, status, json: async () => null }));
    expect(await createSessionClient().resolveSessionUser('7')).toEqual(INVALID);
  });

  it('hub 200 with a null body → invalid', async () => {
    stubFetch(async () => ({ ok: true, status: 200, json: async () => null }));
    expect(await createSessionClient().resolveSessionUser('7')).toEqual(INVALID);
  });

  it('a token that fails verification → invalid, no fetch', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().resolveSessionUser('bad')).toEqual(INVALID);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a non-numeric subject → invalid, no fetch', async () => {
    h.verifyToken.mockImplementation(async () => ({ sub: 'abc', iss: 'https://auth.test' }));
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().resolveSessionUser('7')).toEqual(INVALID);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('an untrusted issuer → invalid, no fetch', async () => {
    h.verifyToken.mockImplementation(async (t: string) => ({ sub: t, iss: 'https://evil.test' }));
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().resolveSessionUser('7')).toEqual(INVALID);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('two concurrent cold calls that time out share one fetch and both get unavailable', async () => {
    vi.useFakeTimers();
    const fetch = stubFetch(hungFetch);
    const client = createSessionClient();
    const a = client.resolveSessionUser('7');
    const b = client.resolveSessionUser('7');
    await vi.advanceTimersByTimeAsync(1500);
    expect(await a).toEqual(UNAVAILABLE);
    expect(await b).toEqual(UNAVAILABLE);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('createSessionClient — identity-fetch timeout (fail-open + instrumentation)', () => {
  afterEach(() => vi.useRealTimers());

  it('aborts a hung identity fetch at the timeout, resolves to the miss behavior (null), and reports timeout', async () => {
    vi.useFakeTimers();
    const onIdentityLeg =
      vi.fn<(outcome: 'hit' | 'miss' | 'timeout' | 'error', s: number) => void>();
    // A fetch that never settles on its own — it only rejects when its AbortSignal fires (like real fetch).
    stubFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = (init as { signal: AbortSignal }).signal;
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason));
        }) as Promise<Res>
    );
    const p = createSessionClient({ onIdentityLeg }).getSessionUser('7');
    await vi.advanceTimersByTimeAsync(1500); // trip AbortSignal.timeout(1500)
    expect(await p).toBeNull(); // unchanged miss behavior — does NOT stall
    expect(onIdentityLeg).toHaveBeenCalledWith('timeout', expect.any(Number));
  });

  it('reports outcome "hit" on a successful identity fetch', async () => {
    const onIdentityLeg =
      vi.fn<(outcome: 'hit' | 'miss' | 'timeout' | 'error', s: number) => void>();
    stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    await createSessionClient({ onIdentityLeg }).getSessionUser('7');
    expect(onIdentityLeg).toHaveBeenCalledWith('hit', expect.any(Number));
  });
});

// SPOF FIX pt.2 — the API-key/OAuth by-userId read + the hub write paths were the residual hairpin (they go
// through hubFetch → the public AUTH_JWT_ISSUER with no timeout). hubFetch now prefers AUTH_HUB_INTERNAL_URL
// and bounds the hop; these are the by-id-read tests. (hubBaseUrl / write-path routing exercised elsewhere.)
describe('createSessionClient — getSessionUserById internal routing + timeout', () => {
  it('routes the by-id read to AUTH_HUB_INTERNAL_URL when set', async () => {
    h.loadAuthEnv.mockReturnValue({
      AUTH_JWT_ISSUER: 'https://auth.test',
      AUTH_INTERNAL_TOKEN: 'secret-123',
      AUTH_HUB_INTERNAL_URL: 'http://auth-hub.internal.svc.cluster.local:3000',
    });
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    await createSessionClient().getSessionUserById(7);
    expect(fetch).toHaveBeenCalledWith(
      'http://auth-hub.internal.svc.cluster.local:3000/api/auth/identity?userId=7',
      { headers: { authorization: 'Bearer secret-123' }, signal: expect.any(AbortSignal) }
    );
  });

  it('fails safe (null) and reports "timeout" when the by-id hop aborts', async () => {
    const onIdentityByIdLeg =
      vi.fn<(outcome: 'hit' | 'miss' | 'timeout' | 'error', s: number) => void>();
    // Simulate hubFetch's AbortSignal.timeout firing: fetch rejects with a TimeoutError-named error.
    stubFetch(async () => {
      throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
    });
    const user = await createSessionClient({ onIdentityByIdLeg }).getSessionUserById(7);
    expect(user).toBeNull(); // unchanged unreachable→null behavior, just bounded
    expect(onIdentityByIdLeg).toHaveBeenCalledWith('timeout', expect.any(Number));
  });

  it('reports "miss" on a 404 and "hit" on success', async () => {
    const onIdentityByIdLeg =
      vi.fn<(outcome: 'hit' | 'miss' | 'timeout' | 'error', s: number) => void>();
    stubFetch(async () => ({ ok: false, status: 404, json: async () => null }));
    await createSessionClient({ onIdentityByIdLeg }).getSessionUserById(7);
    expect(onIdentityByIdLeg).toHaveBeenLastCalledWith('miss', expect.any(Number));
    stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(8) }));
    await createSessionClient({ onIdentityByIdLeg }).getSessionUserById(8);
    expect(onIdentityByIdLeg).toHaveBeenLastCalledWith('hit', expect.any(Number));
  });
});

// Item 2 — a THROWING metric callback must never corrupt the auth result (safeInvoke). Without the guard, a
// throw right after a successful fetch would bubble to the surrounding catch → return null → a valid session
// would appear unauthenticated.
describe('createSessionClient — instrumentation is best-effort (throwing callback is swallowed)', () => {
  it('still resolves the user when onIdentityLeg throws on "hit"', async () => {
    stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7, 'fresh') }));
    const onIdentityLeg = vi.fn(() => {
      throw new Error('metrics registry exploded');
    });
    const user = await createSessionClient({ onIdentityLeg }).getSessionUser('7');
    expect(user).toMatchObject({ id: 7, username: 'fresh' }); // auth SUCCEEDS despite the throwing callback
    expect(onIdentityLeg).toHaveBeenCalled();
  });

  it('still resolves the by-id user when onIdentityByIdLeg throws', async () => {
    stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7, 'byid') }));
    const onIdentityByIdLeg = vi.fn(() => {
      throw new Error('boom');
    });
    const user = await createSessionClient({ onIdentityByIdLeg }).getSessionUserById(7);
    expect(user).toMatchObject({ id: 7, username: 'byid' });
  });
});

describe('createSessionClient — getSessionUserById (read by userId)', () => {
  it('returns the cached user without fetching', async () => {
    h.store.set(key(7), richUser(7, 'bob'));
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => null }));
    expect(await createSessionClient().getSessionUserById(7)).toMatchObject({
      id: 7,
      username: 'bob',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('on a miss fetches the INTERNAL-authed read-through endpoint by userId (no write-through)', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().getSessionUserById(7)).toMatchObject({
      id: 7,
      username: 'fresh',
    });
    expect(fetch).toHaveBeenCalledWith('https://auth.test/api/auth/identity?userId=7', {
      headers: { authorization: 'Bearer secret-123' },
      signal: expect.any(AbortSignal), // hubFetch now bounds the hop
    });
    expect(h.store.has(key(7))).toBe(false); // consumer does NOT write — the hub producer does
  });

  it('treats a clearedAt tombstone as a miss', async () => {
    h.store.set(key(7), { id: 7, clearedAt: 1 });
    const fetch = stubFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => richUser(7, 'new'),
    }));
    expect(await createSessionClient().getSessionUserById(7)).toMatchObject({ username: 'new' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns null (without fetching) when AUTH_INTERNAL_TOKEN is unset', async () => {
    h.loadAuthEnv.mockReturnValue({ AUTH_JWT_ISSUER: 'https://auth.test' });
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().getSessionUserById(7)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns null for a non-finite userId without reading cache or fetching', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().getSessionUserById(Number.NaN)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.cacheGet).not.toHaveBeenCalled();
  });

  it('returns null when the hub reports no such user (404)', async () => {
    const fetch = stubFetch(async () => ({ ok: false, status: 404, json: async () => null }));
    expect(await createSessionClient().getSessionUserById(7)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns null when the hub fetch throws (unreachable / not configured)', async () => {
    const fetch = stubFetch(async () => {
      throw new Error('hub unreachable');
    });
    expect(await createSessionClient().getSessionUserById(7)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('single-flights concurrent misses for the same user (one fetch)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = stubFetch(async () => {
      await gate;
      return { ok: true, status: 200, json: async () => richUser(7, 'one') };
    });
    const client = createSessionClient();
    const a = client.getSessionUserById(7);
    const b = client.getSessionUserById(7);
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect(await a).toMatchObject({ username: 'one' });
    expect(await b).toMatchObject({ username: 'one' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails open to a fetch when the cache read throws', async () => {
    h.cacheGet.mockImplementationOnce(async () => {
      throw new Error('redis down');
    });
    const fetch = stubFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => richUser(7, 'db'),
    }));
    expect(await createSessionClient().getSessionUserById(7)).toMatchObject({ username: 'db' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('createSessionClient — invalidate / refresh (write)', () => {
  it('invalidate POSTs a bust (refresh:false) with the env service token and returns void', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 204, json: async () => null }));
    await expect(createSessionClient().invalidate(7)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith('https://auth.test/api/auth/identity', {
      method: 'POST',
      headers: { authorization: 'Bearer secret-123', 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 7, refresh: false }),
      signal: expect.any(AbortSignal), // hubFetch now bounds the write hop too
    });
  });

  it('refresh POSTs refresh:true and returns the fresh user', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    expect(await createSessionClient().refresh(7)).toMatchObject({ id: 7, username: 'fresh' });
    expect(fetch).toHaveBeenCalledWith(
      'https://auth.test/api/auth/identity',
      expect.objectContaining({ body: JSON.stringify({ userId: 7, refresh: true }) })
    );
  });

  it('refresh returns null when the hub reports no such user', async () => {
    stubFetch(async () => ({ ok: true, status: 200, json: async () => null }));
    expect(await createSessionClient().refresh(7)).toBeNull();
  });

  it('throws on a non-ok response', async () => {
    stubFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    await expect(createSessionClient().invalidate(7)).rejects.toThrow(/invalidate failed: 500/);
  });

  it('throws (without fetching) when AUTH_INTERNAL_TOKEN is unset', async () => {
    h.loadAuthEnv.mockReturnValue({ AUTH_JWT_ISSUER: 'https://auth.test' });
    const fetch = stubFetch(async () => ({ ok: true, status: 204, json: async () => null }));
    await expect(createSessionClient().invalidate(7)).rejects.toThrow(/AUTH_INTERNAL_TOKEN/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('throws (without fetching) when AUTH_JWT_ISSUER is unset', async () => {
    h.loadAuthEnv.mockReturnValue({ AUTH_INTERNAL_TOKEN: 'secret-123' });
    const fetch = stubFetch(async () => ({ ok: true, status: 204, json: async () => null }));
    await expect(createSessionClient().invalidate(7)).rejects.toThrow(/AUTH_JWT_ISSUER/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('createSessionClient — invalidateAll (mass cutoff)', () => {
  it('POSTs scope:"all" with the service token, and resolves on 204', async () => {
    const fetch = stubFetch(async () => ({ ok: true, status: 204, json: async () => null }));
    await expect(createSessionClient().invalidateAll()).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledWith('https://auth.test/api/auth/identity', {
      method: 'POST',
      headers: { authorization: 'Bearer secret-123', 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'all' }),
      signal: expect.any(AbortSignal), // hubFetch now bounds the write hop too
    });
  });

  it('throws on a non-ok response', async () => {
    stubFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    await expect(createSessionClient().invalidateAll()).rejects.toThrow(
      /invalidateAll failed: 500/
    );
  });

  it('throws (without fetching) when AUTH_INTERNAL_TOKEN is unset', async () => {
    h.loadAuthEnv.mockReturnValue({ AUTH_JWT_ISSUER: 'https://auth.test' });
    const fetch = stubFetch(async () => ({ ok: true, status: 204, json: async () => null }));
    await expect(createSessionClient().invalidateAll()).rejects.toThrow(/AUTH_INTERNAL_TOKEN/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('createSessionClient — cache read on a dead Redis (queued command never settles)', () => {
  afterEach(() => vi.useRealTimers());

  // A disconnected node-redis client queues the command: no resolve, no reject.
  const hang = () => h.cacheGet.mockImplementation(() => new Promise(() => {}));

  it('getSessionUser gives up on the cache read and falls through to the hub fetch', async () => {
    vi.useFakeTimers();
    hang();
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    const p = createSessionClient().getSessionUser('7');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toMatchObject({ id: 7 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('getSessionUserById gives up on the cache read and falls through to the hub fetch', async () => {
    vi.useFakeTimers();
    hang();
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    const p = createSessionClient().getSessionUserById(7);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toMatchObject({ id: 7 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves no pending timer behind after a fast cache hit', async () => {
    vi.useFakeTimers();
    h.store.set(key(7), richUser(7));
    await createSessionClient().getSessionUserById(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('swallows a late rejection of the abandoned read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // keep setImmediate real
    let rejectRead!: (e: Error) => void;
    h.cacheGet.mockImplementation(
      () => new Promise((_res, rej) => (rejectRead = rej)) as Promise<never>
    );
    stubFetch(async () => ({ ok: true, status: 200, json: async () => richUser(7) }));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const p = createSessionClient().getSessionUserById(7);
      await vi.advanceTimersByTimeAsync(1000);
      await p;
      rejectRead(new Error('connection closed'));
      await vi.advanceTimersByTimeAsync(10);
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('createSessionClient — a cached record must match the requested id', () => {
  type Client = ReturnType<typeof createSessionClient>;
  const reads: [string, (client: Client) => Promise<SessionUser | null>][] = [
    ['by token', (client) => client.getSessionUser('7')],
    ['by user id', (client) => client.getSessionUserById(7)],
  ];
  const hubAnswers = (user: SessionUser) =>
    stubFetch(async () => ({ ok: true, status: 200, json: async () => user }));

  describe.each(reads)('read %s', (_name, read) => {
    it('asks the hub when the cached record has another id, and counts it once', async () => {
      h.store.set(key(7), richUser(8, 'other'));
      const fetch = hubAnswers(richUser(7, 'fresh'));
      const onIdMismatch = vi.fn();

      expect(await read(createSessionClient({ onIdMismatch }))).toMatchObject({
        id: 7,
        username: 'fresh',
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(onIdMismatch.mock.calls).toEqual([[{ source: 'cache', moderator: false }]]);
    });

    it.each([
      ['answers 503', async () => ({ ok: false, status: 503, json: async () => null })],
      [
        'cannot be reached',
        async () => {
          throw new Error('unreachable');
        },
      ],
    ])('resolves to no user when the hub then %s', async (_case, impl) => {
      h.store.set(key(7), richUser(8, 'other'));
      const fetch = stubFetch(impl);

      expect(await read(createSessionClient())).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a number id', { ...richUser(7) }],
      ['a numeric string id', { ...richUser(7), id: '7' }],
      ['a moderator', { ...richUser(7), isModerator: true }],
    ])('serves a matching record with %s from the cache', async (_case, record) => {
      h.store.set(key(7), record);
      const fetch = hubAnswers(richUser(7, 'fresh'));
      const onIdMismatch = vi.fn();

      expect(await read(createSessionClient({ onIdMismatch }))).toBe(record);
      expect(fetch).not.toHaveBeenCalled();
      expect(onIdMismatch).not.toHaveBeenCalled();
    });

    it('asks the hub for a record without an id', async () => {
      const { id: _id, ...record } = richUser(7, 'no-id');
      h.store.set(key(7), record);
      const fetch = hubAnswers(richUser(7, 'fresh'));

      expect(await read(createSessionClient())).toMatchObject({ username: 'fresh' });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('shares one hub call between concurrent reads, and none once the entry is replaced', async () => {
      h.store.set(key(7), richUser(8, 'other'));
      const fetch = stubFetch(async () => {
        h.store.set(key(7), richUser(7, 'fresh')); // the hub replaces the entry while answering
        return { ok: true, status: 200, json: async () => richUser(7, 'fresh') };
      });
      const client = createSessionClient();

      const users = await Promise.all([read(client), read(client), read(client)]);
      expect(users.map((user) => user?.id)).toEqual([7, 7, 7]);
      expect(await read(client)).toMatchObject({ id: 7 });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('still asks the hub when the callback throws, and reports a moderator record', async () => {
      h.store.set(key(7), { ...richUser(8), isModerator: true });
      hubAnswers(richUser(7, 'fresh'));
      const onIdMismatch = vi.fn(() => {
        throw new Error('metrics registry exploded');
      });

      expect(await read(createSessionClient({ onIdMismatch }))).toMatchObject({ id: 7 });
      expect(onIdMismatch).toHaveBeenCalledWith({ source: 'cache', moderator: true });
    });
  });

  it("a view-as token is served the viewed user's cached record", async () => {
    h.verifyToken.mockResolvedValue({ sub: '7', iss: 'https://auth.test', impersonatedBy: 99 });
    h.store.set(key(7), richUser(7, 'viewed'));
    const fetch = hubAnswers(richUser(7, 'fresh'));

    expect(await createSessionClient().getSessionUser('t')).toMatchObject({ username: 'viewed' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('after an account switch each token is served its own cached record', async () => {
    h.store.set(key(7), richUser(7, 'first'));
    h.store.set(key(8), richUser(8, 'second'));
    const fetch = hubAnswers(richUser(7, 'fresh'));
    const client = createSessionClient();

    expect(await client.getSessionUser('7')).toMatchObject({ username: 'first' });
    expect(await client.getSessionUser('8')).toMatchObject({ username: 'second' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('createSessionClient — a memorialized account', () => {
  const memorialized = (id: number) => ({ ...richUser(id), memorialized: true } as SessionUser);
  const impersonating = () =>
    h.verifyToken.mockImplementation(async (t: string) => ({
      sub: t,
      iss: 'https://auth.test',
      impersonatedBy: 99,
    }));

  it('a token resolves to no user on a cache hit carrying the marker', async () => {
    h.store.set(key(7), memorialized(7));
    const fetch = stubFetch(async () => ({ ok: true, status: 200, json: async () => null }));
    const client = createSessionClient();

    expect(await client.resolveSessionUser('7')).toEqual({ user: null, reason: 'invalid' });
    expect(await client.getSessionUser('7')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a token resolves to no user when the hub fetch returns the marker', async () => {
    stubFetch(async () => ({ ok: true, status: 200, json: async () => memorialized(7) }));
    expect(await createSessionClient().resolveSessionUser('7')).toEqual({
      user: null,
      reason: 'invalid',
    });
  });

  it('an impersonation token still resolves to it', async () => {
    impersonating();
    h.store.set(key(7), memorialized(7));
    expect(await createSessionClient().getSessionUser('7')).toMatchObject({ id: 7 });
  });

  it('a by-id read still returns it, from the same cache entry', async () => {
    h.store.set(key(7), memorialized(7));
    expect(await createSessionClient().getSessionUserById(7)).toMatchObject({
      id: 7,
      memorialized: true,
    });
  });

  it('a token resolves as before without the marker (positive control)', async () => {
    h.store.set(key(7), richUser(7));
    expect(await createSessionClient().getSessionUser('7')).toMatchObject({ id: 7 });
  });
});

describe('createSessionClient — when no answer can be confirmed', () => {
  const ENV = { AUTH_JWT_ISSUER: 'https://auth.test', AUTH_INTERNAL_TOKEN: 'secret-123' };
  const other = (over: Partial<SessionUser> = {}) => ({ ...richUser(8, 'other'), ...over });
  const answers =
    (status: number, body: unknown = null, header?: string) =>
    async () => ({
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(header ? { 'x-session-unconfirmed': header } : {}),
      json: async () => body,
    });
  const fails = (err: Error) => async (): Promise<Res> => {
    throw err;
  };
  const timeout = () => fails(Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
  const UNCONFIRMED = { user: null, reason: 'unconfirmed' };
  const UNAVAILABLE = { user: null, reason: 'unavailable' };

  describe('by token', () => {
    it.each([
      ['a wrong hub record', false, answers(200, other()), UNCONFIRMED],
      ['a wrong cached record and a wrong hub record', true, answers(200, other()), UNCONFIRMED],
      ['a wrong cached record and a hub timeout', true, timeout(), UNCONFIRMED],
      ['a wrong cached record and a hub 500', true, answers(500), UNCONFIRMED],
      ['a hub 503 marked unconfirmed', false, answers(503, null, '1'), UNCONFIRMED],
      ['a plain hub 503', false, answers(503), UNAVAILABLE],
      ['a hub timeout alone', false, timeout(), UNAVAILABLE],
      [
        'a wrong cached record and a hub 401',
        true,
        answers(401),
        { user: null, reason: 'invalid' },
      ],
    ])('%s', async (_case, wrongCache, hub, expected) => {
      if (wrongCache) h.store.set(key(7), other());
      stubFetch(hub);
      const client = createSessionClient({ onIdMismatch: vi.fn() });
      expect(await client.resolveSessionUser('7')).toEqual(expected);
    });

    it('two callers sharing one wrong hub answer both get no user, and it is counted once', async () => {
      const fetch = stubFetch(answers(200, other({ isModerator: true })));
      const onIdMismatch = vi.fn();
      const client = createSessionClient({ onIdMismatch });
      expect(
        await Promise.all([client.resolveSessionUser('7'), client.resolveSessionUser('7')])
      ).toEqual([UNCONFIRMED, UNCONFIRMED]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(onIdMismatch.mock.calls).toEqual([[{ source: 'hub', moderator: true }]]);
    });
  });

  describe('by user id', () => {
    it.each([
      ['404', answers(404), { user: null, reason: 'none' }],
      ['401', answers(401), UNAVAILABLE],
      ['500', answers(500), UNAVAILABLE],
      ['503', answers(503), UNAVAILABLE],
      ['503 marked unconfirmed', answers(503, null, '1'), UNAVAILABLE],
      ['a timeout', timeout(), UNAVAILABLE],
      ['a network error', fails(new Error('unreachable')), UNAVAILABLE],
      ['200 with no record', answers(200, null), UNAVAILABLE],
      [
        '200 with an unreadable body',
        async () => ({ ok: true, status: 200, json: fails(new SyntaxError('bad json')) }),
        UNAVAILABLE,
      ],
      ["200 with another user's record", answers(200, other()), UNCONFIRMED],
      ['200 with a record without an id', answers(200, { username: 'x' }), UNCONFIRMED],
    ])('%s', async (_case, hub, expected) => {
      stubFetch(hub);
      const client = createSessionClient({ onIdMismatch: vi.fn() });
      expect(await client.resolveSessionUserById(7)).toEqual(expected);
      expect(await client.getSessionUserById(7)).toBeNull();
    });

    it('returns the user on a matching answer', async () => {
      stubFetch(answers(200, richUser(7)));
      expect(await createSessionClient().resolveSessionUserById(7)).toEqual({ user: richUser(7) });
    });

    it('is "none" for a non-numeric id and without a service token, without asking the hub', async () => {
      const fetch = stubFetch(answers(200, richUser(7)));
      expect(await createSessionClient().resolveSessionUserById(NaN)).toEqual({
        user: null,
        reason: 'none',
      });
      h.loadAuthEnv.mockReturnValue({ AUTH_JWT_ISSUER: 'https://auth.test' });
      expect(await createSessionClient().resolveSessionUserById(7)).toEqual({
        user: null,
        reason: 'none',
      });
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('AUTH_SESSION_OUTAGE_503=true: a pause after a failed by-id read', () => {
    beforeEach(() => {
      h.loadAuthEnv.mockReturnValue({ ...ENV, AUTH_SESSION_OUTAGE_503: 'true' });
      vi.useFakeTimers({ toFake: ['performance', 'Date'] });
    });
    afterEach(() => vi.useRealTimers());

    it.each([
      ['a 503', answers(503)],
      ['a timeout', timeout()],
    ])('after %s, that user is not asked for again for two seconds', async (_case, hub) => {
      const fetch = stubFetch(hub);
      const client = createSessionClient();
      expect(await client.resolveSessionUserById(7)).toEqual(UNAVAILABLE);
      vi.advanceTimersByTime(1_999);
      expect(await client.resolveSessionUserById(7)).toEqual(UNAVAILABLE);
      expect(fetch).toHaveBeenCalledTimes(1);

      stubFetch(answers(200, richUser(7)));
      vi.advanceTimersByTime(1);
      expect(await client.resolveSessionUserById(7)).toEqual({ user: richUser(7) });
    });

    it('does not affect another user, or a record already in the cache', async () => {
      stubFetch(async (url) => (url.endsWith('=7') ? answers(503)() : answers(200, richUser(9))()));
      const client = createSessionClient();
      expect(await client.resolveSessionUserById(7)).toEqual(UNAVAILABLE);
      expect(await client.resolveSessionUserById(9)).toEqual({ user: richUser(9) });
      h.store.set(key(7), richUser(7));
      expect(await client.resolveSessionUserById(7)).toEqual({ user: richUser(7) });
    });

    it.each([
      ['no such user', answers(404), { user: null, reason: 'none' }],
      ["another user's record", answers(200, other()), UNCONFIRMED],
    ])('does not follow an answer of %s', async (_case, hub, expected) => {
      const fetch = stubFetch(hub);
      const client = createSessionClient({ onIdMismatch: vi.fn() });
      expect(await client.resolveSessionUserById(7)).toEqual(expected);
      expect(await client.resolveSessionUserById(7)).toEqual(expected);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('holds a bounded number of users, dropping the oldest', async () => {
      const fetch = stubFetch(answers(503));
      const client = createSessionClient();
      for (let id = 1; id <= 10_001; id++) await client.resolveSessionUserById(id);
      fetch.mockClear();
      await client.resolveSessionUserById(2);
      expect(fetch).not.toHaveBeenCalled();
      await client.resolveSessionUserById(1);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });

  it('without AUTH_SESSION_OUTAGE_503 every failed by-id read asks the hub again', async () => {
    const fetch = stubFetch(answers(503));
    const client = createSessionClient();
    await client.resolveSessionUserById(7);
    await client.resolveSessionUserById(7);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("refresh throws rather than return another user's record", async () => {
    stubFetch(answers(200, other()));
    await expect(createSessionClient({ onIdMismatch: vi.fn() }).refresh(7)).rejects.toThrow(
      /another id/
    );
  });

  it('without a callback writes one log line that names no user', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.store.set(key(7), other());
    stubFetch(answers(200, richUser(7)));
    await createSessionClient().getSessionUserById(7);
    expect(warn.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { type: 'warning', name: 'session-id-mismatch', source: 'cache', moderator: false },
    ]);
    warn.mockRestore();
  });

  describe('AUTH_SESSION_ID_CHECK=count', () => {
    beforeEach(() => h.loadAuthEnv.mockReturnValue({ ...ENV, AUTH_SESSION_ID_CHECK: 'count' }));

    it.each([
      ['cache', true],
      ['hub', false],
    ] as const)('uses and counts a wrong record from the %s', async (source, cached) => {
      if (cached) h.store.set(key(7), other());
      stubFetch(answers(200, other()));
      const onIdMismatch = vi.fn();
      const client = createSessionClient({ onIdMismatch });
      expect(await client.getSessionUser('7')).toMatchObject({ id: 8 });
      expect(await client.getSessionUserById(7)).toMatchObject({ id: 8 });
      expect(onIdMismatch.mock.calls).toEqual([
        [{ source, moderator: false }],
        [{ source, moderator: false }],
      ]);
    });
  });
});
