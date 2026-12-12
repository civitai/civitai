import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { luaSysRedis } from '../../../../../test/lua-sys-redis';

// With flag `hub-account-chooser` on, the consent page's picker picks the account for this app only: the hub
// session stays as it is, the page shows and approves as the picked account, and Approve names it.

const h = vi.hoisted(() => ({
  sys: undefined as unknown as ReturnType<typeof luaSysRedis>,
  setSessionCookie: vi.fn(),
  grantedFor: [] as number[],
  jar: new Map<string, string>(),
}));

vi.mock('$lib/server/db/db', () => ({
  db: {
    selectFrom() {
      const qb: Record<string, unknown> = {};
      qb.select = () => qb;
      qb.where = () => qb;
      qb.executeTakeFirst = () =>
        Promise.resolve({
          id: 'game-frame',
          name: 'Games',
          description: null,
          logoUrl: null,
          isVerified: true,
          redirectUris: ['https://games.example.com/cb'],
        });
      return qb;
    },
  },
}));
vi.mock('$lib/server/redis', () => ({
  getSysRedis: () => ({
    ...h.sys,
    set: async (key: string, value: string) => h.sys.lua.setString(key, value),
  }),
  getRedis: () => null,
  evalSys: (script: string, keys: string[], args: string[]) =>
    h.sys.eval(script, { keys, arguments: args }),
}));
vi.mock('$lib/server/flipt', () => ({
  isGlobalFlagOn: async () => false,
  isUserFlagOn: async (flag: string) => flag === 'hub-account-chooser',
}));
vi.mock('$lib/server/auth/registry', () => ({ sessions: { isRevoked: async () => false } }));
vi.mock('$lib/server/oauth/granted-scope', () => ({
  getGrantedScope: async (userId: number) => {
    h.grantedFor.push(userId);
    return null;
  },
}));
vi.mock('$lib/server/auth/session', () => ({
  mintUserSession: async () => 'minted',
  setSessionCookie: h.setSessionCookie,
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: async (id: number) => ({ id, username: `u${id}` }),
}));

import { REDIS_SYS_KEYS } from '@civitai/redis';
import { luaSysRedis as makeLuaSysRedis } from '../../../../../test/lua-sys-redis';
import { load, actions } from '../+page.server';
import { consumePendingAuthz } from '$lib/server/auth/pending-authz';

const DEVICE = 'device-1';
const SESSION = { sub: '100', jti: 'hub-jti', sid: 'family-a', signedAt: 1, iat0: 1 };
const LOCALS = { user: { id: 100 }, session: SESSION };

// A browser that keeps cookies by name and path, sending the consent page only what is scoped to it.
const cookiesAt = (path: string) => ({
  get: (name: string) => (name === 'civ-device' ? DEVICE : h.jar.get(`${path}|${name}`)),
  set: (name: string, value: string, opts: { path: string }) =>
    h.jar.set(`${opts.path}|${name}`, value),
  delete: (name: string, opts: { path: string }) => h.jar.delete(`${opts.path}|${name}`),
});
const CONSENT = '/login/oauth/authorize';

async function switchTo(target: number, clientId = 'game-frame') {
  const body = new FormData();
  body.set('userId', String(target));
  body.set('client_id', clientId);
  try {
    await actions.switch({
      request: new Request(`https://auth.civitai.com${CONSENT}?/switch`, { method: 'POST', body }),
      cookies: cookiesAt(CONSENT),
      locals: LOCALS,
      url: new URL(`https://auth.civitai.com${CONSENT}`),
    } as never);
  } catch (e) {
    return (e as { status: number }).status;
  }
}

function loadPage(locals: Record<string, unknown> = LOCALS) {
  const url = new URL(`https://auth.civitai.com${CONSENT}`);
  url.searchParams.set('client_id', 'game-frame');
  url.searchParams.set('redirect_uri', 'https://games.example.com/cb');
  url.searchParams.set('scope', 'UserRead');
  return load({
    url,
    locals,
    cookies: cookiesAt(CONSENT),
    setHeaders: vi.fn(),
  } as never) as Promise<{
    account: number;
    accounts: { userId: number; active: boolean }[];
  }>;
}

beforeEach(() => {
  h.sys = makeLuaSysRedis();
  h.setSessionCookie.mockClear();
  h.grantedFor.length = 0;
  h.jar.clear();
  const now = String(Date.now());
  h.sys.lua.setHash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, { '100': now, '200': now });
});

describe('consent page picker with the account chooser on', () => {
  it('picks the account for this app and leaves the hub session alone', async () => {
    expect(await switchTo(200)).toBe(303);
    expect(h.setSessionCookie).not.toHaveBeenCalled();
    expect([...h.jar.keys()].some((k) => k.startsWith('/api/auth/oauth/authorize|'))).toBe(true);
  });

  it('shows and approves as the picked account', async () => {
    await switchTo(200);
    const page = await loadPage();
    expect(page.account).toBe(200);
    expect(page.accounts.find((a) => a.active)?.userId).toBe(200);
    expect(h.grantedFor).toEqual([200]);
  });

  it('shows the signed-in account for a pick made for another app', async () => {
    await switchTo(200, 'other-app');
    expect((await loadPage()).account).toBe(100);
  });

  it('shows the signed-in account again after switching back to it', async () => {
    await switchTo(200);
    await switchTo(100);
    expect((await loadPage()).account).toBe(100);
  });

  it('refuses an account not on this browser and picks nothing', async () => {
    expect(await switchTo(300)).toBeUndefined(); // a fail(), not a redirect
    expect(h.jar.size).toBe(0);
    expect((await loadPage()).account).toBe(100);
  });

  it('offers no other account during view-as', async () => {
    const now = String(Date.now());
    h.sys.lua.setHash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, { '900': now, '200': now });
    const page = await loadPage({ ...LOCALS, impersonatedBy: 900 });
    expect(page.account).toBe(100);
    expect(page.accounts.filter((a) => !a.active)).toEqual([]);
  });

  it('Deny drops the pick, so the app’s next sign-in cannot spend it', async () => {
    await switchTo(200);
    const body = new FormData();
    body.set('client_id', 'game-frame');
    body.set('redirect_uri', 'https://games.example.com/cb');
    await Promise.resolve(
      actions.deny({
        request: new Request(`https://auth.civitai.com${CONSENT}?/deny`, { method: 'POST', body }),
        cookies: cookiesAt(CONSENT),
      } as never)
    ).catch(() => undefined); // Deny redirects back to the app
    expect(h.jar.size).toBe(0);
  });

  it('spending the pick at /authorize stops both copies of its cookie being sent', async () => {
    await switchTo(200);
    expect(h.jar.size).toBe(2);
    const spent = await consumePendingAuthz(
      cookiesAt('/api/auth/oauth/authorize') as never,
      'https://games.example.com/cb',
      { clientId: 'game-frame', session: SESSION as never, principal: 100 }
    );
    expect(spent).toMatchObject({ status: 'matched', userId: 200 });
    expect(h.jar.size).toBe(0);
    expect((await loadPage()).account).toBe(100);
  });
});
