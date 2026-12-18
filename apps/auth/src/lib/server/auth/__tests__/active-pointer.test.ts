import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeSysRedis, type SysRedisFake } from '../../../../test/sys-redis.fake';

const DAY_MS = 24 * 60 * 60 * 1000;

const h = vi.hoisted(() => ({
  sys: undefined as unknown as SysRedisFake,
  minted: [] as { payload: Record<string, unknown>; jti?: string; expiresIn?: number }[],
  verified: new Map<string, Record<string, unknown>>(),
  // Undefined (host-only, as on localhost) unless a test signs in toward a spoke on another domain.
  cookieDomain: undefined as string | undefined,
}));

// No user rows: the account checks at each mint pass, as for an ordinary account.
vi.mock('$lib/server/db/db', async () => ({
  db: (await import('../../../../test/kysely-fake')).createKyselyFake({}),
}));
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  isSecureCookie: () => false,
  maybeCreateSessionSigner: () => ({
    maxAge: 30 * 24 * 60 * 60,
    mintSessionToken: async (
      payload: Record<string, unknown>,
      opts: { jti?: string; expiresIn?: number }
    ) => {
      h.minted.push({ payload, ...opts });
      return `token-${opts.jti}`;
    },
  }),
}));
vi.mock('../../redis', () => ({
  getSysRedis: () => h.sys,
  getRedis: () => null,
  evalSys: (script: string, keys: string[], args: string[]) =>
    h.sys.eval(script, { keys, arguments: args }),
}));
vi.mock('../verifier', () => ({
  verifier: {
    verifyToken: async (token: string) => {
      const claims = h.verified.get(token);
      if (!claims) throw new Error('invalid');
      return claims;
    },
  },
}));
vi.mock('../cookie', () => ({
  cookieDomain: () => h.cookieDomain,
  clearOtherCookieNames: () => undefined,
}));
// A hand-off stores a pending authorization and checks the spoke registry (a database table).
vi.mock('../pending-authz', () => ({
  issuePendingAuthz: async () => true,
  clearPendingAuthz: () => undefined,
}));
vi.mock('../../oauth/first-party', () => ({ isFirstPartyOrigin: async () => true }));

import type * as CivitaiAuth from '@civitai/auth';
import type { SessionUser } from '@civitai/auth';
import type { Cookies } from '@sveltejs/kit';
import { REDIS_SYS_KEYS } from '@civitai/redis';
import { establishSession } from '../session';
import { writeActivePointer } from '../device';

// The hub records which account it signed a browser in as, for the browser's signed-in apps to follow.

const user = (id: number) => ({ id, username: `u${id}` } as unknown as SessionUser);

function makeCookies(initial: Record<string, string>): Cookies {
  const store = new Map(Object.entries(initial));
  return {
    get: (name: string) => store.get(name),
    getAll: () => [...store].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => void store.set(name, value),
    delete: (name: string) => void store.delete(name),
    serialize: (name: string, value: string) => `${name}=${value}`,
  };
}

const pointerOf = (deviceId: string) =>
  h.sys.strings.get(`${REDIS_SYS_KEYS.DEVICE.ACTIVE}:${deviceId}`);
const accounts = (deviceId: string) => `${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${deviceId}`;
const signedInAs = (userId: number) => {
  h.verified.set('prior-token', {
    signedAt: Date.now(),
    sub: String(userId),
    jti: `j-${userId}`,
    sid: 'family-a',
  });
  return makeCookies({ 'civ-token': 'prior-token', 'civ-device': 'device-1' });
};

beforeEach(() => {
  h.sys ??= makeSysRedis();
  h.sys.reset();
  h.minted = [];
  h.verified.clear();
  h.cookieDomain = undefined;
});

describe('the active pointer at sign-in', () => {
  it('signing in a second account on a browser points it at that account', async () => {
    const before = Date.now();
    await establishSession(signedInAs(100), user(200));
    const [principal, at] = pointerOf('device-1')!.split(':');
    expect(principal).toBe('200');
    expect(Number(at)).toBeGreaterThanOrEqual(before);
    expect(h.sys.ttls.get(`${REDIS_SYS_KEYS.DEVICE.ACTIVE}:device-1`)).toBe((30 * DAY_MS) / 1000);
  });

  it('signing in to an account already in the list points it there', async () => {
    await h.sys.hSet(accounts('device-1'), '100', String(Date.now()));
    await h.sys.hSet(accounts('device-1'), '300', String(Date.now()));
    await establishSession(signedInAs(100), user(300));
    expect(pointerOf('device-1')?.split(':')[0]).toBe('300');
  });

  it('a single-account browser gets no pointer', async () => {
    await establishSession(makeCookies({ 'civ-device': 'device-1' }), user(200));
    expect(pointerOf('device-1')).toBeUndefined();
    await establishSession(signedInAs(200), user(200));
    expect(pointerOf('device-1')).toBeUndefined();
  });

  it('a sign-in handed to a spoke on another domain leaves the pointer alone', async () => {
    const jar = signedInAs(100);
    h.cookieDomain = '.civitai.com';
    await establishSession(jar, user(200), {
      returnUrl: 'https://civitai.red/api/auth/authorize?returnUrl=%2F',
    });
    expect(pointerOf('device-1')).toBeUndefined();
  });

  it("a sign-in that moves the browser to a new device id drops the old id's pointer", async () => {
    await h.sys.sAdd(`${REDIS_SYS_KEYS.SESSION.DEVICE_FAMILIES}:device-1`, ['someone-else']);
    await h.sys.set(`${REDIS_SYS_KEYS.DEVICE.ACTIVE}:device-1`, '999:1');
    const jar = makeCookies({ 'civ-device': 'device-1' });
    await establishSession(jar, user(200));
    expect(jar.get('civ-device')).not.toBe('device-1');
    expect(pointerOf('device-1')).toBeUndefined();
  });

  it('writes nothing for a browser without an account list', async () => {
    await writeActivePointer('device-2', 200);
    expect(pointerOf('device-2')).toBeUndefined();
  });
});

describe('writeActivePointer', () => {
  it('points a browser with two accounts in its list at the principal', async () => {
    await h.sys.hSet(accounts('device-3'), '100', String(Date.now()));
    await h.sys.hSet(accounts('device-3'), '200', String(Date.now()));
    await writeActivePointer('device-3', 200);
    expect(pointerOf('device-3')?.split(':')[0]).toBe('200');
    expect(h.sys.ttls.get(`${REDIS_SYS_KEYS.DEVICE.ACTIVE}:device-3`)).toBe((30 * DAY_MS) / 1000);
  });

  it('writes nothing while the list has one account', async () => {
    await h.sys.hSet(accounts('device-3'), '200', String(Date.now()));
    await writeActivePointer('device-3', 200);
    expect(pointerOf('device-3')).toBeUndefined();
  });

  it('a store error does not reach the caller', async () => {
    await h.sys.hSet(accounts('device-3'), '100', String(Date.now()));
    await h.sys.hSet(accounts('device-3'), '200', String(Date.now()));
    const set = vi.spyOn(h.sys, 'set').mockRejectedValueOnce(new Error('down'));
    await expect(writeActivePointer('device-3', 200)).resolves.toBeUndefined();
    set.mockRestore();
    const evalSpy = vi.spyOn(h.sys, 'eval').mockRejectedValueOnce(new Error('down'));
    await expect(writeActivePointer('device-3', 200)).resolves.toBeUndefined();
    evalSpy.mockRestore();
  });
});
