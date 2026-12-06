/**
 * The tRPC context of a request whose API key has no ApiKey row: the app's side of feed-go's
 * FEED_GO_GETALL_ANSWER_UNKNOWN_KEY (apps/feed-go/internal/server/getall_handbacks_test.go holds
 * feed-go to the same reading on model.getAll, a publicProcedure).
 *
 * The real createContext and the real session layer below it run: getServerAuthSession, resolveSession,
 * readRequestBearerToken and getSessionFromBearerToken, and the real origin allow-list
 * (isAllowedOriginRequest over allowedOriginHosts). Only process boundaries are answered: the key's hash
 * (a package), the primary lookup (`dbWrite.apiKey.findFirst`: no row; the principal cache is the shared
 * redis mock, a miss) and `isProd` (true, where the origin check applies).
 *
 * What it pins: the key resolves to no session, `isBearerAuth` is false so the Origin is checked as for
 * any caller, and the edge-cache settings are a signed-out request's. So model.getAll answers it exactly
 * as a request with no credential: the signed-out page on an allowed Origin, isAcceptableOrigin's 401
 * elsewhere. (That resolveSession never reads a cookie once a bearer is present is read from its code
 * and pinned on feed-go's side.)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as SecretHash from '@civitai/auth/secret-hash';
import type * as EnvOther from '~/env/other';
import { dbMock } from '~/__tests__/mocks/db.mock';

vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<typeof EnvOther>()),
  isProd: true,
}));
// The key's hash is the lookup's input; its value is irrelevant (the lookup finds no row for any key).
vi.mock('@civitai/auth/secret-hash', async (importOriginal) => ({
  ...(await importOriginal<typeof SecretHash>()),
  generateSecretHash: (key: string) => `hash:${key}`,
}));

const { createContext } = await import('~/server/createContext');
const { allowedOriginHosts } = await import('~/server/utils/origin-helpers');

// A host the real allow-list holds (built from the env), as an Origin.
const ALLOWED = `https://${[...allowedOriginHosts][0]}`;

function req(headers: Record<string, string>) {
  return {
    method: 'GET',
    url: '/api/trpc/model.getAll',
    headers,
    socket: {},
    cookies: {},
    query: {},
  } as unknown as NextApiRequest;
}
const res = () =>
  ({ once: vi.fn(), writableEnded: false, setHeader: vi.fn() } as unknown as NextApiResponse);

async function ctxOf(headers: Record<string, string>) {
  const ctx = await createContext({ req: req(headers), res: res() });
  return {
    user: ctx.user,
    acceptableOrigin: ctx.acceptableOrigin,
    cache: ctx.cache,
    apiKeyId: ctx.apiKeyId,
  };
}

const UNKNOWN = { authorization: 'Bearer k-unknown-getall' };

describe('createContext: an API key with no ApiKey row', () => {
  beforeEach(() => {
    dbMock.dbWrite.apiKey.findFirst.mockReset().mockResolvedValue(null as never);
  });

  it('reads a real allow-list host', () => {
    expect(allowedOriginHosts.size).toBeGreaterThan(0);
  });

  it('is the no-credential context on an allowed Origin, after a primary lookup', async () => {
    const withKey = await ctxOf({ ...UNKNOWN, origin: ALLOWED });
    expect(dbMock.dbWrite.apiKey.findFirst).toHaveBeenCalledTimes(1);
    const plain = await ctxOf({ origin: ALLOWED });
    expect(withKey).toEqual(plain);
    expect(withKey.user).toBeUndefined();
    expect(withKey.acceptableOrigin).toBe(true);
    expect(withKey.apiKeyId).toBeUndefined();
    // Edge-cacheable as a signed-out request.
    expect(withKey.cache).toMatchObject({ browserTTL: 60, edgeTTL: 60, staleWhileRevalidate: 30 });
  });

  it.each([
    ['a foreign Origin', { origin: 'https://elsewhere.example' }],
    ['no Origin', {}],
  ])('is refused on %s, as a request with no credential is', async (_, headers) => {
    const withKey = await ctxOf({ ...UNKNOWN, ...headers });
    const plain = await ctxOf(headers);
    expect(withKey.acceptableOrigin).toBe(false);
    expect(withKey).toEqual(plain);
  });
});
