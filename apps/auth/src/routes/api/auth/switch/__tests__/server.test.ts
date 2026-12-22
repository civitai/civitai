import { describe, it, expect, vi, beforeEach } from 'vitest';

// Switching needs BOTH the active account and the target linked (and fresh) on this device. The real
// `readUserId` runs; only the device set and session collaborators are stubbed.

const h = vi.hoisted(() => ({
  isLinkedAndFresh: vi.fn(),
  wasSignedOutSince: vi.fn(),
  touchAccount: vi.fn(),
  rollDeviceCookie: vi.fn(),
  getOrProduceSessionUser: vi.fn(),
  mintUserSession: vi.fn(),
  setSessionCookie: vi.fn(),
  invalidateImpersonationsBy: vi.fn(async (_moderatorId: number) => undefined),
  trackImpersonation: vi.fn(),
  logToAxiom: vi.fn(),
  deleteCookie: vi.fn(),
}));

vi.mock('$lib/server/auth/registry', () => ({
  sessions: { invalidateImpersonationsBy: h.invalidateImpersonationsBy },
}));
vi.mock('$lib/server/auth/mod-activity', () => ({ trackImpersonation: h.trackImpersonation }));
vi.mock('$lib/server/axiom', () => ({ logToAxiom: h.logToAxiom }));

vi.mock('$lib/server/auth/device', () => ({
  writeActivePointer: async () => undefined,
  deleteActivePointer: async () => undefined,
  isLinkedAndFresh: h.isLinkedAndFresh,
  linkedAt: async (d: string, id: number) => ((await h.isLinkedAndFresh(d, id)) ? LINKED_AT : null),
  wasSignedOutSince: h.wasSignedOutSince,
  canSwitch: async (d: string, p: number, t: number) =>
    (await h.isLinkedAndFresh(d, p)) && (await h.isLinkedAndFresh(d, t)),
  touchAccount: h.touchAccount,
  rollDeviceCookie: h.rollDeviceCookie,
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: h.getOrProduceSessionUser,
}));
vi.mock('$lib/server/auth/session', () => ({
  mintUserSession: h.mintUserSession,
  setSessionCookie: h.setSessionCookie,
}));

import { POST } from '../+server';
import { SessionUserMismatchError } from '$lib/server/auth/session-user-check';

const DEVICE = 'device-xyz';
const LINKED_AT = 1_700_000_000_000;
const ACTIVE = 100;
const TARGET = 200;
const ACTIVE_SESSION = { sub: String(ACTIVE), jti: 'j', sid: 'family-a' };

function makeEvent(
  user: Record<string, unknown> | undefined = { id: ACTIVE },
  impersonatedBy?: number
) {
  return {
    request: new Request('https://auth.civitai.com/api/auth/switch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: TARGET }),
    }),
    cookies: { delete: h.deleteCookie },
    locals: { user, deviceId: DEVICE, session: ACTIVE_SESSION, impersonatedBy },
  } as never;
}

// Which user ids are linked to the device.
const linked = (...ids: number[]) =>
  h.isLinkedAndFresh.mockImplementation(async (_d: string, id: number) => ids.includes(id));

const statusOf = async (event: never) => {
  try {
    return (await POST(event)).status;
  } catch (e) {
    return (e as { status: number }).status;
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  h.getOrProduceSessionUser.mockResolvedValue({ id: TARGET });
  h.mintUserSession.mockResolvedValue('new-token');
  h.wasSignedOutSince.mockResolvedValue(false);
});

describe('POST /api/auth/switch — device membership', () => {
  it('200s and mints for the target when the active account and the target are both linked', async () => {
    linked(ACTIVE, TARGET);

    const res = await POST(makeEvent());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: 'new-token', userId: TARGET });
    expect(h.setSessionCookie).toHaveBeenCalledTimes(1);
    // The switched session stays in the browser's family and is never an impersonation.
    expect(h.mintUserSession).toHaveBeenCalledWith({ id: TARGET }, TARGET, {
      parent: ACTIVE_SESSION,
      clearImpersonation: true,
    });
  });

  it('drops an unspent sign-in hand-off, so it cannot outlive the switch; an account pick stays', async () => {
    linked(ACTIVE, TARGET);
    await POST(makeEvent());
    const deleted = h.deleteCookie.mock.calls.map(([name]) => String(name));
    expect(deleted.some((name) => name.endsWith('civ-pending'))).toBe(true);
    expect(deleted.some((name) => name.endsWith('civ-pick'))).toBe(false);
  });

  it('403s when the target is linked but the active account is not', async () => {
    linked(TARGET);

    expect(await statusOf(makeEvent())).toBe(403);
    expect(h.mintUserSession).not.toHaveBeenCalled();
    expect(h.setSessionCookie).not.toHaveBeenCalled();
  });

  it('403s when the target is not linked', async () => {
    linked(ACTIVE);

    expect(await statusOf(makeEvent())).toBe(403);
    expect(h.mintUserSession).not.toHaveBeenCalled();
  });

  it('403s when the target was signed out everywhere after this browser last used it', async () => {
    linked(ACTIVE, TARGET);
    h.wasSignedOutSince.mockImplementation(
      async (id: number, since: number) => id === TARGET && since === LINKED_AT
    );

    expect(await statusOf(makeEvent())).toBe(403);
    expect(h.mintUserSession).not.toHaveBeenCalled();
  });

  // Pinned on purpose: impersonation never adds the impersonated user to the device set, so switching is
  // unavailable while impersonating — impersonate/exit is the way out. Do not exempt impersonated sessions.
  it('403s while impersonating: the impersonated user is not in the device set', async () => {
    linked(900, TARGET); // 900 = the moderator's own linked account; the session user is ACTIVE (impersonated)

    expect(await statusOf(makeEvent({ id: ACTIVE, impersonatedBy: 900 }))).toBe(403);
    expect(h.mintUserSession).not.toHaveBeenCalled();
  });

  // Pinned on purpose: after "remove from this browser" on the current account, a fresh sign-in is required
  // before switching. Do not make the caller check optional for that case.
  it('403s after the active account was removed from this browser', async () => {
    linked(TARGET); // ACTIVE was dropped from the set by DELETE /api/auth/accounts

    expect(await statusOf(makeEvent())).toBe(403);
    expect(h.mintUserSession).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/switch — out of an impersonation', () => {
  const MOD = 900;

  it('ends what the impersonation minted before minting, and audits the end', async () => {
    linked(MOD, TARGET);
    const order: string[] = [];
    h.invalidateImpersonationsBy.mockImplementationOnce(async () => void order.push('cut'));
    h.mintUserSession.mockImplementationOnce(async () => (order.push('mint'), 'new-token'));

    expect((await POST(makeEvent({ id: ACTIVE }, MOD))).status).toBe(200);
    expect(h.invalidateImpersonationsBy).toHaveBeenCalledWith(MOD);
    expect(order).toEqual(['cut', 'mint']);
    expect(h.trackImpersonation).toHaveBeenCalledWith(MOD, ACTIVE, 'off');
  });

  it('503s and mints nothing when the cut cannot be written', async () => {
    linked(MOD, TARGET);
    h.invalidateImpersonationsBy.mockRejectedValueOnce(new Error('down'));

    expect(await statusOf(makeEvent({ id: ACTIVE }, MOD))).toBe(503);
    expect(h.mintUserSession).not.toHaveBeenCalled();
  });

  it("an own session's switch writes no cut and no audit (control)", async () => {
    linked(ACTIVE, TARGET);

    expect((await POST(makeEvent())).status).toBe(200);
    expect(h.invalidateImpersonationsBy).not.toHaveBeenCalled();
    expect(h.trackImpersonation).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/switch — inactive target', () => {
  it.each([
    ['banned', { bannedAt: new Date('2026-01-01') }],
    ['deleted', { deletedAt: new Date('2026-01-01') }],
  ])('403s and mints nothing for a %s account', async (_, state) => {
    linked(ACTIVE, TARGET);
    h.getOrProduceSessionUser.mockResolvedValue({ id: TARGET, ...state });
    expect(await statusOf(makeEvent())).toBe(403);
    expect(h.mintUserSession).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/switch — the target record cannot be confirmed', () => {
  it('answers 503 and mints nothing when the lookup refuses the record', async () => {
    linked(ACTIVE, TARGET);
    h.getOrProduceSessionUser.mockRejectedValueOnce(new SessionUserMismatchError());
    expect(await statusOf(makeEvent())).toBe(503);
    expect(h.mintUserSession).not.toHaveBeenCalled();
    expect(h.setSessionCookie).not.toHaveBeenCalled();
  });

  it('answers 503 and keeps view-as sessions when the record returned has a different id', async () => {
    const MODERATOR = 50;
    linked(MODERATOR, TARGET);
    h.getOrProduceSessionUser.mockResolvedValueOnce({ id: 300 });
    expect(await statusOf(makeEvent({ id: ACTIVE }, MODERATOR))).toBe(503);
    expect(h.invalidateImpersonationsBy).not.toHaveBeenCalled();
    expect(h.mintUserSession).not.toHaveBeenCalled();
    expect(h.setSessionCookie).not.toHaveBeenCalled();
    expect(h.touchAccount).not.toHaveBeenCalled();
  });
});
