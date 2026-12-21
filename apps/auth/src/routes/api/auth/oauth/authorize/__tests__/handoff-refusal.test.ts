import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as OAuthRateLimit from '$lib/server/oauth/rate-limit';
import { AsyncLocalStorage } from 'node:async_hooks';
import { TokenScope } from '@civitai/auth/token-scope';

/**
 * A sign-in hand-off that /authorize cannot use (store down, already spent, unreadable) must end on the
 * sign-in form, for a browser that is ALSO signed in to the hub as someone else. Walks the real redirect chain
 * /authorize → /login → … with the real pending-authz module, so a bounce that comes straight back (a redirect
 * loop) or that comes back as the session's account both show up here.
 */

const RED_CALLBACK = 'https://civitai.red/api/auth/callback';
const SESSION_USER = { id: 100 };
const HANDOFF_USER = { id: 200 };

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  getFails: false,
  authorize: vi.fn(),
  issuedFor: [] as number[],
}));

vi.mock('$lib/server/redis', () => {
  const sys = {
    set: async (key: string, value: string) => void h.store.set(key, value),
    get: async (key: string) => {
      if (h.getFails) throw new Error('connection reset');
      return h.store.get(key) ?? null;
    },
    del: async (key: string) => void h.store.delete(key),
  };
  return {
    getSysRedis: () => sys,
    getRedis: () => null,
    evalSys: async (_script: string, keys: string[], args: string[]) => {
      if (h.store.get(keys[0]) !== args[0]) return 0;
      h.store.set(keys[0], args[1]);
      return 1;
    },
  };
});
vi.mock('$lib/server/db/db', () => ({ db: {} }));
vi.mock('$lib/server/oauth/server', () => ({ oauthServer: { authorize: h.authorize } }));
vi.mock('$lib/server/oauth/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof OAuthRateLimit>()),
  checkOAuthRateLimit: async () => true,
}));
vi.mock('$lib/server/oauth/audit-log', () => ({ logOAuthEvent: vi.fn() }));
vi.mock('$lib/server/axiom', () => ({ logAxiomError: vi.fn(), logToAxiom: vi.fn() }));
vi.mock('$lib/server/oauth/oidc-nonce', () => ({ storeOidcContext: vi.fn(async () => true) }));
vi.mock('$lib/server/auth/device', () => ({
  getOrCreateDeviceId: () => 'dev',
  touchAccount: vi.fn(async () => undefined),
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: async (id: number) => (id === HANDOFF_USER.id ? HANDOFF_USER : null),
}));
vi.mock('$lib/server/oauth/access', () => ({ checkClientAccess: async () => ({ allowed: true }) }));
vi.mock('$lib/server/oauth/model', () => ({
  authorizeRedirectUriStore: new AsyncLocalStorage<string>(),
  resolveClientLite: async () => ({
    id: 'red-spoke',
    grants: ['authorization_code'],
    redirectUris: [RED_CALLBACK],
    isFirstParty: true,
    accessMode: 'open',
    skipConsent: true,
  }),
}));
vi.mock('$lib/server/oauth/first-party', () => ({
  buildPostLoginOriginCheck: async () => () => false,
}));
// The login page's own dependencies, none of which this chain reaches.
vi.mock('$lib/server/auth/users', () => ({ userExistsByEmail: vi.fn() }));
vi.mock('$lib/server/email/verification.email', () => ({ sendVerificationEmail: vi.fn() }));
vi.mock('$lib/server/auth/email-tokens', () => ({ createVerificationToken: vi.fn() }));
vi.mock('$lib/server/auth/captcha', () => ({
  captchaSiteKey: () => null,
  captchaManagedSiteKey: () => null,
  isCaptchaEnabled: () => false,
  verifyCaptchaToken: vi.fn(),
}));
vi.mock('$lib/server/tracking', () => ({ trackLoginRedirect: vi.fn() }));
vi.mock('$lib/server/auth/providers', () => ({ listEnabledProviders: () => [] }));

import { GET } from '../+server';
import { load } from '../../../../../login/+page.server';
import { issuePendingAuthz } from '$lib/server/auth/pending-authz';

const ORIGIN = 'https://auth.civitai.com';

function makeJar() {
  const jar = new Map<string, string>();
  return {
    _store: jar,
    set: (name: string, value: string) => void jar.set(name, value),
    get: (name: string) => jar.get(name),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    delete: (name: string) => void jar.delete(name),
    serialize: (name: string, value: string) => `${name}=${value}`,
  };
}

function authorizeUrl(): string {
  const url = new URL(`${ORIGIN}/api/auth/oauth/authorize`);
  for (const [k, v] of Object.entries({
    client_id: 'red-spoke',
    redirect_uri: RED_CALLBACK,
    response_type: 'code',
    state: 's',
    code_challenge: 'c',
    code_challenge_method: 'S256',
    scope: String(TokenScope.UserRead),
  }))
    url.searchParams.set(k, v);
  return url.toString();
}

type Stop =
  | { at: 'login-form'; url: URL }
  | { at: 'code-issued'; userId: number }
  | { at: 'elsewhere'; location: string }
  | { at: 'loop' };

/** Follow the browser from /authorize until something renders, a hop count is exceeded, or it leaves. */
async function follow(jar: ReturnType<typeof makeJar>, start = authorizeUrl()): Promise<Stop> {
  let next = new URL(start, ORIGIN);
  for (let hop = 0; hop < 6; hop++) {
    const locals = { user: SESSION_USER };
    let location: string;
    try {
      if (next.pathname === '/api/auth/oauth/authorize') {
        const issuedBefore = h.issuedFor.length;
        await GET({
          request: new Request(next),
          url: next,
          locals,
          getClientAddress: () => '203.0.113.9',
          cookies: jar,
        } as never);
        if (h.issuedFor.length > issuedBefore)
          return { at: 'code-issued', userId: h.issuedFor.at(-1)! };
        return { at: 'elsewhere', location: '(rendered by /authorize)' };
      }
      if (next.pathname === '/login') {
        await load({ url: next, locals, request: new Request(next), cookies: jar } as never);
        return { at: 'login-form', url: next };
      }
      return { at: 'elsewhere', location: next.toString() };
    } catch (e) {
      const r = e as { status?: number; location?: string };
      if (typeof r.status !== 'number' || !r.location) throw e;
      location = r.location;
    }
    next = new URL(location, ORIGIN);
  }
  return { at: 'loop' };
}

async function signedInForRed() {
  const jar = makeJar();
  expect(await issuePendingAuthz(jar as never, HANDOFF_USER.id, 'civitai.red')).toBe(true);
  return jar;
}

beforeEach(() => {
  h.store.clear();
  h.getFails = false;
  h.authorize.mockReset();
  h.issuedFor.length = 0;
  // Code issuance ends the chain: the stub records which account the code was for instead of minting one
  // (the route then answers with an error, which the walk ignores).
  h.authorize.mockImplementation(
    async (
      _req: unknown,
      _res: unknown,
      opts: { authenticateHandler: { handle: () => { id: number } } }
    ) => {
      h.issuedFor.push(opts.authenticateHandler.handle().id);
      throw new Error('no code minted in this test');
    }
  );
});

describe('a hand-off /authorize cannot use, in a browser signed in to the hub as someone else', () => {
  it('stops on the sign-in form while the store is down, and again on a second attempt', async () => {
    const jar = await signedInForRed();
    h.getFails = true;

    const first = await follow(jar);
    expect(first.at).toBe('login-form');
    const second = await follow(jar);
    expect(second.at).toBe('login-form');
    expect(h.issuedFor).toEqual([]);
  });

  it('stops on the sign-in form for a repeat of a flow that already completed', async () => {
    const jar = await signedInForRed();
    const [[name, id]] = [...jar._store.entries()];
    expect(await follow(jar)).toEqual({ at: 'code-issued', userId: HANDOFF_USER.id });

    jar._store.set(name, id); // the browser repeats it before dropping the cookie
    const stop = await follow(jar);
    expect(h.issuedFor).toEqual([HANDOFF_USER.id]);
    expect(stop.at).toBe('login-form');
  });

  it('stops on the sign-in form for a record whose user is unreadable', async () => {
    const jar = await signedInForRed();
    const [recordKey] = [...h.store.keys()];
    h.store.set(recordKey, JSON.stringify({ userId: 'abc', domain: 'civitai.red' }));

    const stop = await follow(jar);
    expect(h.issuedFor).toEqual([]);
    expect(stop.at).toBe('login-form');
  });

  it('stops on the sign-in form when the hand-off user no longer resolves', async () => {
    const jar = makeJar();
    await issuePendingAuthz(jar as never, 999, 'civitai.red');

    const stop = await follow(jar);
    expect(h.issuedFor).toEqual([]);
    expect(stop.at).toBe('login-form');
  });
});
