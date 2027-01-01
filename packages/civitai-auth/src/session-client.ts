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
 * impersonation session whose revocation read failed — the session is kept, this request is refused.
 * `invalid`: everything else,
 * including a token the verifier rejects because the hub's signing keys could not be fetched.
 */
export type SessionResolution =
  | { user: SessionUser }
  | { user: null; reason: 'invalid' | 'unavailable' | 'unconfirmed' };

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
   * Called when a cached record's id is not the requested id. The record is read as a miss. `moderator` is
   * whether that record is a moderator's. Best-effort, like the leg callbacks.
   */
  onIdMismatch?: (info: { source: 'cache'; moderator: boolean }) => void;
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
  const inflightById = new Map<number, Promise<SessionUser | null>>();

  // Shared-cache read for `session:data2:{userId}`, fail-open (a blip falls through to the hub fetch). The
  // `clearedAt` tombstone + non-object guard mirror the token path. Returns undefined on miss/blip/timeout, and
  // for a record whose id is not `userId`: the hub replaces such an entry when it is asked for that user.
  // Bounded because a disconnected redis client queues the command instead of rejecting, so a dead cache would
  // otherwise hang every authenticated request.
  async function readCachedUser(userId: number): Promise<SessionUser | null | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const read = getCacheRedis().packed.get<SessionUser>(sessionCacheKey(userId));
      const deadline = new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, CACHE_READ_TIMEOUT_MS, undefined);
      });
      const cached = await Promise.race([read, deadline]);
      if (!cached || typeof cached !== 'object' || 'clearedAt' in cached) return undefined;
      if (isSessionUserFor(cached, userId)) return cached;
      safeInvoke(config.onIdMismatch, { source: 'cache', moderator: cached.isModerator === true });
      return undefined;
    } catch {
      return undefined;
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
    if (cached) return refuseForCaller({ user: cached }, claims);

    // 2. Single-flight the miss → hub identity fetch. The fetch target is the token's issuer, but ONLY after
    // it's validated against a CONFIGURED trusted hub origin (AUTH_JWT_ISSUER / the AUTH_JWKS_URI origin) — see
    // trustedHubBase. Without this the bearer token would be sent to whatever origin `iss` names, and a spoke
    // that doesn't pin `issuer` in its verifier (jose only checks `iss` when issuer is set) wouldn't catch a
    // mismatched issuer. Mismatch / unconfigured → `invalid` (fail closed), no fetch.
    const existing = inflight.get(userId);
    if (existing) return refuseForCaller(await existing, claims);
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
        safeInvoke(config.onIdentityLeg, user ? 'hit' : 'miss', elapsed(start));
        return user ? { user } : INVALID;
      } catch (err) {
        // hub unreachable / aborted — no user, but the session itself may be valid. A fetch aborted by the
        // AbortSignal.timeout throws a TimeoutError (name === 'TimeoutError').
        safeInvoke(config.onIdentityLeg, isTimeoutError(err) ? 'timeout' : 'error', elapsed(start));
        return { user: null, reason: 'unavailable' };
      }
    })().finally(() => inflight.delete(userId));
    inflight.set(userId, p);
    return refuseForCaller(await p, claims);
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
  async function getSessionUserById(userId: number): Promise<SessionUser | null> {
    if (!Number.isFinite(userId)) return null;
    const cached = await readCachedUser(userId);
    if (cached) return cached;

    const existing = inflightById.get(userId);
    if (existing) return existing;
    const p = (async () => {
      const internal = loadAuthEnv().AUTH_INTERNAL_TOKEN; // by-userId read is service-authed (no user token)
      if (!internal) return null;
      const start = now();
      try {
        const res = await hubFetch(`/api/auth/identity?userId=${userId}`, {
          headers: { authorization: `Bearer ${internal}` },
        });
        if (!res.ok) {
          // 401 (bad secret) / 404 (no such user) / 5xx → treat as unauthenticated
          safeInvoke(config.onIdentityByIdLeg, 'miss', elapsed(start));
          return null;
        }
        const user = (await res.json()) as SessionUser;
        safeInvoke(config.onIdentityByIdLeg, 'hit', elapsed(start));
        return user;
      } catch (err) {
        // hub unreachable / aborted (bounded by hubFetch's AbortSignal.timeout) / not configured
        safeInvoke(
          config.onIdentityByIdLeg,
          isTimeoutError(err) ? 'timeout' : 'error',
          elapsed(start)
        );
        return null;
      }
    })().finally(() => inflightById.delete(userId));
    inflightById.set(userId, p);
    return p;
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
    return ((await res.json()) ?? null) as SessionUser | null;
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
    invalidate: (userId) => postInvalidate(userId, false).then(() => undefined),
    refresh: (userId) => postInvalidate(userId, true),
    invalidateAll,
  };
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

/** Read source: GET `{base}/api/auth/identity` with the session token as a Bearer, bounded by a timeout. */
async function fetchIdentity(baseUrl: string, token: string): Promise<SessionUser | null> {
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
  if (!res.ok) throw new Error(`[@civitai/auth] identity fetch failed: ${res.status}`);
  return (await res.json()) as SessionUser;
}
