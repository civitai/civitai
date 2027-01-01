import { byIdReads } from '~/__tests__/mocks/session-client';
import http from 'node:http';
import { hkdfSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { legacySessionCookieName } from '@civitai/auth';
import { EncryptJWT } from 'jose';
import type { NextApiHandler, NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as FliptClient from '~/server/flipt/client';

/**
 * The preview access gate on API requests, on a preview deploy with a non-production database
 * (`IS_PREVIEW=true` + `DATABASE_ENVIRONMENT=non-production`). Moderators and the users the Flipt
 * `preview-site-access` flag enables get in; signed-out requests and everyone else get 403, except on
 * the gate's exempt paths. A preview that serves the production database is not gated on the API.
 *
 * Runs the real tRPC route over a socket, real `/api/v1` and `/api/page-data` routes, the endpoint
 * wrappers, the session layer and the bearer-token resolver. Flipt's evaluation (`isFlipt`) is faked.
 * Users sign in with the preview pipeline's session cookie (preview-session-cookie.ts) or an API key
 * (the database and the hub's by-id lookup are the faked boundary).
 */

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));

const MODERATOR = { id: 101, username: 'mod', isModerator: true };
const TESTER = { id: 102, username: 'tester', isModerator: false }; // enabled in Flipt
const OUTSIDER = { id: 103, username: 'outsider', isModerator: false }; // not enabled in Flipt
const FRESH_TESTER = { id: 104, username: 'fresh-tester', isModerator: false }; // enabled in Flipt
const USERS = new Map([MODERATOR, TESTER, OUTSIDER, FRESH_TESTER].map((u) => [u.id, u]));
type User = { id: number };

/** The `preview-site-access` evaluations asked of Flipt, as `flag:entityId`. */
const { fliptCalls } = vi.hoisted(() => ({ fliptCalls: [] as string[] }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  const enabled = new Set(['102', '104']); // TESTER, FRESH_TESTER
  return {
    ...actual,
    isFlipt: async (flag: string, entityId?: string, context?: Record<string, string>) => {
      if (flag !== 'preview-site-access') return actual.isFlipt(flag, entityId, context);
      fliptCalls.push(`${flag}:${entityId}`);
      // The testers segment matches on these two properties only.
      return context?.userId === entityId && context?.isModerator === 'false'
        ? enabled.has(entityId ?? '')
        : false;
    },
  };
});

// API keys are hashed with it; @civitai/auth reads process.env once. The env mock's value.
process.env.NEXTAUTH_SECRET ??= 'test-secret';

const { getServerAuthSession } = await import('~/server/auth/get-server-auth-session');
const { getSessionFromBearerToken } = await import('~/server/auth/bearer-token');
const { sessionClient } = await import('~/server/auth/session-client');
const { PublicEndpoint, MixedAuthEndpoint } = await import('~/server/utils/endpoint-helpers');
const { default: meRoute } = await import('~/pages/api/v1/me');
const { default: pageDataImageRoute } = await import('~/pages/api/page-data/images/[imageId]');
const { default: model3dSeedRoute } = await import('~/pages/api/testing/model3d-seed');
const trpcRoute = (await import('~/pages/api/trpc/[trpc]')).default as NextApiHandler;

const resolveSessionUserById = vi.spyOn(sessionClient, 'resolveSessionUserById');

/** A preview on a scratch database: the API gate applies. */
function devDatabasePreview() {
  vi.stubEnv('IS_PREVIEW', 'true');
  vi.stubEnv('DATABASE_ENVIRONMENT', 'non-production');
}
/** A preview serving the production database: the API gate must not apply. */
function productionDatabasePreview() {
  vi.stubEnv('IS_PREVIEW', 'true');
  vi.stubEnv('DATABASE_ENVIRONMENT', 'production');
}

// The preview sign-in cookie is read only on a dev-database preview, keyed by NEXTAUTH_SECRET (the
// env mock's value).
const COOKIE = legacySessionCookieName();
const cookieKey = new Uint8Array(
  hkdfSync('sha256', 'test-secret', '', 'NextAuth.js Generated Encryption Key', 32)
);
async function sessionCookie(user: User) {
  return new EncryptJWT({ sub: String(user.id), user: USERS.get(user.id) })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
    .encrypt(cookieKey);
}

type Credential = { cookie?: User; bearer?: User } | null;

/** An API key for `user`: the key row the lookup returns, and the user the hub returns for it. */
function apiKeyFor(user: User) {
  dbMock.dbWrite.apiKey.findFirst.mockResolvedValue({
    id: 900 + user.id,
    userId: user.id,
    tokenScope: 1,
    tokenScopeWide: null,
    lastUsedAt: new Date(),
    buzzLimit: null,
    clientId: null,
    type: 'User',
    expiresAt: null,
  } as never);
  return `key-${user.id}`;
}

async function credentialHeaders(cred: Credential) {
  const headers: Record<string, string> = {};
  const cookies: Record<string, string> = {};
  if (cred?.cookie) cookies[COOKIE] = await sessionCookie(cred.cookie);
  if (cred?.bearer) headers.authorization = `Bearer ${apiKeyFor(cred.bearer)}`;
  return { headers, cookies };
}

let trpcServer: http.Server | undefined;
let trpcBase = '';

beforeAll(async () => {
  trpcServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const apiReq = req as unknown as NextApiRequest;
      apiReq.query = {
        ...Object.fromEntries(url.searchParams),
        trpc: decodeURIComponent(url.pathname.replace('/api/trpc/', '')),
      };
      // What Next parses for a pages API route.
      apiReq.cookies = Object.fromEntries(
        (req.headers.cookie ?? '')
          .split(';')
          .filter(Boolean)
          .map((pair) => pair.trim().split('=') as [string, string])
      );
      await trpcRoute(apiReq, res as unknown as NextApiResponse);
    })().catch((err) => {
      res.statusCode = 599;
      res.end(String(err));
    });
  });
  await new Promise<void>((r) => trpcServer!.listen(0, '127.0.0.1', r));
  trpcBase = `http://127.0.0.1:${(trpcServer.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((r) => trpcServer?.close(() => r()));
});

beforeEach(() => {
  devDatabasePreview();
  fliptCalls.length = 0;
  resolveSessionUserById.mockReset();
  resolveSessionUserById.mockImplementation(
    byIdReads((id: number) => USERS.get(id)).resolveSessionUserById
  );
  dbMock.dbWrite.apiKey.findFirst.mockResolvedValue(null as never);
});

// No procedure by this name: a request the gate lets through gets tRPC's own 404.
async function callTrpc(cred: Credential) {
  const { headers, cookies } = await credentialHeaders(cred);
  const cookie = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  const res = await fetch(`${trpcBase}/api/trpc/previewGateProbe`, {
    headers: { 'cf-ipcountry': 'US', ...headers, ...(cookie ? { cookie } : {}) },
  });
  return { status: res.status, body: await res.text() };
}

/** A pages API route called with a plain request/response pair. */
async function callRoute(
  handler: unknown,
  url: string,
  cred: Credential,
  { method = 'GET', query = {} }: { method?: string; query?: Record<string, string> } = {}
) {
  const { headers, cookies } = await credentialHeaders(cred);
  const result = { status: 200, body: undefined as unknown };
  const res = {
    statusCode: 200,
    status(code: number) {
      result.status = code;
      return res;
    },
    json(payload: unknown) {
      result.body = payload;
      return res;
    },
    send(payload: unknown) {
      result.body = payload;
      return res;
    },
    setHeader: () => res,
    getHeader: () => undefined,
    end(payload?: string) {
      if (res.statusCode !== 200) result.status = res.statusCode;
      if (payload !== undefined) result.body = JSON.parse(payload);
      return res;
    },
    once: () => res,
    on: () => res,
  };
  // Every real request carries a Host; page-data builds its session request from it.
  const req = {
    method,
    headers: { host: 'localhost', ...headers },
    query,
    url,
    cookies,
    body: undefined,
  };
  await (handler as (req: never, res: never) => Promise<void>)(req as never, res as never);
  return result;
}

async function sessionAt(url: string, cred: Credential) {
  const { headers, cookies } = await credentialHeaders(cred);
  const req = { url, headers, cookies };
  return getServerAuthSession({ req: req as never, res: {} as never });
}

// The wrappers under test, around a handler that reports who it ran as.
const ranAs = vi.fn();
const publicRoute = PublicEndpoint(async (_req, res) => {
  ranAs('public');
  res.status(200).json({ ok: true });
});
const mixedRoute = MixedAuthEndpoint(async (_req, res, user) => {
  ranAs(user?.id ?? null);
  res.status(200).json({ userId: user?.id ?? null });
});

const REFUSED = { error: 'This preview environment is restricted.' };

/** The request reached tRPC itself, which answers the unknown procedure. */
function reachedTrpc(o: { status: number; body: string }) {
  expect(o.status).toBe(404);
  expect(o.body).toContain('NOT_FOUND');
}

function refusedByTrpc(o: { status: number; body: string }) {
  expect(o.status).toBe(403);
  expect(JSON.parse(o.body)).toEqual(REFUSED);
}

describe('on a dev-database preview', () => {
  describe.each([
    ['a signed-out request', null],
    ['a signed-in user Flipt does not enable', { cookie: OUTSIDER }],
    ["that user's API key", { bearer: OUTSIDER }],
  ] as [string, Credential][])('refuses %s', (_name, cred) => {
    it('on tRPC', async () => {
      refusedByTrpc(await callTrpc(cred));
    });

    it('on an /api/v1 route', async () => {
      expect(await callRoute(meRoute, '/api/v1/me', cred)).toEqual({
        status: 403,
        body: REFUSED,
      });
    });

    it('on PublicEndpoint and MixedAuthEndpoint routes, before the handler', async () => {
      ranAs.mockClear();
      expect(await callRoute(publicRoute, '/api/v1/tags', cred)).toEqual({
        status: 403,
        body: REFUSED,
      });
      expect(await callRoute(mixedRoute, '/api/user/settings', cred)).toEqual({
        status: 403,
        body: REFUSED,
      });
      expect(ranAs).not.toHaveBeenCalled();
    });

    it('on a bare route (page-data)', async () => {
      expect(await callRoute(pageDataImageRoute, '/api/page-data/images/1', cred)).toEqual({
        status: 403,
        body: REFUSED,
      });
    });
  });

  describe('page-data decides on the cookie viewer, never on a ?token= in its URL', () => {
    const get = (cookieUser: User, tokenUser: User) => {
      const token = apiKeyFor(tokenUser);
      return callRoute(
        pageDataImageRoute,
        `/api/page-data/images/1?token=${token}`,
        {
          cookie: cookieUser,
        },
        { query: { imageId: '1', token } }
      );
    };

    it("a refused user's cookie is refused, whoever the token names", async () => {
      expect(await get(OUTSIDER, TESTER)).toEqual({ status: 403, body: REFUSED });
    });

    it("an enabled user's cookie is not refused by a refused user's token", async () => {
      expect((await get(TESTER, OUTSIDER)).status).not.toBe(403);
    });
  });

  describe('a route taking a service token or a moderator session (testing/model3d-seed)', () => {
    const post = (cred: Credential, query: Record<string, string> = {}) =>
      callRoute(model3dSeedRoute, '/api/testing/model3d-seed', cred, { method: 'POST', query });

    it('lets the service token through: it carries no user, so the gate does not apply', async () => {
      // Past authentication: the empty body fails the route's own validation.
      expect(await post(null, { token: 'test-webhook-token' })).toMatchObject({
        status: 400,
        body: { error: 'Invalid body' },
      });
    });

    it('refuses the session path: signed out, or a wrong token', async () => {
      expect(await post(null)).toEqual({ status: 403, body: REFUSED });
      expect(await post(null, { token: 'not-the-token' })).toEqual({ status: 403, body: REFUSED });
    });
  });

  it.each([
    ['a user Flipt enables', TESTER],
    ['a moderator', MODERATOR],
  ] as [string, User][])('lets %s through, by cookie or API key', async (_name, user) => {
    // `/api/v1/me` re-reads an API key's row, which the faked database does not hold.
    expect(await callRoute(meRoute, '/api/v1/me', { cookie: user })).toMatchObject({
      status: 200,
      body: { id: user.id },
    });
    for (const cred of [{ cookie: user }, { bearer: user }]) {
      reachedTrpc(await callTrpc(cred));
      expect(await callRoute(mixedRoute, '/api/user/settings', cred)).toEqual({
        status: 200,
        body: { userId: user.id },
      });
      expect(await callRoute(publicRoute, '/api/v1/tags', cred)).toEqual({
        status: 200,
        body: { ok: true },
      });
    }
  });

  it('asks Flipt for a non-moderator and never for a moderator', async () => {
    reachedTrpc(await callTrpc({ cookie: MODERATOR }));
    expect(fliptCalls).toEqual([]);
    reachedTrpc(await callTrpc({ cookie: FRESH_TESTER }));
    expect(fliptCalls).toEqual([`preview-site-access:${FRESH_TESTER.id}`]);
  });

  it('gives a refused user no session on any other API route, but keeps it for page renders', async () => {
    expect(await sessionAt('/api/upload', { cookie: OUTSIDER })).toBeNull();
    expect(await sessionAt('/models', { cookie: OUTSIDER })).toMatchObject({
      user: { id: OUTSIDER.id },
    });
  });

  it('refuses a bearer credential where the route reads it directly (getSessionFromBearerToken)', async () => {
    expect(await getSessionFromBearerToken(apiKeyFor(OUTSIDER))).toBeNull();
    expect(await getSessionFromBearerToken(apiKeyFor(TESTER))).toMatchObject({
      user: { id: TESTER.id },
    });
  });

  it('does not resolve a refused request a second time', async () => {
    const { headers, cookies } = await credentialHeaders({ bearer: OUTSIDER });
    const req = { url: '/api/upload', headers, cookies };
    expect(await getServerAuthSession({ req: req as never, res: {} as never })).toBeNull();
    expect(await getServerAuthSession({ req: req as never, res: {} as never })).toBeNull();
    expect(resolveSessionUserById).toHaveBeenCalledTimes(1);
  });

  describe('exempt paths (the auth routes signing in and out, and the two signed-out beacons)', () => {
    it.each([
      '/api/auth/session',
      '/api/auth/post-login',
      '/api/application-error',
      '/api/internal/ping',
    ])(
      '%s keeps the session of a refused user, and is not refused when signed out',
      async (url) => {
        expect(await sessionAt(url, { cookie: OUTSIDER })).toMatchObject({
          user: { id: OUTSIDER.id },
        });
        const req = { url, headers: {}, cookies: {} };
        expect(await getServerAuthSession({ req: req as never, res: {} as never })).toBeNull();
        const { isPreviewApiRefused } = await import('~/server/auth/get-server-auth-session');
        expect(isPreviewApiRefused(req as never)).toBe(false);
      }
    );

    it('/api/auth/logout is not exempt: it reads no session, so a refused user sees none there', async () => {
      expect(await sessionAt('/api/auth/logout', { cookie: OUTSIDER })).toBeNull();
    });
  });
});

describe('on a preview serving the production database (invariant)', () => {
  beforeEach(productionDatabasePreview);

  it('never runs the API gate: signed-out and every signed-in user get through, Flipt is never asked', async () => {
    reachedTrpc(await callTrpc(null));
    expect(await callRoute(publicRoute, '/api/v1/tags', null)).toEqual({
      status: 200,
      body: { ok: true },
    });
    reachedTrpc(await callTrpc({ bearer: OUTSIDER }));
    expect(await callRoute(mixedRoute, '/api/v1/models', { bearer: OUTSIDER })).toEqual({
      status: 200,
      body: { userId: OUTSIDER.id },
    });
    expect(await getSessionFromBearerToken(apiKeyFor(OUTSIDER))).toMatchObject({
      user: { id: OUTSIDER.id },
    });
    expect(fliptCalls).toEqual([]);
  });

  it('costs a request nothing: the gate resolves no session there', async () => {
    const { refusePreviewApiRequest } = await import('~/server/auth/preview-api-gate');
    const { headers, cookies } = await credentialHeaders({ bearer: OUTSIDER });
    const req = { url: '/api/v1/models', headers, cookies };
    expect(await refusePreviewApiRequest(req as never, {} as never)).toBe(false);
    expect(resolveSessionUserById).not.toHaveBeenCalled();
    // Control: resolving this request's session does look the user up.
    await getServerAuthSession({ req: req as never, res: {} as never });
    expect(resolveSessionUserById).toHaveBeenCalledTimes(1);
  });
});

describe('in production (invariant)', () => {
  it('lets a signed-out request through', async () => {
    vi.stubEnv('IS_PREVIEW', undefined);
    vi.stubEnv('DATABASE_ENVIRONMENT', undefined);
    reachedTrpc(await callTrpc(null));
    expect(fliptCalls).toEqual([]);
  });
});
