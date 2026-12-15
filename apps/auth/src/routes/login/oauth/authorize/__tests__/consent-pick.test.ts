import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { luaSysRedis } from '../../../../../test/lua-sys-redis';

// The consent page serves registered (third-party) apps only, and account picks are for first-party apps. So
// with flag `hub-account-chooser` on, its picker still switches the hub session and records no pick.

const h = vi.hoisted(() => ({
  sys: undefined as unknown as ReturnType<typeof luaSysRedis>,
  setSessionCookie: vi.fn(),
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
vi.mock('$lib/server/oauth/granted-scope', () => ({ getGrantedScope: async () => null }));
vi.mock('$lib/server/auth/session', () => ({
  mintUserSession: async () => 'minted',
  setSessionCookie: h.setSessionCookie,
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: async (id: number) => ({ id, username: `u${id}` }),
}));

import { REDIS_SYS_KEYS } from '@civitai/redis';
import { luaSysRedis as makeLuaSysRedis } from '../../../../../test/lua-sys-redis';
import { actions } from '../+page.server';

const DEVICE = 'device-1';
const SESSION = { sub: '100', jti: 'hub-jti', sid: 'family-a', signedAt: 1, iat0: 1 };
const LOCALS = { user: { id: 100 }, session: SESSION };
const CONSENT = '/login/oauth/authorize';

// A browser that keeps cookies by name and path.
const cookies = {
  get: (name: string) => (name === 'civ-device' ? DEVICE : undefined),
  set: (name: string, value: string, opts: { path: string }) =>
    h.jar.set(`${opts.path}|${name}`, value),
  delete: (name: string, opts: { path: string }) => h.jar.delete(`${opts.path}|${name}`),
};

const pickSent = () => [...h.jar.keys()].some((k) => k.startsWith('/api/auth/oauth/authorize|'));

async function switchTo(target: number) {
  const body = new FormData();
  body.set('userId', String(target));
  body.set('client_id', 'game-frame');
  body.set('redirect_uri', 'https://games.example.com/cb');
  try {
    await actions.switch({
      request: new Request(`https://auth.civitai.com${CONSENT}?/switch`, { method: 'POST', body }),
      cookies,
      locals: LOCALS,
      url: new URL(`https://auth.civitai.com${CONSENT}`),
    } as never);
  } catch (e) {
    return (e as { status: number }).status;
  }
}

beforeEach(() => {
  h.sys = makeLuaSysRedis();
  h.setSessionCookie.mockClear();
  h.jar.clear();
  const now = String(Date.now());
  h.sys.lua.setHash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, { '100': now, '200': now });
});

describe('consent page picker with the account chooser on', () => {
  it('switches the hub session for a registered app and records no pick', async () => {
    expect(await switchTo(200)).toBe(303);
    expect(h.setSessionCookie).toHaveBeenCalledTimes(1);
    expect(pickSent()).toBe(false);
  });

  it('refuses an account not on this browser and switches nothing', async () => {
    expect(await switchTo(300)).toBeUndefined(); // a fail(), not a redirect
    expect(h.setSessionCookie).not.toHaveBeenCalled();
    expect(pickSent()).toBe(false);
  });
});
