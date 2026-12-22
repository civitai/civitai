import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';

// The page hook sets `locals.user` only to the record for the session's own id. When that record cannot be
// confirmed the request is answered 503 with its cookies left alone, except sign-out, which needs no user.

const h = vi.hoisted(() => {
  process.env.AUTH_JWT_ISSUER = 'https://auth.civitai.com';
  return {
    lookup: vi.fn(),
    claims: { sub: '5', jti: 'j', sid: 'family-a', signedAt: Date.now() } as Record<
      string,
      unknown
    >,
  };
});

vi.mock('$lib/server/redis', () => ({ getSysRedis: () => null, getRedis: () => null }));
vi.mock('$lib/server/axiom', () => ({ logAxiomError: vi.fn(), logToAxiom: vi.fn() }));
vi.mock('$lib/server/oauth/first-party', () => ({
  buildPostLoginOriginCheck: async () => () => true,
}));
vi.mock('$lib/server/db/db', () => ({ db: {} }));
vi.mock('$lib/server/auth/session-producer', () => ({ getOrProduceSessionUser: h.lookup }));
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
import { SessionUserMismatchError } from '$lib/server/auth/session-user-check';

async function request(path: string, routeId: string) {
  const url = new URL(`https://auth.civitai.com${path}`);
  const locals: Record<string, unknown> = {};
  const set = vi.fn();
  const del = vi.fn();
  const resolve = vi.fn<(e: RequestEvent) => Promise<Response>>(
    async () => new Response('ok', { status: 200 })
  );
  const response = await handle({
    event: {
      url,
      route: { id: routeId },
      request: new Request(url, { method: 'GET' }),
      cookies: {
        get: (name: string) => (name === sessionCookieName() ? 'session-token' : undefined),
        getAll: () => [],
        set,
        delete: del,
      },
      locals,
    } as never,
    resolve: resolve as never,
  });
  return { response, locals, resolve, cookieWrites: set.mock.calls.length + del.mock.calls.length };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('page hook session user', () => {
  it.each([
    ['a record with a different id is returned', () => h.lookup.mockResolvedValueOnce({ id: 6 })],
    [
      'the lookup refuses the record',
      () => h.lookup.mockRejectedValueOnce(new SessionUserMismatchError()),
    ],
  ])('answers 503 and never sets the user when %s', async (_, arrange) => {
    arrange();
    const { response, locals, resolve, cookieWrites } = await request('/login', '/login');
    expect(response.status).toBe(503);
    expect(locals.user).toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
    expect(cookieWrites).toBe(0);
  });

  it('lets sign-out go ahead with no user and the session claims kept', async () => {
    h.lookup.mockRejectedValueOnce(new SessionUserMismatchError());
    const { response, locals, resolve } = await request('/logout', '/logout');
    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(locals.user).toBeUndefined();
    expect(locals.session).toEqual(h.claims);
  });

  it('sets the user when the record is the session’s own (positive control)', async () => {
    h.lookup.mockResolvedValueOnce({ id: 5 });
    const { response, locals } = await request('/login', '/login');
    expect(response.status).toBe(200);
    expect(locals.user).toEqual({ id: 5 });
  });
});
