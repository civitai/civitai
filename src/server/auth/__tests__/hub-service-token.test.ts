import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import type * as HubServiceToken from '~/server/auth/hub-service-token';

const HUB = 'https://hub.test';
const client = { clientId: 'svc', clientSecret: 's3:cr%t' };

let hub: ReturnType<typeof vi.fn>;
let hubServiceToken: typeof HubServiceToken.hubServiceToken;

const issued = (token: string, expiresIn = 900) =>
  Response.json({ access_token: token, token_type: 'Bearer', expires_in: expiresIn });

beforeEach(async () => {
  vi.stubEnv('AUTH_JWT_ISSUER', HUB);
  installFakeCacheRedis();
  hub = vi.fn(async () => issued('token-1'));
  vi.stubGlobal('fetch', hub);
  vi.resetModules();
  ({ hubServiceToken } = await import('~/server/auth/hub-service-token'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('hubServiceToken', () => {
  it('reuses a cached token per client and resource, and mints separately for another resource', async () => {
    hub.mockResolvedValueOnce(issued('a-token')).mockResolvedValueOnce(issued('b-token'));

    expect(await hubServiceToken('https://a.test', client).token()).toBe('a-token');
    expect(await hubServiceToken('https://a.test', client).token()).toBe('a-token');
    expect(await hubServiceToken('https://b.test', client).token()).toBe('b-token');
    expect(hub).toHaveBeenCalledTimes(2);
  });

  it('never hands one client the token minted for another', async () => {
    hub.mockResolvedValueOnce(issued('svc-token')).mockResolvedValueOnce(issued('other-token'));
    const other = { clientId: 'other', clientSecret: 'x' };

    expect(await hubServiceToken('https://a.test', client).token()).toBe('svc-token');
    expect(await hubServiceToken('https://a.test', other).token()).toBe('other-token');
  });

  it('does not mint again when the resource accepts the cached token', async () => {
    const source = hubServiceToken('https://a.test', client);
    const send = vi.fn(async () => new Response(null, { status: 200 }));

    await source.call(send);
    await source.call(send);
    expect(hub).toHaveBeenCalledTimes(1);
  });

  it('retries a 401 with a fresh token, and caches that token for the next caller', async () => {
    hub.mockResolvedValueOnce(issued('stale')).mockResolvedValueOnce(issued('fresh'));
    const source = hubServiceToken('https://a.test', client);
    const send = vi.fn(
      async (token: string) => new Response(null, { status: token === 'stale' ? 401 : 200 })
    );

    expect((await source.call(send)).status).toBe(200);
    expect(send.mock.calls.map(([token]) => token)).toEqual(['stale', 'fresh']);
    expect(await source.token()).toBe('fresh');
  });

  it('returns a second 401 rather than retrying again', async () => {
    hub.mockResolvedValueOnce(issued('stale')).mockResolvedValueOnce(issued('also-refused'));
    const send = vi.fn(async () => new Response(null, { status: 401 }));

    expect((await hubServiceToken('https://a.test', client).call(send)).status).toBe(401);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('mints one replacement for a burst of requests refused with the same token', async () => {
    hub.mockResolvedValueOnce(issued('stale')).mockResolvedValueOnce(issued('fresh'));
    const source = hubServiceToken('https://a.test', client);
    const send = vi.fn(
      async (token: string) => new Response(null, { status: token === 'stale' ? 401 : 200 })
    );

    const results = await Promise.all(Array.from({ length: 5 }, () => source.call(send)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(hub).toHaveBeenCalledTimes(2);
  });

  it('replaces a refused token at most once per 30 s, however often it is refused', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      hub
        .mockResolvedValueOnce(issued('t1'))
        .mockResolvedValueOnce(issued('t2'))
        .mockResolvedValueOnce(issued('t3'));
      const source = hubServiceToken('https://a.test', client);
      const refuseAll = vi.fn(async () => new Response(null, { status: 401 }));

      await source.call(refuseAll);
      await source.call(refuseAll);
      expect(hub).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(31_000);
      await source.call(refuseAll);
      expect(hub).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a late rejection of a token it has already replaced, even past the floor', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      hub.mockResolvedValueOnce(issued('t1')).mockResolvedValueOnce(issued('t2'));
      const source = hubServiceToken('https://a.test', client);

      await source.token();
      await source.invalidate('t1');
      vi.advanceTimersByTime(31_000);
      await source.invalidate('t1');
      expect(hub).toHaveBeenCalledTimes(2);
      expect(await source.token()).toBe('t2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('replaces a token again once the floor passes, when its first replacement failed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      hub
        .mockResolvedValueOnce(issued('stale'))
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(issued('fresh'));
      const source = hubServiceToken('https://a.test', client);

      await source.token();
      await source.invalidate('stale');
      vi.advanceTimersByTime(31_000);
      await source.invalidate('stale');
      expect(await source.token()).toBe('fresh');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps serving the cached token when its replacement cannot be minted', async () => {
    hub
      .mockResolvedValueOnce(issued('stale'))
      .mockResolvedValueOnce(new Response('', { status: 503 }));
    const source = hubServiceToken('https://a.test', client);

    expect(await source.token()).toBe('stale');
    await source.invalidate('stale');
    expect(await source.token()).toBe('stale');
  });

  it('mints a fresh token after invalidate', async () => {
    hub.mockResolvedValueOnce(issued('rejected')).mockResolvedValueOnce(issued('fresh'));
    const source = hubServiceToken('https://a.test', client);

    expect(await source.token()).toBe('rejected');
    await source.invalidate();
    expect(await source.token()).toBe('fresh');
  });
});
