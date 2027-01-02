// @ts-check
import * as z from 'zod';
import { zc } from '~/utils/schema-helpers';
import { isEnvSwitchOn } from '@civitai/shared/env-switch';
import { TRPC_MAX_BATCH_SIZE } from '~/shared/constants/trpc.constants';
import {
  commaDelimitedNumberArray,
  commaDelimitedStringArray,
  commaDelimitedStringObject,
  stringToArray,
} from '~/utils/zod-helpers';
import { isProd } from './other';
import { isClusterLocalServiceUrl } from './cluster-local-url';
import { isPlainHttpsUrl } from './plain-https-url';
import { parseBotCacheOriginTtl } from './bot-cache-origin-ttl';

// Strict integer env values: digits only, so '', ' 3', '2.5' and '-1' are rejected instead of being
// coerced (z.coerce turns '' into 0). Mirrors packages/civitai-db/src/env.ts — both schemas are
// pinned to the same cases by src/env/__tests__/appdata-pool-env.test.ts.
const intString = (min: number, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .regex(/^\d+$/, 'expected a whole number')
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));
// A bare hostname or IPv4 address (no scheme, userinfo, port, path or IPv6 literal).
const HOSTNAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

/**
 * Specify your server-side environment variables schema here.
 * This way you can ensure the app isn't built with invalid env vars.
 */
/** A positive integer of at least 2, or undefined when unset or empty. No default. */
const optionalSignalThreshold = () =>
  z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    z.coerce.number().int().min(2).optional()
  );

export const serverSchema = z
  .object({
    DATABASE_IS_PROD: zc.booleanString.default(isProd),
    DATABASE_URL: z.url(),
    DATABASE_REPLICA_URL: z.url(),
    DATABASE_REPLICA_LONG_URL: z.url().optional(),
    DATABASE_SSL: zc.booleanString.default(true),
    // The monolith no longer connects to the notification DB — that moved to apps/notifications, which
    // the monolith reaches via @civitai/notifications (NOTIFICATIONS_ENDPOINT). Optional now: nothing in
    // src/ reads these; kept so existing envs that still set them don't error.
    NOTIFICATION_DB_URL: z.url().optional(),
    NOTIFICATION_DB_REPLICA_URL: z.url().optional(),
    DATAPACKET_DATABASE_RO_URL: z.url().optional(),
    // App Blocks W4-KV-v0 — connection to cnpg-cluster-apps (`apps` DB) where
    // each approved app block gets an isolated schema. civitai-web is the only
    // service with these creds; apps never see DB credentials directly. Optional
    // so PR previews + dev environments that haven't provisioned the apps DB
    // yet keep starting (the storage tRPC procedures throw cleanly when unset).
    APPS_DATABASE_URL: z.url().optional(),
    // App Blocks document store — a SEPARATE least-privilege connection to the
    // same datastore, as a role holding only `appdata_rw` (never superuser or
    // BYPASSRLS; the store checks and refuses). Unset → the document store is
    // disabled (`storage_disabled`); it never falls back to APPS_DATABASE_URL.
    APPDATA_DATABASE_URL: z.url().optional(),
    // The document store's pool is sized on its own, not by DATABASE_POOL_MAX (default 4 per
    // process). The idle timeout falls back to DATABASE_POOL_IDLE_TIMEOUT when unset.
    APPDATA_POOL_MAX: intString(1).default(4),
    APPDATA_POOL_IDLE_TIMEOUT: intString(0).optional(),
    // Optional reroute (e.g. through a connection pooler): replaces only the host and/or port of
    // APPDATA_DATABASE_URL, keeping its user, password, database and query. Unset → unchanged.
    APPDATA_DATABASE_HOST: z
      .string()
      .regex(HOSTNAME_PATTERN, 'expected a hostname or IPv4 address')
      .optional(),
    APPDATA_DATABASE_PORT: intString(1, 65535).optional(),
    // App Storage record core (`services/apps/app-record.ts`). OFF by default. On: the record
    // export (`appStorage.exportMine`); off, that route is NOT_FOUND.
    APP_RECORD_CORE_ENABLED: zc.booleanString.optional().default(false),
    DATABASE_CONNECTION_TIMEOUT: z.coerce.number().default(0),
    DATABASE_POOL_MAX: z.coerce.number().default(20),
    NOTIFICATION_POOL_MAX: z.coerce.number().optional(),
    DATABASE_POOL_IDLE_TIMEOUT: z.coerce.number().default(30000),
    DATABASE_READ_TIMEOUT: z.coerce.number().optional(),
    DATABASE_WRITE_TIMEOUT: z.coerce.number().optional(),
    REDIS_URL: z.url(),
    REDIS_CLUSTER: z.preprocess((x) => x === 'true', z.boolean().default(false)),
    REDIS_CLUSTER_NODES: z.string().optional(), // Comma-separated list of cluster node URLs for redundant discovery
    REDIS_CLUSTER_REFRESH_INTERVAL: z.coerce.number().default(30000), // Topology refresh interval in ms (default 30s)
    REDIS_SYS_URL: z.url(),
    // Optional Sentinel-mode env vars for the `system` Redis client. When
    // REDIS_SYS_SENTINELS is unset (default), the existing REDIS_SYS_URL path is
    // used and behavior is unchanged. When set, src/server/redis/client.ts
    // switches the system client to `createSentinel(...)` against this Sentinel
    // pool. See claudedocs/sysredis-ha-migration-runbook.md (datapacket-talos)
    // for the rollout sequence.
    REDIS_SYS_SENTINELS: z.string().optional(), // comma-separated host:port list, e.g. "<sentinel-service>.<namespace>.svc.cluster.local:26379"
    // Master group name. No default — the cluster uses "sysmaster", and the
    // historical Sentinel default ("mymaster") would silently fail every lookup.
    // The superRefine below makes this required whenever REDIS_SYS_SENTINELS is set.
    REDIS_SYS_SENTINEL_NAME: z.string().optional(),
    REDIS_SYS_SENTINEL_PASSWORD: z.string().optional(), // only set if sentinel-auth is enabled (not initially)
    REDIS_TIMEOUT: z.preprocess((x) => (x ? parseInt(String(x)) : 5000), z.number().optional()),
    // Socket-level inactivity timeout (ms). Passed to node-redis `socket.socketTimeout`,
    // which maps to net.Socket.setTimeout — an IDLE timer that fires when NO read OR
    // write activity happens on the live socket for this long (any command write or
    // received reply resets it; verified empirically against @redis/client@5.8.3 +
    // a real redis-server). Its job is to kill a SILENT half-open connection (pod
    // reschedule/failover with no RST/FIN): during a real stall the in-flight command
    // is PARKED in the node-redis queue and blocks every subsequent write (including
    // the keepalive PING), so the idle timer runs to completion and tears the dead
    // socket down in ~REDIS_SOCKET_TIMEOUT_MS instead of waiting ~30s for OS TCP
    // keepalive — the root cause of the api-primary 504 cascades. 10s is comfortably
    // above normal round-trip latency (<5ms). Tunable so it can be widened/disabled in
    // prod without a redeploy.
    //
    // ⚠️ INVARIANT: REDIS_PING_INTERVAL_MS MUST stay well below this value, otherwise a
    // HEALTHY but idle socket (off-peak, a cold slot range, a quiet pod) goes idle for
    // > socketTimeout with no traffic and the idle timer fires on a perfectly good node
    // → spurious reconnect churn. The keepalive PING is what keeps an idle-but-healthy
    // socket under the timeout. client.ts derives + clamps the ping interval to enforce
    // this even if the two envs are mis-set; see getBaseClient().
    REDIS_SOCKET_TIMEOUT_MS: z.coerce.number().default(10000),
    // socketTimeout for the SYSTEM (sysRedis) client specifically. The structural
    // 504-cascade fix above is needed on the CLUSTER (cache) client, where a silent
    // half-open parks ALL request handlers. The system client is single-node and mostly
    // idle, and the flaky single-replica sysRedis backend does not cleanly complete the
    // TCP close on teardown — so the aggressive 10s socketTimeout there does NOT heal a
    // blip, it ACCUMULATES half-closed sockets ([RxClosing TxClosing]) into a reconnect
    // storm that wedges /api/health (the readiness probe) for hours. Default 0 = disabled
    // → the sys client reverts to its pre-#2556 self-healing behavior (a sys half-open
    // just blips the 5s health-check deadline and clears, no teardown storm). Tunable up
    // if a real sys half-open guard is ever wanted, but it must be paired with a backend
    // that closes cleanly. See getBaseClient().
    REDIS_SYS_SOCKET_TIMEOUT_MS: z.coerce.number().default(0),
    // Wall-clock deadline (ms) for EVERY per-request sysRedis read (the refreshToken
    // MULTI and the single-command config/session reads). The sys client has no
    // socketTimeout (above), and node-redis's per-command timeout can't bound a command
    // once written nor any MULTI sub-command — so on a silent half-open a sys read parks
    // (~OS-keepalive minutes) per request without this. Bounds the request handler and
    // fails open. 0 disables it. See redis/sys-read-deadline.ts withSysReadDeadline().
    // 1000: a 1s bound rarely fires on a healthy store and halves what each read costs while the
    // store is hung.
    REDIS_SYS_READ_TIMEOUT_MS: z.coerce.number().default(1000),
    // How long an enforcing tRPC caller rate-limit count (trpc/caller-rate-limit.ts) waits on the
    // store before the call is admitted uncounted. The store answers in well under a millisecond;
    // this covers stalls on the calling side. Capped at the log-only deadline (1000 ms): log-only
    // counts run off the request path, and a larger value would only hold signed-in calls longer.
    TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS: z.coerce
      .number()
      .int()
      .positive()
      .max(1000)
      .default(500),
    // Process-wide breakers for the hot request-path reads (redis/sys-read-breaker.ts): one shared by the
    // reads that opt in with withSysReadBreaker, and one for the session revocation read alone
    // (withRevocationReadBreaker); these three settings apply to both. After THRESHOLD consecutive failed
    // reads through one breaker (a timeout or a client/connection error; an error reply from the store does
    // not count), its reads reject at once instead of waiting out the deadline, until COOLDOWN passes and
    // one probe read succeeds. Dark by default — while off, they wait on the client as before. Plain
    // withSysReadDeadline reads never consult either.
    REDIS_SYS_READ_BREAKER_ENABLED: zc.booleanString.default(false),
    REDIS_SYS_READ_BREAKER_THRESHOLD: z.coerce.number().int().positive().default(5),
    REDIS_SYS_READ_BREAKER_COOLDOWN_MS: z.coerce.number().int().positive().default(5000),
    // Thresholds of the API-key client detection signals (src/server/auth/api-key-client-accounts.ts,
    // src/server/auth/privileged-route-rejections.ts). Unset or empty turns that signal off: it records
    // nothing and makes no Redis call.
    API_KEY_CLIENT_ACCOUNTS_THRESHOLD: optionalSignalThreshold(),
    // The key of feed-go's signed parity-replay proof (src/server/auth/feed-go-parity-replay-auth.ts), a
    // secret only this app and feed-go hold. Unset: AUTH_INTERNAL_TOKEN is the key. Set it on these pools
    // and feed-go together: on one side only, every replay reads bad_mac.
    FEED_GO_PARITY_REPLAY_SECRET: z.string().optional(),
    API_KEY_REJECTED_CLIENT_THRESHOLD: optionalSignalThreshold(),
    // The multi-account signal's window, in seconds: a whole number of minutes from one minute to one
    // hour. Unset or empty keeps the shared one-hour window (client-address-window.ts).
    API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS: z.preprocess(
      (value) => (value === '' || value === null ? undefined : value),
      z.coerce
        .number()
        .int()
        .min(60)
        .max(3600)
        .refine((seconds) => seconds % 60 === 0, 'a whole number of minutes')
        .optional()
    ),
    // The failed-API-key-authentication throttle (src/server/auth/api-key-auth-throttle.ts), read only
    // while the `api-key-auth-throttle` flag is `shadow` or `enforce`. A source crossing its threshold
    // of failed authentications within the window is throttled for the cooldown.
    API_KEY_AUTH_FAILURE_IP_THRESHOLD: intString(1).default(30),
    API_KEY_AUTH_FAILURE_NET_THRESHOLD: intString(1).default(100),
    API_KEY_AUTH_FAILURE_WINDOW_SECONDS: intString(1).default(600),
    API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS: intString(1).default(1800),
    // On: an upload route answers 503 instead of handing out a key whose issue record could not
    // be written. Off: the key is handed out and the save-time ownership check decides.
    UPLOAD_KEY_REFUSE_UNRECORDED: zc.booleanString.default(false),
    // Bound on the sys client's node-redis command queue. The sys client has no
    // socketTimeout, so on a SILENT half-open it is only cleared by OS TCP keepalive
    // (minutes), during which every authenticated request enqueues a MULTI that never
    // drains → an UNBOUNDED queue → heap growth / OOM. Capping the queue makes new
    // commands fast-fail (`The queue is full`) once wedged, which the fail-open callers
    // catch — bounding the heap instead of OOMing the pod. 0 = unbounded (node-redis
    // default). Only applied to the system client; the cache client self-bounds via its
    // socketTimeout. See getBaseClient().
    REDIS_SYS_COMMANDS_QUEUE_MAX_LENGTH: z.coerce.number().default(10000),
    // Keepalive PING interval (ms). node-redis issues a `PING` every interval ONLY when
    // the socket is otherwise idle (a parked/in-flight command blocks it from being
    // written). Each PING is a write+reply round-trip that resets the socketTimeout idle
    // timer, so it keeps a HEALTHY idle socket alive while a genuinely half-open one
    // (where the parked command blocks the PING) still trips socketTimeout. MUST be
    // comfortably below REDIS_SOCKET_TIMEOUT_MS — client.ts additionally clamps it to
    // min(this, socketTimeout/2) so the invariant holds even on a misconfig. Default 5s
    // (≈ half the 10s default socketTimeout). PING load is trivial: one tiny command per
    // idle node per interval (cluster: per node; a few nodes × pods × 0.2/s).
    REDIS_PING_INTERVAL_MS: z.coerce.number().default(5000),
    // Bounded per-command wall-clock timeout (ms) for the CLUSTER (cache) client ONLY —
    // a defensive backstop BENEATH REDIS_SOCKET_TIMEOUT_MS that guarantees no cluster
    // command can hang forever.
    //
    // Observed on civitai-dp-prod SSR pool: a small (~0.5%) minority of cluster commands
    // NEVER settle (the `_execute` promise neither resolves nor rejects), even though the
    // socketTimeout above should reject a stuck command in ~10s. Inferred cause (not proven
    // from node-redis source): node-redis CLUSTER retry / topology-rediscovery re-routes a
    // command across reconnects, so the outer `_execute` promise the instrumentation wraps
    // is orphaned. Each such command (1) leaks the redis_commands_inflight gauge (inc'd in
    // instrumentCommands, the matching dec only fires when `_execute` settles) and (2) PARKS
    // the request handler up to ~125s until the client/CF disconnects → flat-125s 499s on
    // normal SSR routes. (SSR inflight climbed 104→32,331 over ~14h; ~2,828 flat-125s 499s
    // at peak; healthy pods show 0.)
    //
    // This races `_execute` against a rejecting timer so a command that doesn't settle in
    // time REJECTS — which makes the wrapped promise settle → `.finally(done)` fires → the
    // inflight gauge dec's AND the handler unparks with an error instead of a 125s hang.
    // The reject flows the SAME way an existing cluster read error already does (socketTimeout
    // has rejected stuck commands down these paths since #2556): BOTH fetchThroughCache AND
    // createCachedObject/Array.fetch now catch it and fail-open (degraded origin fetch → slow
    // 200, bounded against a DB stampede by per-id single-flight — see cache-helpers.ts
    // degradedIdInFlight). createCachedArray.fetch was made fail-open so this reject degrades
    // rather than 500ing: before it, a deadline-reject down a cachedObject read propagated as a
    // 500 (a 68-min two-pod 500 spike on 2026-06-17). Correct regardless of the exact node-redis
    // internal cause.
    //
    // Default 15000 (15s): ~650× over the ~23ms healthy-completion p99 (zero risk of clipping a
    // legitimate slow command) and well below the ~125s client ceiling. Sits ABOVE
    // REDIS_SOCKET_TIMEOUT_MS (10s) so it is a true BACKSTOP — socketTimeout still does the
    // primary teardown when it works; this only catches the commands it doesn't. NOTE: this is a
    // GLOBAL cap on EVERY cluster command, but only the cache-read paths (fetchThroughCache +
    // createCachedArray) fail open — a non-fail-open command that rejects on the deadline still
    // surfaces as an error. Lowering this (toward ~3s, which is safe for the now-fail-open cache
    // reads) is DEFERRED to a separate change so the createCachedArray fail-open above can be
    // soaked + attributed first without bundling a global timeout change. 0 disables it.
    // Cluster-scoped: the SYSTEM client is untouched (it uses REDIS_SYS_READ_TIMEOUT_MS — see the
    // #2556/#2586 sys-client regression). See redis/command-deadline.ts withCommandDeadline() +
    // instrumentCommands() and utils/cache-helpers.ts (fetchThroughCache + createCachedArray
    // fail-open).
    REDIS_CLUSTER_COMMAND_TIMEOUT_MS: z.coerce.number().default(15000),

    // ── CLUSTER CACHE FAST-FAIL (redis/cluster-cache-guard.ts) ────────────────────────
    // Wall-clock bound on a request-path cluster-cache call wrapped by clusterCacheGuard; a call
    // that misses it is treated as a cache miss (or the caller's own fallback). On by default: it
    // only bounds a wait. 0 turns the deadline off (the 15s backstop above then applies).
    REDIS_CACHE_READ_DEADLINE_MS: z.coerce.number().default(250),
    // Process-wide breaker over the same calls: after THRESHOLD consecutive failures, guarded calls
    // fail without touching the client until COOLDOWN passes and one probe succeeds. Dark by
    // default — while off, every call still goes to the client.
    REDIS_CACHE_BREAKER_ENABLED: zc.booleanString.default(false),
    REDIS_CACHE_BREAKER_THRESHOLD: z.coerce.number().int().positive().default(5),
    REDIS_CACHE_BREAKER_COOLDOWN_MS: z.coerce.number().int().positive().default(5000),
    // fetchThroughCache: when the origin fetch throws and an expired entry is still cached, answer
    // with that entry instead of the error — only for callers that opt in (serveStaleOnError: true).
    // Dark by default.
    FETCH_THROUGH_CACHE_SERVE_STALE: zc.booleanString.default(false),
    // Bound on the replication-lag flag read (db/db-lag-helpers.ts). A read that misses it or
    // fails routes to the replica, which is what a missing flag already does. 0 disables the bound.
    REPLICATION_LAG_CHECK_TIMEOUT_MS: z.coerce.number().default(200),

    // ── CLUSTER CLIENT SELF-HEAL WATCHDOG (FIX #1, the inflight-leak wedge) ──────────
    //
    // The per-command deadline (REDIS_CLUSTER_COMMAND_TIMEOUT_MS) reaps each individual
    // orphaned `_execute` promise (turns a 125s hang into an error so the gauge dec's and
    // the handler unparks), but it NEVER resets the wedged client/socket: once a pod's
    // cluster client starts orphaning commands across a retry / `_slots.rediscover()`
    // topology refresh, the NEXT command orphans identically → the pod produces 500s/slow-
    // degrades indefinitely. Only a full client reconnect (or a process restart) rebuilds
    // the connections/`_slots` and clears the orphaned promises.
    //
    // Signature of a wedged pod: `redis_commands_inflight{client="cluster"}` jumps PAST the
    // threshold and stays PINNED (hundreds–thousands of leaked inflight) — a healthy pod
    // sits near 0 and a busy pod only spikes transiently. The watchdog samples the same
    // in-process inflight counter that feeds the gauge; when it stays ABOVE the threshold
    // CONTINUOUSLY for the sustained window it forces ONE reconnect, then waits out a
    // cooldown before it can fire again (so it can never become a reconnect storm).
    //
    // ON by default (this is the only thing that clears the wedge short of a pod restart),
    // but fully kill-switchable via REDIS_CLUSTER_SELFHEAL_ENABLED=false. Cluster client
    // ONLY — the single-node sysRedis client is never reconnected by this watchdog.
    REDIS_CLUSTER_SELFHEAL_ENABLED: z.preprocess(
      // default true; only the literal string 'false' disables it
      (x) => x !== 'false',
      z.boolean().default(true)
    ),
    // Inflight count above which a pod is considered POTENTIALLY wedged. Must be > the
    // command-deadline guard's effective concurrency floor so a merely-busy pod doesn't
    // trip it. 50 matches the binary-wedge observation (healthy ~0, wedged jumps past 50).
    REDIS_CLUSTER_SELFHEAL_INFLIGHT_THRESHOLD: z.coerce.number().default(50),
    // The inflight count must stay ABOVE the threshold continuously for THIS long before a
    // reconnect fires. A transient spike (a slow batch, a brief failover) drops back under
    // the threshold within the window and resets the timer → no reconnect. A genuine wedge
    // stays pinned. 20s is long enough to exclude every transient we've seen and short
    // enough to clear a wedge well inside a human's reaction time.
    REDIS_CLUSTER_SELFHEAL_SUSTAINED_MS: z.coerce.number().default(20000),
    // Minimum time between two self-heal reconnects. At most one reconnect per cooldown,
    // so even a flapping wedge can't drive a reconnect storm (each reconnect rejects the
    // pod's in-flight cluster commands, which the fail-open/fail-soft paths absorb). 60s.
    REDIS_CLUSTER_SELFHEAL_COOLDOWN_MS: z.coerce.number().default(60000),
    // How often the watchdog samples inflight. Cheap (one gauge read), so a tight 1s
    // sample keeps the sustained-window measurement accurate without overhead.
    REDIS_CLUSTER_SELFHEAL_CHECK_INTERVAL_MS: z.coerce.number().default(1000),
    // ── DEADLINE-HIT TRIGGER (the sawtooth-immune self-heal signal) ──────────────────
    //
    // The inflight-continuity trigger above CANNOT fire during a real half-open park: the
    // per-command deadline (REDIS_CLUSTER_COMMAND_TIMEOUT_MS = 15s) mass-rejects the parked
    // commands every ~15s, so inflight SAWTOOTHS to ~0 and the sustained-breach timer
    // (REDIS_CLUSTER_SELFHEAL_SUSTAINED_MS = 20s > 15s) resets before it ever accumulates.
    // Confirmed live: 21 pods wedged to inflight≈200 for 6–12 min with
    // civitai_app_redis_selfheal_reconnect_total = 0 across the whole fleet.
    //
    // The fix triggers self-heal on a signal the deadline-drain can't erase: the RATE of
    // deadline TIMEOUTS. A healthy cluster client hits the 15s deadline ZERO times in any
    // window (healthy p99 ≈ 23ms); a half-open client hits it on ~every command (the drains
    // ARE the hits). So "N deadline timeouts within W ms" is a monotonic, sawtooth-immune
    // "this client is wedged" signal that fires within seconds of a park — well inside the
    // ~60s kubelet readiness-shed threshold, instead of never.
    //
    // Default 10 hits within 20000ms (20s): a half-open pool serving even modest traffic
    // produces dozens–hundreds of 15s deadline rejects in a 20s window, so 10 trips fast;
    // a one-off transient slow command (a single hit) never reaches 10. 0 disables this
    // trigger (falls back to the inflight-continuity path only).
    REDIS_CLUSTER_SELFHEAL_DEADLINE_HIT_THRESHOLD: z.coerce.number().default(10),
    REDIS_CLUSTER_SELFHEAL_DEADLINE_HIT_WINDOW_MS: z.coerce.number().default(20000),
    // A cluster command whose OBSERVED settle duration reaches this many ms counts as a wedge hit
    // (recordClusterCommandSettle, wired from instrumentCommands' done() — the SAME settle-time
    // observation as redis_command_duration_seconds). 2026-07-06: the deadline-hit trigger used to
    // key off withCommandDeadline's onTimeout (the deadline REAP), which never fires when slow
    // commands COMPLETE in the 10–15s band under the reaper (or settle on their own past it), so the
    // ring stayed empty and self-heal 0-fired during a fleet wedge. Set BELOW the command deadline
    // (15s) so it catches the invisible 10–15s band and works even if the reaper is disabled;
    // healthy p99 ≈ 23ms so 10s is ~400× p99. <= 0 disables slow-settle recording. MUST be <
    // REDIS_CLUSTER_COMMAND_TIMEOUT_MS (enforced in the superRefine below).
    REDIS_CLUSTER_SELFHEAL_SLOW_COMMAND_MS: z.coerce.number().default(10000),
    // ── PER-POD RECONNECT JITTER (fleet-stampede brake) ──────────────────────────────
    //
    // The self-heal trigger fires within seconds of a wedge. That's the point for a pod-LOCAL
    // wedge, but it has a correlated-failure edge: if next-redis-cluster ITSELF has a genuine
    // slow event (master failover, network blip), EVERY pod's cluster commands cross the
    // slow-settle threshold at once → the whole fleet (~80-100 pods) trips the trigger inside
    // the same ~1s watchdog tick and fires forceClusterReconnect (destroy() + connect())
    // simultaneously → a connection thundering-herd against an already-unhealthy cluster, right
    // when it can least absorb it.
    //
    // This spreads each pod's reconnect over a random [0, jitter) delay AFTER the trigger
    // decision (the cooldown/single-flight guards are taken up front, so the jitter cannot
    // queue a second reconnect or restart the cooldown). A synchronized fleet event then
    // smears its reconnects across the jitter window instead of all landing on one tick.
    // 0 disables jitter (reconnect fires immediately — the prior behavior). WIDENED to 3000ms
    // (was 1000) for the settle-time trigger: it fires on a BROADER envelope than the old
    // reaper-only signal (any command completing >= REDIS_CLUSTER_SELFHEAL_SLOW_COMMAND_MS = 10s,
    // not just those reaped at 15s), so a >10s cluster event can trip ~100 pods on nearly the
    // same tick; 1s was too thin to de-correlate that many destroy()+connect()s. 3s still keeps a
    // single-pod heal well inside the ~60s kubelet readiness-shed window (3–5s reasonable).
    REDIS_CLUSTER_SELFHEAL_RECONNECT_JITTER_MS: z.coerce.number().default(3000),

    // ── CLUSTER ROUTING RETRY-AFTER-REDISCOVER (the topology-churn 500 wave) ─────────
    //
    // During ANY next-redis-cluster topology change (rolling update / node failover /
    // scale event) the node-redis cluster slot map is transiently inconsistent and the
    // client throws FLEET-WIDE, BEFORE the command is dispatched to any node:
    //   TypeError: Cannot read properties of undefined (reading 'replicas')
    //     at RedisClusterSlots.getSlotRandomNode (@redis/client@5.8.3 cluster-slots.js:342)
    // Measured live during a rolling update: 1,696 throws in 15 min across ~90 pods →
    // user-facing HTTP 500s on GENERAL cache READ paths (tag.getAll, image.getGenerationData,
    // hiddenPreferences.getHidden, …). The cluster stays cluster_state=ok; it is purely the
    // client mishandling churn, and the wave self-clears in ~1–2 min as topology settles.
    //
    // This is a genuine gap #2665 doesn't cover: the self-heal watchdog (FIX #1) only fires
    // on a SUSTAINED inflight pin (the HANG-wedge), not this IMMEDIATE fail-fast throw; and
    // the metric-write fail-soft (FIX #3) covers only the write/lock path, not these reads.
    //
    // KEY SAFETY ARGUMENT: getSlotRandomNode throws during NODE SELECTION — the command never
    // reached a node, so a bounded retry-after-rediscover is safe for ALL commands, reads AND
    // writes/mutations (zero double-execution risk — nothing executed). After exhausting the
    // retries the ORIGINAL error is RE-THROWN (no silent swallow — current failure mode
    // preserved for a genuinely persistent break). Cluster client ONLY (wired at the cluster
    // `_execute` chokepoint; the single-node sysRedis client is never wrapped — a blanket
    // sys-client change caused the #2556/#2586 wedge). NO money/entitlement blast radius
    // (cache/routing only; money + entitlement live in Postgres + the sysRedis client).
    //
    // ON by default; REDIS_CLUSTER_ROUTING_RETRY_ENABLED=false is a single-flip kill-switch
    // that restores today's exact behavior (one attempt, throw on a routing error).
    REDIS_CLUSTER_ROUTING_RETRY_ENABLED: z.preprocess(
      // default true; only the literal string 'false' disables it (mirrors the SELFHEAL flag)
      (x) => x !== 'false',
      z.boolean().default(true)
    ),
    // Max RETRIES after the initial attempt. The transient window is ~1–2 min cluster-wide but
    // any single pod's command only needs the map to settle for ITS slot — 2 retries with the
    // backoff below clears the vast majority within ~200ms; more would just pile latency on a
    // genuinely-persistent break that's going to re-throw anyway. 0 disables retry (pass-through).
    REDIS_CLUSTER_ROUTING_RETRY_MAX: z.coerce.number().default(2),
    // Backoff before the 1st / 2nd retry (ms). This IS the settle window: the rediscover between
    // attempts is a best-effort FIRE-AND-FORGET nudge (triggerTopologyRediscovery returns undefined,
    // not awaited to completion), so it's this backoff — not the rediscover call — that gives the
    // in-flight, single-flighted slot-map refresh a beat to land before the retry. 50ms then 150ms.
    REDIS_CLUSTER_ROUTING_RETRY_BACKOFF_MS: z.coerce.number().default(50),
    REDIS_CLUSTER_ROUTING_RETRY_BACKOFF_MAX_MS: z.coerce.number().default(150),

    // Upper bound (ms) on a single ClickHouse image-metrics read in the feed/SSR
    // hot path (getImageMetricsObject). The client's own `request_timeout` is
    // 300000ms, so a saturated/cold-cache-miss metric read would otherwise park for
    // MINUTES and blow the SSR deadline (the surrounding try/catch
    // CANNOT catch a hang). The CH metric query (entityMetricDailyAgg_v2) is
    // genuinely slow — ~4.6s p50 / ~11s p99 — so on a cold cache miss the timeout
    // fires and we fail SOFT to empty metrics, yielding TRANSIENT zeros. That
    // self-heals: the un-aborted background fetch fills Redis ~4.6s later, so the
    // next render serves real numbers. Callers already treat missing ids as null
    // metrics. The durable fix is the slow CH query itself (out of scope here).
    // Default 3000ms — snappy SSR over correctness on the first cold render.
    // .int().positive() so a misconfigured 0 / negative fails fast at BOOT instead
    // of silently disabling the guard (withTimeoutFallback passes through unbounded
    // when ms<=0 → the exact multi-minute hang this exists to prevent, with no signal).
    CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
    // With `image-metrics-ssr-guard` on (`~/server/services/image-metrics-guard`): the ClickHouse
    // budget for an image page's SERVER render. Past it the page renders with stats unknown and
    // the browser fills them in (`image.getStats`). Other callers keep the budget above.
    CLICKHOUSE_IMAGE_METRICS_SSR_TIMEOUT_MS: z.coerce.number().int().positive().default(150),
    // Same flag: per-process caps on concurrent ClickHouse metric reads for the image page's
    // server render, and for the browser's fill-in and client image reads. A read past the cap is
    // not queued: it answers stats unknown at once.
    IMAGE_METRICS_SSR_MAX_CONCURRENT: z.coerce.number().int().positive().default(4),
    IMAGE_METRICS_FILL_MAX_CONCURRENT: z.coerce.number().int().positive().default(16),
    // Per-read deadline for the settings bootstrap (`settings-bootstrap.service`), which
    // `_app` reads on every SSR render and `/api/user/settings` serves. Must stay well under
    // `APP_SETTINGS_FETCH_TIMEOUT_MS` (8s, the whole-bootstrap render ceiling): a result the
    // render has stopped waiting for is the same outage. .int().positive() for the same
    // reason as above — withTimeoutFallback passes through unbounded when ms<=0.
    SETTINGS_READ_DEADLINE_MS: z.coerce.number().int().positive().default(2000),
    NODE_ENV: z.enum(['development', 'test', 'production']),
    NEXTAUTH_SECRET: z.string(),
    NEXTAUTH_URL: z.preprocess(
      // This makes Vercel deployments not fail if you don't set NEXTAUTH_URL
      // Since NextAuth automatically uses the VERCEL_URL if present.
      (str) => process.env.VERCEL_URL ?? str,
      // VERCEL_URL doesnt include `https` so it cant be validated as a URL
      process.env.VERCEL ? z.string() : z.url()
    ),
    // Optional cookie domain override for cross-subdomain session sharing (e.g., PR previews)
    // When set, session cookies will use this domain (e.g., ".civitaic.com") instead of the hostname
    NEXTAUTH_COOKIE_DOMAIN: z.string().optional(),
    // Qdrant, read-only, for the auto-feature selector's vector reads (`curation-vectors.ts`).
    // Unset: the selector skips its run when the exclusion flag is on.
    QDRANT_URL: z.url().optional(),
    QDRANT_API_KEY: z.string().optional(),
    // The selector's rating head (head.json) and pre-empt policy ({ classes, minProb }), JSON. Private
    // deployment config. Unset: the selector skips its run when the exclusion flag is on.
    CURATION_HEAD_JSON: z.string().optional(),
    CURATION_PREEMPT_POLICY: z.string().optional(),
    // Private excluded tag ids for the selector's gate, comma-separated, or `none` for no extra
    // exclusions. Unset: the selector skips unless the exclusion flag is off.
    CURATION_EXCLUDED_TAG_IDS: z.string().optional(),
    CLICKHOUSE_HOST: isProd ? z.string() : z.string().optional(),
    CLICKHOUSE_USERNAME: isProd ? z.string() : z.string().optional(),
    CLICKHOUSE_PASSWORD: isProd ? z.string() : z.string().optional(),
    CLICKHOUSE_TRACKER_URL: z.url().optional(),
    // A dedicated ClickHouse for entity metrics, read ONLY by the image MetricService
    // (`getImageMetricService` in image.service) and only while the
    // `image-metrics-dedicated-clickhouse` flag is on. Same shape as CLICKHOUSE_HOST/USERNAME/
    // PASSWORD: the host is the full URL (protocol and port included). Optional everywhere, prod
    // included: unset HOST or USERNAME means no such client is built and the flag has no effect.
    CLICKHOUSE_METRICS_HOST: z.string().optional(),
    CLICKHOUSE_METRICS_USERNAME: z.string().optional(),
    CLICKHOUSE_METRICS_PASSWORD: z.string().optional(),
    // The dedicated client's socket idle timeout (`request_timeout`). Far below the shared client's
    // 300s, so a hung dedicated server releases the image-metrics-swr refresher's slots and the
    // per-id populate locks within seconds. Keep it above CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS and
    // the server-side lookup cap. .int().positive() for the same reason as that timeout.
    CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    // A WRITE login on the same server as CLICKHOUSE_METRICS_* (whose login is read-only), for the
    // best-effort dual writes behind the `metrics-secondary-dual-write` flag
    // (`~/server/clickhouse/metrics-writer-client`). Same shape as CLICKHOUSE_METRICS_*, plus the
    // database every insert is qualified with (the login has no default database). Optional
    // everywhere: unless all four are set no writer is built and the flag has no effect.
    CLICKHOUSE_METRICS_WRITER_HOST: z.string().optional(),
    CLICKHOUSE_METRICS_WRITER_USERNAME: z.string().optional(),
    CLICKHOUSE_METRICS_WRITER_PASSWORD: z.string().optional(),
    CLICKHOUSE_METRICS_WRITER_DATABASE: z.string().optional(),
    // Dedicated downloads replica (`~/server/clickhouse/downloads-client`); unset HOST or USERNAME: no client.
    CLICKHOUSE_DOWNLOADS_HOST: z.string().optional(),
    CLICKHOUSE_DOWNLOADS_USERNAME: z.string().optional(),
    CLICKHOUSE_DOWNLOADS_PASSWORD: z.string().optional(),
    // Must equal the key the replica's address hashes were made with; unset: address branch stays shared.
    CLICKHOUSE_DOWNLOADS_IP_HASH_KEY: z.string().optional(),
    // OAuth LOGIN provider secrets now live ONLY in the hub (apps/auth) — the spoke fetches the enabled-provider
    // list from GET {hub}/api/auth/providers and never holds login secrets. Discord's creds REMAIN here because
    // the Discord ROLE-CONNECTION integration (src/server/integrations/discord.ts) uses them — that's a separate
    // feature from login, not a civitai sign-in secret.
    DISCORD_CLIENT_ID: z.string(),
    DISCORD_CLIENT_SECRET: z.string(),
    DISCORD_BOT_TOKEN: z.string().optional(),
    DISCORD_GUILD_ID: z.string().optional(),
    DISCORD_WEBHOOK_MOD_ALERTS: z.string().optional(),
    // The training canary's Discord channel. Unset: canary results are only logged to Axiom.
    DISCORD_WEBHOOK_TRAINING_CANARY: z.string().optional(),
    EMAIL_HOST: z.string(),
    EMAIL_PORT: z.preprocess((x) => parseInt(String(x)), z.number()),
    EMAIL_SECURE: zc.booleanString,
    EMAIL_USER: z.string(),
    EMAIL_PASS: z.string(),
    EMAIL_FROM: z.string(),
    S3_UPLOAD_KEY: z.string(),
    S3_UPLOAD_SECRET: z.string(),
    S3_UPLOAD_REGION: z.string(),
    S3_UPLOAD_ENDPOINT: z.url(),
    S3_UPLOAD_BUCKET: z.string(),
    // Legacy DO Spaces image credentials — only used for deleting old images
    S3_IMAGE_UPLOAD_KEY: z.string().optional(),
    S3_IMAGE_UPLOAD_SECRET: z.string().optional(),
    S3_IMAGE_UPLOAD_REGION: z.string().optional(),
    S3_IMAGE_UPLOAD_ENDPOINT: z.string().optional(),
    S3_IMAGE_UPLOAD_BUCKET: z.string().optional(),
    S3_IMAGE_FORCE_PATH_STYLE: zc.booleanString.optional().default(false),
    S3_IMAGE_CACHE_BUCKET: z.string().default(''),
    S3_IMAGE_CACHE_BUCKET_OLD: z.string().optional(),
    CF_API_TOKEN: z.string().optional(),
    CF_ZONE_ID: z.string().optional(),
    // Comma list of host=zoneId: the zone of each served host a tag purge reaches. CF_ZONE_ID
    // stays the zone for civitai.com when it has no entry here.
    CF_ZONE_IDS: z.string().optional(),
    // The value the edge puts in `x-civ-cf-verified-bot` on a verified crawler's request. Unset or
    // empty: no request is treated as one (`~/server/bot-cache/bot-cache`).
    CF_VERIFIED_BOT_HEADER_SECRET: z.string().optional(),
    // Seconds the bot HTML origin cache keeps a stored render; range and fallback in
    // bot-cache-origin-ttl.ts.
    BOT_CACHE_ORIGIN_TTL_S: z.preprocess(parseBotCacheOriginTtl, z.number().int()),
    JOB_TOKEN: z.string(),
    WEBHOOK_URL: z.url().optional(),
    WEBHOOK_TOKEN: z.string(),
    // Accepted alongside WEBHOOK_TOKEN while callers move to a new value. Unset or blank: only
    // WEBHOOK_TOKEN is accepted (~/server/utils/webhook-token).
    WEBHOOK_TOKEN_PREVIOUS: z.string().optional(),
    // Also accepted by /api/live, /api/ready, /api/health, /api/metrics and the event-loop watchdog
    // port only, so probes and scrapes need not carry WEBHOOK_TOKEN. Unset or blank matches nothing.
    PROBE_TOKEN: z.string().optional(),
    // Least-privilege tokens for integrations and narrow internal callers, each accepted only by the
    // routes of its scope (WEBHOOK_TOKEN_SCOPES in ~/server/utils/webhook-token). Unset or blank
    // matches nothing, and so does a value equal to WEBHOOK_TOKEN(_PREVIOUS), PROBE_TOKEN, JOB_TOKEN
    // or another scope's.
    WEBHOOK_TOKEN_SCOPE_USER_LOOKUP: z.string().optional(),
    WEBHOOK_TOKEN_SCOPE_SUPPORT_DESK: z.string().optional(),
    WEBHOOK_TOKEN_SCOPE_MOD_NOTIFICATION: z.string().optional(),
    SYSTEM_ACCOUNT_KEY_TOKEN: z.string().optional(),
    // Header token for /api/admin/provider-download-token. Unset: the endpoint refuses everything.
    PROVIDER_DOWNLOAD_TOKEN_ADMIN_TOKEN: z.string().optional(),
    SYSTEM_ACCOUNT_PROFILE_TOKEN: z.string().optional(),
    // x-admin-token for /api/admin/refresh-sessions and refresh-user-sessions. Unset: both return 404.
    SESSION_RESET_TOKEN: z.string().optional(),
    // For /api/admin/stored-image-status.
    STORED_IMAGE_STATUS_TOKEN: z.string().optional(),
    // Base URL of the standalone moderator app (apps/moderator). Migrated /moderator/* routes redirect
    // here via the moderator catchall page during the transition.
    MODERATOR_APP_URL: z.url().default('https://moderator.civitai.com'),
    // Server-to-server base for the moderator app, for callers that never hand the URL to a browser.
    // SEPARATE from MODERATOR_APP_URL on purpose: that one also feeds the /moderator/* redirect's
    // Location header, so it must stay publicly resolvable. Optional — unset, moderator-app.service.ts
    // falls back to MODERATOR_APP_URL and nothing changes.
    // '' is accepted as well as absent, and that is not sloppiness. This whole change is built so
    // the app and the config that supplies this key can deploy in either order; a bare key added to
    // a ConfigMap arrives as an EMPTY STRING, and a plain `z.url().optional()` rejects '' — which
    // fails the WHOLE schema parse and the process refuses to boot. Turning a typo into an outage
    // is the opposite of what the fallback is for. '' is falsy, so it takes the fallback branch.
    MODERATOR_APP_INTERNAL_URL: z.union([z.url(), z.literal('')]).optional(),
    // The credential the moderator app accepts on the moderation actions this app calls (/api/mod/*),
    // and the one this app presents when calling them. OPTIONAL on purpose — see moderator-app.service.ts for why the
    // fallback to WEBHOOK_TOKEN has to stay. (Named for the value, not for the direction of any one
    // caller: it is one secret, and the sibling jobs that call in already use this name.)
    MOD_INBOUND_TOKEN: z.string().optional(),
    // Signs this app's moderator-app calls; the moderator app refuses actions that name an acting
    // moderator unless they carry it. Unset here, those calls fail.
    MOD_ACTOR_SIGNING_KEY: z.string().optional(),
    // The moderator app's scoped credential for the public takedown request actions only. Unset, the
    // /requests pages say the forms are unavailable.
    MOD_CASES_TOKEN: z.string().optional(),
    // The moderator app's credential for reading one case for a named moderator
    // (`/api/mod/cases/case`). Unset, that endpoint answers 503.
    MOD_CASE_DETAIL_TOKEN: z.string().optional(),
    // The moderator app's credential for deciding or reopening a case for a named moderator
    // (`/api/mod/cases/decide`, `/reopen`). Unset, those endpoints answer 503.
    MOD_CASE_ACT_TOKEN: z.string().optional(),
    // Civitai Games (Game Frame) → /api/internal/game-frame/*. Both unset (or '') means the endpoint
    // answers 503 and Game Frame keeps reports in its outbox. '' is accepted for the same ConfigMap
    // reason as MODERATOR_APP_INTERNAL_URL above.
    GF_REPORT_TOKEN: z.string().optional(),
    GAMES_GUEST_USER_ID: z.union([z.coerce.number().int().positive(), z.literal('')]).optional(),
    // The shared "Civitai Moderation" account that moderators message users as. Unset or '' turns the
    // feature off.
    CIVITAI_MODERATION_USER_ID: z
      .union([z.coerce.number().int().positive(), z.literal('')])
      .optional(),
    // /api/v1/permissions/check answers about a given userId only for that user, a moderator or
    // these accounts, when PERMISSIONS_CHECK_GATE is on. A malformed list reads as unset.
    PERMISSIONS_CHECK_SERVICE_USER_IDS: commaDelimitedNumberArray()
      .default([])
      .catch([])
      .transform((ids) => ids.filter((id) => id !== 0)),
    PERMISSIONS_CHECK_GATE: zc.booleanString.default(false),
    // Staff accounts and the moderators who may act as them in apps. A malformed list reads as unset.
    STAFF_ACT_AS_ACCOUNTS: commaDelimitedNumberArray(z.number().int().positive().array())
      .default([])
      .catch([]),
    STAFF_ACT_AS_MODERATORS: commaDelimitedNumberArray(z.number().int().positive().array())
      .default([])
      .catch([]),
    // How API routes apply the token scope they declare (`getServerAuthSession`'s `scope`): `off`
    // ignores it, `report` logs each request it would refuse, `enforce` applies it.
    // Any other value reads as `off`, with a warning when the env is parsed; '' reads as unset.
    REST_SCOPE_ENFORCE: z
      .enum(['off', 'report', 'enforce'])
      .default('off')
      .catch(({ value }) => {
        if (value !== '')
          console.warn(
            `REST_SCOPE_ENFORCE=${JSON.stringify(value)} is not off, report or enforce; using off.`
          );
        return 'off' as const;
      }),
    // Messages per target user per 24 h across all moderators, sent as Civitai Moderation.
    MESSAGE_AS_CIVITAI_DAILY_CAP: z.coerce.number().int().positive().default(5),
    // Download links (`/api/v1/download-links`, `/api/download/l/<id>`). Only these credentials may
    // mint: OauthClient ids (client_credentials tokens carrying DownloadLink) and ApiKey ids. The
    // PUBLIC lists name the subset that may also mint links with no named user.
    DOWNLOAD_LINK_CLIENT_IDS: commaDelimitedStringArray().default([]),
    DOWNLOAD_LINK_API_KEY_IDS: commaDelimitedStringArray().default([]),
    DOWNLOAD_LINK_PUBLIC_CLIENT_IDS: commaDelimitedStringArray().default([]),
    DOWNLOAD_LINK_PUBLIC_API_KEY_IDS: commaDelimitedStringArray().default([]),
    DOWNLOAD_LINK_PROVIDER_API_KEY_IDS: commaDelimitedStringArray().default([]),
    // ApiKey ids whose provider links may fetch a weights-locked version (the generation service).
    // Unset: none can.
    LOCKED_WEIGHTS_API_KEY_IDS: commaDelimitedStringArray().default([]),
    // Derives each link's id from its linkId so a reused link's URL can be rebuilt. Unset or under
    // 32 characters: every mint is a new link.
    DOWNLOAD_LINK_SECRET: z.string().optional(),
    // Review sheet batches (`POST /api/mod/review-batches`). The list is private; while it is unset
    // every batch is routed to the held tier.
    REVIEW_SHEET_BLOCKEDFOR_PATTERNS: z.string().optional(),
    // The moderator app origin a batch link names; production's when unset.
    REVIEW_SHEET_ORIGIN: z.string().url().optional(),
    // The least a link's fetch cap can be; large files get more (`linkFetchCap`).
    DOWNLOAD_LINK_MAX_FETCHES: z.coerce.number().int().positive().default(50),
    DOWNLOAD_LINK_MIN_REUSE_SECONDS: z.coerce.number().int().nonnegative().default(7200),
    // Sent as expiresInSeconds, which the storage resolver ignores (see ResolveOptions).
    DOWNLOAD_LINK_FILE_URL_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(6 * 60 * 60),
    // Mints per minute: on /api/v1/download-links reused ones included, for mini's provider links
    // fresh ones only.
    DOWNLOAD_LINK_MINT_LIMIT_PER_CREDENTIAL: z.coerce.number().int().positive().default(3000),
    DOWNLOAD_LINK_MINT_LIMIT_PER_USER: z.coerce.number().int().positive().default(120),
    UNAUTHENTICATED_DOWNLOAD: zc.booleanString,
    UNAUTHENTICATED_LIST_NSFW: zc.booleanString,
    LOGGING: commaDelimitedStringArray(),
    IMAGE_SCANNING_CALLBACK: z.string().optional(),
    TEXT_MODERATION_CALLBACK: z.string().optional(),
    TEXT_SCAN_CALLBACK: z.string().optional(),
    IMAGE_SCANNING_RETRY_DELAY: z.coerce.number().default(5),
    // Hours the `ingest-images` cron waits before it sends a Rescan again while the scan it sent is
    // still running (no result yet); after that the attempt counts as lost. 0 turns the wait off.
    IMAGE_RESCAN_RESEND_HOURS: z.coerce.number().min(0).default(12),
    // Age-out threshold (minutes) for never-returning image scans. A scan verdict
    // arrives via the fire-and-forget /image-scan-result webhook; a fraction never
    // call back (dropped callback, or a stuck/unassigned workflow), and neither
    // civitai nor the orchestrator times that out — so those images stay
    // ingestion='Pending' forever and the retry cron re-drives them with no
    // ceiling. The `ingest-images` cron flips a NON-backfill image whose
    // `createdAt` (immutable first-upload time ~= first scan request; NOT
    // `scanRequestedAt`, which every re-send resets) is older than this to Error,
    // routing it into the existing capped Error-retry path. Conservative default:
    // must exceed the wall-time of any legitimately in-flight scan so a healthy
    // scan is never terminalized — well beyond a normal scan (seconds–minutes),
    // while the never-returning cases are hours-to-days old. Positive to avoid a
    // zero/negative threshold aging out every fresh Pending image. Tune via env
    // without a redeploy; takes effect on the next pod restart (read at boot).
    IMAGE_SCANNING_PENDING_TIMEOUT: z.coerce.number().int().positive().default(60),
    // Upper bound on how many queued images the `ingest-images` retry/backfill cron
    // pulls (and therefore can submit) per run. Sized to the scanner's sustainable
    // throughput so a large backlog drains gradually across runs instead of in one
    // dump. New user uploads scan directly via ingestImage on creation and are NOT
    // gated by this. Conservative default; tune via env without a redeploy.
    // Positive integer: LIMIT 0 would wedge every retry and a negative LIMIT fails the pull, so a
    // bad hand-tune must fail at boot.
    IMAGE_SCANNING_MAX_PER_RUN: z.coerce.number().int().positive().default(1000),
    // Most scan submits one `ingest-images` run makes, across all its lanes; the rest stay queued
    // for later runs. Above a small burst they are spaced evenly over the run, so the cron's
    // in-flight scans stay well below the orchestrator's scan slot, which refuses work when full
    // rather than queueing it. Sized above an ordinary run's retries, so only a backlog is held
    // back. Retry capacity is this x 12 per hour; raise it to drain a backlog faster.
    IMAGE_SCANNING_RETRY_MAX_PER_RUN: z.coerce.number().int().positive().default(200),
    DELIVERY_WORKER_ENDPOINT: z.string().optional(),
    DELIVERY_WORKER_TOKEN: z.string().optional(),
    STORAGE_RESOLVER_ENDPOINT: z.string().optional(), // URL for storage-resolver microservice
    // User-agent substrings whose model downloads resolve to an origin-direct URL
    // instead of the CDN-fronted one. Empty (the default) disables the behaviour
    // entirely, so this ships inert and is turned on by config.
    //
    // A direct URL is more expensive to serve than a CDN-fronted one, so this is
    // an opt-in allowlist rather than a boolean: it names exactly which internal
    // clients are worth it. See `shouldResolveDirect`.
    STORAGE_RESOLVER_DIRECT_USER_AGENTS: commaDelimitedStringArray().default([]),
    TRPC_ORIGINS: commaDelimitedStringArray().default([]),
    // Server-side cap on how many procedure calls ONE batched tRPC request may carry
    // (`maxBatchSize` on the adapter). Defaults to the compiled-in constant that the browser
    // batch link also mirrors, so an unset env is byte-identical to hardcoding it; the env var
    // exists so the cap can be corrected with a config change instead of an image build plus a
    // canary rollout. 🔴 FAIL SOFT, NOT LOUD — `.catch(...)` rather than `.default(...)`.
    // `serverSchema` is parsed once by `src/env/server.ts`, which THROWS on any invalid field,
    // so a `.default()` here meant a bad value ('' / '0' / '-5' / 'abc' / '12.5' / ' ') crashed
    // the ENTIRE app boot. That is the wrong failure mode for a knob whose whole purpose is
    // mid-incident correction: a typo on the Deployment would take the fleet down during the
    // very incident the lever exists to fix. `.catch()` degrades any parse/validation failure
    // to the compiled-in constant — i.e. to "the cap we shipped" — instead. The `.min(1)` floor
    // is what makes 0 / negatives fall back rather than pass: 0 would reject every batch.
    // Mirrors SEARCH_INDEX_MODEL_METRIC_FLUSH_INTERVAL_MS / EXTERNAL_MODERATION_TIMEOUT_MS.
    // Pinned behaviourally by `src/env/__tests__/server-schema-trpc-max-batch-size.test.ts`.
    // 🔴 RAISING is a safe rollback; LOWERING below the compiled-in constant is a tightening
    // that 400s batches already-loaded browsers can still build — see `getTrpcMaxBatchSize` in
    // `src/server/trpc/batch-cap.ts`.
    TRPC_MAX_BATCH_SIZE: z.coerce.number().int().min(1).catch(TRPC_MAX_BATCH_SIZE),
    BLUE_PAID_ACCESS_RING_WINDOW_DAYS: z.coerce.number().int().min(1).max(90).catch(7),
    BLUE_PAID_ACCESS_RING_MIN_BUYERS: z.coerce.number().int().min(2).max(1_000).catch(5),
    BLUE_PAID_ACCESS_RING_MIN_SHARE_PCT: z.coerce.number().int().min(1).max(100).catch(80),
    ORCHESTRATOR_ENDPOINT: isProd ? z.url() : z.url().optional(),
    ORCHESTRATOR_MODE: z.string().default('dev'),
    ORCHESTRATOR_ACCESS_TOKEN: z.string().default(''),
    // The site's one auth-hub service client. A service takes its token once that service's
    // resource is set: ORCHESTRATOR_RESOURCE (replaces ORCHESTRATOR_ACCESS_TOKEN), BUZZ_RESOURCE,
    // SIGNALS_RESOURCE.
    SERVICE_CLIENT_ID: z.string().optional(),
    SERVICE_CLIENT_SECRET: z.string().optional(),
    ORCHESTRATOR_RESOURCE: z.url().optional(),
    // The client's earlier names; set, they also switch the orchestrator on.
    ORCHESTRATOR_CLIENT_ID: z.string().optional(),
    ORCHESTRATOR_CLIENT_SECRET: z.string().optional(),
    // The orchestrator's own credential for the mini model-version endpoint's epoch arm. Unset: inert.
    ORCHESTRATOR_SERVICE_TOKEN: z.string().optional(),
    // Local-dev opt-in for /api/training-studio/host to hand the shared ORCHESTRATOR_ACCESS_TOKEN
    // (the ORCHESTRATOR_MODE=dev arm of getOrchestratorToken) to the browser. Never set in prod.
    ALLOW_DEV_ORCHESTRATOR_TOKEN_PASSTHROUGH: zc.booleanString.optional().default(false),
    // Optional. Without it only public, ungated Hugging Face repos can be imported; with it, repos
    // this token's account has accepted the terms for.
    HUGGING_FACE_TOKEN: z.string().optional(),
    AXIOM_TOKEN: z.string().optional(),
    AXIOM_ORG_ID: z.string().optional(),
    AXIOM_DATASTREAM: z.string().optional(),
    SEARCH_HOST: z.url().optional(),
    // Server-only address of SEARCH_HOST's backend for the server's Meilisearch client, which falls
    // back to SEARCH_HOST when it does not answer. Same backend, same key. Unset = SEARCH_HOST only.
    SEARCH_CLIENT_INTERNAL_HOST: z.url().optional(),
    SEARCH_API_KEY: z.string().optional(),
    // Search-only Meilisearch key (value + uid). With `siteSearchProxy` off, it signs per-viewer
    // browser search tokens (unset = browsers search through /api/search). /api/search itself is the
    // Go feed service's, which reads its own copy of this key.
    SEARCH_TOKEN_API_KEY: z.string().optional(),
    SEARCH_TOKEN_API_KEY_UID: z.string().optional(),
    // The values SEARCH_API_KEY and SEARCH_TOKEN_API_KEY take after the backend's master key is
    // rotated (the uids stay the same). Set, each client uses whichever of the two the backend
    // accepts (`search-key-pair.ts`). Unset = the one key only.
    SEARCH_API_KEY_NEXT: z.string().optional(),
    SEARCH_TOKEN_API_KEY_NEXT: z.string().optional(),
    // Server-only address of the search backend, for a deployment where the server can reach it more
    // directly than the browser-facing NEXT_PUBLIC_SEARCH_HOST: read by /api/search/token's signing-key
    // probe (`probeSearchTokenKey`). Same backend, same key. Unset = NEXT_PUBLIC_SEARCH_HOST.
    SEARCH_INTERNAL_HOST: z.url().optional(),
    // The search service in front of Qdrant, behind semantic image search. Unset = the search page errors.
    SEARCH_SERVICE_URL: z.url().optional(),
    SEARCH_SERVICE_TOKEN: z.string().optional(),
    // Entities whose search updates are forwarded to "Outbox" for the semantic search sync, e.g.
    // "Article,Comic". Unset = none. Comic needs its OutboxEntity value applied first.
    SEARCH_OUTBOX_FORWARD: commaDelimitedStringArray().default([]),
    // Candidate image-feed service for shadow comparisons; unset = shadow mode inert.
    FEED_SERVICE_URL: z.url().optional(),
    // The app index service (apps/app-index-go): `/apps` store text search reads its `/search`
    // when the `app-index-search` flag is on for the viewer. Unset = the store's database search.
    APP_INDEX_URL: z.url().optional(),
    // The fraction (0-1) of index-answered store searches that also read the database grid page,
    // off the response path, to log how the two result sets compare. 0 = never.
    APP_INDEX_SEARCH_COMPARE_SAMPLE: z.coerce.number().min(0).max(1).default(0.1),
    // The per-process breaker around the app index call: after this many consecutive index
    // failures (timeouts included) store searches skip the index for the cooldown below, then
    // one search probes it.
    APP_INDEX_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(5),
    APP_INDEX_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(1000).default(30_000),
    // The key the site signs the listings read model's viewer token with (`X-App-Index-Viewer`,
    // app-index-viewer-token.ts): the same value as the app index's APP_INDEX_VIEWER_KEY, at least
    // 32 bytes. Unset or shorter = no read-model call is made (the shadow counts `unconfigured`).
    // Read only while the `app-listings-read-model` flag is on.
    APP_INDEX_VIEWER_KEY: z.string().optional(),
    // The `app-listings-read-model` shadow (app-listings-read-model-shadow.service.ts): the fraction
    // (0-1) of store grid and public REST list pages also asked of the read model, the most such
    // reads in flight per process (more are dropped, not queued), and each read's timeout. The
    // breaker uses the APP_INDEX_BREAKER_* knobs above.
    APP_LISTINGS_READ_MODEL_SHADOW_SAMPLE: z.coerce.number().min(0).max(1).default(0.1),
    APP_LISTINGS_READ_MODEL_SHADOW_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(64).default(4),
    APP_LISTINGS_READ_MODEL_SHADOW_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(50)
      .max(10_000)
      .default(1000),
    // The shared app-data service (apps/app-data-go): its base URL, for the shadow read of App
    // Storage lists (app-data-shadow.service.ts). Unset = no shadow read is ever made, whatever the
    // `app-data-registry-shadow` flag says. The REST answer is always the one served.
    // The shadow sends each request's own bearer token there, so only http(s) to a cluster-local
    // service host (`*.svc`, `*.svc.cluster.local`) with no credentials, query or fragment is taken,
    // app-data-go's own rule for the URLs it sends tokens to. Anything else reads as UNSET (the
    // shadow stays off) rather than failing the whole env parse: a shadow knob must never stop boot.
    APP_DATA_SHADOW_URL: z
      .string()
      .optional()
      .transform((raw) => (raw !== undefined && isClusterLocalServiceUrl(raw) ? raw : undefined))
      .catch(undefined),
    // The app-data service's PUBLIC base URL, as an app's frame reaches it: sent to the app as
    // `BLOCK_INIT.appData.url` when the `app-data-writes-via-service` flag is on for that app
    // (`app-data-writes-routing.ts`). Unset = never sent, whatever the flag says. Only a plain
    // https URL with no credentials, query or fragment is taken (the SDK's own rule for that field,
    // `plain-https-url.ts`); anything else reads as UNSET rather than failing the env parse.
    APP_DATA_SERVICE_PUBLIC_URL: z
      .string()
      .optional()
      .transform((raw) => (raw !== undefined && isPlainHttpsUrl(raw) ? raw : undefined))
      .catch(undefined),
    // The fraction (0-1) of eligible lists, of apps the flag is on for, also asked of app-data-go;
    // the most such reads in flight per process (more are dropped, not queued); each read's timeout.
    APP_DATA_SHADOW_SAMPLE: z.coerce.number().min(0).max(1).default(1),
    APP_DATA_SHADOW_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(64).default(4),
    APP_DATA_SHADOW_TIMEOUT_MS: z.coerce.number().int().min(50).max(10_000).default(2000),
    // The HMAC key app-data-go signs its forwarded writes with (the document store's internal
    // route, `doc-store-internal-route.ts`). Unset = that route is off (`404 service_route_off` on
    // every path). Set, it must be at least 32 bytes: a shorter value (an empty one included) fails
    // the env parse. It authenticates the caller only; the user's own token is still the authority.
    APP_DATA_WRITES_SIGNING_KEY: z.string().min(32).optional(),
    // HMAC secret for viewer-keyed document keys (`doc-store-viewer-keyed.ts`), 32+ chars.
    // Byte-identical in every deployment sharing the database; never rotate.
    // Unset or blank: an `@me` op that passes its other checks (`keyedBy`, parent, the write
    // switch, sign-in) answers 503; there is no fallback key.
    APP_STORAGE_VIEWER_KEY_SECRET: z
      .string()
      .refine((value) => value.trim() === '' || value.trim().length >= 32, {
        message: 'APP_STORAGE_VIEWER_KEY_SECRET must be at least 32 characters',
      })
      .optional(),
    // With the `app-listings-read-model` flag at its `serve` variant: how long a store grid or
    // public REST list page waits for the read model before it is read from the database instead.
    APP_LISTINGS_READ_MODEL_SERVE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(50)
      .max(5_000)
      .default(400),
    // Debounce window (ms) for flushing model-metric-affected ids into the
    // model search-index update queue. The model metric processor runs every
    // minute and accumulates every model whose ModelVersionMetric.updatedAt
    // changed into a Redis SET (dedup); it only drains that SET into the
    // search-index queue once per window. Widening the window collapses more
    // of a hot model's repeated metric changes into a single reindex, shrinking
    // the burst the search backend has to drain at peak. Cost: metric-count /
    // popularity-rank staleness on the search doc lags by up to the window
    // (genuine mutations still reindex immediately via the service layer).
    // Default 45m (3× the previous fixed 15m); tune down to react faster or up
    // to shed more search-index write pressure. Changing it requires a pod
    // restart/rollout to take effect (env is read once at module load — no live
    // reconfiguration, though no image rebuild is needed).
    // `.int().min(60_000).catch(45m)` fail-soft: this is a single, non-critical
    // search-hygiene knob, but it is parsed as part of the whole-app serverSchema
    // that throws on ANY invalid field (src/env/server.ts) — so a bad value here
    // (0/empty/float/garbage — e.g. a "disable debounce" attempt) would crash the
    // ENTIRE app boot, not just search. `.catch(...)` degrades any parse/validation
    // failure to the safe 45m default instead of crashing; the `.min(60_000)`
    // (1-minute) floor is documented intent — a sub-minute window is pointless
    // (the processor only runs once per minute) and out-of-range/garbage values
    // fall back to the default rather than throwing. Mirrors the
    // EXTERNAL_MODERATION_TIMEOUT_MS clamp pattern below.
    SEARCH_INDEX_MODEL_METRIC_FLUSH_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .catch(45 * 60 * 1000),
    // Per-call Meilisearch timeout in ms. Calls wrapped via withMeili() fail
    // fast with MeiliCallTimeoutError once exceeded, instead of hanging until
    // Traefik's 30s router timeout fires. Default tuned for the image feed
    // hot path (typical P99 ~700ms under healthy load).
    MEILI_CALL_TIMEOUT_MS: z.coerce.number().optional().default(2500),
    // Per-pod cap on in-flight Meilisearch calls wrapped via withMeili().
    // When saturated, additional calls fail fast with MeiliCallTimeoutError
    // rather than queueing forever and pressuring the event loop.
    MEILI_CALL_CONCURRENCY: z.coerce.number().optional().default(50),
    // Search-service calls in flight per pod; past it a search gets 429 "Server busy". A safety valve:
    // one page can need two calls, and the cluster-wide limit belongs in the search service.
    SEMANTIC_SEARCH_CONCURRENCY: z.coerce.number().int().positive().optional().default(4),
    // Per-backend circuit breaker (see src/server/meilisearch/client.ts). If
    // `MEILI_CIRCUIT_TRIP_THRESHOLD` MeiliCallTimeoutErrors accumulate within
    // `MEILI_CIRCUIT_WINDOW_SECONDS` on a backend, the circuit OPENs and all
    // calls fail at 0ms (no acquire, no setTimeout, no request) for
    // `MEILI_CIRCUIT_COOLDOWN_SECONDS`, then transitions to HALF_OPEN for a
    // single trial request. This eliminates the ~125 worker-seconds of
    // accumulated 2.5s waits per pod per cycle during chronic brownouts —
    // the mechanism that bled the api-primary pool past kubelet TCP probe
    // timeout on 2026-05-30.
    // .int().min(1) on all three: a blank env value coerces to NaN under
    // z.coerce.number(), which silently makes the >= comparison false →
    // breaker disabled. Zero values would either trip on first failure
    // (threshold=0), prune all failures immediately (window=0), or skip
    // cooldown entirely (cooldown=0). Reject all three at boot.
    MEILI_CIRCUIT_TRIP_THRESHOLD: z.coerce.number().int().min(1).optional().default(10),
    MEILI_CIRCUIT_WINDOW_SECONDS: z.coerce.number().int().min(1).optional().default(30),
    MEILI_CIRCUIT_COOLDOWN_SECONDS: z.coerce.number().int().min(1).optional().default(30),
    // The resource-select picker runs on its own limiter, outside the shared
    // `search` semaphore + circuit (see withMeiliResourceSelect). It is
    // user-initiated and un-polled, so shedding it produces a blank modal
    // rather than the deferred retry that shedding the feed produces — a much
    // worse trade. Concurrency is high-but-bounded (a runaway backstop, not a
    // brownout guard) and the timeout stays well under Traefik's 30s router
    // timeout so a hung backend still can't pin event-loop slots.
    MEILI_RESOURCE_SELECT_CONCURRENCY: z.coerce.number().int().min(1).optional().default(500),
    MEILI_RESOURCE_SELECT_TIMEOUT_MS: z.coerce.number().int().min(1).optional().default(10_000),
    PODNAME: z.string().optional(),
    INTEGRATION_TOKEN: z.string().optional(),
    NEWSLETTER_ID: z.string().optional(),
    NEWSLETTER_KEY: z.string().optional(),
    BUZZ_ENDPOINT: isProd ? z.url() : z.url().optional(),
    SIGNALS_ENDPOINT: isProd ? z.url() : z.url().optional(),
    // The signals API's resource at the hub; without it signals calls carry no token.
    SIGNALS_RESOURCE: z.url().optional(),
    // The in-repo notifications app (apps/notifications) — the monolith creates/reads/marks notifications
    // through it via @civitai/notifications rather than touching the notification DB directly.
    NOTIFICATIONS_ENDPOINT: isProd
      ? z.url()
      : z.preprocess((v) => v || undefined, z.url().optional()),
    // Prod-required + non-empty: the app disables its auth gate on an empty token, so a blank value here
    // would produce an unauthenticated producer API. Fail-fast at monolith boot instead.
    NOTIFICATIONS_TOKEN: isProd ? z.string().min(1) : z.string().optional(),
    // Per-call signals deadline in ms, measured from withSignals() entry — it
    // covers time spent queued for a concurrency slot as well as the call.
    // Calls fail fast with SignalsCallTimeoutError once exceeded (a call that
    // reaches its slot with less than half of it left is never started),
    // instead of hanging until Traefik's
    // 30s router timeout fires. Default tuned for signals normal latency
    // (higher than Meili due to Orleans grain init).
    SIGNALS_CALL_TIMEOUT_MS: z.coerce.number().int().min(1).optional().default(5000),
    // Per-pod cap on in-flight signals HTTP calls in withSignals()' 'default'
    // lane (everything except getToken; the pod-wide cap adds
    // SIGNALS_TOKEN_CALL_CONCURRENCY). Calls beyond it wait in a queue bounded
    // by SIGNALS_CALL_MAX_QUEUE.
    SIGNALS_CALL_CONCURRENCY: z.coerce.number().int().min(1).optional().default(30),
    // Per-pod cap on 'default'-lane calls waiting for a SIGNALS_CALL_CONCURRENCY slot. When
    // full, further calls fail at 0ms with SignalsCallTimeoutError('concurrency')
    // instead of piling up requests that can only time out. A queue-full
    // rejection counts toward the circuit only when the window also holds a
    // real backend failure, so a healthy burst is shed without opening it.
    SIGNALS_CALL_MAX_QUEUE: z.coerce.number().int().min(0).optional().default(200),
    // Separate lane (own limiter + queue) for signals.getToken / getAccessToken
    // only, so a client reconnect storm cannot crowd out signal pushes. Defaults
    // equal the shared limiter getToken used before (30 / 200), so getToken's
    // bounds are unchanged; the 'default' lane keeps SIGNALS_CALL_*. The circuit
    // breaker stays shared across lanes: token-lane queue-side failures never
    // count toward it (they measure demand), but token-lane backend timeouts
    // do — so a storm against a backend whose tail nears half the deadline can
    // still open it for pushes. See src/server/signals/wrapper.ts.
    SIGNALS_TOKEN_CALL_CONCURRENCY: z.coerce.number().int().min(1).optional().default(30),
    SIGNALS_TOKEN_CALL_MAX_QUEUE: z.coerce.number().int().min(0).optional().default(200),
    // Single-backend circuit breaker for signals (see src/server/signals/wrapper.ts).
    // If `SIGNALS_CIRCUIT_TRIP_THRESHOLD` SignalsCallTimeoutErrors accumulate
    // within `SIGNALS_CIRCUIT_WINDOW_SECONDS`, the circuit OPENs and all calls
    // fail at 0ms (no acquire, no setTimeout, no request) for
    // `SIGNALS_CIRCUIT_COOLDOWN_SECONDS`, then transitions to HALF_OPEN for a
    // single trial request. This is the load-shed mechanism that protects the
    // event loop from accumulated wait time during signals chronic brownouts —
    // the failure mode that drove the 2026-05-30 api-primary SIGKILL cascade
    // (signals Traefik P99 pegged at 30s router timeout). Window is longer than
    // Meili's (30→60s) because signals normal latency is higher.
    // .int().min(1) on all three: a blank env value coerces to NaN under
    // z.coerce.number(), which silently makes the >= comparison false →
    // breaker disabled. Reject all three at boot.
    SIGNALS_CIRCUIT_TRIP_THRESHOLD: z.coerce.number().int().min(1).optional().default(10),
    SIGNALS_CIRCUIT_WINDOW_SECONDS: z.coerce.number().int().min(1).optional().default(60),
    SIGNALS_CIRCUIT_COOLDOWN_SECONDS: z.coerce.number().int().min(1).optional().default(30),
    CACHE_DNS: zc.booleanString,
    MINOR_FALLBACK_SYSTEM: zc.booleanString,
    // Permutes the alphabet that encodes a hub's public id. SERVER ONLY — as a
    // NEXT_PUBLIC_ var it would ship in the JS bundle and the encoding would be
    // decorative. Empty means the alphabet as written, which is what dev runs with;
    // changing it in an environment changes every hub URL there.
    HUB_ID_SALT: z.string().default(''),
    CSAM_UPLOAD_KEY: z.string().default(''),
    CSAM_UPLOAD_SECRET: z.string().default(''),
    CSAM_BUCKET_NAME: z.string().default(''),
    CSAM_UPLOAD_REGION: z.string().default(''),
    CSAM_UPLOAD_ENDPOINT: z.string().default(''),
    // Personal-data export archives: a private bucket of their own (short lifecycle), never a
    // prefix of another. All optional: the export job logs an error and builds nothing without them.
    PERSONAL_DATA_EXPORT_ENDPOINT: z.string().default(''),
    PERSONAL_DATA_EXPORT_REGION: z.string().default(''),
    PERSONAL_DATA_EXPORT_BUCKET: z.string().default(''),
    PERSONAL_DATA_EXPORT_KEY: z.string().default(''),
    PERSONAL_DATA_EXPORT_SECRET: z.string().default(''),
    // Read-only connection to the stored generation workflow documents; reads from a secondary only.
    PERSONAL_DATA_EXPORT_MONGO_URL: z.string().default(''),
    // Where a refused export for a held account is reported; Legal's intake reads this inbox.
    PERSONAL_DATA_EXPORT_LEGAL_EMAIL: z.string().default('compliance@civitai.com'),
    NCMEC_URL: z.string().optional(),
    NCMEC_USERNAME: z.string().default(''),
    NCMEC_PASSWORD: z.string().default(''),
    DIRNAME: z.string().optional(),
    IMAGE_QUERY_CACHING: zc.booleanString,
    POST_QUERY_CACHING: zc.booleanString,
    EXTERNAL_MODERATION_ENDPOINT: z.url().optional(),
    EXTERNAL_MODERATION_TOKEN: z.string().optional(),
    // Which classifier categories block, as `provider_category:our_label,...` (a bare
    // `cat` means `cat:cat`). Its PRESENCE switches `deriveModerationVerdict` between two
    // modes — see that function; the consequence worth knowing here is that setting this
    // var narrows what blocks and unsetting it widens, so an empty deploy is not a safe
    // default.
    //
    // 🔴 The value stays in the environment deliberately rather than defaulting here: the
    // mapping is content-safety policy and this repo is public (CLAUDE.md → Security).
    EXTERNAL_MODERATION_CATEGORIES: commaDelimitedStringObject().optional(),
    // Only consulted when EXTERNAL_MODERATION_CATEGORIES is unset; in category mode
    // membership decides and the score is never read.
    EXTERNAL_MODERATION_THRESHOLD: z.coerce.number().optional().default(0.5),
    // Hard request timeout (ms) for the external moderation call. Bounds the
    // fail-soft path: when the moderation gateway is slow/hanging (503/504 waves),
    // the fetch is aborted at this deadline instead of parking the whole generation
    // submission for undici's ~300s default. See src/server/integrations/moderation.ts.
    // `.int().min(100).max(60000).catch(5000)` so a missing/empty/0/negative/garbage
    // value falls back to 5000 rather than (a) crashing boot or (b) coercing to 0 →
    // AbortSignal.timeout(0) → aborting every call → SILENTLY disabling external
    // moderation (the dangerous failure for a trust-and-safety control). The bounds
    // (#2734) reject both ends of the danger range: a tiny value (<100ms) would abort
    // before moderation can respond → skips moderation, and a huge value (e.g. 1e10 →
    // ~116-day timeout) re-introduces the unbounded-park failure the deadline exists
    // to prevent. Any out-of-range value falls back to 5000.
    EXTERNAL_MODERATION_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).catch(5000),
    // One attempt's share of EXTERNAL_MODERATION_TIMEOUT_MS: an attempt still running at this mark
    // is resent while the shared deadline has time left. Same clamp as the deadline above.
    EXTERNAL_MODERATION_ATTEMPT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).catch(2000),
    // Resends after an attempt times out. 0 = one attempt on the whole deadline (the 5xx resend
    // is separate and unaffected).
    EXTERNAL_MODERATION_RETRIES: z.coerce.number().int().min(0).max(2).catch(1),
    // Fail-closed OFF-switches: ON unless `off`/`0`/`false` (see @civitai/shared/env-switch).
    PROMPT_CHECK_FAIL_CLOSED: z.string().optional().transform(isEnvSwitchOn),
    BLOCKS_ENFORCE_GENERATION_STATUS: z.string().optional().transform(isEnvSwitchOn),
    PRESET_ENFORCE_GENERATION_STATUS: z.string().optional().transform(isEnvSwitchOn),
    ONSITE_ENHANCE_ENFORCE_GENERATION_STATUS: z.string().optional().transform(isEnvSwitchOn),
    TRAINING_STATUS_FAIL_CLOSED: z.string().optional().transform(isEnvSwitchOn),
    // SESSION_REVOCATION_CACHE: a failed session-revocation read still denies a revocation this process
    // has already read (@civitai/auth createRevocationCheck `markerCache`); off restores the plain
    // fail-open, with nothing recorded.
    SESSION_REVOCATION_CACHE: z.string().optional().transform(isEnvSwitchOn),
    // Dark measurement probe for "would a moderation-result cache pay?". Empty/unset = OFF, and
    // deliberately so: it ships inert, gets armed in config, and the metric's ARMING DATE is then
    // visible as the instant its series appear — which is the only thing that distinguishes "no
    // repeats" from "probe never ran". It never changes the verdict, never skips the classifier,
    // and never adds latency to the request (the Redis round trip is fire-and-forget).
    //
    // 🔴 IT IS A NAMESPACE, NOT A BOOLEAN, AND THAT IS THE WHOLE POINT. Set it to a short label for
    // the deployment being measured. The accepted set is the allowlist in
    // moderation-cache-probe.ts and is deliberately NOT restated here — restating it is exactly how
    // this sentence went stale once already. The value becomes a segment of the
    // probe's Redis key. Several civitai-web deployments SHARE ONE sysRedis, and unlike cache keys
    // — which get an environment prefix via CACHE_KEY_NAMESPACE — sys keys carry no environment
    // segment at all (see cache-key-prefix.ts: "This is CACHE-ONLY"). So two armed deployments
    // would write the same probe keyspace and each would score HITS on the other's prompts, biasing
    // the result toward "caching pays" — the direction that gets a cache built that does not pay.
    //
    // Making the namespace the ARMING SWITCH is what stops that being a thing to remember: there is
    // no way to turn the probe on without naming a keyspace for it.
    //
    // ⚠️ WHY NOT REUSE CACHE_KEY_NAMESPACE — corrected 2026-09-03, because the first version of this
    // comment asserted a measurement that was FALSE. It claimed that variable is "ABSENT on all of
    // civitai-dp-prod, civitai-next and civitai-next-stage". It is not: `CACHE_KEY_NAMESPACE=next`
    // is set on civitai-next (in the deployment env, which the original check never read — it
    // looked only at ConfigMaps and generalised one source into a claim about all of them).
    //
    // The real reason it cannot serve here is the opposite of "nobody sets it": it is set EXACTLY
    // as designed, and its design is wrong for this purpose. cache-key-prefix.ts requires
    // production to be the EMPTY prefix, so civitai-dp-prod and civitai-next-stage BOTH resolve to
    // `''` — routing the probe through it would put production and stage in one shared probe
    // keyspace, which is precisely the collision this namespace exists to prevent.
    //
    // The accepted values are a CLOSED ALLOWLIST of deployment labels, defined in
    // moderation-cache-probe.ts and deliberately not restated here (one rule, one place). Anything
    // else — including every on/off spelling — is treated as OFF and logged once, so a typo yields
    // NO SERIES (already documented as "not armed") plus a line saying why, rather than a second
    // silent keyspace. An allowlist rather than a charset plus a denylist because a denylist is a
    // guard SPELLED rather than STRUCTURAL: the charset alone accepts `false`, `n` and `disabled`
    // as perfectly good namespaces, so the likeliest spelling of "turn this off" would ARM the
    // probe. See src/server/integrations/moderation-cache-probe.ts.
    EXTERNAL_MODERATION_CACHE_PROBE: z.string().trim().optional().default(''),
    //
    // 🔴 THE VERDICT CACHE NEEDS BOTH OF THE NEXT TWO VARIABLES. Neither alone arms it: this one
    // says WHERE entries live, the TTL below says HOW LONG. Setting only one leaves the cache inert
    // and emitting no metric series, which looks identical to "not configured" — so if you set a
    // TTL and see no `civitai_app_external_moderation_cache_total` (PROM_PREFIX is prepended at
    // registration, so the bare name in the counter's help text is NOT queryable), check this
    // variable before concluding the
    // metric is broken.
    //
    // ⚠️ An earlier revision of this block said the TTL was "THE ARMING SWITCH" with "deliberately
    // no separate boolean". That was retracted across the module, the counter help text, the redis
    // key registry and the PR body — and survived HERE, five lines above the comment contradicting
    // it, which is the surface an operator actually reads. Stated once, in full, at both fields.
    //
    // The deployment this cache writes under. Several civitai-web deployments share one sysRedis
    // and sys keys carry no environment segment, and the PR-preview task copies civitai-cfg
    // WHOLESALE, so the TTL below is inherited by every open preview. A closed allowlist lives in
    // moderation-verdict-cache.ts (one rule, one place); anything outside it is OFF and logged
    // once. See that module for why the policy digest cannot substitute for this.
    EXTERNAL_MODERATION_CACHE_NAMESPACE: z.string().trim().optional().default(''),
    // Seconds to hold a cached external-moderation verdict — the second of the two required inputs
    // described above. Capped at 3600 because a cached verdict is a STALE verdict and the TTL is
    // the only bound on a classifier whose model can change behind a stable name; the measured
    // value of a longer window is small anyway (12x the TTL bought ~7 points of hit rate).
    // See src/server/integrations/moderation-verdict-cache.ts.
    //
    // ⚠️ This descriptive comment was ORPHANED for two commits — it sat above the NAMESPACE
    // declaration, so a reader of that field was told it is measured in seconds and capped at 3600.
    // Introduced by inserting the namespace field between this text and the field it describes.
    //
    // 🔴 `.catch(0)`, NOT `.default(0)` — the same rule TRPC_MAX_BATCH_SIZE and
    // EXTERNAL_MODERATION_TIMEOUT_MS carry above. `src/env/server.ts` THROWS on any invalid field,
    // and env is parsed only at container start, so a typo here (`=off`, `=false`, `=3600s`,
    // `=7200` over the cap) does nothing visible at the time and then CrashLoops the whole fleet at
    // the next rollout, hours detached from the change — during the very incident this lever exists
    // to end. `.catch(0)` degrades an unparseable value to OFF, which is the safe direction for a
    // cache in front of a moderation gate.
    EXTERNAL_MODERATION_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).max(3600).catch(0),

    // DARK SHADOW PROBE — compare a CANDIDATE classifier model against the incumbent on a sampled
    // share of calls, to produce the disagreement rate the "cheaper model?" decision needs. Both
    // fields are required to arm and neither defaults on; see
    // src/server/integrations/moderation-shadow-probe.ts.
    //
    // 🔴 SAMPLE IS THE SPEND CONTROL, NOT A CONVENIENCE. Every sampled call issues a SECOND billable
    // classifier request against the production credential, so 1.0 doubles the moderation bill for
    // as long as it is armed. It is a fraction in [0,1], not a percentage.
    //
    // Both use `.catch(...)` rather than `.default(...)`, the same rule the TTL above carries:
    // `src/env/server.ts` THROWS on an invalid field and env is parsed only at container start, so a
    // typo would do nothing visible now and CrashLoop the fleet at the next rollout. Degrading to
    // OFF is the safe direction for a probe that spends money. A non-numeric SAMPLE coerces to NaN,
    // fails `.min(0)` and lands on 0 = off.
    EXTERNAL_MODERATION_SHADOW_MODEL: z.string().default('').catch(''),
    EXTERNAL_MODERATION_SHADOW_SAMPLE: z.coerce.number().min(0).max(1).catch(0),
    BLOCKED_IMAGE_HASH_CHECK: zc.booleanString.optional().default(false),
    MODERATION_KNIGHT_TAGS: commaDelimitedStringArray().default([]),

    CLAVATA_ENDPOINT: z.url().optional(),
    CLAVATA_TOKEN: z.string().optional(),
    CLAVATA_POLICY: z.string().optional(),

    TOKEN_LOGINS: commaDelimitedStringObject().optional(),

    EXTERNAL_IMAGE_SCANNER: z.string().optional(),
    CLAVATA_SCAN: z.enum(['off', 'shadow', 'active']).default('shadow'),
    MINOR_SCANNER: z.enum(['custom', 'hive']).optional().catch(undefined),

    ALT_ORCHESTRATION_ENDPOINT: z.url().optional(),
    ALT_ORCHESTRATION_TOKEN: z.string().optional(),
    ALT_ORCHESTRATION_TIMEFRAME: z
      .preprocess(
        (value) => {
          if (typeof value !== 'string') return null;

          const [start, end] = value.split(',').map((x) => new Date(x));
          return { start, end };
        },
        z.object({
          start: z.date().optional(),
          end: z.date().optional(),
        })
      )
      .optional(),
    IS_DATAPACKET: zc.booleanString.default(false),
    REPLICATION_LAG_DELAY: z.coerce.number().default(0),
    RECAPTCHA_PROJECT_ID: z.string(),
    AIR_WEBHOOK: z.url().optional(),
    AIR_PAYMENT_LINK_ID: z.string().optional(),
    PAYPAL_API_URL: z.url().optional(),
    PAYPAL_SECRET: z.string().optional(),
    PAYPAL_CLIENT_ID: z.string().optional(),
    S3_VAULT_BUCKET: z.string().optional(),
    HEALTHCHECK_TIMEOUT: z.coerce.number().optional().default(1500),
    // Comma-delimited check names to skip in /api/health (e.g. "clickhouse").
    // Static counterpart to the runtime sysRedis DISABLED_HEALTHCHECKS list.
    HEALTHCHECK_DISABLED: commaDelimitedStringArray().optional(),
    FRESHDESK_JWT_SECRET: z.string().optional(),
    FRESHDESK_JWT_URL: z.string().optional(),
    FRESHDESK_DOMAIN: z.string().optional(),
    FRESHDESK_TOKEN: z.string().optional(),
    FRESHDESK_AGENT_ID: z.coerce.number().optional(),
    // Enforce the post-completion object-existence check in /api/upload/complete.
    // 🔴 Defaults to FALSE = observe-only: the probe still runs and its verdict is
    // logged, but a missing object does NOT fail the request. That ordering is
    // deliberate — a 422 here increments no Prometheus counter (the http-error
    // instrument returns early below 500), so the false-reject rate has to be
    // measured from the completion log before rejection is switched on. Deliberately
    // an env var rather than a Flipt flag: this endpoint family removed Flipt
    // precisely because init failure caused a silent fallback.
    UPLOAD_COMPLETE_VERIFY_ENFORCE: zc.booleanString.optional().default(false),
    POST_INTENT_DETAILS_HOSTS: z.preprocess(stringToArray, z.array(z.url()).optional()),
    CHOPPED_TOKEN: z.string().optional(),
    TIER_METADATA_KEY: z.string().default('tier'),
    STRIPE_SECRET_KEY: z.string().optional(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
    STRIPE_CONNECT_WEBHOOK_SECRET: z.string().optional(),
    STRIPE_DONATE_ID: z.string().optional(),
    // Billing portal configuration (bpc_...) used for every portal session; unset uses the account default.
    STRIPE_BILLING_PORTAL_CONFIGURATION_ID: z.string().optional(),
    PADDLE_SECRET_KEY: z.string().optional(),
    PADDLE_WEBHOOK_SECRET: z.string().optional(),
    CLOUDFLARE_TURNSTILE_SECRET: z.string().optional(),
    CF_INVISIBLE_TURNSTILE_SECRET: z.string().optional(),
    CF_MANAGED_TURNSTILE_SECRET: z.string().optional(),
    // TIPALTI. It uses a lot of little env vars, so we group them here.
    // iFrame Related:
    TIPALTI_PAYER_NAME: z.string().optional(),
    TIPALTI_PAYEE_DASHBOARD_URL: z.string().optional(),
    TIPALTI_IFRAME_KEY: z.string().optional(),
    TIPALTI_WEBTOKEN_SECRET: z.string().optional(),

    // API Related:
    TIPALTI_API_URL: z.string().optional(),
    TIPALTI_API_CLIENT_ID: z.string().optional(),
    TIPALTI_API_SECRET: z.string().optional(),
    TIPALTI_API_CODE_VERIFIER: z.string().optional(),
    TIPALTI_API_REFRESH_TOKEN: z.string().optional(),
    TIPALTI_API_TOKEN_URL: z.string().optional(),

    // OpenAI
    OPENAI_API_KEY: z.string().optional(),

    // OpenRouter (unified LLM API)
    OPENROUTER_API_KEY: z.string().optional(),
    // Youtube related:
    YOUTUBE_APP_CLIENT_ID: z.string().optional(),
    YOUTUBE_APP_CLIENT_SECRET: z.string().optional(),
    YOUTUBE_VIDEO_UPLOAD_URL: z.string().optional(),

    // Vimeo related:
    VIMEO_ACCESS_TOKEN: z.string().optional(),
    VIMEO_SECRET: z.string().optional(),
    VIMEO_CLIENT_ID: z.string().optional(),
    VIMEO_VIDEO_UPLOAD_URL: z.string().optional(),

    // Creator Program Related:
    CREATOR_POOL_TAXES: z.coerce.number().optional(),
    CREATOR_POOL_PORTION: z.coerce.number().optional(),

    // NOWPayments Related:

    // API Related:
    NOW_PAYMENTS_API_URL: z.string().optional(),
    NOW_PAYMENTS_API_KEY: z.string().optional(),
    NOW_PAYMENTS_IPN_KEY: z.string().optional(),
    NOW_PAYMENTS_EMAIL: z.string().optional(),
    NOW_PAYMENTS_PASSWORD: z.string().optional(),
    NOWPAYMENTS_IPN_URL: z.string().optional(), // Override IPN callback URL (e.g., webhook.site for dev)
    NOWPAYMENTS_SUPPORT_EMAIL: z.string().optional(), // NP support inbox for stuck-deposit tickets; unset disables the notifier

    // Coinbase Related:
    COINBASE_API_URL: z.string().optional(),
    COINBASE_API_KEY: z.string().optional(),
    COINBASE_WEBHOOK_SECRET: z.string().optional(),

    // Coinbase developer related:
    CDP_APP_ID: z.string().optional(),
    CDP_API_KEY_ID: z.string().optional(),
    CDP_API_KEY_SECRET: z.string().optional(),
    CDP_WALLET_SECRET: z.string().optional(),
    CDP_NETWORK: z.string().optional(),
    CDP_USDC_ADDRESS: z.string().optional(),
    CDP_PAYMASTER_URL: z.string().optional(),
    CDP_CIVITAI_ADDRESS: z.string().optional(),

    // EmerchantPay Related:
    EMERCHANTPAY_WPF_URL: z.string().optional(),
    EMERCHANTPAY_USERNAME: z.string().optional(),
    EMERCHANTPAY_PASSWORD: z.string().optional(),
    EMERCHANTPAY_WEBHOOK_SECRET: z.string().optional(),

    // Shopify merch store — Blue Buzz reward loop. SHOPIFY_SHOP_DOMAIN is the
    // *.myshopify.com admin domain (e.g. ff1592-5.myshopify.com). Webhook secret
    // verifies orders/* HMAC. Admin auth: the custom app uses the client_credentials
    // grant (CLIENT_ID + CLIENT_SECRET → short-lived token); set SHOPIFY_ADMIN_TOKEN
    // instead only if using a static store custom-app token.
    // ClickUp -> Known Issues board sync. Signing secret ClickUp returns when the
    // webhook is created; unset disables the receiver (503) rather than trusting
    // unsigned deliveries.
    CLICKUP_WEBHOOK_SECRET: z.string().optional(),
    // HQ task.closed -> Known Issues board sync. Standard Webhooks secret (`whsec_…`); unset
    // disables the receiver (503) rather than trusting unsigned deliveries.
    HQ_WEBHOOK_SECRET: z.string().optional(),
    // Site bug report -> HQ task. The HQ origin (the route is appended) and an intake-scoped
    // token; if either is unset, reports are saved but not filed.
    HQ_INTAKE_URL: z.url({ protocol: /^https$/ }).optional(),
    HQ_INTAKE_TOKEN: z.string().optional(),
    // HQ -> feedback triage status sync (the `feedback-hq-sync` job): a member's HQ `read` token,
    // the narrowest HQ issues that reaches its data API (it also reads recordings, so set it ONLY on
    // the deployment that runs jobs, never on web pods). Unset (or '') the job does nothing and says
    // so once. Also behind the `feedback-hq-sync` Flipt flag, default off.
    HQ_FEEDBACK_SYNC_TOKEN: z.string().optional(),

    SHOPIFY_SHOP_DOMAIN: z.string().optional(),
    SHOPIFY_WEBHOOK_SECRET: z.string().optional(),
    SHOPIFY_CLIENT_ID: z.string().optional(),
    SHOPIFY_CLIENT_SECRET: z.string().optional(),
    SHOPIFY_ADMIN_TOKEN: z.string().optional(),

    // Feature pages (/features/<slug>). The page 404s until all four are set; votes need only the
    // signer URL and client id/secret. EMBED_URL must be on a registrable domain that is not one of
    // ours, at an origin that serves only feature pages.
    FEATURE_PAGES_EMBED_URL: z.url().optional(),
    FEATURE_PAGES_SIGNER_URL: z.url().optional(),
    FEATURE_PAGES_CLIENT_ID: z.string().optional(),
    FEATURE_PAGES_CLIENT_SECRET: z.string().optional(),
    // The data platform's signed author erasures: its JWKS (https) and the key ids it may sign with
    // (comma list). Either unset: the erasure endpoint answers 503. The cap is new erasures per hour.
    FEATURE_PAGES_ERASE_JWKS_URL: z
      .url()
      .refine((u) => u.startsWith('https://'), 'must be https')
      .optional(),
    FEATURE_PAGES_ERASE_KIDS: commaDelimitedStringArray().default([]),
    FEATURE_PAGES_ERASE_HOURLY_CAP: z.coerce.number().int().positive().default(20),
    // Live comment reads from the data platform's connector, through its relay: the relay's base URL,
    // and the connector's public signing keys as a JSON list of Ed25519 JWKs (more than one during a
    // key rotation; each kid is recomputed from x). Either unset or malformed: the reads answer
    // not_configured.
    FEATURE_PAGES_CONN_URL: z.url().optional().catch(undefined),
    FEATURE_PAGES_CONN_KEYS: z
      .preprocess(
        (raw) => {
          try {
            return typeof raw === 'string' ? JSON.parse(raw) : raw;
          } catch {
            return null;
          }
        },
        z
          .array(
            z.object({
              kty: z.literal('OKP'),
              crv: z.literal('Ed25519'),
              x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
            })
          )
          .min(1)
          .transform((keys) => keys.map((k) => k.x))
      )
      .optional()
      .catch(undefined),
    // The recipe runner's writes to data.civitai.com's recipe-runs app (runs, verdicts): the internal
    // route's URL and the runner's own service client, whose token the hub at AUTH_JWT_ISSUER mints.
    // Any of the four unset: the runner makes no data calls.
    RECIPE_RUNS_URL: z.url().optional(),
    RECIPE_RUNNER_DATA_CLIENT_ID: z.string().optional(),
    RECIPE_RUNNER_DATA_CLIENT_SECRET: z.string().optional(),
    // The recipe runner loop's reads: the recipe-runs index and the registry relay. Unset: no reads.
    RECIPE_RUNS_INDEX_URL: z.url().optional(),
    RECIPE_RUNS_REGISTRY_URL: z.url().optional(),
    // V0 only, until pipes carry a mappable owner: pipe slug -> standing run authorization id, JSON.
    // Parsed by the loop (pipeAuthorizationsFromEnv), so a bad value cannot fail the site's boot.
    RECIPE_RUNNER_PIPE_AUTHORIZATIONS: z.string().optional(),

    FLIPT_URL: z.string(),
    FLIPT_FETCHER_SECRET: z.string(),
    FLIPT_DEPLOYMENT_ID: z.string().optional(),

    // B2 Upload — model + training files route to B2 whenever this endpoint is
    // configured (no Flipt flag; routing is gated solely on the presence of this
    // var). Rollback note: unsetting this is now the ONLY lever to force model
    // uploads off B2 — it also disables the training-upload B2 path (shared gate)
    // and requires a redeploy. There is no per-user/runtime kill switch anymore.
    S3_UPLOAD_B2_ENDPOINT: z.string().optional(),
    S3_UPLOAD_B2_ACCESS_KEY: z.string().optional(),
    S3_UPLOAD_B2_SECRET_KEY: z.string().optional(),
    S3_UPLOAD_B2_BUCKET: z.string().optional(),
    S3_UPLOAD_B2_REGION: z.string().optional(),
    // Quarantine destination for model-file deletes that opt in (see
    // `deleteModelFileObject`'s `quarantine` option). The object is copied here and
    // only then removed from the source bucket, so this bucket's own retention rule
    // — not the application — is what finally destroys the bytes.
    //
    // 🔴 UNSET IS A REFUSAL, NOT A FALLBACK. A caller that asked for quarantine and
    // finds this unconfigured gets `quarantine-not-configured` and deletes nothing.
    // Falling back to a plain delete would silently reinstate exactly the behaviour
    // the option exists to replace, at the moment the operator is least likely to be
    // watching for it.
    //
    // 🔴 THIS BUCKET MUST HAVE A RETENTION RULE AND MUST NOT HAVE VERSIONING. Nothing
    // in this application ever deletes from it; if no lifecycle rule expires its
    // contents, quarantine is an unbounded copy of everything ever deleted. And with
    // versioning enabled, that rule would hide objects rather than remove them and the
    // bucket would still grow without limit.
    S3_UPLOAD_B2_QUARANTINE_BUCKET: z.string().optional(),
    S3_UPLOAD_B2_TRAINING_QUARANTINE_BUCKET: z.string().optional(),
    // 🔴 A SEPARATE CREDENTIAL, AND IT HAS TO BE ACCOUNT-WIDE — WHICH IS EXACTLY WHY IT IS NOT
    // THE UPLOAD CREDENTIAL. A server-side copy reads one bucket and writes another in a single
    // call, so one credential must be authorised for both; B2 pins a restricted key to exactly
    // one bucket, so no bucket-scoped key can ever perform it. Rather than widen the key used by
    // every model-file upload, download and presign from one bucket to the whole account, the
    // wide credential is confined to the quarantine path and nothing else reads these.
    //
    // 🔴 Grant it FILE capabilities only — read/write/delete/list. It needs nothing that can
    // create, delete or reconfigure a bucket, and nothing that can mint another key. It is
    // account-wide in SCOPE out of necessity; it should not be account-wide in POWER.
    //
    // Endpoint and region are deliberately NOT duplicated — `getQuarantineS3Client` reuses
    // `S3_UPLOAD_B2_ENDPOINT`/`_REGION`, because it is the same B2 account and a second copy of
    // those values is a second thing to get wrong.
    S3_UPLOAD_B2_QUARANTINE_ACCESS_KEY: z.string().optional(),
    S3_UPLOAD_B2_QUARANTINE_SECRET_KEY: z.string().optional(),

    // B2 Upload — media/images (gated by Flipt flag B2_IMAGE_UPLOAD)
    S3_IMAGE_B2_ENDPOINT: z.string().optional(),
    S3_IMAGE_B2_ACCESS_KEY: z.string().optional(),
    S3_IMAGE_B2_SECRET_KEY: z.string().optional(),
    S3_IMAGE_B2_BUCKET: z.string().optional(),
    S3_IMAGE_B2_REGION: z.string().optional(),

    // Appeal training copies; endpoint and region come from S3_IMAGE_B2_*. Any unset: no copies, no holds.
    APPEAL_TRAINING_B2_BUCKET: z.string().optional(),
    APPEAL_TRAINING_B2_ACCESS_KEY: z.string().optional(),
    APPEAL_TRAINING_B2_SECRET_KEY: z.string().optional(),
    // Stored copies are matched through it: do not rotate or unset it while copies exist.
    APPEAL_OWNER_HASH_KEY: z.string().optional(),

    // Scan label review copies. Any unset: no copies.
    SCAN_LABEL_P3_B2_BUCKET: z.string().optional(),
    SCAN_LABEL_P3_B2_ENDPOINT: z.string().optional(),
    SCAN_LABEL_P3_B2_REGION: z.string().optional(),
    SCAN_LABEL_P3_B2_ACCESS_KEY: z.string().optional(),
    SCAN_LABEL_P3_B2_SECRET_KEY: z.string().optional(),
    // The sweep's own key, for withdrawing copies. Either unset: nothing withdrawn.
    SCAN_LABEL_P3_B2_DELETE_ACCESS_KEY: z.string().optional(),
    SCAN_LABEL_P3_B2_DELETE_SECRET_KEY: z.string().optional(),

    // Resource-intent v1 tag-index snapshots: a dedicated private B2 bucket, read and written with
    // its own bucket-scoped key (never the S3_UPLOAD_* credentials). The bucket, endpoint or either
    // key unset or empty: the snapshot store refuses to put or load. Region defaults to us-west-004.
    RESOURCE_INTENT_TAG_INDEX_BUCKET: z.preprocess(
      (v) => v || undefined,
      z
        .string()
        .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'not an S3 bucket name')
        .optional()
    ),
    RESOURCE_INTENT_TAG_INDEX_B2_ENDPOINT: z.preprocess(
      (v) => v || undefined,
      z.string().optional()
    ),
    RESOURCE_INTENT_TAG_INDEX_B2_REGION: z.preprocess((v) => v || undefined, z.string().optional()),
    RESOURCE_INTENT_TAG_INDEX_B2_ACCESS_KEY: z.preprocess(
      (v) => v || undefined,
      z.string().optional()
    ),
    RESOURCE_INTENT_TAG_INDEX_B2_SECRET_KEY: z.preprocess(
      (v) => v || undefined,
      z.string().optional()
    ),
    // The tag-index build's ClickHouse identity and observation hash key. Validated by the build,
    // not here, so an empty or malformed value fails that job, not every pod's start.
    P2M_CLICKHOUSE_URL: z.preprocess((v) => v || undefined, z.string().optional()),
    P2M_CLICKHOUSE_USER: z.preprocess((v) => v || undefined, z.string().optional()),
    P2M_CLICKHOUSE_PASSWORD: z.preprocess((v) => v || undefined, z.string().optional()),
    P2M_HASH_KEY: z.preprocess((v) => v || undefined, z.string().optional()),
    P2M_HASH_KEY_FINGERPRINT: z.preprocess((v) => v || undefined, z.string().optional()),

    // Storage resolver internal API (for registering B2 uploads)
    STORAGE_RESOLVER_INTERNAL_URL: z.string().optional(),
    STORAGE_RESOLVER_INTERNAL_TOKEN: z.string().optional(),

    // Image-cacher invalidation endpoint (cluster-internal). Used to clear
    // image-cacher's Redis L2 cache + Cloudflare cache after we delete an
    // image from B2. Optional — if unset, invalidation is skipped.
    IMAGE_CACHER_URL: z.url().optional(),

    // Shared secret for image-cacher's /admin/* endpoints. The service only requires it once its
    // destructive cache-object mode is enabled, and rejects the call outright without it — so this
    // must be configured BEFORE that mode is turned on, or invalidation stops working entirely.
    // Optional here so unset behaves exactly as today.
    IMAGE_CACHER_ADMIN_SECRET: z.string().optional(),
    // Per call, the most retractions syncCdnAccess sends and the most CDN purges retryTakedownPersists
    // makes; each retraction also purges. The rest wait for a later call. Anything but a positive
    // integer (including 0) falls back to 15 rather than failing boot.
    CDN_ACCESS_SYNC_MAX_RETRACTS_PER_RUN: z.coerce.number().int().positive().catch(15),
    // Per run, the most hard-deleted urls retractHardDeletes looks at, spent after every takedown.
    // Anything but a positive integer falls back to 30 rather than failing boot.
    CDN_ACCESS_SYNC_MAX_HARD_DELETE_RETRACTS_PER_RUN: z.coerce.number().int().positive().catch(30),
    // Comma-separated hostnames, no scheme or path: the hosts to purge for a public blob, first listed
    // first. Parsed leniently where it is used, so a bad value never fails boot or costs the good ones.
    PUBLIC_BLOB_PURGE_HOSTS: z.string().optional(),
    // Per run, about the most urls the edge purge queue sends, over all hosts. Anything but
    // a positive integer falls back to 5000 rather than failing boot.
    EDGE_PURGE_QUEUE_MAX_URLS_PER_RUN: z.coerce.number().int().positive().catch(5000),

    // Color environment domains (server-only; delivered to client via AppProvider).
    // SERVER_DOMAIN_<COLOR> is the canonical host used for all outbound URLs.
    // SERVER_DOMAIN_<COLOR>_ALIASES is a comma-separated list of additional hosts
    // that resolve to the same color on inbound requests. Aliases never appear in
    // outbound URLs and do not inherit per-color OAuth credentials.
    SERVER_DOMAIN_GREEN: z.string().optional(),
    SERVER_DOMAIN_GREEN_ALIASES: z.string().optional(),
    SERVER_DOMAIN_BLUE: z.string().optional(),
    SERVER_DOMAIN_BLUE_ALIASES: z.string().optional(),
    SERVER_DOMAIN_RED: z.string().optional(),
    SERVER_DOMAIN_RED_ALIASES: z.string().optional(),

    // App Blocks (Phase 1) — RSA keypair for block-scoped JWT issuance + JWKS.
    // BLOCK_TOKEN_PRIVATE_KEY signs tokens; BLOCK_TOKEN_PUBLIC_KEY is served via
    // /api/v1/block-tokens/jwks. BLOCK_TOKEN_PUBLIC_KEY_NEXT is set during the
    // rotation window so the JWKS endpoint publishes both keys (and verifyBlockToken
    // accepts signatures from either) for one full token lifetime. BLOCK_ALLOWED_ORIGINS
    // is the CORS allow-list (comma-separated). All optional so the app boots before
    // App Blocks rolls out; the token endpoints fail-closed if the signing key is missing.
    BLOCK_TOKEN_PRIVATE_KEY: z.string().optional(),
    BLOCK_TOKEN_PUBLIC_KEY: z.string().optional(),
    BLOCK_TOKEN_PUBLIC_KEY_NEXT: z.string().optional(),
    BLOCK_ALLOWED_ORIGINS: z.string().optional(),
    APP_BLOCK_OAUTH_TOKENS_ENABLED: zc.booleanString.optional().default(false),

    // App Blocks W2 (apps-as-repos). Optional so envs that don't run the
    // platform layer (PR previews without apps-pipeline wiring) still boot.
    //
    // FORGEJO_BASE_URL          public root, e.g. https://forgejo.civitai.com
    // FORGEJO_ADMIN_TOKEN       Forgejo personal access token (admin) — used
    //                           by civitai-web to create repos / webhooks
    // FORGEJO_WEBHOOK_SECRET    HMAC shared secret between Forgejo → webhook
    // BLOCK_BUILD_CALLBACK_SECRET   HMAC shared secret between Tekton → callback
    // APPS_TEKTON_TRIGGER_URL   HTTP endpoint that creates PipelineRuns on
    //                           dc-02-a (the app-blocks-trigger receiver,
    //                           reached via the VPN proxy on dp-1). Example:
    //                           http://<proxy-service>.<namespace>.svc.cluster.local:8088/trigger-build
    // APPS_TEKTON_TRIGGER_SECRET   HMAC shared secret between civitai-web and
    //                           the app-blocks-trigger receiver. 32-byte hex.
    // APPS_KUBE_NAMESPACE       civitai-apps (where apply Jobs are created
    //                           on dp-1). Defaults to civitai-apps.
    // APPS_DOMAIN               public per-app subdomain root, e.g.
    //                           civit.ai — used to build iframe.src
    //                           validation in the webhook. Defaults to civit.ai
    //                           since CF universal SSL covers *.civit.ai
    //                           single-level wildcard for free.
    FORGEJO_BASE_URL: z.string().url().optional(),
    // Browser-facing public URL for Forgejo — distinct from FORGEJO_BASE_URL
    // because the latter points at the cluster-internal service so civitai-web's
    // API + webhook calls don't loop through Cloudflare + oauth2-proxy. The
    // mod-review UI link in /apps/review uses this one. Defaults to the
    // production hostname; PR previews can override but won't normally need to.
    FORGEJO_PUBLIC_URL: z.string().url().default('https://forgejo.civitai.com'),
    FORGEJO_ADMIN_TOKEN: z.string().optional(),
    FORGEJO_WEBHOOK_SECRET: z.string().optional(),
    // The three Forgejo orgs App Blocks writes to: build (canonical app repos), review (in-review
    // snapshots) and source (developer git history). Unset = production's orgs. Set ALL THREE or
    // none, each distinct and none a production org name; PR previews point them at preview-only
    // orgs that their scoped bot token can write. Read only through
    // `src/server/services/blocks/forgejo-orgs.ts`, which enforces those rules.
    FORGEJO_APPS_ORG: z.string().optional(),
    FORGEJO_REVIEW_ORG: z.string().optional(),
    FORGEJO_SRC_ORG: z.string().optional(),
    // Client-side abort timeouts for Forgejo API calls. The cheap metadata calls
    // (get repo/version, add collaborator, list tree, branch lookup) are
    // sub-second and use FORGEJO_API_TIMEOUT_MS so an in-cluster reachability
    // problem surfaces fast. The BUNDLE COMMIT/PUSH path (first-time review-repo
    // create + a single multi-file commit of every bundle file) is genuinely slow
    // for a real app — gen-matrix is ~888 files — so it gets the much larger
    // FORGEJO_COMMIT_TIMEOUT_MS. A 15s ceiling on the commit aborted real submits
    // with "The operation was aborted due to timeout"; 120s gives headroom.
    FORGEJO_API_TIMEOUT_MS: z.coerce.number().default(15000),
    FORGEJO_COMMIT_TIMEOUT_MS: z.coerce.number().default(120000),
    // F6 — optional second HMAC secret accepted during a zero-downtime rotation.
    // verifyForgejoSignature (git-push.ts) / verifySignature (build-callback.ts)
    // accept a signature valid under EITHER the current or the _NEXT secret. When
    // unset, behaviour is identical to single-secret. Pairs with the talos-side
    // APPS_TEKTON_TRIGGER_SECRET_NEXT to complete the three-secret rotation.
    FORGEJO_WEBHOOK_SECRET_NEXT: z.string().optional(),
    // Internal minter for per-developer Forgejo push tokens: used when BOTH are
    // set, otherwise the password path is used.
    FORGEJO_TOKEN_MINTER_URL: z.string().url().optional(),
    FORGEJO_TOKEN_MINTER_SECRET: z.string().optional(),
    BLOCK_BUILD_CALLBACK_SECRET: z.string().optional(),
    BLOCK_BUILD_CALLBACK_SECRET_NEXT: z.string().optional(),
    APPS_TEKTON_TRIGGER_URL: z.string().url().optional(),
    APPS_TEKTON_TRIGGER_SECRET: z.string().optional(),
    // MOD REVIEW SANDBOX (#2831) — endpoint on the SAME app-blocks-trigger
    // receiver that creates a review-mode PipelineRun (clones the in-review repo,
    // builds ghcr.io/civitai/app-block-review-<slug>:<sha>, posts to
    // review-build-callback). HMAC-signed with the SAME APPS_TEKTON_TRIGGER_SECRET
    // (no new secret). OPTIONAL — when unset, triggerReviewBuild derives it from
    // APPS_TEKTON_TRIGGER_URL by swapping the trailing `/trigger-build` segment
    // for `/trigger-review-build`, so a typical deploy needs no extra env. Example:
    // http://<proxy-service>.<namespace>.svc.cluster.local:8088/trigger-review-build
    APPS_TEKTON_REVIEW_TRIGGER_URL: z.string().url().optional(),
    APPS_KUBE_NAMESPACE: z.string().default('civitai-apps'),
    // Build review previews, serve none (PR previews). A passed review build is recorded on the
    // request (`preview-failed` with `buildOnly: true`) and nothing is deployed: no apply Job into
    // APPS_KUBE_NAMESPACE and no shared-server publish. Every function that creates a Job in that
    // namespace refuses (`assertAppsNamespaceWritable`), and review/agent teardowns do nothing.
    // Unset (production) changes nothing.
    APPS_REVIEW_BUILD_ONLY: zc.booleanString.optional().default(false),
    APPS_DOMAIN: z.string().default('civit.ai'),
    // App Assistant's hosted sandbox service, which the browser calls. Server-side so it is read per
    // request and set per environment; a NEXT_PUBLIC_ var would be frozen into the client at build.
    APP_ASSISTANT_SANDBOX_URL: z.url().optional(),
    // App Assistant direct preview (flag `app-assistant-direct-preview`): previews served by the
    // sandbox service's preview gateway, with no tunnel. Direct preview stays OFF unless all three
    // are set.
    // Registrable domain the session hosts are minted under, one label each.
    APP_ASSISTANT_PREVIEW_DOMAIN: z.string().optional(),
    // The session-host signing keys, in the gateway's key-set form
    // `{"current": {"kid": <0..15>, "key": "<base64, >= 32 bytes>"}, "previous"?: {...}}`; hosts are
    // minted with `current`. A bare `{"kid", "key"}` is also accepted. The gateway holds the same
    // keys. Not NEXTAUTH_SECRET, and never reused for anything else.
    APP_ASSISTANT_PREVIEW_KEYS: z.string().optional(),
    // The secret civitai signs preview revocations with (sent to the sandbox service when a
    // direct preview session ends or its user is banned).
    PREVIEW_REVOKE_HMAC_SECRET: z.string().optional(),
    // App Assistant's server runner (apps/assistant-runner). The ES256 private key (PKCS8 PEM) civitai
    // signs the runner's viewer tokens and run grants with; the runner holds only its public half.
    // Unset, the runner endpoints answer 503.
    ASSISTANT_RUNNER_SIGNING_KEY: z.string().optional(),
    // The secret the runner presents when it trades a run grant for a short-lived token: at least 32
    // characters. Unset or blank (a bare key in a ConfigMap arrives as ''), that endpoint answers
    // 503; blank is accepted here so it cannot stop the app from booting.
    ASSISTANT_RUNNER_SECRET: z
      .string()
      .refine((value) => value.trim() === '' || value.trim().length >= 32, {
        message: 'ASSISTANT_RUNNER_SECRET must be at least 32 characters',
      })
      .optional(),
    // App Storage permission hooks: the storage-hook-runner service (apps/storage-hook-runner)
    // that evaluates a collection's hook on every write to it. Its base URL (the client posts to
    // `<url>/v1/check`) and the shared HMAC secret that signs each request and each response, at
    // least 32 characters, the same value the runner is given. Unset or blank, every write to a
    // collection with a hook is refused as `hook_unavailable` (fail closed); a collection without
    // a hook is unaffected. Blank is accepted so a bare ConfigMap key cannot stop the app booting.
    STORAGE_HOOK_RUNNER_URL: z.union([z.url(), z.literal('')]).optional(),
    STORAGE_HOOK_RUNNER_SECRET: z
      .string()
      .refine((value) => value.trim() === '' || value.trim().length >= 32, {
        message: 'STORAGE_HOOK_RUNNER_SECRET must be at least 32 characters',
      })
      .optional(),
    // App Storage READ hooks: the same runner image started in read mode (`POST <url>/v1/read`), a
    // pool of its own so a read page never queues ahead of a permission check, with a secret of
    // its own (at least 32 characters, the same value that runner is given). Unset or blank, every
    // read of a collection with a `readHook` is refused as `hook_unavailable` (fail closed); a
    // collection without one is unaffected. Blank is accepted so a bare ConfigMap key cannot stop
    // the app booting.
    STORAGE_HOOK_READ_RUNNER_URL: z.union([z.url(), z.literal('')]).optional(),
    STORAGE_HOOK_READ_RUNNER_SECRET: z
      .string()
      .refine((value) => value.trim() === '' || value.trim().length >= 32, {
        message: 'STORAGE_HOOK_READ_RUNNER_SECRET must be at least 32 characters',
      })
      .optional(),
    // Remix user apps: the same runner image started in remix mode, a pool of its own so author
    // code never shares the permission-check workers, with a secret of its own. Base URL (the
    // client posts to `<url>/v1/remix/replay`) and HMAC secret, as above. Unset or blank, every
    // user remix app is unavailable.
    REMIX_RUNNER_URL: z.union([z.url(), z.literal('')]).optional(),
    REMIX_RUNNER_SECRET: z
      .string()
      .refine((value) => value.trim() === '' || value.trim().length >= 32, {
        message: 'REMIX_RUNNER_SECRET must be at least 32 characters',
      })
      .optional(),
    // How long a run grant lasts: the runner's wall clock per run (2 h) plus a margin.
    ASSISTANT_RUNNER_GRANT_TTL_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(24 * 60 * 60)
      .default(7800),
    // How long the review-build callback waits for a freshly-deployed review
    // preview's PUBLIC host to become reachable before giving up and marking the
    // preview failed. The dominant lag is the per-host DNS record's creation +
    // public propagation (the DNS sync loop runs on ~a 60s cycle), NOT the
    // deploy — so the default is set to ~3× that (180s) to tolerate a backed-up
    // sync without spuriously failing a healthy preview. Tunable per-environment
    // without a code change. See waitForReviewHostReachable.
    REVIEW_HOST_REACHABLE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(180000),
    // APPS_REVIEW_INGRESS_TARGET   the Traefik LB IP the review-preview
    //   reachability probe connects to ORIGIN-DIRECT (raw IP + Host header),
    //   instead of the review host's PUBLIC DNS name. Probing the public name
    //   during the ~40s before external-dns creates the record gets NXDOMAIN,
    //   and the civit.ai SOA negative-cache (min 1800s / 30min) then hides the
    //   real record from the resolver for the rest of the window — spuriously
    //   failing a healthy preview. An origin-direct probe never touches public
    //   DNS, so it dodges that poisoning entirely (see waitForReviewHostReachable).
    //   OPTIONAL + intentionally NO default (never commit the origin IP to a
    //   PUBLIC repo). When UNSET it FALLS BACK to APPS_DEV_TUNNEL_INGRESS_TARGET
    //   (the same shared Traefik LB IP, already set on dp-prod) so the fix is
    //   live on dp-prod with no config change; when NEITHER is set the probe
    //   falls back to the legacy public-DNS probe (nothing regresses locally).
    APPS_REVIEW_INGRESS_TARGET: z.string().optional(),
    // AGENTIC MOD CODE-REVIEW (App Blocks P1). Per-review spend ceiling handed to
    // the review agent pod as COST_CAP_USD — the runner self-aborts (status
    // 'cost-capped') once its LLM spend crosses this. A STRING (envsubst-rendered
    // straight into the pod env / the report cost accounting), default "2".
    // Everything else the feature needs reuses existing config (APPS_KUBE_NAMESPACE
    // for the provisioning Job, BUNDLE_S3_* for the presigned bundle, NEXTAUTH_URL
    // for the callback base) — no parallel infra knobs.
    AGENT_REVIEW_COST_CAP_USD: z.string().default('2'),
    // Platform-wide ceiling (USD per UTC day) on agent reviews started AUTOMATICALLY when a review
    // build settles. Past it, automatic starts are refused; a moderator can still start one.
    AGENT_REVIEW_AUTOSTART_DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(40),
    // Test-fixture accounts (the CI smoke users of a test environment) whose automatic review
    // builds get a per-slug budget instead of the per-account one. Set only in test environments;
    // unset (the default) leaves every account on the per-account budget. A malformed list reads
    // as unset.
    APP_REVIEW_AUTO_BUILD_FIXTURE_USER_IDS: commaDelimitedNumberArray()
      .default([])
      .catch([])
      .transform((ids) => ids.filter((id) => id !== 0)),
    // AGENTIC MOD CODE-REVIEW (App Blocks P1) — CONTAINMENT. Base URL the review
    // agent pod POSTs its report to. Set to the IN-CLUSTER civitai-web service URL
    // (e.g. `http://<svc>.<ns>.svc.cluster.local`) so the adversarial report + the
    // per-review bearer never traverse the public internet. Optional: when unset
    // the callback falls back to NEXTAUTH_URL (the public origin) so the feature
    // keeps working before infra sets the in-cluster value ahead of un-dark.
    AGENT_REVIEW_CALLBACK_BASE_URL: z.string().optional(),
    // App Blocks: this app's internal base URL for the build pipeline's build-callback and
    // review-build-callback (src/server/services/blocks/internal-callback-url.ts). Not used for the
    // Forgejo push webhook. Unset or '' keeps NEXTAUTH_URL; a PR preview ignores it. '' is accepted
    // for the reason given at MODERATOR_APP_INTERNAL_URL.
    APP_BLOCKS_BUILD_CALLBACK_BASE_URL: z.union([z.url(), z.literal('')]).optional(),
    // App Blocks: user ids whose own session, acting as the platform's official account, may ship an
    // official app upgrade without a moderator (first-party-autoship.logic.ts). Comma-separated
    // positive ints, read strictly there: unset, '' or any bad entry means nobody.
    FIRST_PARTY_AUTOSHIP_ACTORS: z.string().optional(),
    // Base URL of the screenshot-runner service (warm Playwright Chromium)
    // used to autogenerate a marketplace screenshot for an approved App Block that
    // shipped no publisher screenshots. In-cluster service, e.g.
    // http://<service>.<namespace>.svc.cluster.local:8080. OPTIONAL — when
    // unset, autogeneration is silently skipped (best-effort; never blocks deploy).
    BLOCK_SCREENSHOT_RUNNER_URL: z.string().url().optional(),
    // Base URL of the App Block review boot-check service, which loads a review preview the way
    // a host does and reports whether the app sent BLOCK_READY (see review-boot-check.service).
    // OPTIONAL: when unset, every boot check reads `unavailable` (fail-open) and the review is
    // never blocked on it. Only read while the `app-blocks-review-boot-check` flag is not off.
    APP_BLOCK_BOOT_CHECK_URL: z.string().url().optional(),

    // App Blocks W1 (publish-request flow). S3-compatible storage for
    // dev-uploaded ZIP bundles. Production points at an in-cluster MinIO
    // tenant with credentials scoped to the app-block-bundles bucket only.
    // All optional so envs without the publish-request feature still boot.
    //
    // BUNDLE_S3_ENDPOINT             e.g. http://<minio-service>.<namespace>.svc.cluster.local
    // BUNDLE_S3_BUCKET               e.g. app-block-bundles
    // BUNDLE_S3_ACCESS_KEY_ID        scoped service-account key
    // BUNDLE_S3_SECRET_ACCESS_KEY    matching secret
    BUNDLE_S3_ENDPOINT: z.string().url().optional(),
    BUNDLE_S3_BUCKET: z.string().optional(),
    BUNDLE_S3_ACCESS_KEY_ID: z.string().optional(),
    BUNDLE_S3_SECRET_ACCESS_KEY: z.string().optional(),

    // FORKABLE APPS — where a fork's starting files are staged for the hosted sandbox service
    // to download (a presigned GET, valid 10 minutes). A DEDICATED bucket on an HTTPS endpoint
    // the sandbox service can reach, with no port in the URL: the service fetches only from
    // the exact hostnames in its SEED_URL_HOSTS, which must list this endpoint's hostname and
    // nothing that serves anything else. Path-style addressing, so the presigned URL's host is
    // the endpoint's host. All optional: unset (or an endpoint that is not https, or has a
    // port), `appListings.startFork` refuses ("Forking isn’t available on this site yet.").
    // 🔴 The bucket needs a lifecycle rule expiring `fork-seeds/` objects (a day is ample):
    // a successful start cannot know when the sandbox service has downloaded its seed.
    APP_FORK_SEED_S3_ENDPOINT: z.string().url().optional(),
    APP_FORK_SEED_S3_BUCKET: z.string().optional(),
    APP_FORK_SEED_S3_ACCESS_KEY_ID: z.string().optional(),
    APP_FORK_SEED_S3_SECRET_ACCESS_KEY: z.string().optional(),

    // APP HIBERNATE ("Sleeping" apps) — `src/server/services/app-hibernation/`. All optional:
    // with any of them unset, every hibernation endpoint answers 503 and nothing is archived.
    // The feature is also dark behind the `app-hibernate` Flipt flag regardless.
    //
    // The archive store: the bucket a sleeping app's workspace zip and its sealed `.env*` blob
    // are kept in, under `archives/`, with NO lifecycle rule (the objects are the only copy).
    // APP_ARCHIVE_S3_ENDPOINT is for civitai's own calls (it may be plain http with a port).
    // APP_ARCHIVE_S3_PUBLIC_ENDPOINT is used ONLY to presign the URLs handed to the sandbox
    // service: https with no port (anything else counts as unset), and path-style, so a presigned
    // URL's host is its host. Unset, nothing is presigned and hibernation answers 503; civitai
    // never presigns on the in-cluster endpoint instead.
    APP_ARCHIVE_S3_ENDPOINT: z.string().url().optional(),
    APP_ARCHIVE_S3_PUBLIC_ENDPOINT: z.string().url().optional(),
    APP_ARCHIVE_S3_BUCKET: z.string().optional(),
    APP_ARCHIVE_S3_ACCESS_KEY_ID: z.string().optional(),
    APP_ARCHIVE_S3_SECRET_ACCESS_KEY: z.string().optional(),
    // The shared secret the sandbox service signs `/api/internal/app-hibernation/*` requests
    // with (HMAC-SHA256): at least 32 characters. Blank is accepted here so a bare key cannot
    // stop the app from booting; blank or unset, those endpoints answer 503.
    APP_HIBERNATION_HMAC_SECRET: z
      .string()
      .refine((value) => value.trim() === '' || value.trim().length >= 32, {
        message: 'APP_HIBERNATION_HMAC_SECRET must be at least 32 characters',
      })
      .optional(),
    // The PREVIOUS signing secret, still accepted while a rotation is under way (set it to the old
    // value, move the sandbox service to the new one, then clear it). Never used alone: with
    // APP_HIBERNATION_HMAC_SECRET unset the endpoints answer 503 whatever this holds.
    APP_HIBERNATION_HMAC_SECRET_PREVIOUS: z
      .string()
      .refine((value) => value.trim() === '' || value.trim().length >= 32, {
        message: 'APP_HIBERNATION_HMAC_SECRET_PREVIOUS must be at least 32 characters',
      })
      .optional(),
    // The master keys that wrap each sleeping app's per-archive data key (envelope encryption of
    // its `.env*` files): comma-separated `<kid>:<base64 of 32 random bytes>`, the CURRENT key
    // first, then old keys kept only to unwrap. Held by civitai only; never sent to the sandbox
    // service. Malformed, it counts as unset.
    APP_ARCHIVE_SECRETS_MASTER_KEYS: z.string().optional(),

    // APP DEV TUNNEL (on-site dev via hardened sish tunnel — P1 control plane).
    // ALL optional so envs without the feature still boot; the feature is dark
    // behind the `app-blocks-dev-tunnel` Flipt flag regardless.
    //
    // APPS_DEV_TUNNEL_SISH_SECRET   shared secret the sish server presents on the
    //   authz callback so random internet cannot POST it. Carried as the trailing
    //   PATH segment of the callback URL
    //   (`POST /api/apps/dev-tunnel/authz/<secret>`) because sish v2.23.0's
    //   `authentication-key-request-url` does a bare POST and CANNOT attach a
    //   custom header (F5). MUST be a URL-PATH-SAFE token (no `/`, no whitespace,
    //   no reserved chars) — generate as hex/base64url. When UNSET the callback
    //   fail-closes (503) — the sish integration is inert until provisioned (P3).
    APPS_DEV_TUNNEL_SISH_SECRET: z.string().optional(),
    // APPS_DEV_TUNNEL_FORWARDAUTH_URL   in-cluster address of the dev-tunnel-gate
    //   forwardAuth endpoint the ephemeral Middleware points Traefik at. When
    //   unset, derived from the civitai-web Service default.
    APPS_DEV_TUNNEL_FORWARDAUTH_URL: z.string().url().optional(),
    // APPS_DEV_TUNNEL_SISH_BACKEND   the sish HTTP backend the reverse tunnel is
    //   bound behind, as `service.namespace:port` (or a full URL). Default is the
    //   P0 sish Service.
    APPS_DEV_TUNNEL_SISH_BACKEND: z
      .string()
      // Port 80 = the sish-http SERVICE port (targetPort 8080 on the pod). A Traefik
      // IngressRoute service ref must match a Service port, not the pod targetPort.
      .default('http://sish-http.apps-dev-tunnel.svc.cluster.local:80'),
    // APPS_DEV_TUNNEL_INGRESS_TARGET   the Traefik LB IP the ephemeral
    //   `dev-<hex>.<APPS_DOMAIN>` DNS record points at. Set PER-ENVIRONMENT (e.g. the
    //   dp-prod SOPS env) — intentionally NO default so the origin IP is not committed
    //   to the repo. When set, the dev-tunnel IngressRoute carries external-dns
    //   annotations and the host resolves (CF-proxied); when unset, no record is
    //   created (the tunnel host is NXDOMAIN). external-dns runs source=traefik-proxy,
    //   domain civit.ai.
    APPS_DEV_TUNNEL_INGRESS_TARGET: z.string().optional(),
    // APPS_DEV_TUNNEL_ROUTE_NAMESPACE   the namespace the ephemeral dev-tunnel
    //   IngressRoute + forwardAuth Middleware are created in. MUST match the sish
    //   backend's namespace (apps-dev-tunnel) — Traefik rejects a cross-namespace
    //   service reference. The apply Job still runs in APPS_KUBE_NAMESPACE.
    APPS_DEV_TUNNEL_ROUTE_NAMESPACE: z.string().default('apps-dev-tunnel'),
    // APPS_DEV_TUNNEL_SSH_HOST_PUBKEY   the sish server's SSH HOST public key, as a
    //   NON-SECRET OpenSSH line (`ssh-ed25519 AAAA...`). Returned by
    //   startDevTunnel so the CLI can PIN it on the `ssh -R` hop (R1 — closes the
    //   MITM window; see design Revision-2 gate #6). Unset → startDevTunnel returns
    //   an empty string and the CLI must fail closed (refuse to connect without a
    //   pin) rather than fall back to InsecureIgnoreHostKey.
    APPS_DEV_TUNNEL_SSH_HOST_PUBKEY: z.string().optional(),
    // APPS_DEV_TUNNEL_CF_API_TOKEN   Cloudflare API token (DNS:Edit on the civit.ai
    //   zone) used to DELETE the ephemeral `dev-<hex>.civit.ai` DNS records when a
    //   dev-tunnel is torn down or reaped. external-dns runs `policy: upsert-only`, so
    //   it NEVER removes a record on route deletion — the A record + its external-dns
    //   ownership TXT records would otherwise accumulate forever (a CF zone record-cap
    //   risk at scale). OPT-IN: unset ⇒ orphan-DNS GC is skipped (records linger exactly
    //   as today). MUST be set on dp-prod for the cleanup to activate.
    APPS_DEV_TUNNEL_CF_API_TOKEN: z.string().optional(),
    // APPS_DEV_TUNNEL_CF_ZONE_ID   the civit.ai Cloudflare zone id. When set it is used
    //   directly; when unset (but the token IS set) the zone is looked up by name
    //   (GET /zones?name=civit.ai) and cached in-process. Optional.
    APPS_DEV_TUNNEL_CF_ZONE_ID: z.string().optional(),
    // Storylines: how many readers must choose at the end of a chapter before each way on's
    // share is shown. A whole number of at least 1; anything else means the default. Read as a
    // string and parsed by `storylineShareMinChoices`, so a bad value cannot stop the server
    // from starting.
    STORYLINE_SHARE_MIN_CHOICES: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    // Sentinel-mode for the system Redis client requires an explicit master group
    // name. The live HA cluster uses `sysmaster`; the node-redis default
    // (`mymaster`) silently produces a Sentinel that never resolves a master, so
    // we refuse to start with REDIS_SYS_SENTINELS set but REDIS_SYS_SENTINEL_NAME
    // missing. The non-sentinel path (REDIS_SYS_URL only) is unaffected.
    if (env.REDIS_SYS_SENTINELS && !env.REDIS_SYS_SENTINEL_NAME) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REDIS_SYS_SENTINEL_NAME'],
        message:
          'REDIS_SYS_SENTINEL_NAME is required when REDIS_SYS_SENTINELS is set (cluster uses "sysmaster")',
      });
    }
    // Self-heal invariant: the slow-settle threshold MUST stay BELOW the per-command deadline
    // reaper. When the reaper is active at T and a command orphans, the deadline reaps it at ~T, so
    // done() observes ~T; if the slow threshold S >= T, that reaped orphan is NOT recorded (T < S)
    // and the cluster self-heal goes BLIND to the exact deadline-park wedge this trigger exists to
    // catch (2026-07-06). Only enforced when BOTH are active (>0): the reaper can be disabled (T=0)
    // — the settle-time signal still works without it — and slow-settle recording can be off (S=0).
    if (
      env.REDIS_CLUSTER_COMMAND_TIMEOUT_MS > 0 &&
      env.REDIS_CLUSTER_SELFHEAL_SLOW_COMMAND_MS > 0 &&
      env.REDIS_CLUSTER_SELFHEAL_SLOW_COMMAND_MS >= env.REDIS_CLUSTER_COMMAND_TIMEOUT_MS
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REDIS_CLUSTER_SELFHEAL_SLOW_COMMAND_MS'],
        message:
          `REDIS_CLUSTER_SELFHEAL_SLOW_COMMAND_MS (${env.REDIS_CLUSTER_SELFHEAL_SLOW_COMMAND_MS}) must be < ` +
          `REDIS_CLUSTER_COMMAND_TIMEOUT_MS (${env.REDIS_CLUSTER_COMMAND_TIMEOUT_MS}): the slow-settle self-heal ` +
          `threshold has to stay below the deadline reaper, else deadline-reaped orphans settle just under the ` +
          `reaper and never record a hit → the cluster self-heal goes blind to the deadline-park wedge.`,
      });
    }
  });
