import { env } from '~/env/server';
import { logToAxiom } from '~/server/logging/client';
import { apiKeyMultiAccountClientCounter } from '~/server/prom/api-key-client-signals.metrics';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { boundedClusterCall } from '~/server/utils/cluster-window-count';
import {
  CLIENT_SIGNAL_GUARD_FN,
  CLIENT_WINDOW_SECONDS,
  clientWindow,
  clientWindowKey,
  reportClientSignalError,
} from './client-address-window';

/**
 * A detection signal: one client address presenting personal API keys that belong to several
 * different accounts within a window. Signal only — nothing is refused, challenged or revoked.
 *
 * Off unless API_KEY_CLIENT_ACCOUNTS_THRESHOLD is set. Per address and fixed window
 * (client-address-window.ts; API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS long, one hour if unset), a hash
 * on the cache cluster records accountId -> the first API key id that account presented from there.
 * A short window separates many accounts in quick succession from a shared address whose accounts
 * arrive spread out.
 *
 * The request that adds the threshold-th distinct account (and only that one: HSETNX and HLEN run in
 * one MULTI, so concurrent requests each see their own count) increments `civitai_api_key_multi_account_client_total` and
 * logs the accounts and key ids — never a key or its hash. So it counts and logs at most once per
 * address per window.
 *
 * Off the auth path's latency: the caller does not await it, every Redis call goes through the
 * cluster cache guard with its deadline, and it never throws.
 */
export async function recordApiKeyClientAccount(
  req: unknown,
  { userId, apiKeyId }: { userId: number; apiKeyId: number }
): Promise<void> {
  const threshold = env.API_KEY_CLIENT_ACCOUNTS_THRESHOLD;
  if (threshold === undefined) return;
  const windowSeconds = env.API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS ?? CLIENT_WINDOW_SECONDS;
  try {
    const client = clientWindow(req, Date.now(), windowSeconds);
    if (!client) return;
    const key = clientWindowKey(REDIS_KEYS.CACHES.API_KEY_CLIENT_ACCOUNTS, client);

    const reply = (await boundedClusterCall(CLIENT_SIGNAL_GUARD_FN, () =>
      redis
        .multi()
        .hSetNX(key, String(userId), String(apiKeyId))
        .expire(key, windowSeconds)
        .hLen(key)
        .exec()
    )) as unknown as unknown[] | null;
    // HSETNX answers 1 (or true) only when this account is new to the window.
    const added = Number(reply?.[0]) === 1;
    const accounts = Number(reply?.[2]);
    if (!added || accounts !== threshold) return;

    apiKeyMultiAccountClientCounter.inc();
    const seen = await boundedClusterCall(CLIENT_SIGNAL_GUARD_FN, () => redis.hGetAll(key));
    logToAxiom({
      type: 'warning',
      name: 'api-key-multi-account-client',
      // Under `payload`: the main dataset takes no new top-level fields (no-new-axiom-field.test.ts).
      payload: {
        clientIp: client.ip,
        threshold,
        windowSeconds,
        accounts: Object.entries(seen ?? {})
          .map(([account, key]) => ({ userId: Number(account), apiKeyId: Number(key) }))
          .sort((a, b) => a.userId - b.userId),
      },
    });
  } catch (error) {
    reportClientSignalError('api-key-client-accounts', error);
  }
}
