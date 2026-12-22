import { describe, it, expect, vi, beforeEach } from 'vitest';

// Following a switch always redirects back, including when the account's record cannot be confirmed.

const h = vi.hoisted(() => ({
  lookup: vi.fn(),
  completeSwitch: vi.fn(),
  logToAxiom: vi.fn(),
}));

vi.mock('jose', () => ({ decodeJwt: () => ({ jti: 'j' }) }));
vi.mock('$lib/server/auth/switch-follow', () => ({
  consumeFollowTicket: async () => ({
    userId: 300,
    deviceId: 'device-1',
    familyId: 'family-a',
    jti: 'parent-j',
    issuedAt: 1,
  }),
  followReturnUrl: () => 'https://civitai.com/back',
}));
vi.mock('$lib/server/auth/session-producer', () => ({ getOrProduceSessionUser: h.lookup }));
vi.mock('$lib/server/auth/account-switch', () => ({ completeSwitch: h.completeSwitch }));
vi.mock('$lib/server/auth/device', () => ({ wasSignedOutSince: async () => false }));
vi.mock('$lib/server/auth/registry', () => ({ sessions: { isRevoked: async () => false } }));
vi.mock('$lib/server/auth/session', () => ({
  canHoldSession: (u: unknown) => !!u,
}));
vi.mock('$lib/server/axiom', () => ({ logToAxiom: h.logToAxiom }));

import { hostDeviceCookieName, hostSessionCookieName } from '@civitai/auth';
import { GET } from '../+server';
import { SessionUserMismatchError } from '$lib/server/auth/session-user-check';

function follow() {
  const url = new URL('https://auth.civitai.com/switch/follow?t=ticket&returnUrl=/back');
  return GET({
    url,
    request: new Request(url, {
      headers: { cookie: `${hostSessionCookieName()}=tok; ${hostDeviceCookieName()}=device-1` },
    }),
    locals: { user: { id: 100 }, session: { sub: '100', jti: 'j', sid: 'family-a' } },
  } as never);
}
const outcome = () => h.logToAxiom.mock.calls.at(-1)?.[0]?.outcome;

beforeEach(() => {
  vi.clearAllMocks();
  h.completeSwitch.mockResolvedValue({ ok: true, token: 't', userId: 300 });
});

describe('GET /switch/follow when the account record cannot be confirmed', () => {
  it('redirects back with a lookup failure and switches nothing', async () => {
    h.lookup.mockRejectedValueOnce(new SessionUserMismatchError());
    const res = await follow();
    expect(res.status).toBe(303);
    expect(outcome()).toBe('lookup-failed');
    expect(h.completeSwitch).not.toHaveBeenCalled();
  });

  it('redirects back when the switch itself refuses the record', async () => {
    h.lookup.mockResolvedValueOnce({ id: 300 });
    h.completeSwitch.mockRejectedValueOnce(new SessionUserMismatchError());
    const res = await follow();
    expect(res.status).toBe(303);
    expect(outcome()).toBe('mint-refused');
  });

  it('follows when the record is confirmed (positive control)', async () => {
    h.lookup.mockResolvedValueOnce({ id: 300 });
    const res = await follow();
    expect(res.status).toBe(303);
    expect(outcome()).toBe('followed');
    expect(h.completeSwitch).toHaveBeenCalledWith(
      expect.anything(),
      { id: 300 },
      300,
      expect.anything(),
      'device-1',
      true
    );
  });
});
