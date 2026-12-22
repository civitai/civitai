import type * as CivitaiRedis from '@civitai/redis';
import type { NextApiHandler } from 'next';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * What a request with an API key is answered when its user cannot be read. The route, the endpoint
 * wrappers, the bearer path and the session client are the real ones; the hub is a stubbed `fetch`.
 */

vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET ??= 'test-secret';
  process.env.AUTH_JWT_ISSUER = 'https://auth.test';
  process.env.AUTH_INTERNAL_TOKEN = 'service-token';
});

// The session client's own connection to the shared cache, here an empty one.
vi.mock('@civitai/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiRedis>()),
  createCacheRedis: () => ({ packed: { get: async () => null } }),
}));

let hub: () => Promise<Response>;
vi.stubGlobal(
  'fetch',
  vi.fn(async () => hub())
);
afterAll(() => vi.unstubAllGlobals());

/** The package reads its env once, so each setting of the switch gets its own module graph. */
async function loadRoute(outage503: string | undefined): Promise<NextApiHandler> {
  vi.resetModules();
  if (outage503 === undefined) delete process.env.AUTH_SESSION_OUTAGE_503;
  else process.env.AUTH_SESSION_OUTAGE_503 = outage503;
  return (await import('~/pages/api/v1/me')).default as NextApiHandler;
}

async function call(route: NextApiHandler) {
  const headers: Record<string, unknown> = {};
  const res = {
    statusCode: 200,
    headersSent: false,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    setHeader(name: string, value: unknown) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader: (name: string) => headers[name.toLowerCase()],
    json: () => res,
    send: () => res,
    end: () => res,
    on: () => res,
    once: () => res,
  };
  const req = {
    method: 'GET',
    url: '/api/v1/me',
    headers: { host: 'localhost', authorization: 'Bearer some-key' },
    query: {},
    cookies: {},
  };
  await route(req as never, res as never);
  return { status: res.statusCode, retryAfter: headers['retry-after'] };
}

const status = (code: number) => async () => new Response(null, { status: code });
const timeout = async () => {
  throw Object.assign(new Error('aborted'), { name: 'TimeoutError' });
};

beforeEach(() => {
  dbMock.dbWrite.apiKey.findFirst.mockResolvedValue({
    id: 77,
    userId: 5,
    tokenScope: 1,
    tokenScopeWide: null,
    lastUsedAt: new Date(),
    buzzLimit: null,
    clientId: null,
    type: 'User',
    expiresAt: null,
  } as never);
});

describe('/api/v1/me with an API key', () => {
  it.each([
    ['answers 503', status(503)],
    ['times out', timeout],
  ])('is 503 when the hub %s and AUTH_SESSION_OUTAGE_503 is true', async (_case, answer) => {
    hub = answer;
    expect(await call(await loadRoute('true'))).toEqual({ status: 503, retryAfter: undefined });
  });

  it.each([
    ['answers 503', status(503)],
    ['times out', timeout],
  ])('is 401 when the hub %s and the setting is unset', async (_case, answer) => {
    hub = answer;
    expect((await call(await loadRoute(undefined))).status).toBe(401);
  });

  it('is 401 when the hub has no such user, with the setting on', async () => {
    hub = status(404);
    expect((await call(await loadRoute('true'))).status).toBe(401);
  });

  it('is 401 for an unknown key, with the setting on, and the hub is not asked', async () => {
    hub = status(503);
    dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null as never);
    const route = await loadRoute('true');
    vi.mocked(fetch).mockClear();
    expect((await call(route)).status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});
