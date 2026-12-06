/**
 * The tRPC context of a request whose API key has no ApiKey row: the app's side of feed-go's
 * FEED_GO_GETALL_ANSWER_UNKNOWN_KEY (apps/feed-go/internal/server/getall_handbacks_test.go holds
 * feed-go to the same reading on model.getAll, a publicProcedure).
 *
 * The real createContext and the real session layer below it run: getServerAuthSession, resolveSession,
 * readRequestBearerToken and getSessionFromBearerToken. Only the outside reads are answered: the key's
 * hash, the principal cache (a miss), the primary lookup (`dbWrite.apiKey.findFirst`: no row), the hub
 * session (a user, so a cookie read would show), the origin allow-list (one host) and `isProd` (true,
 * where the origin check applies).
 *
 * What it pins: the key resolves to no session, the cookie is then never read, `isBearerAuth` is false
 * so the Origin is checked as for any caller, and the edge-cache settings are a signed-out request's.
 * So model.getAll answers it exactly as a request with no credential: the signed-out page on an allowed
 * Origin, isAcceptableOrigin's 401 elsewhere.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as SecretHash from '@civitai/auth/secret-hash';
import type * as PrincipalCache from '~/server/auth/api-key-principal-cache';
import type * as SessionClient from '~/server/auth/session-client';
import type * as EnvOther from '~/env/other';
import { dbMock } from '~/__tests__/mocks/db.mock';

const ALLOWED = 'https://site.example';

const hub = vi.hoisted(() => ({ session: null as Record<string, unknown> | null }));

vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<typeof EnvOther>()),
  isProd: true,
}));
vi.mock('~/server/utils/origin-helpers', () => ({
  isAllowedOriginRequest: (req: { headers?: Record<string, string> }) =>
    req.headers?.origin === ALLOWED,
  hostFromUrl: (v: string) => v,
  allowedOriginHosts: new Set<string>(),
}));
vi.mock('~/server/utils/server-domain', () => ({
  getRequestDomainColor: () => 'blue',
  getAllServerHosts: () => ['civitai.com'],
}));
vi.mock('~/server/services/feature-flags.service', () => ({
  getFeatureFlagsLazy: vi.fn(() => ({})),
}));
vi.mock('~/server/routers', () => ({ appRouter: {} }));
vi.mock('~/server/trpc', () => ({
  createCallerFactory: () => (ctx: unknown) => ctx,
}));
vi.mock('@civitai/auth/secret-hash', async (importOriginal) => ({
  ...(await importOriginal<typeof SecretHash>()),
  generateSecretHash: (key: string) => `hash:${key}`,
}));
vi.mock('~/server/auth/api-key-principal-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof PrincipalCache>()),
  readCachedApiKey: vi.fn(async () => ({ apiKey: null, fill: false })),
}));
vi.mock('~/server/auth/session-client', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionClient>()),
  getHubSession: vi.fn(async () => hub.session),
  maybeRollHubCookie: vi.fn(async () => undefined),
}));

const { createContext } = await import('~/server/createContext');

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
    hub.session = null;
    dbMock.dbWrite.apiKey.findFirst.mockReset().mockResolvedValue(null as never);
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

  it('never reads the session cookie: the bearer null is final', async () => {
    hub.session = { user: { id: 42, username: 'viewer-a' } };
    // Positive control: without the key, the hub session is read.
    expect((await ctxOf({ origin: ALLOWED })).user).toMatchObject({ id: 42 });
    expect((await ctxOf({ ...UNKNOWN, origin: ALLOWED })).user).toBeUndefined();
  });
});
