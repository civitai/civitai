import { REDIS_KEYS } from '@civitai/redis';

/**
 * Stand-ins for the two boundaries a moderator's orchestrator sign-in crosses: the cache Redis that holds
 * their hub token, and the auth hub that exchanges it. A test mocks `$lib/server/redis` with
 * `redisModule` and routes `fetch` to `hubAnswer` for the hub's origin.
 *
 *   vi.mock('$lib/server/redis', async () => (await import('…/test/orchestrator-sign-in')).redisModule);
 */

export const HUB = 'https://hub.example';
export const ORCHESTRATOR = 'https://orchestration.civitai.com';

/** The env the sign-in reads; the orchestrator origin is the only one it calls. */
export function signInEnv() {
  Object.assign(process.env, {
    ORCHESTRATOR_ENDPOINT: ORCHESTRATOR,
    OAUTH_CLIENT_ID: 'mods-studio',
    OAUTH_CLIENT_SECRET: 'test-secret',
    AUTH_JWT_ISSUER: HUB,
  });
}

const hubTokens = new Map<string, string>();

export const redisModule = {
  getRedis: () => ({
    get: async (key: string) => hubTokens.get(key) ?? null,
    set: async (key: string, value: string) => void hubTokens.set(key, value),
    del: async (key: string) => void hubTokens.delete(key),
  }),
};

/** An orchestrator token the hub would issue for `userId` (only `sub` is read). */
export const orchestratorJwt = (userId: number) =>
  `h.${Buffer.from(JSON.stringify({ sub: String(userId) })).toString('base64url')}.s`;

export const signIn = (userId: number) =>
  hubTokens.set(`${REDIS_KEYS.APP.ORCHESTRATOR_TOKEN}:${userId}`, 'hub-access-token');

export const signOutAll = () => hubTokens.clear();

/** The hub's token-exchange answer for a moderator signed in as `userId`, or null for another url. */
export const hubAnswer = (url: string, userId: number): Response | null =>
  url.startsWith(`${HUB}/`)
    ? ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: orchestratorJwt(userId), expires_in: 3600 }),
      } as Response)
    : null;
