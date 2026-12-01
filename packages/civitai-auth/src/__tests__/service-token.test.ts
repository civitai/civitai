import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ loadAuthEnv: vi.fn() }));
vi.mock('../env', () => ({ loadAuthEnv: h.loadAuthEnv }));

import { mintServiceToken, ServiceTokenError } from '../service-token';

const input = { clientId: 'svc', clientSecret: 's3:cr%t', resource: 'https://a.test' };

beforeEach(() => {
  h.loadAuthEnv.mockReturnValue({ AUTH_JWT_ISSUER: 'https://auth.test' });
});
afterEach(() => vi.unstubAllGlobals());

describe('mintServiceToken', () => {
  it('asks the hub for a client_credentials token for the resource, as the client', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ access_token: 'tok', token_type: 'Bearer', expires_in: 900 })
    );
    vi.stubGlobal('fetch', fetch);

    expect(await mintServiceToken(input)).toEqual({ accessToken: 'tok', expiresIn: 900 });

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://auth.test/api/auth/oauth/token');
    const body = new URLSearchParams(String(init.body));
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('resource')).toBe('https://a.test');
    expect(new Headers(init.headers).get('authorization')).toBe(
      `Basic ${Buffer.from('svc:s3%3Acr%25t').toString('base64')}`
    );
  });

  it('throws the status when the hub refuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 401 }))
    );

    const error = await mintServiceToken(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect((error as ServiceTokenError).status).toBe(401);
  });
});
