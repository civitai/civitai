import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { luaSysRedis } from '../../../../../test/lua-sys-redis';

// The consent screen's account picker and its switch follow the same membership rule as /api/auth/switch: the
// signed-in account (or the moderator impersonating it) must be in this browser's account list. Device records
// run in real Lua.

const h = vi.hoisted(() => ({
  sys: undefined as unknown as ReturnType<typeof luaSysRedis>,
  setSessionCookie: vi.fn(),
  bannedIds: new Set<number>(),
  invalidateImpersonationsBy: vi.fn(async (_moderatorId: number) => undefined),
  trackImpersonation: vi.fn(),
  lookups: [] as number[],
}));

vi.mock('$lib/server/auth/registry', () => ({
  sessions: { invalidateImpersonationsBy: h.invalidateImpersonationsBy },
}));
vi.mock('$lib/server/auth/mod-activity', () => ({ trackImpersonation: h.trackImpersonation }));
vi.mock('$lib/server/axiom', () => ({ logToAxiom: vi.fn() }));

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
  getSysRedis: () => h.sys,
  getRedis: () => null,
  evalSys: (script: string, keys: string[], args: string[]) =>
    h.sys.eval(script, { keys, arguments: args }),
}));
vi.mock('$lib/server/auth/session', () => ({
  mintUserSession: async () => 'minted',
  setSessionCookie: h.setSessionCookie,
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: async (id: number) => {
    h.lookups.push(id);
    return {
      id,
      username: `u${id}`,
      ...(h.bannedIds.has(id) && { bannedAt: new Date('2026-01-01') }),
    };
  },
}));

import { REDIS_SYS_KEYS } from '@civitai/redis';
import { luaSysRedis as makeLuaSysRedis } from '../../../../../test/lua-sys-redis';
import { load, actions } from '../+page.server';

const DEVICE = 'device-1';
const cookies = {
  get: (name: string) => (name === 'civ-device' ? DEVICE : undefined),
  set: vi.fn(),
  delete: vi.fn(),
};

function loadAs(userId: number, impersonatedBy?: number, prompt?: string) {
  const url = new URL('https://auth.civitai.com/login/oauth/authorize');
  url.searchParams.set('client_id', 'game-frame');
  url.searchParams.set('redirect_uri', 'https://games.example.com/cb');
  url.searchParams.set('scope', 'UserRead');
  if (prompt) url.searchParams.set('prompt', prompt);
  return load({
    url,
    locals: { user: { id: userId }, impersonatedBy },
    cookies,
    setHeaders: vi.fn(),
  } as never) as Promise<Record<string, unknown>>;
}

async function switchAs(userId: number, target: number, impersonatedBy?: number) {
  const body = new FormData();
  body.set('userId', String(target));
  body.set('client_id', 'game-frame');
  try {
    const result = await actions.switch({
      request: new Request('https://auth.civitai.com/login/oauth/authorize?/switch', {
        method: 'POST',
        body,
      }),
      cookies,
      locals: { user: { id: userId }, impersonatedBy },
      url: new URL('https://auth.civitai.com/login/oauth/authorize'),
    } as never);
    return (result as { status?: number }).status;
  } catch (e) {
    return (e as { status: number }).status;
  }
}

beforeEach(() => {
  h.sys = makeLuaSysRedis();
  h.setSessionCookie.mockClear();
  h.invalidateImpersonationsBy.mockClear();
  h.trackImpersonation.mockClear();
  h.bannedIds.clear();
  h.lookups.length = 0;
  const now = String(Date.now());
  h.sys.lua.setHash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, { '100': now, '200': now });
});

describe('consent screen account picker', () => {
  it('shows the list to an account in it', async () => {
    const page = await loadAs(100);
    expect((page.accounts as { userId: number }[]).map((a) => a.userId).sort()).toEqual([100, 200]);
  });

  it('shows the list to a moderator in it who is impersonating someone outside it', async () => {
    expect(((await loadAs(400, 100)).accounts as unknown[]).length).toBe(2);
  });

  it('select_account shows an account outside the list only itself', async () => {
    const page = await loadAs(300, undefined, 'select_account');
    expect((page.accounts as { userId: number }[]).map((a) => a.userId)).toEqual([300]);
  });

  it('shows no picker to an account outside the list', async () => {
    expect((await loadAs(300)).accounts).toEqual([]);
  });

  it('shows no picker, and looks up no account, when the list holds only the signed-in account', async () => {
    h.sys.lua.setHash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, { '100': String(Date.now()) });
    expect((await loadAs(100)).accounts).toEqual([]);
    expect(h.lookups).toEqual([]);
  });
});

// "Sign out everywhere" (or a ban) on another device writes the per-user cutoff; this browser's list still
// holds the account until it signs in as it again.
describe('accounts signed out everywhere', () => {
  const signedOutEverywhere = (userId: number, offsetMs: number) => {
    const linkedAt = Number(h.sys.lua.hash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`)![userId]);
    h.sys.lua.setString(
      `${REDIS_SYS_KEYS.SESSION.USER_CUT}:${userId}`,
      String(linkedAt + offsetMs)
    );
  };
  const listed = async (userId: number) =>
    ((await loadAs(userId)).accounts as { userId: number }[]).map((a) => a.userId).sort();

  it('leaves out an account signed out after this browser last used it, and refuses switching to it', async () => {
    signedOutEverywhere(200, 1000);
    expect(await listed(100)).toEqual([]); // one account left: no picker
    expect(await switchAs(100, 200)).toBe(403);
    expect(h.setSessionCookie).not.toHaveBeenCalled();
  });

  it('keeps an account signed in on this browser after the sign-out', async () => {
    signedOutEverywhere(200, -1000);
    expect(await listed(100)).toEqual([100, 200]);
    expect(await switchAs(100, 200)).toBe(303);
  });

  it('keeps the signed-in account, whose session is live', async () => {
    signedOutEverywhere(100, 1000);
    expect(await listed(100)).toEqual([100, 200]);
  });

  it('counts an account as signed out when the sign-out time cannot be read', async () => {
    const get = h.sys.get.bind(h.sys);
    h.sys.get = async (key: string) => {
      if (key.startsWith(REDIS_SYS_KEYS.SESSION.USER_CUT)) throw new Error('store down');
      return get(key);
    };
    expect(await listed(100)).toEqual([]); // one account left: no picker
    expect(await switchAs(100, 200)).toBe(403);
    expect(h.setSessionCookie).not.toHaveBeenCalled();
  });
});

describe('consent screen switch', () => {
  it('switches an account in the list to another in it', async () => {
    expect(await switchAs(100, 200)).toBe(303);
    expect(h.setSessionCookie).toHaveBeenCalledTimes(1);
  });

  it('switches a moderator in the list who is impersonating someone outside it, ending the view-as', async () => {
    expect(await switchAs(400, 200, 100)).toBe(303);
    expect(h.invalidateImpersonationsBy).toHaveBeenCalledWith(100);
    expect(h.trackImpersonation).toHaveBeenCalledWith(100, 400, 'off');
  });

  it('keeps the view-as and sets no session when it cannot be ended', async () => {
    h.invalidateImpersonationsBy.mockRejectedValueOnce(new Error('down'));
    expect(await switchAs(400, 200, 100)).toBe(503);
    expect(h.setSessionCookie).not.toHaveBeenCalled();
    expect(h.trackImpersonation).not.toHaveBeenCalled();
  });

  it('ends nothing when no one is viewing as', async () => {
    expect(await switchAs(100, 200)).toBe(303);
    expect(h.invalidateImpersonationsBy).not.toHaveBeenCalled();
  });

  it('refuses a banned account in the list and sets no session', async () => {
    h.bannedIds.add(200);
    expect(await switchAs(100, 200)).toBe(403);
    expect(h.setSessionCookie).not.toHaveBeenCalled();
  });

  it('refuses an account outside the list and sets no session', async () => {
    expect(await switchAs(300, 100)).toBe(403);
    expect(h.setSessionCookie).not.toHaveBeenCalled();
  });
});
