import type { IncomingMessage } from 'http';
import { SHELL_BYPASS_PARAM, SHELL_BYPASS_VALUE } from '~/shared/constants/shell.constants';

/**
 * The canonical path of a static shell route: the ONE origin URL an edge cache may send every
 * shell-eligible request of the route to, so that one cached object answers all of them. The
 * browser keeps its own URL (the client reads the real id from `location`); the edge passes that
 * URL in `SHELL_ORIGINAL_URL_HEADER`.
 *
 * Nothing reaches the canonical path unless the edge rewrites to it. A request there is answered
 * with the route's shell when `shellRefusal` (judged on the ORIGINAL URL) gives it, and otherwise
 * with a bounce — a 307 back to the original URL with `?civ-shell=0`, which the edge does not
 * rewrite — never with a render of the canonical path itself.
 *
 * Pure (no server infrastructure), so the page's getServerSideProps and the tests share it.
 */

/** Request header carrying the path and query the browser asked for before the edge rewrote it. */
export const SHELL_ORIGINAL_URL_HEADER = 'x-civ-shell-orig';

/**
 * The model page paths a shell serves: an id plus ONE slug segment, the canonical form (`slugit`:
 * lowercase `[a-z0-9-]`). Both the shell's eligibility (`SHELL_ROUTES`) and the canonical path's
 * accepted originals read this one pattern, so an edge rule and the origin cannot disagree on it.
 */
export const MODEL_SHELL_PAGE_PATH = /^\/models\/[0-9]{1,16}\/[a-z0-9-]{1,300}$/;

/** The colour schemes a shell renders: the `mantine-color-scheme` cookie, else `dark`. */
export const SHELL_COLOR_SCHEMES = ['light', 'dark', 'auto'] as const;
export type ShellColorScheme = (typeof SHELL_COLOR_SCHEMES)[number];
export const SHELL_COLOR_SCHEME_COOKIE = 'mantine-color-scheme';

/**
 * The colour scheme a shell renders for a `mantine-color-scheme` cookie value: the value when it is
 * one of `SHELL_COLOR_SCHEMES`, else `dark` (absent, empty, invalid). `_app` renders the shell's
 * `pageProps.colorScheme` with this, and the canonical path's variant check compares against it,
 * so the edge's cache key and the body agree by construction.
 */
export function shellColorScheme(value: unknown): ShellColorScheme {
  return SHELL_COLOR_SCHEMES.includes(value as ShellColorScheme)
    ? (value as ShellColorScheme)
    : 'dark';
}

export const SHELL_CANONICAL_ROUTES = {
  images: {
    /** Not an image id: `/images/[imageId]` serves only numeric ids. */
    canonicalPath: '/images/shell',
    /** The only original paths accepted: an image id. */
    originalPath: /^\/images\/[0-9]{1,16}$/,
    /** Where a request with no usable original URL is sent. */
    fallback: '/images',
    /**
     * The canonical URL's query parameter that must carry the request's colour scheme
     * (`shellColorScheme`), or `null` when the origin does not check it.
     */
    colorSchemeParam: null,
  },
  models: {
    /** Not a model id: `/models/[id]` serves only numeric ids (anything else is a 404). */
    canonicalPath: '/models/shell',
    originalPath: MODEL_SHELL_PAGE_PATH,
    fallback: '/models',
    // REQUIRED here: the shell's bytes differ by colour scheme and the edge cache key is the URL,
    // so a canonical request without the right `cs` is refused (and bounced, never stored) rather
    // than rendered into a cache entry another scheme would be served.
    colorSchemeParam: 'cs',
  },
} as const;

export type ShellCanonicalRouteName = keyof typeof SHELL_CANONICAL_ROUTES;

/**
 * True when `route` has a canonical path. A shell route without one is never stored at the edge
 * (`applyShellEdgeHeaders`).
 */
export function hasCanonicalShellPath(route: string): route is ShellCanonicalRouteName {
  return Object.prototype.hasOwnProperty.call(SHELL_CANONICAL_ROUTES, route);
}

const MAX_ORIGINAL_URL_LENGTH = 2048;
/** Printable ASCII but `#`: no whitespace, no CR/LF, no fragment, nothing outside the query. */
const QUERY_CHARS = /^[\x21\x22\x24-\x7E]*$/;

/** The path of a request URL (`req.url` is a path and query; never trusted to be anything else). */
export function requestPath(url: string | undefined) {
  return (url ?? '').split('?')[0] ?? '';
}

/** True when `url` (a request's path and query) is on `route`'s canonical path. */
export function isCanonicalShellPath(route: ShellCanonicalRouteName, url: string | undefined) {
  return requestPath(url) === SHELL_CANONICAL_ROUTES[route].canonicalPath;
}

/** The header split at its first `?`, when it is one string; `null` for a missing or repeated one. */
function splitOriginal(value: string | string[] | undefined) {
  if (typeof value !== 'string') return null;
  const queryAt = value.indexOf('?');
  return queryAt === -1
    ? { path: value, query: '' }
    : { path: value.slice(0, queryAt), query: value.slice(queryAt + 1) };
}

/** True when `path` is exactly a path of the route: digits-only id, nothing else. */
function isOriginalPath(route: ShellCanonicalRouteName, path: string) {
  return SHELL_CANONICAL_ROUTES[route].originalPath.test(path);
}

/**
 * The original URL from the header, or `null` unless it is exactly a path of the route plus an
 * optional, acceptable query. Anything else — an absolute or protocol-relative URL, another path,
 * a trailing slash, a backslash, encoded or dot segments, whitespace or control characters
 * anywhere, a fragment, an over-long value, a repeated header — is `null`, and the request is
 * refused the shell.
 */
export function shellOriginalUrl(
  route: ShellCanonicalRouteName,
  value: string | string[] | undefined
): string | null {
  const parts = splitOriginal(value);
  if (!parts || !isOriginalPath(route, parts.path)) return null;
  if (typeof value !== 'string' || value.length > MAX_ORIGINAL_URL_LENGTH) return null;
  if (!QUERY_CHARS.test(parts.query)) return null;
  return value;
}

/**
 * Where a canonical-path request that is not answered with the shell goes, always a path on this
 * host: its original URL with `civ-shell=0` (so the edge leaves it alone and the origin renders it
 * in full); the original PATH alone with `civ-shell=0` when only its query is unacceptable; or the
 * route's fallback when the path itself is missing or invalid.
 */
export function shellBounceLocation(route: ShellCanonicalRouteName, req: IncomingMessage) {
  const value = req.headers[SHELL_ORIGINAL_URL_HEADER];
  const parts = splitOriginal(value);
  if (!parts || !isOriginalPath(route, parts.path)) return SHELL_CANONICAL_ROUTES[route].fallback;
  // Re-serialised, so the Location carries only percent-encoded query text.
  const params = new URLSearchParams(shellOriginalUrl(route, value) ? parts.query : '');
  params.set(SHELL_BYPASS_PARAM, SHELL_BYPASS_VALUE);
  return `${parts.path}?${params.toString()}`;
}
