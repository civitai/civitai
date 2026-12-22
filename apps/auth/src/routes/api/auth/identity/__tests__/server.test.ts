import { describe, it, expect, vi } from 'vitest';

// Each identity read answers 503 when the user record it found cannot be confirmed, rather than "not found"
// or a 500, so callers keep the session and retry.

vi.mock('$lib/server/auth/session-producer', async () => {
  const { SessionUserMismatchError } = await import('$lib/server/auth/session-user-check');
  const refuse = async () => {
    throw new SessionUserMismatchError();
  };
  return {
    getOrProduceSessionUser: refuse,
    produceSessionUser: refuse,
    invalidateSessionUser: async () => undefined,
  };
});
vi.mock('$lib/server/auth/internal', () => ({ isInternalRequest: () => true }));
vi.mock('$lib/server/auth/verifier', () => ({
  verifier: { verifyToken: async () => ({ sub: '5', jti: 'j' }) },
}));
vi.mock('$lib/server/auth/lineage', () => ({ acceptHubSession: async () => true }));
vi.mock('$lib/server/auth/session', () => ({ readHubSession: () => null }));
vi.mock('$lib/server/auth/registry', () => ({ sessions: {} }));
vi.mock('$lib/server/axiom', () => ({ logToAxiom: vi.fn() }));
vi.mock('$lib/server/auth/request', () => ({ getClientIp: () => '127.0.0.1' }));

import { GET, POST } from '../+server';

const statusOf = (p: Promise<Response> | Response) =>
  Promise.resolve(p).then(
    (r) => r.status,
    (e: { status?: number }) => e.status
  );
const URL_BASE = 'https://auth.civitai.com/api/auth/identity';

describe('/api/auth/identity when the user record cannot be confirmed', () => {
  it('answers 503 to a read by user id', async () => {
    const url = new URL(`${URL_BASE}?userId=5`);
    expect(await statusOf(GET({ request: new Request(url), url, cookies: {} } as never))).toBe(503);
  });

  it('answers 503 to a read by session token', async () => {
    const url = new URL(URL_BASE);
    const request = new Request(url, { headers: { authorization: 'Bearer t' } });
    expect(await statusOf(GET({ request, url, cookies: {} } as never))).toBe(503);
  });

  it('answers 503 to a refresh', async () => {
    const request = new Request(URL_BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 5, refresh: true }),
    });
    expect(await statusOf(POST({ request, platform: undefined } as never))).toBe(503);
  });
});
