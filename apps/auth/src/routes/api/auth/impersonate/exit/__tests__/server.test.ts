import { describe, it, expect, vi } from 'vitest';

// Exit hands back the moderator's own session in the same family, and leaves the hub's own cookie alone.

const h = vi.hoisted(() => ({
  getOrProduceSessionUser: vi.fn(async (id: number): Promise<Record<string, unknown>> => ({ id })),
  mintUserSession: vi.fn(async () => 'mod-token'),
  setSessionCookie: vi.fn(),
  trackImpersonation: vi.fn(),
  invalidateUserSessions: vi.fn(),
  invalidateImpersonationsBy: vi.fn<(moderatorId: number) => Promise<void>>(async () => undefined),
  logToAxiom: vi.fn(),
  writeActivePointer: vi.fn(),
}));

vi.mock('$lib/server/auth/session', () => ({
  mintUserSession: h.mintUserSession,
  setSessionCookie: h.setSessionCookie,
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: h.getOrProduceSessionUser,
}));
vi.mock('$lib/server/auth/mod-activity', () => ({ trackImpersonation: h.trackImpersonation }));
vi.mock('$lib/server/auth/registry', () => ({
  sessions: {
    invalidateUserSessions: h.invalidateUserSessions,
    invalidateImpersonationsBy: h.invalidateImpersonationsBy,
  },
}));
vi.mock('$lib/server/axiom', () => ({ logToAxiom: h.logToAxiom }));
vi.mock('$lib/server/auth/device', () => ({ writeActivePointer: h.writeActivePointer }));

import { POST } from '../+server';
import { SessionUserMismatchError } from '$lib/server/auth/session-user-check';

describe('POST /api/auth/impersonate/exit', () => {
  it("returns the moderator's own session in the same family without setting the hub cookie", async () => {
    const session = { sub: '200', jti: 'j', sid: 'family-m', impersonatedBy: 100 };
    const res = await POST({
      cookies: {},
      locals: { user: { id: 200 }, impersonatedBy: 100, session },
    } as never);

    expect(await res.json()).toEqual({ token: 'mod-token', userId: 100 });
    expect(h.mintUserSession).toHaveBeenCalledWith({ id: 100 }, 100, {
      parent: session,
      clearImpersonation: true,
    });
    expect(h.setSessionCookie).not.toHaveBeenCalled();
    expect(h.trackImpersonation).toHaveBeenCalledWith(100, 200, 'off');
    expect(h.invalidateUserSessions).not.toHaveBeenCalled();
  });

  it.each([
    ['banned', { id: 100, bannedAt: new Date('2026-01-01') }],
    ['deleted, so not produced', null],
  ])("cuts the moderator's sessions and mints nothing when the moderator is %s", async (_, mod) => {
    h.mintUserSession.mockClear();
    h.invalidateUserSessions.mockClear();
    h.getOrProduceSessionUser.mockResolvedValueOnce(mod as Record<string, unknown>);
    const session = { sub: '200', jti: 'j', sid: 'family-m', impersonatedBy: 100 };
    const status = await Promise.resolve(
      POST({
        cookies: {},
        locals: { user: { id: 200 }, impersonatedBy: 100, session, tokenId: 'j' },
      } as never)
    ).then(
      (r) => r.status,
      (e: { status: number }) => e.status
    );
    expect(status).toBe(410);
    expect(h.mintUserSession).not.toHaveBeenCalled();
    expect(h.invalidateUserSessions).toHaveBeenCalledWith(100);
  });

  it("ends every credential minted under the moderator's impersonations before handing back their session", async () => {
    h.mintUserSession.mockClear();
    h.invalidateImpersonationsBy.mockClear();
    const order: string[] = [];
    h.invalidateImpersonationsBy.mockImplementationOnce(async () => void order.push('cut'));
    h.mintUserSession.mockImplementationOnce(async () => (order.push('mint'), 'mod-token'));
    const session = { sub: '200', jti: 'j', sid: 'family-m', impersonatedBy: 100 };
    const res = await POST({
      cookies: {},
      locals: { user: { id: 200 }, impersonatedBy: 100, session },
    } as never);
    expect(res.status).toBe(200);
    expect(h.invalidateImpersonationsBy).toHaveBeenCalledWith(100);
    expect(order).toEqual(['cut', 'mint']);
  });

  it('fails loudly, minting nothing, when the cut cannot be written', async () => {
    h.mintUserSession.mockClear();
    h.logToAxiom.mockClear();
    h.invalidateImpersonationsBy.mockRejectedValueOnce(new Error('sys redis down'));
    const session = { sub: '200', jti: 'j', sid: 'family-m', impersonatedBy: 100 };
    const status = await Promise.resolve(
      POST({ cookies: {}, locals: { user: { id: 200 }, impersonatedBy: 100, session } } as never)
    ).then(
      (r) => r.status,
      (e: { status: number }) => e.status
    );
    expect(status).toBe(503);
    expect(h.mintUserSession).not.toHaveBeenCalled();
    expect(h.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', name: 'impersonation-exit-cut-failed' })
    );
  });

  it('leaving view-as leaves the browser pointer alone', async () => {
    h.writeActivePointer.mockClear();
    const session = { sub: '200', jti: 'j', sid: 'family-m', impersonatedBy: 100 };
    const res = await POST({
      cookies: { get: (name: string) => (name === 'civ-device' ? 'device-1' : undefined) },
      locals: { user: { id: 200 }, impersonatedBy: 100, session },
    } as never);
    expect(res.status).toBe(200);
    expect(h.writeActivePointer).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/impersonate/exit when the record found is not the moderator', () => {
  const session = { sub: '200', jti: 'j', sid: 'family-m', impersonatedBy: 100 };
  const statusOf = () =>
    Promise.resolve(
      POST({
        cookies: {},
        locals: { user: { id: 200 }, impersonatedBy: 100, session, tokenId: 'j' },
      } as never)
    ).then(
      (r) => r.status,
      (e: { status: number }) => e.status
    );

  it.each([
    [
      'a record with a different id is returned',
      () => h.getOrProduceSessionUser.mockResolvedValueOnce({ id: 300 }),
    ],
    [
      'the lookup refuses it',
      () => h.getOrProduceSessionUser.mockRejectedValueOnce(new SessionUserMismatchError()),
    ],
  ])('answers 503 and ends no session when %s', async (_, arrange) => {
    h.mintUserSession.mockClear();
    h.invalidateUserSessions.mockClear();
    h.invalidateImpersonationsBy.mockClear();
    arrange();
    expect(await statusOf()).toBe(503);
    expect(h.mintUserSession).not.toHaveBeenCalled();
    expect(h.invalidateUserSessions).not.toHaveBeenCalled();
    expect(h.invalidateImpersonationsBy).not.toHaveBeenCalled();
  });
});
