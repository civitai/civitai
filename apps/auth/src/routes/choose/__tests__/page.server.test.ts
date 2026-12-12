import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { luaSysRedis } from '../../../test/lua-sys-redis';

// The hub's "Choose an account" page. An app pick is recorded for /authorize and leaves the hub session alone;
// a pick that can't be recorded is refused, never sent on as the session's own account. Device records run in
// real Lua.

const h = vi.hoisted(() => ({
  sys: undefined as unknown as ReturnType<typeof luaSysRedis>,
  failWrite: false,
  flag: true,
  rateLimited: false,
  setSessionCookie: vi.fn(),
  bannedIds: new Set<number>(),
  client: { isFirstParty: true, skipConsent: true },
}));

vi.mock('$lib/server/redis', () => ({
  getSysRedis: () => ({
    ...h.sys,
    set: async (key: string, value: string) => {
      if (h.failWrite) throw new Error('store down');
      h.sys.lua.setString(key, value);
    },
  }),
  getRedis: () => null,
  evalSys: (script: string, keys: string[], args: string[]) =>
    h.sys.eval(script, { keys, arguments: args }),
}));
vi.mock('$lib/server/flipt', () => ({
  isUserFlagOn: async (flag: string) => flag === 'hub-account-chooser' && h.flag,
}));
vi.mock('$lib/server/auth/rate-limit', () => ({
  consumeRateLimit: async () => (h.rateLimited ? { ok: false, retryAfter: 30 } : { ok: true }),
}));
vi.mock('$lib/server/auth/session', () => ({
  mintUserSession: async () => 'minted',
  setSessionCookie: h.setSessionCookie,
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: async (id: number) => ({
    id,
    username: `u${id}`,
    ...(h.bannedIds.has(id) && { bannedAt: new Date('2026-01-01') }),
  }),
}));
vi.mock('$lib/server/oauth/model', () => ({
  resolveClientLite: async () => ({
    id: 'moderator',
    grants: ['authorization_code'],
    redirectUris: ['https://moderator.civitai.com/api/auth/callback'],
    accessMode: 'open',
    ...h.client,
  }),
}));
vi.mock('$lib/server/oauth/first-party', () => ({
  buildPostLoginOriginCheck: async () => (origin: string) => origin.endsWith('.civitai.com'),
}));
vi.mock('$lib/server/db/db', () => ({ db: {} }));
vi.mock('$lib/server/auth/mod-activity', () => ({ trackImpersonation: async () => undefined }));

import { REDIS_SYS_KEYS } from '@civitai/redis';
import { luaSysRedis as makeLuaSysRedis } from '../../../test/lua-sys-redis';
import { markUnconfirmedSession } from '$lib/server/auth/unconfirmed-session';
import { load, actions } from '../+page.server';
import { pickAccountForApp } from '$lib/server/oauth/account-chooser';

const DEVICE = 'device-1';
const APP = {
  client_id: 'moderator',
  redirect_uri: 'https://moderator.civitai.com/api/auth/callback',
  response_type: 'code',
  state: 's',
  code_challenge: 'c',
  code_challenge_method: 'S256',
  scope: 'openid',
  prompt: 'select_account',
};

type Jar = {
  set: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  get: (n: string) => string | undefined;
};
const makeCookies = (): Jar => ({
  get: (name: string) => (name === 'civ-device' ? DEVICE : undefined),
  set: vi.fn(),
  delete: vi.fn(),
});
const hubSession = (sub: number) => ({
  sub: String(sub),
  jti: 'hub-jti',
  sid: 'family-a',
  signedAt: 1_700_000_000_000,
  iat0: 1_690_000_000_000,
});
const signedIn = (userId: number, impersonatedBy?: number) => ({
  user: { id: userId },
  session: hubSession(userId),
  impersonatedBy,
});

async function settle(p: unknown): Promise<{ status: number; location?: string; data?: unknown }> {
  try {
    const r = (await p) as { status?: number; data?: unknown } | undefined;
    return { status: r?.status ?? 200, data: r?.data ?? r };
  } catch (e) {
    const r = e as { status: number; location?: string };
    if (typeof r.status !== 'number') throw e;
    return { status: r.status, location: r.location };
  }
}

function open(params: Record<string, string>, locals: Record<string, unknown> = signedIn(100)) {
  const url = new URL('https://auth.civitai.com/choose');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return settle(load({ url, locals, cookies: makeCookies(), setHeaders: vi.fn() } as never));
}

async function pick(
  target: number,
  fields: Record<string, string> = APP,
  locals: Record<string, unknown> = signedIn(100),
  cookies: Jar = makeCookies()
) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  body.set('userId', String(target));
  const result = await settle(
    actions.pick({
      request: new Request('https://auth.civitai.com/choose?/pick', { method: 'POST', body }),
      cookies,
      locals,
      url: new URL('https://auth.civitai.com/choose'),
    } as never)
  );
  return { ...result, cookies };
}

// The view-as moderator (900) is the browser's linked principal, with 200 beside it.
const linkModerator = () =>
  h.sys.lua.setHash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, {
    '900': String(Date.now()),
    '200': String(Date.now()),
  });

const pickCookieSet = (jar: Jar) =>
  jar.set.mock.calls.some(([, , opts]) => opts?.path === '/api/auth/oauth/authorize');

beforeEach(() => {
  h.sys = makeLuaSysRedis();
  h.failWrite = false;
  h.flag = true;
  h.rateLimited = false;
  h.setSessionCookie.mockClear();
  h.bannedIds.clear();
  h.client = { isFirstParty: true, skipConsent: true };
  const now = String(Date.now());
  h.sys.lua.setHash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, { '100': now, '200': now });
});

describe('/choose page', () => {
  it('sends a signed-out browser to sign in, then back here', async () => {
    const res = await open(APP, {});
    expect(res.status).toBe(303);
    expect(res.location).toMatch(/^\/login\?returnUrl=%2Fchoose%3F/);
  });

  it("lists this browser's accounts for an app, the signed-in one marked", async () => {
    const res = await open(APP);
    const page = res.data as { appName: string; accounts: { userId: number; active: boolean }[] };
    expect(page.appName).toBe('moderator.civitai.com');
    expect(page.accounts.map((a) => [a.userId, a.active]).sort()).toEqual([
      [100, true],
      [200, false],
    ]);
  });

  it('carries the app request back without select_account, so /authorize does not loop', async () => {
    const page = (await open(APP)).data as { fields: Record<string, string> };
    expect(page.fields.client_id).toBe('moderator');
    expect(page.fields.prompt).toBeUndefined();
  });

  it.each([
    ['with a consent screen', { isFirstParty: false, skipConsent: false }],
    ['that skips consent', { isFirstParty: false, skipConsent: true }],
  ])('refuses a registered app %s (it picks on the consent page)', async (_, client) => {
    h.client = client;
    expect(((await open(APP)).data as { invalid: boolean }).invalid).toBe(true);
  });

  it('during view-as, offers an app no accounts, only the switch that ends view-as', async () => {
    const res = await open(APP, signedIn(100, 900));
    const page = res.data as { accounts: unknown[]; endViewAsUrl: string | null };
    expect(page.accounts).toEqual([]);
    const to = new URL(page.endViewAsUrl!, 'https://auth.civitai.com');
    expect(to.pathname).toBe('/choose');
    const back = new URL(to.searchParams.get('returnUrl')!, 'https://auth.civitai.com');
    expect(back.pathname).toBe('/api/auth/oauth/authorize');
    expect(back.searchParams.get('client_id')).toBe('moderator');
    expect(back.searchParams.get('prompt')).toBeNull();
  });

  it('during view-as, still lists accounts for a switch (switching ends view-as)', async () => {
    linkModerator();
    const res = await open({ returnUrl: 'https://civitai.com/' }, signedIn(100, 900));
    const page = res.data as { accounts: unknown[]; endViewAsUrl: string | null };
    expect(page.accounts.length).toBeGreaterThan(0);
    expect(page.endViewAsUrl).toBeNull();
  });

  it('with the flag off, sends an app request to the add-account sign-in, never a 404', async () => {
    h.flag = false;
    const res = await open(APP);
    expect(res.status).toBe(303);
    const to = new URL(res.location!, 'https://auth.civitai.com');
    expect(to.pathname).toBe('/login');
    expect(to.searchParams.get('reason')).toBe('switch-accounts');
    expect(to.searchParams.get('returnUrl')).toMatch(/^\/api\/auth\/oauth\/authorize\?/);
  });

  it('with the flag off, sends a switch to the add-account sign-in with its returnUrl', async () => {
    h.flag = false;
    const res = await open({ returnUrl: 'https://civitai.com/' });
    expect(res.location).toBe(
      `/login?reason=switch-accounts&returnUrl=${encodeURIComponent('https://civitai.com/')}`
    );
  });
});

describe('/choose pick for an app', () => {
  it('records the pick and goes back to /authorize, leaving the hub session alone', async () => {
    const res = await pick(200);
    expect(res.status).toBe(303);
    expect(res.location).toMatch(/^\/api\/auth\/oauth\/authorize\?/);
    const sent = new URL(res.location!, 'https://x').searchParams;
    expect(sent.get('prompt')).toBeNull();
    expect(sent.get('account')).toBe('200');
    expect(pickCookieSet(res.cookies)).toBe(true);
    expect(h.setSessionCookie).not.toHaveBeenCalled();
  });

  it('refuses an account not on this browser, recording nothing', async () => {
    const res = await pick(300);
    expect(res.status).toBe(403);
    expect(pickCookieSet(res.cookies)).toBe(false);
  });

  it('refuses every pick for an app during view-as, recording nothing', async () => {
    linkModerator();
    for (const target of [200, 100]) {
      const res = await pick(target, APP, signedIn(100, 900));
      expect(res.status).toBe(403);
      expect(res.location).toBeUndefined();
      expect(pickCookieSet(res.cookies)).toBe(false);
    }
  });

  it('refuses a pick for a registered app, recording nothing', async () => {
    h.client = { isFirstParty: false, skipConsent: true };
    const res = await pick(200);
    expect(res.status).toBe(400);
    expect(pickCookieSet(res.cookies)).toBe(false);
  });

  it('writes a pick only for a first-party app, whatever the caller passes', async () => {
    h.client = { isFirstParty: false, skipConsent: true };
    const cookies = makeCookies();
    const picked = await pickAccountForApp({
      cookies: cookies as never,
      locals: signedIn(100) as never,
      deviceId: DEVICE,
      targetUserId: 200,
      clientId: APP.client_id,
      redirectUri: APP.redirect_uri,
    });
    expect(picked).toMatchObject({ ok: false, status: 403 });
    expect(pickCookieSet(cookies)).toBe(false);
  });

  it('refuses a banned account on this browser', async () => {
    h.bannedIds.add(200);
    const res = await pick(200);
    expect(res.status).toBe(403);
    expect(pickCookieSet(res.cookies)).toBe(false);
  });

  it('refuses a session the hub has not confirmed against the session store', async () => {
    const locals = signedIn(100);
    markUnconfirmedSession(locals.session as never);
    const res = await pick(200, APP, locals);
    expect(res.status).toBe(503);
    expect(pickCookieSet(res.cookies)).toBe(false);
  });

  it('refuses when the pick cannot be stored: no redirect, so never the session account', async () => {
    h.failWrite = true;
    const res = await pick(200);
    expect(res.status).toBe(503);
    expect(res.location).toBeUndefined();
    expect(pickCookieSet(res.cookies)).toBe(false);
  });

  it('refuses once over the per-account limit', async () => {
    h.rateLimited = true;
    const res = await pick(200);
    expect(res.status).toBe(429);
    expect(pickCookieSet(res.cookies)).toBe(false);
  });

  it('sends the signed-in account on to /authorize with no record, dropping an earlier pick', async () => {
    const res = await pick(100);
    expect(res.location).toMatch(/^\/api\/auth\/oauth\/authorize\?/);
    expect(pickCookieSet(res.cookies)).toBe(false);
    expect(res.cookies.delete).toHaveBeenCalled();
  });

  it('with the flag off, records nothing', async () => {
    h.flag = false;
    const res = await pick(200);
    expect(res.location).toMatch(/^\/login\?reason=switch-accounts/);
    expect(pickCookieSet(res.cookies)).toBe(false);
  });
});

describe('/choose switch (no app)', () => {
  it('switches the hub session and returns to returnUrl', async () => {
    const res = await pick(200, { returnUrl: 'https://civitai.com/models' });
    expect(res.status).toBe(303);
    expect(res.location).toBe('https://civitai.com/models');
    expect(h.setSessionCookie).toHaveBeenCalledTimes(1);
    expect(pickCookieSet(res.cookies)).toBe(false);
  });

  it("from view-as, switches and goes back to the app's /authorize on the hub", async () => {
    linkModerator();
    const back = '/api/auth/oauth/authorize?client_id=moderator&state=s';
    const res = await pick(200, { returnUrl: back }, signedIn(100, 900));
    expect(res.status).toBe(303);
    expect(new URL(res.location!, 'https://auth.civitai.com').href).toBe(
      `https://auth.civitai.com${back}`
    );
    expect(h.setSessionCookie).toHaveBeenCalledTimes(1);
  });

  it('refuses an account not on this browser and switches nothing', async () => {
    const res = await pick(300, { returnUrl: 'https://civitai.com/' });
    expect(res.status).toBe(403);
    expect(h.setSessionCookie).not.toHaveBeenCalled();
  });
});
