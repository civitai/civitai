import type { NextApiRequest } from 'next';
import { env } from '~/env/server';
import { logToAxiom, safeError } from '~/server/logging/client';
import { apiKeyMultiAccountClientCounter } from '~/server/prom/api-key-client-accounts.metrics';
import { redis, REDIS_KEYS, type RedisKeyTemplateCache } from '~/server/redis/client';
import { ClusterCacheUnavailableError } from '~/server/redis/cluster-cache-guard';
import { resolveClientIp, UNRESOLVED_CLIENT_IP } from '~/server/utils/client-ip';
import { boundedClusterCall } from '~/server/utils/cluster-window-count';

/**
 * A detection signal: one client address presenting personal API keys that belong to several
 * different accounts within a short window. Signal only — nothing is refused, challenged or revoked.
 *
 * Per address and fixed window, a hash on the cache cluster records accountId -> the first API key id
 * that account presented from there. The request that adds the THRESHOLD-th distinct account (and
 * only that one: HSETNX and HLEN run in one MULTI, so concurrent requests each see their own count)
 * increments `civitai_api_key_multi_account_client_total` and logs the accounts and key ids — never
 * a key or its hash. So it counts and logs at most once per address per window.
 *
 * The address is `resolveClientIp`, the attribution derivation the analytics tracker uses. A request
 * whose address does not resolve is skipped: that label is shared by every such caller, so it would
 * read as one client holding many accounts.
 *
 * Off the auth path's latency: the caller does not await it, every Redis call goes through the
 * cluster cache guard with its deadline, and it never throws.
 */
export const API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS = 60 * 60;

const GUARD_FN = 'apiKeyClientAccounts';

const windowKey = (ip: string, now: number) =>
  `${REDIS_KEYS.CACHES.API_KEY_CLIENT_ACCOUNTS}:${Math.floor(
    now / (API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS * 1000)
  )}:${ip}` as RedisKeyTemplateCache;

export async function recordApiKeyClientAccount(
  req: unknown,
  { userId, apiKeyId }: { userId: number; apiKeyId: number }
): Promise<void> {
  try {
    const ip = resolveClientIp(req as NextApiRequest);
    if (ip === UNRESOLVED_CLIENT_IP) return;
    const key = windowKey(ip, Date.now());

    const reply = (await boundedClusterCall(GUARD_FN, () =>
      redis
        .multi()
        .hSetNX(key, String(userId), String(apiKeyId))
        .expire(key, API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS)
        .hLen(key)
        .exec()
    )) as unknown as unknown[] | null;
    // HSETNX answers 1 (or true) only when this account is new to the window.
    const added = Number(reply?.[0]) === 1;
    const accounts = Number(reply?.[2]);
    if (!added || accounts !== env.API_KEY_MULTI_ACCOUNT_CLIENT_THRESHOLD) return;

    apiKeyMultiAccountClientCounter.inc();
    const seen = await boundedClusterCall(GUARD_FN, () => redis.hGetAll(key));
    logToAxiom({
      type: 'warning',
      name: 'api-key-multi-account-client',
      clientIp: ip,
      threshold: env.API_KEY_MULTI_ACCOUNT_CLIENT_THRESHOLD,
      windowSeconds: API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS,
      accounts: Object.entries(seen ?? {})
        .map(([account, key]) => ({ userId: Number(account), apiKeyId: Number(key) }))
        .sort((a, b) => a.userId - b.userId),
    });
  } catch (error) {
    // The cluster cache guard has already counted and logged a Redis failure, timeout or open
    // breaker; anything else is reported here. Never rethrown.
    if (error instanceof ClusterCacheUnavailableError) return;
    logToAxiom({ type: 'error', name: 'api-key-client-accounts', error: safeError(error) });
  }
}
