import { json } from '@sveltejs/kit';
import { escapeHtml } from '@civitai/shared/html-escape';
import { checkRateLimit, isRateLimited } from '$lib/server/auth/rate-limit';
import { getRedis } from '$lib/server/redis';
import { raceTimeout } from './timeout';

// OAuth endpoint rate limits, ported from the main app's src/server/oauth/rate-limit.ts RATE_LIMITS.
// The limiter itself (fixed-window, fail-open) is the hub's SHARED checkRateLimit — we don't fork a
// second implementation, we just carry the per-endpoint limits + identifier policy here:
//   - authorize: per-user   (10/min)
//   - authorize-anon: per-IP (60/min) — a signed-out `prompt=none` request, the one signed-out case that
//                looks the client up (to send login_required back to it). Sized like a NAT of real users.
//   - token:     per-IP     (20/min) — the authorization-code exchange.
//   - token-overflow: per-IP (120/min) — FAILED client-secret checks on a request past `token`. Charged only
//                when the secret does not check out, so an app proving its secret is never held to it; once
//                an IP has used it up, its requests are refused before any secret check.
//   - token-client: per-client, at the limit staff set on that OauthClient (`tokenRateLimit`, admin OAuth
//                Apps page) — for apps Civitai runs, whose pods send every user's code exchange and refresh
//                from one egress IP. Charged only AFTER client auth succeeds (as `introspect` is), so a flood
//                against a guessed id cannot exhaust the real client's budget. Clients without a limit set
//                get the per-IP `token` limit only, as before.
//   - device:    per-IP     (30/min) — RFC 8628 authorization request. Keyed on the CALLER, never on
//                client_id: a device-flow client id is public and identical across every install of an
//                app, so charging it would both cap the whole fleet at one shared budget and let anyone
//                who knows the id exhaust it for everybody.
//   - device-token: per-device_code (20/min) — the poll loop. One device_code IS one sign-in attempt, so
//                this bounds a client polling faster than the interval we handed it without touching any
//                other user. A compliant client polls 60/DEVICE_POLL_INTERVAL = 12/min.
//   - device-token-anon: per-IP (240/min) — the coarse ceiling the per-device_code work is charged behind,
//                since device_code is attacker-supplied until the redis lookup. Sized for ~20 concurrent
//                sign-ins behind one egress IP so a NAT never binds first.
//   - revoke:    per-IP     (20/min)
//   - introspect: per-client (60/min) — server-to-server; one call per Civitai Link pairing. Charged only
//                AFTER client auth succeeds: the id is attacker-supplied until then, so charging it earlier
//                lets anyone who guesses it exhaust the real client's budget and block Link pairing.
//   - introspect-anon: per-IP (120/min) — what the pre-auth work on that endpoint is charged to instead.
//                Sits above the per-client limit so it never binds first for a legitimate caller.
//   - session:   per-IP     (300/min) — first-party BFF exchange. Called SERVER-TO-SERVER by the spoke, and
//                keyed via the cf-first getClientIp: on the PUBLIC path that resolves to the spoke's node egress
//                IP (the original intent — "the spoke's egress IP, not an end user", well above any single spoke
//                pod's real login throughput), and on the INTERNAL path to the END-USER IP the spoke forwards as
//                x-forwarded-for. Falls back to `client:<client_id>` only when no IP resolves (bucket-spreading
//                off the single 'unknown' key, not per-tenant abuse-proofing — client_id is unvalidated here).
//                The limit is a generous gross-abuse ceiling that never throttles legit traffic. Invalid codes
//                already bail cheaply at the redis lookup.
//   - worker-token: per-IP (600/min) — the worker token-exchange grant, in place of `token`. A pool of
//                workers can share one egress IP, each exchanging about every 15 minutes.
//   - worker-device: per-(client, device) (10/min) — charged after client auth, so the device id is
//                bound to an authenticated client before it is used as a key.
//   - introspect-worker: per-client (1200/min) — `introspect` for a caller allowed to see Worker tokens,
//                which checks each worker that registers.
//   - token-exchange: per-client (600/min, or the client's staff-set `tokenRateLimit`) — the user and
//                block token exchanges (one budget per client), charged after client auth. One relay exchanges
//                for many users from one IP, so the per-IP `token` limit never applies to it. A USER exchange
//                is charged only once its subject token resolves (exists, unexpired, exchangeable) and the
//                exchange is allowed (the token's app is listed for the resource, the caller is that app or
//                a relay): a client whose budget is spent is still refused before any lookup, but a refused
//                subject never spends it, so a flood of made-up tokens (or of real tokens minted for an
//                unlisted app) sent through a relay cannot exhaust the relay's budget for every real user.
//   - token-exchange-miss: per-(client, caller IP) (30/min) — user-exchange subject tokens that did NOT
//                resolve, whose app the resource does not list, or that the caller may not exchange. Charged
//                after the lookup, and only on a miss; a miss past the limit is answered 429. A subject the
//                resource accepts never reads it, so a full bucket never refuses a valid token; any bad
//                token sent on a full key is answered 429, whoever sends it. The IP is
//                getClientIp's: a relay that sends the viewer's IP as x-forwarded-for on the internal path
//                gets one bucket per viewer, so a flood from one viewer is refused without refusing the
//                others; with no IP it is one bucket per client.
//   - token-exchange-ip: per-IP (120/min) — FAILED client-secret checks on the user token exchange. A request
//                whose secret checks out is never charged or refused by it. With no resolvable IP the
//                failures share one bucket, never one keyed on the claimed client id.
//   - token-service: per-client (60/min) — service tokens (service-token.ts), charged after client auth. The
//                per-IP `token` limit never applies to it.
//   - introspect-jwt: per-client (1200/min) — introspection of any `at+jwt` (exchanged or service),
//                charged after client auth.
//   - app-token: per-(userId, clientId) (60/min) — internal-only app-block mint; a block refreshes at most
//                once per token TTL, so this only catches a runaway host loop.
//   - runner-grant-*: the recipe runner grant (runner-grant.ts), every one keyed after client auth, so only a
//                holder of the client's secret moves them. Limits in RUNNER_GRANT_LIMITS. `-miss` counts a
//                client's authorization/handle pairs that did not check out: each request reserves a slot
//                before its lookup and gives it back unless it was one, so concurrent requests are counted
//                too. Once full, every grant for that client is refused until the window ends, and unlike
//                every other bucket here it fails CLOSED (no Redis, or an error, refuses). `-client`, `-authorization` and `-user` bound issued
//                tokens per client, per (client, authorization) and per (client, user), and fail open.

/** The recipe runner grant's limits, per 60-second window. */
export const RUNNER_GRANT_LIMITS = {
  /** Authorization/handle pairs that did not check out, per client. */
  missesPerClient: 30,
  /** Tokens per client. */
  tokensPerClient: 600,
  /** Tokens per (client, authorization). */
  tokensPerAuthorization: 10,
  /** Tokens per (client, user). */
  tokensPerUser: 30,
} as const;

const OAUTH_RATE_LIMITS = {
  token: { limit: 20, windowSeconds: 60 },
  'token-overflow': { limit: 120, windowSeconds: 60 },
  device: { limit: 30, windowSeconds: 60 },
  'device-token': { limit: 20, windowSeconds: 60 },
  'device-token-anon': { limit: 240, windowSeconds: 60 },
  authorize: { limit: 10, windowSeconds: 60 },
  'authorize-anon': { limit: 60, windowSeconds: 60 },
  revoke: { limit: 20, windowSeconds: 60 },
  session: { limit: 300, windowSeconds: 60 },
  introspect: { limit: 60, windowSeconds: 60 },
  'introspect-anon': { limit: 120, windowSeconds: 60 },
  'app-token': { limit: 60, windowSeconds: 60 },
  'worker-token': { limit: 600, windowSeconds: 60 },
  'worker-device': { limit: 10, windowSeconds: 60 },
  'introspect-worker': { limit: 1200, windowSeconds: 60 },
  'token-exchange': { limit: 600, windowSeconds: 60 },
  'token-exchange-ip': { limit: 120, windowSeconds: 60 },
  'token-exchange-miss': { limit: 30, windowSeconds: 60 },
  'introspect-jwt': { limit: 1200, windowSeconds: 60 },
  'token-service': { limit: 60, windowSeconds: 60 },
  'runner-grant-miss': { limit: RUNNER_GRANT_LIMITS.missesPerClient, windowSeconds: 60 },
  'runner-grant-client': { limit: RUNNER_GRANT_LIMITS.tokensPerClient, windowSeconds: 60 },
  'runner-grant-authorization': {
    limit: RUNNER_GRANT_LIMITS.tokensPerAuthorization,
    windowSeconds: 60,
  },
  'runner-grant-user': { limit: RUNNER_GRANT_LIMITS.tokensPerUser, windowSeconds: 60 },
} as const;

export type OAuthRateLimitBucket = keyof typeof OAUTH_RATE_LIMITS;

// The only place the auth app writes this status: every 429 goes through rateLimitedResponse, and
// rate-limited-response.test.ts fails on a 429 built anywhere else.
export const RATE_LIMITED_STATUS = 429;

/**
 * A bucket's Retry-After: its static window, not the key's remaining TTL, so callers sharing one bucket
 * (a worker pool behind one IP) spread their retries instead of all returning at the window edge.
 */
export function oauthRetryAfter(bucket: OAuthRateLimitBucket): number {
  return OAUTH_RATE_LIMITS[bucket].windowSeconds;
}

/**
 * The refusing limit a 429 names in its `rateLimit` meta: `oauth.<bucket>`, and `abuse` (these are anti-flood
 * limits; their numbers are never sent). The meta is the main app's `RateLimitMeta`
 * (`src/shared/utils/rate-limit-meta.ts`), so a client reads an auth refusal as it reads the site's.
 */
export type OAuthRateLimitRef = { id: `oauth.${OAuthRateLimitBucket}`; kind: 'abuse' };

export function oauthRateLimitRef(bucket: OAuthRateLimitBucket): OAuthRateLimitRef {
  return { id: `oauth.${bucket}`, kind: 'abuse' };
}

const waitText = (seconds: number) => {
  if (seconds < 60) return seconds === 1 ? '1 second' : `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
};

/**
 * A 429 with `Retry-After` and `retry_after` (whole seconds, at least 1), and in JSON the house `rateLimit`
 * meta (`retryAfterSeconds`, `retryAt`, plus `options.limit`'s `id` and `kind` when the caller names the
 * limit). Pass `request` on a route a browser navigates to: a request that accepts text/html gets a readable
 * page instead of JSON.
 */
export function rateLimitedResponse(
  retryAfter: number,
  headers?: HeadersInit,
  description = 'Too many requests',
  options: { request?: Request; limit?: OAuthRateLimitRef } = {}
): Response {
  const seconds = Math.max(1, Math.ceil(retryAfter));
  const out = new Headers(headers);
  out.set('Retry-After', String(seconds));
  if (options.request?.headers.get('accept')?.includes('text/html')) {
    out.set('Content-Type', 'text/html; charset=utf-8');
    const text = `${escapeHtml(description)}. Try again in ${waitText(seconds)}.`;
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Too many requests</title><p>${text}</p></html>`,
      { status: RATE_LIMITED_STATUS, headers: out }
    );
  }
  const rateLimit = {
    retryAfterSeconds: seconds,
    retryAt: new Date(Date.now() + seconds * 1000).toISOString(),
    ...options.limit,
  };
  return json(
    { error: 'rate_limited', error_description: description, retry_after: seconds, rateLimit },
    { status: RATE_LIMITED_STATUS, headers: out }
  );
}

/**
 * Check an OAuth endpoint's rate limit for `identifier` (userId for /authorize, IP for /token, /revoke
 * and /device, device_code for the device poll). Returns true if allowed, false if the caller should 429.
 * Fail-open on redis error.
 */
export async function checkOAuthRateLimit(
  bucket: OAuthRateLimitBucket,
  identifier: string | null | undefined
): Promise<boolean> {
  const cfg = OAUTH_RATE_LIMITS[bucket];
  return checkRateLimit(`oauth:${bucket}`, identifier, cfg.limit, cfg.windowSeconds);
}

/**
 * Whether an IP is past the per-IP `token` limit and has used up its `token-overflow` budget of failed
 * secret checks, so the token route checks no more secrets for it (counts nothing).
 */
export async function tokenSecretChecksExhausted(ip: string | null | undefined): Promise<boolean> {
  return (
    (await isRateLimited('oauth:token', ip, OAUTH_RATE_LIMITS.token.limit)) &&
    (await tokenOverflowExhausted(ip))
  );
}

/** Whether an IP has used up its `token-overflow` budget of failed secret checks (counts nothing). */
export async function tokenOverflowExhausted(ip: string | null | undefined): Promise<boolean> {
  return isRateLimited('oauth:token-overflow', ip, OAUTH_RATE_LIMITS['token-overflow'].limit);
}

/** The `token-client` check: a client's own per-minute /oauth/token limit, as set by staff. */
export async function checkClientTokenRateLimit(clientId: string, limit: number): Promise<boolean> {
  // The token route answers this refusal with the `token` window.
  return checkRateLimit(
    'oauth:token-client',
    clientId,
    limit,
    OAUTH_RATE_LIMITS.token.windowSeconds
  );
}

/** The `token-exchange` check: per authenticated client, at its staff-set limit when it has one. */
export async function checkTokenExchangeRateLimit(
  clientId: string,
  clientLimit: number | null
): Promise<boolean> {
  const cfg = OAUTH_RATE_LIMITS['token-exchange'];
  return checkRateLimit(
    'oauth:token-exchange',
    clientId,
    clientLimit ?? cfg.limit,
    cfg.windowSeconds
  );
}

/** Whether a client has already spent its `token-exchange` budget (counts nothing). */
export async function tokenExchangeExhausted(
  clientId: string,
  clientLimit: number | null
): Promise<boolean> {
  return isRateLimited(
    'oauth:token-exchange',
    clientId,
    clientLimit ?? OAUTH_RATE_LIMITS['token-exchange'].limit
  );
}

/** The `token-exchange-miss` key: the client and the caller's IP, never the IP alone. */
function tokenExchangeMissKey(clientId: string, ip: string | null): string {
  return `${clientId}:${ip ?? 'no-ip'}`;
}

/** Count one user-exchange miss against its (client, IP); false once that key is past its limit. */
export async function chargeTokenExchangeMiss(
  clientId: string,
  ip: string | null
): Promise<boolean> {
  return checkOAuthRateLimit('token-exchange-miss', tokenExchangeMissKey(clientId, ip));
}

/** Count one failed client-secret check on the user token exchange; false once the IP is past its limit. */
export async function chargeTokenExchangeFailure(ip: string | null): Promise<boolean> {
  return checkOAuthRateLimit('token-exchange-ip', ip ?? 'no-ip');
}

const RUNNER_MISS_TIMEOUT_MS = 2000;

const runnerMissKey = (clientId: string) => `auth:rate-limit:oauth:runner-grant-miss:${clientId}`;

// INCR, and set the window on the first hit or on a key that lost its expiry. Returns the count.
const RUNNER_MISS_RESERVE_SCRIPT = `local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if count == 1 or ttl == -1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count`;

// Give one reserved slot back: DECR only while the key holds a positive count, so a window that
// expired meanwhile is not restarted below zero or without an expiry.
const RUNNER_MISS_RELEASE_SCRIPT = `local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count > 0 then
  return redis.call('DECR', KEYS[1])
end
return 0`;

type ScriptRedis = {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
};

/**
 * Reserve one slot of the client's `runner-grant-miss` budget before its request is looked up: one
 * atomic increment-and-check, so concurrent requests cannot all pass before any is counted. `ok` holds a
 * slot, which the caller gives back with {@link releaseRunnerGrantMiss} unless the request turns out to
 * be a miss. Fails closed: no Redis, an error or a slow reply is `unavailable`.
 */
export async function reserveRunnerGrantMiss(
  clientId: string
): Promise<'ok' | 'full' | 'unavailable'> {
  const redis = getRedis() as unknown as ScriptRedis | null;
  if (!redis) return 'unavailable';
  try {
    const count = await raceTimeout(
      redis.eval(RUNNER_MISS_RESERVE_SCRIPT, {
        keys: [runnerMissKey(clientId)],
        arguments: [String(OAUTH_RATE_LIMITS['runner-grant-miss'].windowSeconds)],
      }),
      RUNNER_MISS_TIMEOUT_MS,
      'rate limit timed out'
    );
    const n = Number(count);
    if (!Number.isFinite(n)) return 'unavailable';
    return n > OAUTH_RATE_LIMITS['runner-grant-miss'].limit ? 'full' : 'ok';
  } catch {
    return 'unavailable';
  }
}

/** Give back a slot {@link reserveRunnerGrantMiss} reserved for a request that was not a miss. */
export async function releaseRunnerGrantMiss(clientId: string): Promise<void> {
  const redis = getRedis() as unknown as ScriptRedis | null;
  if (!redis) return;
  await raceTimeout(
    redis.eval(RUNNER_MISS_RELEASE_SCRIPT, { keys: [runnerMissKey(clientId)], arguments: [] }),
    RUNNER_MISS_TIMEOUT_MS,
    'rate limit timed out'
  );
}
