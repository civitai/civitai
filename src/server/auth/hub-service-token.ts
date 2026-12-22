import { mintServiceToken, sendWithServiceToken } from '@civitai/auth/service-token';
import { REDIS_KEYS } from '~/server/redis/client';
import { fetchThroughCache, setFetchThroughCache } from '~/server/utils/cache-helpers';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';

const HUB_TOKEN_TIMEOUT_MS = 8_000;
// Hub service tokens live 15 minutes, and fetchThroughCache can hand out an entry up to one TTL past
// its refresh while another pod refreshes it, so the TTL stays under half the token's life.
const SERVICE_TOKEN_TTL_SECONDS = 5 * 60;
// After a rejection, this process replaces a token at most once per window, so a burst of 401s (or a
// resource refusing every token) costs one mint per pod, not one per request.
const REPLACEMENT_FLOOR_MS = 30_000;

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

const replacements = new Map<string, { rejected?: string; at: number; done: Promise<void> }>();

/** The site's token for one auth-hub resource, as a service client acting as itself. See docs/auth/service-clients.md. */
export function hubServiceToken(resource: string, client: HubServiceClient) {
  const key = `${REDIS_KEYS.CACHES.HUB_SERVICE_TOKEN}:${client.clientId}:${resource}` as const;
  const token = () =>
    fetchThroughCache(key, () => mint(client, resource), { ttl: SERVICE_TOKEN_TTL_SECONDS });

  /**
   * The resource rejected `rejected` (or the cached token): replace it in the cache. Overwriting rather
   * than deleting keeps other callers served instead of waiting on the cache lock.
   */
  const invalidate = (rejected?: string): Promise<void> => {
    const last = replacements.get(key);
    const alreadyReplaced = rejected !== undefined && last?.rejected === rejected;
    if (last && (alreadyReplaced || Date.now() - last.at < REPLACEMENT_FLOOR_MS)) return last.done;
    const entry: { rejected?: string; at: number; done: Promise<void> } = {
      rejected,
      at: Date.now(),
      done: Promise.resolve(),
    };
    entry.done = mint(client, resource)
      .then((fresh) => setFetchThroughCache(key, fresh, { ttl: SERVICE_TOKEN_TTL_SECONDS }))
      .then(
        () => undefined,
        // The refused token stays cached: forget it was handled, so it is replaced once the floor passes.
        () => {
          entry.rejected = undefined;
        }
      );
    replacements.set(key, entry);
    return entry.done;
  };

  return {
    token,
    invalidate,
    /** Sends with the cached token, and once more with a fresh one if the resource answers 401. */
    call: (send: (token: string) => Promise<Response>) =>
      sendWithServiceToken({ token, invalidate }, send),
  };
}
