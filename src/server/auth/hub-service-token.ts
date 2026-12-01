import { mintServiceToken } from '@civitai/auth';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { fetchThroughCache, setFetchThroughCache } from '~/server/utils/cache-helpers';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';

const HUB_TOKEN_TIMEOUT_MS = 8_000;
// Hub service tokens live 15 minutes, and fetchThroughCache can hand out an entry up to one TTL past
// its refresh while another pod refreshes it, so the TTL stays under half the token's life.
const SERVICE_TOKEN_TTL_SECONDS = 5 * 60;

export type HubServiceClient = { clientId: string; clientSecret: string };

async function mint(client: HubServiceClient, resource: string): Promise<string> {
  const { accessToken } = await mintServiceToken({
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    resource,
    signal: fetchTimeoutSignal(HUB_TOKEN_TIMEOUT_MS),
  });
  return accessToken;
}

/** The site's token for one auth-hub resource, as a service client acting as itself. See docs/auth/service-clients.md. */
export function hubServiceToken(resource: string, client: HubServiceClient) {
  const key = `${REDIS_KEYS.CACHES.HUB_SERVICE_TOKEN}:${client.clientId}:${resource}` as const;
  const token = () =>
    fetchThroughCache(key, () => mint(client, resource), { ttl: SERVICE_TOKEN_TTL_SECONDS });

  return {
    token,
    /** Drops a token the resource rejected, so the next `token()` mints a fresh one. */
    invalidate: () => redis.del(key).then(() => undefined),
    /** Sends with the cached token, and once more with a fresh one if the resource answers 401. */
    async call(send: (token: string) => Promise<Response>): Promise<Response> {
      const res = await send(await token());
      if (res.status !== 401) return res;
      const fresh = await mint(client, resource);
      await setFetchThroughCache(key, fresh, { ttl: SERVICE_TOKEN_TTL_SECONDS });
      return send(fresh);
    },
  };
}
