import { chunk } from 'lodash-es';
import { pack, unpack } from 'msgpackr';
import type { RedisClientType, SetOptions } from 'redis';
import { createClient, createCluster, createSentinel } from 'redis';
import { RESP_TYPES } from 'redis';
import slugify from 'slugify';
import { loadRedisEnv, type RedisConfig } from './env';
import { withCommandDeadline, withTimeout } from './deadline';
import { waitForRedisReady } from './ready';
import {
  createClusterReconnectStrategy,
  pickRediscoverStartNode,
  reconnectDelayMs,
  createThrottle,
} from './cluster-reconnect';
import { withClusterRoutingRetry } from './cluster-routing-retry';
import {
  isSysReadonlyRetryAllowed,
  withoutSysReadonlyRetry,
  withSysReadonlyRetry,
} from './sys-readonly-retry';
import { createClusterPipelinedGet } from './cluster-pipelined-get';
import { ClusterSelfHealWatchdog } from './cluster-selfheal';
import type { ClusterSelfHealTrigger } from './cluster-selfheal';
import {
  decClusterInflight,
  getClusterInflight,
  incClusterInflight,
  resetClusterInflight,
} from './cluster-inflight';
import { decSysInflight, getSysInflight, incSysInflight, resetSysInflight } from './sys-inflight';
import {
  countSysTimeoutsWithoutSuccess,
  createSysTimeoutRecord,
  resetSysTimeouts,
} from './sys-timeouts';
import {
  countClusterDeadlineHits,
  recordClusterCommandSettle,
  resetClusterDeadlineHits,
} from './cluster-deadline-hits';
import { compressPacked, decompressPacked, type PackedCodecTimer } from './packed-compression';
import { applyCacheKeyPrefix } from './cache-key-prefix';
import { createRedisClientErrorRecorder, type RedisClientErrorLabels } from './client-errors';

export { CACHE_KEY_NAMESPACE, CACHE_KEY_PREFIX, prefixCacheKey } from './cache-key-prefix';
export type { RedisConfig } from './env';
export type RedisLogFn = (message: string, ...args: unknown[]) => void;
/** Resolves whether enhanced cluster failover is enabled — injected app policy (Flipt). */
export type RedisFailoverResolver = (context: Record<string, string>) => Promise<boolean>;

/**
 * node-redis 6 changed three client defaults that this package depends on. Every client it builds
 * pins the 5.x behaviour back for these three. What the pins do NOT restore: object-like replies
 * (`hGetAll`, `xRange` message objects, `CONFIG GET`, …) are plain `{}` objects, not
 * `Object.create(null)`, so a hash field named `__proto__` is dropped and a lookup of an absent
 * `constructor`/`toString` returns the inherited function:
 *  - RESP: 6.0 defaults to RESP3, which changes reply shapes (hGetAll, xRange, multi().exec(), Lua
 *    replies, Buffer type mapping) and, through `maintNotifications: 'auto'`, relaxes socket and
 *    command timeouts during server maintenance pushes. RESP3 is a separate change.
 *  - command timeout: 6.0 rejects any command still UNWRITTEN after 5000 ms (the timer is cleared
 *    once the command is written, so a slow reply is never cut). Our own deadlines must
 *    fire first and alone: the cluster deadline (REDIS_CLUSTER_COMMAND_TIMEOUT_MS) and the sys
 *    backstop (REDIS_SYS_COMMAND_TIMEOUT_MS) feed the self-heal watchdogs, which a 5 s rejection of a
 *    different error class would starve. @redis/client 6.3.0 builds its defaults as
 *    `{ timeout: 5000, ...options.commandOptions }` and arms a timer only `if (timeout)`
 *    (client/commands-queue.js), so an explicit `timeout: undefined` restores "none".
 *  - TCP keepalive: 6.0 waits 30 s before the first probe (5 s in 5.x), which slows the detection of
 *    a silently dead peer.
 */
export const REDIS_RESP_VERSION = 2 as const;
export const REDIS_NO_COMMAND_TIMEOUT = { timeout: undefined };
export const REDIS_KEEPALIVE_INITIAL_DELAY_MS = 5000;

// inlined — was slugit from ~/utils/string-helpers
const slugit = (value: string) => slugify(value, { lower: true, strict: true });

// Local definition so the package is self-contained (was relying on a global `Values` type from
// the main app's tsconfig, which broke when typechecked from another app). Recursive: extracts
// the leaf string values from the nested REDIS_KEYS / REDIS_SYS_KEYS objects.
type Values<T> = T extends string | number | boolean
  ? T
  : T extends object
  ? { [K in keyof T]: Values<T[K]> }[keyof T]
  : never;

export type RedisKeyStringsCache = Values<typeof REDIS_KEYS>;
export type RedisKeyStringsSys = Values<typeof REDIS_SYS_KEYS>;

export type RedisKeyTemplateCache = `${RedisKeyStringsCache}${'' | `:${string}`}`;
export type RedisKeyTemplateSys = `${RedisKeyStringsSys}${'' | `:${string}`}`;
export type RedisKeyTemplates = RedisKeyTemplateCache | RedisKeyTemplateSys;

// @redis/client/dist/lib
type RedisCommandArgument = string | Buffer;
interface QueueCommandOptions {
  asap?: boolean;
  chainId?: symbol;
  signal?: AbortSignal;
  returnBuffers?: boolean;
}
interface ClientCommandOptions extends QueueCommandOptions {
  isolated?: boolean;
}
// declare const symbol: unique symbol;
// type CommandOptions<T> = T & {
//   readonly [symbol]: true;
// };
// type CommandType = CommandOptions<ClientCommandOptions>;
type CommandType = ClientCommandOptions;

/**
 * Per-call options for the `packed` codec (msgpack, plus opt-in brotli).
 *
 * `compress` is BEHAVIOURAL and must be symmetric across a cache's reads and writes (see the
 * SENTINEL SCOPE note in ./packed-compression). `cacheName` is purely OBSERVATIONAL — it names
 * the `cache_name` label on the codec duration histogram and changes no behaviour. Give it the
 * cache PREFIX (`packed:caches:image-meta`) — never a per-id key, which would be unbounded label
 * cardinality.
 *
 * Whether that label JOINS to a cache's hit/miss counters depends on the caller, and only one of
 * the two consumers joins: createCachedArray/createCachedObject pass their `key` both here and as
 * the `cache_name` on cacheHitCounter/cacheMissCounter, so the values match by construction;
 * `fetchThroughCache` emits no hit/miss counters at all, so for those call sites the label
 * separates caches from each other but joins to nothing.
 */
export type PackedOptions = { compress?: boolean; cacheName?: string };

interface CustomRedisClient<K extends RedisKeyTemplates>
  extends Omit<
    RedisClientType,
    | 'set'
    | 'get'
    | 'mGet'
    | 'mSet'
    | 'setNX'
    | 'sAdd'
    | 'sRem'
    | 'sPop'
    | 'sMembers'
    | 'hGet'
    | 'hGetAll'
    | 'hSet'
    | 'hmGet'
    | 'del'
    | 'unlink'
    | 'exists'
    | 'expire'
    | 'expireAt'
    | 'hDel'
    | 'hExists'
    | 'hExpire'
    | 'hIncrBy'
    | 'hSetNX'
    | 'incrBy'
    | 'lLen'
    | 'lPopCount'
    | 'lPush'
    | 'lRange'
    | 'memoryUsage'
    | 'ttl'
    | 'type'
    | 'sCard'
  > {
  // Cluster doesn't have scanIterator natively, we implement it manually
  scanIterator(options?: {
    TYPE?: string;
    MATCH?: string;
    COUNT?: number;
    cursor?: string;
  }): AsyncGenerator<string[], void, unknown>;
  packed: {
    // `packedOptions.compress` opts the READ into the compress-aware decode path
    // (sentinel-detect + brotli-decompress), SYMMETRIC with set's compress. Only enable
    // for keys written with compress — see the SENTINEL SCOPE note in packed-compression.
    // `packedOptions.cacheName` is metrics-only: the `cache_name` label on the codec
    // duration histogram. It must be the cache PREFIX (`packed:caches:image-meta`), never
    // a per-id key. See PackedOptions for which callers it joins to the hit/miss counters.
    get<T>(key: K, packedOptions?: PackedOptions): Promise<T | null>;
    // Wrapped to avoid CROSSSLOT errors - fetches keys individually with Promise.all.
    // `packedOptions.compress` opts the READ into the compress-aware decode path, exactly as
    // `get` does — REQUIRED for any caller whose writes compress, since mGet is the batched
    // read counterpart of set. Without it a compressed value decodes via the general msgpack
    // path, throws, and is EVICTED — a permanent miss+evict loop, not a soft failure.
    mGet<T>(keys: K[], packedOptions?: PackedOptions): Promise<(T | null)[]>;
    // `packedOptions.compress` opts the value into brotli compression at rest (sentinel-
    // tagged; reads decode both compressed and legacy-uncompressed values transparently).
    // Only safe for callers that store wrapper objects, never bare scalars — see the
    // SENTINEL SAFETY note in the packed implementation.
    // Returns the server's reply, not void: `SET … XX` answers null when the key was
    // absent, and a caller that means to CORRECT an existing entry — never create one —
    // cannot tell that from a successful write otherwise.
    set<T>(
      key: K,
      value: T,
      setOptions?: SetOptions,
      packedOptions?: PackedOptions
    ): Promise<unknown>;
    // mSet still disabled - sets are more complex with different argument formats
    // mSet(records: Record<K, unknown>, setOptions?: SetOptions): Promise<void>;
    setNX<T>(key: K, value: T): Promise<void>;
    sAdd<T>(key: K, values: T[]): Promise<void>;
    sRemove<T>(key: K, value: T): Promise<void>;
    sPop<T>(key: K, count: number): Promise<T[]>;
    sMembers<T>(key: K): Promise<T[]>;
    hGet<T>(key: K, hashKey: string): Promise<T | null>;
    hGetAll<T>(key: K): Promise<{ [x: string]: T }>;
    hSet<T>(key: K, hashKey: string, value: T): Promise<void>;
    hmSet<T>(key: K, records: Record<string, T>): Promise<void>;
    hmGet<T>(key: K, hashKeys: string[]): Promise<(T | null)[]>;
  };
  // nb - some of these take various argument option types (like CommandType) that may need to be adjusted if we need them
  set<T = string>(
    ...args:
      | [key: K, value: T, setOptions?: SetOptions]
      | [options: CommandType, key: K, value: T, setOptions?: SetOptions]
  ): Promise<T | null>;
  get<T = string>(...args: [key: K] | [options: CommandType, key: K]): Promise<T | null>;
  // Wrapped to avoid CROSSSLOT errors - fetches keys individually with Promise.all
  mGet<T = string>(...args: [keys: K[]] | [options: CommandType, keys: K[]]): Promise<(T | null)[]>;
  // mSet<T = string>(
  //   ...args:
  //     | [records: [K, RedisCommandArgument][] | K[] | Record<K, RedisCommandArgument>]
  //     | [
  //         options: CommandType,
  //         records: [K, RedisCommandArgument][] | K[] | Record<K, RedisCommandArgument>
  //       ]
  // ): Promise<T>;
  setNX<T>(key: K, value: T): Promise<boolean>;
  sAdd<T>(key: K, values: T | T[]): Promise<number>;
  sRem<T>(key: K, values: T | T[]): Promise<number>;
  sPop<T = string>(
    ...args: [key: K, count: number] | [options: CommandType, key: K, count: number]
  ): Promise<T[]>;
  sMembers<T = string>(...args: [key: K] | [options: CommandType, key: K]): Promise<T[]>;
  hGet<T = string>(
    ...args:
      | [key: K, hashKey: RedisCommandArgument]
      | [options: CommandType, key: K, hashKey: RedisCommandArgument]
  ): Promise<T | null>;
  hGetAll<T = string>(
    ...args: [key: K] | [options: CommandType, key: K]
  ): Promise<{ [x: string]: T }>;
  hSet<T>(
    ...args:
      | [key: K, hashKey: RedisCommandArgument, value: T]
      | [key: K, value: T]
      | [options: CommandType, key: K, hashKey: RedisCommandArgument, value: T]
      | [options: CommandType, key: K, value: T]
  ): Promise<number>;
  hmGet<T = string>(
    ...args:
      | [key: K, hashKeys: RedisCommandArgument | RedisCommandArgument[]]
      | [options: CommandType, key: K, hashKeys: RedisCommandArgument | RedisCommandArgument[]]
  ): Promise<T[]>;
  // Wrapped to avoid CROSSSLOT errors - deletes keys individually with Promise.all when array
  del(key: K | K[]): Promise<number>;
  // Wrapped to avoid CROSSSLOT errors - unlinks keys individually with Promise.all when array.
  // Prefer over del for large keys (sets/hashes) — UNLINK frees memory in a background thread.
  unlink(key: K | K[]): Promise<number>;
  exists(key: K | K[]): Promise<number>;
  expire(key: K, seconds: number, mode?: 'NX' | 'XX' | 'GT' | 'LT'): Promise<boolean>;
  expireAt(key: K, timestamp: number | Date, mode?: 'NX' | 'XX' | 'GT' | 'LT'): Promise<boolean>;
  hDel(key: K, hashKey: RedisCommandArgument | RedisCommandArgument[]): Promise<number>;
  hExists(key: K, hashKey: RedisCommandArgument): Promise<boolean>;
  hExpire(
    key: K,
    fields: RedisCommandArgument | RedisCommandArgument[],
    seconds: number,
    mode?: 'NX' | 'XX' | 'GT' | 'LT'
  ): ReturnType<RedisClientType['hExpire']>;
  hIncrBy(key: K, hashKey: RedisCommandArgument, increment: number): Promise<number>;
  hSetNX(key: K, hashKey: RedisCommandArgument, value: RedisCommandArgument): Promise<boolean>;
  incrBy(key: K, increment: number): Promise<number>;
  lLen(key: K): Promise<number>;
  lPopCount<T = string>(key: K, count: number): Promise<T[] | null>;
  lPush(key: K, values: RedisCommandArgument | RedisCommandArgument[]): Promise<number>;
  lRange<T = string>(key: K, start: number, stop: number): Promise<T[]>;
  memoryUsage(key: K, options?: { SAMPLES?: number }): Promise<number | null>;
  sCard(key: K): Promise<number>;
  ttl(key: K): Promise<number>;
  type(key: K): Promise<string>;
  setNxKeepTtlWithEx(key: K, value: string, ttl: number): Promise<boolean>;
  /**
   * ATOMICALLY set one-or-more hash fields AND (re)apply a whole-key TTL in a single round-trip
   * Lua EVAL — so a process death between the HSET and the EXPIRE can never leave a TTL-less key
   * (the `HSET` + `EXPIRE` either both run or neither does). `fields` is an even-length
   * [field, value, field, value, …] array (the order HSET takes). No-op (returns 0) if `fields`
   * is empty. Returns the number of fields HSET reports as NEWLY added (HSET's own return). */
  hSetMultiWithExpire(key: K, fields: string[], ttlSeconds: number): Promise<number>;
  withTypeMapping(mapping: Record<number, any>): any;
}

interface CustomRedisClientCache extends CustomRedisClient<RedisKeyTemplateCache> {
  purgeTags: (tag: string | string[]) => Promise<void>;
}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
interface CustomRedisClientSys extends CustomRedisClient<RedisKeyTemplateSys> {}

// Configured by createRedisClients() before any client is built. The internal helpers
// (getBaseClient/getClient/getCacheClient/getSysClient) are not exported, so they only
// ever run *after* the factory has assigned `config` — the placeholder is never read.
// Env is loaded lazily inside the factory (loadRedisEnv()), so importing this module
// never touches process.env. (HMR/global caching lives in the app shim.)
let config: RedisConfig = undefined as unknown as RedisConfig;
let log: RedisLogFn = () => {};
let isEnhancedFailoverEnabled: RedisFailoverResolver = async () => false;

// Track topology refresh intervals for cleanup
const clusterRefreshIntervals = new Map<string, ReturnType<typeof setInterval>>();

// In-process counts of in-flight commands live in `./cluster-inflight` (CLUSTER) and
// `./sys-inflight` (SYS) so EVERY mutation goes through a single floored helper (the counter
// can never go negative). instrumentCommands inc/decs each in lockstep with the matching
// redis_commands_inflight{client=...} gauge — the same signal the gauge exposes, read locally
// (the prom-client Gauge doesn't cheaply surface its value) so each client's self-heal watchdog
// can sample it without a prom dependency. Both the cluster client AND the sysRedis Sentinel
// client now have a self-heal watchdog (the latter added after the 2026-07-03 sentinel-flap
// inflight-leak incident).

/**
 * Trigger topology rediscovery on a cluster client.
 * Uses internal _slots.rediscover() method - this is undocumented but stable.
 * See: https://github.com/redis/node-redis/issues/2806
 *
 * FIRE-AND-FORGET: this kicks off `_slots.rediscover(...).catch(...)` but RETURNS `undefined` (it
 * does NOT return/await the rediscover promise). So a caller that `await`s it (the routing-retry
 * guard's `rediscover` hook) resolves immediately — the rediscover runs in the background and the
 * guard's BACKOFF is what gives the in-flight, single-flighted slot-map refresh time to settle
 * before the retry. Intentional: node-redis single-flights rediscover, so a best-effort nudge +
 * backoff is the right shape; returning the promise here would change the retry timing/blast radius.
 */
export function triggerTopologyRediscovery(clusterClient: any, reason: string) {
  try {
    const self = clusterClient?._self ?? clusterClient;
    const slots = self?._slots;
    if (!slots?.rediscover) {
      return;
    }

    // node-redis's rediscover(startWith) reads `startWith.options` unconditionally — calling it
    // with no argument threw "Cannot read properties of undefined (reading 'options')" on every
    // call whenever no master client existed. Always hand it a real start node: a READY master,
    // else the next seed node in rotation.
    const startWith = pickRediscoverStartNode(
      slots.masters,
      self._options?.rootNodes,
      rediscoverSeedCursor++
    );
    if (!startWith) {
      log(`Topology rediscovery skipped (no master and no seed node): ${reason}`);
      return;
    }

    log(`Triggering topology rediscovery: ${reason}`);
    slots.rediscover(startWith).catch((err: Error) => {
      log(`Topology rediscovery failed: ${err.message}`);
    });
  } catch (err) {
    log(`Topology rediscovery error: ${err instanceof Error ? err.message : err}`);
  }
}

// Rotates the seed node a rediscover starts from when no master client is ready.
let rediscoverSeedCursor = 0;

/** Throttle for error-driven rediscovers: at most one per this many ms, per cluster client. */
const CLUSTER_ERROR_REDISCOVER_MIN_INTERVAL_MS = 1000;
/**
 * Upper bound on each await inside a self-heal reconnect. The cluster `connect()` eagerly connects
 * every node in the slot map and awaits them all, so a single unreachable address used to leave
 * it — and the watchdog's single-flight `reconnecting` flag — pending forever.
 */
export const SELFHEAL_RECONNECT_STEP_TIMEOUT_MS = 10_000;

// Hold the watchdog interval so it can be cleared on client close (mirrors
// clusterRefreshIntervals). Module-scoped: one cluster client per process.
let clusterSelfHealInterval: ReturnType<typeof setInterval> | undefined;
let clusterSelfHealWatchdog: ClusterSelfHealWatchdog | undefined;

/** Test seam: the cluster self-heal watchdog this process started (undefined until connect). */
export function __getClusterSelfHealWatchdog(): ClusterSelfHealWatchdog | undefined {
  return clusterSelfHealWatchdog;
}

// Same, for the sys (sysRedis / Sentinel) self-heal watchdog. Module-scoped + guarded so the
// watchdog interval is started exactly once per process regardless of how many sys base
// connections getClient builds (serving + Buffer-mode on the sentinel path).
let sysSelfHealInterval: ReturnType<typeof setInterval> | undefined;

/**
 * FIX #2: decide whether the periodic `_slots.rediscover()` should be scheduled, from the
 * REDIS_CLUSTER_REFRESH_INTERVAL value. Pure (no side effects) so it can be unit-tested
 * without booting the cluster client.
 *
 * Contract:
 *   - value  > 0 → { enabled: true,  intervalMs: value }  (a LARGER value lengthens it)
 *   - value <= 0 → { enabled: false, intervalMs: 0 }      (0 is the DISABLE SENTINEL)
 *   - NaN / non-finite (mis-set env) → treated as the default 30000 so a typo can't silently
 *     disable the refresh (the schema coerces, but be defensive).
 *
 * Default behavior is unchanged when the env is unset: server-schema defaults
 * REDIS_CLUSTER_REFRESH_INTERVAL to 30000, so this returns { enabled: true, intervalMs: 30000 }.
 */
export function resolvePeriodicRefresh(refreshIntervalMs: number): {
  enabled: boolean;
  intervalMs: number;
} {
  if (!Number.isFinite(refreshIntervalMs)) return { enabled: true, intervalMs: 30000 };
  if (refreshIntervalMs > 0) return { enabled: true, intervalMs: refreshIntervalMs };
  return { enabled: false, intervalMs: 0 }; // 0 (or negative) = disable sentinel
}

/**
 * Force a FULL reconnect of a node-redis cluster client (FIX #1). The teardown must REJECT
 * the in-flight commands IMMEDIATELY (not drain them) and connect() rebuilds the node
 * connections + re-runs slot discovery — which is the ONLY way (short of a process restart)
 * to clear the orphaned `_execute` promises that the inflight-leak wedge accumulates.
 *
 * WHY `destroy()`, NOT `close()` (FIX #1 — verified against @redis/client@5.8.3):
 *   - cluster `close()` → `#destroy(c => c.close())` → `Promise.allSettled(perNodeClose)`, and
 *     per-node `RedisClient.close()` "waits for pending commands": it only resolves once the
 *     node's reply `#queue.isEmpty()`. The whole reason we're reconnecting is that commands
 *     are ORPHANED and never get a reply → the queue never empties → `close()` can HANG.
 *     Because the watchdog single-flights on `reconnecting=true` until reconnect settles, a
 *     hung `close()` pins `reconnecting=true` forever — the watchdog would be permanently dead
 *     after its first trigger, failing in exactly the scenario it exists for.
 *   - cluster `destroy()` → per-node `RedisClient.destroy()` =
 *     `#queue.flushAll(new DisconnectsClientError())` + `socket.destroy()`: it REJECTS every
 *     in-flight command immediately and tears the sockets down synchronously. That's what we
 *     want. (`disconnect()` is the legacy alias and also rejects immediately, but `destroy()`
 *     is the documented v5 method.)
 *
 * Each rejected in-flight command then runs its done() closure → decClusterInflight() (floored
 * at 0, FIX #2), so the counter drains back to ~0 and the watchdog can re-arm. We also reset
 * it up front so the watchdog's sampled value snaps clean at the trigger instant.
 *
 * Because `destroy()` is SYNCHRONOUS and does NOT go through the wrapped `close()` that clears
 * the topology-refresh interval, this function explicitly clears that interval before tearing
 * down (FIX #3) so it isn't leaked, then re-establishes failover after reconnect so the new
 * connection gets exactly one fresh periodic-rediscover interval.
 *
 * Any teardown error is non-fatal: connect() is still attempted, and the watchdog re-arms
 * after the cooldown regardless. Every await is bounded by `stepTimeoutMs`, so the returned
 * promise always settles — a reconnect whose connect() cannot finish rejects instead of hanging.
 *
 * @param reSetupFailover re-runs setupEnhancedFailover() once connect() has settled OR failed, so
 *   the periodic `_slots.rediscover()` interval is re-established post-heal exactly once (FIX #3)
 *   even when the reconnect itself did not complete. Injected by getBaseClient (the closure lives
 *   there); optional so unit tests can drive the function without it.
 */
export async function forceClusterReconnect(
  clusterClient: any,
  reSetupFailover?: () => Promise<void>,
  stepTimeoutMs: number = SELFHEAL_RECONNECT_STEP_TIMEOUT_MS
): Promise<void> {
  // FIX #3: clear the existing topology-refresh interval BEFORE the destroy(). destroy()
  // bypasses the wrapped close() that would otherwise clear it, so without this the old
  // interval leaks and reSetupFailover() below would schedule a SECOND one (net: two
  // intervals firing rediscover on one client). Clearing here + re-creating in
  // reSetupFailover keeps it at exactly one.
  clearClusterRefreshInterval('cache');

  try {
    await reconnectClusterBounded(clusterClient, stepTimeoutMs);
  } finally {
    // Re-arm the periodic refresh whether or not connect() succeeded. It used to run only after a
    // SUCCESSFUL connect(), and the interval was already cleared above, so a connect() that never
    // settled (an unreachable node in the slot map) left the client with no periodic rediscover
    // for the rest of the process. Bounded too: it awaits the app's feature-flag resolver.
    if (reSetupFailover) {
      try {
        await withTimeout(
          reSetupFailover(),
          stepTimeoutMs,
          `re-setup failover did not settle within ${stepTimeoutMs}ms`
        );
      } catch (err) {
        log(
          `Cluster self-heal: re-setup failover after reconnect failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }
}

/** The destroy → connect half of forceClusterReconnect. Rejects if connect() fails or times out. */
async function reconnectClusterBounded(clusterClient: any, stepTimeoutMs: number): Promise<void> {
  try {
    if (typeof clusterClient.destroy === 'function') {
      // destroy() rejects in-flight commands immediately (flushAll(DisconnectsClientError))
      // and tears sockets down synchronously — does NOT wait for the wedged queue to drain.
      clusterClient.destroy();
    } else if (typeof clusterClient.disconnect === 'function') {
      // Legacy alias for destroy() — also rejects in-flight immediately.
      await clusterClient.disconnect();
    } else if (typeof clusterClient.close === 'function') {
      // Last resort only: close() can HANG on the wedged queue (see WHY above). Bound it so
      // a hang can't pin reconnecting=true forever; fall through to connect() regardless.
      await Promise.race([
        clusterClient.close(),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
    }
  } catch (err) {
    log(
      `Cluster self-heal: teardown threw (continuing to reconnect): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  // Reset the local inflight counter up front — destroy() rejected every in-flight command,
  // so their done() closures fire as the rejections settle and EACH floored-decrements toward
  // 0 (FIX #2 — the floor is what stops a post-heal burst of rejects driving it negative). The
  // reset just snaps the watchdog's sampled value clean at the trigger instant rather than
  // letting it decay over the next few ticks.
  resetClusterInflight();

  // Bounded: connect() eagerly connects every node in the slot map and awaits them all, so one
  // unreachable address kept it (and the watchdog's single-flight `reconnecting`) pending
  // forever. On timeout connect() keeps running in the background — it still completes the
  // reconnect if the node comes back — but the watchdog is free to re-arm after its cooldown.
  await withTimeout(
    connectWithRetry(clusterClient, { label: 'cluster' }),
    stepTimeoutMs,
    `connect() did not settle within ${stepTimeoutMs}ms`
  );
}

/** Clear (and forget) the topology-refresh interval for a client kind, if scheduled. */
function clearClusterRefreshInterval(type: 'cache' | 'system'): void {
  const interval = clusterRefreshIntervals.get(type);
  if (interval) {
    clearInterval(interval);
    clusterRefreshIntervals.delete(type);
  }
}

/**
 * Start the cluster-client self-heal watchdog (FIX #1). Samples the local cluster inflight
 * counter on REDIS_CLUSTER_SELFHEAL_CHECK_INTERVAL_MS and forces a full reconnect when it
 * stays pinned above the threshold for the sustained window (subject to the cooldown). All
 * thresholds are env-tunable; REDIS_CLUSTER_SELFHEAL_ENABLED=false disables it entirely.
 * Cluster client ONLY. Exposed (returns the watchdog) so a unit test can construct one with
 * injected deps without booting the module-level interval here.
 */
function startClusterSelfHeal(
  clusterClient: any,
  reSetupFailover?: () => Promise<void>
): ClusterSelfHealWatchdog {
  const watchdog = new ClusterSelfHealWatchdog(
    {
      enabled: config.clusterSelfHealEnabled,
      inflightThreshold: config.clusterSelfHealInflightThreshold,
      sustainedMs: config.clusterSelfHealSustainedMs,
      cooldownMs: config.clusterSelfHealCooldownMs,
      deadlineHitThreshold: config.clusterSelfHealDeadlineHitThreshold,
      deadlineHitWindowMs: config.clusterSelfHealDeadlineHitWindowMs,
      reconnectJitterMs: config.clusterSelfHealReconnectJitterMs,
    },
    {
      getInflight: () => getClusterInflight(),
      getDeadlineHits: (windowMs: number) => countClusterDeadlineHits(windowMs),
      resetDeadlineHits: () => resetClusterDeadlineHits(),
      reconnect: () => forceClusterReconnect(clusterClient, reSetupFailover),
      log,
      onReconnect: (inflightAtTrigger: number, trigger: ClusterSelfHealTrigger) => {
        // Labeled by trigger so a rising `trigger="deadline"` series at the next prod wave is the
        // direct confirmation that the fix's new path fired (the one the inflight path could
        // never reach). See cluster-selfheal.ts and prom/client.ts.
        getRedisMetrics()?.redisSelfHealReconnectCounter?.inc({ trigger, client: 'cluster' });
        log(
          `Cluster self-heal RECONNECT fired [trigger=${trigger}, inflight=${inflightAtTrigger}, inflightThreshold=${config.clusterSelfHealInflightThreshold}, sustainedMs=${config.clusterSelfHealSustainedMs}, deadlineHitThreshold=${config.clusterSelfHealDeadlineHitThreshold}, deadlineHitWindowMs=${config.clusterSelfHealDeadlineHitWindowMs}]`
        );
      },
    }
  );

  clusterSelfHealWatchdog = watchdog;
  if (!config.clusterSelfHealEnabled) {
    log('Cluster self-heal watchdog DISABLED (REDIS_CLUSTER_SELFHEAL_ENABLED=false)');
    return watchdog;
  }

  const interval = Math.max(250, config.clusterSelfHealCheckIntervalMs);
  clusterSelfHealInterval = setInterval(() => {
    try {
      // Publish what the watchdog SEES (its own in-process slow-settle window) BEFORE ticking, so
      // the gauge reflects the same value the trigger evaluates. Distinct from the duration
      // histogram — this is the watchdog's own observation, the signal that was invisible during
      // the 2026-07-06 wedge. Cheap: an O(ring) windowed count. No-op until the prom bridge loads.
      getRedisMetrics()?.redisSelfHealDeadlineHitsWindow?.set(
        { client: 'cluster' },
        countClusterDeadlineHits(config.clusterSelfHealDeadlineHitWindowMs)
      );
      watchdog.tick();
    } catch (err) {
      log(`Cluster self-heal tick error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, interval);
  // Don't keep the event loop alive for the watchdog on a graceful process exit.
  clusterSelfHealInterval.unref?.();
  log(
    `Cluster self-heal watchdog ENABLED [inflightThreshold=${config.clusterSelfHealInflightThreshold}, sustainedMs=${config.clusterSelfHealSustainedMs}, deadlineHitThreshold=${config.clusterSelfHealDeadlineHitThreshold}, deadlineHitWindowMs=${config.clusterSelfHealDeadlineHitWindowMs}, reconnectJitterMs=${config.clusterSelfHealReconnectJitterMs}, cooldownMs=${config.clusterSelfHealCooldownMs}, checkMs=${interval}]`
  );
  return watchdog;
}

/** Sys clients whose reconnect is waiting on a teardown that outlived the step timeout. */
const lateSysReconnects = new WeakSet<object>();

/** Clients with a connect() retry pending (see connectWithRetry). */
const connectRetries = new WeakSet<object>();

export type ConnectWithRetryOptions = {
  /** Names the client in the retry log lines. */
  label: string;
  delayMs?: (attempt: number) => number;
  /** Runs when a RETRY (not the first attempt) leaves the client open. */
  onRetryConnected?: () => void;
};

/**
 * `client.connect()` and, while it rejects and leaves the client CLOSED, connect() again in the
 * background with backoff until one succeeds.
 *
 * WHY (node-redis 6): a connect() that fails leaves the client closed, and nothing reopens it:
 * every command then throws "The client is closed" at once, so neither watchdog (both trigger on
 * commands piling up or timing out) ever fires again, and the client stays down until the process
 * restarts. RedisSentinel's connect() gives up after `maxCommandRediscovers` failed discovery
 * passes and destroys the client (sentinel/index.js, RedisSentinelInternal.connect); RedisCluster's
 * connect() resets `isOpen` when discovery fails on every root node (cluster/cluster-slots.js
 * connect). Both happen when a connect() overlaps an outage: at startup, or in a self-heal.
 *
 * Settles with the FIRST attempt, so callers that bound it behave as before. One retry is pending
 * per client at a time whichever call site scheduled it, and retrying stops once the client is open
 * again (someone else connected it).
 */
export function connectWithRetry(
  client: { connect: () => unknown; isOpen?: boolean },
  { label, delayMs = reconnectDelayMs, onRetryConnected }: ConnectWithRetryOptions
): Promise<unknown> {
  const attempt = (n: number): Promise<unknown> => {
    const p = Promise.resolve().then(() => client.connect());
    p.catch((err: unknown) => {
      if (n > 0) {
        log(
          `Redis ${label} connect() retry ${n} failed: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      if (client.isOpen !== false || connectRetries.has(client)) return;
      connectRetries.add(client);
      const timer = setTimeout(() => {
        connectRetries.delete(client);
        if (client.isOpen !== false) return;
        attempt(n + 1).then(
          () => {
            // A destroy() racing the attempt (a self-heal) also resolves it, with the client closed.
            if (client.isOpen === false) return;
            log(`Redis ${label} client connected on retry ${n + 1}`);
            onRetryConnected?.();
          },
          () => undefined
        );
      }, delayMs(n + 1));
      timer.unref?.();
    });
    return p;
  };
  return attempt(0);
}

/** Clients whose first ensureClientOpen() connect() attempt has not settled yet. */
const reopening = new WeakSet<object>();

/**
 * Reopen a client found CLOSED (connectWithRetry), unless something already owns its reconnect: a
 * first attempt still in flight, a pending retry, or a self-heal waiting on a late teardown. Cheap
 * enough to call on every client access, so a client closed by a path that schedules no reconnect
 * is reopened by its next caller; concurrent callers start one connect(), not one each.
 */
export function ensureClientOpen(
  client: { connect: () => unknown; isOpen?: boolean },
  label: string,
  delayMs?: (attempt: number) => number
): void {
  if (client.isOpen !== false) return;
  if (reopening.has(client) || connectRetries.has(client) || lateSysReconnects.has(client)) return;
  reopening.add(client);
  log(`Redis ${label} client found closed; reconnecting`);
  void connectWithRetry(client, { label, delayMs })
    .catch(() => undefined)
    .finally(() => reopening.delete(client));
}

/** connectWithRetry for a sys base client. */
export function connectSysClient(
  client: { connect: () => unknown; isOpen?: boolean },
  delayMs: (attempt: number) => number = reconnectDelayMs
): Promise<unknown> {
  return connectWithRetry(client, { label: 'sys', delayMs });
}

/**
 * Force a FULL reconnect of the sysRedis client(s) — the mirror of forceClusterReconnect for
 * the OTHER node-redis client (incident 2026-07-03). A sentinel flap orphaned in-flight commands
 * on the RedisSentinel client and the client never self-healed; a full destroy → connect is the
 * only thing (short of a pod restart) that clears the orphaned in-flight promises.
 *
 * WHY `destroy()`, NOT `close()` (verified against @redis/client@5.8.3 sentinel/index.js):
 *   - RedisSentinel `close()` → `#internal.close()` waits for the per-node reply queues to drain;
 *     the whole reason we're reconnecting is that commands are ORPHANED and never get a reply, so
 *     the queue never empties → `close()` can HANG. Because the watchdog single-flights on
 *     `reconnecting=true` until reconnect settles, a hung close pins it forever — the watchdog
 *     would be permanently dead after its first trigger, failing exactly when it's needed.
 *   - RedisSentinel `destroy()` → `#internal.destroy()` (async) destroys the sentinel client +
 *     master-pool clients + replica-pool clients; each per-node `RedisClient.destroy()` =
 *     `flushAll(new DisconnectsClientError())` + `socket.destroy()`, REJECTING every in-flight
 *     command immediately, and resets its internal `#destroy` flag so the client is reconnectable.
 *     `connect()` then re-runs sentinel discovery (re-resolving the master via the sentinels) and,
 *     with reserveClient:true, re-acquires the reserved master lease — so this is the client's
 *     PROPER reconnect, never a raw socket poke, and the Buffer-mode quirk is untouched (the
 *     derived buffer client shares the same reconnected base).
 *
 * ALL sys base connections are reconnected: on the sentinel path getClient builds TWO 'sys' base
 * clients (serving + the dedicated Buffer-mode one), BOTH feed the aggregate sys inflight counter,
 * so healing only one could leave the counter pinned by the other and the watchdog would never
 * clear the wedge. Each rejected in-flight command runs its done() → decSysInflight() (floored at
 * 0), so the counter drains to ~0; we also reset it up front so the sampled value snaps clean.
 *
 * Any teardown/connect error on one client is non-fatal — the others are still attempted and the
 * watchdog re-arms after the cooldown regardless.
 *
 * Exported (like resolvePeriodicRefresh) so the sentinel destroy→connect correctness can be
 * unit-tested directly without booting a real client.
 */
export async function forceSysReconnect(
  sysClients: any[],
  stepTimeoutMs: number = SELFHEAL_RECONNECT_STEP_TIMEOUT_MS
): Promise<void> {
  // Reset the local inflight counter up front — destroy() rejects every in-flight command, so
  // their done() closures fire as the rejections settle and EACH floored-decrements toward 0.
  // The reset just snaps the watchdog's sampled value clean at the trigger instant.
  resetSysInflight();

  // Every await below is bounded by stepTimeoutMs, so this always settles within a known time and
  // the watchdog's single-flight `reconnecting` flag always clears. Unbounded, a sentinel destroy()
  // first waits out any discovery already running, and connect() retries discovery up to
  // maxCommandRediscovers (16) times a second apart before giving up — at least 16s, plus any
  // connect timeouts along the way, while the master is unreachable.
  for (const client of sysClients) {
    if (!client) continue;
    if (lateSysReconnects.has(client)) {
      // An earlier heal's teardown of this client has not finished; its reconnect is already
      // chained onto it. A second destroy() would wait on the same in-progress discovery and
      // only queue another connect() behind it. If that teardown never settles (the discovery
      // it waits on cannot finish), this client stays skipped — a second destroy() would hang
      // on the same thing, so nothing is lost.
      log('Sys self-heal: skipping a client whose previous teardown is still running');
      continue;
    }
    // The awaitable teardown, if the client has one, and whether it has settled.
    let teardown: Promise<unknown> | undefined;
    let teardownSettled = false;
    try {
      if (typeof client.destroy === 'function') {
        // RedisSentinel.destroy() returns the async #internal.destroy() promise (rejects in-flight
        // commands + tears sockets down); await it so connect() runs on a fully-destroyed client.
        teardown = Promise.resolve(client.destroy());
      } else if (typeof client.disconnect === 'function') {
        teardown = Promise.resolve(client.disconnect());
      } else if (typeof client.close === 'function') {
        // Last resort only: close() can HANG on the wedged queue (see WHY above). Bound it so a
        // hang can't pin reconnecting=true forever; fall through to connect() regardless.
        await Promise.race([
          client.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
      if (teardown) {
        teardown.then(
          () => (teardownSettled = true),
          () => (teardownSettled = true)
        );
        await withTimeout(
          teardown,
          stepTimeoutMs,
          `teardown did not settle within ${stepTimeoutMs}ms`
        );
      }
    } catch (err) {
      log(
        `Sys self-heal: teardown threw (continuing to reconnect): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    if (teardown && !teardownSettled) {
      // The teardown is still running. A sentinel destroy() first waits for any discovery in
      // progress and only then closes the client, so connect() now would be refused ("already
      // attempting to open") and the late-finishing destroy() would then leave the client CLOSED
      // for good — every sys command failing at once, too fast for the sys watchdog's inflight
      // trigger to ever see. Reconnect when the teardown finishes instead, in the background.
      const pending = teardown;
      lateSysReconnects.add(client);
      // The guard covers the pending TEARDOWN only, and is released the moment it settles — not
      // after connect(). RedisSentinel (5.8.3, reserveClient) takes a reserved lease from a pool of
      // masterPoolSize (2) on every connect() and destroy() never returns it, so from a client's
      // second reconnect on, connect() can wait forever on that pool even though the client works;
      // holding the guard across connect() would skip this client in every later heal. (6.3.0's
      // destroy() returns the reserved lease, but a connect() can still outlast the step.)
      void pending
        .catch(() => undefined)
        .finally(() => lateSysReconnects.delete(client))
        .then(() => connectSysClient(client))
        .then(
          () => log('Sys self-heal: reconnected after a late teardown'),
          (err: unknown) =>
            log(
              `Sys self-heal: reconnect after a late teardown failed: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
        );
      continue;
    }
    try {
      await withTimeout(
        connectSysClient(client),
        stepTimeoutMs,
        `connect() did not settle within ${stepTimeoutMs}ms`
      );
    } catch (err) {
      // Non-fatal: a connect() that timed out keeps running, and one that failed and left the
      // client closed is retried in the background (connectSysClient). The watchdog re-arms after
      // the cooldown.
      log(
        `Sys self-heal: reconnect() threw (background retry continues): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
}

/** The config fields the sys self-heal watchdog reads. */
export type SysSelfHealSettings = Pick<
  RedisConfig,
  | 'sysSelfHealEnabled'
  | 'sysSelfHealInflightThreshold'
  | 'sysSelfHealSustainedMs'
  | 'sysSelfHealCooldownMs'
  | 'sysSelfHealReconnectJitterMs'
  | 'sysSelfHealTimeoutThreshold'
  | 'sysSelfHealTimeoutWindowMs'
>;

/**
 * Build the sys (sysRedis / Sentinel) self-heal watchdog — the mirror of startClusterSelfHeal for
 * the OTHER node-redis client. REUSES the generic ClusterSelfHealWatchdog (it's client-agnostic:
 * a config + injected getInflight/getDeadlineHits/reconnect/onReconnect), so both triggers share
 * one cooldown, one single-flight guard, one jitter and one reconnect path (forceSysReconnect).
 *
 * TWO TRIGGERS:
 *  - SUSTAINED INFLIGHT (incident 2026-07-03): the wedge climbs inflight monotonically. 🔴 That
 *    only holds while the sys per-command backstop (REDIS_SYS_COMMAND_TIMEOUT_MS) is LONGER than
 *    the sustained window and the in-flight cap is ABOVE the inflight threshold: a shorter deadline
 *    drains inflight into a sawtooth before the window fills (exactly how the cluster watchdog went
 *    blind), and a lower cap keeps inflight under the threshold. env.ts refuses both.
 *  - TIMEOUT RATE (2026-10-18), via the watchdog's deadline-hit slot: at least
 *    REDIS_SYS_SELFHEAL_TIMEOUT_THRESHOLD backstop timeouts within
 *    REDIS_SYS_SELFHEAL_TIMEOUT_WINDOW_MS with NO successful sys command in that window
 *    (./sys-timeouts): what heals a wedged low-traffic app, whose in-flight count never gets near
 *    the threshold. Reported as trigger="deadline".
 *
 * startSysSelfHeal passes the module config.
 */
export function createSysSelfHealWatchdog(
  sysClients: any[],
  settings: SysSelfHealSettings
): ClusterSelfHealWatchdog {
  return new ClusterSelfHealWatchdog(
    {
      enabled: settings.sysSelfHealEnabled,
      inflightThreshold: settings.sysSelfHealInflightThreshold,
      sustainedMs: settings.sysSelfHealSustainedMs,
      cooldownMs: settings.sysSelfHealCooldownMs,
      deadlineHitThreshold: settings.sysSelfHealTimeoutThreshold,
      deadlineHitWindowMs: settings.sysSelfHealTimeoutWindowMs,
      reconnectJitterMs: settings.sysSelfHealReconnectJitterMs,
      label: 'Sys',
    },
    {
      getInflight: () => getSysInflight(),
      getDeadlineHits: (windowMs: number) => countSysTimeoutsWithoutSuccess(windowMs),
      resetDeadlineHits: () => resetSysTimeouts(),
      reconnect: () => forceSysReconnect(sysClients),
      log,
      onReconnect: (inflightAtTrigger: number, trigger: ClusterSelfHealTrigger) => {
        // client="sys" label so a rising series confirms the SENTINEL client healed (vs cluster).
        getRedisMetrics()?.redisSelfHealReconnectCounter?.inc({ trigger, client: 'sys' });
        log(
          `Sys self-heal RECONNECT fired [trigger=${trigger}, inflight=${inflightAtTrigger}, inflightThreshold=${settings.sysSelfHealInflightThreshold}, sustainedMs=${settings.sysSelfHealSustainedMs}, timeoutThreshold=${settings.sysSelfHealTimeoutThreshold}, timeoutWindowMs=${settings.sysSelfHealTimeoutWindowMs}, clients=${sysClients.length}]`
        );
      },
    }
  );
}

/**
 * Start the sys self-heal watchdog (createSysSelfHealWatchdog with the module config) on
 * REDIS_SYS_SELFHEAL_CHECK_INTERVAL_MS. REDIS_SYS_SELFHEAL_ENABLED=false disables it entirely.
 * Started once per process (guarded by sysSelfHealInterval).
 */
function startSysSelfHeal(sysClients: any[]): ClusterSelfHealWatchdog {
  const watchdog = createSysSelfHealWatchdog(sysClients, config);

  if (!config.sysSelfHealEnabled) {
    log('Sys self-heal watchdog DISABLED (REDIS_SYS_SELFHEAL_ENABLED=false)');
    return watchdog;
  }

  const interval = Math.max(250, config.sysSelfHealCheckIntervalMs);
  sysSelfHealInterval = setInterval(() => {
    try {
      // Publish what the timeout-rate trigger SEES before ticking (as the cluster watchdog does).
      getRedisMetrics()?.redisSelfHealDeadlineHitsWindow?.set(
        { client: 'sys' },
        countSysTimeoutsWithoutSuccess(config.sysSelfHealTimeoutWindowMs)
      );
      watchdog.tick();
    } catch (err) {
      log(`Sys self-heal tick error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, interval);
  // Don't keep the event loop alive for the watchdog on a graceful process exit.
  sysSelfHealInterval.unref?.();
  log(
    `Sys self-heal watchdog ENABLED [inflightThreshold=${config.sysSelfHealInflightThreshold}, sustainedMs=${config.sysSelfHealSustainedMs}, timeoutThreshold=${config.sysSelfHealTimeoutThreshold}, timeoutWindowMs=${config.sysSelfHealTimeoutWindowMs}, reconnectJitterMs=${config.sysSelfHealReconnectJitterMs}, cooldownMs=${config.sysSelfHealCooldownMs}, checkMs=${interval}, clients=${sysClients.length}]`
  );
  return watchdog;
}

/**
 * Parse cluster node URLs from environment variable.
 * Falls back to single URL if REDIS_CLUSTER_NODES is not set.
 */
function parseClusterNodes(fallbackUrl: string): { url: string }[] {
  if (config.clusterNodes) {
    const nodes = config.clusterNodes
      .split(',')
      .map((nodeUrl) => nodeUrl.trim())
      .filter(Boolean)
      .map((nodeUrl) => {
        const url = new URL(nodeUrl);
        return { url: `${url.protocol}//${url.host}` };
      });

    if (nodes.length > 0) {
      log(`Using ${nodes.length} cluster root nodes from REDIS_CLUSTER_NODES`);
      return nodes;
    }
  }

  log('Using single cluster root node from REDIS_URL');
  return [{ url: fallbackUrl }];
}

// Shape of the prom metric handles the app publishes on globalThis (see '~/server/prom/client').
// Read at runtime WITHOUT a static prom-client import so this (client-bundle-reachable) module
// never drags prom-client's fs/cluster requires into the client bundle. Undefined until the
// app's prom module has loaded server-side (always true by the time real commands run);
// instrumentation simply no-ops until then (leak-free).
//
// 🔴 EXPORTED SO THE PUBLISHER CAN BE CHECKED AGAINST IT — a type export only, erased at build, so
// it adds nothing to any bundle. Every read below is optional-chained, so a handle THIS package
// reads and the app never publishes is a metric that is silently dead: no throw, no warning, and a
// permanently empty series that looks exactly like "the feature is off". No runtime test on either
// side can see it — this package's own suite installs a FAKE bridge (rightly: it is testing the
// client, not the app), and the app's bridge test compares the published object against a
// hand-written ledger that the same person edits. So the app pins its published object against
// this type at COMPILE time instead: see the `redisMetricsBridge` const in
// `src/server/prom/client.ts`. Adding a field here without publishing it there is a type error.
export type RedisMetricsBridge = {
  redisCommandsInflight: {
    inc: (labels: { client: string }) => void;
    dec: (labels: { client: string }) => void;
  };
  // NOTE ON SCOPE: this histogram closes when the redis ROUND TRIP closes — inside the command
  // wrapper's done() below. It deliberately does NOT include the packed decode (msgpack unpack,
  // and brotli-decompress on the compress-aware read paths), which runs afterwards in
  // client.packed.get/mGet. Do not read it as a decode cost: a compressed value is SMALLER on
  // the wire, so enabling compression makes this histogram look BETTER while adding codec work
  // it cannot see. `packedCodecDuration` is the metric for that.
  redisCommandDuration: { observe: (labels: { client: string }, value: number) => void };
  // Duration of the brotli codec on the compress-aware packed paths, by `op` and `cache_name`.
  // Wall clock as the caller sees it — threadpool queue wait and event-loop delay included, so
  // wider than codec work; see PackedCodecTimer in ./packed-compression.
  // Optional (like the newer handles below) so an app that has not published it still works.
  packedCodecDuration?: {
    observe: (labels: { op: 'compress' | 'decompress'; cache_name: string }, value: number) => void;
  };
  sysredisSentinelTopologyChangesCounter: {
    labels: (labels: Record<string, string>) => { inc: () => void };
  };
  sysredisSentinelClientErrorsCounter: {
    labels: (labels: Record<string, string>) => { inc: () => void };
  };
  // FIX #1 self-heal reconnect counter (labeled by `trigger`: 'deadline' | 'inflight'). Read via the
  // globalThis bridge so this client-bundle-reachable module avoids a static prom-client import (which
  // drags in fs/cluster). May be undefined until prom/client loads server-side; callers null-check.
  redisSelfHealReconnectCounter?: { inc: (labels: { trigger: string; client: string }) => void };
  // The watchdog's OWN observation: the in-process slow-settle count it samples each tick (the
  // deadline-hit window). Exposed so we can SEE what the watchdog sees, distinct from the
  // redis_command_duration histogram — diagnosing the 2026-07-06 wedge was hard precisely because
  // this was invisible. Set each watchdog tick (client="cluster"; client="sys" carries the sys
  // timeout-rate trigger's count).
  redisSelfHealDeadlineHitsWindow?: { set: (labels: { client: string }, value: number) => void };
  // Cluster routing retry-after-rediscover counter (the topology-churn 500 wave). Read via the
  // same globalThis bridge so this client-bundle-reachable module avoids a static prom import.
  redisRoutingRetryCounter?: { inc: (labels: { result: 'recovered' | 'exhausted' }) => void };
  // sys READONLY retry outcome counter (./sys-readonly-retry), same bridge and label shape.
  redisSysReadonlyRetryCounter?: { inc: (labels: { result: 'recovered' | 'exhausted' }) => void };
  // Errors emitted by each node-level connection, by client, node and kind (./client-errors).
  redisClientErrorCounter?: { inc: (labels: RedisClientErrorLabels) => void };
};

function getRedisMetrics(): RedisMetricsBridge | undefined {
  return (globalThis as unknown as { __civitaiRedisMetrics?: RedisMetricsBridge })
    .__civitaiRedisMetrics;
}

/**
 * Label value used when a compress-aware call site did not name its cache. Not every packed
 * caller has a bounded name to give (an ad-hoc key would be unbounded cardinality), and prom
 * needs the label present on every sample of the series, so it is spelled explicitly rather
 * than left off.
 */
export const PACKED_CODEC_UNNAMED_CACHE = 'unknown';

/**
 * Build the codec timing callback handed to compressPacked/decompressPacked. The bridge is read
 * PER CALL (not captured once) because it is published by the app's prom module after this
 * module loads — capturing it at client-construction time would pin `undefined` forever.
 *
 * 🔴 THE try/catch IS LOAD-BEARING, not defensive habit. This callback runs INSIDE
 * `decompressPacked`, which runs inside `safeUnpackCompressed`'s try — and that catch does not
 * mean "something went wrong", it means "THE STORED BYTES ARE CORRUPT", so it logs, UNLINKS the
 * key and returns null. Without this guard a prom fault (a duplicate-metric registration, a bad
 * label value, an exhausted registry) would therefore turn a perfectly valid cache entry into a
 * miss AND delete it, on every read, for as long as the fault lasted — an observability change
 * silently becoming a cache-eviction bug. The compress side is milder but the same shape: a throw
 * there escapes `packed.set` and fails the write.
 *
 * Guarding here rather than at the three call sites is deliberate: one predicate, both ops, every
 * caller — a second copy is how the two drift apart.
 *
 * 🔴 AND IT LEAVES A BREADCRUMB, because swallowing silently is its own failure. A bridge whose
 * `observe()` throws on every call produces a histogram that never has data — which is EXACTLY what
 * "no cache opted into compress" looks like, on the one metric that exists to answer whether
 * compression is worth its cost. A reassuring zero is indistinguishable from a probe wired to
 * nothing, so the catch says so once, rate-limited (a throwing bridge throws on every codec call;
 * an unthrottled line would be per-cache-read log spam).
 *
 * Two honest limits on that breadcrumb. It goes to `log()`, this module's GENERAL-PURPOSE debug
 * logger — the same one used for topology, deadline and fail-open lines, among many messages in
 * this file, so a distinct line here is unremarkable. NO COUNT IS ASSERTED, deliberately: this
 * sentence has carried a figure twice and been wrong both times ("~20", then "35", the second
 * landing in a commit made solely to correct the first and not surviving its own head either). The
 * only claim the number ever supported is that this logger already carries plenty of unrelated
 * traffic, which needs no figure — while a count of log sites drifts on every edit and nothing
 * checks it, so it is exactly the kind of fact a comment should not assert. (An earlier revision
 * claimed the opposite thing too — that the logger on this path "reports corrupt entry" and so
 * could not be used. That was simply false: the corrupt-entry line is `Packed (compressed) unpack
 * failed, evicting bad cache entry` in `safeUnpackCompressed` below, one message among that
 * logger's many — not the logger's identity.) But `log()` defaults to a NO-OP and is only wired by
 * the app shim (`createLogger('redis')`), itself gated on the app's LOGGING config — so this is a
 * breadcrumb for whoever goes looking, not an alert. Nothing here pages anyone.
 */

/** At most one observe-failure line per this many ms, per process. */
const PACKED_CODEC_OBSERVE_LOG_INTERVAL_MS = 60_000;
let packedCodecObserveFailures = 0;
let packedCodecObserveLastLoggedAt = 0;

function packedCodecTimer(cacheName?: string): PackedCodecTimer {
  const cache_name = cacheName ?? PACKED_CODEC_UNNAMED_CACHE;
  return (op, seconds) => {
    try {
      getRedisMetrics()?.packedCodecDuration?.observe({ op, cache_name }, seconds);
    } catch (err) {
      // Metrics must never fail a read or a write. A lost sample is a gap in a graph; a throw
      // here would be a deleted cache entry (see above). So it is swallowed — but counted, and
      // reported at most once a minute so the gap is attributable instead of mysterious.
      packedCodecObserveFailures += 1;
      // 🔴 THE BREADCRUMB IS ITSELF WRAPPED, so this catch stays TOTAL. Everything between here and
      // the closing brace can throw: `log` is INJECTED BY THE APP and is therefore arbitrary code,
      // and `String(err)` invokes a `toString`/`Symbol.toPrimitive` on a value we did not
      // construct. A throw escaping from inside this handler escapes into `safeUnpackCompressed`'s
      // catch exactly as the original would have, and that catch UNLINKS THE KEY — so an
      // unprotected line in the REPORTING path reintroduces the whole observability-becomes-cache-
      // eviction bug the outer catch exists to stop, one layer further in and on a rarer input.
      // Low reachability is not totality; the nesting is what makes it total.
      try {
        const now = Date.now();
        if (now - packedCodecObserveLastLoggedAt >= PACKED_CODEC_OBSERVE_LOG_INTERVAL_MS) {
          packedCodecObserveLastLoggedAt = now;
          log(
            `packed codec metrics observe FAILED and was swallowed — packed_codec_duration_seconds is losing samples [op=${op}, cache_name=${cache_name}, failures=${packedCodecObserveFailures}]: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      } catch {
        // Reporting the swallow must never be worse than the swallow itself, and there is nothing
        // left to report TO — the reporter is what just failed. The failure count above is still
        // incremented, so a later successful line carries it.
      }
    }
  };
}

/**
 * Test seam for the rate-limited observe-failure breadcrumb above: the throttle state is
 * module-scoped and per-process, so a suite that exercises the catch twice cannot otherwise tell
 * "throttled" from "never logged". Not used by production code.
 */
export function __resetPackedCodecObserveFailureState() {
  packedCodecObserveFailures = 0;
  packedCodecObserveLastLoggedAt = 0;
}

/**
 * Attach observability listeners to a Sentinel client: log + count topology changes and
 * sub-client errors, labeled {type, host, deployment}. Counters come from the injected prom
 * bridge (noop fallback), so the package stays free of a static prom import.
 */
export function attachSysSentinelListeners(
  client: { on: (event: string, listener: (e: any) => void) => unknown },
  ctx: {
    deployment: string;
    log: (msg: string, ...rest: unknown[]) => void;
    topologyCounter: { labels: (labels: Record<string, string>) => { inc: () => void } };
    errorCounter: { labels: (labels: Record<string, string>) => { inc: () => void } };
    /** Also handed each sub-client error, unwrapped, with its node address. Must not throw. */
    onSubClientError?: (error: unknown, node: string) => void;
  }
) {
  // @redis/client emits SENTINE_LIST_CHANGE (sic) on every sentinel scan, carrying only the list
  // size; log it only when the size moves. The Symbol seed makes the first event always log, even
  // without a size.
  let lastSentinelListSize: unknown = Symbol('no sentinel list size seen');
  client.on('topology-change', (event: any) => {
    const { type: eventType, node } = event ?? {};
    const host = node?.host ?? '?';
    const port = node?.port ?? '?';
    const unchangedSentinelList =
      eventType === 'SENTINE_LIST_CHANGE' && event.size === lastSentinelListSize;
    if (eventType === 'SENTINE_LIST_CHANGE') lastSentinelListSize = event.size;
    if (!unchangedSentinelList) {
      ctx.log(
        `Redis sentinel topology change [type=${
          eventType ?? 'unknown'
        }, host=${host}, port=${port}]`,
        event
      );
    }
    ctx.topologyCounter
      .labels({
        type: String(eventType ?? 'unknown'),
        host: String(host),
        deployment: ctx.deployment,
      })
      .inc();
  });
  // Sub-client errors arrive as `error` (passthroughClientErrorEvents: true). RedisSentinel never
  // re-emits its internal `client-error` event, so a `client-error` listener here would see nothing.
  client.on('error', (err: unknown) => {
    const sub = sentinelSubClientError(err);
    if (!sub) return; // any other error is logged by getBaseClient's generic listener
    try {
      ctx.onSubClientError?.(sub.error, `${sub.host}:${sub.port}`);
    } catch {
      // Runs inside the sub-client's socket handler; a throw here would escape into it.
    }
    ctx.log(
      `Redis sentinel sub-client error [type=${sub.type}, host=${sub.host}, port=${sub.port}]`,
      sub.error
    );
    ctx.errorCounter.labels({ type: sub.type, host: sub.host, deployment: ctx.deployment }).inc();
  });
}

/**
 * The error of one of a RedisSentinel's own connections (master, replica or Sentinel), as it
 * forwards it with `passthroughClientErrorEvents: true`. @redis/client 6.3.0 (sentinel/index.js
 * `transform`) wraps it as `new Error(`${Kind} Client (${host}:${port}): ${message}`, { cause })`
 * with Kind one of Master, Replica, Sentinel. Returns undefined for any other error.
 */
export function sentinelSubClientError(
  err: unknown
):
  | { type: 'MASTER' | 'REPLICA' | 'SENTINEL'; host: string; port: string; error: unknown }
  | undefined {
  if (!(err instanceof Error)) return undefined;
  const m = /^(Master|Replica|Sentinel) Client \((.+):(\d+)\): /.exec(err.message);
  if (!m) return undefined;
  return {
    type: m[1].toUpperCase() as 'MASTER' | 'REPLICA' | 'SENTINEL',
    host: m[2],
    port: m[3],
    error: err.cause ?? err,
  };
}

/**
 * Per-command chokepoint knobs. Default to the module `config` in production; a test can inject
 * them so `instrumentCommands` is exercisable against a fake client WITHOUT booting the factory
 * (which eagerly connects). All optional — omitted values fall back to `config` (then a safe 0).
 */
export interface InstrumentCommandsOptions {
  deadlineMs?: number;
  /** Single-node cache client: how long a command waits for the connection before it is refused. */
  readyWaitMs?: number;
  slowCommandMs?: number;
  routingRetryEnabled?: boolean;
  routingRetryMax?: number;
  routingRetryBackoffMs?: number;
  routingRetryBackoffMaxMs?: number;
  /** Sys client: per-command wall-clock backstop (ms). <= 0 disables. */
  sysDeadlineMs?: number;
  /** Sys client: reject new commands while this many are already in flight. <= 0 disables. */
  sysInflightCap?: number;
  /** Sys client: retry writes rejected with READONLY (./sys-readonly-retry). */
  sysReadonlyRetryEnabled?: boolean;
  /** Sys client: delay before each READONLY retry (ms). */
  sysReadonlyRetryBackoffMs?: readonly number[];
}

/**
 * The per-command bookkeeping every instrumented command shares — the ONE place it lives, so a
 * routed command (instrumentCommands) and a pipelined batch (trackClusterCommands) cannot drift.
 * Counts `count` commands as started now, and returns `done`, which settles all of them.
 */
function startCommandAccounting(
  clientLabel: 'cluster' | 'sys',
  count: number,
  slowCommandMs: number
): () => void {
  const labels = { client: clientLabel } as const;
  // Capture the metric handles ONCE so inc/dec stay balanced even if the app's prom module loads
  // mid-flight (a dec without its inc would drive the gauge negative).
  const metrics = getRedisMetrics();
  for (let i = 0; i < count; i++) {
    metrics?.redisCommandsInflight.inc(labels);
    // Mirror the gauge into the local counter the self-heal watchdog samples. Each client kind
    // has its OWN floored counter (cluster / sys) so its watchdog can sample it without a prom dep.
    if (clientLabel === 'cluster') incClusterInflight();
    else incSysInflight();
  }
  const start = Date.now();
  let dec = false; // per-closure guard so a double-settle (shouldn't happen) can't double-dec
  return () => {
    const durationMs = Date.now() - start;
    if (!dec) {
      // FLOORED decrement (dec{Cluster,Sys}Inflight clamp at 0). The per-closure `dec` guard
      // above only stops THIS closure decrementing twice — it does NOT stop N distinct rejected
      // closures (e.g. the burst destroy() rejects after a heal) decrementing past 0. The floor
      // is what keeps the counter accurate post-heal so the watchdog can re-arm.
      for (let i = 0; i < count; i++) {
        if (clientLabel === 'cluster') decClusterInflight();
        else decSysInflight();
      }
      dec = true;
    }
    for (let i = 0; i < count; i++) {
      metrics?.redisCommandsInflight.dec(labels);
      // ROUND TRIP ONLY — this closes here, so it excludes the packed DECODE (msgpack unpack, and
      // brotli-decompress on the compress-aware paths), which runs afterwards in
      // client.packed.get/mGet. Not changed deliberately: the codec has its own histogram
      // (packedCodecDuration). See the note on redisCommandDuration in RedisMetricsBridge.
      metrics?.redisCommandDuration.observe(labels, durationMs / 1000);
      // SELF-HEAL SIGNAL (cluster client only): record a wedge "hit" whenever a cluster command's
      // OBSERVED settle duration reaches the slow threshold — the SAME settle-time observation as
      // the duration histogram above. This is the 2026-07-06 fix: it REPLACES the old
      // withCommandDeadline.onTimeout recorder, which fired only when the 15s deadline REAPED a
      // still-hanging command. During that fleet wedge the slow cluster commands settled on their
      // own past the deadline (~29s), so onTimeout never fired and the deadline-hit trigger stayed
      // silent while the histogram plainly showed ~4/s > 15s commands. Recording at settle time is
      // sawtooth-immune (a rate of slow settles, not an inflight level) and covers BOTH wedge
      // shapes: a deadline-reaped orphan settles at ~deadlineMs, a self-settling command at ~29s —
      // both >= the slow threshold. sysRedis (single-node) is deliberately untouched (#2556/#2586).
      if (clientLabel === 'cluster') recordClusterCommandSettle(durationMs, slowCommandMs);
    }
  };
}

/**
 * Account a batch of `count` CLUSTER commands that is sent outside `_execute` (the pipelined
 * multi-key GET talks to a node client directly, so instrumentCommands never sees it) exactly as
 * `count` separate commands would be: `count` on the inflight gauge and on the self-heal inflight
 * counter while it runs, one deadline over the batch, and on settle `count` duration samples and
 * `count` slow-settle observations. So a stuck 200-key read still looks like 200 stuck commands
 * to the wedge signals.
 *
 * Exported (with injectable `opts`) for tests.
 */
export function trackClusterCommands<T>(
  count: number,
  run: () => Promise<T>,
  opts: { deadlineMs?: number; slowCommandMs?: number } = {}
): Promise<T> {
  const deadlineMs = opts.deadlineMs ?? config?.clusterCommandTimeoutMs ?? 0;
  const slowCommandMs = opts.slowCommandMs ?? config?.clusterSelfHealSlowCommandMs ?? 0;
  const done = startCommandAccounting('cluster', count, slowCommandMs);
  let executed: Promise<T>;
  try {
    executed = run();
  } catch (err) {
    executed = Promise.reject(err);
  }
  return withCommandDeadline(executed, deadlineMs).finally(done);
}

const CACHE_READY_WAIT_MS = 2_000;

/**
 * Wrap the per-client command chokepoint so EVERY command is counted in the inflight gauge
 * and timed. The chokepoint differs by kind: SINGLE client -> `sendCommand`; CLUSTER client
 * -> `_execute` (typed methods route through it, not the top-level sendCommand). The cluster
 * command is additionally raced against `withCommandDeadline` so a never-settling `_execute`
 * still reaches done() (gauge dec'd, handler unparked) AND records a self-heal slow-settle hit
 * from done() when its observed duration crosses the slow threshold.
 *
 * Exported (with injectable `opts`) so the self-heal SLOW-SETTLE recording path can be unit-tested
 * end-to-end against a fake `_execute` — the 2026-07-06 regression driver.
 */
export function instrumentCommands(
  client: any,
  clientLabel: 'cluster' | 'sys',
  opts: InstrumentCommandsOptions = {}
) {
  const self = client?._self ?? client;
  if (!self) return;
  // Detect the real chokepoint by capability: a 'cache' client is a CLUSTER (wrap `_execute`)
  // only when REDIS_CLUSTER is on; otherwise it's a plain single client (wrap `sendCommand`).
  const isClusterClient = typeof self._execute === 'function';
  const methodName = isClusterClient ? '_execute' : 'sendCommand';
  const original = self[methodName];
  if (typeof original !== 'function') {
    log(`Redis instrumentation: ${methodName} not found on ${clientLabel} client`);
    return;
  }
  const wrapWithDeadline = isClusterClient && clientLabel === 'cluster';
  // The cache-command deadline covers the single-node cache client too, not just the cluster.
  const cacheDeadline = clientLabel === 'cluster';
  // A single client has no offline queue (disableOfflineQueue), so the single-node cache client
  // waits here for the connection instead: a command whose wait runs out is refused unsent, never
  // replayed on reconnect after its caller gave up (a late cache write could undo an invalidation).
  const readyWaitMs =
    clientLabel === 'cluster' && !isClusterClient ? opts.readyWaitMs ?? CACHE_READY_WAIT_MS : 0;
  const deadlineMs = opts.deadlineMs ?? config?.clusterCommandTimeoutMs ?? 0;
  // Self-heal SLOW-SETTLE threshold (cluster only): a command whose observed settle duration
  // reaches this counts as a wedge hit for the deadline-hit trigger. Sourced at SETTLE time (done)
  // so it can't diverge from redis_command_duration_seconds the way the old onTimeout-only path did.
  const slowCommandMs = opts.slowCommandMs ?? config?.clusterSelfHealSlowCommandMs ?? 0;
  const routingRetryEnabled =
    opts.routingRetryEnabled ?? config?.clusterRoutingRetryEnabled ?? false;
  const routingRetryMax = opts.routingRetryMax ?? config?.clusterRoutingRetryMax ?? 0;
  const routingRetryBackoffMs =
    opts.routingRetryBackoffMs ?? config?.clusterRoutingRetryBackoffMs ?? 0;
  const routingRetryBackoffMaxMs =
    opts.routingRetryBackoffMaxMs ?? config?.clusterRoutingRetryBackoffMaxMs ?? 0;
  // Sys client bounds. node-redis's own commandsQueueMaxLength never sees the commands that wait
  // INSIDE RedisSentinel (for a master lease or a rediscovery), which is where they piled up
  // without limit when the sys master moved; this wrapper sees every command. What the cap counts
  // is callers still waiting: once the backstop reaps a command its caller is released, but the
  // command itself may stay parked inside RedisSentinel until it reconnects. So during a long
  // stall the cap bounds the RATE at which parked work grows (about cap per backstop), and the
  // sys self-heal reconnect is what clears it.
  const sysDeadlineMs =
    clientLabel === 'sys' ? opts.sysDeadlineMs ?? config?.sysCommandTimeoutMs ?? 0 : 0;
  const sysInflightCap =
    clientLabel === 'sys' ? opts.sysInflightCap ?? config?.sysCommandsQueueMaxLength ?? 0 : 0;
  // This connection's own timeout/success record for the sys self-heal (./sys-timeouts).
  const sysTimeouts = clientLabel === 'sys' ? createSysTimeoutRecord() : undefined;
  // Sentinel client only: it re-resolves the master when a command fails with READONLY, so a
  // retry can reach the new primary. A single-node client keeps its one connection, so READONLY
  // there means it points at a replica and retrying the same address cannot help.
  const sysReadonlyRetry =
    clientLabel === 'sys' &&
    isClusterClient &&
    (opts.sysReadonlyRetryEnabled ?? config?.sysReadonlyRetryEnabled ?? true);
  // A pipeline that hits READONLY may already have applied earlier writes, so this wrapper never
  // retries one.
  if (sysReadonlyRetry && typeof self._executePipeline === 'function') {
    const originalPipeline = self._executePipeline;
    self._executePipeline = function (this: any, ...args: any[]) {
      return withoutSysReadonlyRetry(() => originalPipeline.apply(this, args));
    };
  }
  self[methodName] = function (this: any, ...args: any[]) {
    if (sysInflightCap > 0 && getSysInflight() >= sysInflightCap) {
      return Promise.reject(
        new Error(`sysRedis in-flight cap reached (${sysInflightCap}); command rejected`)
      );
    }
    const done = startCommandAccounting(clientLabel, 1, slowCommandMs);

    // Run the underlying command, capturing a SYNCHRONOUS routing throw (the getSlotRandomNode
    // TypeError fires synchronously during node selection BEFORE dispatch) as a rejection so the
    // retry guard below sees it uniformly with an async reject. Defined as a thunk so the routing
    // guard can re-invoke it for a retry — safe because a transient routing error means the
    // command NEVER reached a node (no double-execution).
    const send = () =>
      new Promise<any>((resolve, reject) => {
        try {
          resolve(original.apply(this, args));
        } catch (err) {
          reject(err);
        }
      });
    const runOnce = () =>
      self.isReady !== false || readyWaitMs <= 0
        ? send()
        : waitForRedisReady(self, readyWaitMs).then((ready) =>
            ready
              ? send()
              : Promise.reject(new Error(`redis cache client not connected after ${readyWaitMs}ms`))
          );

    // Retry-after-rediscover for the TRANSIENT cluster-routing throw — CLUSTER client ONLY (the
    // topology-churn 500 wave #2665 doesn't cover; see cluster-routing-retry.ts). Sits AROUND
    // node selection, INSIDE the single inflight inc/dec + deadline accounting: the retried
    // attempts are SEQUENTIAL (await), never overlapping, so this is ONE inflight unit regardless
    // of retries (no double-count, done() fires exactly once). Non-cluster clients
    // (wrapWithDeadline=false) get no routing guard. Default-on; the
    // REDIS_CLUSTER_ROUTING_RETRY_ENABLED=false kill-switch passes runOnce() straight through.
    // The `rediscover` hook is a FIRE-AND-FORGET nudge: triggerTopologyRediscovery returns
    // undefined (it does not await the rediscover promise), so the guard's backoff — not this call —
    // is what gives the in-flight slot-map refresh time to settle before the retry.
    const executed: Promise<any> = wrapWithDeadline
      ? withClusterRoutingRetry(runOnce, {
          // Env-driven knobs (a pure module can't read env itself; client.ts injects config here,
          // resolved once above so instrumentCommands stays testable with injected opts).
          enabled: routingRetryEnabled,
          maxRetries: routingRetryMax,
          backoffMs: [routingRetryBackoffMs, routingRetryBackoffMaxMs],
          rediscover: () => triggerTopologyRediscovery(self, 'routing-retry'),
          onResult: (result) => getRedisMetrics()?.redisRoutingRetryCounter?.inc({ result }),
        })
      : sysReadonlyRetry && isSysReadonlyRetryAllowed()
      ? withSysReadonlyRetry(runOnce, {
          backoffMs: opts.sysReadonlyRetryBackoffMs,
          onResult: (result, retries) => {
            getRedisMetrics()?.redisSysReadonlyRetryCounter?.inc({ result });
            log(`sysRedis READONLY retry ${result} after ${retries} retries`);
          },
        })
      : runOnce();

    // Bound the cache command (cacheDeadline) so a never-settling one still reaches done()
    // (gauge dec'd, handler unparked). No-op when the deadline env is 0/disabled. The sys
    // client gets its own, longer backstop (REDIS_SYS_COMMAND_TIMEOUT_MS — longer than the sys
    // watchdog's sustained window, see env.ts). withCommandDeadline reaps the late
    // rejection of the orphaned command so it can't surface as an unhandledRejection.
    // Layered OUTSIDE the routing retry so the 15s deadline bounds the WHOLE retried sequence
    // (the bounded ~50ms+150ms backoff is well inside it). The self-heal wedge signal is NO
    // LONGER sourced from this deadline's reap (onTimeout) — done() records it from the observed
    // settle duration instead (see the recordClusterCommandSettle call above), so the trigger
    // fires whether or not the deadline actually reaps the command (2026-07-06 fix).
    // Sys self-heal TIMEOUT-RATE signal (./sys-timeouts): the backstop records each timeout it
    // fires, and every command whose underlying call fulfils — even after its caller was released —
    // records a success, which holds the trigger off.
    if (sysTimeouts)
      executed.then(
        () => sysTimeouts.recordSuccess(),
        () => undefined
      );
    const settled = cacheDeadline
      ? withCommandDeadline(executed, deadlineMs)
      : sysDeadlineMs > 0
      ? withTimeout(
          executed,
          sysDeadlineMs,
          `sysRedis command timed out after ${sysDeadlineMs}ms`,
          () => sysTimeouts?.recordTimeout()
        )
      : executed;
    return settled.finally(done);
  };
}

function getBaseClient(type: 'cache' | 'system') {
  log(`Creating Redis client (${type})`);

  const REDIS_URL = type === 'system' ? config.sysUrl : config.url;
  const url = new URL(REDIS_URL);
  const connectionUrl = `${url.protocol}//${url.host}`;

  // socketTimeout is scoped PER client kind. The CLUSTER (cache) client carries the 504-cascade
  // structural fix; the SYSTEM client is single-node + mostly idle and the same aggressive
  // teardown against the flaky sysRedis backend converted a transient half-open into a reconnect
  // storm (#2556/#2586) — so it defaults to 0 (disabled) and relies on the two guards below.
  const isSystem = type === 'system';
  const socketTimeoutMs = isSystem ? config.sysSocketTimeoutMs : config.socketTimeoutMs;

  // Guards for the single client. (1) is sys-only; (2) also covers a single-node cache client, which
  // waits for its connection in instrumentCommands instead (cluster node clients keep the defaults):
  // 1. commandsQueueMaxLength — with socketTimeout disabled a silent half-open is only cleared
  //    by OS TCP keepalive (minutes); the cap fast-fails new commands so the reply queue can't
  //    grow unbounded toward OOM (fail-open callers catch the rejection).
  // 2. disableOfflineQueue — while RECONNECTING, node-redis would buffer commands; under load
  //    that buffer fills before the reconnect handshake (which uses the SAME queue) can enqueue,
  //    starving recovery into a permanent wedge. Rejecting offline commands keeps room for it.
  const commandsQueueMaxLength =
    isSystem && config.sysCommandsQueueMaxLength > 0 ? config.sysCommandsQueueMaxLength : undefined;

  // System redis is single-node, OR — when REDIS_SYS_SENTINELS is set — a Sentinel-discovered
  // HA topology. Cache redis is cluster or single-node based on REDIS_CLUSTER.
  const isCluster = type === 'cache' && config.cluster;
  const isSysSentinel = type === 'system' && !!config.sysSentinels;

  // Cluster only: recover from a node changing address (see ./cluster-reconnect). Late-bound to
  // the cluster client, which is created below with this strategy in its node defaults.
  // REDIS_CLUSTER_ERROR_REDISCOVER_ENABLED=false is the off switch: the strategy is then just the
  // backoff, exactly as before.
  let clusterForRediscover: any;
  const errorRediscover =
    isCluster && config.clusterErrorRediscoverEnabled
      ? createThrottle(CLUSTER_ERROR_REDISCOVER_MIN_INTERVAL_MS, (reason) => {
          if (clusterForRediscover) triggerTopologyRediscovery(clusterForRediscover, reason);
        })
      : undefined;

  // Shared configuration
  const socketConfig = {
    reconnectStrategy: isCluster
      ? createClusterReconnectStrategy({
          onTopologyChangeSignal: errorRediscover
            ? (cause) =>
                errorRediscover(
                  `node connection error: ${
                    (cause as { code?: string })?.code ??
                    (cause instanceof Error ? cause.message : String(cause))
                  }`
                )
            : undefined,
          log,
        })
      : (retries: number) => {
          log(`Redis reconnecting, retry ${retries}`);
          return reconnectDelayMs(retries);
        },
    connectTimeout: config.timeout,
    // node-redis 5.x default (6.x waits 30 s); see REDIS_KEEPALIVE_INITIAL_DELAY_MS.
    keepAliveInitialDelay: REDIS_KEEPALIVE_INITIAL_DELAY_MS,
    // Socket-level inactivity guard (node-redis -> net.Socket.setTimeout): an IDLE timer reset
    // by any read/write. On a SILENT half-open the in-flight command is parked and blocks every
    // write incl. the keepalive PING, so the timer runs to completion and tears the dead socket
    // down in ~socketTimeoutMs instead of ~30s OS keepalive (= the 504 ceiling). 0/unset disables.
    ...(socketTimeoutMs > 0 ? { socketTimeout: socketTimeoutMs } : {}),
  };

  const authConfig = {
    username: url.username === '' ? undefined : url.username,
    password: url.password,
  };

  // Keepalive PING interval. node-redis PINGs every interval only when the socket is idle (a
  // parked command blocks it), and each PING resets the socketTimeout idle timer — keeping a
  // HEALTHY idle socket alive while a genuinely half-open one still trips socketTimeout. The
  // INVARIANT pingInterval < socketTimeout prevents a healthy socket spuriously firing it, so we
  // CLAMP to min(env, socketTimeout/2). When socketTimeout is disabled there is no idle timer to
  // keep reset, so just honor the configured interval.
  const pingInterval =
    socketTimeoutMs > 0
      ? Math.min(config.pingIntervalMs, Math.floor(socketTimeoutMs / 2))
      : config.pingIntervalMs;
  log(
    `Redis ping interval (${type}) = ${pingInterval}ms (REDIS_PING_INTERVAL_MS=${config.pingIntervalMs}, socketTimeout=${socketTimeoutMs}ms)`
  );

  const baseClient = isSysSentinel
    ? createSentinel({
        // superRefine guarantees the name is set when sentinels are configured.
        name: config.sysSentinelName!,
        sentinelRootNodes: config.sysSentinels!.split(',').map((hp) => {
          const [host, port] = hp.trim().split(':');
          return { host, port: parseInt(port ?? '26379', 10) };
        }),
        // Sentinel-level: RedisSentinel passes its RESP to the master/replica/Sentinel connections
        // it opens, and its commandOptions to every command (6.x accepts neither inside
        // nodeClientOptions/sentinelClientOptions).
        RESP: REDIS_RESP_VERSION,
        commandOptions: { ...REDIS_NO_COMMAND_TIMEOUT },
        nodeClientOptions: {
          // RESP again for the pub/sub connection: RedisSentinel builds it from nodeClientOptions
          // alone (sentinel/pub-sub-proxy.js), without the Sentinel-level RESP. The option type
          // omits RESP here, hence the spread.
          ...{ RESP: REDIS_RESP_VERSION },
          // Reuse the password already extracted from REDIS_SYS_URL.
          password: authConfig.password,
          socket: socketConfig,
          pingInterval,
        },
        sentinelClientOptions: config.sysSentinelPassword
          ? { password: config.sysSentinelPassword, socket: socketConfig }
          : { socket: socketConfig },
        // Pool size 2 so the periodic PING heartbeat runs on a separate TCP connection from
        // in-flight writes (a slow EVAL on pool size 1 head-of-line blocks the heartbeat).
        masterPoolSize: 2,
        replicaPoolSize: 0,
        scanInterval: 10_000,
        // Forward each master/replica/Sentinel connection's errors as an `error` on this client.
        // RedisSentinel never re-emits its internal `client-error` event (6.3.0 forwards only
        // error/connect/ready/reconnecting/end/topology-change), so this is the only way those
        // errors reach us; attachSysSentinelListeners counts them (see sentinelSubClientError).
        passthroughClientErrorEvents: true,
        // reserveClient: true pins ONE master lease at connect() (#reservedClientInfo) and routes
        // every master command through it, fully bypassing node-redis's racy shared-lease path:
        //   this.#masterClientInfo ??= await this.#internal.getClientLease();
        // The `??=` checks nullish BEFORE awaiting, so a COLD concurrent burst (no master command
        // in flight → #masterClientInfo undefined) lets multiple callers all pass the check and each
        // call getClientLease(). Extra leases orphan (release guard uses `===`, so only the last
        // writer's lease is ever returned) and pin pool slots → with masterPoolSize:2 the pool
        // exhausts and any code needing a fresh master lease hangs (deadlock). This bug is present
        // and UNFIXED upstream through at least node-redis 6.3.0 (the same `??=` in 5.8.3 / 5.12.1 /
        // 6.1.0 / 6.3.0 `_execute`) — it is version-independent, so pinning the reserved client is the
        // durable sidestep. The reserved lease is just an integer index into the master pool, which
        // transform() rebuilds IN PLACE (same ids) on a switch-master, so it repoints to the new
        // master on failover — no failover regression, and zero net connection delta (the pool still
        // opens masterPoolSize connections either way).
        reserveClient: true,
      })
    : isCluster
    ? createCluster({
        // Use multiple root nodes for redundant topology discovery
        rootNodes: parseClusterNodes(connectionUrl),
        // Cluster-level, not in `defaults`: RedisCluster hands its OWN `RESP` to every node
        // connection, overriding `defaults` (cluster/cluster-slots.js #createClient), and passes
        // its commandOptions with every routed command. A command sent on a node connection
        // directly (cluster-pipelined-get) carries REDIS_NO_COMMAND_TIMEOUT itself.
        RESP: REDIS_RESP_VERSION,
        commandOptions: { ...REDIS_NO_COMMAND_TIMEOUT },
        defaults: {
          ...authConfig,
          socket: socketConfig,
          pingInterval,
        },
        // Increase max redirections for stability during failover
        // Default is 16, we increase to handle longer failover scenarios
        maxCommandRedirections: 32,
      })
    : createClient({
        url: connectionUrl,
        RESP: REDIS_RESP_VERSION,
        commandOptions: { ...REDIS_NO_COMMAND_TIMEOUT },
        ...authConfig,
        socket: socketConfig,
        pingInterval,
        ...(commandsQueueMaxLength ? { commandsQueueMaxLength } : {}),
        disableOfflineQueue: true,
      });

  // Count and log every error a node-level connection emits (./client-errors). Not counted:
  // errors on the cluster's topology-discovery connection, which node-redis emits as the cluster's
  // own `error` (logged by the generic listener below).
  const recordClientError = createRedisClientErrorRecorder({
    // A single-node cache client (local dev, or REDIS_CLUSTER off) is not a cluster.
    client: isCluster ? 'cluster' : isSystem ? 'sys' : 'cache',
    log,
    counter: () => getRedisMetrics()?.redisClientErrorCounter,
  });

  // Sentinel observability — count topology changes + sub-client errors (PR #2331). Counters
  // come from the app's prom bridge (noop until it loads); deployment = pod HOSTNAME.
  // The counter is resolved from the bridge at EVENT time, like every other Redis metric: the
  // sys client is a process-wide singleton shared by every bundler runtime, so the bag present
  // when it is BUILT may belong to a runtime whose registry /api/metrics does not scrape, or be
  // republished later. A build-time capture would then count into an unscraped registry.
  if (isSysSentinel) {
    type LabeledCounter = RedisMetricsBridge['sysredisSentinelTopologyChangesCounter'];
    const noopCounter: LabeledCounter = { labels: () => ({ inc: () => undefined }) };
    const lateBound = (
      pick: (m: RedisMetricsBridge | undefined) => LabeledCounter | undefined
    ): LabeledCounter => ({
      labels: (labels: Record<string, string>) =>
        (pick(getRedisMetrics()) ?? noopCounter).labels(labels),
    });
    attachSysSentinelListeners(
      baseClient as unknown as { on: (e: string, l: (e: any) => void) => unknown },
      {
        deployment: process.env.HOSTNAME ?? 'unknown',
        log,
        topologyCounter: lateBound((m) => m?.sysredisSentinelTopologyChangesCounter),
        errorCounter: lateBound((m) => m?.sysredisSentinelClientErrorsCounter),
        onSubClientError: recordClientError,
      }
    );
  } else if (isCluster) {
    // Each node connection's `error`, forwarded with its address. Registered on the cluster
    // object, so it survives forceClusterReconnect, which reconnects that same object.
    baseClient.on('node-error', (err: unknown, node?: { host?: string; port?: number }) => {
      try {
        recordClientError(err, `${node?.host ?? '?'}:${node?.port ?? '?'}`);
      } catch {
        // Runs inside the node connection's socket handler; nothing may escape into it.
      }
    });
  } else {
    baseClient.on('error', (err: unknown) => recordClientError(err, url.host));
  }

  // Common event handlers (note: cluster clients don't emit connect/ready events in node-redis v4.x)
  baseClient.on('error', (err: Error) => {
    // A Sentinel connection's own error is logged (and counted) by attachSysSentinelListeners.
    if (isSysSentinel && sentinelSubClientError(err)) return;
    log(`Redis Error (${type})`, err);
  });
  baseClient.on('connect', () => log(`Redis connected (${type})`));
  baseClient.on('reconnecting', () => log(`Redis reconnecting (${type})`));
  baseClient.on('ready', () => log(`Redis ready! (${type})`));

  // Cluster-specific event handlers for failover detection
  // Enhanced failover handling is gated behind FLIPT_FEATURE_FLAGS.REDIS_CLUSTER_ENHANCED_FAILOVER
  // The flag uses the "is-next" segment (hostname == next.civitai.com) to enable by default on next
  if (isCluster) {
    // Extract hostname for Flipt context (used for segment matching)
    const getFliptHostname = (): string => {
      try {
        // NEXTAUTH_URL contains the full URL like https://next.civitai.com
        const nextAuthUrl = config.nextAuthUrl;
        if (nextAuthUrl) {
          return new URL(nextAuthUrl).hostname;
        }
      } catch {
        // Ignore URL parsing errors
      }
      return 'unknown';
    };
    const fliptHostname = getFliptHostname();
    const fliptContext: Record<string, string> = { hostname: fliptHostname };
    if (config.fliptDeploymentId) fliptContext.deploymentId = config.fliptDeploymentId;
    log(
      `Flipt context for enhanced failover flag: hostname=${fliptHostname}, deploymentId=${
        config.fliptDeploymentId ?? 'unset'
      }`
    );

    // Node-failure rediscovery. node-redis 5 emitted no per-node events on the cluster client (the
    // `node-error` / `node-disconnect` listeners that used to sit here never fired). 6.x does emit
    // them, with a frozen `{ host, port }` payload rather than the node object, but nothing listens:
    // the working hook is the per-node reconnect strategy in socketConfig above, which needs the
    // client to rediscover on.
    // NOT gated on the enhanced-failover flag: it only acts on node connection failures, is
    // throttled to one rediscover a second, and the flag-gated listeners it replaces were inert.
    // It has its own off switch, REDIS_CLUSTER_ERROR_REDISCOVER_ENABLED.
    clusterForRediscover = baseClient;

    // Set up periodic topology refresh after client is ready and feature flag is checked
    // This ensures we don't rely solely on MOVED/ASK errors for discovery
    // See: https://github.com/redis/node-redis/issues/2806
    // Helper function to set up enhanced failover after connection
    const setupEnhancedFailover = async () => {
      try {
        log('Checking enhanced failover feature flag...');
        const enhancedFailoverEnabled = await isEnhancedFailoverEnabled(fliptContext);

        if (!enhancedFailoverEnabled) {
          log('Enhanced cluster failover handling is DISABLED (feature flag off)');
          return;
        }

        log('Enhanced cluster failover handling is ENABLED');

        // FIX #2: the periodic `_slots.rediscover()` is env-tunable AND disable-able via
        // REDIS_CLUSTER_REFRESH_INTERVAL (the standing 30s default is unchanged when unset):
        //   * a LARGER value lengthens the interval;
        //   * 0 (or any value <= 0) is the DISABLE SENTINEL — no periodic rediscover is
        //     scheduled at all (rediscovery on node connection errors, ./cluster-reconnect, still
        //     runs). This lets the infra side run the "lengthen / disable the periodic
        //     rediscover" experiment (it is the most plausible SEED of the inflight-leak wedge:
        //     a periodic rediscover racing an in-flight write) as a pure env change, no deploy.
        const { enabled: refreshEnabled, intervalMs: refreshInterval } = resolvePeriodicRefresh(
          config.clusterRefreshInterval
        );
        // Guard against re-entry. setupEnhancedFailover runs on the INITIAL connect() AND is
        // re-invoked by forceClusterReconnect (FIX #3) after a self-heal forced reconnect (it's
        // passed in as reSetupFailover). Without clearing first, a re-setup would stack a second
        // interval + re-wrap close. forceClusterReconnect already clears the interval before its
        // destroy(); clearing again here is idempotent and also covers any future re-entry path.
        // Net: after any connect()/reconnect there is exactly ONE refresh interval.
        clearClusterRefreshInterval(type);
        if (refreshEnabled) {
          const intervalId = setInterval(() => {
            triggerTopologyRediscovery(baseClient, 'periodic refresh');
          }, refreshInterval);

          // Store interval for cleanup
          clusterRefreshIntervals.set(type, intervalId);

          // Wrap close to clean up interval (only wrap once — re-wrapping on each reconnect
          // would nest the wrappers).
          if (!(baseClient as any).__refreshCloseWrapped) {
            const originalClose = baseClient.close?.bind(baseClient);
            if (originalClose) {
              (baseClient as any).__refreshCloseWrapped = true;
              (baseClient as any).close = async () => {
                const interval = clusterRefreshIntervals.get(type);
                if (interval) {
                  clearInterval(interval);
                  clusterRefreshIntervals.delete(type);
                  log(`Cleared topology refresh interval for ${type}`);
                }
                return originalClose();
              };
            }
          }

          log(`Topology refresh scheduled every ${refreshInterval}ms`);
        } else {
          // Disable sentinel hit.
          log(
            `Periodic topology refresh DISABLED (REDIS_CLUSTER_REFRESH_INTERVAL=${refreshInterval} <= 0); event-driven rediscovery still active`
          );
        }
      } catch (err) {
        log(`Enhanced failover setup failed: ${err instanceof Error ? err.message : err}`);
      }
    };

    // Note: node-redis v4.x cluster clients don't emit 'ready' event (known bug)
    // So we set up enhanced failover in the connect() promise callback instead
    // See: https://github.com/redis/node-redis/issues/1855

    // Don't await here - let connection happen in background
    // The client will queue commands until connected
    log(`Calling connect() for ${type} (cluster) client...`);
    const onConnected = async () => {
      log(`${type} cluster client connected`);
      await setupEnhancedFailover();
      // FIX #1: start the inflight-leak self-heal watchdog ONCE per process for the cache
      // cluster client. Guarded so a self-heal forced reconnect doesn't stack a second
      // watchdog interval. Pass setupEnhancedFailover so forceClusterReconnect re-establishes
      // the periodic-rediscover interval after a heal (FIX #3). The forced reconnect does NOT
      // re-run this callback (it calls baseClient.connect() directly), so the re-setup must be
      // threaded through the watchdog, not relied on here.
      if (type === 'cache' && !clusterSelfHealInterval) {
        startClusterSelfHeal(baseClient, setupEnhancedFailover);
      }
    };
    connectWithRetry(baseClient, {
      label: `${type} cluster`,
      // A first connect() that failed never ran onConnected, so the watchdog was never started.
      onRetryConnected: () => void onConnected().catch(() => undefined),
    })
      .then(onConnected)
      .catch((err) => {
        log(`Redis connection failed (${type})`, err);
      });

    return baseClient;
  }

  // Non-cluster client - use the normal flow
  // Don't await here - let connection happen in background. With disableOfflineQueue nothing is
  // queued meanwhile: cache commands wait for the connection in instrumentCommands.
  log(`Calling connect() for ${type} (single) client...`);
  // sys: a connect() that gives up and closes the client (RedisSentinel on node-redis 6) is retried.
  (isSystem ? connectSysClient(baseClient) : baseClient.connect())
    .then(() => {
      log(`${type} single client connected`);
    })
    .catch((err) => {
      log(`Redis connection failed (${type})`, err);
    });

  return baseClient;
}

function getClient<K extends RedisKeyTemplates>(type: 'cache' | 'system') {
  const client = getBaseClient(type) as unknown as CustomRedisClient<K>;

  // Wire in-flight + duration instrumentation at the per-command chokepoint. 'cache' is the
  // cluster client (wrap `_execute`), 'system' is the single sysRedis client (wrap `sendCommand`).
  instrumentCommands(client, type === 'cache' ? 'cluster' : 'sys');

  // Create a Buffer-typed client for the packed operations (get<Buffer>/sMembers<Buffer>/…).
  //
  // `withTypeMapping` is *supposed* to return a NEW client that returns Buffers while the
  // original keeps returning strings. That holds for the single-node (RedisClient) and cluster
  // (RedisCluster) paths — both `_commandOptionsProxy` implementations set a proxy-LOCAL
  // `_commandOptions` and never touch the base client (verified in @redis/client
  // client/index.js:445 and cluster/index.js:144).
  //
  // But node-redis v5.8.3 has a Sentinel-specific defect: `RedisSentinel._commandOptionsProxy`
  // (sentinel/index.js:220-228) writes `proxy._self.#commandOptions = { …, [key]: value }`, and
  // `_self` IS the shared base sentinel client. So on the Sentinel path (prod sysRedis) a SINGLE
  // `withTypeMapping(...)` call permanently rewrites the base client's DEFAULT command options —
  // every subsequent plain `sMembers`/`get`/`hGet`/… on `client` returns Buffers instead of
  // strings, 100% deterministically from process start. That silently broke session revocation
  // (session-verifier's `Buffer === 'invalid'` is always false → fail-open), feature-flag string
  // compares, and crashed New Order (`.split` on a Buffer). See the 14-site `decodeRedisString`
  // band-aid that shipped earlier — this is the structural fix that retires the whole class.
  //
  // Fix: on the Sentinel path, derive the buffer client from its OWN dedicated base connection
  // (same `getBaseClient` path → identical Sentinel discovery/failover/auth/socket config) so the
  // poisoning mutation lands on a PRIVATE base that is only ever used in Buffer mode (harmless),
  // leaving the shared serving `client` completely untouched. Cluster + single-node keep the
  // cheap shared derivation — their `withTypeMapping` is side-effect-free, and a cluster client is
  // many sockets, so a second one would double them for no benefit.
  //
  // @redis/client 6.3.0 fixed the defect upstream: RedisSentinel._commandOptionsProxy now sets a
  // proxy-local `_commandOptions` (sentinel-buffer-poisoning.test.ts pins it). The dedicated base
  // is kept for now; with 6.x it is one extra sysRedis connection, not a correctness need.
  const isSysSentinel = type === 'system' && !!config.sysSentinels;
  let bufferClient: CustomRedisClient<K>;
  // Hoisted so the sys self-heal watchdog below can reconnect this dedicated Buffer-mode base
  // connection alongside the serving one (both feed the aggregate sys inflight counter).
  let sysBufferBaseClient: CustomRedisClient<K> | undefined;
  if (isSysSentinel) {
    const bufferBaseClient = getBaseClient(type) as unknown as CustomRedisClient<K>;
    sysBufferBaseClient = bufferBaseClient;
    // This dedicated connection issues real reads (GET/SMEMBERS/HGET/…) to the SAME sysRedis
    // backend, so instrument it under the same 'sys' label — its in-flight + duration metrics
    // belong alongside `client`'s (dropping them would under-count sysRedis load). Note: this
    // adds one extra sysRedis connection (+ a Sentinel master-pool lease); acceptable per the
    // investigation, and the pool stays small (masterPoolSize 2 in getBaseClient).
    instrumentCommands(bufferBaseClient, 'sys');
    bufferClient = bufferBaseClient.withTypeMapping({
      [RESP_TYPES.BLOB_STRING]: Buffer,
    }) as CustomRedisClient<K>;
  } else {
    bufferClient = client.withTypeMapping({
      [RESP_TYPES.BLOB_STRING]: Buffer,
    }) as CustomRedisClient<K>;
  }

  // Decode a packed Buffer, evicting the bad entry if msgpack fails so the next
  // read falls through to source. Returns null on decode failure, treated as cache miss.
  //
  // This is the GENERAL decode path for EVERY packed read (get/mGet/sMembers/sPop/
  // hGet/hGetAll/hmGet) across ~30 cache writers. It does plain `unpack(value)` only —
  // it deliberately does NOT brotli-decompress, so the 0x01 brotli sentinel is NOT a
  // global invariant on all packed values (a bare msgpack `1` packs to <01> and must
  // decode as the integer 1, not be mistaken for a compressed payload). Brotli
  // decompression is confined to the opt-in compress-aware read paths below
  // (`get`/`mGet` with `{ compress: true }`) — see ./packed-compression for why the
  // sentinel is provably collision-free THERE (objects only, never bare scalars).
  const safeUnpack = <T>(value: Buffer, evict: () => Promise<unknown>): T | null => {
    try {
      return unpack(value) as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`Packed unpack failed, evicting bad cache entry: ${msg}`);
      evict().catch((e) =>
        log(`Eviction after unpack failure failed: ${e instanceof Error ? e.message : e}`)
      );
      return null;
    }
  };

  // Compress-aware decode — the SYMMETRIC counterpart of `set(..., { compress: true })`,
  // used ONLY by the opt-in `get`/`mGet` with `{ compress: true }` read paths
  // (fetchThroughCache's compressed callers, e.g. tensor-metadata full; and
  // createCachedArray/createCachedObject caches built with `compress: true`, e.g.
  // imageMetaCache). It awaits the async brotli codec and discriminates on the sentinel
  // byte so an uncompressed value (legacy, or a not-found marker as cached-array's fetch
  // writes it) still decodes: first byte === sentinel → strip + brotli-decompress +
  // unpack; else → unpack as raw. Provably safe HERE (and only here) because every value
  // on these paths is an OBJECT (the `{ data, cachedAt }` wrapper, or a cached-array
  // record/marker) whose msgpack first byte is always a MAP marker (0x80–0x8f / 0xde /
  // 0xdf), never 0x01.
  // Preserves safeUnpack's evict-on-failure / fail-open semantics: a decompress/unpack
  // throw is treated as a cache miss (null) and evicts the bad entry.
  const safeUnpackCompressed = async <T>(
    value: Buffer,
    evict: () => Promise<unknown>,
    cacheName?: string
  ): Promise<T | null> => {
    try {
      return unpack(await decompressPacked(value, packedCodecTimer(cacheName))) as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`Packed (compressed) unpack failed, evicting bad cache entry: ${msg}`);
      evict().catch((e) =>
        log(`Eviction after unpack failure failed: ${e instanceof Error ? e.message : e}`)
      );
      return null;
    }
  };

  // Raw multi-key read behind packed.mGet. On the cache CLUSTER the GETs are grouped by owning
  // master and written to that node's connection together (./cluster-pipelined-get) instead of
  // one routed GET per key; anywhere else, and with REDIS_CLUSTER_BATCHED_GET_ENABLED=false, it is
  // the original per-key GETs. The pipelined GETs bypass `_execute`, so trackClusterCommands
  // accounts each batch as its key count in the inflight, deadline and duration signals; any key
  // re-read on its own goes through bufferClient as before.
  const batchedGet =
    type === 'cache' && config.cluster && config.clusterBatchedGetEnabled !== false
      ? createClusterPipelinedGet({
          get: (key) => bufferClient.get<Buffer>(key as K),
          cluster: (client as any)._self ?? client,
          typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer },
          track: (count, run) => trackClusterCommands(count, run),
          log,
        })
      : undefined;
  const getBuffers = (keys: K[]): Promise<(Buffer | null)[]> =>
    batchedGet ? batchedGet(keys) : Promise.all(keys.map((key) => bufferClient.get<Buffer>(key)));

  client.packed = {
    async get<T>(key: K, packedOptions?: PackedOptions): Promise<T | null> {
      const result = await bufferClient.get<Buffer>(key);
      if (!result) return null;
      // Only the opt-in compress-aware read attempts sentinel-detect + brotli-decompress
      // (symmetric with `set(..., { compress: true })`). Non-compress callers use the
      // general decode path verbatim, so no decompression ever runs for them.
      if (packedOptions?.compress) {
        return safeUnpackCompressed<T>(result, () => client.unlink(key), packedOptions.cacheName);
      }
      return safeUnpack<T>(result, () => client.unlink(key));
    },

    // Not a native MGET (CROSSSLOT on a cluster): see getBuffers above.
    async mGet<T>(keys: K[], packedOptions?: PackedOptions): Promise<(T | null)[]> {
      const results = await getBuffers(keys);
      // SYMMETRIC with `set(..., { compress: true })`, same as the single-key `get` above.
      // The batched read is the one a per-id cache (createCachedArray) actually uses, so a
      // compressed writer that could not opt its mGet in would corrupt every read.
      if (packedOptions?.compress) {
        return Promise.all(
          results.map((result, i) =>
            result
              ? safeUnpackCompressed<T>(
                  result,
                  () => client.unlink(keys[i]),
                  packedOptions.cacheName
                )
              : null
          )
        );
      }
      return results.map((result, i) =>
        result ? safeUnpack<T>(result, () => client.unlink(keys[i])) : null
      );
    },

    // Returns the server's reply rather than void: `SET ... XX` answers null when the
    // key was absent, and a caller that only wants to CORRECT an existing entry —
    // never create one — cannot tell that from a successful write otherwise.
    async set<T>(
      key: K,
      value: T,
      options?: SetOptions,
      packedOptions?: PackedOptions
    ): Promise<unknown> {
      const packed = pack(value);
      // Opt-in brotli (sentinel-tagged), async so the codec runs on the libuv threadpool
      // and never blocks the event loop. The symmetric read is get(key, { compress: true }).
      const payload = packedOptions?.compress
        ? await compressPacked(packed, packedCodecTimer(packedOptions.cacheName))
        : packed;
      return client.set(key, payload, options);
    },

    async setNX<T>(key: K, value: T): Promise<void> {
      await client.setNX(key, pack(value));
    },

    async sAdd<T>(key: K, values: T[]): Promise<void> {
      await client.sAdd(key, values.map(pack));
    },

    async sPop<T>(key: K, count: number): Promise<T[]> {
      const packedValues = await bufferClient.sPop<Buffer>(key, count);
      // sPop already removed each value from the set, so on decode failure we just drop it.
      return packedValues
        .map((value) => safeUnpack<T>(value, () => Promise.resolve()))
        .filter((v): v is T => v !== null);
    },

    async sRemove<T>(key: K, value: T): Promise<void> {
      await client.sRem(key, pack(value));
    },

    async sMembers<T>(key: K): Promise<T[]> {
      const packedValues = await bufferClient.sMembers<Buffer>(key);
      return packedValues
        .map((value) =>
          // node-redis accepts Buffer for sRem; cast through unknown to satisfy the
          // typed wrapper without re-encoding the raw stored bytes.
          safeUnpack<T>(value, () => client.sRem(key, value as unknown as Buffer))
        )
        .filter((v): v is T => v !== null);
    },

    async hGet<T>(key: K, hashKey: string): Promise<T | null> {
      const result = await bufferClient.hGet<Buffer>(key, hashKey);
      if (!result) return null;
      return safeUnpack<T>(result, () => client.hDel(key, hashKey));
    },

    async hGetAll<T>(key: K): Promise<{ [x: string]: T }> {
      const results = await bufferClient.hGetAll<Buffer>(key);
      const out: { [x: string]: T } = {};
      for (const [k, v] of Object.entries(results)) {
        if (!v) continue;
        const decoded = safeUnpack<T>(v, () => client.hDel(key, k));
        if (decoded !== null) out[k] = decoded;
      }
      return out;
    },

    async hSet<T>(key: K, hashKey: string, value: T): Promise<void> {
      await client.hSet(key, hashKey, pack(value));
    },

    async hmSet<T>(key: K, records: Record<string, T>): Promise<void> {
      const packedRecords: Record<string, Buffer> = {};
      for (const [hashKey, value] of Object.entries(records)) {
        packedRecords[hashKey] = pack(value);
      }
      await client.hSet(key, packedRecords);
    },

    async hmGet<T>(key: K, hashKeys: string[]): Promise<(T | null)[]> {
      const results = await bufferClient.hmGet<Buffer>(key, hashKeys);
      return results.map((result, i) =>
        result ? safeUnpack<T>(result, () => client.hDel(key, hashKeys[i])) : null
      );
    },
  };

  client.setNxKeepTtlWithEx = async (key, value, ttl) => {
    const script = `
      if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'KEEPTTL') then
        return redis.call('EXPIRE', KEYS[1], ARGV[2])
      else
        return 0
      end
    `;
    const result = await client.eval(script, {
      keys: [key],
      arguments: [value, ttl.toString()],
    });
    return result === 1; // 1 if set, 0 if not set
  };

  client.hSetMultiWithExpire = async (key, fields, ttlSeconds) => {
    // No fields ⇒ nothing to write (and an HSET with no field/value pairs is a Redis error). Skip the
    // round-trip entirely rather than materialize a key with no fields.
    if (fields.length === 0) return 0;
    // HSET (one or more field/value pairs) then EXPIRE, atomically in one EVAL — the key is never
    // observable with fields but no TTL (and never with a TTL but no fields). ARGV[1] is the TTL;
    // ARGV[2..] are the flat [field, value, …] pairs unpacked into HSET. Returns HSET's reply
    // (count of NEWLY-added fields).
    const script = `
      local added = redis.call('HSET', KEYS[1], unpack(ARGV, 2))
      redis.call('EXPIRE', KEYS[1], ARGV[1])
      return added
    `;
    const result = await client.eval(script, {
      keys: [key],
      arguments: [ttlSeconds.toString(), ...fields],
    });
    return Number(result) || 0;
  };

  // Implement scanIterator for cluster - it doesn't exist natively on RedisCluster
  // We need to scan each master node and yield results from all of them
  const baseClient = client as any;

  // Save reference to the original scanIterator (exists on single client, not on cluster)
  const originalScanIterator = baseClient.scanIterator?.bind(baseClient);

  client.scanIterator = async function* (options) {
    // Check if this is a cluster client (has masters property)
    if (baseClient.masters) {
      // Cluster mode: iterate through all master nodes
      const masters = await baseClient.masters;
      for (const master of masters) {
        const nodeClient = await baseClient.nodeClient(master);
        // A node connection carries node-redis 6's 5 s command timeout (the cluster's
        // commandOptions reach routed commands only); keep SCAN pages unbounded, as in 5.x.
        yield* nodeClient.withCommandOptions({ ...REDIS_NO_COMMAND_TIMEOUT }).scanIterator(options);
      }
    } else {
      // Single node mode: use original native scanIterator
      yield* originalScanIterator(options);
    }
  };

  // Wrap mGet to avoid CROSSSLOT errors - fetch keys individually. (packed.mGet pipelines per master
  // via ./cluster-pipelined-get; this string-mode wrapper has no hot caller and stays per-key.)
  const originalMGet = baseClient.mGet?.bind(baseClient);
  client.mGet = async function (...args: any[]): Promise<any> {
    const keys = args[0] as K[];
    if (!Array.isArray(keys)) return originalMGet(...args);

    const results = await Promise.all(keys.map((key) => client.get(key)));
    return results;
  };

  // Wrap del to avoid CROSSSLOT errors - delete keys individually when array
  const originalDel = baseClient.del?.bind(baseClient);
  client.del = async function (key: K | K[]): Promise<number> {
    if (!Array.isArray(key)) key = [key];

    const results = await Promise.all(key.map((k) => originalDel(k)));
    return results.reduce((sum, count) => sum + count, 0);
  };

  // Wrap unlink to avoid CROSSSLOT errors - unlink keys individually when array
  const originalUnlink = baseClient.unlink?.bind(baseClient);
  client.unlink = async function (key: K | K[]): Promise<number> {
    if (!Array.isArray(key)) key = [key];

    const results = await Promise.all(key.map((k) => originalUnlink(k)));
    return results.reduce((sum, count) => sum + count, 0);
  };

  // Start the sys (sysRedis / Sentinel) self-heal watchdog ONCE per process (incident 2026-07-03),
  // mirroring the cluster watchdog started in getBaseClient's cluster connect() callback. It
  // reconnects ALL sys base connections when the aggregate sys inflight counter stays wedged or
  // sys commands keep timing out with no success (the timeout-rate trigger): the serving `client`
  // always, plus the dedicated Buffer-mode base on the sentinel path (both feed both signals). It
  // is started here, before the background connect() settles, so it also watches the first
  // connect: a first connect that leaves sys commands timing out before any has succeeded can
  // trigger a reconnect (./sys-timeouts, "BEFORE THE FIRST SUCCESS"). Guarded by
  // sysSelfHealInterval so re-entry / the buffer-base build can't stack a second interval.
  //
  // SINGLE-SINGLETON INVARIANT — registering only the FIRST getClient('system') set is sufficient
  // because the app builds exactly ONE sys client per process: `createRedisClients` is called once
  // (src/server/redis/client.ts `make()`, memoized on globalThis.__civitaiRedisClients in every
  // environment — this module is evaluated once per bundler module graph, so a module-scope memo
  // would not be enough; build builds nothing), and every app that calls `createSysRedis` memoizes
  // the one it builds. So there is never a second, unwatched
  // sys client. If a future caller builds an ADDITIONAL sys client, this guard would leave it
  // unwatched — revisit the guard (key it per client set) at that point.
  if (type === 'system' && !sysSelfHealInterval) {
    const sysBaseClients: any[] = [client];
    if (sysBufferBaseClient) sysBaseClients.push(sysBufferBaseClient);
    startSysSelfHeal(sysBaseClients);
  }

  return client;
}

function getCacheClient() {
  const client = getClient<RedisKeyTemplateCache>('cache') as CustomRedisClientCache;

  client.purgeTags = async (tag: string | string[]) => {
    const tags = Array.isArray(tag) ? tag : [tag];
    for (const tag of tags) {
      const cacheKey = `${REDIS_KEYS.CACHES.TAGGED_CACHE}:${slugit(tag)}` as const;
      const keys: RedisKeyTemplateCache[] = await client.sMembers(cacheKey);
      await client.del(cacheKey);
      const keyBatches = chunk(keys, 1000);
      for (const keys of keyBatches) await client.del(keys);
    }
  };

  return client;
}

function getSysClient() {
  return getClient<RedisKeyTemplateSys>('system') as CustomRedisClientSys;
}

export type RedisClients = { redis: CustomRedisClientCache; sysRedis: CustomRedisClientSys };

/** The cache / system Redis client instance types (the values `createRedisClients()` returns). Exported
 *  so consumers can hold a lazily-built client in a typed variable without re-declaring its surface. */
export type RedisCacheClient = RedisClients['redis'];
export type RedisSysClient = RedisClients['sysRedis'];

export type CreateRedisClientsOptions = Partial<RedisConfig> & {
  /** Debug logger (app-defined). Defaults to a no-op. */
  log?: RedisLogFn;
  /**
   * App policy resolving whether enhanced cluster failover is enabled for a given
   * Flipt context. Defaults to always-off; the app shim wires the real Flipt call.
   */
  isEnhancedFailoverEnabled?: RedisFailoverResolver;
};

/**
 * Build the cache + system Redis clients. Connection config defaults come from the
 * package env schema (./env, overridable via options); app behavior (logger, failover
 * policy) is injected. HMR/global singleton caching and the Next build guard live in
 * the app shim that calls this. See the `~/server/redis/client` shim.
 */
function applyOptions(options: CreateRedisClientsOptions) {
  const { log: logOption, isEnhancedFailoverEnabled: failoverOption, ...envOverrides } = options;
  config = { ...loadRedisEnv(), ...envOverrides };
  if (logOption) log = logOption;
  if (failoverOption) isEnhancedFailoverEnabled = failoverOption;
}

/**
 * Build ONLY the cache Redis client (no sys client). Prefer this over `createRedisClients().redis` when an
 * app needs just the cache: `createRedisClients` builds AND eagerly connects BOTH clients, so taking one
 * field off it leaks a live connection to the other. Each client is fresh per call — the caller memoizes.
 */
export function createCacheRedis(options: CreateRedisClientsOptions = {}): RedisCacheClient {
  applyOptions(options);
  return getCacheClient();
}

/** Build ONLY the system Redis client (no cache client). The sys-only counterpart to `createCacheRedis`. */
export function createSysRedis(options: CreateRedisClientsOptions = {}): RedisSysClient {
  applyOptions(options);
  return getSysClient();
}

export function createRedisClients(options: CreateRedisClientsOptions = {}): RedisClients {
  applyOptions(options);
  return { redis: getCacheClient(), sysRedis: getSysClient() };
}

// DURABLE STATE ONLY: revocations, idempotency markers, spend reservations, ledgers, job and game state.
// Caches, read-through results and rate-limit windows belong in REDIS_KEYS (the cache client), with a TTL.
// A new entry here needs explicit sign-off and an entry in __tests__/sys-key-ledger.test.ts; new durable
// data otherwise goes in Postgres. A placement next to an existing key here is not a justification.
export const REDIS_SYS_KEYS = {
  DOWNLOAD_LINK: {
    // Download links written before they moved to the cluster (REDIS_KEYS.DOWNLOAD_LINK): read,
    // fetch-counted and revoked here only as the fallback for those links. Remove with that
    // fallback, after DOWNLOAD_LINK_SYS_FALLBACK_UNTIL in
    // src/server/services/download-link/download-link.store.ts.
    LINK: 'dl:link',
    LINK_ID: 'dl:linkid',
    CRED_LINKS: 'dl:links:cred',
  },
  REGISTRY_ADAPTER: {
    // Service self-registrations of the registry adapter (src/server/registry-adapter/registrations.ts):
    // a hash per registered URN at `system:registry-adapter:registrations:${truncated sha256 of the URN}`
    // (urn, clientId, body, leaseId, registeredAt, lastHeartbeat), and the set of registered URNs at
    // `system:registry-adapter:registrations:index`. NO TTL on purpose: a lease's expiry is a time
    // field the adapter evaluates, so an eviction can never drop a live tenant from the registry.
    // Bounded by the adapter's caps (200 registrations).
    REGISTRATIONS: 'system:registry-adapter:registrations',
  },
  APP: {
    // Review batches written before they moved to the cluster (REDIS_KEYS.APP.REVIEW_BATCH): read by
    // the moderator app only as the fallback for those batches. Remove with that fallback, after
    // REVIEW_BATCH_SYS_FALLBACK_UNTIL in apps/moderator/src/lib/server/review-batch.ts.
    REVIEW_BATCH: 'app:review-batch',
    // Per-app page-access overrides (`app:page-access:${app}`) — a JSON path→role map mirroring the
    // AppPageAccess table, read on every gated request so the gate doesn't hit Postgres per hit.
    PAGE_ACCESS: 'app:page-access',
    // The case engine's send brake: present = no case notice is sent. JSON { by, at, reason }.
    CASES_SENDS_PAUSED: 'app:cases:sends-paused',
    // `app:cases:send-running:<batchId>` — one batch's run lock, held by its send or its export (never both).
    CASES_SEND_RUNNING: 'app:cases:send-running',
  },
  DEVICE: {
    // Per-browser account-switch set — hash `device:accounts:${deviceId}` of userId → lastSwitchedAt.
    ACCOUNTS: 'device:accounts',
    // The account the hub last signed this browser in as — `auth:device-active:${deviceId}` =
    // `${userId}:${writtenAtMs}`, written only while the browser has an account list. Signed-in apps read it on a
    // page load to follow an account switch. TTL = the account list's.
    ACTIVE: 'auth:device-active',
  },
  SWAP: {
    // Single-use marker for redeemed cross-domain swap tokens — `swap:used:${jti}` (TTL = swap max age).
    USED: 'swap:used',
  },
  FEEDBACK: {
    // Fixed-window submission counter for in-product feedback — `system:feedback:rate-limit:${userId}`.
    RATE_LIMIT: 'system:feedback:rate-limit',
  },
  PRICING: {
    // Hash of userId → extra licensing-fee slots (see FEE_ALLOWANCE_BOOST_* in @civitai/buzz).
    FEE_ALLOWANCE_BOOST: 'system:pricing:fee-allowance-boost',
  },
  ARTICLE_VERDICT_RESUBMITS: {
    // Forced resubmits per article text — `system:article-verdict-resubmits:${articleId}:${textHash}`.
    ATTEMPTS: 'system:article-verdict-resubmits',
  },
  COLLECTION_AI_REVIEW: {
    // Failed review attempts per item — `system:collection-ai-review:attempts:${collectionItemId}`.
    ATTEMPTS: 'system:collection-ai-review:attempts',
  },
  BLOCKS: {
    // Emergency kill list — Redis SET of `block_id` strings BlockRegistry excludes from every
    // listForModel response (disable a runaway block without a deploy).
    EMERGENCY_KILL_LIST: 'system:blocks:emergency-kill-list',
    // Cumulative Buzz-spend cap counter, keyed `system:blocks:buzz-cap:${userId}:${appBlockId}:${day}`.
    BUZZ_CAP: 'system:blocks:buzz-cap',
    // Cumulative TIP-spend cap counter for the block tip endpoint, keyed
    // `system:blocks:tip-cap:${userId}:${UTC-day}`. DISTINCT from BUZZ_CAP: that
    // bounds a user's daily generation SPEND; this bounds a user's daily Buzz
    // TIPPED-OUT through blocks (money to third parties). Per-USER aggregate (no
    // appBlockId) so N installed blocks share ONE daily tip ceiling. INCRBY'd by
    // each tip amount pre-transaction (reserve-and-refund), TTL set on first write.
    TIP_CAP: 'system:blocks:tip-cap',
    /**
     * Idempotency record for the block TIP endpoint (`POST /api/v1/blocks/tip`),
     * keyed `system:blocks:tip-idem:${userId}:${clientIdempotencyKey}`. A tip
     * moves REAL Buzz to a third party and is IRREVERSIBLE, so a timeout /
     * lost-response retry that re-POSTs the same logical tip must NOT move money
     * twice. The endpoint claims this key with `SET NX` before it reserves/charges;
     * a replay that finds it set either (a) replays the cached TERMINAL result
     * (200/4xx/5xx) verbatim — no second reserve, no second charge — or (b) gets a
     * 409 while the first attempt is still in flight. DISTINCT from TIP_CAP (the
     * daily-aggregate cap): this dedupes a SINGLE logical tip across retries;
     * TIP_CAP bounds the day's total. Short TTL (covers realistic retry windows);
     * a genuinely-new tip uses a fresh client key. Fail-CLOSED on a redis error at
     * claim time (money path).
     */
    TIP_IDEM: 'system:blocks:tip-idem',
    /**
     * Idempotency record for the block GENERATION submit (`blocks.submitWorkflow`
     * — both the txt2img and customComfy branches), keyed
     * `system:blocks:gen-idem:${userId}:${appBlockId}:${clientIdempotencyKey}`. A
     * generation submit RESERVES the viewer's daily/per-app Buzz cap and SUBMITS to
     * the orchestrator (a real charge), so two CONCURRENT same-key submits (a
     * double-click / SDK auto-retry racing before the orchestrator's own
     * `(userId, externalId)` dedupe engages) could otherwise BOTH reserve and BOTH
     * charge. The handler `SET NX`-claims this key BEFORE the cap reservation; a
     * concurrent submit that finds it in-progress gets a 409 (no 2nd reservation,
     * no 2nd orchestrator submit), and a lost-response retry AFTER success replays
     * the cached snapshot (no re-submit). DISTINCT from BUZZ_CAP (the daily-spend
     * counter) and from TIP_IDEM (the tip endpoint's dedupe): this dedupes ONE
     * logical generation across retries. Per-(user, app, key) so a key can never
     * collide across apps or users. Short TTL (covers realistic retry windows); a
     * genuinely-new generation uses a fresh client key. Fail-CLOSED on a redis error
     * at claim time (money path).
     */
    GEN_IDEM: 'system:blocks:gen-idem',
    /**
     * Cumulative DIGITAL-GOODS spend cap counter for the block goods purchase
     * endpoint (`POST /api/v1/blocks/goods/purchase`), keyed
     * `system:blocks:goods-cap:${userId}:${UTC-day}`. DISTINCT from BUZZ_CAP
     * (daily generation spend) and TIP_CAP (daily Buzz tipped out): this bounds
     * a user's daily Buzz spent BUYING app goods. Per-USER aggregate (no
     * appBlockId) so N installed apps share ONE daily ceiling and a publisher
     * cannot multiply it by shipping more apps. INCRBY'd by the price
     * pre-transaction (reserve-and-refund), TTL set on first write.
     */
    GOODS_CAP: 'system:blocks:goods-cap',
    /**
     * Idempotency record for the block goods purchase endpoint, keyed
     * `system:blocks:goods-idem:${userId}:${appBlockId}:${clientIdempotencyKey}`.
     * Same `SET NX` claim → replay / 409 / 422-on-fingerprint-mismatch state
     * machine as TIP_IDEM, and fail-CLOSED on a redis error at claim time for
     * the same reason (a money endpoint must not dedupe blind). DISTINCT from
     * TIP_IDEM so a key value reused across the two surfaces cannot collide.
     */
    GOODS_IDEM: 'system:blocks:goods-idem',
    /**
     * Per-APP aggregate generation-SPEND + velocity cap counters (G8 — generic
     * per-app safety). DISTINCT from BUZZ_CAP (which bounds a single USER's daily
     * Buzz spend): this bounds the daily block-initiated generation SPEND (in Buzz)
     * AND the short-window generation VELOCITY funnelled through ONE app across
     * ALL viewers — the hard prerequisite before shareable, spend-driving block
     * apps open to non-mods (a Sybil ring of many accounts each under the per-user
     * cap could otherwise drive unbounded aggregate spend through one app).
     * Two keys, both on `sysRedis`, same atomic INCRBY-with-TTL reserve/refund
     * shape as BUZZ_CAP:
     *   - daily spend:    `system:blocks:app-spend-cap:${appBlockId}:${UTC-day}`
     *                     (INCRBY the Buzz cost, TTL ~25h, self-expiring window)
     *   - rolling gens:   `system:blocks:app-spend-cap:vel:${appBlockId}:${bucket}`
     *                     (INCR 1 per submit over a short fixed window)
     * DEV/live-harness tokens (synthetic appBlockId) are excluded by the caller.
     */
    APP_SPEND_CAP: 'system:blocks:app-spend-cap',
    // Per-API-key (fallback per-IP) rate-limit counter for the token-authed bundle-submit
    // endpoint (`/api/v1/blocks/submit-version`).
    SUBMIT_RATE_LIMIT: 'system:blocks:submit-rate-limit',
    // Review previews started automatically at submit, per submitter per UTC day
    // (`system:blocks:review-auto-builds:${userId}:${YYYY-MM-DD}`). Past the budget the submit
    // still succeeds and the preview waits for a moderator to start it.
    REVIEW_AUTO_BUILDS: 'system:blocks:review-auto-builds',
    // Model spend of the impersonation check on approved apps' listing edits, in US cents, per UTC
    // day (`system:blocks:listing-check-spend:${YYYY-MM-DD}`): the only record of listing-check
    // model spend; the daily agent-review budget reads it, so it must survive eviction.
    LISTING_CHECK_SPEND: 'system:blocks:listing-check-spend',
    // Live app pointer on the shared static server, per app slug (`...:${slug}`, no TTL): set to
    // 'attempted' when this platform starts a live unpublish or restore for the app (the evidence a
    // relist restores on), upgraded to 'confirmed' when an unpublish succeeded, and cleared when its
    // pointer is written back (a restore or a deploy). Its lock and dirty mark are in REDIS_KEYS.
    LIVE_POINTER_TAKEDOWN: 'system:blocks:live-pointer-takedown',
    /**
     * Per-user (fallback per-IP) rate-limit counter for the dev/preview
     * block-token mint (`/api/v1/blocks/dev-token`). Same `SET NX EX` + `INCR`
     * MULTI shape as `SUBMIT_RATE_LIMIT` (always created with its TTL), on
     * `sysRedis`. Bounds a mod minting fresh short-lived dev tokens for their
     * local "live" harness.
     */
    DEV_TOKEN_RATE_LIMIT: 'system:blocks:dev-token-rate-limit',
    /**
     * Per-user (fallback per-IP) rate-limit counter for the token-auth
     * self-scoped submission-status read (`/api/v1/blocks/submissions`). Same
     * `SET NX EX` + `INCR` MULTI shape as `SUBMIT_RATE_LIMIT` (always created
     * with its TTL), on `sysRedis`. Bounds a dev polling their own
     * submission/review/deploy status from `civitai app status`.
     */
    SUBMISSIONS_RATE_LIMIT: 'system:blocks:submissions-rate-limit',
    /**
     * Per-user (fallback per-IP) rate-limit counter for the PUBLIC app-catalog
     * read (`/api/v1/apps` list + `/api/v1/apps/{slug}` detail). Same
     * `SET NX EX` + `INCR` MULTI shape as `SUBMISSIONS_RATE_LIMIT` (always
     * created with its TTL), on `sysRedis`. Mirrors the 60/60 limit the tRPC
     * marketplace procs carry, keyed on the authenticated user when a bearer is
     * present and the client IP otherwise. Bounds a scripted crawler of the
     * published-apps listing.
     */
    APPS_CATALOG_RATE_LIMIT: 'system:blocks:apps-catalog-rate-limit',
    /**
     * FORKABLE APPS — one server-side fork session per fork slug, keyed
     * `system:blocks:fork-session:${forkSlug}`. JSON: who forked, the parent block and the
     * approved parent commit, the parent listing, and the seed handed to the sandbox service.
     * Written `SET NX` (the write is also the slug's reservation), TTL 30 days. The ONLY
     * source `submitVersion` reads a fork's provenance from (`app-fork-start.service.ts`).
     */
    FORK_SESSION: 'system:blocks:fork-session',
    /**
     * APP HIBERNATE — one-time wake tickets, keyed `system:blocks:hibernation-wake-ticket:${sha256
     * of the ticket}` (the ticket itself is never stored). JSON: the user, the app and the archive
     * sha256 it releases secrets for. Written by `mintWakeTicket` on a wake the user started (TTL
     * `WAKE_TTL_SECONDS`) and consumed with GETDEL by the secrets restore, so it redeems once.
     */
    HIBERNATION_WAKE_TICKET: 'system:blocks:hibernation-wake-ticket',
    /**
     * Per-user (fallback per-IP) rate-limit counter for the token-auth
     * self-scoped submission WITHDRAW (`/api/v1/blocks/withdraw`). Same
     * `SET NX EX` + `INCR` MULTI shape as `SUBMISSIONS_RATE_LIMIT` (always
     * created with its TTL), on `sysRedis`. Bounds a dev pulling their own
     * pending submission back from review via `civitai app withdraw`. Tighter
     * window than the submissions read since this is a write.
     */
    WITHDRAW_RATE_LIMIT: 'system:blocks:withdraw-rate-limit',
    /**
     * APP DEV TUNNEL — root prefix for the short-TTL dev-tunnel control-plane
     * state (credential index, session record, host/user indexes, per-session
     * spend counter). Sub-keyed as `${DEV_TUNNEL}:cred:<fp>` /
     * `${DEV_TUNNEL}:session:<id>` / `${DEV_TUNNEL}:host:<host>` /
     * `${DEV_TUNNEL}:user:<uid>:<blockId>` / `${DEV_TUNNEL}:spend:<id>`. All
     * carry a hard-TTL EX so they self-expire (dev-tunnel.service.ts).
     */
    DEV_TUNNEL: 'system:blocks:dev-tunnel',
    /**
     * Per-user rate-limit counter for EPHEMERAL (pre-submit) dev-tunnel starts —
     * `startDevTunnel` when the caller owns NO AppBlock row for the slug yet
     * (block-registry.service.ts resolveEphemeralDevPageBlock). Keyed
     * `${DEV_TUNNEL_EPHEMERAL_RATE_LIMIT}:<userId>`. Same `INCR` + first-hit `EX`
     * shape as the sibling BLOCKS limiters, on `sysRedis`. Blunts host-pool
     * enumeration / DoS via ephemeral tunnel starts across many unclaimed slugs;
     * the approved/owned path is unaffected (only the ephemeral branch increments).
     */
    DEV_TUNNEL_EPHEMERAL_RATE_LIMIT: 'system:blocks:dev-tunnel-ephemeral-rate-limit',
    /**
     * App Blocks `customComfy` bridge — per-workflow SETTLE record so a
     * post-paid customComfy job's terminal poll/cancel can refund the
     * declared `maxBuzz` CEILING down to the workflow's REAL accrued cost
     * against BOTH the per-user daily and per-app aggregate reservations.
     * Keyed `${CUSTOM_COMFY_SETTLE}:<workflowId>`, JSON value
     * `{ buzzCapKey, appSpendKey|null, ceiling }`, hard-TTL EX ~25h so it
     * self-expires with the reservation window. Written at submit (after
     * reserving the ceiling), consumed once via GET+DEL at the FIRST terminal
     * observation (idempotent settle). DEV/live-harness tokens still get a per-user daily
     * reservation + settle; the per-app reservation (and its settle key) is
     * absent for them (synthetic appBlockId), matching the txt2img caps.
     */
    CUSTOM_COMFY_SETTLE: 'system:blocks:custom-comfy-settle',
    /**
     * MOD REVIEW SANDBOX "run for real" (#2831) — AGGREGATE Buzz-spend ceiling
     * for a moderator opting IN to run an UNAPPROVED review app for real against
     * their OWN account. Keyed `${REVIEW_RUN_FOR_REAL_BUZZ_CAP}:<modUserId>:<publishRequestId>`
     * so ALL run-for-real generations by one mod against one pending request
     * accumulate against a SINGLE tight session ceiling (REVIEW_RUN_FOR_REAL_BUZZ_CAP)
     * — a per-call budget alone can't bound a hostile app looping sub-budget calls
     * (blocks.router.ts §aggregate-cap). The key intentionally binds to
     * (mod, publishRequestId) NOT the token jti, so re-minting/re-confirming the
     * consent CANNOT reset the ceiling within the window. Same atomic INCRBY
     * reserve-and-refund + hard-TTL EX shape as the sibling BLOCKS caps, on
     * `sysRedis`.
     */
    REVIEW_RUN_FOR_REAL_BUZZ_CAP: 'system:blocks:review-run-for-real-buzz-cap',
    /**
     * PRIVATE RUN — AGGREGATE Buzz-spend ceiling for a private run of a DELISTED /
     * SUSPENDED app by its owner, an accepted listing collaborator, or a moderator.
     * Keyed `${PRIVATE_RUN_BUZZ_CAP}:<viewerUserId>:<appBlockId>` so every private-run
     * generation by one viewer against one app accumulates against a SINGLE ceiling
     * (`PRIVATE_RUN_BUZZ_CAP`) — a per-call budget alone cannot bound an app looping
     * sub-budget calls, which is the same hole the sibling caps exist for.
     *
     * 🔴 A SEPARATE KEY FROM `REVIEW_RUN_FOR_REAL_BUZZ_CAP`, DELIBERATELY, AND NOT A
     * TIDINESS CHOICE. That key's reservation id is a `pubreq_<ULID>` PUBLISH-REQUEST
     * id; this one's is a real `apb_<…>` AppBlock id. Sharing one prefix would let a
     * moderator's review-sandbox session and their private run of the same app draw
     * down one another's ceiling, and the two ceilings answer different questions
     * ("how much may a mod spend vetting this SUBMISSION" vs "…diagnosing this
     * TAKEN-DOWN APP"). Same atomic INCRBY reserve-and-refund + hard-TTL EX shape as
     * the sibling BLOCKS caps, on `sysRedis`, fail-CLOSED on a redis error.
     *
     * Two more arities, for a moderator acting as a staff account:
     * `:mod:<moderatorId>` (one ceiling per moderator, across every account and app) and
     * `:mod:<moderatorId>:<userId>:<appBlockId>` (the daily budget the moderator granted).
     * `mod` is never a user id, so neither collides with the viewer arity.
     */
    PRIVATE_RUN_BUZZ_CAP: 'system:blocks:private-run-buzz-cap',
    /**
     * CONSENT BUDGET — the per-(USER, APP BLOCK, UTC-day) Buzz ceiling the VIEWER
     * themselves set at consent time (`app_user_scope_grants.buzz_budget_per_day`).
     * Keyed `${CONSENT_BUDGET}:<userId>:<appBlockId>:<UTC-day>`.
     *
     * DISTINCT FROM EVERY SIBLING CAP, and the distinction is the whole point:
     *   - BUZZ_CAP is PER-USER across ALL apps (a platform abuse ceiling the user
     *     never chose, 50k/day). It deliberately OMITS appBlockId so N installed
     *     apps share one ceiling.
     *   - APP_SPEND_CAP is PER-APP across ALL users (anti-Sybil).
     *   - This one is PER-(user, app): "I consent to THIS app spending at most N of
     *     my Buzz per day". It is the user's OWN grant, not a platform ceiling.
     * Both this and BUZZ_CAP apply to every non-dev, non-run-for-real submit; the
     * TIGHTER one binds. A NULL `buzz_budget_per_day` means no consent budget was
     * set and this key is never written — behaviour identical to before the column
     * existed.
     *
     * Same atomic INCRBY reserve-and-refund + first-write-EX (~25h, with a ttl<0
     * re-arm) shape as BUZZ_CAP, on `sysRedis`, fail-CLOSED on a redis error.
     */
    CONSENT_BUDGET: 'system:blocks:consent-budget',
    // One App Block output UNLOCK at a time per workflow (`block-output-unlock-lock.ts`):
    // `system:blocks:output-unlock-lock:${workflowId}` = the holder's random token, SET NX EX.
    OUTPUT_UNLOCK_LOCK: 'system:blocks:output-unlock-lock',
    /** App Blocks `kind:'training'` quote; claimed exactly once (GETDEL) by the submit. */
    TRAINING_QUOTE: 'system:blocks:training-quote',
    /**
     * App Blocks confirmed pass-through STEP quote (a fixed price above the token's
     * per-call budget); claimed exactly once (GETDEL) by the submit. See
     * block-quote-grant.service.
     */
    STEP_QUOTE: 'system:blocks:step-quote',
  },
  GENERATION: {
    LIMITS: 'generation:limits',
    COUNT: 'generation:count',
    STATUS: 'generation:status',
    WORKFLOWS: 'generation:workflows',
    ENGINES: 'generation:engines',
    /** @deprecated See REDIS_KEYS.GENERATION.TOKENS_OWNED — bearers moved to an owner-tagged key. */
    TOKENS: 'generation:tokens',
    // The training-studio app's own per-user orchestrator-token cache (packed hash, field=userId).
    // Distinct from TOKENS (the main app's raw-string hash) so its wrapper-packed writes can't corrupt
    // the main app's raw reads of the same field.
    ORCHESTRATOR_TOKENS: 'packed:generation:orchestrator-tokens',
    CUSTOM_CHALLENGE: 'generation:custom-challenge',
    BLOCKED_PROMPTS: 'generation:blocked-prompts',
    REMIX_AUDIT_CHECKED: 'generation:remix-audit-checked',
    CLIENT: 'generation:client',
    // One field per entry, keyed by id, so saving one rule or message never rewrites the rest.
    GATE_RULES: 'generation:gate-rules:by-id',
    // Never delete: the migration would rerun and restore every legacy rule deleted since.
    GATE_RULES_MIGRATED: 'generation:gate-rules:migrated',
    MESSAGES: 'generation:messages:by-id',
    // Never delete: the migration would rerun and restore every legacy message deleted since.
    MESSAGES_MIGRATED: 'generation:messages:migrated',
    /**
     * MEASUREMENT ONLY — a dark probe, not a cache. Holds `1` against a truncated SHA-256 of the
     * exact string sent to the external prompt classifier, so we can count how often that string
     * REPEATS inside a window. Nothing reads the value back to skip work; the classifier is called
     * every time either way. Written only while EXTERNAL_MODERATION_CACHE_PROBE names a namespace
     * (it is a deployment LABEL, not an on/off flag, and the accepted labels are a CLOSED
     * ALLOWLIST — empty, or anything outside it, means disabled),
     * and the value becomes the segment after this prefix so two armed deployments sharing one
     * sysRedis cannot collide. Every key carries an EX, so the keyspace evaporates on its own once
     * the probe is disarmed.
     * See src/server/integrations/moderation-cache-probe.ts.
     */
    MODERATION_CACHE_PROBE: 'generation:moderation-cache-probe',
    /**
     * Read-through cache of external prompt-moderation VERDICTS — unlike MODERATION_CACHE_PROBE
     * above, this one IS read back, and a hit skips the classifier call entirely.
     *
     * The segment after this prefix is the DEPLOYMENT namespace — several deployments share one
     * sysRedis and sys keys carry no environment segment, so without it a preview could serve a
     * verdict to production. The segment after THAT is a digest of the POLICY (model,
     * score threshold, category map), not a deployment label: changing any of them changes every
     * key, so a policy change invalidates the whole cache atomically with no flush step. The
     * segment after THAT is a truncated SHA-256 of the exact string sent to the classifier; the
     * prompt itself is never stored. Every key carries an EX.
     *
     * Written only while BOTH EXTERNAL_MODERATION_CACHE_TTL_SECONDS is a positive integer AND
     * EXTERNAL_MODERATION_CACHE_NAMESPACE names an allowlisted deployment — two inputs, because one
     * says how long entries live and the other says where; neither is inferable from the other.
     * See src/server/integrations/moderation-verdict-cache.ts.
     */
    MODERATION_VERDICT: 'generation:moderation-verdict',
  },
  TRAINING: {
    STATUS: 'training:status',
    // The training-studio app's cached per-model "from" price map (packed JSON), quoted from the
    // orchestrator `whatif`. Shared across pods so the ~21 estimate calls run once per TTL, not per load.
    STUDIO_FROM_PRICES: 'packed:training:studio-from-prices',
    // Training Studio's v2 image rating per dataset blob (packed), key :<raterModel>:<blobId
    // lowercased>. Written to the cluster now (REDIS_KEYS.TRAINING.STUDIO_DATASET_RATING); read here
    // only as the fallback for ratings written before the move. Remove with that fallback, after
    // DATASET_RATING_SYS_FALLBACK_UNTIL in apps/training-studio/src/lib/server/dataset-rating.ts.
    STUDIO_DATASET_RATING: 'packed:training:studio-dataset-rating',
  },
  CLIENT: 'client',
  SITE_ALERTS: {
    // Hash of alert id → JSON alert. The alerts version is a field of CLIENT, not of this hash.
    ALERTS: 'system:site-alerts',
    SEQ: 'system:site-alerts:seq',
  },
  SYSTEM: {
    FEATURES: 'system:features',
    PERMISSIONS: 'system:permissions',
    USER_SCORE_MULTIPLIERS: 'system:user-score-multipliers',
    NON_CRITICAL_HEALTHCHECKS: 'non-critical-healthchecks',
    DISABLED_HEALTHCHECKS: 'disabled-healthchecks',
    FEATURE_STATUS: 'system:feature-status',
    BROWSING_SETTING_ADDONS: 'system:browsing-setting-addons',
    CREATION_BLOCKED_TAGS: 'system:creation-blocked-tags',
    LIVE_FEATURE_FLAGS: 'system:live-feature-flags',
    SUSPICIOUS_AUDIT_MATCHES: 'system:suspicious-audit-matches',
    /*
      Per-run image cap for the remove-deleted-user-images job. Set to '0' to
      pause the drain without a deploy. Missing key means the job's compiled
      default applies.
     */
    DELETED_USER_IMAGE_PURGE_LIMIT: 'system:deleted-user-image-purge-limit',
    KNIGHTS_V2_SOURCES: 'system:knights-v2-sources',
    /*
      Set of userIds whose grace-blocked images are waiting on the
      restore-user-images job. `restoreUser` adds an id once its restore
      transaction commits; the job drops it once the reversal runs out of rows
      to claim. Only a worklist — `Image.metadata` holds the durable
      breadcrumbs, so a lost set means the images stay hidden until
      unblockAccountDeletionImages is called for that account again, not that
      the reversal is unrecoverable.
     */
    PENDING_IMAGE_RESTORES: 'system:pending-image-restores',
    // `<prefix>:<key>` = the userId an image upload key was issued to (TTL 30 days). Written to
    // the cluster now (REDIS_KEYS.SYSTEM.UPLOAD_KEY_OWNER); read here only as the fallback for
    // records written before the move. Remove with that fallback, after
    // UPLOAD_KEY_OWNER_SYS_FALLBACK_UNTIL in src/server/services/image-url-ownership.ts.
    UPLOAD_KEY_OWNER: 'system:upload-key-owner',
    // `<prefix>:<YYYY-MM-DD>:<caller>:<host bucket>` = a HyperLogLog of the users who sent a
    // generation input url on that external host bucket that UTC day (TTL 2 days).
    GENERATION_INPUT_EXTERNAL_HOST_USERS: 'system:generation-input-external-host-users',
    // Hash { sampleRate: '0'..'1', until?: ISO-8601 | epoch ms }; missing or 0 = off.
    FEED_REQUEST_CAPTURE: 'system:feed-request-capture',
    // Hash { sampleRate: '0'..'1', until?: ISO-8601 | epoch ms, refusalsOff?: '1' }: the
    // semanticSearchAudit ClickHouse rows. Missing or 0 = off, except refused searches, which are
    // logged unless refusalsOff is '1'.
    SEMANTIC_SEARCH_AUDIT: 'system:semantic-search-audit',
    // Sorted set, score = prepared at (ms): each no-source search upload not yet decided, so the
    // sweep job decides and alerts it whether or not the uploader polls. See image-search-upload.service.ts.
    SEARCH_UPLOAD_NO_SOURCE_SWEEP: 'system:search-upload-no-source-sweep',
    // Hash { sampleRate, until?, timeoutMs?, maxInflight? }: mirror a share of image-feed
    // searches to the candidate feed service and record the comparison. Off when missing.
    FEED_SHADOW: 'system:feed-shadow',
    // Hash { repeatViewSeconds }: the watch a judge owes a clip they already voted on in that
    // crucible. Missing = defaults.
    CRUCIBLE_JUDGING: 'system:crucible-judging',
    // JSON { crucibles: { [crucibleId]: { theme, themeElements, judgeId, mode, reviewPrompt? } } }:
    // the crucibles whose entries the AI theme review checks. Missing or invalid = none.
    CRUCIBLE_THEME_REVIEW: 'system:crucible-theme-review',
    // Prefix for `:<crucibleId>`, a hash of entryId -> JSON { at, userId } of its acceptance.
    CRUCIBLE_ENTRY_ACCEPTED: 'system:crucible-entry-accepted',
    // Prefix for `:<version>`, a JSON snapshot of the image-ingestion gauges computed by one
    // process per TTL for all of them; `:<version>:lock` elects that process. See
    // src/server/prom/ingestion-gauge-store.ts.
    IMAGE_INGESTION_GAUGES: 'system:image-ingestion-gauges',
  },
  INDEX_UPDATES: {
    IMAGE_METRIC: 'index-updates:image-metric',
    // Accumulator for models-index re-index requests originating in the
    // per-minute model-metrics job. Flushed into the search-index queue
    // on a 15-min cadence (matches the search-index sync cron) to avoid
    // generating ~15× more re-index work than the consumer can drain.
    MODEL_METRIC_AFFECTED: 'index-updates:model-metric-affected',
    MODEL_METRIC_LAST_FLUSH: 'index-updates:model-metric-last-flush',
  },
  NOTICES: {
    // Hash of userId → sent-at ISO time; a field is claimed before its email goes out.
    BANKING_CHANGE_SENT: 'notices:banking-change-sent',
    KLEIN9B_SENT: 'notices:klein9b-sent',
    NC_RECENT_SENT: 'notices:nc-recent-sent',
    NC_OLDER_SENT: 'notices:nc-older-sent',
  },
  QUEUES: {
    BUCKETS: 'queues:buckets',
    SEEN_IMAGES: 'queues:seen-images',
    USER_CONTENT_REMOVAL: 'queues:user-content-removal',
  },
  RESEARCH: {
    RATINGS_TRACKS: 'research:ratings-tracks-2',
    RATINGS_SANITY_IDS: 'research:ratings-sanity-ids',
  },
  LIMITS: {
    EMAIL_VERIFICATIONS: 'limits:email-verifications',
  },
  COUNTERS: {
    EMAIL_VERIFICATIONS: 'counters:email-verifications',
  },
  INDEXES: {
    IMAGE_DELETED: 'indexes:image-deleted',
  },
  DAILY_CHALLENGE: {
    CONFIG: 'daily-challenge:config',
  },
  HUGGING_FACE_IMPORT: {
    CONFIG: 'hugging-face-import:config',
  },
  COLLECTION: {
    RANDOM_SEED: 'collection:random-seed',
  },
  EVENT: 'event', // special case
  SESSION: {
    ALL: 'session:all',
    TOKEN_STATE: 'session:token-state',
    // Hash `familyId → 'invalid'`: every token of a sign-in lineage ends together.
    FAMILY_STATE: 'session:family-state',
    // `session:user-cut:${userId}` → epoch ms; tokens of that user signed before it are revoked.
    USER_CUT: 'session:user-cut',
    // Hash `familyId → last seen (epoch ms)`, a 30-day sliding window per field.
    FAMILY_LIVE: 'session:family-live',
    // `session:device-families:${deviceId}` → set of the family ids signed in on that browser. Written only once
    // the browser has two families or an account list; a single-family browser has none.
    DEVICE_FAMILIES: 'session:device-families',
    // `session:hub-upgrade:${sha256(jti)}` → the host-only hub session minted for a shared-slot hub token, so
    // concurrent requests carrying that token get the same one. Short TTL, started by the minting request.
    HUB_UPGRADE: 'session:hub-upgrade',
    // `session:hub-upgrade-lock:${sha256(jti)}` → held (SET NX, short TTL) by the one request minting that session.
    HUB_UPGRADE_LOCK: 'session:hub-upgrade-lock',
    // Single-use identity for an in-flight authorization whose spoke is OUTSIDE the hub's cookie scope
    // (e.g. civitai.red) — `session:pending-authz:${id}` → { userId, domain }, short TTL, deleted once
    // spent. Carries the just-authenticated user from the login callback to /api/auth/oauth/authorize
    // WITHOUT writing the hub's own `.civitai.com` session, which is civitai.com's session too.
    // `domain` is the spoke's registrable domain, not a full redirect_uri — see apps/auth pending-authz.ts.
    PENDING_AUTHZ: 'session:pending-authz',
  },
  OAUTH: {
    // `oauth:xchg:${jti}` → JSON record of one exchanged access token, read by introspection.
    // Expires a minute after the token does.
    TOKEN_EXCHANGES: 'oauth:xchg',
  },
  JOB: 'job',
  SEARCH_INDEX_CLEANUP: {
    // Per-index keyset scan cursor for the nightly search-index cleanup, so a pass
    // that could not walk a whole index in one run RESUMES next run instead of
    // restarting from the bottom and re-walking the same prefix forever.
    // Hash: field = cleanup index key ('models', 'users', …), value = JSON
    // { lastId, startedAt, covered }. No TTL — staleness is bounded in code by
    // `startedAt`, and an expiry would silently look identical to a completed pass.
    // See src/server/meilisearch/cleanup-cursor.ts.
    CURSORS: 'search-index-cleanup:cursors',
  },
  METRIC_RECONCILIATION: {
    // Last completed nightly reaction-exactness result, so the hourly job can
    // re-publish its gauges after a pod roll. See metric-reconciliation-audit.ts.
    NIGHTLY_EXACTNESS: 'metric-reconciliation:nightly-exactness',
  },
  BUZZ_WITHDRAWAL_REQUEST: {
    STATUS: 'buzz-withdrawal-request:status',
  },
  CREATOR_PROGRAM: {
    FLIP_PHASES: 'creator-program:flip-phases',
    BANKABLE_SNAPSHOT: 'creator-program:bankable-snapshot',
    // Hash: field = creator userId, value = JSON { through, spent }: Buzz the creator paid other
    // users from the bankable cutover up to `through`, a settled UTC day boundary. Only later days
    // are read from ClickHouse. No TTL: rename the key if what counts as paid changes.
    BANKABLE_SPENT: 'creator-program:bankable-spent',
    // String, Buzz. The smallest two-way amount between a creator and one user that the
    // counterparty review files. A positive value overrides `DEFAULT_COUNTERPARTY_REVIEW_MIN`
    // (`readMinimum`).
    COUNTERPARTY_REVIEW_MIN: 'creator-program:counterparty-review-min',
    // Hash: field = creator userId, value = JSON { filedAt, counterparties: { [userId]: two-way
    // amount when last filed } }, so only new volume is filed again. Older entries have `warnedAt`
    // and `chatId` in place of `filedAt` (`parseFiledRecord`). No TTL.
    COUNTERPARTY_REVIEW_WARNINGS: 'creator-program:counterparty-review-warnings',
    // String. How many other users the review follows Buzz through before it reaches the creator
    // again; the review clamps it to what it supports (`runCounterpartyReview`).
    COUNTERPARTY_REVIEW_MAX_HOPS: 'creator-program:counterparty-review-max-hops',
    // Hash: field = creator userId, value = JSON { [path joined by '>']: amount when last filed }.
    // Indirect transfers already filed, so only new paths or new volume are filed again. No TTL.
    COUNTERPARTY_REVIEW_INDIRECT: 'creator-program:counterparty-review-indirect',
    // JSON `PrepayoutLimits`. Ops-owned; deliberately no default in code.
    PREPAYOUT_LIMITS: 'creator-program:prepayout-limits',
  },
  LINKED_ACCOUNT_REVIEW: {
    // JSON `LinkedAccountReviewConfig`. Ops-owned; deliberately no default in code.
    CONFIG: 'linked-account-review:config',
    // Hash: field = group signature, value = ISO time it was last filed.
    FILED: 'linked-account-review:filed',
  },
  NEW_ORDER: {
    EXP: 'new-order:exp',
    FERVOR: 'new-order:fervor',
    BUZZ: 'new-order:blessed-buzz',
    PENDING_BUZZ: 'new-order:pending-buzz',
    RECENTLY_GRANTED_BUZZ: 'new-order:recently-granted-buzz',
    SMITE: 'new-order:smite-progress',
    QUEUES: 'new-order:queues',
    ACTIVE_SLOT: 'new-order:active-slot',
    RATINGS: 'new-order:ratings',
    MATCHES: 'new-order:matches',
    JUDGEMENTS: {
      ALL: 'new-order:judgments:all',
      CORRECT: 'new-order:judgments:correct',
      ACOLYTE_FAILED: 'new-order:judgments:acolyte-failed',
    },
    SANITY_CHECKS: {
      POOL: 'new-order:sanity-checks',
      FAILURES: 'new-order:sanity-failures',
    },
    CONFIG: 'new-order:config',
    PROCESSING: {
      LAST_PROCESSED_AT: 'new-order:processing:last-processed-at',
      BATCH_CUTOFF: 'new-order:processing:batch-cutoff',
      PENDING_COUNT: 'new-order:processing:pending-count',
      LOCK: 'new-order:processing:lock',
    },
  },
  SCANNER_POLICY: {
    /*
      Use: Per-(mode,label) ordered list of candidate IDs.
      Structure: hset, field = `${mode}:${label}` (e.g. 'prompt:Young'),
      value = packed string[] of candidate IDs in display order.
     */
    CANDIDATE_IDS: 'packed:system:scanner-policy:candidate-ids',
    /*
      Use: Candidate payloads keyed by mode + label + id.
      Structure: hset, field = `${mode}:${label}:${id}`,
      value = packed ScannerPolicyCandidate.
     */
    CANDIDATES: 'packed:system:scanner-policy:candidates',
    /*
      Use: Track S3-uploaded dataset workbooks AND result workbooks per
      (mode, label) so the moderator UI can list them for re-download.
      Structure: hset, field = `${mode}:${label}`, value = packed
      DatasetExportRecord[] (most recent first).
     */
    EXPORTS: 'packed:system:scanner-policy:exports',
    /*
      Use: Per-mode system prompt override for the test bench.
      Falls back to the live xguard registry's systemPrompt when unset.
      Structure: hset, field = 'prompt' | 'text', value = packed string.
     */
    SYSTEM_PROMPTS: 'packed:system:scanner-policy:system-prompts',
    /*
      Use: Cooperative cancel flag for an in-progress scoring run. Set to
      '1' by the cancelRun endpoint; the scoring loop reads it between
      rows and exits cleanly when set.
      Structure: string, key = `system:scanner-policy:run-cancel:${runId}`,
      value = '1'. TTL: 1 hour.
     */
    RUN_CANCEL: 'system:scanner-policy:run-cancel',
    /*
      Use: Per-run frozen metadata (dataset, candidates, rows, baseline,
      systemPrompt snapshot) referenced by the callback webhook. Each run
      has its own keyed copy.
      Structure: packed JSON, key = `packed:system:scanner-policy:run-state:${runId}`.
      TTL: 24 hours.
     */
    RUN_STATE: 'packed:system:scanner-policy:run-state',
    /*
      Use: Per-run results accumulator written by the callback webhook.
      Field = `${rowIdx}:${candidateId}`, value = packed ScoredResultRow.
      Structure: hash, key = `packed:system:scanner-policy:run-results:${runId}`.
      TTL: 24 hours.
     */
    RUN_RESULTS: 'packed:system:scanner-policy:run-results',
    /*
      Use: Atomic counter for completed results. Incremented by the callback
      webhook; finalization fires when value == expected total.
      Structure: integer string, key = `system:scanner-policy:run-counter:${runId}`.
      TTL: 24 hours.
     */
    RUN_COUNTER: 'system:scanner-policy:run-counter',
  },
  ENTITY_MODERATION: {
    // hset
    BASE: 'system:entity-moderation',
    KEYS: {
      /*
        Use: Specify a default policy and an optional override for each entity.
        Structure: json ({"default": string, "overrides": { EntityType?: string } })
       */
      CLAVATA_POLICIES: 'clavata-policies',
      /*
        Use: Disable certain entities from running.
        Structure: json ({ EntityType?: false })
       */
      ENTITIES: 'entities',
      /*
        Use: Toggle the wordlist check.
        Structure: boolean
       */
      RUN_WORDLISTS: 'run-wordlists',
      /*
        Use: Specify which wordlists to use.
        Structure: json (string[])
       */
      WORDLISTS: 'wordlists',
      /*
        Use: Specify which urllists to use.
        Structure: json (string[])
       */
      URLLISTS: 'urllists',
    },
    WORDLISTS: {
      // hset, dynamic keys with packed string[]
      WORDS: 'packed:system:entity-moderation:words',
      // hset, dynamic keys with packed string[]
      URLS: 'packed:system:entity-moderation:urls',
    },
  },
  TEXT_SCAN: {
    /*
      Use: runtime config for the text-scan pipeline, editable without a deploy
        (text-scan harness `putConfig`).
      Structure: json string, get/set ({ "model"?: string, "maxInputChars"?: number, "thinking"?: boolean })
     */
    CONFIG: 'system:text-scan:config',
    /*
      Use: per-entity-type rollout of text scan (text-scan harness `putModes`). A missing field is off.
      Structure: hset, field = entity type (e.g. "Model"), value = json { "shadow": 0-100, "active": 0-100 }
        (percent of entity ids in each mode; active wins)
     */
    MODES: 'system:text-scan:modes',
    /*
      Use: per-entity-type rollout of the web-search pass (text-scan harness `putWebSearchModes`).
        Model only; a missing field is off, and the effective mode never exceeds the MODES one.
      Structure: hset, field = entity type ("Model"), value = json { "shadow": 0-100, "active": 0-100 }
     */
    WEB_SEARCH: 'system:text-scan:web-search',
    /*
      Use: per-label switch for what a poi/minor detection does once the scan can act. A field set to
        "review" holds the detection for a moderator; a missing field is auto (flag immediately).
      Structure: hset, field = label ("minor" | "poi"), value = "review" (auto = field deleted)
     */
    LABEL_MODES: 'system:text-scan:label-modes',
    /*
      Use: Clavata keys (e.g. "Model", "Chat") cut over to text scan by `disableClavataFor`. The
        Clavata job skips them only while the `text-scan` Flipt kill switch is on.
      Structure: set of Clavata keys
     */
    CLAVATA_CUTOVER: 'system:text-scan:clavata-cutover',
  },
  CONTENT: {
    /*
      Use: Store markdown content for region restrictions and other warnings
      Structure: hset with content keys and markdown string values
      Example: 'region-warning:GB' -> markdown content
     */
    REGION_WARNING: 'system:content:region-warning',
  },
  WEBHOOKS: {
    MODEL_FILE_SCAN_PROCESSED: 'webhooks:model-file-scan:processed',
    // Civitai AIR checkouts already sent to AIR — `webhooks:stripe:air-notified:${checkoutSessionId}`.
    STRIPE_AIR_NOTIFIED: 'webhooks:stripe:air-notified',
    // Tipalti event ids being or already handled — `webhooks:tipalti:event:${eventId}`. Claimed
    // through claimIdempotencyKey('tipalti-event').
    TIPALTI_EVENT: 'webhooks:tipalti:event',
    // Per-workflow job-level failure reason, stashed from `job:failed`/`job:expired`
    // callbacks so the terminal workflow event can classify the failure. Short TTL.
    IMAGE_SCAN_JOB_REASON: 'webhooks:image-scan:job-reason',
  },
  RETOOL_ENDPOINT: {
    RATE_LIMIT: 'retool-endpoint:rate-limit',
    // `moderator-endpoint:exchange-jti:${jti}` → set once when an exchanged token is used; a replay
    // finds it. Outlives every such token (they live at most 60 s).
    EXCHANGE_JTI: 'moderator-endpoint:exchange-jti',
  },
  HEADLESS_POST: {
    IDEMPOTENCY: 'headless-post:idempotency',
  },
  MESSAGE_AS_CIVITAI: {
    IDEMPOTENCY: 'message-as-civitai:idempotency',
  },
  BLOCK_PUBLISH_OUTPUT: {
    IDEMPOTENCY: 'block-publish-output:idempotency',
  },
  CRUCIBLE: {
    ELO: 'crucible:elo',
    VOTED_PAIRS: 'crucible:voted',
    // Per judge: `winner>loser` for each vote, from before the set moved to the cache cluster
    // (REDIS_KEYS.CRUCIBLE.VOTE_OUTCOMES). Read only, never written.
    // 🔴 Delete with the fallback read after VOTE_OUTCOMES_SYS_FALLBACK_UNTIL (crucible.service.ts).
    VOTE_OUTCOMES: 'crucible:vote-outcomes',
    // Per judge: pair key -> the entry Elo froze on that vote (it was at the judge's cap).
    ANCHOR_VOTES: 'crucible:anchor-votes',
    SERVED_PAIR: 'crucible:served-pair',
    // Per judge: pair keys they chose never to be shown again.
    DISMISSED_PAIRS: 'crucible:dismissed-pairs',
    JUDGE_ENTRY_VOTES: 'crucible:judge-entry-votes',
    JUDGES: 'crucible:judges',
    USER_VOTES: 'crucible:user-votes',
  },
} as const;

// Cached data.
//
// The literal table. Every cache key in the app is built from one of these leaves, so applying
// the environment prefix here (see `REDIS_KEYS` below) is the single place that scopes the whole
// cache keyspace. Declared separately from the export so the `as const` literal types survive —
// `RedisKeyStringsCache` / `RedisKeyTemplateCache` are derived from these literals and are
// unchanged by the prefixing.
const REDIS_KEYS_UNPREFIXED = {
  // The daily challenge cover job's brakes (challenge-cover-gen.ts): a per-day submission count,
  // an hourly failure count, the breaker's pause and its alert throttle. All expire.
  DAILY_CHALLENGE_COVER: {
    SUBMISSIONS: 'daily-challenge-cover:submissions',
    FAILURES: 'daily-challenge-cover:failures',
    BREAKER: 'daily-challenge-cover:breaker',
    ALERT: 'daily-challenge-cover:alert',
  },
  POST_INTENT: {
    RATE_LIMIT: 'post-intent:rate-limit',
  },
  POST_BATCH: {
    /**
     * `<prefix>:<userId>:<clientKey>` → the id of the post a scheduled-batch attempt created, EX 6h,
     * so a retry of that attempt gets the post back. Losing it early falls back to matching the
     * post's first upload, which only finds a post still scheduled: a retry of a post that has
     * gone live then creates a duplicate (post-batch.service.ts `createdPostKey`).
     */
    CREATED: 'post-batch:created',
  },
  STICKER_AUTO_TRACK: {
    // Suffix `:<userId>:<UTC day>`.
    DAILY_RUNS: 'sticker-auto-track:daily-runs',
  },
  BLOCKS: {
    REGISTRY: 'packed:caches:block-registry',
    /**
     * When the orchestrator first answered NOT_FOUND for a final attempt's workflow; value epoch ms.
     * Suffix `:<attemptId>`.
     */
    RECIPE_RUNNER_WORKFLOW_GONE: 'blocks:recipe-runner-workflow-gone',
    TOKEN_RATE_LIMIT: 'blocks:token-rate-limit',
    /**
     * A moderator's grant to an app while acting as a staff account, keyed
     * `:<moderatorId>:<userId>:<impExp>:<impId>:<appBlockId>` so it belongs to one
     * impersonation and ends with it (TTL = the impersonation's remaining life). Evicted
     * means no grant.
     */
    STAFF_ACT_AS_GRANT: 'blocks:staff-act-as-grant',
    // Workflow ids submitted through the bridge under one block token (`:<jti>`), for the
    // publish-without-confirm path. TTL: the token's remaining life plus a margin.
    STANDING_MOUNT_WORKFLOWS: 'blocks:standing-mount-workflows',
    // Per-blockInstanceId revocation marker; block-scope middleware 403s when present.
    // TTL is MAX_BLOCK_TOKEN_LIFETIME_SECONDS — the longest token it must outlive
    // (the dev token), NOT 15 minutes as this line said until 2026-09-16.
    // 🔴 Deliberately NOT restated as a number here: per
    // src/server/services/block-token-lifetimes.ts (the Next app — a different
    // workspace package, so it cannot be imported from here), a hardcoded figure
    // is exactly what let this line claim 15min while dev tokens lived hours.
    // Read the constant there rather than trusting a number written here.
    REVOKED_INSTANCE: 'blocks:revoked-instance',
    // 🔴 BAN REVOCATIONS LIVE IN THEIR OWN KEYSPACE, AND THAT SEPARATION IS THE
    // SECURITY CONTROL — not a tidiness choice. When both causes shared one key,
    // `toggleEnabled(false)` (an ordinary model owner, reachable over tRPC) wrote
    // that key with no cause and DOWNGRADED a ban marker to an install marker;
    // `toggleEnabled(true)` then cleared it, and the banned publisher's pre-ban
    // token was accepted again. A value-guarded write would have been a
    // read-modify-write with a race in it; separate keys make the downgrade
    // unrepresentable — the install path cannot address this key at all.
    // Same TTL, same semantics, checked together by BlockRevocation.isRevoked.
    REVOKED_INSTANCE_BAN: 'blocks:revoked-instance-ban',
    // 🔴 A THIRD KEYSPACE, FOR PER-SCOPE CONSENT REVOCATION, AND IT IS KEYED ON A
    // DIFFERENT THING ENTIRELY: `<prefix>:<userId>:<appBlockId>`, not a blockInstanceId.
    // The value is a JSON array of the scopes that (user, app) pair has revoked, so the
    // guard can refuse the ONE route whose required scope was withdrawn instead of the
    // app's whole surface.
    //
    // WHY NOT REUSE EITHER KEY ABOVE. Same argument as the install/ban split, one step
    // out: those two are per-INSTANCE and are written by an owner/moderator action, this
    // one is per-(user, app) and is written by the VIEWER. A shared key would let one
    // population's write clear another's marker, which is exactly the downgrade the
    // install/ban split was introduced to make unrepresentable.
    //
    // 🔴 AND ITS READ FAILS **CLOSED**, unlike `BlockRevocation.isRevoked`, which
    // deliberately fails open. That asymmetry is why the two cannot share one `mGet`
    // either: one call has one catch, and these two need opposite ones. See
    // `src/server/services/blocks/consent-revocation.service.ts`.
    //
    // Same TTL relationship as the two above: it must OUTLIVE the longest token it
    // refuses. Deliberately NOT restated as a number — the constant lives in the Next
    // app's `src/server/services/block-token-lifetimes.ts`
    // (`MAX_BLOCK_TOKEN_LIFETIME_SECONDS`), a different workspace package that cannot be
    // imported from here, and a hardcoded figure is exactly what let `REVOKED_INSTANCE`'s
    // comment claim 15min while dev tokens lived 4h.
    CONSENT_REVOKED_SCOPES: 'blocks:consent-revoked-scopes',
    // Per-ecosystem-key most-popular-Checkpoint cache (JSON ValidatedCheckpoint, 1h TTL).
    POPULAR_CHECKPOINT: 'blocks:popular-checkpoint',
    // One-use marker for a GitHub Actions OIDC token an App submit presented:
    // `${ACTIONS_OIDC_JTI}:${jti}`, SET NX with a TTL that outlives the token's own expiry
    // (capped). Present ⇒ the token was already used, so the submit is refused as a replay.
    // See `src/server/services/blocks/github-actions-oidc.service.ts`.
    ACTIONS_OIDC_JTI: 'blocks:actions-oidc-jti',
    // The GitHub repositories refused personal-key submits from GitHub Actions came from, offered to
    // the app's owner to link: `${ACTIONS_REPOSITORY_PROPOSAL}:${appBlockId}`, a HASH of GitHub
    // repository id -> JSON proposal (one field per repository, capped), 7-day TTL on the key.
    // Only proposals: the link itself is the owner's confirmation, stored on `app_blocks`.
    // See `src/server/services/blocks/actions-repository-link.service.ts`.
    ACTIONS_REPOSITORY_PROPOSAL: 'blocks:actions-repository-proposal',
    // One-use marker for a recipe-runner block token at submit: `${RUNNER_SUBMIT_JTI}:${jti}`, SET NX
    // with a TTL just past the token's expiry (verifier clock tolerance). The attempt ledger bounds a
    // replay if it is evicted.
    RUNNER_SUBMIT_JTI: 'blocks:runner-submit-jti',
    // A user disconnected a runner client: `${RUNNER_REVOKED}:${userId}:${clientId}`, TTL past the
    // runner token's life. Value is the revoke time (epoch s); submits with a token minted at or
    // before it are refused.
    RUNNER_REVOKED: 'blocks:runner-revoked',
    // The reconciler cancelled a runner workflow past its reserved ceiling:
    // `${RUNNER_OVER_CEILING_CANCEL}:${attemptId}`, SET NX, 1h TTL, so it cancels once.
    RUNNER_OVER_CEILING_CANCEL: 'blocks:runner-over-ceiling-cancel',
    // The viewer chose to continue on their own Buzz past their plan's daily app Buzz cap, for
    // one UTC day: `system:blocks:buzz-opt-in:${userId}:${UTC-day}` = '1', 25h TTL. Per user
    // only (no appBlockId): it widens the BUZZ_CAP ceiling, which is per user. Deliberately NOT
    // prefixed `buzz-cap`, so a prefix match on the counters never takes it in. A lost flag asks
    // the viewer to opt in again.
    BUZZ_CAP_OPT_IN: 'system:blocks:buzz-opt-in',
    // The viewer's LAST daily app Buzz cap check refused: `system:blocks:buzz-refused:
    // ${userId}:${UTC-day}` = the cap it was refused at, expiring at the next UTC midnight. What
    // the running app's paused notice reads; a passing check or opting in deletes it. Not
    // prefixed `buzz-cap`.
    BUZZ_CAP_REFUSED: 'system:blocks:buzz-refused',
    // A spend was refused at the viewer's own per-app daily limit in the last few minutes:
    // `system:blocks:consent-limit-refused:${userId}:${appBlockId}` = the limit it was refused at.
    // What lets the host open the raise dialog for an app's request; nothing an app declares can set it.
    CONSENT_LIMIT_REFUSED: 'system:blocks:consent-limit-refused',
    // Per-user fixed-window rate limit on `blocks.getMyAppDailyLimit`, the host's read behind the
    // raise dialog: `system:blocks:daily-limit-read-rate:${userId}`.
    DAILY_LIMIT_READ_RATE: 'system:blocks:daily-limit-read-rate',
    /**
     * APP DEV PREVIEW ERRORS — the uncaught errors (and console errors) an app's own code reported
     * in its LIVE DEV PREVIEW (`BLOCK_ERROR {fatal:false}` from a dev-tunnel host only), keyed
     * `${DEV_PREVIEW_ERRORS}:<userId>:<blockId>`. A capped LIST (newest first, last 200), hard-TTL
     * EX 2h, written only while the user has a live dev tunnel of that app; read back by App
     * Assistant's app-activity read for that same user (preview-errors.service.ts).
     */
    DEV_PREVIEW_ERRORS: 'system:blocks:dev-preview-errors',
    // FORKABLE APPS: per-user fork starts in one window
    // (`system:blocks:fork-rate-limit:${userId}:${windowSeconds}`).
    FORK_RATE_LIMIT: 'system:blocks:fork-rate-limit',
    // "WORK ON THIS APP": per-user work-seed starts in one window
    // (`system:blocks:work-rate-limit:${userId}:${windowSeconds}`).
    WORK_RATE_LIMIT: 'system:blocks:work-rate-limit',
    // "WORK ON THIS APP": a version's source fingerprint, by publish-request id (its bytes never
    // change): `system:blocks:work-fingerprint:${publishRequestId}`.
    WORK_FINGERPRINT: 'system:blocks:work-fingerprint',
    // New-submission moderator alerts per submitter per UTC hour
    // (`system:blocks:review-submission-alerts:${userId}:${YYYY-MM-DDTHH}`).
    REVIEW_SUBMISSION_ALERTS: 'system:blocks:review-submission-alerts',
    // Git pushes recorded for review, per slug, and the web manifest editor's commits, per user
    // (`system:blocks:push-review-rate-limit:<slug:|user:><id>`).
    PUSH_REVIEW_RATE_LIMIT: 'system:blocks:push-review-rate-limit',
    // Agent-review auto-start budget reserved by starts in flight, in US cents, per UTC day
    // (`system:blocks:agent-review-autostart-reserved:${YYYY-MM-DD}`): the per-review cap is
    // reserved before the start and released once its report row exists (or the start failed).
    AGENT_REVIEW_AUTOSTART_RESERVED: 'system:blocks:agent-review-autostart-reserved',
    /**
     * Per-viewer UTC-day quota for App Blocks batch private uploads (`OPEN_MEDIA_UPLOAD_BATCH`),
     * across all apps: `system:blocks:media-upload-batch-daily:<items|bytes>:<userId>:<yyyy-mm-dd>`:
     * the files or bytes charged that day.
     */
    MEDIA_UPLOAD_BATCH_DAILY: 'system:blocks:media-upload-batch-daily',
    /**
     * App Blocks `kind:'training'` run generation per (viewer, app, body); see
     * block-training-quote.service. A lost count makes the next deliberate re-run of that body
     * dedupe onto the earlier run, the same outcome the code already accepts for a lost bump.
     */
    TRAINING_RUNS: 'system:blocks:training-runs',
    /**
     * APP HIBERNATE — one record per hibernation attempt, keyed
     * `system:blocks:hibernation-attempt:${attemptId}`. JSON: the user, the app and the upload key
     * civitai built. Written `SET NX` by `begin` (TTL `ATTEMPT_TTL_SECONDS`) and read by `commit`,
     * so a commit can only land the objects its own `begin` named (`app-hibernation.service.ts`).
     * A lost record answers its commit `unknown-attempt`: the sandbox service keeps the app, and
     * the upload is swept as an orphan.
     */
    HIBERNATION_ATTEMPT: 'system:blocks:hibernation-attempt',
    /**
     * SOURCE REPOS — one writer at a time per source repo, keyed
     * `system:blocks:source-repo-lock:${slug}`. `SET NX EX` around an App Assistant save or a
     * backfill seed, so two saves of one app never race each other into a spurious conflict
     * (`app-source-repo.service.ts`). Released by its holder; the TTL frees a dead holder's lock.
     */
    SOURCE_REPO_LOCK: 'system:blocks:source-repo-lock',
    /**
     * PUBLISHED SOURCE VIEW (`app-source-view.service.ts`), all with a TTL: the file tree of a
     * published commit (`...:tree:${slug}:${sha}`) and a file's text by blob sha
     * (`...:blob:${sha}`), both immutable for their key; and a one-minute, single-use zip download
     * ticket (`SOURCE_ZIP_TICKET`).
     */
    SOURCE_VIEW: 'system:blocks:source-view',
    SOURCE_ZIP_TICKET: 'system:blocks:source-zip-ticket',
    // Per app slug (`...:${slug}`): LOCK (SET NX EX) serialises the live pointer Jobs of one app;
    // DIRTY asks the lock holder to look at the app again before it lets go. The takedown mark
    // beside them is durable and stays in REDIS_SYS_KEYS.
    LIVE_POINTER_LOCK: 'system:blocks:live-pointer-lock',
    LIVE_POINTER_DIRTY: 'system:blocks:live-pointer-dirty',
    /**
     * APP DEV TUNNEL — the per-user keys of a dev tunnel, all tagged `{<userId>}` so the script
     * that lists a tunnel (`LIST_DEV_TUNNEL`, dev-tunnel.service.ts) runs in one slot:
     * `...:user:{<userId>}:<blockId>` (the user's live session for that block),
     * `...:user-index:{<userId>}` (the blocks a ban must find), and a start's client key,
     * `...:client-start:{<userId>}:<clientKey>` / `...:client-cancelled:{<userId>}:<clientKey>`.
     * Every key carries a TTL. The session, credential, host and spend records stay in
     * REDIS_SYS_KEYS.BLOCKS.DEV_TUNNEL.
     */
    DEV_TUNNEL_USER: 'system:blocks:dev-tunnel',
  },
  DOWNLOAD: {
    /**
     * `<prefix>:<userKey>`: the download limiter's per-user count, EX 1h. Seeded from
     * `fetchDownloadCount` on a miss, then INCRBY per counted download (rate-limiting.ts).
     */
    COUNT: 'download:count',
    /*
      Use: requests for one file by one user in the last day, so repeats of a file (a resumed
      download) count toward the download limit only past a cap. A lost entry costs at most one
      extra counted download. See src/server/utils/download-repeats.ts.
      Structure: integer, key = `${REPEATS}:${userKey}:${fileId}`, SET NX EX 24h + INCR in one
      single-key MULTI.
     */
    REPEATS: 'download:repeats',
    /** `<prefix>:<provider>:<hour>`: a provider's downloads this hour. See provider-download.limiter.ts. */
    PROVIDER: 'download:provider',
  },
  DOWNLOAD_LINK: {
    // `dl:mint-rate:<cred|user>:<id>:<minute>`: fixed-window mint counters.
    MINT_RATE: 'dl:mint-rate',
    // `dl:link:<sha256(id)>` — hash of one download link (credential, user, version, file, expiresAt,
    // fetches). The raw id is never stored.
    LINK: 'dl:link',
    // `dl:linkid:<linkId>` → the link's hash key, for revoking one link by its public linkId.
    LINK_ID: 'dl:linkid',
    // `dl:reuse:<credential>:<fileId>:<userId|public>` → the hash key of the link a repeat mint returns.
    REUSE: 'dl:reuse',
    // `dl:links:cred:<credential>` — set of the hash keys a credential minted, for revoking them all.
    CRED_LINKS: 'dl:links:cred',
  },
  USER: {
    BASE: 'user',
    SESSION: 'session:data2',
    CACHE: 'packed:user',
    SETTINGS: 'user:settings',
  },
  EMAIL_VERIFICATION: 'email:verification',
  SESSION: {
    USER_TOKENS: 'session:user-tokens2',
    // `${SWITCH_FOLLOW}:${sha256(ticket)}` → the account civitai.com just switched to, for the hub to follow when
    // the browser visits /switch/follow with that ticket. Short TTL, deleted on first read; a lost ticket only
    // means the hub does not follow.
    SWITCH_FOLLOW: 'session:switch-follow',
  },
  BUZZ_EVENTS: 'buzz-events',
  // `<prefix>:<userId>` — images reacted to in the signup burst window (new-account-guard.ts).
  SIGNUP_REACTED_IMAGES: 'buzz-events:signup-reacted-images',
  GENERATION: {
    RESOURCE_DATA: 'packed:generation:resource-data-5',
    /** @deprecated Bare-token orchestrator bearers. Superseded by TOKENS_OWNED; drains by TTL (~1h). */
    TOKENS: 'generation:tokens',
    /**
     * Orchestrator bearers stored as `<userId>.<token>`, so a read can VERIFY the token belongs to
     * the user it was fetched for instead of trusting the field key. Anything reading this hash must
     * strip the prefix — the raw value is not a usable bearer. A separate key from TOKENS on purpose:
     * a pod on an older build reading an encoded value would send it verbatim and get a 401 with no
     * self-heal, so the two formats never share a key.
     */
    TOKENS_OWNED: 'generation:tokens:owned',
    COUNT: 'generation:count',
    BLOCKED_PROMPTS: 'generation:blocked-prompts',
    QUERIED_WORKFLOWS: 'packed:generation:queried-workflows',
    // Workflows the v2 rater rated mature (key :<workflowId>); a later post attempt keeps the gate
    // without re-rating.
    MODEL3D_RATING_V2_MATURE: 'generation:model3d-rating-v2-mature',
    MODEL3D_PREVIEW_V2_PENDING: 'generation:model3d-preview-v2-pending',
    MODEL3D_PREVIEW_V2_RETRY: 'generation:model3d-preview-v2-retry',
    MODEL3D_RATING_V2_CLEAR: 'generation:model3d-rating-v2-clear',
  },
  TRAINING: {
    // What a Studio auto-label submit counted against the daily quota ({ userId, day, count } JSON),
    // key :<workflowId>. Only a workflow with this record can give items back; lost, they stay counted.
    STUDIO_AUTO_LABEL_SUBMITTED: 'training:studio-auto-label-submitted',
    // Studio auto-label items given back to a user's daily quota, key :<userId>:<yyyy-mm-dd>; capped
    // at the daily limit so failing items can't run unbounded.
    STUDIO_AUTO_LABEL_RELEASED_DAILY: 'training:studio-auto-label-released-daily',
    // Steps of a Studio auto-label workflow whose failure already gave its item back to the daily
    // quota (set of step names), key :<workflowId>. Lost early, a later poll gives those items
    // back again: at most one workflow's failed items, and only to today's quota.
    STUDIO_AUTO_LABEL_RELEASED: 'training:studio-auto-label-released',
    // Items the Training Studio auto-labelled per user per UTC day (system-paid), key :<userId>:<yyyy-mm-dd>.
    STUDIO_AUTO_LABEL_DAILY: 'training:studio-auto-label-daily',
    // Training Studio's v2 image rating per dataset blob (packed), key :<raterModel>:<blobId lowercased>.
    // Blobs are immutable.
    STUDIO_DATASET_RATING: 'packed:training:studio-dataset-rating',
    // Training Studio dataset rating use per user per UTC day, key :<kind>:<userId>:<yyyy-mm-dd>.
    STUDIO_DATASET_RATING_DAILY: 'training:studio-dataset-rating-daily',
    // Training Studio dataset blobs already sent to the v2 rater, key :<raterModel>:m<level>:<blobId
    // lowercased>, so a failed or unanswered rating is not sent again on every view. Lost early, the
    // blob is sent once more, within the daily allowance.
    STUDIO_DATASET_RATING_SENT: 'training:studio-dataset-rating-sent',
    // Hash of source workflow id → 'retrain' | 'refund-only': the only runs `/api/mod/training/retrain-source`
    // acts on, and how. Written by hand with an expiry; deleting it, or its eviction, refuses every call.
    RETRAIN_ALLOWLIST: 'training:retrain-allowlist',
  },
  OAUTH: {
    AUTHORIZATION_CODES: 'packed:oauth:authorization-codes',
    DEVICE_CODES: 'packed:oauth:device-codes',
    DEVICE_USER_CODES: 'packed:oauth:device-user-codes',
    OIDC_CONTEXT: 'packed:oauth:oidc-context',
    // `packed:oauth:refresh-tombstone:<sha256 of the token>` → the chain a rotated refresh token
    // belonged to (family id, user, client). TTL at most 7 days, and never past the rotated token's own
    // expiry. Presenting a tombstoned token is reuse: the auth hub revokes the chain. See apps/auth
    // src/lib/server/oauth/offline-grant.ts.
    REFRESH_TOMBSTONES: 'packed:oauth:refresh-tombstone',
    // A ban's mark on a self-only client it disabled: see src/server/services/oauth-ban-marker.ts.
    BAN_DISABLED: 'oauth:ban-disabled',
  },
  SYSTEM: {
    MODERATED_TAGS: 'packed:system:moderated_tags',
    TAG_RULES: 'system:tag-rules',
    SYSTEM_TAGS: 'system:tags',
    TAGS_NEEDING_REVIEW: 'system:tags-needing-review',
    TAGS_BLOCKED: 'system:tags-blocked',
    HOME_EXCLUDED_TAGS: 'system:home-excluded-tags',
    FEED_TAG_BAR_TAGS: 'system:feed-tag-bar-tags',
    BLOCKLIST: 'system:blocklist',
    PROMPT_ALLOWLIST: 'packed:system:prompt-allowlist',
    NOTIFICATION_COUNTS: 'system:notification-counts',
    /** Per-user daily web-push quota counters: `<prefix>:<userId>:<YYYY-MM-DD>`. */
    PUSH_QUOTA: 'system:push-quota',
    CATEGORIES: 'system:categories',
    BLOCKED_BROWSING_TAGS: 'system:blocked-browsing-tags',
    // `<prefix>:<key>` = the userId an image upload key was issued to (TTL 30 days). A cache: the
    // cache cluster can evict a record before its TTL under memory pressure, so 30 days is a
    // maximum. A miss falls back to the upload request log, then the caller's own Image rows.
    UPLOAD_KEY_OWNER: 'system:upload-key-owner',
    UPLOAD_BYTES_CHECKED: 'system:upload-bytes-checked',
    /** Per-user daily notification-email counters: `<prefix>:<userId>:<YYYY-MM-DD>`. */
    NOTIFICATION_EMAIL_USER_QUOTA: 'system:notification-email-user-quota',
    /** Per-type hourly notification-email counters: `<prefix>:<type>:<YYYY-MM-DDTHH>`. */
    NOTIFICATION_EMAIL_TYPE_QUOTA: 'system:notification-email-type-quota',
  },
  FLIPT: {
    // `system:flipt:snapshot:<FLIPT_ENVIRONMENT>` — the last Flipt evaluation snapshot a process
    // fetched live (JSON), and `…:meta` beside it ({ savedAt, etag }). A process that cannot reach
    // Flipt at startup evaluates from it. Written by @civitai/flipt's createKvSnapshotStore, which
    // reads and writes the two keys one command at a time, never together.
    SNAPSHOT: 'system:flipt:snapshot',
  },
  APP: {
    // `app:held-sheet:code:<sha256(code)>` — one sign-in code for the held-media sheet, 60 s, single use.
    HELD_SHEET_CODE: 'app:held-sheet:code',
    // `app:held-sheet:session:<sha256(token)>` — one held-media sheet session, sliding idle expiry.
    // A lost session (eviction included) signs the sheet out; the moderator signs in again.
    HELD_SHEET_SESSION: 'app:held-sheet:session',
    // `app:review-batch:<sha256(batchId)>` — one review-sheet batch, plain JSON. Written by the
    // main app's mint, read by the moderator app's sign-in and batch routes.
    REVIEW_BATCH: 'app:review-batch',
    // `app:review-batch-key:<keyId>` — set of the live batch hashes one moderator API key minted.
    REVIEW_BATCH_KEY: 'app:review-batch-key',
    // `app:review-batch-idem:<keyId>:<sha256(idempotencyKey)>` — the hash of the batch that key last
    // minted under that idempotency key, so a repeat revokes it; `…-lock:…` holds a mint in flight.
    REVIEW_BATCH_IDEM: 'app:review-batch-idem',
    REVIEW_BATCH_IDEM_LOCK: 'app:review-batch-idem-lock',
    // `app:review-sheet:session:{<sha256(token)>}` — one general-tier review sheet session, and
    // `…:batches` beside it, the batches it holds. Tagged so one DEL ends both.
    REVIEW_SHEET_SESSION: 'app:review-sheet:session',
    // `app:orchestrator-token:<userId>` — the hub access token a moderator signed in to the orchestrator
    // with from the moderator app, kept until it expires. A lost one signs them in again without a prompt.
    ORCHESTRATOR_TOKEN: 'app:orchestrator-token',
  },
  IMAGE_UPLOAD: {
    // Chunked upload-relay session — hash `system:image-upload:relay-session:${sessionId}` holding
    // the owning userId, the server-minted key, the multipart uploadId and one ETag per part. A lost
    // session fails that upload, which the client starts again.
    RELAY_SESSION: 'system:image-upload:relay-session',
  },
  FEEDBACK: {
    // Fixed-window count of HQ filing attempts per reporter — `system:feedback:hq-filing:${userId}`.
    HQ_FILING: 'system:feedback:hq-filing',
  },
  TRAINING_DATA_SCAN: {
    // Resubmits per zip, from any counted path — `system:training-data-scan:heal-attempts:${fileId}:${urlHash}`.
    HEAL_ATTEMPTS: 'system:training-data-scan:heal-attempts',
    // Definite "can't read the zip" answers per zip — same key shape.
    HEAL_UNREADABLE: 'system:training-data-scan:heal-unreadable',
    // Counted resubmit workflows already taken back — `system:training-data-scan:heal-taken-back:${workflowId}`.
    HEAL_TAKEN_BACK: 'system:training-data-scan:heal-taken-back',
    // Scans whose archive listing failed, per zip — same key shape as HEAL_ATTEMPTS.
    EXTRACTION_FAILURES: 'system:training-data-scan:extraction-failures',
    // Workflows already counted there — `system:training-data-scan:extraction-failure-counted:${workflowId}`.
    EXTRACTION_FAILURE_COUNTED: 'system:training-data-scan:extraction-failure-counted',
  },
  WEBHOOKS: {
    // Delivery ids already handled by the HQ task webhook — `webhooks:hq:processed:${webhookId}`.
    // A lost id lets a redelivery re-close the task's entries, which is idempotent.
    HQ_PROCESSED: 'webhooks:hq:processed',
    // Once-an-hour marker per version and per file for the orchestrator cache bust after a failed
    // scan; a lost marker costs one more bust.
    MODEL_FILE_SCAN_FAILURE_BUST: 'webhooks:model-file-scan:failure-bust',
    // Per file, what a maintenance rescan's result did, read back by the rescan script for its stop
    // rule and summary. A lost entry reads as still in flight.
    MODEL_FILE_MAINTENANCE_RESCAN_RESULT: 'webhooks:model-file-scan:maintenance-result',
  },
  REMIX_APP: {
    // A choice ask's per-option prices, per run, segment and step, while that ask is open.
    OPTION_PRICES: 'remix-app:option-prices',
    // One error log per workflow whose run details do not verify, so polling does not repeat it.
    SEAL_LOGGED: 'remix-app:seal-logged',
    // A fresh random token after every mod write; the registry cache key carries it. Kept longer
    // than a registry cache entry lives, so when it expires no entry of the generation readers fall
    // back to is still alive.
    REGISTRY_GENERATION: 'remix-app:registry-generation',
  },
  CACHES: {
    ECOSYSTEM_SEO: 'packed:caches:ecosystem-seo',
    TEXT_SCAN_PROMPTS: 'packed:caches:text-scan-prompts',
    RESOURCE_LOAD_RESIDENCY: 'packed:caches:resource-load-residency',
    // Keyed by ModelFile id, whose range overlaps version ids, so never reuse the version key above.
    RESOURCE_LOAD_FILE_RESIDENCY: 'packed:caches:resource-load-file-residency',
    // Full resource-intent responses (degraded ones under a short TTL). The v1
    // segment pins the response shape; see resource-intent.service.ts for the
    // rest of the key (…:<sha256> of prompt|baseModel|browsingLevel|cap|specVersion).
    // `cap` is in there because it bounds the shortlist and so bounds the cached
    // suggestions — omitting it let one prompt's entry be reused across limits.
    JEV_RESOURCE_INTENT: 'packed:caches:jev-resource-intent:v1',
    METRIC_EXCLUDED_USERS: 'packed:caches:metric-excluded-users',
    // `<prefix>:<userId>:<type|all>` — the ranked ids behind /api/v1/creator/engagement?sort=engagement.
    CREATOR_ENGAGEMENT_RANKING: 'packed:caches:creator-engagement-ranking:v1',
    // `<prefix>:<userId>` — the 30-day reacted-image candidates, shared by every ranking type.
    CREATOR_ENGAGEMENT_CANDIDATES: 'packed:caches:creator-engagement-candidates:v1',
    // `<prefix>:<event>:<userId>:<placements hash>` — each placed hat's views where it is now.
    EVENT_HAT_PLACEMENT_STATS: 'packed:caches:event-hat-placement-stats:v1',
    // `<prefix>:ip-blacklist` / `<prefix>:user-blacklist` — the raw KeyValue row the
    // download routes check. See download-blocklist.service.ts.
    DOWNLOAD_BLOCKLIST: 'packed:caches:download-blocklist',
    // The live per-provider download tokens. See provider-download/provider-token.store.ts.
    PROVIDER_DOWNLOAD_TOKENS: 'packed:caches:provider-download-tokens',
    // `<prefix>:<userId>` — the account's standing ({ muted, banned, exists }). See account-standing.service.ts.
    ACCOUNT_STANDING: 'packed:caches:account-standing',
    // The song ids with the most plays in the last 7 days, for /music's "Rising this week". See song-rising.service.ts.
    RISING_SONGS: 'packed:caches:rising-songs',
    // `<prefix>:<songId>` — the workflow id of a song's waveform measurement still running, and a
    // marker after one failed. See song-peaks.service.ts.
    SONG_PEAKS_RUNNING: 'packed:caches:song-peaks-running',
    SONG_PEAKS_FAILED: 'packed:caches:song-peaks-failed',
    // `<prefix>:<songId>` — the workflow id of a song's music tagging still running, and a marker
    // after one failed. See song-music-tags.service.ts.
    SONG_TAGGING_RUNNING: 'packed:caches:song-tagging-running',
    SONG_TAGGING_FAILED: 'packed:caches:song-tagging-failed',
    // `<prefix>:<blobId>` — an App Block media blob's scan verdict. See blobRatings.ts `readBlobState`.
    BLOCK_MEDIA_BLOB_STATE: 'packed:caches:block-media-blob-state',
    // `<prefix>:<blobId>` — set after a failed, timed-out or pending verdict read (see `BLOB_STATE_BACKOFF_SECONDS`).
    BLOCK_MEDIA_BLOB_STATE_BACKOFF: 'packed:caches:block-media-blob-state-backoff',
    // `<prefix>:<uploadId>` — a search-by-image upload: owner, blob id and scan workflow id, for an
    // hour. See image-search-upload.service.ts.
    SEARCH_UPLOAD: 'packed:caches:search-upload',
    // `<prefix>:<userId>:<blobId>` — the viewer's upload of that blob, so a repeat reuses its scan.
    SEARCH_UPLOAD_REF: 'packed:caches:search-upload-ref',
    // `<prefix>:<userId>` — set while the viewer's last upload is still being scanned.
    SEARCH_UPLOAD_PENDING: 'packed:caches:search-upload-pending',
    // `<prefix>:<userId>` — held while one of the viewer's upload searches runs, so the daily count is
    // never read and written by two at once.
    SEARCH_UPLOAD_SEARCHING: 'packed:caches:search-upload-searching',
    // `<prefix>:<checkId>` — see is-this-ai-watermark.service.ts (CheckRecord, TTL).
    IS_THIS_AI_CHECK: 'packed:caches:is-this-ai-check',
    // `<prefix>:<userId>:<blobId>` — the viewer's latest check of that blob, reused by a repeat
    // unless it could not answer.
    IS_THIS_AI_CHECK_REF: 'packed:caches:is-this-ai-check-ref',
    FILES_FOR_MODEL_VERSION: 'packed:caches:files-for-model-version-2',
    MULTIPLIERS_FOR_USER: 'packed:caches:multipliers-for-user',
    REWARD_ACCOUNT: 'packed:caches:reward-account',
    TAG_IDS_FOR_IMAGES: 'packed:caches:tag-ids-for-images',
    PAID_ACCESS: 'packed:caches:paid-access',
    PAID_ACCESS_CAP_TIER: 'packed:caches:paid-access-cap-tier',
    // `<prefix>:<clientId>:<resource>`
    HUB_SERVICE_TOKEN: 'packed:caches:hub-service-token',
    SIGNALS_SIGNED_URL: 'packed:caches:signals-signed-url',
    FEATURE_PAGES_VIEWER_HANDLE: 'packed:caches:feature-pages-viewer-handle',
    // `<prefix>:count:<subject>` and `<prefix>:list:<subject>:<limit>:<after>` (verified connector
    // answers), and `<prefix>:topic:<subject>` (whether civitai holds a topic for the subject).
    FEATURE_PAGES_LIVE_READ: 'packed:caches:feature-pages-live-read',
    // `<prefix>:row:<surface>:<entityType>:<entityId>` (a cached space row) and
    // `<prefix>:written:<surface>:<entityType>:<entityId>` (when that row was last written) —
    // the display read of a placement space. See placement-space.service.ts.
    PLACEMENT_SPACE: 'packed:caches:placement-space',
    USER_COSMETICS: 'packed:caches:user-cosmetics',
    USER_OWNED_STICKER: 'packed:caches:user-owned-sticker',
    COSMETICS_OLD: 'packed:caches:cosmetics',
    COSMETICS: 'packed:caches:cosmetics2',
    DEFAULT_COSMETICS: 'packed:caches:default-cosmetics',
    PROFILE_PICTURES: 'packed:caches:profile-pictures:v5',
    // The version before PROFILE_PICTURES: the main and moderator apps clear it beside the new one
    // until every app that reads it (main, moderator, feed-go) runs the new key. Feed-go may release
    // in any order; moderator must release no later than main, as an older moderator build clears
    // only this one. Remove a release after all three run the new key.
    PROFILE_PICTURES_PREVIOUS: 'packed:caches:profile-pictures:v4',
    // `<prefix>:<folderId>` — a profile folder's item counts and card items, as visitors see them.
    // See profile-folder-reads.service.ts.
    PROFILE_FOLDER_SUMMARIES: 'packed:caches:profile-folder-level-summaries',
    IMAGES_FOR_MODEL_VERSION: 'packed:caches:images-for-model-version-2',
    VERSION_SHOWCASE: 'packed:caches:version-showcase',
    // `<prefix>:<versionId>:<site>:<sorted image ids>`: which of those a showcase may fill in.
    VERSION_SHOWCASE_FILL: 'packed:caches:version-showcase-fill',
    EDGE_CACHED: 'packed:caches:edge-cache',
    TAGGED_CACHE: 'packed:caches:tagged-cache',
    DATA_FOR_MODEL: 'packed:caches:data-for-model-2',
    BLOCKED_USERS: 'packed:caches:blocked-users',
    BLOCKED_BY_USERS: 'packed:caches:blocked-by-users',
    BASIC_USERS: 'packed:caches:basic-users',
    BASIC_TAGS: 'packed:caches:basic-tags',
    BASIC_TAGS_BY_NAME: 'packed:caches:basic-tags-by-name',
    ENTITY_AVAILABILITY: {
      MODEL_VERSIONS: 'packed:caches:entity-availability:model-versions',
    },
    OVERVIEW_USERS: 'packed:caches:overview-users',
    FEATURED_MODELS: 'packed:featured-models-2',
    // Integer (INCRBY), no TTL: bumped by every bustFeaturedModelsCache after the entry above is
    // refilled. Each pod drops its in-process copy of the featured list when this moves.
    FEATURED_MODELS_STAMP: 'caches:featured-models-stamp',
    OFFICIAL_MODELS: 'packed:caches:official-models',
    // Per model id, 60 s: the resource picker's official-pin records (officialPinRecordsCache in
    // src/server/services/resource-select.service.ts). feed-go reads it (apps/feed-go/internal/
    // resourceselect/pin.go: KeyOfficialPin), so the name is shared: change both or neither.
    RESOURCE_SELECT_OFFICIAL_PIN: 'packed:caches:resource-select-official-pin',
    // Per viewer and browsing level: the model ids that lead their first page of Hot.
    PERSONAL_HOT_LEAD: 'packed:caches:personal-hot-lead',
    // Global: models with a recent new version, the lead's candidates.
    PERSONAL_HOT_LEAD_CANDIDATES: 'packed:caches:personal-hot-lead-candidates',
    // Per domain and browsing level: the /models landing's Hot row, as a signed-out viewer sees it.
    MODELS_LANDING_HOT: 'packed:caches:models-landing-hot',
    LANDING_SPOTLIGHT: 'packed:caches:landing-spotlight',
    HOME_BLOCKS_PERMANENT: 'packed:caches:home-blocks-permanent',
    HOME_BLOCKS_SYSTEM: 'packed:caches:home-blocks-system',
    IMAGE_META: 'packed:caches:image-meta',
    IMAGE_METADATA: 'packed:caches:image-metadata',
    ANNOUNCEMENTS: 'packed:caches:announcement',
    // Per user and live targeted-announcement set: the ids of those the user is targeted by.
    ANNOUNCEMENT_MEMBERSHIP: 'packed:caches:announcement-membership',
    THUMBNAILS: 'packed:caches:thumbnails',
    IMAGE_METRICS: 'packed:caches:image-metrics',
    ARTICLE_STATS: 'packed:caches:article-stats',
    POST_STATS: 'packed:caches:post-stats',
    USER_FOLLOWS: 'packed:caches:user-follows',
    NEW_CREATORS: 'packed:caches:new-creators',
    MODEL_TAGS: 'packed:caches:model-tags',
    MODEL_VOTABLE_TAGS: 'packed:caches:model-votable-tags',
    MODEL_VERSION_PUBLIC_DONATION_GOALS: 'packed:caches:model-version-public-donation-goals',
    IMAGE_TAGS: 'packed:caches:image-tags',
    TENSOR_METADATA: 'packed:caches:tensor-metadata',
    TENSOR_METADATA_SUMMARY: 'packed:caches:tensor-metadata-summary',
    // Per user: 'none' (listed no quants) or 'some' (started one, so never answer from here).
    USER_QUANTS: 'caches:user-quants',
    // Per user: their quant list just failed to load, so don't ask Quant Studio again yet.
    USER_QUANTS_DOWN: 'caches:user-quants-down',
    IMAGE_RESOURCES: 'packed:caches:image-resources',
    USER_DOWNLOADS: 'packed:caches:user-downloads:v2',
    // Legacy annual-sub-payment and reward rows, per user and query window.
    LEGACY_PREPAID_DELIVERIES: 'packed:caches:legacy-prepaid-deliveries',
    MOD_RULES: {
      MODELS: 'packed:caches:mod-rules:models:v2',
      IMAGES: 'packed:caches:mod-rules:images',
    },
    RESOURCE_OVERRIDES: 'packed:caches:resource-overrides',
    NEW_ORDER: {
      RANKS: 'new-order:ranks',
      RATE_LIMIT: {
        MINUTE: 'new-order:rate-limit:minute',
        HOUR: 'new-order:rate-limit:hour',
        DAY: 'new-order:rate-limit:day',
        COOLDOWN: 'new-order:rate-limit:cooldown',
      },
    },
    TOP_EARNERS: 'packed:caches:top-earners',
    SUPPORTED_CRYPTO_CURRENCIES: 'packed:caches:supported-crypto-currencies',
    CRYPTO_CONVERSION_RATE: 'packed:caches:crypto-conversion-rate',
    CRYPTO_MIN_AMOUNT: 'packed:caches:crypto-min-amount',
    TAG_PAGE_SEO: 'packed:caches:tag-page-seo',
    // Per-tag-name lookup backing `tag.getTagWithModelCount` (the tag page's
    // id/name/unfeatured resolve). ~2.5M calls/peak of a near-static citext row
    // read; keyed by the lowercased tag name (mirrors citext case-insensitivity),
    // positive results only (unknown names stay uncached so a new tag is findable
    // immediately), busted on tag delete. See `getTagWithModelCount` in tag.service.
    TAG_WITH_MODEL_COUNT: 'packed:caches:tag-with-model-count',
    // Total-creators count for the v1 /api/v1/creators pagination metadata. The
    // underlying dbRead.user.count scans the whole ~892k-row Model table on every
    // call (~1174ms in EXPLAIN ANALYZE); the total is a slowly-moving aggregate so
    // a few-minutes-stale value in totalItems/totalPages is harmless.
    CREATORS_COUNT: 'packed:caches:creators-count',
    CREATOR_SHOWCASE_CANDIDATES: 'packed:caches:creator-showcase-candidates',
    // Remix app whatIf price per (app, tier, aspect, user tier, mod, currencies): `quoteRemixApps`.
    REMIX_APP_QUOTE: 'packed:caches:remix-app-quote',
    // The remix app rows (`app_blocks` with a remix status): `getRemixAppRegistry`, busted on every mod edit.
    REMIX_APP_REGISTRY: 'packed:caches:remix-app-registry',
    // A user remix app's approved source by its sha256, and the fixed text read off its syntax.
    REMIX_APP_SOURCE: 'packed:caches:remix-app-source',
    REMIX_APP_LITERALS: 'packed:caches:remix-app-literals',
    // A pass on a user remix app's author part, by source sha256 and judged-text sha256. Passes only.
    REMIX_APP_AUTHOR_VERDICT: 'packed:caches:remix-app-author-verdict',
    // The user-independent active-auction list backing `auction.getAll` (~21.8
    // calls/s at peak, hitting the PRIMARY DB `dbWrite`). Output is a single global
    // `{ id, auctionBase, lowestBidRequired }[]` with no per-user/ctx variance, so
    // one global key serves everyone. Short TTL (30s), no bust: the set is time-
    // windowed (startAt<=now<endAt, transitions bounded to <=30s) and the frequently-
    // mutating input is bids (each shifts lowestBidRequired) — busting per-bid at
    // ~21/s would defeat the cache, and a slightly-stale lowestBidRequired is display-
    // only (bid submission re-validates the true minimum server-side). See
    // `getAllAuctions` in auction.service.
    ACTIVE_AUCTIONS: 'packed:caches:active-auctions',
    // Readers' latest choice per way on from one storyline chapter: `<prefix>:<chapterId>`.
    // Rewritten on each choice. See storyline.service.
    STORYLINE_FORK_COUNTS: 'packed:caches:storyline-fork-counts',
    // url -> {id, url, hideMeta, type, mimeType} lookup backing the internal image-delivery
    // endpoint (`/api/internal/image-delivery/[id]`, ~9.2 req/s at peak). The near-immutable
    // `Image WHERE url = $1` single-row read is the highest-volume DB query in the
    // profile. Keyed by the EXACT url (case/whitespace-sensitive — the WHERE key is not
    // normalized), positive results only (an unknown url stays uncached so a newly
    // registered image resolves immediately), busted when `hideMeta` flips in
    // updatePostImage. See `getCachedImageDeliveryMetadata` in image-delivery.service.
    // `:v2` — the cached value gained `type`/`mimeType`. Entries packed by the previous
    // release hold only `{id, url, hideMeta}`, and a hit on one would serve a response with
    // the media-type fields MISSING (indistinguishable, to a caller, from "this image has
    // no mimeType") for up to the TTL after a release. A new key prefix makes the widened
    // shape correct from the first request instead; the cold window costs at most one
    // single-row indexed lookup per url per TTL.
    IMAGE_DELIVERY_METADATA: 'packed:caches:image-delivery-metadata:v2',
    // Per-user `id -> isValidCreatorMember(boolean)` for the read-time metric-privacy /
    // donation-goal hide gate (#3266). Near-static per user; both TRUE and FALSE are
    // cached (the resolver is a total function over the id). Busted on any subscription
    // change via `invalidateSubscriptionCaches`; TTL backstops the non-webhook paths.
    // See `getValidCreatorMembershipMap` in creator-membership.service.
    CREATOR_MEMBERSHIP_VALID: 'packed:caches:creator-membership-valid',
    // Per-user `id -> { hideModelBuzz, hideModelDownloads, hideModelGenerations }` — the
    // three model-metric-privacy DEFAULT flags read off `User.settings` at read time
    // (#3266). A tiny derived slice so the hot model-read paths (feed / v1 list /
    // associated) never fetch + synchronously deserialize the FULL `settings` blob per
    // owner per request just to read three booleans. Busted on any settings write via
    // `setUserSetting`; `CacheTTL.md` backstops any other writer. See
    // `getUserMetricPrivacyDefaultsMap` in creator-membership.service.
    USER_METRIC_PRIVACY_DEFAULTS: 'packed:caches:user-metric-privacy-defaults',
    CONTEST_COMMUNITY_SCORE: 'packed:caches:contest-community-score',
    // Contest entries per image; see src/server/services/contest-collection-items.cache.ts.
    CONTEST_COLLECTION_ITEMS: 'packed:caches:contest-collection-items',
    // Public collections holding each image, for the image page; see
    // src/server/services/image-public-collections.service.ts.
    IMAGE_PUBLIC_COLLECTIONS: 'packed:caches:image-public-collections',
    // Which host images have any remix-gallery placement, so the card and gallery reads skip
    // the database for the hosts that have none; see
    // src/server/services/remix-gallery-hosts.cache.ts.
    REMIX_GALLERY_HOSTS: 'packed:caches:remix-gallery-hosts',
    // Async contest-scoring runs: per-run state, the per-collection pointer to the
    // most recent run, and the scored result each run produces. Every key carries a
    // TTL, so the whole namespace self-cleans and no table backs it.
    CONTEST_SCORE_RUN: 'packed:caches:contest-score-run',
    // Per-user derived view of a TRAINING workflow for raw-AIR (epoch blob)
    // generation: the workflow's epoch blob keys + the training step's completion
    // date. Keyed `<userId>:<workflowId>` — the fetch behind it is scoped to the
    // caller's orchestrator token, so the userId segment keeps one user's cached
    // ownership proof from ever serving another's request. Short TTL, no bust:
    // epochs only accumulate while training runs, and a stale-by-minutes view
    // only delays a brand-new epoch becoming generatable. See
    // `validateRawAirResources` in orchestration-new.service.
    TRAINING_EPOCH_BLOBS: 'packed:caches:training-epoch-blobs',
    // `<ownerId>:<blobId>` -> a freshly signed url for a published training epoch, re-signed with
    // the owner's orchestrator token. Short TTL, well under the signed lifetime; see mini/[id].ts.
    EPOCH_BLOB_RESIGNED_URL: 'packed:caches:epoch-blob-resigned-url',
    // Storage keys of every file on a weights-locked version. See weights-lock.service.
    WEIGHTS_LOCKED_KEYS: 'packed:caches:weights-locked-keys',
    // Per-user creator card (`user.getCreator` by id): the user row slice, links, stats, rank,
    // worn cosmetics and published-model count. Short TTL; busted on profile writes and on every
    // session refresh. See user-creator.service.
    USER_CREATOR: 'packed:caches:user-creator',
    // userId -> the event hat their avatar shows during the event (src/server/events/showcase-hat.ts).
    SHOWCASE_HAT: 'packed:caches:showcase-hat',
    // Tree Farm shipped-tree image id -> its ornament and people counts and first placers
    // (src/server/events/tree-farm/tree-card.ts).
    TREE_FARM_TREE_CARD: 'packed:caches:tree-farm-tree-card',
    // `<prefix>:<userId>:<UTC date>` -> that player's ornaments ready to hang today, for the event
    // strip (getMyReadyCount, src/server/events/tree-farm/tree-farm.service.ts).
    TREE_FARM_READY_COUNT: 'packed:caches:tree-farm-ready-count',
    // Bearer-credential lookup: `<prefix>:<hash of the key>` -> the ApiKey row the bearer path
    // reads. Personal and system keys only, positive results only, short TTL, tombstoned on
    // revocation. See src/server/auth/api-key-principal-cache.ts.
    API_KEY_PRINCIPAL: 'packed:caches:api-key-principal',
    // `<prefix>:<apiKeyId>` — set-if-absent marker that lets one request per key per hour write
    // `ApiKey.lastUsedAt`. Plain string value.
    API_KEY_LAST_USED: 'caches:api-key-last-used',
    // `<prefix>:<window>:<client address>` -> hash of accountId -> the first API key id that account
    // presented from that address in the window. One fixed window per key, with a TTL; see
    // src/server/auth/api-key-client-accounts.ts.
    API_KEY_CLIENT_ACCOUNTS: 'caches:api-key-client-accounts',
    // `<prefix>:<window>:<client address>` -> count of privileged-route refusals the app issued to
    // that address in the window, with a TTL; see src/server/auth/privileged-route-rejections.ts.
    PRIVILEGED_ROUTE_REJECTIONS: 'caches:privileged-route-rejections',
    // `<prefix>:<window>:<client address>:<apiKeyId>` — set-if-absent marker so that signal reports
    // a key from an address once per window. Plain string value, with a TTL.
    API_KEY_REJECTED_CLIENT_REPORTED: 'caches:api-key-rejected-client-reported',
    // `<prefix>:<YYYY-MM-DD>` (UTC day) -> HyperLogLog of the ids of the personal API keys that
    // authenticated through `?token=` that day; the users' ids in PERSONAL_KEY_QUERY_USERS. Ids
    // only, never a key. A few days' TTL; see src/server/auth/personal-key-auth-metrics.ts.
    PERSONAL_KEY_QUERY_KEYS: 'caches:personal-key-query-keys',
    PERSONAL_KEY_QUERY_USERS: 'caches:personal-key-query-users',
    // `<prefix>:<ip|net>:<window>:<client address or network>` -> count of failed API-key
    // authentications from that source in the fixed window, with a TTL of one window. No key
    // material. See src/server/auth/api-key-auth-throttle.ts.
    API_KEY_AUTH_FAILURES: 'caches:api-key-auth-failures',
    // `<prefix>:<ip|net>:<client address or network>` -> the epoch ms its cooldown ends, set if
    // absent with a TTL of the cooldown. See src/server/auth/api-key-auth-throttle.ts.
    API_KEY_AUTH_COOLDOWN: 'caches:api-key-auth-cooldown',
  },
  RESEARCH: {
    RATINGS_COUNT: 'research:ratings-count',
    RATINGS_PROGRESS: 'research:ratings-progress',
  },
  COUNTERS: {
    REDEMPTION_ATTEMPTS: 'counters:redemption-attempts',
    EMAIL_VERIFICATIONS: 'counters:email-verifications',
    BUG_REPORTS: 'counters:bug-reports',
    FEATURE_PAGES_LIFTS: 'counters:feature-pages-lifts',
    /** `<prefix>:<userId>`: chat messages sent in the hour from the first, EX 1h (chat.service.ts). */
    CHAT_MESSAGES: 'counters:chat-messages',
  },
  LIVE_NOW: 'live-now',
  // Footer Status dot state from status.civitai.com, written by the site-status-poll job.
  SITE_STATUS: 'site-status',
  TAG: 'tag',
  EVENT: {
    BASE: 'event', // special case
    EVENT_CLEANUP: 'eventCleanup',
    CACHE: 'packed:event',
    // An event's Hat Turf state, `event-turf:{<event>}:<part>` (turfKeys in
    // src/server/events/turf/turf-map.ts): every part shares the event's tag, because one script
    // writes the map, counts, stamps and feed indexes together. No TTL: the every-5-minute
    // reconcile (reconcileAllTurf) rebuilds all of it from Postgres.
    TURF: 'event-turf',
    // Holiday Tree Farm boards and goal; key shape and hash-tag rationale in boardKeys
    // (src/server/events/tree-farm/boards.service.ts).
    TREE_FARM_BOARDS: 'event-treefarm-boards',
  },
  COSMETICS: {
    IDS: 'cosmeticIds',
  },
  TRPC: {
    BASE: 'packed:trpc',
    LIMIT: {
      BASE: 'packed:trpc:limit',
      KEYS: 'packed:trpc:limit:keys',
      // `<userId>` hashes of abuse limits the user is refused by now: field = limiter key,
      // value = retry time (epoch ms), each field expiring at that time.
      ACTIVE: 'trpc:limit:active',
    },
    // `<bucket>:<userId>` sorted sets of in-flight request slots (`inFlightLimit`).
    IN_FLIGHT: 'trpc:in-flight',
  },
  MODEL: {
    GALLERY_SETTINGS: 'model:gallery-settings',
  },
  LAG_HELPER: 'lag-helper',
  HOLIDAY: {
    '2023': {
      BASE: 'holiday2023',
      CACHE: 'packed:holiday2023',
    },
    '2024': {
      BASE: 'holiday2024',
      CACHE: 'packed:holiday2024',
    },
  },
  BIRTHDAY: {
    // Must equal BIRTHDAY_2026_EVENT; birthday2026.event.ts fails to compile otherwise.
    '2026': { BASE: 'birthday2026' },
  },
  TREE_FARM: {
    // Must equal TREE_FARM_2026_EVENT; treefarm2026.event.ts fails to compile otherwise.
    '2026': { BASE: 'treefarm2026' },
  },
  BEEHIIV: {
    NEWSLETTER: 'newsletter',
  },
  HOMEBLOCKS: {
    BASE: 'packed:home-blocks',
    FEATURED_COLLECTIONS_STATE: 'home-blocks:featured-collections:state',
    // The current rotation pass: eligible collection ids that have not had their turn yet. At most
    // one integer per eligible collection, consumed from the front, with an hour's TTL.
    FEATURED_COLLECTIONS_CYCLE: 'home-blocks:featured-collections:cycle',
    FEATURED_COLLECTIONS_CYCLE_LOCK: 'home-blocks:featured-collections:cycle-lock',
    // Consecutive live auto-feature runs where the curation selector removed every candidate.
    AUTO_FEATURE_SELECTOR_ZERO_RUNS: 'home-blocks:auto-feature:selector-zero-runs',
  },
  CACHE_LOCKS: 'cache-lock',
  BUZZ: {
    // v2: these three feed one forecast (earned / poolSize x poolValue) and each expires on its own
    // day-long TTL, `earned` per user. Widening them to count green without moving the keys would
    // serve a green `earned` over a yellow-only pool for up to a day — every mixture wrong, none of
    // them an error. Bump all three together whenever any of their predicates changes.
    POTENTIAL_POOL: 'buzz:potential-pool:v2',
    POTENTIAL_POOL_VALUE: 'buzz:potential-pool-value:v2',
    EARNED: 'buzz:earned:v2',
  },
  CREATOR_SERVICES: {
    ACCESS_RECORDED_SINCE: 'packed:caches:creator-services:access-recorded-since',
  },
  CREATOR_PROGRAM: {
    CAPS: 'packed:caches:creator-program:caps',
    CASH: 'packed:caches:creator-program:cash',
    BANKED: 'packed:caches:creator-program:banked',
    BANKABLE: 'packed:caches:creator-program:bankable',
    PREV_MONTH_STATS: 'packed:caches:creator-program:prev-month-stats',
    POOL_VALUE: 'packed:caches:creator-program:pool-value',
    POOL_SIZE: 'packed:caches:creator-program:pool-size',
    POOL_FORECAST: 'packed:caches:creator-program:pool-forecast-v2',
  },
  NEW_ORDER: {
    RATED: 'new-order:rated',
  },
  QUEUES: {
    SEEN_IMAGES: 'queues:recent-images',
  },
  ARTICLE: {
    SCAN_UPDATE: 'article:scan-update',
    RESCAN: 'article:rescan',
  },
  SSR: {
    /*
      Use: full-page renders of one URL by one viewer in one fixed window, for the same-URL
      reload-loop guard (src/server/utils/ssr-loop-guard.ts). Losing an entry only delays a trip.
      Structure: integer, key = `ssr:same-url-loop:{<subject>|<urlHash>}:<windowIndex>`, INCR +
      EXPIRE (SSR_LOOP_KEY_TTL_SECONDS) per render. The hash tag keeps one viewer's windows in one slot, so the MULTI
      that reads the previous windows never spans slots.
     */
    SAME_URL_LOOP: 'ssr:same-url-loop',
  },
  CRAWLER_BUDGET: {
    /*
      Use: requests from one known crawler family on one surface (page renders, tRPC requests) in
      one fixed window, counted across every server, for the crawler budget
      (src/server/utils/crawler-budget.server.ts). Losing an entry only lets that family through
      for the rest of the window.
      Structure: integer, key = `crawler-budget:<surface>:<family>`, INCRBY + EXPIRE
      (CRAWLER_BUDGET_WINDOW_SECONDS) through the shared fixed-window helper. One key per family and
      surface, so at most eight keys exist at a time.
     */
    BASE: 'crawler-budget',
  },
  REACTION: {
    /*
      Use: marks a reaction toggle arriving, so a reverse toggle on the same user, entity and
      reaction inside the window is ignored as a client double-fire.
      Structure: string '1' set NX PX, key = `reaction:toggle-guard:${userId}:${entityType}:${entityId}:${reaction}`.
     */
    TOGGLE_GUARD: 'reaction:toggle-guard',
  },
  RATING_REVIEW: {
    /*
      Use: per-user count of rating disputes filed in the current 24h window, across every entity type.
      Structure: integer (INCR), TTL 24h set on the first increment
     */
    RATE_LIMIT: 'rating-review:rate',
  },
  REPORT: {
    /*
      Use: Report ids whose status was changed in the last few minutes, so a cached queue snapshot
      (or a lagging replica) cannot put an already-resolved report back in front of a moderator.
      Structure: hash, field = reportId, value = '1', whole-key TTL.
      Read by: the moderator app's dashboard, which filters its most-reported list through it.
     */
    RESOLVED_RECENT: 'report:resolved-recent',
  },
  TEXT_SCAN: {
    /*
      Use: throttles the "missing prompt rows" error to one log per key per interval.
      Structure: string '1' set NX with a TTL, key = `text-scan:missing-prompt-logged:${promptKey}`.
     */
    MISSING_PROMPT_LOGGED: 'text-scan:missing-prompt-logged',
    /*
      Use: attempts the retry job has made per article; past the cap it sends nothing, so a call that
      keeps failing is not billed forever. Lost on eviction, an article gets up to one more round of retries.
      Structure: integer (INCRBY), TTL 31d, key = `text-scan:category-retries:${articleId}`.
     */
    CATEGORY_RETRIES: 'text-scan:category-retries',
    /*
      Use: the text hash the last submitted category call read, so a save whose scan is skipped
        re-asks only when the category text changed (a media-only article edit). Lost on eviction,
        the next save of that entity sends one more call.
      Structure: string, TTL 31d, key = `text-scan:category-sent:${entityType}:${entityId}`.
     */
    CATEGORY_SENT: 'text-scan:category-sent',
    /*
      Use: one moderator resolution of a re-detected poi/minor label at a time, per model and label
        (`resolveTextScanRedetection`). Expires on its own if the process dies mid-ruling.
      Structure: string, set NX with EX, key suffix = "<modelId>:<label>"
     */
    REDETECTION_LOCK: 'system:text-scan:redetection-lock',
  },
  V3_SHADOW: {
    /*
      Use: a V3 shadow producer's daily budget, reserved before each submit, so in-flight work counts
        (`admit` in src/server/services/v3-shadow/producer.ts). Lost on eviction, a producer may spend up to
        one more day's cap that day.
      Structure: integer (INCRBY), TTL 2d, key = `v3-shadow:budget:{${producer}:${yyyy-mm-dd}}:${rows|spend}`.
     */
    BUDGET: 'v3-shadow:budget',
  },
  MEMBERSHIP_EXTEND: {
    // Per-member lock around a moderator's Stripe membership extend, cancel or re-sync.
    LOCK: 'membership-extend:lock',
  },
  MESSAGE_AS_CIVITAI: {
    // Per-target lock: one moderator send to a user at a time.
    SEND_LOCK: 'message-as-civitai:send-lock',
  },
  REGISTRY_ADAPTER: {
    // The content-addressed served state a registry cursor names —
    // `system:registry-adapter:snapshot:${digest}`. TTL refreshed on every resume; a lost one
    // only expires that cursor (the consumer re-snapshots).
    SNAPSHOT: 'system:registry-adapter:snapshot',
    // The newest snapshot digests of one stream, newest first — list
    // `system:registry-adapter:stream-states:${truncated sha256 of the stream schema}`. Digests
    // that fall off it are deleted, which bounds what one stream keeps; same TTL as the snapshots.
    STREAM_STATES: 'system:registry-adapter:stream-states',
    // The last signing seq issued for one signed entity, with a hash of the content it was issued
    // for — JSON `{ contentHash, seq }` at
    // `system:registry-adapter:signing-seq:${truncated sha256 of the entity URN}`. Long TTL,
    // refreshed on every write. A lost one only moves that entity's next seq to the current time.
    SIGNING_SEQ: 'system:registry-adapter:signing-seq',
  },
  CRUCIBLE: {
    USER_BUZZ_WON: 'packed:caches:crucible:user-buzz-won',
    /*
      Use: a judge's own votes, so pairs those votes already decide by transitivity are not served.
      Structure: set of `winner>loser`, key = `crucible:vote-outcomes:${crucibleId}:${userId}`,
      TTL 30d. A cache: a lost or missing set only serves a pair the judge could have skipped.
     */
    VOTE_OUTCOMES: 'crucible:vote-outcomes',
  },
  BOT_CACHE: {
    /*
      Use: a crawler's page HTML (edge-verified or self-declared by User-Agent), so a repeat
      request for the URL is not rendered again.
      Structure: packed { pattern, headers, body (brotli HTML) }, key =
      `botcache:v1:${buildId}:${device}:${host}:${path}?${sortedQuery}` (device m/t/d, query
      limited to the route's allowlisted params for a self-declared crawler), TTL
      `BOT_CACHE_ORIGIN_TTL_S` (default 300s).
     */
    HTML: 'botcache:v1',
    /*
      Use: the stores from self-declared crawlers in one fixed window, counted across every server,
      for the bot cache's shared store budget (src/server/bot-cache/bot-cache-origin.ts). Losing it
      only restarts the window's count.
      Structure: integer, one key, SET NX EX + INCR through the shared fixed-window helper
      (takeClusterWindowCount).
     */
    SELF_DECLARED_STORES: 'botcache:self-declared-stores',
  },
  SEMANTIC_SEARCH: {
    /*
      Use: one aligned block of ranked candidate ids from the search service, shared by every viewer
      whose filter and viewer class match, so a repeated search makes no Qdrant call.
      Structure: packed { ids: number[], correctedQuery?: string },
      key = `${CANDIDATES}:${collection}:${sha256({ query, qdrantFilter, sort, start, viewerClass })}`, TTL 10m.
     */
    CANDIDATES: 'semantic-search:candidates',
  },
  FEED_GO: {
    /*
      Use: the Training Data listing rule set (trainingDataListingRulesId) of the build running the
      `training-data-rules-live-writer` job (its only writer, every minute), read by feed-go before
      it serves a public model API body listing a Training Data file
      (src/server/services/feed-go-training-data-rules.ts).
      Structure: hash, field = rule set id, value '1'; each field expires
      FEED_GO_TRAINING_DATA_RULES_TTL_MS after its last write (HPEXPIRE), so the hash holds only the builds whose job still runs.
     */
    TRAINING_DATA_RULES_LIVE: 'feed-go:training-data-rules-live',
  },
} as const;

/**
 * The cache key table, environment-scoped.
 *
 * Identical to `REDIS_KEYS_UNPREFIXED` in production (same object, byte-identical keys); on a
 * deployment that sets `CACHE_KEY_NAMESPACE` every leaf carries the `<namespace>:` prefix, so a
 * non-production deployment cannot read or overwrite a production cache entry. See
 * ./cache-key-prefix for the full rationale — in particular why the namespace is explicit rather
 * than derived from `IS_PREVIEW`.
 */
export const REDIS_KEYS = applyCacheKeyPrefix(REDIS_KEYS_UNPREFIXED);

// These are used as subkeys after a dynamic key, such as `user:13:stuff`
// we should probably be flipping all redis keys to have any dynamic keys come at the end
export const REDIS_SUB_KEYS = {
  USER: {
    MODEL_ENGAGEMENTS: 'model-engagements', // cache
    PRIVATE_ENTITY_ACCESS: 'private-entity-access', // cache
  },
  EVENT: {
    COSMETICS: 'cosmetics', // cache
    CONTRIBUTORS: 'contributors', // sys
    PARTNERS: 'partners', // sys
    ADD_ROLE: 'add-role', // sys
    MANUAL_ASSIGNMENTS: 'manual-assignments', //sys
    // Join-time team balancing (src/server/events/team-balance.ts).
    TEAM_BALANCE_LIST: 'team-balance-list', // sys
    TEAM_BALANCE_TOTALS: 'team-balance-totals', // sys
    TEAM_BALANCE_ASSIGNED: 'team-balance-assigned', // sys
    DISCORD_ROLES: 'discord-roles', // sys
    POINTS: 'points', // sys
    ROSTER: 'roster', // sys
    WINNER: 'winner', // sys
  },
  QUEUES: {
    MERGING: 'merging', // sys
    CONSUMING: 'consuming', // sys
  },
} as const;

/**
 * How long after a mute or unmute the account-standing cache is busted again: past the 10 s refill
 * lock, so a refill that read the row before the change cannot leave the old standing behind.
 */
export const ACCOUNT_STANDING_REBUST_MS = 11_000;
