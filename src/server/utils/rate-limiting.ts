import type { RedisKeyStringsCache } from '~/server/redis/client';
import { redis } from '~/server/redis/client';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import { logSysRedisFailOpen } from '~/server/redis/fail-open-log';

/**
 * The per-user counter's commands. Every one touches the single counter key, so on the cache
 * cluster none of them can span slots.
 */
type LimiterCounter = {
  /** The count and its TTL, in one MULTI round-trip: `[count, ttl]`. */
  readWithTtl(userKey: string): Promise<unknown>;
  write(userKey: string, count: number, ttlSeconds: number): Promise<unknown>;
  exists(userKey: string): Promise<number>;
  incrBy(userKey: string, by: number): Promise<number>;
};

// The download waits on the counter before it redirects, so a slow cache answers (and the limiter
// fails open) after this long rather than after the cluster client's per-command deadline.
const CACHE_COUNTER_DEADLINE_MS = 1_000;

function cacheCounter(counterKey: RedisKeyStringsCache): LimiterCounter {
  const keyOf = (userKey: string) => `${counterKey}:${userKey}` as const;
  const guarded = <T>(fn: string, op: () => Promise<T>) =>
    clusterCacheGuard.call(`createLimiter.counter.${fn}`, op, {
      deadlineMs: CACHE_COUNTER_DEADLINE_MS,
    });
  return {
    readWithTtl: (userKey) =>
      guarded('readWithTtl', () => {
        const pipeline = redis.multi();
        pipeline.get(keyOf(userKey));
        pipeline.ttl(keyOf(userKey));
        return pipeline.exec();
      }),
    write: (userKey, count, ttlSeconds) =>
      guarded('write', () => redis.set(keyOf(userKey), count, { EX: ttlSeconds })),
    exists: (userKey) => guarded('exists', () => redis.exists(keyOf(userKey))),
    incrBy: (userKey, by) => guarded('incrBy', () => redis.incrBy(keyOf(userKey), by)),
  };
}

/**
 * A per-user count on the cache client, recomputed from `fetchCount` on a miss and every
 * `refetchInterval` seconds.
 */
export function createLimiter({
  counterKey,
  fetchCount,
  refetchInterval = 60 * 60,
  fetchOnUnknown = false,
}: {
  counterKey: RedisKeyStringsCache;
  fetchCount: (userKey: string) => Promise<number>;
  refetchInterval?: number; // in seconds
  fetchOnUnknown?: boolean;
}) {
  const counter = cacheCounter(counterKey);

  async function populateCount(userKey: string) {
    const fetchedCount = await fetchCount(userKey);
    await counter.write(userKey, fetchedCount, refetchInterval);
    return fetchedCount;
  }

  // A MULTI reply must arrive as a fixed-length array (one entry per queued
  // command). If exec() ever returns an unexpected shape — a future node-redis
  // change, or someone attaching a typeMapping to a client — silently
  // parsing it via `Number(badShape ?? 0)` yields NaN/0 and the limiter degrades
  // to "serve unlimited, never log" with NO `rate-limit-write-degraded` signal.
  // Assert the arity BEFORE parsing and THROW on mismatch so it routes into the
  // caller's existing logged fail-open instead of disabling abuse protection
  // silently. (Throws on a genuine null exec too — same desired routing.)
  function assertMultiArity(results: unknown, expected: number): unknown[] {
    if (!Array.isArray(results) || results.length !== expected) {
      throw new Error(
        `limiter counter MULTI exec returned unexpected shape (expected array of ${expected}, got ${
          Array.isArray(results) ? `array of ${results.length}` : typeof results
        })`
      );
    }
    return results;
  }

  /**
   * The caller's count, or `undefined` when there is none and `fetchOnUnknown` is off. Fail-open:
   * a redis error or malformed reply logs and returns `undefined` rather than refusing.
   */
  async function getCount(userKey: string) {
    try {
      const results = assertMultiArity(await counter.readWithTtl(userKey), 2);
      const countStr = results[0] as unknown as string | null;
      const ttl = Number(results[1] ?? -1);
      if (!countStr) return fetchOnUnknown ? await populateCount(userKey) : undefined;
      // A count with no TTL would never lapse: re-seed it with one.
      if (ttl < 0) return await populateCount(userKey);
      return Number(countStr);
    } catch (error) {
      logSysRedisFailOpen('rate-limit-write-degraded', 'createLimiter.getCount', error, {
        counterKey,
        userKey,
      });
      return undefined;
    }
  }

  async function increment(userKey: string, by = 1) {
    // Fail-open: the limiter increment runs AFTER the protected action (e.g. the
    // download is already being served), so a redis error here must not surface
    // as a 500 / stall. On failure we log and return the would-be count (best
    // effort) — the only consequence is this attempt is under-counted in the
    // sliding window until the next successful write, identical to the
    // recordAttempt fail-open trade-off.
    try {
      // Ensure key exists before incrementing
      const exists = await counter.exists(userKey);
      if (!exists) await populateCount(userKey);
      const newCount = await counter.incrBy(userKey, by);
      // A non-numeric reply would read as a count the caller then compares; throw into the
      // logged fail-open instead.
      if (!Number.isFinite(newCount))
        throw new Error(`limiter counter INCRBY returned a non-number (${typeof newCount})`);
      return newCount;
    } catch (error) {
      logSysRedisFailOpen('rate-limit-write-degraded', 'createLimiter.increment', error, {
        counterKey,
        userKey,
      });
      return by;
    }
  }

  return { increment, getCount };
}
