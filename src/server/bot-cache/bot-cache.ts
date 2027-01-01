import type { IncomingMessage, ServerResponse } from 'http';
import { env } from '~/env/server';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { isNextDataRequest } from '~/server/prom/ssr-cpu.metrics';
import { applyShellPrivateHeaders } from '~/server/shell/shell-response';
import { createCachedFlagGate, readFliptSwitch } from '~/server/utils/otel-withspan-gate';
import { isAutomatedUserAgent } from '~/server/utils/bot-detection/automated-agent';
import { getRegion, isRegionBlocked, isRegionRestricted } from '~/server/utils/region-blocking';
import { requestCarriesQueryToken } from '~/server/utils/request-query-token';
import { isHostForColor } from '~/server/utils/server-domain';
import { timingSafeEqualStrings } from '~/server/utils/timing-safe-equal';
import {
  BOT_CACHE_PREFETCH_FAILED_REQ_KEY,
  BOT_CACHE_REFUSAL_REQ_KEY,
  BOT_CACHE_REQ_KEY,
} from '~/shared/constants/bot-cache.constants';
import type { BotCacheRouteName, BotCacheRoutePattern } from '~/server/bot-cache/bot-cache-routes';
import {
  botCacheUrl,
  BOT_CACHE_QUERY_PARAMS,
  BOT_CACHE_ROUTES,
  SELF_DECLARED_FREE_TEXT_PARAMS,
  SELF_DECLARED_QUERY_VALUE,
} from '~/server/bot-cache/bot-cache-routes';

/**
 * Bot HTML cache: whether a crawler's full page render may be stored by the origin cache
 * (`~/server/bot-cache/bot-cache-origin`) and served to other crawlers. The render is the anonymous
 * one, made viewer-independent by `_app` (no region, a per-URL seed, no `verifiedBot`), so only
 * request facts that are part of the cache key, or that this predicate requires of every request
 * it serves, may decide it.
 *
 * A crawler is either one the edge verified (`CF_VERIFIED_BOT_HEADER`) or one that names itself
 * in its User-Agent (`isAutomatedUserAgent`): a self-declared crawler is a spoofable UA test, safe
 * only while the render stays viewer-independent.
 *
 * The response carries no edge-cache directive: the edge cannot scope a cache to crawlers, and a
 * shared copy of this render served to people would skip their consent banner.
 *
 * Green (civitai.com) only: on a mature-capable host a crawler's render carries content an
 * anonymous viewer does not get, so it cannot be shared.
 */

export { BOT_CACHE_ROUTES } from '~/server/bot-cache/bot-cache-routes';
export type { BotCacheRouteName, BotCacheRoutePattern } from '~/server/bot-cache/bot-cache-routes';

/** Set by the edge on a verified crawler's request, to `CF_VERIFIED_BOT_HEADER_SECRET`. */
export const CF_VERIFIED_BOT_HEADER = 'x-civ-cf-verified-bot';

/**
 * Which kind of crawler a request `botCacheRefusal` allowed is: `verified` by the edge header, or
 * `self_declared` by its User-Agent alone. It labels the metric and selects the store budget; it
 * never changes the render.
 */
export type BotCacheSource = 'verified' | 'self_declared';

/** Why a request is not answered with a cacheable render. See `botCacheRefusal`. */
export type BotCacheRefusal =
  | 'method'
  | 'route'
  | 'data-request'
  | 'host'
  | 'authorization'
  | 'query-token'
  | 'query-param'
  | 'query-value'
  | 'cookie'
  | 'region'
  | 'no-bot-header'
  | 'no-secret'
  | 'bot-header-mismatch'
  | 'degraded'
  | 'kill-switch';

type BotCacheRequest = IncomingMessage & {
  query?: Record<string, string | string[] | undefined>;
};

const readSwitch = readFliptSwitch(() => FLIPT_FEATURE_FLAGS.BOT_HTML_EDGE_CACHE);
let flagGate = createCachedFlagGate(readSwitch);

/** Tests only: forget the cached switch read so the next request re-reads Flipt. */
export const resetBotCacheFlagGateForTests = () => {
  flagGate = createCachedFlagGate(readSwitch);
};

function isGreenOnlyHost(host: string | undefined) {
  if (!host) return false;
  return (
    isHostForColor(host, 'green') && !isHostForColor(host, 'blue') && !isHostForColor(host, 'red')
  );
}

function carriesTokenParam(req: BotCacheRequest, query: URLSearchParams) {
  // `has`, not the shared helper alone: that treats an empty `?token=` as absent; this refuses it.
  if (query.has('token')) return true;
  return requestCarriesQueryToken(req as never);
}

/** A param the page does not read, or one given twice (`BOT_CACHE_QUERY_PARAMS`). */
function carriesUncachedParam(query: URLSearchParams, pattern: BotCacheRoutePattern) {
  const allowed = BOT_CACHE_QUERY_PARAMS[pattern];
  const seen = new Set<string>();
  for (const name of query.keys()) {
    if (!allowed.includes(name) || seen.has(name)) return true;
    seen.add(name);
  }
  return false;
}

/** A value a self-declared crawler may not key the cache on (`SELF_DECLARED_QUERY_VALUE`). */
function carriesUnboundedValue(query: URLSearchParams) {
  for (const [name, value] of query) {
    if (SELF_DECLARED_FREE_TEXT_PARAMS.includes(name)) return true;
    if (!SELF_DECLARED_QUERY_VALUE.test(value)) return true;
  }
  return false;
}

function headerValue(raw: string | string[] | undefined) {
  return Array.isArray(raw) ? raw[0] : raw;
}

/** The edge header's verdict: `verified`, or why it does not verify the request. */
function edgeVerdict(
  req: BotCacheRequest
): 'verified' | 'no-bot-header' | 'no-secret' | 'bot-header-mismatch' {
  const presented = headerValue(req.headers[CF_VERIFIED_BOT_HEADER]);
  if (!presented) return 'no-bot-header';
  const secret = env.CF_VERIFIED_BOT_HEADER_SECRET;
  if (!secret) return 'no-secret';
  if (!timingSafeEqualStrings(secret, presented)) return 'bot-header-mismatch';
  return 'verified';
}

/**
 * The crawler `req` is, or the edge header's refusal when it is neither: a header that does not
 * verify still leaves a self-declared crawler one.
 */
function crawlerSource(
  req: BotCacheRequest
): BotCacheSource | Exclude<ReturnType<typeof edgeVerdict>, 'verified'> {
  const verdict = edgeVerdict(req);
  if (verdict === 'verified') return 'verified';
  if (isAutomatedUserAgent(req.headers['user-agent'])) return 'self_declared';
  return verdict;
}

/** Whether a `crawlerSource` answer is a crawler, rather than the edge header's refusal. */
function isCrawler(source: ReturnType<typeof crawlerSource>): source is BotCacheSource {
  return source === 'verified' || source === 'self_declared';
}

/**
 * The first reason `req` must not get a cacheable render, or `null` when it may. `pathname`
 * is the page pattern Next rendered (`ctx.pathname`). `degraded`: the settings bootstrap failed, so
 * the render is not the one a healthy request gets and must not be stored.
 */
export function botCacheRefusal(
  req: BotCacheRequest,
  pathname: string,
  { degraded }: { degraded: boolean }
): BotCacheRefusal | null {
  if (req.method !== 'GET') return 'method';
  if (!(pathname in BOT_CACHE_ROUTES)) return 'route';
  if (isNextDataRequest(req as never)) return 'data-request';
  if (!isGreenOnlyHost(req.headers.host)) return 'host';
  if (req.headers.authorization !== undefined) return 'authorization';
  // The same parse as the cache key (`botCacheUrl`), so no check sees less of it than the key.
  const { query } = botCacheUrl(req.url);
  if (carriesTokenParam(req, query)) return 'query-token';
  if ((req.headers.cookie ?? '').trim() !== '') return 'cookie';
  const region = getRegion(req);
  if (isRegionBlocked(region) || isRegionRestricted(region)) return 'region';

  const source = crawlerSource(req);
  if (!isCrawler(source)) return source;
  // A self-declared crawler is a spoofable UA, so its query is held to what the page reads, in
  // bounded values. A verified crawler's query is keyed as it comes.
  if (source === 'self_declared') {
    if (carriesUncachedParam(query, pathname as BotCacheRoutePattern)) return 'query-param';
    if (carriesUnboundedValue(query)) return 'query-value';
  }

  if (degraded) return 'degraded';
  if (!flagGate()) return 'kill-switch';
  return null;
}

/**
 * Meaningful only for a request `botCacheRefusal` allowed: on any other request it reads
 * `self_declared` whenever the edge header does not verify.
 */
export function botCacheSource(req: BotCacheRequest): BotCacheSource {
  return crawlerSource(req) === 'verified' ? 'verified' : 'self_declared';
}

/**
 * The first verdict `_app` reached on a page request, kept on the request for `_document` to count
 * (`recordBotCacheRefusal` in `~/server/bot-cache/bot-cache-origin`). First write wins: a `/404`
 * or `/_error` re-render of the same request keeps the original page's pattern and verdict.
 */
export type BotCacheVerdictMark = {
  pattern: string;
  refusal: BotCacheRefusal | null;
  counted?: true;
};

/**
 * `botCacheRefusal`'s verdict and the bot-cache route `req` is rendered as (`null` for an
 * ordinary render). The route decides the render; the verdict is also noted on the request
 * (`BOT_CACHE_REFUSAL_REQ_KEY`, first write wins), only to be counted.
 */
export function resolveBotCacheRender(
  req: BotCacheRequest,
  pathname: string,
  render: { degraded: boolean }
): { route: BotCacheRouteName | null; refusal: BotCacheRefusal | null } {
  const refusal = botCacheRefusal(req, pathname, render);
  const route = refusal === null ? BOT_CACHE_ROUTES[pathname as BotCacheRoutePattern] : null;
  const marks = req as { [BOT_CACHE_REFUSAL_REQ_KEY]?: BotCacheVerdictMark };
  marks[BOT_CACHE_REFUSAL_REQ_KEY] ??= { pattern: pathname, refusal };
  return { route, refusal };
}

/**
 * The crawler `req` is (edge-verified, or self-declared by its User-Agent), or `null` for any other
 * request. Unlike `botCacheSource`, meaningful on a refused request too.
 */
function botCacheCrawlerSource(req: BotCacheRequest): BotCacheSource | null {
  const source = crawlerSource(req);
  return isCrawler(source) ? source : null;
}

/** The labels of a counted refusal: `route` is the page's bot-cache route name, or `other`. */
export type BotCacheRefusalLabels = {
  reason: BotCacheRefusal | BotCacheResponseRefusal;
  source: BotCacheSource;
  route: BotCacheRouteName | 'other';
};

/**
 * The labels a refusal of `req` is counted under, or `null` when it is not counted: no refusal,
 * or a request that is no crawler (neither edge-verified nor self-declared), so an ordinary
 * browser's render is never counted. The crawler test is computed here on its own, since most
 * refusals are returned before `botCacheRefusal` reaches it. Reads the request only; never
 * changes a decision.
 */
export function botCacheRefusalLabels(
  req: BotCacheRequest,
  pathname: string,
  reason: BotCacheRefusal | BotCacheResponseRefusal | null
): BotCacheRefusalLabels | null {
  if (reason === null) return null;
  const source = botCacheCrawlerSource(req);
  if (!source) return null;
  const route = BOT_CACHE_ROUTES[pathname as BotCacheRoutePattern] ?? 'other';
  return { reason, source, route };
}

/**
 * A stable stand-in for `_app`'s per-request `seed` (`Date.now()`), so two renders of one URL are
 * the same bytes while different URLs still spread over the seeded picks. 32-bit FNV-1a.
 */
export function botCacheSeed(url: string | undefined): number {
  let hash = 0x811c9dc5;
  for (const char of url ?? '') {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Why a rendered response may not be cached. See `botCacheResponseRefusal`. */
export type BotCacheResponseRefusal = 'not-eligible' | 'prefetch-failed' | 'status';

type MarkedRequest = {
  [BOT_CACHE_REQ_KEY]?: string;
  [BOT_CACHE_PREFETCH_FAILED_REQ_KEY]?: boolean;
};

/**
 * After the page rendered (`_document.getInitialProps`): `null` when the response may be cached.
 * Needs `_app`'s mark for THIS page pattern — a `notFound` or a throw re-renders as `/404`
 * or `/_error`, which never matches — no failed prefetch (the page would be stored without its
 * data), and a 200.
 */
export function botCacheResponseRefusal(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string
): BotCacheResponseRefusal | null {
  const marks = req as MarkedRequest;
  const route = BOT_CACHE_ROUTES[pathname as BotCacheRoutePattern];
  if (!route || marks[BOT_CACHE_REQ_KEY] !== route) return 'not-eligible';
  if (marks[BOT_CACHE_PREFETCH_FAILED_REQ_KEY]) return 'prefetch-failed';
  if (res.statusCode !== 200) return 'status';
  return null;
}

/**
 * A cacheable render is private to browsers and other caches (`private, no-store`) and sets no
 * cookie, since a stored Set-Cookie would be handed to every crawler. No edge-cache directive: see
 * the note at the top of this file.
 */
export function applyBotCachePrivateHeaders(res: ServerResponse) {
  applyShellPrivateHeaders(res);
}
