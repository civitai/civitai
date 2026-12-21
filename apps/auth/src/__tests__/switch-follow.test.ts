import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSysRedis, type SysRedisFake } from '../test/sys-redis.fake';

// civitai.com switches account through the hub server-to-server and gets a one-time ticket back; the browser
// then visits /switch/follow on the hub, which moves the hub's own session to the same account and sends the
// browser back. Runs the real hooks, switch route, session registry and device records over an in-memory sys
// redis; only the signer, verifier, database and log sink are stand-ins.

const h = vi.hoisted(() => {
  process.env.AUTH_JWT_ISSUER = 'https://auth.civitai.com';
  process.env.AUTH_INTERNAL_TOKEN = 'internal-secret';
  return {
    sys: undefined as unknown as SysRedisFake,
    cache: undefined as unknown as SysRedisFake,
    cacheOn: true,
    tokens: new Map<string, Record<string, unknown>>(),
    users: new Map<number, Record<string, unknown>>(),
    logs: [] as Record<string, unknown>[],
  };
});

vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  maybeCreateSessionSigner: () => ({
    maxAge: 3600,
    mintSessionToken: async (payload: Record<string, unknown>, opts: { jti: string }) => {
      const token = fakeJwt({ ...payload, jti: opts.jti });
      h.tokens.set(token, { ...payload, jti: opts.jti });
      return token;
    },
  }),
}));
vi.mock('$lib/server/redis', () => ({
  getSysRedis: () => h.sys,
  getRedis: () => (h.cacheOn ? h.cache : null),
  evalSys: (script: string, keys: string[], args: string[]) =>
    h.sys.eval(script, { keys, arguments: args }),
}));
vi.mock('$lib/server/auth/verifier', async () => {
  const { sessions } = await import('$lib/server/auth/registry');
  const known = async (token: string) => h.tokens.get(token) ?? null;
  return {
    signatureVerifier: { verifyToken: known },
    verifier: {
      verifyToken: async (token: string) => {
        const claims = await known(token);
        return claims && !(await sessions.isRevoked(claims as never)) ? claims : null;
      },
    },
  };
});
vi.mock('$lib/server/axiom', () => ({
  logAxiomError: vi.fn(),
  logToAxiom: vi.fn(async (event: Record<string, unknown>) => void h.logs.push(event)),
}));
vi.mock('$lib/server/db/db', async () => ({
  db: (await import('../test/kysely-fake')).createKyselyFake({ User: [] }),
}));
vi.mock('$lib/server/auth/mod-activity', () => ({ trackImpersonation: vi.fn() }));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: async (id: number) => h.users.get(id) ?? { id },
}));

import type * as CivitaiAuth from '@civitai/auth';
import type { RequestHandler } from '@sveltejs/kit';
import { deviceCookieNameForSlot, sessionCookieNameForSlot } from '@civitai/auth';
import { REDIS_KEYS, REDIS_SYS_KEYS } from '@civitai/redis';
import { handle } from '../hooks.server';
import { POST as switchPost } from '../routes/api/auth/switch/+server';
import { POST as logoutPost } from '../routes/logout/+server';
import { sessions } from '$lib/server/auth/registry';

// Loaded lazily so a build without the route fails each case on its own rather than the whole file.
const followRoute = import.meta.glob<{ GET: RequestHandler }>('../routes/switch/follow/+server.ts');
async function followGet(event: never): Promise<Response> {
  const load = Object.values(followRoute)[0];
  if (!load) return new Response(null, { status: 404 });
  return (await load()).GET(event) as Promise<Response>;
}

function fakeJwt(claims: Record<string, unknown>) {
  return (
    ['{"alg":"none"}', JSON.stringify(claims)]
      .map((part) => Buffer.from(part).toString('base64url'))
      .join('.') + '.sig'
  );
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOST = () => sessionCookieNameForSlot('host');
const SHARED = () => sessionCookieNameForSlot('shared');
const HOST_DEVICE = () => deviceCookieNameForSlot('host');
const SHARED_DEVICE = () => deviceCookieNameForSlot('shared');
const FOLLOW_KEY = REDIS_KEYS.SESSION.SWITCH_FOLLOW;
const RETURN = 'https://civitai.com/models/1?tab=gallery';

const ACTIVE = 100;
const TARGET = 200;
const DEVICE = 'dev-1';
const FAMILY = 'fam-1';

type Jar = ReturnType<typeof jar>;
function jar(initial: Record<string, string>) {
  const values = new Map(Object.entries(initial));
  const sets: { name: string; value: string; opts: Record<string, unknown> }[] = [];
  return {
    values,
    sets,
    get: (name: string) => values.get(name),
    getAll: () => [...values].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string, opts: Record<string, unknown>) => {
      values.set(name, value);
      sets.push({ name, value, opts });
    },
    delete: (name: string) => void values.delete(name),
  };
}
// SvelteKit sends one Set-Cookie per name, path and domain: the last value set wins.
const lastSet = (cookies: Jar, name: string) =>
  cookies.sets.filter((s) => s.name === name && s.opts.domain === undefined).at(-1);

function session(claims: Record<string, unknown>) {
  const token = fakeJwt(claims);
  h.tokens.set(token, claims);
  return token;
}
const sessionOf = (userId: number, extra: Record<string, unknown> = {}) =>
  session({
    sub: String(userId),
    jti: `j-${userId}-${Math.random()}`,
    sid: FAMILY,
    iat0: Date.now() - 5 * DAY_MS,
    signedAt: Date.now() - HOUR_MS,
    ...extra,
  });

async function run(
  cookies: Jar,
  routeId: string,
  path: string,
  init: RequestInit,
  route: (event: never) => Promise<Response>
) {
  const url = new URL(`https://auth.civitai.com${path}`);
  const event = {
    url,
    route: { id: routeId },
    request: new Request(url, init),
    cookies,
    locals: {} as Record<string, unknown>,
    getClientAddress: () => '127.0.0.1',
  };
  const resolve = async (ev: never) => {
    try {
      return await route(ev);
    } catch (e) {
      const thrown = e as { status?: number };
      if (thrown.status) return new Response(null, { status: thrown.status });
      throw e;
    }
  };
  return handle({ event, resolve } as never) as Promise<Response>;
}

/** civitai.com's server-side switch, as its device client sends it. */
async function siteSwitch({
  host = 'civitai.com',
  follow = true,
  deviceId = DEVICE,
  token = sessionOf(ACTIVE),
}: { host?: string; follow?: boolean; deviceId?: string; token?: string } = {}) {
  const res = await run(
    jar({}),
    '/api/auth/switch',
    '/api/auth/switch',
    {
      method: 'POST',
      headers: { authorization: 'Bearer internal-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ userId: TARGET, token, deviceId, follow, host }),
    },
    switchPost as never
  );
  return {
    status: res.status,
    body: (await res.json().catch(() => ({}))) as Record<string, string>,
  };
}

async function mintTicket(opts?: Parameters<typeof siteSwitch>[0]): Promise<string> {
  const { body } = await siteSwitch(opts);
  return body.followTicket;
}

/** The browser's top-level visit to the hub, carrying the hub's own cookies. */
async function follow(cookies: Jar, ticket: string | undefined, returnUrl = RETURN) {
  const cookieHeader = [...cookies.values].map(([k, v]) => `${k}=${v}`).join('; ');
  const query = new URLSearchParams({ ...(ticket ? { t: ticket } : {}), returnUrl });
  return run(
    cookies,
    '/switch/follow',
    `/switch/follow?${query}`,
    {
      headers: {
        cookie: cookieHeader,
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'same-site',
        referer: 'https://civitai.com/',
      },
    },
    followGet
  );
}

const hubSessionUser = (cookies: Jar) => h.tokens.get(cookies.get(HOST()) ?? '')?.sub;
const outcomes = () => h.logs.filter((e) => e.name === 'switch-follow').map((e) => e.outcome);

beforeEach(async () => {
  h.sys ??= makeSysRedis();
  h.sys.reset();
  h.cache ??= makeSysRedis();
  h.cache.reset();
  h.cacheOn = true;
  h.tokens.clear();
  h.users.clear();
  h.logs.length = 0;
  process.env.AUTH_SESSION_COOKIE_MODE = 'host';
  const now = String(Date.now());
  await h.sys.hSet(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, String(ACTIVE), now);
  await h.sys.hSet(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, String(TARGET), now);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.AUTH_SESSION_COOKIE_MODE;
});

describe('the switch civitai.com makes server-to-server', () => {
  it('returns a one-time ticket for a civitai.com host, stored by its hash in the cache Redis for 60 s', async () => {
    const { status, body } = await siteSwitch();

    expect(status).toBe(200);
    expect(body.token).toEqual(expect.any(String));
    expect(body.followTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const key = `${FOLLOW_KEY}:${createHash('sha256')
      .update(body.followTicket)
      .digest('base64url')}`;
    expect(h.cache.strings.has(key)).toBe(true);
    expect(h.cache.ttls.get(key)).toBe(60);
    expect([...h.sys.strings.keys()].some((k) => k.includes('switch-follow'))).toBe(false);
    expect([...h.cache.strings.keys()].some((k) => k.includes(body.followTicket))).toBe(false);
    expect(JSON.parse(h.cache.strings.get(key)!)).toMatchObject({
      deviceId: DEVICE,
      userId: TARGET,
      familyId: FAMILY,
    });
  });

  it('gives no ticket for a civitai.red host', async () => {
    const { status, body } = await siteSwitch({ host: 'civitai.red' });
    expect(status).toBe(200);
    expect(body.followTicket).toBeUndefined();
  });

  it('gives no ticket, and still switches, without a ticket store', async () => {
    h.cacheOn = false;
    const { status, body } = await siteSwitch();
    expect(status).toBe(200);
    expect(body.followTicket).toBeUndefined();
  });

  it('gives no ticket unless asked to follow', async () => {
    expect((await siteSwitch({ follow: false })).body.followTicket).toBeUndefined();
  });

  it('gives no ticket to a browser calling with its own cookie', async () => {
    const cookies = jar({ [HOST()]: sessionOf(ACTIVE), [HOST_DEVICE()]: DEVICE });
    const res = await run(
      cookies,
      '/api/auth/switch',
      '/api/auth/switch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://auth.civitai.com' },
        body: JSON.stringify({ userId: TARGET, follow: true, host: 'civitai.com' }),
      },
      switchPost as never
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).followTicket).toBeUndefined();
  });

  it('still switches, without a ticket, when the ticket cannot be stored', async () => {
    const real = h.cache.eval.bind(h.cache);
    vi.spyOn(h.cache, 'eval').mockImplementation(async (script, opts) => {
      if (opts.keys[0]?.startsWith(FOLLOW_KEY)) throw new Error('store down');
      return real(script, opts);
    });

    const { status, body } = await siteSwitch();

    expect(status).toBe(200);
    expect(body.token).toEqual(expect.any(String));
    expect(body.followTicket).toBeUndefined();
  });
});

describe('GET /switch/follow', () => {
  const hubBrowser = (extra: Record<string, string> = {}, claims: Record<string, unknown> = {}) =>
    jar({ [HOST()]: sessionOf(ACTIVE, claims), [HOST_DEVICE()]: DEVICE, ...extra });

  it('moves the hub session to the account civitai.com switched to and sends the browser back', async () => {
    const cookies = hubBrowser();
    const ticket = await mintTicket();

    const res = await follow(cookies, ticket);

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(RETURN);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(hubSessionUser(cookies)).toBe(String(TARGET));
    const minted = h.tokens.get(cookies.get(HOST())!)!;
    expect(minted.sid).toBe(FAMILY);
    expect(minted.impersonatedBy).toBeUndefined();
    expect(outcomes()).toEqual(['followed']);
  });

  it("the route's session cookie is the last one set, even when the hooks re-sign the old session", async () => {
    const cookies = hubBrowser({}, { signedAt: Date.now() - 2 * DAY_MS });
    const ticket = await mintTicket();

    await follow(cookies, ticket);

    const writes = cookies.sets.filter((s) => s.name === HOST());
    expect(writes.length).toBeGreaterThanOrEqual(2); // the hooks' re-sign, then the follow
    expect(h.tokens.get(lastSet(cookies, HOST())!.value)?.sub).toBe(String(TARGET));
  });

  it('is single use', async () => {
    const ticket = await mintTicket();
    await follow(hubBrowser(), ticket);

    const again = hubBrowser();
    const res = await follow(again, ticket);

    expect(res.status).toBe(303);
    expect(hubSessionUser(again)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['followed', 'no-ticket']);
  });

  it('expires after 60 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const ticket = await mintTicket();
    vi.setSystemTime(Date.now() + 61_000);

    const cookies = hubBrowser();
    await follow(cookies, ticket);

    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['no-ticket']);
  });

  it('refuses when the ticket store cannot be read', async () => {
    const ticket = await mintTicket();
    const real = h.cache.eval.bind(h.cache);
    vi.spyOn(h.cache, 'eval').mockImplementation(async (script, opts) => {
      if (opts.keys[0]?.startsWith(FOLLOW_KEY)) throw new Error('store down');
      return real(script, opts);
    });
    const cookies = hubBrowser();

    const res = await follow(cookies, ticket);

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(RETURN);
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['store-error']);
  });

  it('refuses, and still sends the browser back, when the ticket was evicted', async () => {
    const ticket = await mintTicket();
    h.cache.reset();
    const cookies = hubBrowser();

    const res = await follow(cookies, ticket);

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(RETURN);
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['no-ticket']);
  });

  it('refuses when there is no ticket store', async () => {
    const ticket = await mintTicket();
    h.cacheOn = false;
    const cookies = hubBrowser();

    const res = await follow(cookies, ticket);

    expect(res.status).toBe(303);
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['store-error']);
  });

  it('follows on another device id when the hub session is in the same family', async () => {
    const cookies = hubBrowser({ [HOST_DEVICE()]: 'dev-other' });
    await follow(cookies, await mintTicket());
    expect(hubSessionUser(cookies)).toBe(String(TARGET));
  });

  it('follows in another family when the device id matches', async () => {
    const cookies = hubBrowser({}, { sid: 'fam-other' });
    await follow(cookies, await mintTicket());
    expect(hubSessionUser(cookies)).toBe(String(TARGET));
  });

  it('refuses a ticket from another device and another family', async () => {
    const cookies = hubBrowser({ [HOST_DEVICE()]: 'dev-other' }, { sid: 'fam-other' });
    await follow(cookies, await mintTicket());
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['not-bound']);
  });

  it('refuses when the hub has no device id of its own and the family differs', async () => {
    const cookies = jar({ [HOST()]: sessionOf(ACTIVE, { sid: 'fam-other' }) });
    await follow(cookies, await mintTicket());
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['not-bound']);
  });

  it('does not take the device id from the shared slot', async () => {
    const cookies = jar({
      [HOST()]: sessionOf(ACTIVE, { sid: 'fam-other' }),
      [SHARED_DEVICE()]: DEVICE,
    });
    await follow(cookies, await mintTicket());
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['not-bound']);
  });

  it('refuses a hub session the hooks moved over from the shared slot on this request', async () => {
    const cookies = jar({ [SHARED()]: sessionOf(ACTIVE), [SHARED_DEVICE()]: DEVICE });
    await follow(cookies, await mintTicket());
    expect(hubSessionUser(cookies)).not.toBe(String(TARGET));
    expect(outcomes()).toEqual(['not-host-session']);
  });

  it('refuses without a hub session, and signs nobody in', async () => {
    const cookies = jar({ [HOST_DEVICE()]: DEVICE });
    const res = await follow(cookies, await mintTicket());
    expect(res.status).toBe(303);
    expect(cookies.get(HOST())).toBeUndefined();
    expect(outcomes()).toEqual(['no-session']);
  });

  it('changes nothing when the hub is already on that account', async () => {
    const cookies = jar({ [HOST()]: sessionOf(TARGET), [HOST_DEVICE()]: DEVICE });
    const before = cookies.get(HOST());
    const res = await follow(cookies, await mintTicket());
    expect(res.status).toBe(303);
    expect(cookies.get(HOST())).toBe(before);
    expect(outcomes()).toEqual(['same-account']);
  });

  it('refuses a target banned since the ticket was issued', async () => {
    const ticket = await mintTicket();
    h.users.set(TARGET, { id: TARGET, bannedAt: new Date() });
    const cookies = hubBrowser();
    await follow(cookies, ticket);
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['inactive']);
  });

  it('refuses a target signed out everywhere since the ticket was issued', async () => {
    const ticket = await mintTicket();
    await h.sys.set(`${REDIS_SYS_KEYS.SESSION.USER_CUT}:${TARGET}`, String(Date.now() + 1));
    const cookies = hubBrowser();
    await follow(cookies, ticket);
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['signed-out']);
  });

  it("refuses when civitai.com's new session has since been ended", async () => {
    const { body } = await siteSwitch();
    const parent = h.tokens.get(body.token)!;
    await sessions.invalidateToken(String(parent.jti), TARGET);
    const cookies = hubBrowser();
    await follow(cookies, body.followTicket);
    expect(hubSessionUser(cookies)).toBe(String(ACTIVE));
    expect(outcomes()).toEqual(['parent-revoked']);
  });

  it('ends a view-as on the hub and switches out of it', async () => {
    const MODERATOR = 50;
    const viewAs = {
      sub: '300',
      jti: 'imp-j',
      sid: 'fam-imp',
      iat0: Date.now() - DAY_MS,
      signedAt: Date.now() - HOUR_MS,
      impersonatedBy: MODERATOR,
      impExp: Date.now() + HOUR_MS,
    };
    const cookies = jar({ [HOST()]: session(viewAs), [HOST_DEVICE()]: DEVICE });

    await follow(cookies, await mintTicket());

    const minted = h.tokens.get(cookies.get(HOST())!)!;
    expect(minted.sub).toBe(String(TARGET));
    expect(minted.impersonatedBy).toBeUndefined();
    expect(await sessions.isRevoked(viewAs as never)).toBe(true);
  });

  it('does not follow a view-as on the family alone', async () => {
    const viewAs = session({
      sub: '300',
      jti: 'imp-j2',
      sid: FAMILY,
      signedAt: Date.now() - HOUR_MS,
      impersonatedBy: 50,
      impExp: Date.now() + HOUR_MS,
    });
    const cookies = jar({ [HOST()]: viewAs, [HOST_DEVICE()]: 'dev-other' });

    await follow(cookies, await mintTicket());

    expect(cookies.get(HOST())).toBe(viewAs);
    expect(outcomes()).toEqual(['not-bound']);
  });

  it.each([
    ['another site', 'https://other.example/models/1'],
    ['civitai.red', 'https://civitai.red/models/1'],
    ['a civitai.com subdomain', 'https://other.civitai.com/models/1'],
    ['plain http', 'http://civitai.com/models/1'],
    ['a protocol-relative path', 'https://civitai.com//other.example/x'],
  ])('sends a return url on %s to the civitai.com home page', async (_label, returnUrl) => {
    const res = await follow(hubBrowser(), await mintTicket(), returnUrl);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://civitai.com/');
  });

  it('a refusal still sends the browser back', async () => {
    const res = await follow(hubBrowser(), undefined);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(RETURN);
    expect(outcomes()).toEqual(['no-ticket']);
  });
});

describe("the browser's active pointer", () => {
  const pointer = () => h.sys.strings.get(`${REDIS_SYS_KEYS.DEVICE.ACTIVE}:${DEVICE}`);
  const hubBrowser = () => jar({ [HOST()]: sessionOf(ACTIVE), [HOST_DEVICE()]: DEVICE });

  it("is not moved by civitai.com's server-to-server switch, whose hub cookie never reaches the browser", async () => {
    expect((await siteSwitch()).status).toBe(200);
    expect(pointer()).toBeUndefined();
  });

  it('points at the account the hub follows civitai.com to', async () => {
    const cookies = hubBrowser();
    await follow(cookies, await mintTicket());
    expect(hubSessionUser(cookies)).toBe(String(TARGET));
    expect(pointer()?.split(':')[0]).toBe(String(TARGET));
  });

  it('points at the account a browser switches the hub to directly', async () => {
    const cookies = hubBrowser();
    const res = await run(
      cookies,
      '/api/auth/switch',
      '/api/auth/switch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://auth.civitai.com' },
        body: JSON.stringify({ userId: TARGET }),
      },
      switchPost as never
    );
    expect(res.status).toBe(200);
    expect(pointer()?.split(':')[0]).toBe(String(TARGET));
  });

  it("is dropped at sign-out, even when the browser's device record doesn't hold the session's family", async () => {
    await h.sys.set(`${REDIS_SYS_KEYS.DEVICE.ACTIVE}:${DEVICE}`, `${ACTIVE}:1`);
    const cookies = hubBrowser();
    const cookieHeader = [...cookies.values].map(([k, v]) => `${k}=${v}`).join('; ');
    await run(
      cookies,
      '/logout',
      '/logout',
      { method: 'POST', headers: { origin: 'https://auth.civitai.com', cookie: cookieHeader } },
      logoutPost as never
    );
    expect(pointer()).toBeUndefined();
  });
});
