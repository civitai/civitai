import http from 'node:http';
import { hkdfSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { legacySessionCookieName } from '@civitai/auth';
import { EncryptJWT } from 'jose';
import type { NextApiHandler, NextApiRequest, NextApiResponse } from 'next';
import type * as EnvOther from '~/env/other';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The preview access gate on API requests. A preview lets in moderators and the users its Flipt
 * `preview-site-access` flag enables; pages already enforce that in `_app`. Here the same decision is
 * checked on the API: the real tRPC route over a socket, a real `/api/v1` route, and the session
 * layer every other API route resolves its user through. Flipt is a real HTTP server on loopback, and
 * users sign in with the preview pipeline's own session cookie (preview-session-cookie.ts), so nothing
 * of this repo is mocked except the preview flag itself.
 */

const state = vi.hoisted(() => ({ preview: true }));
vi.mock('~/env/other', async (importOriginal) => {
  const actual = await importOriginal<typeof EnvOther>();
  return {
    ...actual,
    get isPreview() {
      return state.preview;
    },
  };
});
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));

// The preview session cookie is read only on a preview with a scratch database, keyed by
// NEXTAUTH_SECRET (the env mock's value).
vi.stubEnv('IS_PREVIEW', 'true');
vi.stubEnv('DATABASE_ENVIRONMENT', 'non-production');
const COOKIE = legacySessionCookieName();
const cookieKey = new Uint8Array(
  hkdfSync('sha256', 'test-secret', '', 'NextAuth.js Generated Encryption Key', 32)
);
async function sessionCookie(user: { id: number }) {
  return new EncryptJWT({ sub: String(user.id), user })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
    .encrypt(cookieKey);
}

const MODERATOR = { id: 101, username: 'mod', isModerator: true };
const TESTER = { id: 102, username: 'tester', isModerator: false }; // enabled in Flipt
const OUTSIDER = { id: 103, username: 'outsider', isModerator: false }; // not enabled in Flipt
const FLIPT_ENABLED = new Set([String(TESTER.id)]);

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

const { getServerAuthSession } = await import('~/server/auth/get-server-auth-session');
const { default: meRoute } = await import('~/pages/api/v1/me');
const trpcRoute = (await import('~/pages/api/trpc/[trpc]')).default as NextApiHandler;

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
  await new Promise<void>((r) => trpcServer?.close(() => r()));
  await new Promise<void>((r) => flipt.close(() => r()));
});

beforeEach(() => {
  state.preview = true;
  fliptCalls.length = 0;
});

const cookiesFor = async (user: { id: number } | null): Promise<Record<string, string>> =>
  user ? { [COOKIE]: await sessionCookie(user) } : {};

// No procedure by this name: a request the gate lets through gets tRPC's own 404.
async function callTrpc(user: { id: number } | null) {
  const cookie = Object.entries(await cookiesFor(user))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  const res = await fetch(`${trpcBase}/api/trpc/previewGateProbe`, {
    headers: { 'cf-ipcountry': 'US', ...(cookie ? { cookie } : {}) },
  });
  return { status: res.status, body: await res.text() };
}

/** A pages API route called with a plain request/response pair. */
async function callRoute(handler: unknown, url: string, user: { id: number } | null) {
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
  const req = { method: 'GET', headers: {}, query: {}, url, cookies: await cookiesFor(user) };
  await (handler as (req: never, res: never) => Promise<void>)(req as never, res as never);
  return result;
}

async function sessionAt(url: string, user: { id: number }) {
  const req = { url, headers: {}, cookies: await cookiesFor(user) };
  return getServerAuthSession({ req: req as never, res: {} as never });
}

const REFUSED = { error: 'This preview environment is restricted.' };

/** The request reached tRPC itself, which answers the unknown procedure. */
function reachedTrpc(o: { status: number; body: string }) {
  expect(o.status).toBe(404);
  expect(o.body).toContain('NOT_FOUND');
}

describe('on a preview deploy', () => {
  it('refuses a signed-in user Flipt does not enable on tRPC', async () => {
    const o = await callTrpc(OUTSIDER);
    expect(o.status).toBe(403);
    expect(JSON.parse(o.body)).toEqual(REFUSED);
  });

  it('refuses that user on an /api/v1 route', async () => {
    expect(await callRoute(meRoute, '/api/v1/me', OUTSIDER)).toEqual({
      status: 403,
      body: REFUSED,
    });
  });

  it('gives that user no session on any other API route, but keeps it for page renders', async () => {
    expect(await sessionAt('/api/upload', OUTSIDER)).toBeNull();
    expect(await sessionAt('/models', OUTSIDER)).toMatchObject({ user: { id: OUTSIDER.id } });
  });

  it('lets a user Flipt enables through', async () => {
    reachedTrpc(await callTrpc(TESTER));
    expect(await callRoute(meRoute, '/api/v1/me', TESTER)).toMatchObject({
      status: 200,
      body: { id: TESTER.id },
    });
    expect(fliptCalls).toContain(String(TESTER.id));
  });

  it('lets a moderator through without asking Flipt', async () => {
    reachedTrpc(await callTrpc(MODERATOR));
    expect(fliptCalls).toEqual([]);
  });

  it('leaves a signed-out request alone', async () => {
    reachedTrpc(await callTrpc(null));
  });

  it('keeps the auth routes usable for a refused user, so they can sign out', async () => {
    expect(await sessionAt('/api/auth/logout', OUTSIDER)).toMatchObject({
      user: { id: OUTSIDER.id },
    });
  });
});

describe('outside a preview (invariant)', () => {
  it('never runs the gate: the same user reaches tRPC and /api/v1, and Flipt is never asked', async () => {
    state.preview = false;
    reachedTrpc(await callTrpc(OUTSIDER));
    expect(await callRoute(meRoute, '/api/v1/me', OUTSIDER)).toMatchObject({
      status: 200,
      body: { id: OUTSIDER.id },
    });
    expect(await sessionAt('/api/upload', OUTSIDER)).toMatchObject({ user: { id: OUTSIDER.id } });
    expect(fliptCalls).toEqual([]);
  });

  it('costs a production request nothing: the gate resolves no session there', async () => {
    state.preview = false;
    const { refusePreviewApiRequest } = await import('~/server/auth/preview-api-gate');
    const req = { url: '/api/v1/models', headers: {}, cookies: await cookiesFor(OUTSIDER) };
    expect(await refusePreviewApiRequest(req as never, {} as never)).toBe(false);
    // Resolving a session records it on `req.context`.
    expect((req as { context?: unknown }).context).toBeUndefined();
  });
});
