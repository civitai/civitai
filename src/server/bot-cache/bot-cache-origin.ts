import { promisify } from 'util';
import zlib from 'zlib';
import type { IncomingMessage, ServerResponse } from 'http';
import client from 'prom-client';
import type { Counter } from 'prom-client';
import {
  PROM_PREFIX,
  instrumentationRegistry,
  registerInstrumentationMetric,
} from '@civitai/telemetry/client';
import type {
  BotCacheRefusal,
  BotCacheResponseRefusal,
  BotCacheSource,
} from '~/server/bot-cache/bot-cache';
import {
  botCacheCrawlerSource,
  botCacheRefusalLabels,
  botCacheSource,
} from '~/server/bot-cache/bot-cache';
import type { BotCacheRoutePattern } from '~/server/bot-cache/bot-cache-routes';
import { botCacheUrl } from '~/server/bot-cache/bot-cache-routes';
import { env } from '~/env/server';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { withCommandDeadline } from '~/server/redis/command-deadline';
import { shellBuildId, UNKNOWN_BUILD_ID } from '~/server/shell/shell-response';
import { takeClusterWindowCount } from '~/server/utils/cluster-window-count';
import { createLogThrottle } from '~/server/utils/log-throttle';
import {
  BOT_CACHE_LOOKUP_FAILED,
  BOT_CACHE_REFUSAL_REQ_KEY,
  BOT_CACHE_STATUS_HEADER,
} from '~/shared/constants/bot-cache.constants';
import { isMobileUserAgent, isPhoneUserAgent } from '~/shared/utils/mobile-user-agent';

/**
 * Bot HTML origin cache: a cacheable crawler render (`~/server/bot-cache/bot-cache`) is kept in
 * redis for `BOT_CACHE_ORIGIN_TTL_S` (server env), so a repeat request for the same URL is answered
 * by the proxy (`~/server/middleware/bot-cache.middleware`) instead of being rendered again. Only
 * a response `botCacheResponseRefusal` allows is stored, and only a request `botCacheRefusal`
 * allows is served.
 */

/** Compressed. A larger page is rendered every time rather than crowd the cache. */
export const BOT_CACHE_ORIGIN_MAX_STORED_BYTES = 256 * 1024;
export const BOT_CACHE_ORIGIN_LOOKUP_TIMEOUT_MS = 25;
// Buffering stops here so a runaway page cannot hold memory until its response ends; at the ~5-6x
// brotli ratio of these pages, a body this large would be over the stored cap anyway.
const MAX_CAPTURED_BYTES = 4 * 1024 * 1024;
const BROTLI_QUALITY = 6;

/*
 * Stores from a SELF-DECLARED crawler (a spoofable UA) draw on ONE budget shared by every server:
 * at most `SELF_DECLARED_STORES_PER_WINDOW` per `SELF_DECLARED_STORE_WINDOW_S` fixed window,
 * counted on the cache cluster (`takeClusterWindowCount`). The self-declared entries alive at once
 * are bounded by (ceil(TTL / WINDOW_S) + 1) × PER_WINDOW × `BOT_CACHE_ORIGIN_MAX_STORED_BYTES`,
 * whatever the number of servers. A store over the budget is skipped (the render is still sent)
 * and counted as `skip_rate_limited`. FAILS CLOSED: if the budget cannot be counted, the store is
 * skipped.
 */
export const SELF_DECLARED_STORE_WINDOW_S = 60;
export const SELF_DECLARED_STORES_PER_WINDOW = 600;

/** `true` when a self-declared store fits the shared budget; throws when it cannot be counted. */
async function takeSelfDeclaredStore() {
  const total = await takeClusterWindowCount(
    'bot-cache.self-declared-store',
    REDIS_KEYS.BOT_CACHE.SELF_DECLARED_STORES,
    SELF_DECLARED_STORE_WINDOW_S
  );
  return Number.isFinite(total) && total <= SELF_DECLARED_STORES_PER_WINDOW;
}

/** The render's headers a hit sends again. Never `Set-Cookie`. */
const REPLAYED_HEADERS = [
  'content-type',
  'cache-control',
  'x-robots-tag',
  'content-language',
  'link',
  'vary',
];

export type BotCacheEntry = {
  /** The page pattern the stored render was rendered as (`ctx.pathname`). */
  pattern: BotCacheRoutePattern;
  headers: Record<string, string>;
  /** Brotli-compressed HTML. */
  body: Uint8Array;
};

// Not `redis.packed`'s `compress`: the stored-size cap is checked on the compressed length, which
// that codec compresses inside `set` and never returns.
const brotliCompress = promisify(zlib.brotliCompress);
const brotliDecompress = promisify(zlib.brotliDecompress);

function compareEntries([ak, av]: [string, string], [bk, bv]: [string, string]) {
  if (ak !== bk) return ak < bk ? -1 : 1;
  if (av !== bv) return av < bv ? -1 : 1;
  return 0;
}

export type BotCacheKey = `${typeof REDIS_KEYS.BOT_CACHE.HTML}:${string}`;

/**
 * `null` without a real build id: every build would share the one fallback, and a page from one
 * build would be served after another is deployed.
 */
export function botCacheKey(
  host: string,
  url: string | undefined,
  userAgent: string | undefined,
  buildId: string = shellBuildId()
): BotCacheKey | null {
  if (!buildId || buildId === UNKNOWN_BUILD_ID) return null;
  const prefix = REDIS_KEYS.BOT_CACHE.HTML;
  const { pathname, query: raw } = botCacheUrl(url);
  const query = new URLSearchParams([...raw].sort(compareEntries));
  // Some pages render a phone layout by user agent, and not all by the same test: the model page
  // reads `isMobileUserAgent` (phones and Android tablets), the profile `isPhoneUserAgent` (phones
  // only). The key splits on both, so no two user agents that any page renders differently share
  // an entry: `m` phone, `t` an Android tablet, `d` everything else.
  const device = isPhoneUserAgent(userAgent) ? 'm' : isMobileUserAgent(userAgent) ? 't' : 'd';
  return `${prefix}:${buildId}:${device}:${host.toLowerCase()}:${pathname}?${query.toString()}`;
}

export const BOT_CACHE_ORIGIN_METRIC = PROM_PREFIX + 'bot_html_origin_cache_total';

type OriginCacheEvent = 'hit' | 'miss' | 'store' | 'skip_too_large' | 'skip_rate_limited' | 'error';
type OriginCachePhase = 'lookup' | 'store';

// On the shared registry: lookups are counted from the proxy's module graph, stores from the
// page's, and `/api/metrics` scrapes this one for both.
function originCacheCounter(): Counter<'event' | 'phase' | 'source'> {
  return registerInstrumentationMetric(
    BOT_CACHE_ORIGIN_METRIC,
    () =>
      new client.Counter({
        name: BOT_CACHE_ORIGIN_METRIC,
        help:
          'Bot HTML origin cache: lookups (hit, miss, error) for requests allowed a cacheable ' +
          'crawler render, and stores (store, skip_too_large, skip_rate_limited, error) of such ' +
          'renders, by crawler source (verified, self_declared)',
        labelNames: ['event', 'phase', 'source'] as const,
        registers: [instrumentationRegistry],
      })
  );
}

export function recordBotCacheOrigin(
  event: OriginCacheEvent,
  phase: OriginCachePhase,
  source: BotCacheSource
) {
  try {
    originCacheCounter().inc({ event, phase, source });
  } catch {
    // Telemetry never fails the request.
  }
}

export const BOT_CACHE_REFUSED_METRIC = PROM_PREFIX + 'bot_html_origin_cache_refused_total';

function refusedCounter(): Counter<'reason' | 'source' | 'route'> {
  return registerInstrumentationMetric(
    BOT_CACHE_REFUSED_METRIC,
    () =>
      new client.Counter({
        name: BOT_CACHE_REFUSED_METRIC,
        help:
          'Bot HTML origin cache: crawler page renders (verified, self_declared) refused a ' +
          'cacheable render, by the first refusal reason and bot-cache route (or other); at most ' +
          'once per document request',
        labelNames: ['reason', 'source', 'route'] as const,
        registers: [instrumentationRegistry],
      })
  );
}

type BotCacheRequestLike = Parameters<typeof botCacheRefusalLabels>[0];
type RefusalMarkedRequest = BotCacheRequestLike & {
  /** `counted`, or the page pattern `_app` allowed the crawler request for. */
  [BOT_CACHE_REFUSAL_REQ_KEY]?: { counted: true } | { allowed: string };
};

function countRefusal(
  req: RefusalMarkedRequest,
  pathname: string,
  reason: BotCacheRefusal | BotCacheResponseRefusal
) {
  const labels = botCacheRefusalLabels(req, pathname, reason);
  if (!labels) return;
  req[BOT_CACHE_REFUSAL_REQ_KEY] = { counted: true };
  refusedCounter().inc(labels);
}

/**
 * `_app`'s verdict on a page request (`resolveBotCacheRender`): a crawler's refusal is counted. Only
 * the first verdict on a request counts, so a `/404` or `/_error` re-render is not decided again;
 * an allowed request is left to `recordBotCacheResponseRefusal`. Never throws.
 */
export function recordBotCacheRequestRefusal(
  req: BotCacheRequestLike,
  pathname: string,
  refusal: BotCacheRefusal | null
) {
  try {
    const marked = req as RefusalMarkedRequest;
    if (marked[BOT_CACHE_REFUSAL_REQ_KEY]) return;
    if (refusal === null) {
      if (botCacheCrawlerSource(req)) marked[BOT_CACHE_REFUSAL_REQ_KEY] = { allowed: pathname };
      return;
    }
    countRefusal(marked, pathname, refusal);
  } catch {
    // Telemetry never fails the request.
  }
}

/**
 * `_document`'s verdict on the rendered response (`botCacheResponseRefusal`): counted only for a
 * crawler request `_app` allowed and nothing has counted yet, so no request is counted twice. The
 * route is the one `_app` allowed, not a `/404` or `/_error` re-render's. Never throws.
 */
export function recordBotCacheResponseRefusal(
  req: BotCacheRequestLike,
  refusal: BotCacheResponseRefusal | null
) {
  try {
    const marked = req as RefusalMarkedRequest;
    const mark = marked[BOT_CACHE_REFUSAL_REQ_KEY];
    if (refusal === null || !mark || !('allowed' in mark)) return;
    countRefusal(marked, mark.allowed, refusal);
  } catch {
    // Telemetry never fails the request.
  }
}

const shouldLogFailure = createLogThrottle(60_000);

/** At most one log line a minute: when redis is down every crawler request fails the same way. */
export function logBotCacheOriginFailure(phase: OriginCachePhase, error: unknown) {
  if (!shouldLogFailure('bot-html-origin-cache')) return;
  void import('~/server/logging/client')
    .then(({ logToAxiom, safeError }) =>
      logToAxiom({
        ...safeError(error),
        name: 'bot-html-origin-cache',
        type: 'warning',
        phase,
      })
    )
    .catch(() => undefined);
}

/** Rejects on a redis error or after `BOT_CACHE_ORIGIN_LOOKUP_TIMEOUT_MS`. */
export function readBotCacheEntry(key: BotCacheKey) {
  return withCommandDeadline(
    redis.packed.get<BotCacheEntry>(key),
    BOT_CACHE_ORIGIN_LOOKUP_TIMEOUT_MS
  );
}

export async function decodeBotCacheBody(entry: BotCacheEntry): Promise<string> {
  return (await brotliDecompress(entry.body)).toString('utf8');
}

/** Never rejects. */
export async function storeBotCacheRender(
  key: BotCacheKey,
  pattern: BotCacheRoutePattern,
  headers: Record<string, string>,
  html: Buffer,
  source: BotCacheSource
) {
  if (source === 'self_declared') {
    let admitted: boolean;
    try {
      admitted = await takeSelfDeclaredStore();
    } catch (error) {
      recordBotCacheOrigin('error', 'store', source);
      logBotCacheOriginFailure('store', error);
      return;
    }
    if (!admitted) {
      recordBotCacheOrigin('skip_rate_limited', 'store', source);
      return;
    }
  }
  try {
    const body = await brotliCompress(html, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: html.length,
      },
    });
    if (body.length > BOT_CACHE_ORIGIN_MAX_STORED_BYTES) {
      recordBotCacheOrigin('skip_too_large', 'store', source);
      return;
    }
    const entry: BotCacheEntry = { pattern, headers, body };
    await redis.packed.set(key, entry, { EX: env.BOT_CACHE_ORIGIN_TTL_S });
    recordBotCacheOrigin('store', 'store', source);
  } catch (error) {
    recordBotCacheOrigin('error', 'store', source);
    logBotCacheOriginFailure('store', error);
  }
}

function replayedHeaders(res: ServerResponse) {
  const headers: Record<string, string> = {};
  for (const name of REPLAYED_HEADERS) {
    const value = res.getHeader(name);
    if (value === undefined) continue;
    headers[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return headers;
}

type Chunk = string | Uint8Array | null | undefined | (() => void);

/**
 * Keeps a copy of the HTML Next writes for this response and stores it once the response has
 * ended, if it is still a 200 without a cookie. Call only for a response `botCacheResponseRefusal`
 * allows (`_document`). Next writes the page with `res.end(html)` (`send-payload.js`), or streams
 * it through `res.write`; `compress: false`, so these are the uncompressed bytes.
 *
 * Not after a lookup that failed or timed out (the proxy's status header, which Next copies onto
 * the page request): redis is degraded, and a store would only add to its load.
 */
export function captureBotCacheRender(
  req: IncomingMessage,
  res: ServerResponse,
  pattern: BotCacheRoutePattern
) {
  if (req.headers[BOT_CACHE_STATUS_HEADER] === BOT_CACHE_LOOKUP_FAILED) return;
  const key = botCacheKey(req.headers.host ?? '', req.url, req.headers['user-agent']);
  if (!key) return;
  const source = botCacheSource(req);
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  let ended = false;

  const collect = (chunk: Chunk, encoding: unknown) => {
    if (overflow || chunk == null || typeof chunk === 'function') return;
    const buffer =
      typeof chunk === 'string'
        ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8')
        : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_CAPTURED_BYTES) {
      overflow = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buffer);
  };

  const originalWrite = res.write;
  const originalEnd = res.end;
  if (typeof originalWrite === 'function') {
    res.write = function (this: ServerResponse, chunk: Chunk, ...rest: unknown[]) {
      collect(chunk, rest[0]);
      return Reflect.apply(originalWrite, this, [chunk, ...rest]);
    } as unknown as ServerResponse['write'];
  }
  res.end = function (this: ServerResponse, chunk?: Chunk, ...rest: unknown[]) {
    collect(chunk, rest[0]);
    const result = Reflect.apply(originalEnd, this, [chunk, ...rest]);
    if (!ended) {
      ended = true;
      if (res.statusCode !== 200 || res.getHeader('set-cookie') !== undefined) return result;
      if (overflow) recordBotCacheOrigin('skip_too_large', 'store', source);
      else
        void storeBotCacheRender(key, pattern, replayedHeaders(res), Buffer.concat(chunks), source);
    }
    return result;
  } as unknown as ServerResponse['end'];
}
