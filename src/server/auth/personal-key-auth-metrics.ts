import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { personalKeyAuthCounter } from '~/server/prom/api-key-client-signals.metrics';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import { CLUSTER_CALL_DEADLINE_MS } from '~/server/utils/cluster-window-count';
import { createCachedFlagGate } from '~/server/utils/cached-flag-gate';
import { readFliptSwitch } from '~/server/utils/otel-withspan-gate';
import { reportClientSignalError } from './client-address-window';
import { readRequestBearerCredential, type RequestBearerCredential } from './request-bearer-token';

/*
 * How personal API keys reach the app: one counter, civitai_personal_key_auth_total, and two daily
 * HyperLogLogs of the keys and users that send a key in `?token=`. Measurement only: nothing here
 * changes what authenticates. Behind the `personal-key-auth-metrics` Flipt flag (off: nothing is
 * counted or written).
 *
 * The Go feed service counts the requests it answers itself the same way
 * (apps/feed-go/internal/auth/keytransport.go, feed_go_personal_key_auth_total) and adds to the same
 * HyperLogLogs. Both sides' classifiers are held to apps/feed-go/testdata/personal-key-auth/cases.json.
 *
 * Every label is a fixed set, so the counter has at most 3 x 3 x 4 x 17 series per process.
 */

export const PERSONAL_KEY_AUTH_LABELS = {
  transport: ['header', 'query', 'other'],
  keyFormat: ['legacy32hex', 'prefixed', 'other'],
  routeGroup: ['download', 'api_v1', 'trpc', 'other'],
} as const;

export type KeyTransportLabel = (typeof PERSONAL_KEY_AUTH_LABELS.transport)[number];
export type KeyFormat = (typeof PERSONAL_KEY_AUTH_LABELS.keyFormat)[number];
export type RouteGroup = (typeof PERSONAL_KEY_AUTH_LABELS.routeGroup)[number];

/**
 * The client families, in match order: the first whose marker the lowercased User-Agent contains.
 * Tool-specific markers come before the HTTP libraries those tools are built on, and the browser
 * marker last. An empty or missing User-Agent is `none`; anything unmatched is `other`.
 */
const UA_FAMILY_MARKERS = [
  ['stability_matrix', ['stabilitymatrix']],
  ['swarmui', ['swarmui']],
  ['comfyui', ['comfy']],
  ['invokeai', ['invokeai']],
  ['civitai_tool', ['civitai']],
  ['aria2', ['aria2']],
  ['curl', ['curl/']],
  ['wget', ['wget/']],
  ['python_requests', ['python-requests/']],
  ['python_aiohttp', ['aiohttp/']],
  ['python_httpx', ['python-httpx/']],
  ['python_urllib', ['python-urllib/']],
  ['node', ['node-fetch', 'undici', 'axios/']],
  ['go_http', ['go-http-client/']],
  ['browser', ['mozilla/']],
] as const;

export const UA_FAMILIES = [
  ...UA_FAMILY_MARKERS.map(([family]) => family),
  'none',
  'other',
] as const;
export type UaFamily = (typeof UA_FAMILIES)[number];

/** ASCII-only lowercase: Unicode case mapping differs between JS and Go, ASCII does not. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

export function uaFamily(userAgent: string | null | undefined): UaFamily {
  if (!userAgent) return 'none';
  const ua = asciiLower(userAgent);
  for (const [family, markers] of UA_FAMILY_MARKERS) {
    if (markers.some((m) => ua.includes(m))) return family;
  }
  return 'other';
}

const LEGACY_KEY = /^[0-9a-f]{32}$/;
// Provisional: the prefixed format's length and checksum are not settled, so any base62 body counts.
const PREFIXED_KEY = /^civ_[A-Za-z0-9]+$/;

export function keyFormat(token: string | null | undefined): KeyFormat {
  if (!token) return 'other';
  if (LEGACY_KEY.test(token)) return 'legacy32hex';
  if (PREFIXED_KEY.test(token)) return 'prefixed';
  return 'other';
}

/** The route group of a request URL, by its raw (not decoded) path. Case-sensitive, as routing is. */
export function routeGroup(url: string | undefined): RouteGroup {
  const path = (url ?? '').split('?', 1)[0];
  if (path.startsWith('/api/download/')) return 'download';
  if (path.startsWith('/api/v1/')) return 'api_v1';
  if (path.startsWith('/api/trpc/')) return 'trpc';
  return 'other';
}

export const PERSONAL_KEY_QUERY_TTL_SECONDS = 3 * 24 * 60 * 60;

/** The UTC day (YYYY-MM-DD) a HyperLogLog key is named for. */
export function personalKeyQueryDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function personalKeyQueryKeys(nowMs: number): { keys: string; users: string } {
  const day = personalKeyQueryDay(nowMs);
  return {
    keys: `${REDIS_KEYS.CACHES.PERSONAL_KEY_QUERY_KEYS}:${day}`,
    users: `${REDIS_KEYS.CACHES.PERSONAL_KEY_QUERY_USERS}:${day}`,
  };
}

type RequestLike = {
  headers?: Record<string, string | string[] | undefined>;
  url?: string;
};

function header(req: RequestLike, name: string): string | undefined {
  const v = req.headers?.[name];
  return Array.isArray(v) ? v[0] : v;
}

export type PersonalKeyAuthLabels = {
  transport: KeyTransportLabel;
  key_format: KeyFormat;
  route_group: RouteGroup;
  ua_family: UaFamily;
};

export function personalKeyAuthLabels(
  req: RequestLike,
  credential: RequestBearerCredential
): PersonalKeyAuthLabels {
  return {
    transport: credential.transport ?? 'other',
    key_format: keyFormat(credential.token),
    route_group: routeGroup(req.url),
    ua_family: uaFamily(header(req, 'user-agent')),
  };
}

export type PersonalKeyAuthDeps = {
  enabled: () => boolean;
  count: (labels: PersonalKeyAuthLabels) => void;
  /** PFADD `member` to `key` and set its TTL; resolves whether it landed. Never rejects. */
  addToDay: (key: string, member: string, ttlSeconds: number) => Promise<boolean>;
  now: () => number;
  /** The HyperLogLog writes one process runs at once; past it a write is dropped (default 8). */
  maxInFlight?: number;
  /** How many members per day this process remembers as already added (default 4096). */
  seenCapacity?: number;
};

export const PERSONAL_KEY_QUERY_MAX_IN_FLIGHT = 8;
export const PERSONAL_KEY_QUERY_SEEN_CAPACITY = 4096;

/**
 * The members this process has added to the current UTC day's HyperLogLogs, so a repeat skips the
 * store. Least recently used first out past `capacity`; emptied when the day changes.
 */
function createDaySeen(capacity: number) {
  let day = '';
  const seen = new Set<string>();
  return {
    /** Claims `id` for `today`: false when it is already held (added, or being added). */
    claim(today: string, id: string): boolean {
      if (today !== day) {
        day = today;
        seen.clear();
      }
      if (seen.has(id)) {
        // Most recently used: move it to the back.
        seen.delete(id);
        seen.add(id);
        return false;
      }
      seen.add(id);
      if (seen.size > capacity) seen.delete(seen.values().next().value as string);
      return true;
    },
    /** Gives up a claim whose write did not land, so a later request tries again. */
    release(today: string, id: string) {
      if (today === day) seen.delete(id);
    },
  };
}

/**
 * Builds the recorder `recordPersonalApiKeyAuthentication` calls for a personal key that
 * authenticated. `credential` is the token and transport the caller authenticated; without it the
 * request's own reading (readRequestBearerCredential) is used. A request is counted once, however
 * many lookups it makes. A HyperLogLog member already added today by this process is not written
 * again, and at most `maxInFlight` writes run at once (past it a write is dropped). Never throws and
 * never waits.
 */
export function createPersonalKeyAuthRecorder(deps: PersonalKeyAuthDeps) {
  const counted = new WeakSet<object>();
  const daySeen = createDaySeen(deps.seenCapacity ?? PERSONAL_KEY_QUERY_SEEN_CAPACITY);
  const maxInFlight = deps.maxInFlight ?? PERSONAL_KEY_QUERY_MAX_IN_FLIGHT;
  let inFlight = 0;

  const add = (day: string, key: string, member: string, id: string) => {
    if (inFlight >= maxInFlight) return;
    if (!daySeen.claim(day, id)) return;
    inFlight++;
    void deps
      .addToDay(key, member, PERSONAL_KEY_QUERY_TTL_SECONDS)
      .catch(() => false)
      .then((landed) => {
        if (!landed) daySeen.release(day, id);
      })
      .finally(() => {
        inFlight--;
      });
  };

  return (
    req: unknown,
    who: { userId: number; apiKeyId: number },
    credential?: RequestBearerCredential
  ): void => {
    try {
      if (!deps.enabled()) return;
      if (typeof req === 'object' && req !== null) {
        if (counted.has(req)) return;
        counted.add(req);
      }
      const r = (req ?? {}) as RequestLike;
      const cred =
        credential ??
        readRequestBearerCredential({
          headers: { authorization: header(r, 'authorization') },
          url: r.url,
        });
      const labels = personalKeyAuthLabels(r, cred);
      deps.count(labels);
      if (labels.transport !== 'query') return;
      const nowMs = deps.now();
      const day = personalKeyQueryDay(nowMs);
      const { keys, users } = personalKeyQueryKeys(nowMs);
      add(day, keys, String(who.apiKeyId), `k:${who.apiKeyId}`);
      add(day, users, String(who.userId), `u:${who.userId}`);
    } catch (error) {
      reportClientSignalError('personal-key-auth-metrics', error);
    }
  };
}

const PERSONAL_KEY_AUTH_GUARD_FN = 'personalKeyAuthMetrics';

export const recordPersonalKeyAuth = createPersonalKeyAuthRecorder({
  enabled: createCachedFlagGate(
    readFliptSwitch(() => FLIPT_FEATURE_FLAGS.PERSONAL_KEY_AUTH_METRICS)
  ),
  count: (labels) => personalKeyAuthCounter.inc(labels),
  // A best-effort write: a failure is counted and swallowed by the guard. One key per MULTI: the two
  // days' keys can sit on different cluster slots.
  addToDay: (key, member, ttlSeconds) =>
    clusterCacheGuard.writeBestEffort(
      PERSONAL_KEY_AUTH_GUARD_FN,
      () => redis.multi().pfAdd(key, member).expire(key, ttlSeconds).exec(),
      { deadlineMs: CLUSTER_CALL_DEADLINE_MS }
    ),
  now: Date.now,
});
