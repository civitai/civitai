import { decodeJwt } from 'jose';
import { HOST_COOKIE_PREFIX, SPOKE_AUTHORIZE_PATH } from './constants';
import { hostSessionCookieName, isSecureCookie } from './cookies';

// A signed-in app follows the account the hub last signed this browser in as (the device's active pointer, written
// by the hub), unless the user picked an account for that app. Each pointer value is followed at most once.

/** Query flag on this app's `/api/auth/authorize` that asks for a follow instead of a plain sign-in. */
export const FOLLOW_PARAM = 'follow';
export const FOLLOW_RETRY_COOKIE = 'civ_follow_retry';
/** A browser whose ptr-seen cookie never sticks stops following after this many unacknowledged tries. */
export const MAX_FOLLOW_TRIES = 2;

const PICKED_BASE = 'civ-picked';
const PTR_SEEN_BASE = 'civ-ptr-seen';
// Outlives the session so a pick survives sign-in again; keyed by account, so a stale one names nobody.
const PICKED_MAX_AGE_S = 400 * 24 * 60 * 60;
const PTR_SEEN_MAX_AGE_S = 30 * 24 * 60 * 60;
const FOLLOW_RETRY_TTL_S = 600;

/** `AUTH_SPOKE_FOLLOW` (`1`, `true` or `on`). Off by default. */
export function spokeFollowEnabled(): boolean {
  const v = process.env.AUTH_SPOKE_FOLLOW?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

const hostName = (base: string, secure: boolean) => `${secure ? HOST_COOKIE_PREFIX : ''}${base}`;
export const pickedCookieName = (secure: boolean = isSecureCookie()) =>
  hostName(PICKED_BASE, secure);
export const ptrSeenCookieName = (secure: boolean = isSecureCookie()) =>
  hostName(PTR_SEEN_BASE, secure);

// Lax, not Strict: a redirect chain that began on another site would drop a Strict cookie.
function hostCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  return [
    `${name}=${value}`,
    'Path=/',
    ...(secure ? ['Secure'] : []),
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ].join('; ');
}

/** Marks `userId` as the account the user picked for this app. */
export function pickedCookie(userId: number | string, secure: boolean = isSecureCookie()): string {
  return hostCookie(pickedCookieName(secure), String(userId), PICKED_MAX_AGE_S, secure);
}

export function clearPickedCookie(secure: boolean = isSecureCookie()): string {
  return hostCookie(pickedCookieName(secure), '', 0, secure);
}

/** Records the pointer value this app last acted on. */
export function ptrSeenCookie(pointer: string, secure: boolean = isSecureCookie()): string {
  return hostCookie(ptrSeenCookieName(secure), pointer, PTR_SEEN_MAX_AGE_S, secure);
}

export const followRetryCookie = (n: number) =>
  `${FOLLOW_RETRY_COOKIE}=${n}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${FOLLOW_RETRY_TTL_S}`;
export const clearFollowRetryCookie = () =>
  `${FOLLOW_RETRY_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;

export const followTries = (jar: Partial<Record<string, string>>): number =>
  Number.parseInt(jar[FOLLOW_RETRY_COOKIE] ?? '', 10) || 0;

const POINTER_PATTERN = /^([1-9]\d*):\d+$/;

/** The account a pointer value (`{userId}:{writtenAtMs}`) names, or undefined when it is malformed. */
export function pointerPrincipal(pointer: string | null | undefined): number | undefined {
  const m = pointer ? POINTER_PATTERN.exec(pointer) : null;
  return m ? Number(m[1]) : undefined;
}

/** This app's sign-in that follows the hub, coming back to `returnUrl` (same-origin) after. */
export function spokeFollowUrl(returnUrl: string): string {
  const u = new URL(returnUrl);
  return `${u.origin}${SPOKE_AUTHORIZE_PATH}?returnUrl=${encodeURIComponent(
    u.pathname + u.search
  )}&${FOLLOW_PARAM}=1`;
}

export interface FollowTarget {
  /** The account to follow. */
  f: number;
  /** The pointer value being followed. */
  P: string;
}

/**
 * The follow `/api/auth/authorize?follow=1` may start, read from this browser's cookies alone: a live host-only
 * session that is not a view-as, no pick for its account, and a ptr-seen naming another account.
 */
export function followTarget(jar: Partial<Record<string, string>>): FollowTarget | undefined {
  if (!spokeFollowEnabled()) return undefined;
  const P = jar[ptrSeenCookieName()];
  const f = pointerPrincipal(P);
  const token = jar[hostSessionCookieName()];
  if (f == null || !P || !token) return undefined;
  let sub: string | undefined;
  try {
    const claims = decodeJwt(token);
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) return undefined;
    if (claims.impersonatedBy != null) return undefined;
    sub = claims.sub;
  } catch {
    return undefined;
  }
  if (!sub || jar[pickedCookieName()] === sub || String(f) === sub) return undefined;
  return { f, P };
}
