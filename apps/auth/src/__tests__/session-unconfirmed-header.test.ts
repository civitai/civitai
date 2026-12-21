import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isHttpError, json, type RequestEvent } from '@sveltejs/kit';

// A 503 answered because a session-user record could not be confirmed carries `x-session-unconfirmed: 1` on the
// response the hook returns; any other 503 does not. Requests run through the real hook and the real routes;
// `resolve` turns a thrown `error()` into a response as SvelteKit does.

const h = vi.hoisted(() => {
  process.env.AUTH_JWT_ISSUER = 'https://auth.civitai.com';
  return { lookup: vi.fn(), claims: {} as Record<string, unknown> };
});

vi.mock('$lib/server/redis', () => ({ getSysRedis: () => null, getRedis: () => null }));
vi.mock('$lib/server/axiom', () => ({ logAxiomError: vi.fn(), logToAxiom: vi.fn() }));
vi.mock('$lib/server/oauth/first-party', () => ({
  buildPostLoginOriginCheck: async () => () => true,
}));
vi.mock('$lib/server/db/db', () => ({ db: {} }));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: h.lookup,
  produceSessionUser: h.lookup,
  invalidateSessionUser: async () => undefined,
}));
vi.mock('$lib/server/auth/internal', () => ({
  isInternalRequest: (r: Request) => r.headers.get('x-test-internal') === '1',
}));
vi.mock('$lib/server/auth/verifier', () => ({
  verifier: { verifyToken: async () => h.claims },
  signatureVerifier: { verifyToken: async () => h.claims },
}));
vi.mock('$lib/server/auth/lineage', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  acceptHubSession: async () => true,
}));

import { sessionCookieName } from '@civitai/auth';
import { handle } from '../hooks.server';
import { GET as identityGET } from '../routes/api/auth/identity/+server';
import { POST as refreshPOST } from '../routes/api/auth/refresh/+server';
import { SessionUserMismatchError } from '$lib/server/auth/session-user-check';
import { markUnconfirmedSession } from '$lib/server/auth/unconfirmed-session';

type Route = (event: RequestEvent) => Response | Promise<Response>;

async function send(
  route: Route | null,
  path: string,
  routeId: string,
  init: RequestInit = {},
  cookie = false
) {
  const url = new URL(`https://auth.civitai.com${path}`);
  const event = {
    url,
    route: { id: routeId },
    request: new Request(url, init),
    cookies: {
      get: (name: string) => (cookie && name === sessionCookieName() ? 'session-token' : undefined),
      getAll: () => [],
      set: vi.fn(),
      delete: vi.fn(),
    },
    locals: {},
    platform: undefined,
  };
  const resolve = async (e: RequestEvent) => {
    try {
      return route ? await route(e) : new Response('ok');
    } catch (err) {
      if (isHttpError(err)) return json(err.body, { status: err.status });
      throw err;
    }
  };
  return handle({ event: event as never, resolve: resolve as never });
}

const refuse = () => h.lookup.mockRejectedValueOnce(new SessionUserMismatchError());
const bearer = { headers: { authorization: 'Bearer t' } };
const internal = { headers: { 'x-test-internal': '1' } };

beforeEach(() => {
  h.lookup.mockReset();
  h.claims = { sub: '5', jti: 'j', sid: 'family-a', iat0: Date.now(), signedAt: Date.now() };
  h.lookup.mockResolvedValue({ id: 5 });
});

describe('x-session-unconfirmed', () => {
  it('is set on the identity read 503', async () => {
    refuse();
    const res = await send(
      identityGET as Route,
      '/api/auth/identity?userId=5',
      '/api/auth/identity',
      internal
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('x-session-unconfirmed')).toBe('1');
  });

  it('is set on the refresh 503', async () => {
    refuse();
    const res = await send(refreshPOST as Route, '/api/auth/refresh', '/api/auth/refresh', {
      method: 'POST',
      ...bearer,
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('x-session-unconfirmed')).toBe('1');
  });

  it('is set on the page hook 503', async () => {
    refuse();
    const res = await send(null, '/login', '/login', {}, true);
    expect(res.status).toBe(503);
    expect(res.headers.get('x-session-unconfirmed')).toBe('1');
  });

  it('is absent on an ordinary refresh 503', async () => {
    markUnconfirmedSession(h.claims as never);
    const res = await send(refreshPOST as Route, '/api/auth/refresh', '/api/auth/refresh', {
      method: 'POST',
      ...bearer,
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('x-session-unconfirmed')).toBeNull();
  });

  it('is absent when the record is confirmed', async () => {
    const res = await send(
      identityGET as Route,
      '/api/auth/identity?userId=5',
      '/api/auth/identity',
      internal
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-session-unconfirmed')).toBeNull();
  });
});
