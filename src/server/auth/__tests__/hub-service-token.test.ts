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

  it('mints a fresh token after invalidate', async () => {
    hub.mockResolvedValueOnce(issued('rejected')).mockResolvedValueOnce(issued('fresh'));
    const source = hubServiceToken('https://a.test', client);

    expect(await source.token()).toBe('rejected');
    await source.invalidate();
    expect(await source.token()).toBe('fresh');
  });
});
