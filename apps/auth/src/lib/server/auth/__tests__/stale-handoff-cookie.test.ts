import { describe, it, expect, vi, beforeEach } from 'vitest';

// A sign-in hand-off to civitai.red whose record could not be read is kept, and the user is sent to sign in.
// When that sign-in writes the hub session instead (here: signing in again as the account already signed in),
// the kept hand-off must not outlive it: once the store is readable again, civitai.red's next authorization is
// for the account just signed in, not the one named by the older hand-off. The pick cookie is not touched.

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  storeDown: false,
  verifyToken: vi.fn(),
  userRows: [] as Record<string, unknown>[],
}));

vi.mock('../../redis', () => ({
  getSysRedis: () => ({
    set: async (key: string, value: string) => void h.store.set(key, value),
    get: async (key: string) => {
      if (h.storeDown) throw new Error('store down');
      return h.store.get(key) ?? null;
    },
    del: async (key: string) => void h.store.delete(key),
  }),
  evalSys: async (_script: string, keys: string[], args: string[]) => {
    if (h.storeDown) throw new Error('store down');
    if (h.store.get(keys[0]) !== args[0]) return 0;
    h.store.set(keys[0], args[1]);
    return 1;
  },
}));
vi.mock('$lib/server/db/db', async () => ({
  db: (await import('../../../../test/kysely-fake')).createKyselyFake({ User: h.userRows }),
}));
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  isSecureCookie: () => false,
  sessionCookieName: () => 'civ-token',
  maybeCreateSessionSigner: () => ({ mintSessionToken: async () => 'minted-token', maxAge: 1234 }),
}));
vi.mock('../registry', () => ({
  sessions: { trackToken: async () => undefined, isRevoked: async () => false },
}));
vi.mock('../verifier', () => ({ verifier: { verifyToken: h.verifyToken } }));
vi.mock('../device', () => ({
  writeActivePointer: async () => undefined,
  deleteActivePointer: async () => undefined,
  getOrCreateDeviceId: () => 'device-xyz',
  linkAccount: async () => undefined,
}));
vi.mock('../../oauth/first-party', () => ({ isFirstPartyOrigin: async () => true }));
vi.mock('../cookie', () => ({ cookieDomain: () => '.civitai.com' }));

import { establishSession } from '../session';
import { issuePendingAuthz, resolveAuthorizingUser } from '../pending-authz';
import type * as CivitaiAuth from '@civitai/auth';
import type { SessionUser } from '@civitai/auth';
import type { Cookies } from '@sveltejs/kit';

const user = (id: number): SessionUser =>
  ({ id, username: `u${id}`, showNsfw: true, blurNsfw: false, browsingLevel: 1 } as SessionUser);

function makeCookies(initial: Record<string, string>) {
  const jar = new Map(Object.entries(initial));
  return {
    _store: jar,
    set: vi.fn((name: string, value: string) => void jar.set(name, value)),
    get: (name: string) => jar.get(name),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    delete: vi.fn((name: string) => void jar.delete(name)),
    serialize: (name: string, value: string) => `${name}=${value}`,
  } as unknown as Cookies & { _store: Map<string, string> };
}

const RED_LANDING = `https://civitai.red/api/auth/authorize?returnUrl=${encodeURIComponent('/')}`;
const RED_CALLBACK = 'https://civitai.red/api/auth/callback';

async function authorizingFor(cookies: Cookies, sessionUser: number) {
  const r = await resolveAuthorizingUser({
    cookies,
    redirectUri: RED_CALLBACK,
    sessionUser: { id: sessionUser },
    resolveUser: async (id: number) => ({ id }),
  });
  return r.status === 'user' ? r.user.id : r.status;
}

beforeEach(() => {
  h.store.clear();
  h.storeDown = false;
  h.userRows.length = 0;
  // Signed in on civitai.com as 100.
  h.verifyToken.mockResolvedValue({ sub: '100', jti: 'j' });
});

describe('a hand-off kept through a store error', () => {
  it('does not outlive a sign-in that writes the hub session', async () => {
    // An earlier hand-off to civitai.red for account 200, still unspent.
    const cookies = makeCookies({ 'civ-token': 'session-for-100', 'civ-pick': 'a-pick' });
    await issuePendingAuthz(cookies, 200, 'civitai.red');
    expect(cookies._store.has('civ-pending')).toBe(true);

    // The store can't be read: the authorization is refused and the hand-off is kept.
    h.storeDown = true;
    expect(await authorizingFor(cookies, 100)).toBe('refused');
    expect(cookies._store.has('civ-pending')).toBe(true);

    // The user signs in again as 100, the account civitai.com already has.
    await establishSession(cookies, user(100), { returnUrl: RED_LANDING });
    expect(cookies._store.get('civ-token')).toBe('minted-token');

    // The store is back: civitai.red's next authorization is for 100.
    h.storeDown = false;
    expect(await authorizingFor(cookies, 100)).toBe(100);
    expect(cookies._store.get('civ-pick')).toBe('a-pick');
  });
});
