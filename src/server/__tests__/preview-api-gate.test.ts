import http from 'node:http';
import { hkdfSync } from 'node:crypto';
import { globSync, readFileSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { legacySessionCookieName } from '@civitai/auth';
import { EncryptJWT } from 'jose';
import type { NextApiHandler, NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { stripCodeComments } from '~/test-utils/strip-code-comments';

/**
 * The preview access gate on API requests, on a preview deploy with a non-production database
 * (`IS_PREVIEW=true` + `DATABASE_ENVIRONMENT=non-production`). Moderators and the users the Flipt
 * `preview-site-access` flag enables get in; signed-out requests and everyone else get 403, except on
 * the gate's exempt paths. A preview that serves the production database is not gated on the API.
 *
 * Runs the real tRPC route over a socket, a real `/api/v1` route, the endpoint wrappers, the session
 * layer and the bearer-token resolver. Flipt is a real HTTP server on loopback. Users sign in with the
 * preview pipeline's session cookie (preview-session-cookie.ts) or an API key (the database and the
 * hub's by-id lookup are the faked boundary).
 */

vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));

const MODERATOR = { id: 101, username: 'mod', isModerator: true };
const TESTER = { id: 102, username: 'tester', isModerator: false }; // enabled in Flipt
const OUTSIDER = { id: 103, username: 'outsider', isModerator: false }; // not enabled in Flipt
// Enabled in Flipt, used by one test only: the access check caches Flipt's answer per user.
const FRESH_TESTER = { id: 104, username: 'fresh-tester', isModerator: false };
const USERS = new Map([MODERATOR, TESTER, OUTSIDER, FRESH_TESTER].map((u) => [u.id, u]));
const FLIPT_ENABLED = new Set([String(TESTER.id), String(FRESH_TESTER.id)]);
type User = { id: number };

const fliptCalls: string[] = [];
const flipt = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const { entityId } = JSON.parse(body) as { entityId: string };
    fliptCalls.push(entityId);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ enabled: FLIPT_ENABLED.has(entityId) }));
  });
});
await new Promise<void>((r) => flipt.listen(0, '127.0.0.1', r));
// Read once when the preview access module loads, so it is set before anything imports it.
process.env.FLIPT_URL = `http://127.0.0.1:${(flipt.address() as AddressInfo).port}`;
// API keys are hashed with it; @civitai/auth reads process.env once. The env mock's value.
process.env.NEXTAUTH_SECRET ??= 'test-secret';

const { getServerAuthSession } = await import('~/server/auth/get-server-auth-session');
const { getSessionFromBearerToken } = await import('~/server/auth/bearer-token');
const { sessionClient } = await import('~/server/auth/session-client');
const { PublicEndpoint, MixedAuthEndpoint } = await import('~/server/utils/endpoint-helpers');
const { default: meRoute } = await import('~/pages/api/v1/me');
const trpcRoute = (await import('~/pages/api/trpc/[trpc]')).default as NextApiHandler;

const getSessionUserById = vi.spyOn(sessionClient, 'getSessionUserById');

// --- environments --------------------------------------------------------------------------------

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

// --- credentials ---------------------------------------------------------------------------------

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

// --- callers -------------------------------------------------------------------------------------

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
  await new Promise<void>((r) => flipt.close(() => r()));
});

beforeEach(() => {
  devDatabasePreview();
  fliptCalls.length = 0;
  getSessionUserById.mockReset();
  getSessionUserById.mockImplementation(async (id: number) => (USERS.get(id) ?? null) as never);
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
async function callRoute(handler: unknown, url: string, cred: Credential) {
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
  const req = { method: 'GET', headers, query: {}, url, cookies };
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

// --- dev-database preview -----------------------------------------------------------------------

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
    expect(fliptCalls).toEqual([String(FRESH_TESTER.id)]);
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
    expect(getSessionUserById).toHaveBeenCalledTimes(1);
  });

  describe('exempt paths (the auth routes signing in and out read the session through)', () => {
    it.each(['/api/auth/session', '/api/auth/post-login'])(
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

// --- not a dev-database preview (invariant guards) -------------------------------------------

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
    const req = { url: '/api/v1/models', headers: {}, cookies: {} };
    expect(await refusePreviewApiRequest(req as never, {} as never)).toBe(false);
    // Resolving a session records it on `req.context`.
    expect((req as { context?: unknown }).context).toBeUndefined();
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

// --- bearer caller ledger -------------------------------------------------------------------------

/**
 * Every caller of the bearer resolvers. The preview gate is applied inside `getBearerTokenUser`, so a
 * caller is gated whatever route it sits on; this ledger fails when the set of callers GROWS or
 * SHRINKS, so a new bearer path is looked at rather than assumed.
 */
const BEARER_CALLERS: Record<string, number> = {
  'src/pages/api/v1/blocks/dev-token.ts': 1,
  'src/pages/api/v1/blocks/submissions.ts': 1,
  'src/pages/api/v1/blocks/submit-version.ts': 1,
  'src/pages/api/v1/blocks/withdraw.ts': 1,
  'src/server/auth/bearer-token.ts': 1, // getSessionFromBearerToken → getBearerTokenUser
  'src/server/auth/get-server-auth-session.ts': 1,
  'src/server/middleware/block-scope.middleware.ts': 1,
  'src/server/registry-adapter/auth.live.ts': 1,
  'src/server/services/blocks/app-sub-listing-catalog-auth.ts': 1,
  'src/server/services/blocks/runner-mint-handler.ts': 1,
  'src/server/services/download-link/download-link-minter.ts': 1,
  'src/server/utils/moderator-endpoint.ts': 2,
};
const ROOT = path.resolve(__dirname, '../../..');
const CALL = /\b(getSessionFromBearerToken|getBearerTokenUser)\s*\(/g;

function scanBearerCallers() {
  const files = globSync('{src,apps,packages,scripts}/**/*.{ts,tsx,js,mjs,cjs,svelte}', {
    cwd: ROOT,
    exclude: (f) =>
      /node_modules|\.svelte-kit|(^|[\\/])dist([\\/]|$)/.test(typeof f === 'string' ? f : f.name),
  })
    .map((f) => f.split(path.sep).join('/'))
    .filter(
      (f) =>
        !/(__tests__|\.test\.|\.spec\.|(^|\/)src\/tests\/)/.test(f) &&
        statSync(path.join(ROOT, f)).isFile()
    );
  const found: Record<string, number> = {};
  for (const f of files) {
    const text = stripCodeComments(readFileSync(path.join(ROOT, f), 'utf8'));
    // A declaration is not a call.
    const n = [...text.matchAll(CALL)].filter(
      (m) => !/function\s+$/.test(text.slice(0, m.index))
    ).length;
    if (n) found[f] = n;
  }
  return { files, found };
}

describe('bearer caller ledger', () => {
  const { files, found } = scanBearerCallers();

  it('scans the source tree (instrument control)', () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain('src/server/auth/bearer-token.ts');
    expect(files).not.toContain('src/server/__tests__/preview-api-gate.test.ts');
  });

  it('lists exactly the callers of getSessionFromBearerToken / getBearerTokenUser', () => {
    expect(found).toEqual(BEARER_CALLERS);
  });
});
