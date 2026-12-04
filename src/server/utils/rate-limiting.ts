import type { RedisKeyStringsCache, RedisKeyStringsSys } from '~/server/redis/client';
import { redis, sysRedis } from '~/server/redis/client';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import { withSysReadDeadline } from '~/server/redis/sys-read-deadline';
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
  del(userKey: string): Promise<unknown>;
};

// The download waits on the counter before it redirects, so a slow cache answers (and the limiter
// fails open) after this long rather than after the cluster client's per-command deadline.
const CACHE_COUNTER_DEADLINE_MS = 1_000;

function sysCounter(counterKey: RedisKeyStringsSys): LimiterCounter {
  const keyOf = (userKey: string) => `${counterKey}:${userKey}` as const;
  return {
    readWithTtl(userKey) {
      // The sys client has no socketTimeout and a pipeline exec is bounded by no per-command
      // timeout, so the read is raced against withSysReadDeadline.
      const pipeline = sysRedis.multi();
      pipeline.get(keyOf(userKey));
      pipeline.ttl(keyOf(userKey));
      return withSysReadDeadline(pipeline.exec());
    },
    write: (userKey, count, ttlSeconds) => sysRedis.set(keyOf(userKey), count, { EX: ttlSeconds }),
    exists: (userKey) => withSysReadDeadline(sysRedis.exists(keyOf(userKey))),
    incrBy: (userKey, by) => withSysReadDeadline(sysRedis.incrBy(keyOf(userKey), by)),
    del: (userKey) => sysRedis.del(keyOf(userKey)),
  };
}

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
    del: (userKey) => guarded('del', () => redis.del(keyOf(userKey))),
  };
}

/**
 * Where the per-user count lives. A count that is recomputed from `fetchCount` on a miss is a
 * cache and goes on the cache client (`counterStore: 'cache'`); the limit hash and the limit-hit
 * time stay on sysRedis either way.
 */
type CounterOptions =
  | { counterStore?: 'sys'; counterKey: RedisKeyStringsSys }
  | { counterStore: 'cache'; counterKey: RedisKeyStringsCache };

export function createLimiter({
  limitKey,
  fetchCount,
  refetchInterval = 60 * 60,
  fetchOnUnknown = false,
  ...counterOptions
}: CounterOptions & {
  limitKey: RedisKeyStringsSys;
  fetchCount: (userKey: string) => Promise<number>;
  refetchInterval?: number; // in seconds
  fetchOnUnknown?: boolean;
}) {
  const { counterKey } = counterOptions;
  const counter =
    counterOptions.counterStore === 'cache'
      ? cacheCounter(counterOptions.counterKey)
      : sysCounter(counterOptions.counterKey);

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

  // Internal core of getCount: may THROW (on a redis error/timeout or a
  // malformed MULTI reply). Callers that own a fail-open catch (hasExceededLimit)
  // use this directly so the error is logged under their fn name; the PUBLIC
  // getCount wraps this in its own fail-open below.
  async function getCountCore(userKey: string) {
    // The count and its TTL in one MULTI round-trip (GET + TTL on the one counter
    // key), so a wedged client stacks ~1x the read latency, not 2x.
    const results = assertMultiArity(await counter.readWithTtl(userKey), 2);

    const countStr = results[0] as unknown as string | null;
    const ttl = Number(results[1] ?? -1);

    if (!countStr) return fetchOnUnknown ? await populateCount(userKey) : undefined;

    // Handle missing TTL
    if (ttl < 0) return await populateCount(userKey);

    return Number(countStr);
  }

  // Public getCount: fail-open like the other public methods (hasExceededLimit /
  // increment). It has no direct caller today — the `*.getCount` hits elsewhere
  // are a different `createCounter` abstraction (server/games/new-order/utils.ts),
  // not this one — but as a public return it must not throw on a redis wedge
  // and surface a 500. On a redis error it logs and returns `undefined`, matching
  // the "count unknown" branch the happy path already produces.
  async function getCount(userKey: string) {
    try {
      return await getCountCore(userKey);
    } catch (error) {
      logSysRedisFailOpen('rate-limit-write-degraded', 'createLimiter.getCount', error, {
        counterKey,
        userKey,
      });
      return undefined;
    }
  }

  async function setLimitHitTime(userKey: string) {
    await sysRedis.set(`${limitKey}:${userKey}`, Date.now(), {
      EX: refetchInterval,
    });
  }

  async function getLimit(userKey: string, fallbackKey = 'default') {
    const cachedLimit = await withSysReadDeadline(sysRedis.hmGet(limitKey, [userKey, fallbackKey]));
    return Number(cachedLimit?.[0] ?? cachedLimit?.[1] ?? 0);
  }

  async function hasExceededLimit(userKey: string, fallbackKey = 'default') {
    // Fail-open: a redis error/timeout (silent half-open, failover) must NOT
    // 429/500 every request for the pod's wedged lifetime. A wedge is rare and
    // transient; letting a few requests through unlimited is strictly better than
    // blocking all of them. Mirrors rate-limit-bucket.claimRateLimitAttempt (PR #2332) and
    // refreshToken (token-refresh.ts) — log via logSysRedisFailOpen so a SUSTAINED
    // fail-open (= abuse protection effectively disabled) is dashboardable, then
    // return false (= not exceeded = serve).
    try {
      // Use the throwing core (not the fail-open public getCount) so a redis
      // error/malformed-reply on the count read routes into THIS catch and logs
      // under fn `createLimiter.hasExceededLimit`.
      const count = await getCountCore(userKey);
      if (count === undefined) return false;

      const limit = await getLimit(userKey, fallbackKey);
      return limit !== 0 && count > limit;
    } catch (error) {
      logSysRedisFailOpen('rate-limit-write-degraded', 'createLimiter.hasExceededLimit', error, {
        counterKey,
        userKey,
      });
      return false;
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

      // The counter and the limit hash can live on different clients, so INCRBY
      // and the limit HMGET are two commands, sent concurrently.
      const [newCount, cachedLimit] = await Promise.all([
        counter.incrBy(userKey, by),
        withSysReadDeadline(sysRedis.hmGet(limitKey, [userKey, 'default'])),
      ]);
      // A non-numeric reply would make the comparison below always false and
      // silently disable the limit-hit-time write; throw into the logged fail-open.
      if (!Number.isFinite(newCount))
        throw new Error(`limiter counter INCRBY returned a non-number (${typeof newCount})`);
      const limit = Number(cachedLimit?.[0] ?? cachedLimit?.[1] ?? 0);

      // Check if limit exceeded and set limit hit time
      if (limit !== 0 && newCount > limit) await setLimitHitTime(userKey);
      return newCount;
    } catch (error) {
      logSysRedisFailOpen('rate-limit-write-degraded', 'createLimiter.increment', error, {
        counterKey,
        userKey,
      });
      return by;
    }
  }

  async function getLimitHitTime(userKey: string) {
    const limitHitTime = await withSysReadDeadline(sysRedis.get(`${limitKey}:${userKey}`));
    if (!limitHitTime) return undefined;
    return new Date(Number(limitHitTime));
  }

  async function reset(userKey: string) {
    await counter.del(userKey);
    await sysRedis.del(`${limitKey}:${userKey}`);
  }

  return {
    hasExceededLimit,
    getLimitHitTime,
    increment,
    getCount,
    reset,
  };
}
