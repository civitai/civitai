import { describe, it, expect, vi, beforeEach } from 'vitest';

// The pending record is the ONLY thing standing in for a session on the hop from the login callback to
// /api/auth/oauth/authorize, so its two guards are load-bearing: it is consumed exactly once, and it only
// authorizes the redirect_uri it was minted for. Both are asserted here directly against a fake redis.

const store = new Map<string, string>();
const sys = {
  set: vi.fn(async (key: string, value: string) => void store.set(key, value)),
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  del: vi.fn(async (key: string) => void store.delete(key)),
};
const getSysRedis = vi.fn((): typeof sys | null => sys);
// The claim script is compare-and-swap: replace the key with the spent marker (args[1]) only if it still
// holds the value this caller read (args[0]).
const evalSys = vi.fn(async (_script: string, keys: string[], args: string[]) => {
  if (!getSysRedis()) return null;
  if (store.get(keys[0]) !== args[0]) return 0;
  store.set(keys[0], args[1]);
  return 1;
});

vi.mock('../../redis', () => ({
  getSysRedis: () => getSysRedis(),
  evalSys: (script: string, keys: string[], args: string[]) => evalSys(script, keys, args),
}));

import { consumePendingAuthz, issuePendingAuthz, resolveAuthorizingUser } from '../pending-authz';
import type { Cookies } from '@sveltejs/kit';

const RED_DOMAIN = 'civitai.red';
const RED_CALLBACK = 'https://civitai.red/api/auth/callback';
const MATCHED_200 = { status: 'matched', userId: 200 };
// The account a resolution yields, or why it yields none.
const who = <U extends { id: number }>(
  r: { status: 'user'; user: U } | { status: 'signed_out' } | { status: 'refused' }
) => (r.status === 'user' ? r.user.id : r.status);
const NONE = { status: 'none' };

function makeCookies(): Cookies & { _store: Map<string, string> } {
  const jar = new Map<string, string>();
  return {
    _store: jar,
    set: vi.fn((name: string, value: string) => void jar.set(name, value)),
    get: (name: string) => jar.get(name),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    delete: vi.fn((name: string) => void jar.delete(name)),
    serialize: (name: string, value: string) => `${name}=${value}`,
  };
}

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  getSysRedis.mockReturnValue(sys);
});

describe('issue → consume', () => {
  it('returns the user for a redirect_uri on the domain it was minted for', async () => {
    const cookies = makeCookies();
    expect(await issuePendingAuthz(cookies, 200, RED_DOMAIN)).toBe(true);

    expect(await consumePendingAuthz(cookies, RED_CALLBACK)).toEqual(MATCHED_200);
  });

  it('is SINGLE USE — a replay of the same cookie is refused', async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);
    // Capture the name BEFORE consuming empties the jar. Reading it after and defaulting to a literal
    // `civ-pending` would silently re-present under a name the code never reads whenever isSecureCookie() is
    // true (NEXT_PUBLIC_BASE_URL / AUTH_JWT_ISSUER set to an https url in a shell or CI), and the replay
    // would then "pass" for the wrong reason.
    const [[name, id]] = [...cookies._store.entries()];

    expect(await consumePendingAuthz(cookies, RED_CALLBACK)).toEqual(MATCHED_200);

    // Re-present the same id, as a back-button would.
    cookies._store.set(name, id);
    expect(await consumePendingAuthz(cookies, RED_CALLBACK)).toEqual({ status: 'refused' });
  });

  it('refuses a redirect_uri on a DIFFERENT registrable domain than it was minted for', async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);

    expect(await consumePendingAuthz(cookies, 'https://civitai.com/api/auth/callback')).toEqual(
      NONE
    );
  });

  it('refuses when the authorization names no redirect_uri', async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);

    expect(await consumePendingAuthz(cookies, undefined)).toEqual(NONE);
  });

  it('LEAVES the record on a mismatch, so a concurrent authorize cannot burn it', async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);

    await consumePendingAuthz(cookies, 'https://civitai.com/api/auth/callback');

    expect(cookies.delete).not.toHaveBeenCalled();
    expect(cookies._store.size).toBe(1); // cookie still set
    expect(store.size).toBe(1); // record still in redis
    // ...and the flow it belongs to still works.
    expect(await consumePendingAuthz(cookies, RED_CALLBACK)).toEqual(MATCHED_200);
  });

  it("drops an earlier attempt's cookie when a later sign-in cannot store its own", async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);
    sys.set.mockRejectedValueOnce(new Error('connection reset'));

    // This sign-in (as 300) falls back to the session cookie; 200's record must not outrank it.
    expect(await issuePendingAuthz(cookies, 300, RED_DOMAIN)).toBe(false);
    expect(cookies._store.size).toBe(0);
  });

  it('stores nothing and reports failure when redis is unavailable', async () => {
    getSysRedis.mockReturnValue(null);
    const cookies = makeCookies();

    expect(await issuePendingAuthz(cookies, 200, RED_DOMAIN)).toBe(false);
    expect(cookies._store.size).toBe(0); // no cookie without a record behind it
  });

  it('returns nothing when the request carries no pending cookie', async () => {
    expect(await consumePendingAuthz(makeCookies(), RED_CALLBACK)).toEqual(NONE);
    expect(sys.get).not.toHaveBeenCalled();
  });
});

// The counters are the ONLY signal that this mechanism is live in prod: every failure mode falls back to
// writing the hub session, so a broken deploy still logs people in and looks identical to a working one.
// An unasserted metric is decoration, so pin that each outcome actually moves its own counter.
describe('observability', () => {
  const read = async (name: string, outcome: string) => {
    const { register } = await import('../../metrics');
    const metric = await register.getSingleMetric(name)?.get();
    return metric?.values.find((v) => v.labels.outcome === outcome)?.value ?? 0;
  };
  const issued = () => read('hub_cross_domain_handoff_total', 'issued');
  const fellBack = () => read('hub_cross_domain_handoff_total', 'fell_back');
  const consumed = (outcome: string) => read('hub_cross_domain_handoff_consume_total', outcome);

  it('counts a stored record as issued, and a redis-less one as fell_back', async () => {
    const before = { issued: await issued(), fellBack: await fellBack() };

    await issuePendingAuthz(makeCookies(), 200, RED_DOMAIN);
    expect(await issued()).toBe(before.issued + 1);

    getSysRedis.mockReturnValue(null);
    await issuePendingAuthz(makeCookies(), 200, RED_DOMAIN);
    expect(await fellBack()).toBe(before.fellBack + 1);
  });

  it('counts each consume outcome under its own label', async () => {
    const before = {
      matched: await consumed('matched'),
      mismatch: await consumed('domain_mismatch'),
      absent: await consumed('absent'),
      spent: await consumed('spent'),
    };

    const a = makeCookies();
    await issuePendingAuthz(a, 200, RED_DOMAIN);
    await consumePendingAuthz(a, RED_CALLBACK);
    expect(await consumed('matched')).toBe(before.matched + 1);

    const b = makeCookies();
    await issuePendingAuthz(b, 200, RED_DOMAIN);
    await consumePendingAuthz(b, 'https://civitai.com/api/auth/callback');
    expect(await consumed('domain_mismatch')).toBe(before.mismatch + 1);

    const c = makeCookies();
    await issuePendingAuthz(c, 200, RED_DOMAIN);
    store.clear(); // record expired out from under the cookie
    await consumePendingAuthz(c, RED_CALLBACK);
    expect(await consumed('absent')).toBe(before.absent + 1);

    const d = makeCookies();
    await issuePendingAuthz(d, 200, RED_DOMAIN);
    const [[name, id]] = [...d._store.entries()];
    await consumePendingAuthz(d, RED_CALLBACK);
    d._store.set(name, id); // a repeat of the spent flow
    await consumePendingAuthz(d, RED_CALLBACK);
    expect(await consumed('spent')).toBe(before.spent + 1);
  });
});

// A request that carries the cookie is one where the user picked an account to sign in as. If the record
// behind it cannot be read, the session cookie is NOT an acceptable stand-in: it may hold a different account.
describe('store unavailable while the cookie is present', () => {
  const resolve = async (cookies: Cookies, sessionUser: number | undefined) =>
    who(
      await resolveAuthorizingUser({
        cookies,
        redirectUri: RED_CALLBACK,
        sessionUser: sessionUser === undefined ? undefined : { id: sessionUser },
        resolveUser: async (id) => ({ id }),
      })
    );

  it('refuses when the read throws, and keeps the cookie for after the store recovers', async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);
    sys.get.mockRejectedValueOnce(new Error('connection reset'));

    expect(await resolve(cookies, 100)).toBe('refused');
    expect(cookies._store.size).toBe(1);
    // An attempt once the store is back still completes the flow.
    expect(await resolve(cookies, 100)).toBe(200);
  });

  it('refuses when no store is configured', async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);
    getSysRedis.mockReturnValue(null);

    expect(await resolve(cookies, 100)).toBe('refused');
    expect(cookies._store.size).toBe(1);
  });

  it('still uses the session user when the request carries no cookie', async () => {
    getSysRedis.mockReturnValue(null);
    expect(await resolve(makeCookies(), 100)).toBe(100);
  });

  it('refuses when the claim throws, and keeps the cookie for after the store recovers', async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);
    evalSys.mockRejectedValueOnce(new Error('connection reset'));

    expect(await resolve(cookies, 100)).toBe('refused');
    expect(cookies._store.size).toBe(1);
    expect(await resolve(cookies, 100)).toBe(200);
  });

  it('counts a store failure under its own outcome', async () => {
    const { register } = await import('../../metrics');
    const read = async () =>
      (
        await register.getSingleMetric('hub_cross_domain_handoff_consume_total')?.get()
      )?.values.find((v) => v.labels.outcome === 'store_error')?.value ?? 0;
    const before = await read();

    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);
    sys.get.mockRejectedValueOnce(new Error('connection reset'));
    await resolve(cookies, 100);

    expect(await read()).toBe(before + 1);
  });
});

describe('concurrent consumes of one record', () => {
  it('hands the user to exactly one of them', async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);
    const [[name, id]] = [...cookies._store.entries()];
    const other = makeCookies();
    other._store.set(name, id);

    const consume = async (jar: Cookies) =>
      who(
        await resolveAuthorizingUser({
          cookies: jar,
          redirectUri: RED_CALLBACK,
          sessionUser: { id: 100 },
          resolveUser: async (id) => ({ id }),
        })
      );
    const results = await Promise.all([consume(cookies), consume(other)]);

    expect(results.filter((r) => r === 200)).toHaveLength(1);
    // The loser saw a record and lost it: it must not be handed the session's account either.
    expect(results).not.toContain(100);
  });
});

describe('a cookie whose record cannot yield an identity', () => {
  const resolve = async (cookies: Cookies, redirectUri = RED_CALLBACK) =>
    who(
      await resolveAuthorizingUser({
        cookies,
        redirectUri,
        sessionUser: { id: 100 },
        resolveUser: async (id) => ({ id }),
      })
    );
  const issue = async () => {
    const cookies = makeCookies();
    await issuePendingAuthz(cookies, 200, RED_DOMAIN);
    const [[name, id]] = [...cookies._store.entries()];
    const [recordKey] = [...store.keys()];
    return { cookies, name, id, recordKey };
  };

  it('refuses a replay after a successful claim instead of handing over the session user', async () => {
    const { cookies, name, id } = await issue();
    expect(await resolve(cookies)).toBe(200);

    // The browser has not dropped the cookie yet and repeats the authorization.
    cookies._store.set(name, id);
    expect(await resolve(cookies)).toBe('refused');
    expect(cookies._store.size).toBe(0);
  });

  it('refuses a record whose userId is not a number', async () => {
    const { cookies, recordKey } = await issue();
    store.set(recordKey, JSON.stringify({ userId: 'abc', domain: RED_DOMAIN }));

    expect(await consumePendingAuthz(cookies, RED_CALLBACK)).toEqual({ status: 'refused' });
  });

  it('leaves a spent marker for another domain alone and uses the session', async () => {
    const { cookies, recordKey } = await issue();
    const marker = JSON.stringify({ spent: true, domain: RED_DOMAIN });
    store.set(recordKey, marker);

    expect(await resolve(cookies, 'https://civitai.com/api/auth/callback')).toBe(100);
    expect(store.get(recordKey)).toBe(marker);
    expect(cookies._store.size).toBe(1);
  });
});
