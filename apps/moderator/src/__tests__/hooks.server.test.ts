import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CREDENTIAL ATTRIBUTION AT THE INGRESS.
 *
 * `hooks.server.ts` is the only place a verified inbound service credential is turned into request
 * state, so it is the only place that can record WHICH credential class authenticated. That record is
 * the runtime signal the WEBHOOK_TOKEN removal is graded on (see the header of
 * `$lib/server/webhook-endpoint`), which makes these behavioural guards, not logging cosmetics:
 *
 *   - EVERY ACCEPTED class emits. A single-class emitter would make a zero unfalsifiable. Also pinned:
 *     the retired class emits NOTHING, which is what lets its count reach zero.
 *   - The record carries NOTHING derived from the token's bytes. 🔴 Driven with the ACCEPTED secret:
 *     driven with the retired one it would inspect an EMPTY array and pass vacuously.
 *   - `locals.tokenClient` is `'webhook'` for MOD_INBOUND_TOKEN, `'cases'` for MOD_CASES_TOKEN, and
 *     UNSET for a refused credential. Call sites compare that field strictly, so a wrong value 401s
 *     token-authenticated requests with no type error.
 *   - A refused credential records nothing.
 *   - A logging fault never becomes a failed request.
 *
 * Three modules are replaced at load. Each is named with why, because a wholesale module mock is how a
 * suite goes green against a module that has since grown an export it needs:
 *   `$lib/server/page-access` — transitively imports `$lib/server/db`, which demands DATABASE_URL and
 *     DATABASE_REPLICA_URL at MODULE SCOPE. The moderator vitest config withholds the replica URL on
 *     purpose, so importing the hook for real throws before any test runs. Only `loadPageAccessGrants`
 *     is reachable from the hook.
 *   `$lib/server/auth` — its `guard` opens a session client at module scope and would make a network
 *     call on the session path. Only `guard.check` is reachable from the hook.
 *   `$lib/server/axiom` — the surface under assertion. Both exports the hook imports are replaced.
 *
 * `$lib/server/webhook-endpoint` is deliberately NOT mocked: the credential the record carries comes
 * from the real comparison against real env values, so these tests fail if attribution is wired to a
 * constant.
 */

type Emitted = Record<string, unknown>;

// The parameter types are declared rather than inferred: `vi.fn(async () => …)` infers an EMPTY
// argument tuple, so `mock.calls[n][0]` is then `undefined` at the type level and every assertion on
// the emitted record silently reads nothing.
const { loadPageAccessGrants, guardCheck, logToAxiom, logAxiomError } = vi.hoisted(() => ({
  loadPageAccessGrants: vi.fn(async () => ({})),
  guardCheck: vi.fn(async (_cookieHeader: string, _returnUrl: string) => ({} as unknown)),
  logToAxiom: vi.fn(async (_data: Emitted, _datastream?: string) => undefined as unknown),
  logAxiomError: vi.fn(async (_error: unknown, _extra?: Emitted) => undefined as unknown),
}));

vi.mock('$lib/server/page-access', () => ({ loadPageAccessGrants }));
vi.mock('$lib/server/auth', () => ({ guard: { check: guardCheck } }));
vi.mock('$app/environment', () => ({ building: false, dev: false }));
vi.mock('$lib/server/axiom', () => ({
  logToAxiom,
  logAxiomError,
  safeError: (e: unknown) => ({ e }),
}));

const { handle, CREDENTIAL_ATTRIBUTION_EVENT } = await import('../hooks.server');

/**
 * Fixture values, chosen pairwise distinct and distinct from every constant an assertion below names —
 * neither secret spells a credential class, the path is not `/api/`, the method is not the `GET` a
 * bare `new Request()` would default to (and is one the path's scope accepts), and the user-agent is not a substring of anything else. A
 * fixture that can only ever produce the value an assertion hardcodes cannot see a hardcode mutant.
 */
const INBOUND_SECRET = 'sk-inbound-9f31c2';
const LEGACY_SECRET = 'sk-legacy-4a70de';
const CASES_SECRET = 'sk-cases-77b0e1';
const PATH = '/api/mod/abuse-report';
const METHOD = 'POST';
const USER_AGENT = 'civitai-web/2026.08 (delegated-moderation)';

function eventFor(options: {
  query?: string;
  authorization?: string;
  path?: string;
  method?: string;
}) {
  const url = new URL(`https://moderator.civitai.com${options.path ?? PATH}`);
  if (options.query !== undefined) url.searchParams.set('token', options.query);
  const headers = new Headers({ 'user-agent': USER_AGENT });
  if (options.authorization !== undefined) headers.set('authorization', options.authorization);
  return {
    url,
    request: new Request(url, { method: options.method ?? METHOD, headers }),
    locals: {} as Record<string, unknown>,
    route: { id: PATH },
  };
}

/** Runs the hook with a resolve() that reports whether it was reached. */
async function run(event: ReturnType<typeof eventFor>) {
  // 204 marks "the handler ran", and is distinct from every status the hook itself can produce (302
  // login, 303 forbidden/denied, 401 refused, 503 unconfigured) so a test can tell them apart. Null
  // body because the Response constructor rejects a body on a 204.
  const resolve = vi.fn(async () => new Response(null, { status: 204 }));
  // The hook's real signature carries SvelteKit internals no test constructs; the shape above is
  // everything this code path reads.
  const response = await (handle as unknown as (arg: unknown) => Promise<Response>)({
    event,
    resolve,
  });
  return { response, resolve };
}

const emitted = (): Emitted[] => logToAxiom.mock.calls.map((call) => call[0] as Emitted);

type TokenEnv = {
  WEBHOOK_TOKEN?: string;
  MOD_INBOUND_TOKEN?: string;
  MOD_CASES_TOKEN?: string;
  MOD_CASES_READ_TOKEN?: string;
  MOD_CASE_DETAIL_TOKEN?: string;
  MOD_CASE_ACT_TOKEN?: string;
  MOD_REQUESTS_TOKEN?: string;
};
function setEnv(vars: TokenEnv) {
  for (const k of [
    'WEBHOOK_TOKEN',
    'MOD_INBOUND_TOKEN',
    'MOD_CASES_TOKEN',
    'MOD_CASES_READ_TOKEN',
    'MOD_CASE_DETAIL_TOKEN',
    'MOD_CASE_ACT_TOKEN',
    'MOD_REQUESTS_TOKEN',
  ] as const) {
    delete process.env[k];
    if (vars[k] !== undefined) process.env[k] = vars[k];
  }
}

const saved: TokenEnv = {
  WEBHOOK_TOKEN: process.env.WEBHOOK_TOKEN,
  MOD_INBOUND_TOKEN: process.env.MOD_INBOUND_TOKEN,
  MOD_CASES_TOKEN: process.env.MOD_CASES_TOKEN,
  MOD_CASES_READ_TOKEN: process.env.MOD_CASES_READ_TOKEN,
  MOD_CASE_DETAIL_TOKEN: process.env.MOD_CASE_DETAIL_TOKEN,
  MOD_CASE_ACT_TOKEN: process.env.MOD_CASE_ACT_TOKEN,
  MOD_REQUESTS_TOKEN: process.env.MOD_REQUESTS_TOKEN,
};

/**
 * Every test owns its own reset — no `vi.resetModules()`, and nothing here depends on the order the
 * file runs in. Prove it with `--sequence.shuffle` rather than trusting the arrangement.
 */
beforeEach(() => {
  logToAxiom.mockReset();
  logToAxiom.mockResolvedValue(undefined);
  logAxiomError.mockReset();
  guardCheck.mockReset();
  guardCheck.mockResolvedValue({ status: 'login', redirect: 'https://auth.example/login' });
  setEnv({
    MOD_INBOUND_TOKEN: INBOUND_SECRET,
    MOD_CASES_TOKEN: CASES_SECRET,
    WEBHOOK_TOKEN: LEGACY_SECRET,
  });
});
afterEach(() => setEnv(saved));

describe('inbound credential attribution', () => {
  it('records MOD_INBOUND_TOKEN, with exactly the fields the migration read needs and nothing else', async () => {
    const { resolve } = await run(eventFor({ authorization: `Bearer ${INBOUND_SECRET}` }));

    expect(resolve).toHaveBeenCalledTimes(1);
    // An EXACT match, not a `toMatchObject`: the strongest available guard against a future edit
    // adding a token prefix, length or hash to the record. Any extra key fails here.
    expect(emitted()).toEqual([
      {
        type: 'info',
        event: CREDENTIAL_ATTRIBUTION_EVENT,
        credential: 'MOD_INBOUND_TOKEN',
        path: PATH,
        method: METHOD,
        userAgent: USER_AGENT,
      },
    ]);
  });

  it('🔴 the RETIRED credential emits NOTHING — so a zero for it is a real zero, not a filtered one', async () => {
    // The retired class must contribute no attribution records at all. If a refused credential still
    // emitted, its count could never fall to zero and would read as ongoing use forever — the signal
    // this whole mechanism exists to provide would be permanently stuck. `beforeEach` still SETS the
    // variable (four outbound callers need it), so this is a statement about the accepted set.
    await run(eventFor({ authorization: `Bearer ${LEGACY_SECRET}` }));
    expect(emitted()).toEqual([]);
  });

  // A non-zero count for a live class is the in-band positive control proving the emit path was live
  // when a retiring class's count read zero, so EVERY accepted class emits. Asserted as a SET, so two
  // lines naming the same class cannot satisfy it.
  it('both accepted classes emit from one deployment', async () => {
    await run(eventFor({ authorization: `Bearer ${INBOUND_SECRET}` }));
    await run(eventFor({ authorization: `Bearer ${CASES_SECRET}`, path: '/api/mod/case-intake' }));
    expect(new Set(emitted().map((e) => e.credential))).toEqual(
      new Set(['MOD_INBOUND_TOKEN', 'MOD_CASES_TOKEN'])
    );
  });

  it('refuses a valid credential presented as ?token=, and records nothing', async () => {
    const { response, resolve } = await run(eventFor({ query: INBOUND_SECRET }));
    expect(response.status).toBe(401);
    expect(resolve).not.toHaveBeenCalled();
    expect(emitted()).toEqual([]);
  });

  it('🔴 carries NOTHING derived from the token bytes', async () => {
    // The record must not let the live secret onto a log stream far more readable than the secret
    // store: `pathname`, never `url.href`/`url.search`, and nothing from the header.
    //
    // 🔴 Driven with the ACCEPTED secret deliberately. Presenting the retired one emits nothing, so
    // every assertion below would run against an EMPTY array and pass without testing anything — a
    // vacuous green on the one test here that guards a secret.
    await run(eventFor({ authorization: `Bearer ${INBOUND_SECRET}` }));
    expect(emitted()).toHaveLength(1); // the record exists, so the assertions below have a subject
    const serialized = JSON.stringify(emitted());
    expect(serialized).not.toContain(INBOUND_SECRET);
    // …and no PREFIX of it either, which is what a "just the first few characters for correlation"
    // edit would add. Six characters past the shared `sk-` prefix is already an oracle.
    expect(serialized).not.toContain(INBOUND_SECRET.slice(0, 9));
    expect(serialized).not.toContain(String(INBOUND_SECRET.length));
  });
});

describe('what must NOT be recorded', () => {
  it('a REFUSED credential records nothing and never reaches a handler', async () => {
    const { response, resolve } = await run(eventFor({ query: 'not-a-configured-secret' }));
    expect(response.status).toBe(401);
    expect(resolve).not.toHaveBeenCalled();
    expect(logToAxiom).not.toHaveBeenCalled();
  });

  it('a request presenting NO credential falls through to the session guard and records nothing', async () => {
    const { response, resolve } = await run(eventFor({}));
    // The `none` verdict: the hook must not answer it, it must hand it to the session guard.
    expect(guardCheck).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(302);
    expect(resolve).not.toHaveBeenCalled();
    expect(logToAxiom).not.toHaveBeenCalled();
  });

  it('the 503 no-secret-configured path is unchanged, and records nothing', async () => {
    setEnv({});
    const { response, resolve } = await run(eventFor({ authorization: `Bearer ${LEGACY_SECRET}` }));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      message: 'MOD_INBOUND_TOKEN is not configured on this deployment.',
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(logToAxiom).not.toHaveBeenCalled();
  });

  it('a non-/api/ path is not treated as token ingress even when a token is presented', async () => {
    const { response } = await run(
      eventFor({ authorization: `Bearer ${INBOUND_SECRET}`, path: '/reports/abc' })
    );
    expect(guardCheck).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(302);
    expect(logToAxiom).not.toHaveBeenCalled();
  });
});

describe('locals.tokenClient stays exactly "webhook"', () => {
  /**
   * The regression guard for the three strict consumers — `WebhookEndpoint` and
   * `defineWebhookEndpoint` compare `!== 'webhook'`, `defineEndpoint` reads it for truthiness. The
   * obvious way to expose the credential class is to widen this field; doing so refuses every
   * token-authenticated request at all three sites, with no type error to catch it.
   *
   * `toBe` on the literal, not a truthiness check: `'webhook:legacy'` is truthy too.
   */
  it('for MOD_INBOUND_TOKEN', async () => {
    const event = eventFor({ authorization: `Bearer ${INBOUND_SECRET}` });
    await run(event);
    expect(event.locals.tokenClient).toBe('webhook');
  });

  it("is 'cases' for MOD_CASES_TOKEN, which the general wrappers refuse", async () => {
    const event = eventFor({
      authorization: `Bearer ${CASES_SECRET}`,
      path: '/api/mod/case-intake',
    });
    await run(event);
    expect(event.locals.tokenClient).toBe('cases');
  });

  it('and is NOT set for the retired credential, which never authenticates', async () => {
    // The mirror of the case above. A refused credential must leave `tokenClient` unset, so nothing
    // downstream can treat a retired token as a webhook caller — `WebhookEndpoint` and
    // `defineWebhookEndpoint` gate on this field, and a stale `'webhook'` here would wave it through.
    const event = eventFor({ authorization: `Bearer ${LEGACY_SECRET}` });
    await run(event);
    expect(event.locals.tokenClient).toBeUndefined();
  });

  it('and grants are emptied on token ingress, so nothing reached this way inherits a permission', async () => {
    const event = eventFor({ authorization: `Bearer ${INBOUND_SECRET}` });
    await run(event);
    expect(event.locals.grants).toEqual({});
    expect(event.locals.user).toBeUndefined();
  });
});

describe('attribution never breaks a request', () => {
  it('survives a logger that throws SYNCHRONOUSLY', async () => {
    // A throw on the way IN never produces a promise at all; without the hook's guard it
    // propagates out of the hook and the request 500s.
    logToAxiom.mockImplementation(() => {
      throw new Error('logger constructed badly');
    });
    const { response, resolve } = await run(
      eventFor({ authorization: `Bearer ${INBOUND_SECRET}` })
    );
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(204);
  });
});

describe('the access-denied bounce', () => {
  it('carries the WHOLE requested path, query included, and the dashboard reads it back intact', async () => {
    const { safeReturnPath } = await import('$lib/return-path');
    guardCheck.mockResolvedValue({
      status: 'ok',
      user: { id: 7, roles: ['moderator:cm-high'] },
      setCookies: [],
    });
    const requested = '/decisions/support/g_77?version=v0.9-x';
    const event = eventFor({ path: requested });
    event.route.id = '/decisions/support/[groupKey]';
    const { response, resolve } = await run(event);

    expect(resolve).not.toHaveBeenCalled();
    expect(response.status).toBe(303);
    const location = response.headers.get('location') ?? '';
    expect(location).toBe(`/?denied=${encodeURIComponent(requested)}`);
    const back = new URL(location, 'https://moderator.example').searchParams.get('denied');
    expect(safeReturnPath(back)).toBe(requested);
  });
});

describe('moved views', () => {
  it.each([
    ['/audit/generator-restrictions?type=scam&status=any', '/users/scam-restrictions?status=any'],
    ['/models/minor-hash-matches?tab=appeals&q=7', '/models/flags/appeals?q=7'],
    ['/models/minor-hash-matches?tab=auto', '/models/flags/auto?source=hash'],
    ['/models/flags/matches?q=7', '/models/flags/needs-review?q=7&source=hash'],
    ['/models/flags/review?source=redetected', '/models/flags/needs-review?source=text-scan'],
    [
      '/models/flag-appeals?view=redetected&item=7%3Aminor',
      '/models/flags/needs-review?item=7%3Aminor&source=text-scan',
    ],
    [
      '/models/held-detections?item=7%3Aminor',
      '/models/flags/needs-review?item=7%3Aminor&source=text-scan',
    ],
  ])(
    'redirects %s before the grant check, even for a role holding neither old page',
    async (from, to) => {
      guardCheck.mockResolvedValue({
        status: 'ok',
        user: { id: 7, roles: ['moderator:nobody'] },
        setCookies: [],
      });
      const path = from.split('?')[0];
      const event = eventFor({ path });
      event.url.search = from.split('?')[1];
      event.route.id = path;
      const { response, resolve } = await run(event);

      expect(resolve).not.toHaveBeenCalled();
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe(to);
    }
  );
});

describe('the case detail credential', () => {
  const DETAIL_SECRET = 'sk-case-detail-8b20';
  beforeEach(() =>
    setEnv({ MOD_INBOUND_TOKEN: INBOUND_SECRET, MOD_CASE_DETAIL_TOKEN: DETAIL_SECRET })
  );

  it("sets tokenClient 'case-detail' on its path", async () => {
    const event = Object.assign(
      eventFor({ authorization: `Bearer ${DETAIL_SECRET}`, path: '/api/cases/detail' }),
      { getClientAddress: () => '198.51.100.4' }
    );
    const { resolve } = await run(event);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(event.locals.tokenClient).toBe('case-detail');
  });
});

describe('the case act credential', () => {
  const ACT_SECRET = 'sk-case-act-4c71';
  beforeEach(() => setEnv({ MOD_INBOUND_TOKEN: INBOUND_SECRET, MOD_CASE_ACT_TOKEN: ACT_SECRET }));

  it("sets tokenClient 'case-act' on its path", async () => {
    const event = Object.assign(
      eventFor({ authorization: `Bearer ${ACT_SECRET}`, path: '/api/cases/act' }),
      { getClientAddress: () => '198.51.100.4' }
    );
    const { resolve } = await run(event);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(event.locals.tokenClient).toBe('case-act');
  });
});

describe('the requests credential', () => {
  const SECRET = 'sk-mod-requests-9b20';
  beforeEach(() => setEnv({ MOD_INBOUND_TOKEN: INBOUND_SECRET, MOD_REQUESTS_TOKEN: SECRET }));

  it("sets tokenClient 'mod-requests' on its path", async () => {
    const event = Object.assign(
      eventFor({ authorization: `Bearer ${SECRET}`, path: '/api/mod-requests' }),
      { getClientAddress: () => '198.51.100.4' }
    );
    const { resolve } = await run(event);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(event.locals.tokenClient).toBe('mod-requests');
  });
});

describe('the case feed read credential', () => {
  const READ_SECRET = 'sk-cases-read-3e91';
  const FEED = '/api/cases/feed';
  const feedEvent = (secret: string, caller?: string) => {
    const event = eventFor({ authorization: `Bearer ${secret}`, path: FEED, method: 'GET' });
    if (caller) event.request.headers.set('x-caller', caller);
    return Object.assign(event, { getClientAddress: () => '198.51.100.4' });
  };
  beforeEach(() =>
    setEnv({ MOD_INBOUND_TOKEN: INBOUND_SECRET, MOD_CASES_READ_TOKEN: READ_SECRET })
  );

  it("sets tokenClient 'cases-read' and logs the caller's address and label", async () => {
    const event = feedEvent(READ_SECRET, 'legal-watch');
    const { resolve } = await run(event);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(event.locals.tokenClient).toBe('cases-read');
    expect(emitted()).toEqual([
      expect.objectContaining({
        credential: 'MOD_CASES_READ_TOKEN',
        path: FEED,
        method: 'GET',
        payload: { ip: '198.51.100.4', caller: 'legal-watch' },
      }),
    ]);
  });

  it('logs an error and does not accept it when it shares a value with another class', async () => {
    setEnv({ MOD_INBOUND_TOKEN: INBOUND_SECRET, MOD_CASES_READ_TOKEN: INBOUND_SECRET });
    const event = feedEvent(INBOUND_SECRET);
    const { response } = await run(event);
    // Dropped, it leaves nothing configured on the feed: MOD_INBOUND_TOKEN is not accepted there.
    expect(response.status).toBe(503);
    expect(event.locals.tokenClient).toBeUndefined();
    expect(logAxiomError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ credential: 'MOD_CASES_READ_TOKEN' })
    );
  });
});
