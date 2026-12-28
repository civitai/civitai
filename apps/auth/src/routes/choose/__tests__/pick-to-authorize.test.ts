import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import type * as OAuthRateLimit from '$lib/server/oauth/rate-limit';
import type { luaSysRedis } from '../../../test/lua-sys-redis';

// A pick on /choose, carried by its real record and cookie to /authorize, which issues the code for the picked
// account while the hub session stays on another one.

const h = vi.hoisted(() => ({
  sys: undefined as unknown as ReturnType<typeof luaSysRedis>,
  authorize: vi.fn(),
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
vi.mock('$lib/server/auth/rate-limit', () => ({ consumeRateLimit: async () => ({ ok: true }) }));
vi.mock('$lib/server/oauth/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof OAuthRateLimit>()),
  checkOAuthRateLimit: async () => true,
}));
vi.mock('$lib/server/auth/registry', () => ({ sessions: { isRevoked: async () => false } }));
vi.mock('$lib/server/auth/session', () => ({
  mintUserSession: async () => 'minted',
  setSessionCookie: vi.fn(),
}));
vi.mock('$lib/server/auth/session-producer', () => ({
  getOrProduceSessionUser: async (id: number) => ({ id, username: `u${id}` }),
}));
vi.mock('$lib/server/auth/device', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getOrCreateDeviceId: () => DEVICE,
  touchAccount: async () => undefined,
}));
vi.mock('$lib/server/oauth/model', () => ({
  authorizeRedirectUriStore: new AsyncLocalStorage<string>(),
  resolveClientLite: async () => ({
    id: 'moderator',
    grants: ['authorization_code'],
    redirectUris: ['https://moderator.civitai.com/api/auth/callback'],
    accessMode: 'open',
    isFirstParty: true,
    skipConsent: true,
  }),
}));
vi.mock('$lib/server/oauth/first-party', () => ({
  buildPostLoginOriginCheck: async () => (origin: string) => origin.endsWith('.civitai.com'),
}));
vi.mock('$lib/server/oauth/server', () => ({ oauthServer: { authorize: h.authorize } }));
vi.mock('$lib/server/oauth/oidc-nonce', () => ({ storeOidcContext: async () => true }));
vi.mock('$lib/server/oauth/audit-log', () => ({ logOAuthEvent: vi.fn() }));
vi.mock('$lib/server/axiom', () => ({ logAxiomError: vi.fn() }));
vi.mock('$lib/server/db/db', () => ({ db: {} }));

const DEVICE = 'device-1';

import { REDIS_SYS_KEYS } from '@civitai/redis';
import { luaSysRedis as makeLuaSysRedis } from '../../../test/lua-sys-redis';
import { actions } from '../+page.server';
import { GET } from '../../api/auth/oauth/authorize/+server';

const APP = {
  client_id: 'moderator',
  redirect_uri: 'https://moderator.civitai.com/api/auth/callback',
  response_type: 'code',
  state: 's',
  code_challenge: 'c',
  code_challenge_method: 'S256',
  scope: 'openid',
};
const hubSession = {
  sub: '100',
  jti: 'hub-jti',
  sid: 'family-a',
  signedAt: 1_700_000_000_000,
  iat0: 1_690_000_000_000,
};
const signedIn = () => ({ user: { id: 100 }, session: { ...hubSession } });

// One browser's cookies, shared by both requests.
function browser() {
  const jar = new Map<string, string>([['civ-device', DEVICE]]);
  return {
    get: (name: string) => jar.get(name),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string) => void jar.delete(name),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
  };
}

async function thrown(p: unknown): Promise<{ status: number; location: string }> {
  try {
    await p;
  } catch (e) {
    return e as { status: number; location: string };
  }
  throw new Error('expected a redirect');
}

beforeEach(() => {
  h.sys = makeLuaSysRedis();
  h.authorize.mockReset().mockResolvedValue({ authorizationCode: 'the-code' });
  const now = String(Date.now());
  h.sys.lua.setHash(`${REDIS_SYS_KEYS.DEVICE.ACCOUNTS}:${DEVICE}`, { '100': now, '200': now });
});

describe('a pick on /choose, spent at /authorize', () => {
  it('issues the code for the picked account, not the hub session', async () => {
    const cookies = browser();
    const body = new FormData();
    for (const [k, v] of Object.entries(APP)) body.set(k, v);
    body.set('userId', '200');
    const picked = await thrown(
      actions.pick({
        request: new Request('https://auth.civitai.com/choose?/pick', { method: 'POST', body }),
        cookies,
        locals: signedIn(),
        url: new URL('https://auth.civitai.com/choose'),
      } as never)
    );
    expect(picked.location).toMatch(/^\/api\/auth\/oauth\/authorize\?.*account=200/);

    const url = new URL(picked.location, 'https://auth.civitai.com');
    const issued = await thrown(
      GET({
        request: new Request(url),
        url,
        locals: signedIn(),
        cookies,
        getClientAddress: () => '203.0.113.9',
      } as never)
    );
    expect(issued.location).toBe(
      'https://moderator.civitai.com/api/auth/callback?code=the-code&state=s'
    );
    const [, , options] = h.authorize.mock.calls[0];
    expect(options.authenticateHandler.handle()).toMatchObject({ id: 200 });
  });
});
