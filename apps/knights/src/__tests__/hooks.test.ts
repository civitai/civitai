import { beforeEach, describe, expect, it, vi } from 'vitest';

const { guardCheck, warm, appEnv } = vi.hoisted(() => ({
  guardCheck: vi.fn(async (..._: unknown[]) => ({} as unknown)),
  warm: vi.fn(async () => 'ready' as const),
  appEnv: { building: false },
}));
vi.mock('$lib/server/auth', () => ({ guard: { check: guardCheck }, isRevoked: { warm } }));
vi.mock('$app/environment', () => ({
  get building() {
    return appEnv.building;
  },
}));
const { accessFor } = vi.hoisted(() => ({
  accessFor: vi.fn(async (..._: unknown[]) => 'closed' as 'allow' | 'closed'),
}));
vi.mock('$lib/server/access', () => ({ accessFor }));
vi.mock('$lib/server/db', () => ({ db: {} }));
const { getStanding } = vi.hoisted(() => ({
  getStanding: vi.fn(async (..._: unknown[]) => ({ banned: false, muted: false })),
}));
vi.mock('$lib/server/standing', () => ({ getStanding }));
const { getSysRedis, getCacheRedis, readinessCheck, readinessProvide } = vi.hoisted(() => ({
  getSysRedis: vi.fn(),
  getCacheRedis: vi.fn(),
  readinessCheck: vi.fn(() => new Promise<boolean>(() => {})),
  readinessProvide: vi.fn(),
}));
vi.mock('$lib/server/redis', () => ({ getSysRedis, getCacheRedis }));
vi.mock('$lib/server/readiness', () => ({
  CSAM_REPORT_LISTING_GATE: 'csam-report-listing',
  readiness: { check: readinessCheck, provide: readinessProvide },
}));

const { handle, init } = await import('../hooks.server');

const page = (url: URL) => new Request(url, { headers: { 'sec-fetch-mode': 'navigate' } });

// `routeId` is SvelteKit's `event.route.id`: the path stands in for a real route, null is a URL no route answers.
async function run(path = '/', routeId: string | null = path.split('?')[0]) {
  const url = new URL(`https://knights.civitai.com${path}`);
  const resolve = vi.fn(async () => new Response('game', { status: 200 }));
  const locals: Record<string, unknown> = {};
  const response = await (handle as unknown as (arg: unknown) => Promise<Response>)({
    event: { url, request: page(url), locals, route: { id: routeId } },
    resolve,
  });
  return { response, resolve, locals };
}

const signedIn = (user: object) => ({ status: 'ok', user, setCookies: [] });

beforeEach(() => {
  guardCheck.mockReset();
  accessFor.mockReset().mockResolvedValue('closed');
  getStanding.mockReset().mockResolvedValue({ banned: false, muted: false });
  for (const m of [warm, getSysRedis, getCacheRedis, readinessCheck, readinessProvide])
    m.mockClear();
});

describe('knights access gate', () => {
  it('shows an anonymous visitor the welcome page at /', async () => {
    guardCheck.mockResolvedValue({ status: 'login', redirect: 'https://auth.civitai.com/login' });
    const { response, resolve } = await run();
    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalled();
  });

  // civitai/civitai#10695: an elevated session whose revocation read failed gets a 503, not a sign-in.
  it('answers 503 to an unconfirmed elevated session, with no redirect and no cookie change', async () => {
    guardCheck.mockResolvedValue({ status: 'unavailable' });
    const { response, resolve } = await run('/');
    expect(response.status).toBe(503);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('lets a user through when the access decision allows them', async () => {
    accessFor.mockResolvedValue('allow');
    guardCheck.mockResolvedValue(signedIn({ id: 1, isModerator: true }));
    const { response, resolve } = await run();
    expect(resolve).toHaveBeenCalled();
    expect(await response.text()).toBe('game');
  });

  it('keeps the session token that signed the user in, for the Inquisitor to exchange', async () => {
    accessFor.mockResolvedValue('allow');
    guardCheck.mockResolvedValue({
      ...signedIn({ id: 1, isModerator: true }),
      sessionToken: 'guard-session',
    });
    const { locals } = await run('/play');
    expect(locals.sessionToken).toBe('guard-session');
  });

  it('shows everyone else the not-open-yet page', async () => {
    guardCheck.mockResolvedValue(signedIn({ id: 7 }));
    const { response, resolve } = await run();
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('not yet open');
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each(['/api/jobs/tick', '/api/jobs/partitions'])(
    'lets the job route %s skip the user guard',
    async (path) => {
      const { resolve } = await run(path);
      expect(resolve).toHaveBeenCalled();
      expect(guardCheck).not.toHaveBeenCalled();
    }
  );

  it.each(['/api/jobs/', '/api/jobs/other', '/api/jobs/tick/extra', '/api/jobs/tick/'])(
    'still guards %s: only the two job routes are exempt',
    async (path) => {
      guardCheck.mockResolvedValue({ status: 'login', redirect: 'https://auth.civitai.com/login' });
      const { response, resolve } = await run(path);
      expect(guardCheck).toHaveBeenCalled();
      expect(response.status).toBe(302);
      expect(resolve).not.toHaveBeenCalled();
    }
  );

  it('answers the /healthz probe without a session, access or standing lookup', async () => {
    guardCheck.mockResolvedValue({ status: 'login', redirect: 'https://auth.civitai.com/login' });
    const { response, resolve } = await run('/healthz');
    expect(resolve).toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(guardCheck).not.toHaveBeenCalled();
    expect(accessFor).not.toHaveBeenCalled();
    expect(getStanding).not.toHaveBeenCalled();
  });

  it('answers the /readyz probe without a session, revocation, access or standing lookup', async () => {
    guardCheck.mockResolvedValue({ status: 'login', redirect: 'https://auth.civitai.com/login' });
    const { response, resolve } = await run('/readyz');
    expect(resolve).toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(guardCheck).not.toHaveBeenCalled();
    expect(accessFor).not.toHaveBeenCalled();
    expect(getStanding).not.toHaveBeenCalled();
  });

  it.each(['/healthzx', '/healthz/x', '/healthz/', '/api/healthz', '/readyz/', '/readyz/x'])(
    'still guards %s: only the probe paths themselves are exempt',
    async (path) => {
      guardCheck.mockResolvedValue({ status: 'login', redirect: 'https://auth.civitai.com/login' });
      const { response, resolve } = await run(path);
      expect(guardCheck).toHaveBeenCalled();
      expect(response.status).toBe(302);
      expect(resolve).not.toHaveBeenCalled();
    }
  );

  it('server init opens both Redis clients and starts readiness without waiting on either', async () => {
    // readinessCheck never settles: init must still finish.
    await (init as unknown as () => Promise<void>)();
    expect(getSysRedis).toHaveBeenCalledTimes(1);
    expect(getCacheRedis).toHaveBeenCalledTimes(1);
    expect(readinessCheck).toHaveBeenCalledTimes(1);
    // The listing gate is supplied before the first check, or readiness never passes.
    expect(readinessProvide).toHaveBeenCalledWith('csam-report-listing', expect.any(Function));
    expect(readinessProvide.mock.invocationCallOrder[0]).toBeLessThan(
      readinessCheck.mock.invocationCallOrder[0]
    );
  });

  it('server init does not finish until the session store is connected', async () => {
    let finish!: () => void;
    warm.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve('ready' as const)))
    );
    let settled = false;
    const booting = (init as unknown as () => Promise<void>)().then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0));
    expect(warm).toHaveBeenCalledOnce();
    // Readiness starts while the store is still connecting.
    expect(readinessCheck).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    finish();
    await booting;
    expect(settled).toBe(true);
  });

  it('server init does not touch the session store while building', async () => {
    appEnv.building = true;
    try {
      await (init as unknown as () => Promise<void>)();
    } finally {
      appEnv.building = false;
    }
    expect(warm).not.toHaveBeenCalled();
  });

  it('server init survives a Redis client that cannot be built, and still opens the other', async () => {
    getSysRedis.mockReset().mockImplementationOnce(() => {
      throw Object.assign(new TypeError('Invalid URL'), {
        code: 'ERR_INVALID_URL',
        input: 'redis://user:hunter2@node-1:6379',
      });
    });
    getCacheRedis.mockReset();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect((init as unknown as () => Promise<void>)()).resolves.toBeUndefined();
    expect(getCacheRedis).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('[knights] redis-init-failed (sys)', {
      error: 'TypeError',
      code: 'ERR_INVALID_URL',
    });
    error.mockRestore();
  });

  it('serves the sign-in routes without a session', async () => {
    const { resolve } = await run('/api/auth/callback');
    expect(resolve).toHaveBeenCalled();
    expect(guardCheck).not.toHaveBeenCalled();
  });

  it('serves robots.txt to a crawler without a session', async () => {
    const { resolve } = await run('/robots.txt');
    expect(resolve).toHaveBeenCalled();
    expect(guardCheck).not.toHaveBeenCalled();
  });
});

describe('welcome screen', () => {
  const login = { status: 'login', redirect: 'https://auth.civitai.com/login?returnUrl=x' };

  it('sends a signed-out page load to the welcome page with the page it wanted', async () => {
    guardCheck.mockResolvedValue(login);
    const { response, resolve } = await run('/play');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/?next=%2Fplay');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('serves the 404 for a signed-out page load no route answers, instead of a sign-in detour', async () => {
    guardCheck.mockResolvedValue(login);
    const { response, resolve } = await run('/no-such-page', null);
    expect(resolve).toHaveBeenCalled();
    expect(response.status).toBe(200);
  });

  it('keeps an unknown API path on the hub redirect', async () => {
    guardCheck.mockResolvedValue(login);
    const { response } = await run('/api/nothing-here', null);
    expect(response.headers.get('location')).toBe(login.redirect);
  });

  it('keeps an API request on the hub redirect', async () => {
    guardCheck.mockResolvedValue(login);
    const { response } = await run('/api/anything');
    expect(response.headers.get('location')).toBe(login.redirect);
  });

  it('renders the welcome page for a signed-out visitor, with the sign-in URL for the page they wanted', async () => {
    guardCheck.mockResolvedValue(login);
    const url = new URL('https://knights.civitai.com/?next=%2F%2Fevil.com');
    const locals: Record<string, unknown> = {};
    const resolve = vi.fn(async () => new Response('welcome'));
    await (handle as unknown as (arg: unknown) => Promise<Response>)({
      event: { url, request: page(url), locals, route: { id: null } },
      resolve,
    });
    expect(resolve).toHaveBeenCalled();
    expect(locals.signInUrl).toBe(login.redirect);
    expect(guardCheck.mock.calls[0][1]).toBe('https://knights.civitai.com/');
  });

  it('asks the hub to return to the sanitised next page', async () => {
    guardCheck.mockResolvedValue(login);
    const url = new URL('https://knights.civitai.com/?next=%2Fplay%3Fa%3D1');
    await (handle as unknown as (arg: unknown) => Promise<Response>)({
      event: { url, request: page(url), locals: {}, route: { id: null } },
      resolve: vi.fn(async () => new Response('')),
    });
    expect(guardCheck.mock.calls[0][1]).toBe('https://knights.civitai.com/play?a=1');
  });

  it('runs the access gate for a signed-in user at /, so the page can send them home', async () => {
    accessFor.mockResolvedValue('allow');
    guardCheck.mockResolvedValue(signedIn({ id: 1 }));
    const locals: Record<string, unknown> = {};
    const url = new URL('https://knights.civitai.com/');
    const resolve = vi.fn(async () => new Response('home'));
    await (handle as unknown as (arg: unknown) => Promise<Response>)({
      event: { url, request: page(url), locals, route: { id: null } },
      resolve,
    });
    expect(accessFor).toHaveBeenCalled();
    expect(locals.user).toEqual({ id: 1 });
    expect(locals.signInUrl).toBeUndefined();
    expect(resolve).toHaveBeenCalled();
  });

  it('shows a signed-in user the rollout is closed to the not-open-yet page at /, not the welcome page', async () => {
    accessFor.mockResolvedValue('closed');
    guardCheck.mockResolvedValue(signedIn({ id: 7 }));
    const { response, resolve } = await run('/');
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('not yet open');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('shuts a banned signed-in user out of / with the closed page', async () => {
    accessFor.mockResolvedValue('allow');
    getStanding.mockResolvedValue({ banned: true, muted: false });
    guardCheck.mockResolvedValue(signedIn({ id: 7, username: 'sir' }));
    const { response, resolve } = await run('/');
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Your account can't enter the Order.");
    expect(resolve).not.toHaveBeenCalled();
  });

  it('renders the welcome page with the re-auth URL as its sign-in link when the session needs re-auth at /', async () => {
    guardCheck.mockResolvedValue({ status: 'reauth', authorize: 'https://auth.civitai.com/x' });
    const url = new URL('https://knights.civitai.com/');
    const locals: Record<string, unknown> = {};
    const resolve = vi.fn(async () => new Response('welcome'));
    const response = await (handle as unknown as (arg: unknown) => Promise<Response>)({
      event: { url, request: page(url), locals, route: { id: null } },
      resolve,
    });
    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalled();
    expect(locals.signInUrl).toBe('https://auth.civitai.com/x');
    expect(locals.user).toBeUndefined();
    expect(accessFor).not.toHaveBeenCalled();
  });
});

describe('banned and muted accounts', () => {
  beforeEach(() => accessFor.mockResolvedValue('allow'));

  it.each(['/play', '/shop', '/judgments', '/ranks', '/rules', '/', '/api/anything'])(
    'shuts a banned user out of %s with the closed page',
    async (path) => {
      getStanding.mockResolvedValue({ banned: true, muted: false });
      guardCheck.mockResolvedValue(signedIn({ id: 7, username: 'sir' }));
      const { response, resolve } = await run(path);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("Your account can't enter the Order.");
      expect(resolve).not.toHaveBeenCalled();
      expect(getStanding).toHaveBeenCalledWith(expect.anything(), 7);
    }
  );

  it('keeps a banned moderator out too', async () => {
    getStanding.mockResolvedValue({ banned: true, muted: false });
    guardCheck.mockResolvedValue(signedIn({ id: 7, isModerator: true }));
    const { response, resolve } = await run('/play');
    expect(response.status).toBe(403);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('lets a muted user in: muting only stops judging', async () => {
    getStanding.mockResolvedValue({ banned: false, muted: true });
    guardCheck.mockResolvedValue(signedIn({ id: 7 }));
    const { resolve } = await run('/play');
    expect(resolve).toHaveBeenCalled();
  });

  it('lets a user in good standing through', async () => {
    guardCheck.mockResolvedValue(signedIn({ id: 7 }));
    const { resolve } = await run('/shop');
    expect(resolve).toHaveBeenCalled();
  });

  it('does not look the user up on a job route', async () => {
    await run('/api/jobs/tick');
    expect(getStanding).not.toHaveBeenCalled();
  });

  it('does not look up a user the rollout already closed out', async () => {
    accessFor.mockResolvedValue('closed');
    guardCheck.mockResolvedValue(signedIn({ id: 7 }));
    const { response } = await run('/play');
    expect(await response.text()).toContain('not yet open');
    expect(getStanding).not.toHaveBeenCalled();
  });
});

describe('knights: following the hub to another account', () => {
  const follow = {
    status: 'follow',
    user: { id: 7 },
    redirect: 'https://knights.civitai.com/api/auth/authorize?returnUrl=%2F&follow=1',
    setCookies: ['__Host-civ-ptr-seen=22:1; Path=/'],
  };

  it.each([
    ['the welcome page', '/', '/'],
    ['a URL no route answers', '/nowhere', null],
    ['a game page', '/play', '/play'],
  ])('redirects %s to the follow rather than showing it signed out', async (_, path, routeId) => {
    guardCheck.mockResolvedValue(follow);
    const { response, resolve } = await run(path, routeId);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(follow.redirect);
    expect(response.headers.getSetCookie()).toEqual(follow.setCookies);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("a page load by an account that can't use Knights gets the wrong-account page", async () => {
    guardCheck.mockResolvedValue({ status: 'forbidden', user: { id: 7, username: 'someone' } });
    const { response } = await run('/play');
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("<h1>someone can't use Knights of New Order</h1>");
  });
});
