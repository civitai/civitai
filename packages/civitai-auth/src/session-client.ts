import { createAuthVerifier, type AuthVerifier, type AuthVerifierConfig } from './verify';
import { loadAuthEnv } from './env';
import { hubFetch } from './hub';
import { getCacheRedis, sessionCacheKey } from './redis';
import { now, elapsed, isTimeoutError, safeInvoke } from './timing';
import type { SessionUser, SessionClaims } from './types';
import { refusesMemorializedSession } from './memorialized';
import { isSessionUserFor } from './session-user-check';
import type { ElevatedRevocationVerdict } from './revocation-check';

// SESSION CLIENT — the consumer-side interface to the auth hub's session-user data (thin-session model;
// docs/thin-session-token-design.md, "LOCKED ARCHITECTURE"). One zero-config builder for every session op a
// consumer app performs:
//   - READ:  getSessionUser(token) — verify → shared redis cache → on miss, GET {iss}/api/auth/identity.
//   - WRITE: invalidate(userId) / refresh(userId) — POST the hub to bust (and optionally re-produce).
//
// There is ONE producer of session data (the hub), so reads never compute and writes never touch the DB —
// both route through the hub. ZERO CONFIG: the verifier, cache, hub URL, and service secret all come from
// env / the verified token's `iss`; nothing is injectable, so a consumer can't repoint anything.

/**
 * Why a token did not resolve to a user. `unavailable`: the hub identity fetch failed (timeout, network,
 * non-ok other than 401/404, unparseable body) — the session may be fine. `unconfirmed`: a moderator or
 * impersonation session whose revocation read failed, or a user record that is not the requested user's —
 * the session is kept, this request is refused.
 * `invalid`: everything else,
 * including a token the verifier rejects because the hub's signing keys could not be fetched.
 */
export type SessionResolution =
  | { user: SessionUser }
  | { user: null; reason: 'invalid' | 'unavailable' | 'unconfirmed' };

/**
 * Why a user id did not resolve to a user. `none`: the hub answered 404, the id is not a number, or no
 * AUTH_INTERNAL_TOKEN is set. `unconfirmed`: the record the hub returned is not this user's. `unavailable`:
 * any other failure to get an answer. Only `none` says there is no such user.
 */
export type SessionUserByIdResolution =
  | { user: SessionUser }
  | { user: null; reason: 'none' | 'unconfirmed' | 'unavailable' };

export interface SessionIdMismatch {
  /** Where the record came from: the shared cache or a hub response. */
  source: 'cache' | 'hub';
  /** Whether the record that came back is a moderator's. */
  moderator: boolean;
}

export interface SessionClient {
  /**
   * Verify → shared-cache read → on miss fetch the hub identity endpoint. Null if no valid session.
   *
   * Date caveat: cache HITS return real `Date`s (the hub producer writes them via packed/msgpack); the rare
   * cold-miss path returns date fields as ISO strings (HTTP JSON). Coerce dates rather than assume `Date`.
   */
  getSessionUser(token: string): Promise<SessionUser | null>;
  /** getSessionUser, plus why a failure failed: `invalid` (no valid session) vs `unavailable` (hub fetch failed). */
  resolveSessionUser(token: string): Promise<SessionResolution>;
  /**
   * Read-through resolve BY userId (no token) — for consumer paths that start from a userId rather than a
   * verifiable session token: API-key/bearer auth. Same shared-cache read +
   * per-pod single-flight as getSessionUser(token), but the hub fetch is the INTERNAL-authed read-through
   * identity endpoint (`GET /api/auth/identity?userId=`, gated by AUTH_INTERNAL_TOKEN), since there's no token
   * to present. Null when there's no such user, the secret is unset, or the hub is unreachable. This is a READ
   * (getOrProduce) — use refresh(userId) to force a recompute/bust.
   */
  getSessionUserById(userId: number): Promise<SessionUser | null>;
  /** getSessionUserById, plus whether a null means "no such user" or "could not tell". */
  resolveSessionUserById(userId: number): Promise<SessionUserByIdResolution>;
  /** Bust the user's cached session — the next read re-produces (lazy). */
  invalidate(userId: number): Promise<void>;
  /** Bust AND re-produce now (eager); returns the fresh user, or null if there's no such user. */
  refresh(userId: number): Promise<SessionUser | null>;
  /**
   * Mass invalidation (logout everyone): set the global token-revocation cutoff (now) through the hub (which
   * owns the SESSION.ALL marker) — revokes every token signed before this call. Does NOT wipe the shared
   * session:data2 cache (its 4h TTL bounds data staleness; a cluster-wide wipe isn't worth the cost).
   * Service-authed (AUTH_INTERNAL_TOKEN). Throws on a non-ok hub response.
   */
  invalidateAll(): Promise<void>;
}

export interface SessionClientConfig {
  /**
   * Injected revocation check (e.g. the shared redis TOKEN_STATE marker). Without it the read path verifies
   * signature + expiry ONLY — a logged-out / banned token would still resolve on a `session:data2` cache hit,
   * because the rich user is read from cache, not re-derived. Wiring it makes `getSessionUser` reject a revoked
   * token before the cache read. Fail-open inside for ordinary sessions (a redis blip must not log everyone
   * out); a moderator or impersonation session whose read failed is refused (`confirmElevatedRevocation`).
   */
  isRevoked?: (claims: SessionClaims) => Promise<boolean> | boolean;
  /**
   * Asked once the user is resolved, for a moderator or an impersonation token only: `unavailable` resolves the
   * request as `unconfirmed` (the session is kept). Wire `isRevoked.confirmElevated`
   * from `createRevocationCheck` alongside `isRevoked`.
   */
  confirmElevatedRevocation?: (claims: SessionClaims) => Promise<ElevatedRevocationVerdict>;
  /**
   * Optional instrumentation for the identity read-through leg — the app→hub `fetchIdentity` hop that this
   * SPOF fix routes in-cluster. Called once per hub fetch with the outcome and its wall-clock duration so the
   * CALLING app can emit metrics (the hub can't see this hop — a stalled app→CF→hub hairpin is invisible to
   * the hub's own metrics). Kept as an INJECTED callback so the package stays infra-dep-free (no prom-client):
   * the app wires it to its registry. Must never throw / must be cheap (it runs on the authed hot path).
   */
  onIdentityLeg?: (outcome: 'hit' | 'miss' | 'timeout' | 'error', durationSeconds: number) => void;
  /**
   * Optional instrumentation for the JWKS verify leg used by THIS client's hot-path verifier (getSessionUser
   * verifies inline). Forwarded straight to the internal `createAuthVerifier` — see AuthVerifierConfig.onJwksLeg.
   */
  onJwksLeg?: (outcome: 'hit' | 'timeout', durationSeconds: number) => void;
  /**
   * Optional instrumentation for the BY-USERID read-through hub hop (getSessionUserById) — the hot read for
   * API-key / OAuth auth. Same shape as onIdentityLeg. `miss` = the hub reported no user
   * (401/404/5xx). Now routed in-cluster + bounded like the token identity leg.
   */
  onIdentityByIdLeg?: (
    outcome: 'hit' | 'miss' | 'timeout' | 'error',
    durationSeconds: number
  ) => void;
  /**
   * Optional instrumentation for the hub WRITE hops (invalidate / refresh / invalidateAll). `hit` = the write
   * completed (2xx); `timeout` = the bounded hub fetch aborted; `error` = a non-ok status or network error
   * (the write still throws, per its contract — the callback is fire-and-forget observability only).
   */
  onHubWriteLeg?: (outcome: 'hit' | 'timeout' | 'error', durationSeconds: number) => void;
  /**
   * Called when a record's id is not the requested id. Without it, one log line is written instead.
   * Best-effort, like the leg callbacks.
   */
  onIdMismatch?: (info: SessionIdMismatch) => void;
  /** See AuthVerifierConfig.verifiedTokenCache. */
  verifiedTokenCache?: AuthVerifierConfig['verifiedTokenCache'];
}

export function createSessionClient(config: SessionClientConfig = {}): SessionClient {
  // Lazy env-built verifier (jose only instantiated on first read, never at import). The verifier applies the
  // injected `isRevoked` after signature/expiry, so revocation is enforced on the cache-hit read path too.
  let _verifier: AuthVerifier | undefined;
  const verify = (token: string) =>
    (_verifier ??= createAuthVerifier({
      isRevoked: config.isRevoked,
      onJwksLeg: config.onJwksLeg,
      verifiedTokenCache: config.verifiedTokenCache,
    })).verifyToken(token);

  // Per-pod single-flight: collapse concurrent read-misses for the same user into ONE hub fetch, so a cache
  // bust / cold cache doesn't fan out into N identical HTTP hops to the hub (stampede protection). One map per
  // read path (token vs userId) — they hit the same shared cache key but are keyed/fetched differently.
  const inflight = new Map<number, Promise<SessionResolution>>();
  const inflightById = new Map<number, Promise<SessionUserByIdResolution>>();
  // User id -> when the hub may be asked for that user again. Every entry lasts equally long, so insertion order
  // is expiry order and the first key is the one to drop.
  const pausedById = new Map<number, number>();

  function pauseById(userId: number) {
    if (!sessionOutage503Enabled()) return;
    pausedById.delete(userId);
    if (pausedById.size >= MAX_PAUSED_USERS) pausedById.delete(pausedById.keys().next().value!);
    pausedById.set(userId, now() + BY_ID_PAUSE_MS);
  }

  function isPausedById(userId: number): boolean {
    const until = pausedById.get(userId);
    if (until === undefined) return false;
    if (now() < until) return true;
    pausedById.delete(userId);
    return false;
  }

  const onIdMismatch = config.onIdMismatch ?? logIdMismatch;

  /** Whether `user` may be used for `userId`; counts it when its id is another one. */
  function acceptUser(user: SessionUser, userId: number, source: SessionIdMismatch['source']) {
    if (isSessionUserFor(user, userId)) return true;
    safeInvoke(onIdMismatch, { source, moderator: user.isModerator === true });
    return !sessionIdCheckEnforced();
  }

  // Shared-cache read for `session:data2:{userId}`, fail-open (a blip falls through to the hub fetch). The
  // `clearedAt` tombstone + non-object guard mirror the token path. `user` is undefined on miss/blip/timeout, and
  // for a record that is not `userId`'s (`mismatch`): the hub replaces such an entry when it is asked for that user.
  // Bounded because a disconnected redis client queues the command instead of rejecting, so a dead cache would
  // otherwise hang every authenticated request.
  async function readCachedUser(
    userId: number
  ): Promise<{ user?: SessionUser; mismatch: boolean }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = getCacheRedis().packed.get<SessionUser>(sessionCacheKey(userId));
      const deadline = new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, CACHE_READ_TIMEOUT_MS, undefined);
      });
      const cached = await Promise.race([read, deadline]);
      if (!cached || typeof cached !== 'object' || 'clearedAt' in cached)
        return { mismatch: false };
      return acceptUser(cached, userId, 'cache')
        ? { user: cached, mismatch: false }
        : { mismatch: true };
    } catch {
      return { mismatch: false };
    } finally {
      clearTimeout(timer);
    }
  }

  const INVALID: SessionResolution = Object.freeze({ user: null, reason: 'invalid' } as const);
  const UNCONFIRMED: SessionResolution = Object.freeze({
    user: null,
    reason: 'unconfirmed',
  } as const);

  async function resolveSessionUser(token: string): Promise<SessionResolution> {
    const claims = await verify(token);
    if (!claims) return INVALID;
    const userId = Number(claims.sub);
    if (!Number.isFinite(userId)) return INVALID;

    // 1. Shared-cache read — fail-open: a cache blip falls through to the hub fetch rather than throwing.
    const cached = await readCachedUser(userId);
    if (cached.user) return refuseForCaller({ user: cached.user }, claims);
    // Per caller, not in the shared fetch: only a caller that read another user's record knows its own answer
    // is in doubt when the hub then fails.
    const finish = (res: SessionResolution) =>
      cached.mismatch && !res.user && res.reason === 'unavailable'
        ? UNCONFIRMED
        : refuseForCaller(res, claims);

    // 2. Single-flight the miss → hub identity fetch. The fetch target is the token's issuer, but ONLY after
    // it's validated against a CONFIGURED trusted hub origin (AUTH_JWT_ISSUER / the AUTH_JWKS_URI origin) — see
    // trustedHubBase. Without this the bearer token would be sent to whatever origin `iss` names, and a spoke
    // that doesn't pin `issuer` in its verifier (jose only checks `iss` when issuer is set) wouldn't catch a
    // mismatched issuer. Mismatch / unconfigured → `invalid` (fail closed), no fetch.
    const existing = inflight.get(userId);
    if (existing) return finish(await existing);
    // VALIDATE the token's issuer against the configured trusted origin(s) — unchanged. This is the anti-spoof
    // guard: the bearer only leaves for an origin the operator configured, never one an attacker's `iss` names.
    const baseUrl = trustedHubBase(claims.iss);
    // DECOUPLE the fetch target from the validation target: the issuer is validated above (public origin), but
    // the actual identity hop is routed to AUTH_HUB_INTERNAL_URL (the in-cluster hub svc) when set — so the
    // authed hot path stops hairpinning out through the public edge (CF → Traefik → back to the same cluster),
    // the SPOF a transient CF-edge blip turned into a fleet-wide auth stall. Falls back to the public iss base
    // when the override is unset (backward-compatible default). The bearer now travels over in-cluster http
    // (no public edge) — acceptable, and the trustedHubBase(iss) check still gates whether we fetch at all.
    const fetchBase = baseUrl ? loadAuthEnv().AUTH_HUB_INTERNAL_URL ?? baseUrl : null;
    const p = (async (): Promise<SessionResolution> => {
      if (!fetchBase) return INVALID; // no trusted issuer to resolve against
      const start = now();
      try {
        const user = await fetchIdentity(fetchBase, token);
        // safeInvoke: a throwing metric callback here must NOT flip a valid session to null via the catch.
        safeInvoke(
          config.onIdentityLeg,
          user === 'unconfirmed' ? 'error' : user ? 'hit' : 'miss',
          elapsed(start)
        );
        if (user === 'unconfirmed') return UNCONFIRMED;
        if (!user) return INVALID;
        return acceptUser(user, userId, 'hub') ? { user } : UNCONFIRMED;
      } catch (err) {
        // hub unreachable / aborted — no user, but the session itself may be valid. A fetch aborted by the
        // AbortSignal.timeout throws a TimeoutError (name === 'TimeoutError').
        safeInvoke(config.onIdentityLeg, isTimeoutError(err) ? 'timeout' : 'error', elapsed(start));
        return { user: null, reason: 'unavailable' };
      }
    })().finally(() => inflight.delete(userId));
    inflight.set(userId, p);
    return finish(await p);
  }

  // Applied per caller, after the single-flight: callers sharing one fetch may differ in impersonation.
  async function refuseForCaller(
    res: SessionResolution,
    claims: SessionClaims
  ): Promise<SessionResolution> {
    if (!res.user) return res;
    if (refusesMemorializedSession(res.user, claims)) return INVALID;
    const elevated = claims.impersonatedBy != null || res.user.isModerator === true;
    if (!elevated || !config.confirmElevatedRevocation) return res;
    return (await config.confirmElevatedRevocation(claims)) === 'unavailable' ? UNCONFIRMED : res;
  }

  async function getSessionUser(token: string): Promise<SessionUser | null> {
    return (await resolveSessionUser(token)).user;
  }

  // READ-THROUGH by userId — for consumer paths with no session token (API-key/bearer auth).
  // Shared-cache read → single-flight the miss to the INTERNAL-authed GET identity?userId= (read-through, NOT
  // a bust — refresh() is the bust path). Routed in-cluster + bounded by hubFetch (AUTH_HUB_INTERNAL_URL) —
  // this is the hot read for EVERY API-key / OAuth request, so it's the same hairpin SPOF as the token path.
  async function resolveSessionUserById(userId: number): Promise<SessionUserByIdResolution> {
    if (!Number.isFinite(userId)) return { user: null, reason: 'none' };
    const cached = await readCachedUser(userId);
    if (cached.user) return { user: cached.user };

    const existing = inflightById.get(userId);
    if (existing) return existing;
    if (isPausedById(userId)) return { user: null, reason: 'unavailable' };
    const p = (async (): Promise<SessionUserByIdResolution> => {
      const internal = loadAuthEnv().AUTH_INTERNAL_TOKEN; // by-userId read is service-authed (no user token)
      if (!internal) return { user: null, reason: 'none' };
      const start = now();
      try {
        const res = await hubFetch(`/api/auth/identity?userId=${userId}`, {
          headers: { authorization: `Bearer ${internal}` },
        });
        if (!res.ok) {
          safeInvoke(config.onIdentityByIdLeg, 'miss', elapsed(start));
          return { user: null, reason: res.status === 404 ? 'none' : 'unavailable' };
        }
        const user = (await res.json()) as SessionUser | null;
        safeInvoke(config.onIdentityByIdLeg, 'hit', elapsed(start));
        if (!user || typeof user !== 'object') return { user: null, reason: 'unavailable' };
        return acceptUser(user, userId, 'hub') ? { user } : { user: null, reason: 'unconfirmed' };
      } catch (err) {
        // hub unreachable / aborted (bounded by hubFetch's AbortSignal.timeout) / not configured
        safeInvoke(
          config.onIdentityByIdLeg,
          isTimeoutError(err) ? 'timeout' : 'error',
          elapsed(start)
        );
        return { user: null, reason: 'unavailable' };
      }
    })()
      .then((res) => {
        if (!res.user && res.reason === 'unavailable') pauseById(userId);
        return res;
      })
      .finally(() => inflightById.delete(userId));
    inflightById.set(userId, p);
    return p;
  }

  async function getSessionUserById(userId: number): Promise<SessionUser | null> {
    return (await resolveSessionUserById(userId)).user;
  }

  // WRITE: POST the hub's /api/auth/identity (service-authed) to bust (and optionally re-produce). Targets
  // an arbitrary userId, so it's authed by AUTH_INTERNAL_TOKEN — not a user session token.
  async function postInvalidate(userId: number, reproduce: boolean): Promise<SessionUser | null> {
    const token = loadAuthEnv().AUTH_INTERNAL_TOKEN; // shared service secret
    if (!token)
      throw new Error('[@civitai/auth] createSessionClient: AUTH_INTERNAL_TOKEN is not set');

    const start = now();
    let res: Response;
    try {
      res = await hubFetch('/api/auth/identity', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ userId, refresh: reproduce }), // `refresh` is the hub's wire field
      });
    } catch (err) {
      safeInvoke(config.onHubWriteLeg, isTimeoutError(err) ? 'timeout' : 'error', elapsed(start));
      throw err; // write contract unchanged — the caller sees the (now-bounded) failure
    }
    if (!res.ok) {
      safeInvoke(config.onHubWriteLeg, 'error', elapsed(start));
      throw new Error(`[@civitai/auth] session invalidate failed: ${res.status}`);
    }
    safeInvoke(config.onHubWriteLeg, 'hit', elapsed(start));
    if (!reproduce) return null;
    const user = ((await res.json()) ?? null) as SessionUser | null;
    if (user && !acceptUser(user, userId, 'hub'))
      throw new Error('[@civitai/auth] session refresh returned a record for another id');
    return user;
  }

  // WRITE: mass invalidation. POST the hub with `scope: 'all'` — the hub sets the global token-revocation
  // cutoff (it owns the SESSION.ALL marker). Service-authed, like postInvalidate.
  async function invalidateAll(): Promise<void> {
    const token = loadAuthEnv().AUTH_INTERNAL_TOKEN;
    if (!token)
      throw new Error('[@civitai/auth] createSessionClient: AUTH_INTERNAL_TOKEN is not set');
    const start = now();
    let res: Response;
    try {
      res = await hubFetch('/api/auth/identity', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'all' }),
      });
    } catch (err) {
      safeInvoke(config.onHubWriteLeg, isTimeoutError(err) ? 'timeout' : 'error', elapsed(start));
      throw err;
    }
    if (!res.ok) {
      safeInvoke(config.onHubWriteLeg, 'error', elapsed(start));
      throw new Error(`[@civitai/auth] session invalidateAll failed: ${res.status}`);
    }
    safeInvoke(config.onHubWriteLeg, 'hit', elapsed(start));
  }

  return {
    getSessionUser,
    resolveSessionUser,
    getSessionUserById,
    resolveSessionUserById,
    invalidate: (userId) => postInvalidate(userId, false).then(() => undefined),
    refresh: (userId) => postInvalidate(userId, true),
    invalidateAll,
  };
}

/**
 * False while AUTH_SESSION_ID_CHECK is `count`: a record or cache entry stored for another id is then only
 * counted, and used as if it matched.
 */
export function sessionIdCheckEnforced(): boolean {
  return loadAuthEnv().AUTH_SESSION_ID_CHECK !== 'count';
}

/** Whether a user that could not be read is answered with a retryable 503 (AUTH_SESSION_OUTAGE_503=true). */
export function sessionOutage503Enabled(): boolean {
  return loadAuthEnv().AUTH_SESSION_OUTAGE_503 === 'true';
}

function logIdMismatch({ source, moderator }: SessionIdMismatch): void {
  console.warn(JSON.stringify({ type: 'warning', name: 'session-id-mismatch', source, moderator }));
}

/**
 * Validate a token's `iss` against the spoke's CONFIGURED trusted hub origin(s) before it's used as an
 * identity-fetch base, so the session token (sent as a Bearer) can only ever go to a host the operator
 * configured — never an arbitrary origin named by the token. The trusted set is the origin of AUTH_JWT_ISSUER
 * and/or AUTH_JWKS_URI (the JWKS endpoint a verify-only spoke configures even when it doesn't set the issuer).
 * Returns the normalized base (trailing slashes stripped) when `iss`'s origin matches, else null (fail closed).
 */
function trustedHubBase(iss: string | undefined): string | null {
  if (!iss) return null;
  let issOrigin: string;
  try {
    issOrigin = new URL(iss).origin;
  } catch {
    return null;
  }
  const env = loadAuthEnv();
  const trusted = new Set<string>();
  for (const v of [env.AUTH_JWT_ISSUER, env.AUTH_JWKS_URI]) {
    if (!v) continue;
    try {
      trusted.add(new URL(v).origin);
    } catch {
      /* ignore an unparseable env value */
    }
  }
  if (!trusted.has(issOrigin)) return null;
  return iss.replace(/\/+$/, '');
}

// Bound the identity read so even an in-cluster hiccup fails fast (→ `unavailable`) rather
// than stalling the authed request. Defense-in-depth on top of the internal routing: the fetch never had a
// timeout before, so a half-open connection could park the whole request until OS TCP keepalive (~min).
const IDENTITY_FETCH_TIMEOUT_MS = 1500;
// Session-cache read deadline: a hit is sub-millisecond, so this only trips when the cache is unreachable.
const CACHE_READ_TIMEOUT_MS = 400;
// After a failed by-id read, how long that user is answered `unavailable` without asking the hub, so a caller
// retrying the 503 does not add load to a struggling hub. The shared cache is still read.
const BY_ID_PAUSE_MS = 2_000;
const MAX_PAUSED_USERS = 10_000;

/** Sent by the hub with a 503 when it could not confirm the user (apps/auth session-user-check.ts). */
const SESSION_UNCONFIRMED_HEADER = 'x-session-unconfirmed';

/** Read source: GET `{base}/api/auth/identity` with the session token as a Bearer, bounded by a timeout. */
async function fetchIdentity(
  baseUrl: string,
  token: string
): Promise<SessionUser | 'unconfirmed' | null> {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/auth/identity`;
  // AbortSignal.timeout throws a DOMException `TimeoutError` on expiry — surfaced to the caller's catch, which
  // records the 'timeout' outcome and resolves `unavailable` (we never throw a new error shape upward). No
  // Host header is needed: the hub's identity handler authenticates by the bearer token / AUTH_INTERNAL_TOKEN
  // and does NOT gate on the Host header (apps/auth .../identity/+server.ts).
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(IDENTITY_FETCH_TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 404) return null; // not authenticated / no such user
  if (res.status === 503 && res.headers.get(SESSION_UNCONFIRMED_HEADER) === '1')
    return 'unconfirmed';
  if (!res.ok) throw new Error(`[@civitai/auth] identity fetch failed: ${res.status}`);
  return (await res.json()) as SessionUser;
}
