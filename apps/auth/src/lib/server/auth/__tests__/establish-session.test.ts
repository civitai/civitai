import { describe, it, expect, vi, beforeEach } from 'vitest';

// establishSession is the login-path seam that decides whether a login is a 2nd-account add. It reads the
// INCOMING civ-token cookie, and if it carries a valid session for a DIFFERENT user, passes that prior userId
// to linkAccount (which materializes the switcher set). An ordinary login (no/expired prior cookie) passes
// undefined → linkAccount writes nothing. We mock the collaborators and assert exactly what linkAccount receives.

const h = vi.hoisted(() => ({
  mintSessionToken: vi.fn(async () => 'minted-token'),
  trackToken: vi.fn(async () => undefined),
  verifyToken: vi.fn(),
  linkAccount: vi.fn(async () => undefined),
  getOrCreateDeviceId: vi.fn(() => 'device-xyz'),
}));

// No user rows: the account checks at each mint pass, as for an ordinary account.
vi.mock('$lib/server/db/db', async () => ({
  db: (await import('../../../../test/kysely-fake')).createKyselyFake({}),
}));
// Spread the real module and override only the signer: a hand-listed export list couples this test to
// session.ts's whole transitive graph, and silently breaks the moment that graph grows (it did — `cookiePrefix`,
// pulled in via pending-authz.ts). The real cookie helpers are pure env reads, so they need no stubbing.
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  isSecureCookie: () => false,
  sessionCookieName: () => 'civ-token',
  maybeCreateSessionSigner: () => ({
    mintSessionToken: h.mintSessionToken,
    maxAge: 1234,
  }),
}));
vi.mock('../registry', () => ({ sessions: { trackToken: h.trackToken } }));
vi.mock('../verifier', () => ({ verifier: { verifyToken: h.verifyToken } }));
vi.mock('../cookie', () => ({ cookieDomain: () => undefined }));
vi.mock('../device', () => ({
  getOrCreateDeviceId: h.getOrCreateDeviceId,
  linkAccount: h.linkAccount,
  writeActivePointer: async () => undefined,
  deleteActivePointer: async () => undefined,
}));

import { establishSession } from '../session';
import { markUnconfirmedSession } from '../unconfirmed-session';
import type * as CivitaiAuth from '@civitai/auth';
import type { SessionUser } from '@civitai/auth';
import type { Cookies } from '@sveltejs/kit';

const user = (id: number): SessionUser =>
  ({
    id,
    username: `u${id}`,
    showNsfw: true,
    blurNsfw: false,
    browsingLevel: 1,
    onboarding: 0,
    createdAt: new Date(),
    isModerator: false,
    muted: false,
  } as unknown as SessionUser);

// A minimal Cookies stub: in-memory get + a set that records the queued cookie.
//
// It implements the WHOLE `Cookies` interface (get/getAll/set/delete/serialize — five members) rather than
// casting a partial object, so it is assignable to `establishSession`'s parameter with no cast at all. The
// previous `as never` satisfied that parameter the blunt way, but `never` has no properties, so reading
// `_store` back in an assertion was itself a type error.
type CookiesStub = Cookies & { _store: Map<string, string> };

function makeCookies(initial: Record<string, string> = {}): CookiesStub {
  const store = new Map(Object.entries(initial));
  return {
    _store: store,
    set: vi.fn((name: string, value: string) => {
      store.set(name, value);
    }),
    get: (name: string) => store.get(name),
    getAll: () => [...store].map(([name, value]) => ({ name, value })),
    delete: vi.fn((name: string) => {
      store.delete(name);
    }),
    serialize: (name: string, value: string) => `${name}=${value}`,
  };
}

beforeEach(() => vi.clearAllMocks());

describe('establishSession 2nd-account detection', () => {
  it('passes the prior DIFFERENT user as existingUserId when a valid civ-token is present', async () => {
    h.verifyToken.mockResolvedValue({ sub: '100', jti: 'j1' });
    const cookies = makeCookies({ 'civ-token': 'prior-session-for-100' });

    await establishSession(cookies, user(200));

    expect(h.linkAccount).toHaveBeenCalledWith('device-xyz', 200, 100, expect.anything());
  });

  it('passes undefined existingUserId on an ordinary login with no prior cookie', async () => {
    const cookies = makeCookies(); // no civ-token

    await establishSession(cookies, user(200));

    expect(h.verifyToken).not.toHaveBeenCalled();
    expect(h.linkAccount).toHaveBeenCalledWith('device-xyz', 200, undefined, expect.anything());
  });

  it('passes undefined when the prior cookie fails verification (expired/invalid)', async () => {
    h.verifyToken.mockRejectedValue(new Error('expired'));
    const cookies = makeCookies({ 'civ-token': 'expired' });

    await establishSession(cookies, user(200));

    expect(h.linkAccount).toHaveBeenCalledWith('device-xyz', 200, undefined, expect.anything());
  });

  it("signs in during a store outage as a new sign-in, without the unconfirmed prior session's family", async () => {
    const prior = { sub: '200', jti: 'j', sid: 'family-a' };
    markUnconfirmedSession(prior as never);
    h.verifyToken.mockResolvedValue(prior);
    const cookies = makeCookies({ 'civ-token': 'prior-session-for-200' });

    await establishSession(cookies, user(200));

    expect(cookies._store.get('civ-token')).toBe('minted-token');
    const [payload] = h.mintSessionToken.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(payload.sid).not.toBe('family-a');
  });

  it('takes no device-record proof or principal from an unconfirmed prior session', async () => {
    const prior = { sub: '100', jti: 'j1', sid: 'family-a' };
    markUnconfirmedSession(prior as never);
    h.verifyToken.mockResolvedValue(prior);

    await establishSession(makeCookies({ 'civ-token': 'prior-session-for-100' }), user(200));

    const [, , principal, records] = h.linkAccount.mock.calls[0] as unknown as [
      string,
      number,
      number | undefined,
      { proofFamily?: string } | undefined
    ];
    expect(principal).toBeUndefined();
    expect(records?.proofFamily).toBeUndefined();
  });

  it("joins a confirmed prior session's family on a fresh sign-in", async () => {
    h.verifyToken.mockResolvedValue({ sub: '200', jti: 'j', sid: 'family-a' });
    await establishSession(makeCookies({ 'civ-token': 'prior-session-for-200' }), user(200));
    const [payload] = h.mintSessionToken.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(payload.sid).toBe('family-a');
  });

  it('reads the prior session BEFORE overwriting the cookie (re-login as same user passes own id)', async () => {
    // Re-login as the SAME user: prior=200, new=200. linkAccount gets (…, 200, 200) and (per its own logic)
    // treats same-id as not-a-2nd-account. Here we just assert the prior id was read pre-overwrite.
    h.verifyToken.mockResolvedValue({ sub: '200', jti: 'j' });
    const cookies = makeCookies({ 'civ-token': 'prior-session-for-200' });

    await establishSession(cookies, user(200));

    expect(h.linkAccount).toHaveBeenCalledWith('device-xyz', 200, 200, expect.anything());
    // The new token was queued (cookie set) — confirms we still establish the session.
    expect(cookies._store.get('civ-token')).toBe('minted-token');
  });
});
