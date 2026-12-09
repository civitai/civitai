import { logToAxiom } from '~/server/logging/client';
import { apiKeyUsedByRejectedClientCounter } from '~/server/prom/api-key-client-signals.metrics';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { boundedClusterCall, takeClusterWindowCount } from '~/server/utils/cluster-window-count';
import {
  CLIENT_SIGNAL_GUARD_FN,
  CLIENT_WINDOW_SECONDS,
  clientWindow,
  clientWindowKey,
  reportClientSignalError,
} from './client-address-window';

/**
 * A detection signal: a personal API key authenticating successfully from a client address that the
 * app has refused (401/403) on privileged routes several times in the same window. Signal only —
 * nothing is refused, challenged or revoked.
 *
 * Two halves, both per address and fixed window (client-address-window.ts):
 *   - `recordPrivilegedRouteRejection` — called by the privileged-route guards in
 *     src/server/utils/endpoint-helpers.ts, src/server/utils/moderator-endpoint.ts and the tRPC
 *     moderator middleware (src/server/trpc.ts) when they refuse a request. It counts the refusal on the cache cluster. This is the ONE place a refusal is recorded;
 *     a guard calls it, it does not count on its own.
 *   - `checkApiKeyFromRejectedClient` — called on a successful personal-API-key authentication, through
 *     `recordPersonalApiKeyAuthentication` (api-key-client-signals.ts). When the
 *     address's count in the current window is at least the threshold, it increments
 *     `civitai_api_key_used_by_rejected_client_total` and logs the account, key id, address and count
 *     (never a key or its hash), at most once per address and key per window.
 *
 * Only refusals the app issues itself are counted. Requests refused before they reach the app never
 * appear here, so the count is a lower bound of the refusals an address received.
 *
 * Fail-open and off the latency path: neither half is awaited by its caller, every Redis call goes
 * through the cluster cache guard with its deadline, and neither throws.
 */
export const PRIVILEGED_ROUTE_REJECTIONS_THRESHOLD = 5;

/** The refusals counted: authentication (401) and authorization (403). Nothing else is. */
const COUNTED_REFUSAL_STATUSES: ReadonlySet<number> = new Set([401, 403]);

/**
 * Count one privileged-route refusal, answered with `status`, against the request's client address.
 * Only a 401 or 403 counts; any other status (405, 400, 503, ...) is ignored here, so a guard can call
 * this with whatever it answers. Returns nothing and is not awaited, so it can neither delay nor
 * change the guard's response.
 */
export function recordPrivilegedRouteRejection(req: unknown, status: number): void {
  if (!COUNTED_REFUSAL_STATUSES.has(status)) return;
  void (async () => {
    try {
      const client = clientWindow(req);
      if (!client) return;
      await takeClusterWindowCount(
        CLIENT_SIGNAL_GUARD_FN,
        clientWindowKey(REDIS_KEYS.CACHES.PRIVILEGED_ROUTE_REJECTIONS, client),
        CLIENT_WINDOW_SECONDS
      );
    } catch (error) {
      reportClientSignalError('privileged-route-rejections', error);
    }
  })();
}

export async function checkApiKeyFromRejectedClient(
  req: unknown,
  { userId, apiKeyId }: { userId: number; apiKeyId: number }
): Promise<void> {
  try {
    const client = clientWindow(req);
    if (!client) return;
    const count = Number(
      await boundedClusterCall(CLIENT_SIGNAL_GUARD_FN, () =>
        redis.get(clientWindowKey(REDIS_KEYS.CACHES.PRIVILEGED_ROUTE_REJECTIONS, client))
      )
    );
    if (!(count >= PRIVILEGED_ROUTE_REJECTIONS_THRESHOLD)) return;

    // Once per address and key per window: the first request to claim the marker reports.
    const claimed = await boundedClusterCall(CLIENT_SIGNAL_GUARD_FN, () =>
      redis.set(
        clientWindowKey(REDIS_KEYS.CACHES.API_KEY_REJECTED_CLIENT_REPORTED, client, apiKeyId),
        '1',
        { NX: true, EX: CLIENT_WINDOW_SECONDS }
      )
    );
    if (claimed === null) return;

    apiKeyUsedByRejectedClientCounter.inc();
    logToAxiom({
      type: 'warning',
      name: 'api-key-used-by-rejected-client',
      // Under `payload`: the main dataset takes no new top-level fields (no-new-axiom-field.test.ts).
      payload: {
        clientIp: client.ip,
        userId,
        apiKeyId,
        rejections: count,
        threshold: PRIVILEGED_ROUTE_REJECTIONS_THRESHOLD,
        windowSeconds: CLIENT_WINDOW_SECONDS,
      },
    });
  } catch (error) {
    reportClientSignalError('api-key-used-by-rejected-client', error);
  }
}
