import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeJwt } from 'jose';

// The session client (verify + hub identity) is driven directly: a token resolves to the account named by its sub.
const h = vi.hoisted(() => ({ resolveSessionUser: vi.fn(), loadAuthEnv: vi.fn() }));
vi.mock('../session-client', () => ({
  createSessionClient: () => ({ resolveSessionUser: h.resolveSessionUser }),
}));
vi.mock('../env', () => ({ loadAuthEnv: h.loadAuthEnv }));

import { createSpokeGuard, type SpokeGuardConfig } from '../spoke-guard';
import { spokeAuthorize, spokeCallback, spokeFollowResponse } from '../spoke-signin';
import { isFollowableRequest } from '../spoke-wrong-account';
import { spokeLogoutCookies } from '../spoke-logout';
import type { SessionUser } from '../types';

const HUB = 'https://auth.civitai.com';
const SELF = 'https://moderator.civitai.com';
const PAGE = `${SELF}/cases/42`;
const SESSION = '__Host-civ-token';
const DEVICE = '__Host-civ-device';
const PTR_SEEN = '__Host-civ-ptr-seen';
const PICKED = '__Host-civ-picked';
const RETRY = 'civ_follow_retry';
const A = 11;
const B = 22;
const C = 33;
const ORIGINAL_ENV = { ...process.env };
const NOW = Date.UTC(2026, 0, 1);

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tokenFor = (sub: number, extra: Record<string, unknown> = {}) =>
  `${b64({ alg: 'ES256' })}.${b64({
    sub: String(sub),
    iat: NOW / 1000,
    exp: NOW / 1000 + 3600,
    ...extra,
  })}.sig`;
const pointer = (principal: number, at = NOW) => `${principal}:${at}`;

/** What the hub does with a spoke's authorize redirect: the token the code exchanges for, or an error. */
let hubAnswer: { token?: string; picked?: boolean; error?: string };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  process.env.AUTH_JWT_ISSUER = HUB;
  process.env.AUTH_SESSION_COOKIE_MODE = 'host';
  process.env.AUTH_SPOKE_FOLLOW = '1';
  h.loadAuthEnv.mockReturnValue({ AUTH_JWT_ISSUER: HUB });
  h.resolveSessionUser.mockReset();
  h.resolveSessionUser.mockImplementation(async (t: string) => ({
    user: { id: Number(decodeJwt(t).sub), username: `u${decodeJwt(t).sub}` },
  }));
  hubAnswer = { token: tokenFor(B) };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      String(url).endsWith('/api/auth/oauth/session')
        ? Response.json({ token: hubAnswer.token, deviceId: 'D1', picked: hubAnswer.picked })
        : new Response(null, { status: 404 })
    )
  );
});
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** One browser's cookies on the spoke's host. */
function browser(initial: Record<string, string>, drop?: string) {
  const jar = new Map(Object.entries(initial));
  return {
    jar,
    header: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
    apply(res: Response) {
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const name = pair.slice(0, pair.indexOf('='));
        if (name === drop) continue;
        if (/Max-Age=0(;|$)/.test(c)) jar.delete(name);
        else jar.set(name, pair.slice(pair.indexOf('=') + 1));
      }
    },
    get(path: string) {
      return new Request(`${SELF}${path}`, { headers: { cookie: this.header() } });
    },
  };
}

const signedInAs = (sub: number, extra: Record<string, string> = {}) =>
  browser({ [SESSION]: tokenFor(sub), [DEVICE]: 'D1', ...extra });

function guardWith(
  read: SpokeGuardConfig['readDevicePointer'],
  config: Partial<SpokeGuardConfig> = {}
) {
  return createSpokeGuard({ isRevoked: () => false, readDevicePointer: read, ...config });
}

const load = (
  guard: ReturnType<typeof guardWith>,
  b: ReturnType<typeof browser>,
  document = true
) => guard.check(b.header(), PAGE, { navigation: true, document });

/** The hub's answer to the spoke's authorize redirect, as the callback request it sends the browser to. */
function hubReturn(authorize: Response): string {
  const state = new URL(authorize.headers.get('location')!).searchParams.get('state');
  if (hubAnswer.error) return `/api/auth/callback?error=${hubAnswer.error}&state=${state}`;
  return `/api/auth/callback?code=c1&state=${state}`;
}

/** A page load through the guard and, on a follow, the whole round trip back to the page. */
async function visit(guard: ReturnType<typeof guardWith>, b: ReturnType<typeof browser>) {
  const result = await load(guard, b);
  if (result.status !== 'follow') {
    if (result.status === 'ok') b.apply(withCookies(result.setCookies));
    return result;
  }
  const res = spokeFollowResponse(result);
  b.apply(res);
  const authorize = spokeAuthorize(
    b.get(
      new URL(res.headers.get('location')!).pathname + new URL(res.headers.get('location')!).search
    )
  );
  b.apply(authorize);
  if (!authorize.headers.get('location')!.startsWith(HUB)) return result;
  b.apply(await spokeCallback(b.get(hubReturn(authorize))));
  return result;
}

const withCookies = (cookies: string[]) => {
  const res = new Response(null);
  for (const c of cookies) res.headers.append('set-cookie', c);
  return res;
};
const subOf = (b: ReturnType<typeof browser>) => decodeJwt(b.jar.get(SESSION)!).sub;

describe('spoke guard: following the hub', () => {
  it('follows to the account the hub was switched to, and lands signed in as it', async () => {
    const b = signedInAs(A);
    const result = await visit(
      guardWith(async () => pointer(B)),
      b
    );
    expect(result).toMatchObject({
      status: 'follow',
      redirect: `${SELF}/api/auth/authorize?returnUrl=${encodeURIComponent('/cases/42')}&follow=1`,
    });
    expect(subOf(b)).toBe(String(B));
  });

  it('follows each pointer write once', async () => {
    let current = pointer(B);
    const guard = guardWith(async () => current);
    const b = signedInAs(A);
    expect((await visit(guard, b)).status).toBe('follow');
    // The user goes back to A here without the hub writing again: the same pointer is not followed twice.
    b.jar.set(SESSION, tokenFor(A));
    expect((await visit(guard, b)).status).toBe('ok');
    expect(subOf(b)).toBe(String(A));
    current = pointer(B, NOW + 1);
    expect((await visit(guard, b)).status).toBe('follow');
    expect(subOf(b)).toBe(String(B));
  });

  it('stays when the pointer names the signed-in account', async () => {
    const b = signedInAs(A);
    expect(
      (
        await visit(
          guardWith(async () => pointer(A)),
          b
        )
      ).status
    ).toBe('ok');
  });

  it('stays on an account picked for this app', async () => {
    const b = signedInAs(A, { [PICKED]: String(A) });
    expect(
      (
        await visit(
          guardWith(async () => pointer(B)),
          b
        )
      ).status
    ).toBe('ok');
    expect(subOf(b)).toBe(String(A));
  });

  it('a pick for another account does not hold this one', async () => {
    const b = signedInAs(A, { [PICKED]: String(C) });
    expect(
      (
        await visit(
          guardWith(async () => pointer(B)),
          b
        )
      ).status
    ).toBe('follow');
  });

  it('never follows a view-as session', async () => {
    const b = browser({ [SESSION]: tokenFor(A, { impersonatedBy: C }), [DEVICE]: 'D1' });
    expect(
      (
        await load(
          guardWith(async () => pointer(B)),
          b
        )
      ).status
    ).toBe('ok');
  });

  it('follows an account that cannot use the app instead of showing it the wrong-account page', async () => {
    const guard = guardWith(async () => pointer(B), { require: (u) => u.id === B });
    expect((await load(guard, signedInAs(A))).status).toBe('follow');
    expect(
      (
        await load(
          guardWith(async () => pointer(A), { require: (u) => u.id === B }),
          signedInAs(A)
        )
      ).status
    ).toBe('forbidden');
  });

  it('reads the pointer while the session resolves, not after', async () => {
    let release!: () => void;
    h.resolveSessionUser.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ user: { id: A } as SessionUser })))
    );
    const read = vi.fn(async () => pointer(B));
    const pending = load(guardWith(read), signedInAs(A));
    await Promise.resolve();
    expect(read).toHaveBeenCalledWith('D1');
    release();
    expect((await pending).status).toBe('follow');
  });

  it.each([
    ['no pointer', async () => null],
    ['a failed read', async () => Promise.reject(new Error('down'))],
    ['a malformed pointer', async () => 'garbage'],
  ])('stays on %s', async (_, read) => {
    expect((await load(guardWith(read), signedInAs(A))).status).toBe('ok');
  });

  it('stays when the read takes longer than 100 ms', async () => {
    const slow = () => new Promise<string>((r) => setTimeout(r, 400, pointer(B)));
    const started = performance.now();
    expect((await load(guardWith(slow), signedInAs(A))).status).toBe('ok');
    expect(performance.now() - started).toBeLessThan(350);
  });

  it.each([
    ['the switch is off', signedInAs(A), true, () => (process.env.AUTH_SPOKE_FOLLOW = '0')],
    ['a request that is not a top-level page load', signedInAs(A), false, () => {}],
    [
      'a session from the shared cookie',
      browser({ '__Secure-civ-token': tokenFor(A), [DEVICE]: 'D1' }),
      true,
      () => {},
    ],
    [
      'a device id only in the shared cookie',
      browser({ [SESSION]: tokenFor(A), '__Secure-civ-device': 'D1' }),
      true,
      () => {},
    ],
  ])('never reads the pointer when %s', async (_, b, document, setup) => {
    setup();
    const read = vi.fn(async () => pointer(B));
    const result = await load(guardWith(read), b, document);
    expect(result.status).not.toBe('follow');
    expect(read).not.toHaveBeenCalled();
  });

  it('stops after one retry when the ptr-seen cookie never sticks', async () => {
    const read = vi.fn(async () => pointer(B));
    const guard = guardWith(read);
    const b = browser({ [SESSION]: tokenFor(A), [DEVICE]: 'D1' }, PTR_SEEN);
    for (let i = 0; i < 2; i++) {
      const result = await load(guard, b);
      expect(result.status).toBe('follow');
      b.apply(spokeFollowResponse(result as Parameters<typeof spokeFollowResponse>[0]));
    }
    read.mockClear();
    expect((await load(guard, b)).status).toBe('ok');
    expect(read).not.toHaveBeenCalled();
  });

  it('clears the retry count once ptr-seen is seen to stick', async () => {
    const b = signedInAs(A, { [PTR_SEEN]: pointer(B), [RETRY]: '1' });
    const result = await load(
      guardWith(async () => pointer(B)),
      b
    );
    expect(result.status).toBe('ok');
    b.apply(withCookies((result as { setCookies: string[] }).setCookies));
    expect(b.jar.has(RETRY)).toBe(false);
  });
});

describe('isFollowableRequest', () => {
  const req = (path: string, headers: Record<string, string>) =>
    new Request(`${SELF}${path}`, { headers: { 'sec-fetch-mode': 'navigate', ...headers } });

  it('is a top-level document load', () => {
    expect(isFollowableRequest(req('/cases', { 'sec-fetch-dest': 'document' }))).toBe(true);
    expect(isFollowableRequest(req('/cases', {}))).toBe(true);
  });

  it.each([
    ['an iframe', '/cases', { 'sec-fetch-dest': 'iframe' }],
    ['a prefetch', '/cases', { 'sec-purpose': 'prefetch' }],
    ['a legacy prefetch', '/cases', { purpose: 'prefetch' }],
    ['a client-side navigation', '/cases/__data.json', {}],
  ])('is not %s', (_, path, headers) => {
    expect(isFollowableRequest(req(path, headers))).toBe(false);
  });
});

describe('spokeAuthorize ?follow=1', () => {
  it('asks the hub, silently, for exactly the account in ptr-seen; query values are ignored', () => {
    const b = signedInAs(A, { [PTR_SEEN]: pointer(B) });
    const res = spokeAuthorize(
      b.get('/api/auth/authorize?returnUrl=%2Fcases&follow=1&account=99&f=99&prompt=select_account')
    );
    const hub = new URL(res.headers.get('location')!);
    expect(hub.origin).toBe(HUB);
    expect(hub.searchParams.get('prompt')).toBe('none');
    expect(hub.searchParams.get('account')).toBe(String(B));
  });

  it.each([
    ['there is no ptr-seen cookie', signedInAs(A)],
    [
      'the account is picked for this app',
      signedInAs(A, { [PTR_SEEN]: pointer(B), [PICKED]: String(A) }),
    ],
    ['ptr-seen names the signed-in account', signedInAs(A, { [PTR_SEEN]: pointer(A) })],
    ['there is no session', browser({ [PTR_SEEN]: pointer(B) })],
    [
      'the session has expired',
      browser({ [SESSION]: tokenFor(A, { exp: NOW / 1000 - 1 }), [PTR_SEEN]: pointer(B) }),
    ],
  ])('returns to the page without a trip to the hub when %s', (_, b) => {
    const res = spokeAuthorize(b.get('/api/auth/authorize?returnUrl=%2Fcases&follow=1'));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/cases');
  });

  it('returns to the page when the switch is off', () => {
    process.env.AUTH_SPOKE_FOLLOW = '';
    const b = signedInAs(A, { [PTR_SEEN]: pointer(B) });
    expect(
      spokeAuthorize(b.get('/api/auth/authorize?returnUrl=%2Fcases&follow=1')).headers.get(
        'location'
      )
    ).toBe('/cases');
  });
});

describe('spokeCallback after a follow', () => {
  async function follow(b: ReturnType<typeof browser>) {
    const authorize = spokeAuthorize(b.get('/api/auth/authorize?returnUrl=%2Fcases&follow=1'));
    b.apply(authorize);
    const res = await spokeCallback(b.get(hubReturn(authorize)));
    b.apply(res);
    return res;
  }

  it('a hub that is signed out or on another account returns quietly to the page', async () => {
    hubAnswer = { error: 'login_required' };
    const b = signedInAs(A, { [PTR_SEEN]: pointer(B) });
    const res = await follow(b);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/cases');
    expect(subOf(b)).toBe(String(A));
  });

  it.each([
    ['another account', tokenFor(C)],
    ['a view-as session', tokenFor(B, { impersonatedBy: C })],
  ])('keeps the old session when the hub answers with %s', async (_, token) => {
    hubAnswer = { token };
    const b = signedInAs(A, { [PTR_SEEN]: pointer(B) });
    const res = await follow(b);
    expect(res.headers.get('location')).toBe('/cases');
    expect(subOf(b)).toBe(String(A));
  });

  it('leaves a pick for another account in place', async () => {
    const b = signedInAs(A, { [PTR_SEEN]: pointer(B), [PICKED]: String(C) });
    await follow(b);
    expect(subOf(b)).toBe(String(B));
    expect(b.jar.get(PICKED)).toBe(String(C));
  });
});

describe('spokeCallback: account picks', () => {
  async function signIn(b: ReturnType<typeof browser>, query = '') {
    const authorize = spokeAuthorize(b.get(`/api/auth/authorize?returnUrl=%2Fcases${query}`));
    b.apply(authorize);
    b.apply(await spokeCallback(b.get(hubReturn(authorize))));
  }

  it('a sign-in through the account chooser marks the account picked for 400 days', async () => {
    const b = browser({});
    const authorize = spokeAuthorize(
      b.get('/api/auth/authorize?returnUrl=%2Fcases&prompt=select_account')
    );
    b.apply(authorize);
    const res = await spokeCallback(b.get(hubReturn(authorize)));
    expect(res.headers.getSetCookie().find((c) => c.startsWith(PICKED))).toBe(
      `${PICKED}=${B}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=34560000`
    );
  });

  it('a code the hub minted for an account other than its own session is a pick', async () => {
    hubAnswer = { token: tokenFor(B), picked: true };
    const b = browser({});
    await signIn(b);
    expect(b.jar.get(PICKED)).toBe(String(B));
  });

  it('a plain sign-in clears an earlier pick', async () => {
    const b = browser({ [PICKED]: String(A) });
    await signIn(b);
    expect(b.jar.has(PICKED)).toBe(false);
  });

  it('a pick still holds after the session rolls past its old expiry', async () => {
    const b = browser({});
    await signIn(b, '&prompt=select_account');
    vi.setSystemTime(NOW + 25 * 60 * 60 * 1000);
    const rolled = tokenFor(B, {
      iat: (NOW + 25 * 60 * 60 * 1000) / 1000,
      exp: NOW / 1000 + 90 * 86400,
    });
    const guard = guardWith(async () => pointer(A), {
      sessionTokenClient: { refresh: async () => ({ token: rolled } as never) },
    });
    const first = await load(guard, b);
    expect(first.status).toBe('ok');
    b.apply(withCookies((first as { setCookies: string[] }).setCookies));
    expect(b.jar.get(SESSION)).toBe(rolled);
    expect((await load(guard, b)).status).toBe('ok');
    expect(b.jar.get(PICKED)).toBe(String(B));
  });

  it('sign-out clears the pick and the follow state', () => {
    const b = browser({ [PICKED]: String(A), [PTR_SEEN]: pointer(B), [RETRY]: '1' });
    b.apply(withCookies(spokeLogoutCookies('moderator.civitai.com')));
    expect([...b.jar.keys()]).toEqual([]);
  });
});
