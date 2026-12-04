import {
  allCookieNames,
  LEGACY_SESSION_COOKIE_BASE,
  SESSION_COOKIE_BASE,
} from '@civitai/auth/client';

/**
 * The credential a request PRESENTS, read from its headers and URL alone: no session decode, no
 * database or redis read, so it is cheap enough for a per-request metric label. It says what the
 * request carried, never whether that credential was valid — an expired session cookie still reads
 * `session_cookie`.
 *
 * The edge routes split traffic on the same three things (an `Authorization` header, a non-empty
 * `token` query parameter, a session cookie by name), so this label tells which edge route a
 * request that reached Node could have taken. Checked in the edge routes' order of precedence:
 *  1. `authorization`: an `Authorization` header is present (any value, empty included);
 *  2. `query_token`: the query string has a non-empty `token` parameter;
 *  3. `session_cookie`: the `Cookie` header names one of the edge routes' session cookies
 *     (`PRESENTED_SESSION_COOKIE_NAMES`, any value);
 *  4. `none`: none of those.
 *
 * Labels only ever take these four values.
 */
export const PRESENTED_CREDENTIALS = [
  'authorization',
  'query_token',
  'session_cookie',
  'none',
] as const;
export type PresentedCredential = (typeof PRESENTED_CREDENTIALS)[number];

/**
 * The session cookie names the edge routes match: the current base unprefixed, `__Secure-` and
 * `__Host-`, and the legacy base unprefixed and `__Secure-` (it was never set under `__Host-`).
 */
export const PRESENTED_SESSION_COOKIE_NAMES: ReadonlySet<string> = new Set([
  ...allCookieNames(SESSION_COOKIE_BASE),
  LEGACY_SESSION_COOKIE_BASE,
  `__Secure-${LEGACY_SESSION_COOKIE_BASE}`,
]);

type HeaderBag = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function hasQueryToken(url: string | undefined): boolean {
  if (!url) return false;
  const q = url.indexOf('?');
  // Cheap pre-check: most URLs carry no `token` at all.
  if (q === -1 || url.indexOf('token', q) === -1) return false;
  try {
    return new URLSearchParams(url.slice(q + 1)).getAll('token').some((value) => value.length > 0);
  } catch {
    return false;
  }
}

function hasSessionCookie(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header.join('; ') : header;
  if (!raw) return false;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    const name = (eq === -1 ? part : part.slice(0, eq)).trim();
    if (name && PRESENTED_SESSION_COOKIE_NAMES.has(name)) return true;
  }
  return false;
}

/** The presented credential of one request. Pure and total; never throws. */
export function presentedCredential(
  headers: HeaderBag | undefined,
  url: string | undefined
): PresentedCredential {
  try {
    if (headers && first(headers.authorization) !== undefined) return 'authorization';
    if (hasQueryToken(url)) return 'query_token';
    if (hasSessionCookie(headers?.cookie)) return 'session_cookie';
    return 'none';
  } catch {
    return 'none';
  }
}
