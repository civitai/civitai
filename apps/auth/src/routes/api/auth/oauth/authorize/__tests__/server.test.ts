import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as OAuthRateLimit from '$lib/server/oauth/rate-limit';
import { AsyncLocalStorage } from 'node:async_hooks';
import { TokenScope } from '@civitai/auth/token-scope';

/**
 * `/api/auth/oauth/authorize` refuses a client_credentials-only scope before the consent check, so a
 * user is never asked for it and an approval never stores it on a consent row. A registered app staff
 * marked `skipConsent` goes straight to code issuance with no consent screen.
 */

const h = vi.hoisted(() => ({
  inserts: [] as unknown[],
  authorize: vi.fn(),
  consent: undefined as unknown,
  skipConsent: false,
  isFirstParty: false,
  handoffUser: undefined as { id: number } | undefined,
  lineage: undefined as { family: string; iat0?: number } | undefined,
  chooserSeen: undefined as unknown,
  chooserFlag: false,
  flagReadFor: [] as number[],
}));

vi.mock('$lib/server/db/db', () => ({
  db: {
    selectFrom() {
      const qb: Record<string, unknown> = {};
      qb.select = () => qb;
      qb.where = () => qb;
      qb.executeTakeFirst = () => Promise.resolve(h.consent);
      return qb;
    },
    insertInto() {
      const qb: Record<string, unknown> = {};
      qb.values = (v: unknown) => {
        h.inserts.push(v);
        return qb;
      };
      qb.onConflict = () => qb;
      qb.execute = () => Promise.resolve([]);
      return qb;
    },
  },
}));
vi.mock('$lib/server/flipt', () => ({
  isGlobalFlagOn: async () => false,
  isUserFlagOn: async (flag: string, userId: number) => {
    h.flagReadFor.push(userId);
    return flag === 'hub-account-chooser' && h.chooserFlag;
  },
}));
vi.mock('$lib/server/oauth/server', () => ({ oauthServer: { authorize: h.authorize } }));
vi.mock('$lib/server/oauth/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof OAuthRateLimit>()),
  checkOAuthRateLimit: async () => true,
}));
vi.mock('$lib/server/oauth/audit-log', () => ({ logOAuthEvent: vi.fn() }));
vi.mock('$lib/server/axiom', () => ({ logAxiomError: vi.fn() }));
vi.mock('$lib/server/oauth/oidc-nonce', () => ({ storeOidcContext: vi.fn(async () => true) }));
vi.mock('$lib/server/auth/device', () => ({
  getOrCreateDeviceId: () => 'dev',
  touchAccount: vi.fn(async () => undefined),
}));
vi.mock('$lib/server/auth/pending-authz', () => ({
  resolveAuthorizingUser: async (o: { sessionUser?: unknown; chooser?: unknown }) => {
    h.chooserSeen = o.chooser;
    return {
      status: 'user',
      user: h.handoffUser ?? o.sessionUser ?? { id: 7 },
      ...(h.lineage && { lineage: h.lineage }),
    };
  },
}));
vi.mock('$lib/server/auth/session-producer', () => ({ getOrProduceSessionUser: vi.fn() }));
vi.mock('$lib/server/oauth/access', () => ({ checkClientAccess: async () => ({ allowed: true }) }));
vi.mock('$lib/server/oauth/model', () => ({
  authorizeRedirectUriStore: new AsyncLocalStorage<string>(),
  resolveClientLite: async () => ({
    id: 'game-frame',
    grants: ['authorization_code', 'client_credentials'],
    redirectUris: ['https://games.example.com/cb', 'http://localhost:18188/cb'],
    isFirstParty: h.isFirstParty,
    accessMode: 'open',
    skipConsent: h.skipConsent,
  }),
}));

import { GET, POST } from '../+server';
import { storeOidcContext } from '$lib/server/oauth/oidc-nonce';
import { markUnconfirmedSession } from '$lib/server/auth/unconfirmed-session';

function approve(
  scope: bigint,
  headers: Record<string, string> = { origin: 'https://auth.civitai.com' },
  locals: Record<string, unknown> = { user: { id: 7 } }
) {
  const body = new URLSearchParams({
    client_id: 'game-frame',
    redirect_uri: 'https://games.example.com/cb',
    response_type: 'code',
    state: 's',
    code_challenge: 'c',
    code_challenge_method: 'S256',
    scope: String(scope),
    approved: 'true',
    remember: 'true',
  });
  const url = new URL('https://auth.civitai.com/api/auth/oauth/authorize');
  return POST({
    request: new Request(url, { method: 'POST', body, headers }),
    url,
    locals,
    getClientAddress: () => '203.0.113.9',
    cookies: { get: () => undefined, set: () => undefined },
  } as never);
}

beforeEach(() => {
  h.inserts.length = 0;
  h.authorize.mockReset();
  h.consent = undefined;
  h.skipConsent = false;
  h.isFirstParty = false;
  h.handoffUser = undefined;
  h.lineage = undefined;
  h.chooserFlag = false;
  h.flagReadFor.length = 0;
});

/** A sign-in starting at /authorize (no approval yet). Returns the response, or the redirect it throws. */
async function start(
  overrides: Record<string, string> = {},
  locals: Record<string, unknown> = { user: { id: 7 } }
): Promise<{ status: number; location?: string }> {
  const url = new URL('https://auth.civitai.com/api/auth/oauth/authorize');
  for (const [k, v] of Object.entries({
    client_id: 'game-frame',
    redirect_uri: 'https://games.example.com/cb',
    response_type: 'code',
    state: 's',
    code_challenge: 'c',
    code_challenge_method: 'S256',
    scope: String(TokenScope.UserRead),
    ...overrides,
  }))
    url.searchParams.set(k, v);
  try {
    const res = await GET({
      request: new Request(url),
      url,
      locals,
      getClientAddress: () => '203.0.113.9',
      cookies: { get: () => undefined, set: () => undefined },
    } as never);
    return { status: res.status };
  } catch (e) {
    const r = e as { status?: number; location?: string };
    if (typeof r.status === 'number' && r.location)
      return { status: r.status, location: r.location };
    throw e;
  }
}

/** The `error` an error redirect back to the client carries (the redirect_uri is verified by then). */
async function redirectedError(pending: Response | Promise<Response>): Promise<string | null> {
  const thrown = await Promise.resolve(pending).then(
    () => null,
    (e: unknown) => e
  );
  const location = (thrown as { location?: string } | null)?.location;
  return location ? new URL(location).searchParams.get('error') : null;
}

describe('authorize — client_credentials-only scopes', () => {
  it('refuses AppStoreCatalogWrite before storing any consent or issuing a code', async () => {
    const error = await redirectedError(
      approve(TokenScope.UserRead | TokenScope.AppStoreCatalogWrite)
    );
    expect(error).toBe('invalid_scope');
    expect(h.inserts).toHaveLength(0);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('refuses WorkerRegister before storing any consent or issuing a code', async () => {
    const error = await redirectedError(approve(TokenScope.UserRead | TokenScope.WorkerRegister));
    expect(error).toBe('invalid_scope');
    expect(h.inserts).toHaveLength(0);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('stores the consent for an ordinary scope (positive control)', async () => {
    h.authorize.mockRejectedValueOnce(new Error('stop after consent'));
    await Promise.resolve(approve(TokenScope.UserRead)).catch(() => undefined);
    // The bigint column is written as its decimal string.
    expect(h.inserts).toEqual([
      expect.objectContaining({ userId: 7, clientId: 'game-frame', scope: '1' }),
    ]);
  });

  it('stores the consent for AppsRead and AppDataRead (bits 31, 32) whole', async () => {
    h.authorize.mockRejectedValueOnce(new Error('stop after consent'));
    await Promise.resolve(approve(1n | 2147483648n | 4294967296n)).catch(() => undefined);
    expect(h.inserts).toEqual([
      expect.objectContaining({ userId: 7, clientId: 'game-frame', scope: '6442450945' }),
    ]);
  });
});

describe('authorize — approval comes from the consent page', () => {
  beforeEach(() => {
    h.authorize.mockRejectedValue(new Error('code issued'));
  });

  it('refuses an approval from another origin before storing consent or issuing a code', async () => {
    const res = await approve(TokenScope.UserRead, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('access_denied');
    expect(h.inserts).toHaveLength(0);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('refuses an approval naming no origin', async () => {
    const res = await approve(TokenScope.UserRead, {});
    expect(res.status).toBe(403);
    expect(h.inserts).toHaveLength(0);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('accepts an approval whose Referer is the consent page', async () => {
    await Promise.resolve(
      approve(TokenScope.UserRead, {
        referer: 'https://auth.civitai.com/login/oauth/authorize?x=1',
      })
    ).catch(() => undefined);
    expect(h.inserts).toHaveLength(1);
  });
});

describe('authorize — consent screen', () => {
  beforeEach(() => {
    h.authorize.mockRejectedValue(new Error('code issued'));
  });

  it('sends a registered app to the consent page by default', async () => {
    const res = await start();
    expect(res.status).toBe(303);
    expect(res.location).toContain('/login/oauth/authorize?');
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('skips it for an app staff marked skipConsent, storing no consent row', async () => {
    h.skipConsent = true;
    await start().catch(() => undefined);
    expect(h.authorize).toHaveBeenCalledTimes(1);
    expect(h.inserts).toHaveLength(0);
  });
});

describe('authorize — skipConsent needs the exact registered redirect', () => {
  const consentPage = (res: { location?: string }) =>
    res.location?.includes('/login/oauth/authorize?') ?? false;

  beforeEach(() => {
    h.skipConsent = true;
    h.authorize.mockResolvedValue({ authorizationCode: 'the-code' });
  });

  it('issues a code with no consent screen for an exact match', async () => {
    const res = await start();
    expect(res.location).toBe('https://games.example.com/cb?code=the-code&state=s');
  });

  it.each([
    ['a loopback port variant', 'http://localhost:9999/cb'],
    ['an added query string', 'http://localhost:18188/cb?next=1'],
  ])('shows the consent page for %s', async (_, redirect_uri) => {
    const res = await start({ redirect_uri });
    expect(consentPage(res)).toBe(true);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('shows the consent page for an exact match on a registered http://localhost redirect', async () => {
    const res = await start({ redirect_uri: 'http://localhost:18188/cb' });
    expect(consentPage(res)).toBe(true);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('shows the consent page for prompt=consent', async () => {
    const res = await start({ prompt: 'consent' });
    expect(consentPage(res)).toBe(true);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('still skips for a first-party client, port variant and prompt=consent included', async () => {
    h.isFirstParty = true;
    const res = await start({ redirect_uri: 'http://localhost:9999/cb', prompt: 'consent' });
    expect(res.location).toBe('http://localhost:9999/cb?code=the-code&state=s');
  });
});

describe('authorize — session accepted without reading the session store', () => {
  beforeEach(() => {
    h.skipConsent = true;
    h.authorize.mockResolvedValue({ authorizationCode: 'the-code' });
  });
  const unconfirmed = () => {
    const session = { sub: '7', jti: 'j', sid: 'family-a' };
    markUnconfirmedSession(session);
    return { user: { id: 7 }, session };
  };

  it('sends a third-party client temporarily_unavailable and issues no code', async () => {
    const res = await start({}, unconfirmed());
    expect(new URL(res.location!).searchParams.get('error')).toBe('temporarily_unavailable');
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('answers a first-party client 503 and issues no code', async () => {
    h.isFirstParty = true;
    expect((await start({}, unconfirmed())).status).toBe(503);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('issues the code for a user handed over by a fresh sign-in, with no proof from the session', async () => {
    h.isFirstParty = true;
    h.handoffUser = { id: 9 };
    vi.mocked(storeOidcContext).mockClear();
    await start({}, unconfirmed());
    expect(h.authorize).toHaveBeenCalledTimes(1);
    expect(storeOidcContext).toHaveBeenCalledWith(
      'the-code',
      expect.objectContaining({ proofFamily: undefined })
    );
  });

  it('refuses the session user even when the handover resolves to an equal copy', async () => {
    h.handoffUser = { id: 7 };
    const res = await start({}, unconfirmed());
    expect(new URL(res.location!).searchParams.get('error')).toBe('temporarily_unavailable');
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('stores no remembered consent from an approval on it', async () => {
    h.skipConsent = false;
    const pending = approve(TokenScope.UserRead, undefined, unconfirmed());
    expect(await redirectedError(pending)).toBe('temporarily_unavailable');
    expect(h.inserts).toHaveLength(0);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('stores the remembered consent and issues the code once it is confirmed', async () => {
    h.skipConsent = false;
    const pending = approve(TokenScope.UserRead, undefined, {
      user: { id: 7 },
      session: { sub: '7', jti: 'j', sid: 'family-a' },
    });
    expect(await redirectedError(pending)).toBeNull();
    expect(h.inserts).toHaveLength(1);
    expect(h.authorize).toHaveBeenCalledTimes(1);
  });

  it('issues the code for the same session once it is confirmed', async () => {
    const res = await start(
      {},
      { user: { id: 7 }, session: { sub: '7', jti: 'j', sid: 'family-a' } }
    );
    expect(res.location).toBe('https://games.example.com/cb?code=the-code&state=s');
  });
});

describe('authorize — family', () => {
  beforeEach(() => {
    h.skipConsent = true;
    h.isFirstParty = true;
    h.authorize.mockResolvedValue({ authorizationCode: 'the-code' });
    vi.mocked(storeOidcContext).mockClear();
  });

  it("hands the hub session's family to the site's session", async () => {
    const session = { sub: '7', jti: 'j', sid: 'family-a', iat0: 5 };
    await start({}, { user: { id: 7 }, session });
    expect(storeOidcContext).toHaveBeenCalledWith(
      'the-code',
      expect.objectContaining({ family: 'family-a', iat0: 5 })
    );
  });

  it('hands over no family when the code is for a different account than the hub session', async () => {
    const session = { sub: '8', jti: 'j', sid: 'family-b', iat0: 5 };
    await start({}, { user: { id: 7 }, session });
    expect(storeOidcContext).toHaveBeenCalledWith(
      'the-code',
      expect.objectContaining({ family: undefined, iat0: undefined, proofFamily: 'family-b' })
    );
  });

  it("marks a code for any account but the hub session's own as picked for the app", async () => {
    await start({}, { user: { id: 7 }, session: { sub: '7', jti: 'j', sid: 'family-a' } });
    expect(storeOidcContext).toHaveBeenLastCalledWith(
      'the-code',
      expect.objectContaining({ picked: undefined })
    );
    await start({}, { user: { id: 7 }, session: { sub: '8', jti: 'j', sid: 'family-b' } });
    expect(storeOidcContext).toHaveBeenLastCalledWith(
      'the-code',
      expect.objectContaining({ picked: true })
    );
  });

  it("hands an account picked on the chooser the picking session's family and sign-in time", async () => {
    h.handoffUser = { id: 9 };
    h.lineage = { family: 'family-a', iat0: 5 };
    const session = {
      sub: '7',
      jti: 'j',
      sid: 'family-a',
      iat0: 5,
      impersonatedBy: 100,
      impExp: 999,
    };
    await start({}, { user: { id: 7 }, session, impersonatedBy: 100 });
    expect(storeOidcContext).toHaveBeenCalledWith(
      'the-code',
      expect.objectContaining({ family: 'family-a', iat0: 5, impersonatedBy: undefined })
    );
    // The pick is checked against this request's client and session, acting as the moderator.
    expect(h.chooserSeen).toEqual({ clientId: expect.any(String), session, principal: 100 });
  });

  it("hands an impersonation hub session's impersonation to the site's session", async () => {
    const session = { sub: '7', jti: 'j', sid: 'family-a', impersonatedBy: 100, impExp: 999 };
    await start({}, { user: { id: 7 }, session, impersonatedBy: 100 });
    expect(storeOidcContext).toHaveBeenCalledWith(
      'the-code',
      expect.objectContaining({ family: 'family-a', impersonatedBy: 100, impExp: 999 })
    );
  });

  it('sends no code back when an impersonation hub session cannot store its context', async () => {
    vi.mocked(storeOidcContext).mockResolvedValueOnce(false);
    const session = { sub: '7', jti: 'j', sid: 'family-a', impersonatedBy: 100, impExp: 999 };
    const res = await start({}, { user: { id: 7 }, session, impersonatedBy: 100 });
    // A first-party client gets the error as JSON, with no redirect carrying the code.
    expect(res).toEqual({ status: 503 });
  });

  it('still signs in an ordinary hub session whose context could not be stored', async () => {
    vi.mocked(storeOidcContext).mockResolvedValueOnce(false);
    const session = { sub: '7', jti: 'j', sid: 'family-a', iat0: 5 };
    const res = await start({}, { user: { id: 7 }, session });
    expect(res.location).toContain('code=the-code');
  });

  it("marks the code of an impersonation hub session's own user only", async () => {
    const imp = { sub: '7', jti: 'j', sid: 'family-a', impersonatedBy: 100, impExp: 999 };
    const authenticated = async (locals: Record<string, unknown>) => {
      h.authorize.mockClear();
      await start({}, locals);
      const opts = h.authorize.mock.calls[0][2] as {
        authenticateHandler: { handle: () => unknown };
      };
      return opts.authenticateHandler.handle();
    };
    expect(await authenticated({ user: { id: 7 }, session: imp, impersonatedBy: 100 })).toEqual({
      id: 7,
      impersonation: true,
    });
    expect(await authenticated({ user: { id: 7 }, session: { sub: '7', jti: 'j' } })).toEqual({
      id: 7,
    });
    // A code for another account than the impersonation hub session's own.
    expect(
      await authenticated({ user: { id: 7 }, session: { ...imp, sub: '8' }, impersonatedBy: 100 })
    ).toEqual({ id: 7 });
  });
});

describe('authorize — scope in a JSON body', () => {
  it.each([[['ModelsRead']], [5]])('answers invalid_scope for %j', async (scope) => {
    const url = new URL('https://auth.civitai.com/api/auth/oauth/authorize');
    const pending = POST({
      request: new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: 'game-frame',
          redirect_uri: 'https://games.example.com/cb',
          response_type: 'code',
          state: 's',
          code_challenge: 'c',
          code_challenge_method: 'S256',
          scope,
        }),
      }),
      url,
      locals: { user: { id: 7 } },
      getClientAddress: () => '203.0.113.9',
      cookies: { get: () => undefined, set: () => undefined },
    } as never);
    expect(await redirectedError(pending)).toBe('invalid_scope');
  });
});

describe('authorize — during impersonation', () => {
  beforeEach(() => {
    h.authorize.mockRejectedValue(new Error('code issued'));
  });

  it('refuses a registered app and issues nothing', async () => {
    const res = await start({}, { user: { id: 7 }, impersonatedBy: 5 });
    expect(res.status).toBe(303);
    expect(res.location).toContain('error=access_denied');
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('control: the same registered app outside impersonation reaches code issuance', async () => {
    h.skipConsent = true;
    await start({}, { user: { id: 7 } });
    expect(h.authorize).toHaveBeenCalled();
  });
});

describe('authorize — prompt=select_account and the hub account chooser', () => {
  const chooser = (res: { location?: string }) => res.location?.startsWith('/choose?') ?? false;

  beforeEach(() => {
    h.isFirstParty = true;
    h.skipConsent = true;
    h.authorize.mockResolvedValue({ authorizationCode: 'the-code' });
  });

  it('sends a first-party app to the chooser with its request, with the flag on', async () => {
    h.chooserFlag = true;
    const res = await start({ prompt: 'select_account' });
    expect(res.status).toBe(303);
    expect(chooser(res)).toBe(true);
    const params = new URL(res.location!, 'https://auth.civitai.com').searchParams;
    expect(params.get('client_id')).toBe('game-frame');
    expect(params.get('code_challenge')).toBe('c');
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('reads the flag for the impersonating moderator, not the account they impersonate', async () => {
    h.chooserFlag = true;
    await start({ prompt: 'select_account' }, { user: { id: 7 }, impersonatedBy: 3 });
    expect(h.flagReadFor).toEqual([3]);
  });

  it('sends a first-party app to the add-account sign-in with the flag off, and that comes back here', async () => {
    const res = await start({ prompt: 'select_account' });
    expect(res.status).toBe(303);
    const login = new URL(res.location!, 'https://auth.civitai.com');
    expect(login.pathname).toBe('/login');
    expect(login.searchParams.get('reason')).toBe('switch-accounts');
    expect(h.authorize).not.toHaveBeenCalled();

    const back = new URL(login.searchParams.get('returnUrl')!, 'https://auth.civitai.com');
    expect(back.pathname).toBe('/api/auth/oauth/authorize');
    expect(back.searchParams.get('client_id')).toBe('game-frame');
    expect(back.searchParams.get('code_challenge')).toBe('c');
    expect(back.searchParams.has('prompt')).toBe(false);

    // Signed in again (as whichever account), the return issues a code instead of looping.
    const again = await start(Object.fromEntries(back.searchParams));
    expect(again.location).toBe('https://games.example.com/cb?code=the-code&state=s');
  });

  it('issues the code for a request that comes back carrying a pick, even of the hub account', async () => {
    h.chooserFlag = true;
    // The hub session was switched to the picked account in another tab meanwhile.
    h.handoffUser = { id: 7 };
    h.lineage = { family: 'fam', iat0: 1 };
    const res = await start({ prompt: 'select_account' });
    expect(res.location).toBe('https://games.example.com/cb?code=the-code&state=s');
  });

  it('keeps a registered app that skips consent on the consent page picker, not the chooser', async () => {
    h.chooserFlag = true;
    h.isFirstParty = false;
    const res = await start({ prompt: 'select_account' });
    expect(chooser(res)).toBe(false);
    expect(res.location).toContain('/login/oauth/authorize?');
  });

  it('keeps the consent page picker for a registered app that also asks for prompt=consent', async () => {
    h.chooserFlag = true;
    h.isFirstParty = false;
    const res = await start({ prompt: 'consent select_account' });
    expect(res.location).toContain('/login/oauth/authorize?');
  });

  it('sends a pick that names another account back to the chooser, issuing nothing', async () => {
    h.chooserFlag = true;
    const res = await start({ account: '8' }); // picked 8, but no pick reached /authorize
    expect(chooser(res)).toBe(true);
    expect(new URL(res.location!, 'https://x').searchParams.get('account')).toBeNull();
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('issues the code for a picked account other than the hub session, as that account', async () => {
    h.chooserFlag = true;
    h.handoffUser = { id: 8 }; // the pick reached /authorize; the hub session is still 7
    h.lineage = { family: 'fam', iat0: 1 };
    const res = await start({ account: '8' });
    expect(res.location).toBe('https://games.example.com/cb?code=the-code&state=s');
    const [, , options] = h.authorize.mock.calls[0];
    expect(options.authenticateHandler.handle()).toMatchObject({ id: 8 });
  });

  it('answers prompt=none with login_required for another account, showing no hub page', async () => {
    h.chooserFlag = true;
    h.isFirstParty = false; // a registered app gets its errors at its redirect_uri
    const res = await start({ account: '8', prompt: 'none' });
    expect(new URL(res.location!).searchParams.get('error')).toBe('login_required');
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('sends a registered app naming another account to its consent page, not the chooser', async () => {
    h.chooserFlag = true;
    h.isFirstParty = false;
    const res = await start({ account: '8' });
    expect(res.location).toMatch(/^\/login\/oauth\/authorize\?/);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('with the flag off, returns an error for another account instead of the chooser', async () => {
    h.isFirstParty = false;
    const res = await start({ account: '8' });
    expect(chooser(res)).toBe(false);
    expect(new URL(res.location!).searchParams.get('error')).toBe('account_selection_required');
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('issues the code when the pick names the account it is for', async () => {
    const res = await start({ account: '7' });
    expect(res.location).toBe('https://games.example.com/cb?code=the-code&state=s');
  });

  it('keeps the consent page picker for a registered app with a consent screen', async () => {
    h.chooserFlag = true;
    h.isFirstParty = false;
    h.skipConsent = false;
    const res = await start({ prompt: 'select_account' });
    expect(res.location).toContain('/login/oauth/authorize?');
  });
});

describe('authorize — an approval names the account the consent page showed', () => {
  beforeEach(() => h.authorize.mockResolvedValue({ authorizationCode: 'the-code' }));

  async function approveAs(account: string) {
    const body = new URLSearchParams({
      client_id: 'game-frame',
      redirect_uri: 'https://games.example.com/cb',
      response_type: 'code',
      state: 's',
      code_challenge: 'c',
      code_challenge_method: 'S256',
      scope: String(TokenScope.UserRead),
      approved: 'true',
      remember: 'true',
      account,
    });
    const url = new URL('https://auth.civitai.com/api/auth/oauth/authorize');
    try {
      await POST({
        request: new Request(url, {
          method: 'POST',
          body,
          headers: { origin: 'https://auth.civitai.com' },
        }),
        url,
        locals: { user: { id: 7 } },
        getClientAddress: () => '203.0.113.9',
        cookies: { get: () => undefined, set: () => undefined },
      } as never);
    } catch (e) {
      return (e as { location?: string }).location;
    }
  }

  it('goes back to the consent page for another account, storing and issuing nothing', async () => {
    const location = await approveAs('8');
    expect(location).toMatch(/^\/login\/oauth\/authorize\?/);
    const params = new URL(location!, 'https://auth.civitai.com').searchParams;
    expect(params.get('approved')).toBeNull();
    expect(params.get('account')).toBeNull();
    expect(params.get('client_id')).toBe('game-frame');
    expect(h.inserts).toEqual([]);
    expect(h.authorize).not.toHaveBeenCalled();
  });

  it('issues the code for the account it showed', async () => {
    expect(await approveAs('7')).toBe('https://games.example.com/cb?code=the-code&state=s');
  });

  // The field is only compared with the account /authorize would issue for; it never names one.
  it.each([
    ['another account on this browser', '9'],
    ['an arbitrary id', '999999'],
  ])('never issues a code for %s named in a tampered field', async (_, account) => {
    h.handoffUser = { id: 8 }; // the account picked on the consent page
    h.lineage = { family: 'fam', iat0: 1 };
    const location = await approveAs(account);
    expect(location).toMatch(/^\/login\/oauth\/authorize\?/);
    expect(h.authorize).not.toHaveBeenCalled();
    expect(h.inserts).toEqual([]);
  });
});
