import { isIP } from 'node:net';
import { env } from '~/env/server';
import { FLIPT_FEATURE_FLAGS, getFliptVariantDetailSync } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import {
  apiKeyAuthFailureCounter,
  apiKeyAuthThrottleDecisionCounter,
} from '~/server/prom/api-key-client-signals.metrics';
import { redis, REDIS_KEYS, type RedisKeyTemplateCache } from '~/server/redis/client';
import { boundedClusterCall, takeClusterWindowCount } from '~/server/utils/cluster-window-count';
import { getEdgeAttestedClientIp } from '~/server/utils/client-ip';
import { isServiceBearerToken } from '~/server/utils/webhook-token';
import { getSessionFromBearerToken, type BearerTokenOptions } from './bearer-token';
import { reportClientSignalError } from './client-address-window';
import { readRequestBearerCredential } from './request-bearer-token';
import { isAuthenticatedParityReplay } from './feed-go-parity-replay-auth';

/**
 * Throttles repeated failed API-key authentication (credential stuffing, key guessing) per client.
 *
 * A FAILURE is a request presenting an API key that the bearer lookup matched to no live key
 * (`BearerTokenOptions.onKeyMiss`). A session cookie, a request with no credential, a key that
 * matched and was refused for another reason (scope, a banned user), and tokens the throttle does not
 * treat as API keys (those failing `isThrottledApiKeyCredential`: a JWT, a per-provider token, or
 * exactly a configured shared service token) are never failures, and are never refused by the
 * throttle either.
 *
 * Failures are counted per SOURCE, two of them per request: the client address (`ip`) and its
 * network (`net`: IPv4 /24, IPv6 /48), each in a fixed window of API_KEY_AUTH_FAILURE_WINDOW_SECONDS.
 * The address is `getEdgeAttestedClientIp`, never a value the caller could have written itself and
 * never the transport peer (behind a proxy that is the proxy, which would put every caller in one
 * source). A request without one is neither counted nor throttled.
 *
 * A source whose count reaches its threshold (API_KEY_AUTH_FAILURE_IP_THRESHOLD /
 * API_KEY_AUTH_FAILURE_NET_THRESHOLD) enters a cooldown of API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS. The
 * crossing is logged once per source per cooldown. While a source is in cooldown, EVERY request from
 * it that presents an API key is refused, a valid key included: the check runs before the key is
 * looked up, so a throttled source learns nothing about which keys are live.
 *
 * Mode is the `api-key-auth-throttle` flag:
 *   - off (default; any variant but the two below): nothing is counted and no Redis call is made.
 *   - shadow: failures are counted and crossings logged; a request from a throttled source is counted
 *     in `civitai_app_api_key_auth_throttle_total{mode="shadow"}` and served as usual.
 *   - enforce: as shadow, and such a request is refused: 429 with Retry-After where a wrapper renders
 *     it (`refuseThrottledApiKeyRequest`, the tRPC context), and as an unknown key everywhere else
 *     (`authenticateRequestBearer` answers no session without looking the key up).
 *
 * Fail open: a Redis failure, timeout or open breaker is counted and logged by the cluster cache
 * guard, and the request is treated as not throttled. Nothing here stores, logs or labels key
 * material: the Redis keys and the log carry the source only.
 */

export type ApiKeyAuthThrottleMode = 'off' | 'shadow' | 'enforce';
export type ApiKeyAuthThrottleBucket = 'ip' | 'net';
export type ApiKeyAuthThrottleSource = { bucket: ApiKeyAuthThrottleBucket; id: string };
export type ApiKeyAuthRefusal = { bucket: ApiKeyAuthThrottleBucket; retryAfterSeconds: number };

/** The refusal's prose: says nothing about the key, the threshold or the source. */
export const API_KEY_AUTH_THROTTLED_MESSAGE =
  'Too many failed authentication attempts. Try again later.';

/** The cluster cache guard's `fn` for every call this throttle makes. */
const GUARD_FN = 'apiKeyAuthThrottle';
const LOG_NAME = 'api-key-auth-throttle';

/**
 * The flag's mode. Read synchronously from the Flipt client's evaluation cache, as the tRPC caller
 * limit is, since every API-key request asks: no answer (not initialised yet, no match, an error)
 * is off.
 */
function readMode(): ApiKeyAuthThrottleMode {
  try {
    const detail = getFliptVariantDetailSync(FLIPT_FEATURE_FLAGS.API_KEY_AUTH_THROTTLE);
    const variant = detail?.match ? detail.variantKey : null;
    return variant === 'shadow' || variant === 'enforce' ? variant : 'off';
  } catch {
    return 'off';
  }
}

function readLimits() {
  return {
    ip: env.API_KEY_AUTH_FAILURE_IP_THRESHOLD,
    net: env.API_KEY_AUTH_FAILURE_NET_THRESHOLD,
    windowSeconds: env.API_KEY_AUTH_FAILURE_WINDOW_SECONDS,
    cooldownSeconds: env.API_KEY_AUTH_FAILURE_COOLDOWN_SECONDS,
  };
}

/**
 * Whether a bearer token is an API key for this throttle. Per-provider download tokens hold `:` and
 * hub access tokens (JWTs) hold `.`; no API key holds either, so neither can confirm a key.
 */
export function isApiKeyCredential(token: string | null | undefined): token is string {
  return !!token && !token.includes(':') && !token.includes('.');
}

/**
 * Whether the throttle refuses and counts `token` as an API key: `isApiKeyCredential`, and not
 * exactly a configured shared service token (`isServiceBearerToken`). A probe, webhook, job or
 * internal service caller sharing an address with a throttled client is otherwise refused before its
 * wrapper reads its token. Anything not exactly one of those tokens, a near miss included, is still an API key. The one
 * predicate both throttle entry points read (`requestApiKeyAuthRefusal`, `authenticateRequestBearer`).
 */
export function isThrottledApiKeyCredential(token: string | null | undefined): token is string {
  return isApiKeyCredential(token) && !isServiceBearerToken(token);
}

/** The eight 16-bit groups of a canonical (hex-only) IPv6 address, or null. */
function ipv6Groups(ip: string): number[] | null {
  if (ip.includes('.')) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

/**
 * The network an address belongs to for the `net` bucket: `a.b.c.0/24` for IPv4, the first 48 bits
 * (`2001:db8:1::/48`) for IPv6. Null for anything that is not an address.
 */
export function networkOf(ip: string): string | null {
  const family = isIP(ip);
  if (family === 4) return `${ip.split('.').slice(0, 3).join('.')}.0/24`;
  if (family !== 6) return null;
  const groups = ipv6Groups(ip);
  if (!groups) return null;
  return `${groups
    .slice(0, 3)
    .map((g) => g.toString(16))
    .join(':')}::/48`;
}

/** The request's sources, the address first; none when it has no edge-attested address. */
export function throttleSources(req: unknown): ApiKeyAuthThrottleSource[] {
  if (!req || typeof req !== 'object') return [];
  const ip = getEdgeAttestedClientIp(req as Parameters<typeof getEdgeAttestedClientIp>[0]);
  if (!ip) return [];
  const net = networkOf(ip);
  return net
    ? [
        { bucket: 'ip', id: ip },
        { bucket: 'net', id: net },
      ]
    : [{ bucket: 'ip', id: ip }];
}

/**
 * The source's cooldown key and its failure count's key in `window` (failureWindow). Exported for the
 * cross-language test: the Go feed service reads and writes the same keys
 * (apps/feed-go/internal/auth/keythrottle.go; both held to
 * apps/feed-go/testdata/api-key-auth-throttle/cases.json).
 */
export const cooldownKey = ({ bucket, id }: ApiKeyAuthThrottleSource) =>
  `${REDIS_KEYS.CACHES.API_KEY_AUTH_COOLDOWN}:${bucket}:${id}` as RedisKeyTemplateCache;
export const failureKey = ({ bucket, id }: ApiKeyAuthThrottleSource, window: number) =>
  `${REDIS_KEYS.CACHES.API_KEY_AUTH_FAILURES}:${bucket}:${window}:${id}` as RedisKeyTemplateCache;
/** The fixed window `nowMs` falls in, counted from the epoch. */
export const failureWindow = (nowMs: number, windowSeconds: number) =>
  Math.floor(nowMs / (windowSeconds * 1000));

type Decision = { mode: ApiKeyAuthThrottleMode; refusal: ApiKeyAuthRefusal | null };
const OFF: Decision = { mode: 'off', refusal: null };

/** One decision per request: the wrapper gate and the bearer lookup must agree, at one Redis read. */
const decisions = new WeakMap<object, Promise<Decision>>();

async function decide(req: unknown): Promise<Decision> {
  // An authenticated feed-go parity replay (feed-go-parity-replay-auth.ts) is neither gated nor counted:
  // feed-go applies the same failed-key throttle, on the same keys, to the request it served.
  if (isAuthenticatedParityReplay(req)) return OFF;
  const mode = readMode();
  if (mode === 'off') return OFF;
  const sources = throttleSources(req);
  if (sources.length === 0) return { mode, refusal: null };
  let until: (string | null)[];
  try {
    until = await boundedClusterCall(GUARD_FN, () =>
      Promise.all(sources.map((source) => redis.get(cooldownKey(source))))
    );
  } catch (error) {
    reportClientSignalError(LOG_NAME, error);
    return { mode, refusal: null };
  }
  const now = Date.now();
  for (let i = 0; i < sources.length; i++) {
    const endsAt = Number(until?.[i]);
    if (!(endsAt > now)) continue;
    const bucket = sources[i].bucket;
    apiKeyAuthThrottleDecisionCounter.inc({ mode, bucket });
    if (mode !== 'enforce') return { mode, refusal: null };
    return {
      mode,
      refusal: { bucket, retryAfterSeconds: Math.max(1, Math.ceil((endsAt - now) / 1000)) },
    };
  }
  return { mode, refusal: null };
}

/** The request's decision, made once per request. Never rejects. */
function decision(req: unknown): Promise<Decision> {
  if (!req || typeof req !== 'object') return decide(req).catch(() => OFF);
  let pending = decisions.get(req);
  if (!pending) {
    pending = decide(req).catch(() => OFF);
    decisions.set(req, pending);
  }
  return pending;
}

/**
 * Whether this request's API key is refused because its source is throttled (enforce mode only), or
 * null. Never throws.
 */
export async function apiKeyAuthRefusal(req: unknown): Promise<ApiKeyAuthRefusal | null> {
  return (await decision(req)).refusal;
}

/**
 * Count one failed API-key authentication against the request's sources, and start a source's
 * cooldown when its count reaches the threshold. Never throws.
 */
export async function recordApiKeyAuthFailure(req: unknown): Promise<void> {
  try {
    const mode = readMode();
    if (mode === 'off') return;
    const sources = throttleSources(req);
    if (sources.length === 0) return;
    const limits = readLimits();
    const now = Date.now();
    const window = failureWindow(now, limits.windowSeconds);
    await Promise.all(
      sources.map(async (source) => {
        try {
          apiKeyAuthFailureCounter.inc({ bucket: source.bucket });
          const failures = await takeClusterWindowCount(
            GUARD_FN,
            failureKey(source, window),
            limits.windowSeconds
          );
          const threshold = limits[source.bucket];
          if (!(failures >= threshold)) return;
          const endsAt = now + limits.cooldownSeconds * 1000;
          // Set if absent: a source already in cooldown keeps its end, and only the request that
          // starts the cooldown logs it.
          const started = await boundedClusterCall(GUARD_FN, () =>
            redis.set(cooldownKey(source), String(endsAt), {
              NX: true,
              EX: limits.cooldownSeconds,
            })
          );
          if (started === null) return;
          logToAxiom({
            type: 'warning',
            name: LOG_NAME,
            // Under `payload`: the main dataset takes no new top-level fields (no-new-axiom-field.test.ts).
            payload: {
              mode,
              bucket: source.bucket,
              source: source.id,
              failures,
              threshold,
              windowSeconds: limits.windowSeconds,
              cooldownSeconds: limits.cooldownSeconds,
            },
          });
        } catch (error) {
          reportClientSignalError(LOG_NAME, error);
        }
      })
    );
  } catch (error) {
    reportClientSignalError(LOG_NAME, error);
  }
}

/**
 * THE bearer lookup for a caller holding the request: `getSessionFromBearerToken` through the
 * throttle. Every request-bound API-key authentication goes through this
 * (api-key-auth-throttle.ledger.test.ts pins the callers of the lookup underneath), so the throttle
 * sees every failure and refuses every key from a throttled source:
 *   1. A source in cooldown under `enforce` gets no session, and the key is not looked up.
 *   2. Otherwise the key is looked up, and under `shadow` or `enforce` a key that matched no live key
 *      is counted against the source (not awaited). Off, the lookup is called exactly as before.
 */
export async function authenticateRequestBearer(
  req: unknown,
  token: string,
  options?: BearerTokenOptions
) {
  if (isAuthenticatedParityReplay(req)) {
    // A copy of a request already answered (feed-go-parity-replay-auth.ts): the lookup only, with no
    // `lastUsedAt` claim or write, and (decide: OFF) no throttle and no failure count.
    return getSessionFromBearerToken(token, { ...options, skipLastUsedWrite: true });
  }
  if (!isThrottledApiKeyCredential(token)) return lookup(token, options);
  const { mode, refusal } = await decision(req);
  if (refusal) return null;
  if (mode === 'off') return lookup(token, options);
  return getSessionFromBearerToken(token, {
    ...options,
    onKeyMiss: () => void recordApiKeyAuthFailure(req),
  });
}

/** The lookup with the caller's own arguments, none added. */
function lookup(token: string, options?: BearerTokenOptions) {
  return options === undefined
    ? getSessionFromBearerToken(token)
    : getSessionFromBearerToken(token, options);
}

/**
 * The refusal for a request presenting an API key (the Authorization header or `?token=`, as
 * `getServerAuthSession` reads it) from a throttled source, or null. For the wrappers that answer
 * the refusal themselves before any lookup.
 */
export async function requestApiKeyAuthRefusal(req: {
  headers?: Record<string, string | string[] | undefined>;
  url?: string;
}): Promise<ApiKeyAuthRefusal | null> {
  let token: string | undefined;
  try {
    const authorization = req.headers?.authorization;
    token = readRequestBearerCredential({
      headers: { authorization: Array.isArray(authorization) ? authorization[0] : authorization },
      url: req.url,
    }).token;
  } catch {
    return null;
  }
  if (!isThrottledApiKeyCredential(token)) return null;
  return apiKeyAuthRefusal(req);
}
