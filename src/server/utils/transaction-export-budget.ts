import { redis, REDIS_KEYS } from '~/server/redis/client';
import { resolveUsageLimit } from '~/server/services/usage-limit-config.service';
import { usageLimitMeta } from '~/server/utils/rate-limit-error';
import type { RateLimitMeta } from '~/shared/utils/rate-limit-meta';

// The Buzz transaction export's hourly budget, in units of exported rows:
// `account.transaction-exports` in the usage-limit registry.
const RATE_LIMIT_WINDOW_SECONDS = 3600;

// Fixed-window per-user limiter. Shares the trpc limit namespace rather than
// minting a key in the redis package for one endpoint.
const budgetKey = (userId: number) => `${REDIS_KEYS.TRPC.LIMIT.BASE}:buzz:export:${userId}`;

// Read-only: lets the probe predict a 429 without spending anything.
async function exportBudgetSpent(userId: number) {
  try {
    return Number(await redis.get(budgetKey(userId) as never)) || 0;
  } catch {
    return 0;
  }
}

// Fails OPEN: a redis blip shouldn't block a read-only export of the caller's own data.
async function chargeExportBudget(userId: number, cost: number, budget: number) {
  const key = budgetKey(userId);
  try {
    // Checked before charging: incrementing first would bill a refused request
    // its full cost, so a user could be locked out having downloaded nothing.
    if ((Number(await redis.get(key as never)) || 0) + cost > budget) return false;

    const count = await redis.incrBy(key as never, cost);
    // The window must stay fixed: refreshing the TTL on every request would let
    // a user who retries through their 429s hold the counter open forever.
    // Repairing a missing TTL still covers a pod dying between INCR and EXPIRE.
    if (count === 1) await redis.expire(key as never, RATE_LIMIT_WINDOW_SECONDS);
    else if ((await redis.ttl(key as never)) < 0)
      await redis.expire(key as never, RATE_LIMIT_WINDOW_SECONDS);

    return count <= budget;
  } catch {
    return true;
  }
}

/**
 * Charges an export of `cost` units to the caller's hourly budget, or with `probe` only asks
 * whether it would fit. Returns the refusal's meta when it does not, else undefined.
 */
export async function takeExportBudget(
  userId: number,
  cost: number,
  { probe }: { probe: boolean }
): Promise<RateLimitMeta | undefined> {
  const { limit: budget } = await resolveUsageLimit('account.transaction-exports', undefined);
  const fits = probe
    ? (await exportBudgetSpent(userId)) + cost <= budget
    : await chargeExportBudget(userId, cost, budget);
  if (fits) return undefined;

  const [spent, ttl] = await Promise.all([
    exportBudgetSpent(userId),
    redis.ttl(budgetKey(userId) as never).catch(() => -1),
  ]);
  return usageLimitMeta('account.transaction-exports', ttl > 0 ? ttl : RATE_LIMIT_WINDOW_SECONDS, {
    limit: budget,
    used: spent,
    windowSeconds: RATE_LIMIT_WINDOW_SECONDS,
  });
}
