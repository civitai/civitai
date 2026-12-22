import { decodeJwt } from 'jose';
import { createSessionClient } from './session-client';
import type { RevocationCheck } from './revocation-check';
import {
  createSessionTokenClient,
  type RefreshFailure,
  type SessionTokenClient,
} from './session-token-client';
import {
  hostDeviceCookieName,
  parseCookieHeader,
  readDeviceId,
  readSessionToken,
  rollSlot,
  sessionCookieMode,
  type CookieRead,
  type CookieSlot,
} from './cookies';
import { spokeAuthorizeUrl, spokeSessionCookies } from './spoke-signin';
import {
  clearFollowRetryCookie,
  FOLLOW_RETRY_COOKIE,
  followRetryCookie,
  followTries,
  MAX_FOLLOW_TRIES,
  pickedCookieName,
  pointerPrincipal,
  ptrSeenCookie,
  ptrSeenCookieName,
  spokeFollowEnabled,
  spokeFollowUrl,
} from './spoke-follow';
import { withoutModeratorPowers } from './impersonated-view';
import type { SessionUser, SessionClaims } from './types';

// SPOKE GUARD — the framework-agnostic request gate every FIRST-PARTY app (Next or SvelteKit) uses to protect
// itself. It operates purely on a Cookie header string and returns a decision, so the per-framework adapter is
// ~5 lines (read the cookie header → call check() → act on the result). Same core, same config, both runtimes.
//
// Resolves the RICH user via createSessionClient (verify → shared cache → hub /api/auth/identity on miss), so
// role checks like `isModerator` work (the thin token carries identity only).
//
// A signed-out page load goes to this app's own /api/auth/authorize in either cookie mode; any other request is
// answered 401 with that URL, since a fetch can't follow a sign-in redirect. Not the hub login: with a live hub
// session and no shared cookie, the hub login returns straight to returnUrl without minting one, and loops.

/**
 * Why a request was sent to sign in. `unavailable`: a session cookie is present but the hub could not resolve
 * it right now — signing in again may not help. `host-cookie`: a valid shared-cookie session on a host-mode
 * page load that needs this host's own cookie.
 */
export type SpokeSignInReason = 'no-session' | 'invalid' | 'unavailable' | 'host-cookie';

export type SpokeGuardResult =
  /** Authenticated and authorized — render the request as `user`, adding `setCookies` to the response. */
  | {
      status: 'ok';
      user: SessionUser;
      setCookies: string[];
      /** The session token that signed the request in, exactly as verified (never a dead cookie in the other slot). */
      sessionToken: string;
    }
  /**
   * The browser has since been signed in to another account on the hub: redirect to `redirect` with `setCookies`
   * (`spokeFollowResponse`), on every path, ahead of any signed-out or optional-auth handling.
   */
  | { status: 'follow'; user: SessionUser; redirect: string; setCookies: string[] }
  /** Sign-in needed (see `reason`) — redirect the browser to `redirect` (it returns to `returnUrl` after). */
  | { status: 'login'; redirect: string; reason: SpokeSignInReason }
  /** Sign-in needed on a non-navigation request — answer 401 (`spokeReauthResponse`). */
  | { status: 'reauth'; authorize: string; reason: SpokeSignInReason }
  /** Authenticated but fails `require` (e.g. not a moderator) — 403. NOT a login redirect: re-login can't help. */
  | { status: 'forbidden'; user: SessionUser }
  /**
   * A moderator or impersonation session whose revocation read failed — answer 503 (`spokeUnavailableResponse`)
   * and keep the cookies. Not a sign-in: the hub would send the browser straight back.
   */
  | { status: 'unavailable' };

export interface SpokeGuardConfig {
  /**
   * Extra authorization beyond "is logged in" — e.g. `(u) => u.isModerator`. Omit to allow any signed-in user.
   * `session.impersonatedBy` is set when the session is an impersonation, whose `user` is the impersonated account.
   */
  require?: (user: SessionUser, session: { impersonatedBy?: number }) => boolean;
  /**
   * Revocation check (`createRevocationCheck`). Required: without it a signed-out or banned session still
   * resolves on a cache hit. Its `confirmElevated`, when present, refuses a moderator or impersonation request
   * whose revocation read failed.
   */
  isRevoked: ((claims: SessionClaims) => boolean | Promise<boolean>) &
    Partial<Pick<RevocationCheck, 'confirmElevated'>>;
  /** Seconds after which a session is rolled (AUTH_SESSION_UPDATE_AGE, default 24h). */
  updateAgeSeconds?: number;
  sessionTokenClient?: Pick<SessionTokenClient, 'refresh'>;
  onRollFailed?: (reason: RefreshFailure) => void;
  /** Called with the cookie slot an authenticated request's session was read from. */
  onSessionSlot?: (slot: CookieSlot) => void;
  /** Reads the device's active pointer (`auth:device-active:{deviceId}` on sys Redis). Omit to never follow. */
  readDevicePointer?: (deviceId: string) => Promise<string | null | undefined>;
}

export interface SpokeGuardCheckOptions {
  /** Whether the request is a page load (`isNavigationRequest`). Default true. */
  navigation?: boolean;
  /** Whether the request may follow the hub to another account (`isFollowableRequest`). Default false. */
  document?: boolean;
}

export interface SpokeGuard {
  /**
   * @param cookieHeader the request's raw `Cookie` header (`''` if absent)
   * @param returnUrl    the absolute URL to come back to after login (the current request URL)
   */
  check(
    cookieHeader: string,
    returnUrl: string,
    opts?: SpokeGuardCheckOptions
  ): Promise<SpokeGuardResult>;
}

/**
 * The impersonator's id on a session token the guard (`resolveSessionUser`) has already verified, as in
 * an ok result's `sessionToken`. Set means the session's user is the impersonated account.
 */
export function impersonatorOf(token: string): number | undefined {
  try {
    const { impersonatedBy } = decodeJwt(token);
    return typeof impersonatedBy === 'number' ? impersonatedBy : undefined;
  } catch {
    return undefined;
  }
}

const POINTER_READ_BUDGET_MS = 100;

function issuedAtMs(token: string): number | undefined {
  try {
    const { iat } = decodeJwt(token);
    return typeof iat === 'number' ? iat * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export function createSpokeGuard(config: SpokeGuardConfig): SpokeGuard {
  if (typeof config?.isRevoked !== 'function') {
    throw new Error(
      '[@civitai/auth] createSpokeGuard requires isRevoked (see createRevocationCheck)'
    );
  }
  const sessions = createSessionClient({
    isRevoked: config.isRevoked,
    confirmElevatedRevocation: config.isRevoked.confirmElevated,
  });
  const updateAgeMs =
    (config.updateAgeSeconds ?? (Number(process.env.AUTH_SESSION_UPDATE_AGE) || 24 * 60 * 60)) *
    1000;
  let tokens = config.sessionTokenClient;
  // Concurrent requests carrying the same aged token share one hub refresh.
  const rolling = new Map<string, Promise<string | undefined>>();

  const signIn = (
    returnUrl: string,
    navigation: boolean,
    reason: SpokeSignInReason
  ): SpokeGuardResult => {
    const authorize = spokeAuthorizeUrl(returnUrl);
    return navigation
      ? { status: 'login', redirect: authorize, reason }
      : { status: 'reauth', authorize, reason };
  };

  async function roll(
    token: string,
    jar: Record<string, string>,
    device: CookieRead | null
  ): Promise<string[]> {
    const iat = issuedAtMs(token);
    if (!iat || Date.now() - iat < updateAgeMs) return [];
    tokens ??= createSessionTokenClient();
    let pending = rolling.get(token);
    if (!pending) {
      pending = tokens
        .refresh(token, { deviceCookie: device?.value, onFailure: config.onRollFailed })
        .then((r) => r?.token)
        .finally(() => rolling.delete(token));
      rolling.set(token, pending);
    }
    const fresh = await pending;
    if (!fresh) return [];
    const deviceId = device?.slot === 'host' ? device.value : undefined;
    return spokeSessionCookies(fresh, { slot: 'host', deviceId, requestCookies: jar });
  }

  // Fails open: no pointer, a read error or a slow read is no reason to follow.
  function readPointer(
    jar: Record<string, string>,
    opts: SpokeGuardCheckOptions
  ): Promise<string | undefined> | undefined {
    const deviceId = jar[hostDeviceCookieName()];
    if (
      !config.readDevicePointer ||
      !opts.document ||
      !deviceId ||
      followTries(jar) >= MAX_FOLLOW_TRIES ||
      !spokeFollowEnabled()
    )
      return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, POINTER_READ_BUDGET_MS, undefined);
    });
    const read = Promise.resolve()
      .then(() => config.readDevicePointer!(deviceId))
      .then((v) => (typeof v === 'string' ? v : undefined))
      .catch(() => undefined);
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
  }

  type Follow = Extract<SpokeGuardResult, { status: 'follow' }>;

  function followDecision(
    jar: Record<string, string>,
    sub: number,
    pointer: string | undefined,
    returnUrl: string,
    user: SessionUser
  ): Follow | { seen: string[] } | undefined {
    const principal = pointerPrincipal(pointer);
    if (!pointer || principal == null) return undefined;
    if (jar[ptrSeenCookieName()] === pointer)
      return { seen: jar[FOLLOW_RETRY_COOKIE] !== undefined ? [clearFollowRetryCookie()] : [] };
    if (principal === sub || jar[pickedCookieName()] === String(sub)) return undefined;
    return {
      status: 'follow',
      user,
      redirect: spokeFollowUrl(returnUrl),
      setCookies: [ptrSeenCookie(pointer), followRetryCookie(followTries(jar) + 1)],
    };
  }

  async function check(
    cookieHeader: string,
    returnUrl: string,
    opts: SpokeGuardCheckOptions = {}
  ): Promise<SpokeGuardResult> {
    const navigation = opts.navigation ?? true;
    const jar = parseCookieHeader(cookieHeader);
    let read = readSessionToken(jar, { host: null });
    if (!read) return signIn(returnUrl, navigation, 'no-session');
    const pointer = read.slot === 'host' ? readPointer(jar, opts) : undefined;
    let resolved = await sessions.resolveSessionUser(read.value);
    // A dead shared cookie outlives the host one sign-in sets (a host-only expiry can't remove a Domain cookie), so
    // without this fallback every sign-in would come back to the same invalid shared token and start over. The host
    // token may name a different user than the dead shared one; it is this host's own, verified and revocation-checked.
    if (!resolved.user && resolved.reason === 'invalid' && read.slot === 'shared') {
      const own = readSessionToken(jar, { host: null, mode: 'host' });
      if (own?.slot === 'host') {
        const ownResolved = await sessions.resolveSessionUser(own.value);
        // A host session the hub can't resolve or confirm right now is unknown, not absent: report it as such.
        if (
          ownResolved.user ||
          ownResolved.reason === 'unavailable' ||
          ownResolved.reason === 'unconfirmed'
        )
          [read, resolved] = [own, ownResolved];
      }
    }
    if (!resolved.user) {
      if (resolved.reason === 'unconfirmed') return { status: 'unavailable' };
      return signIn(returnUrl, navigation, resolved.reason);
    }
    // An impersonation carries the user's view, never a moderator's, in every app (impersonated-view.ts).
    const impersonatedBy = impersonatorOf(read.value);
    const user = impersonatedBy != null ? withoutModeratorPowers(resolved.user) : resolved.user;
    try {
      config.onSessionSlot?.(read.slot);
    } catch {
      // Observability only: a failing callback never changes the decision.
    }
    // Before `require`: an account that can't use this app still follows the hub to one that may.
    const follow =
      pointer && impersonatedBy == null
        ? followDecision(jar, resolved.user.id, await pointer, returnUrl, user)
        : undefined;
    if (follow && 'status' in follow) return follow;
    if (config.require && !config.require(user, { impersonatedBy }))
      return { status: 'forbidden', user };

    const mode = sessionCookieMode(null);
    // A host-mode page load carrying only the shared cookie signs in on this host, so it gets its own cookie.
    if (mode === 'host' && read.slot === 'shared' && navigation) {
      return { status: 'login', redirect: spokeAuthorizeUrl(returnUrl), reason: 'host-cookie' };
    }
    // The spoke rolls only its own host-only cookie; the shared one is rolled by the hub and the main app.
    const setCookies =
      rollSlot(read, mode) === 'host'
        ? await roll(read.value, jar, readDeviceId(jar, { host: null }))
        : [];
    if (follow) setCookies.push(...follow.seen);
    return { status: 'ok', user, setCookies, sessionToken: read.value };
  }

  return { check };
}
