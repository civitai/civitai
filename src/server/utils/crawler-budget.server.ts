import type { IncomingMessage, ServerResponse } from 'http';
// From the package rather than the `~/server/redis/client` shim, as `public-api-rate-limit` does: a
// pure helper with no client state.
import { checkFixedWindowWith, type FixedWindowCounter } from '@civitai/redis';
import { FLIPT_FEATURE_FLAGS, isFliptSync } from '~/server/flipt/client';
import {
  crawlerBudgetRejectionCounter,
  crawlerBudgetStoreErrorCounter,
} from '~/server/prom/crawler-budget.metrics';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import { createCachedFlagGate } from '~/server/utils/cached-flag-gate';
import { isShieldablePageRender } from '~/server/utils/ssr-loop-guard';
import { sendTooManyRequests } from '~/server/utils/ssr-loop-guard.server';
import {
  CRAWLER_BUDGET_COUNT_DEADLINE_MS,
  CRAWLER_BUDGET_PER_WINDOW,
  CRAWLER_BUDGET_RETRY_AFTER_SECONDS,
  CRAWLER_BUDGET_WINDOW_SECONDS,
  type CrawlerBudgetSurface,
  type CrawlerFamily,
} from '~/shared/constants/crawler-budget.constants';

/**
 * The crawler budget: each known crawler family (`CRAWLER_FAMILIES`) may cause at most
 * `CRAWLER_BUDGET_PER_WINDOW` page renders and Node tRPC requests per fixed window, counted across
 * every server on the cache cluster. Past that, the request is answered 429 with `Retry-After` and
 * does no work. The family is matched on the User-Agent alone, so a client that only claims to be a
 * listed crawler shares that crawler's budget.
 *
 * Hooks:
 * - pages: `_app.getInitialProps` starts the count (`startCrawlerPageBudget`) beside the same-URL
 *   loop guard's and settles it (`finishCrawlerPageBudget`) at the same point, just before the
 *   page. A refused request is marked like a loop-guard trip (`SSR_LOOP_REQ_KEY`), so
 *   `createServerSideProps` skips the page's data work and a `/404` or `/_error` re-entry returns
 *   at once.
 * - tRPC: `src/pages/api/trpc/[trpc].ts` calls `refuseCrawlerTrpcRequest` before any procedure runs.
 *
 * Both callers match the family first (`matchCrawlerFamily`), so a request from anything else pays
 * one substring scan of its User-Agent and never reaches this module's cache call.
 *
 * FAILS OPEN: a cache error, a reply that is not a count, an open cache breaker, or a counter
 * slower than `CRAWLER_BUDGET_COUNT_DEADLINE_MS` lets the request through. A cache error or a
 * non-count reply is counted on `crawler_budget_store_errors_total` (`countingOnly`).
 *
 * The counter is the shared fixed-window helper (`checkFixedWindowWith`, also behind the public REST
 * limiter), not `claimRateLimitAttempt`: that one keys a sliding window per caller, throws a tRPC
 * error rather than answering a page, and has no kill switch, where this needs one fixed window per
 * crawler family shared by every caller claiming it.
 */

/**
 * The kill switch's reading: only an explicit `false` turns the budget off. A missing key, an
 * uninitialized client (`null`) or a throwing read leaves it ON.
 */
export function crawlerBudgetFlagOn(read: () => boolean | null | undefined): boolean {
  try {
    return read() !== false;
  } catch {
    return true;
  }
}

/** Read at most once per 5s per process. */
const budgetEnabled = createCachedFlagGate(
  () => crawlerBudgetFlagOn(() => isFliptSync(FLIPT_FEATURE_FLAGS.CRAWLER_BUDGET)),
  undefined,
  () => Date.now()
);

/** One counter per surface and family; every server counts on the same key. */
export function crawlerBudgetKey(surface: CrawlerBudgetSurface, family: CrawlerFamily): string {
  return `${REDIS_KEYS.CRAWLER_BUDGET.BASE}:${surface}:${family}`;
}

/** Counts a failed store command on `crawler_budget_store_errors_total`, then rethrows it. */
async function observed<T>(op: 'incrBy' | 'expire' | 'ttl', run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    crawlerBudgetStoreErrorCounter.inc({ op });
    throw err;
  }
}

/**
 * Wraps a counter so a reply that is not a count is a store failure, which the fixed-window helper
 * admits. Without it, a malformed reply compares as over the budget and refuses. Every failure
 * (a thrown command or a non-count reply) is counted on `crawler_budget_store_errors_total` before
 * it reaches the helper, which swallows it: without that, a broken store admits every crawler while
 * the rejection counter reads 0, as if none were over its budget.
 */
function countingOnly(counter: FixedWindowCounter): FixedWindowCounter {
  return {
    incrBy: (key, by) =>
      observed('incrBy', async () => {
        const count: unknown = await counter.incrBy(key, by);
        if (typeof count !== 'number' || !Number.isFinite(count)) {
          throw new Error('crawler budget: the counter did not answer a count');
        }
        return count;
      }),
    expire: (key, seconds) => observed('expire', () => counter.expire(key, seconds)),
    ttl: (key) => observed('ttl', () => counter.ttl(key)),
  };
}

export type CrawlerBudgetDeps = {
  /** The window store; the cache cluster by default. */
  counter?: FixedWindowCounter;
  /** The kill switch; the cached `crawler-budget` flag by default. */
  enabled?: () => boolean;
  /** Per-window budgets; `CRAWLER_BUDGET_PER_WINDOW` by default. */
  budgets?: Readonly<Record<CrawlerBudgetSurface, number>>;
};

/**
 * Counts one request for `family` on `surface` and answers whether it is over the budget. NEVER
 * REJECTS: when off, or on any failure, it answers false.
 */
export async function isCrawlerOverBudget(
  family: CrawlerFamily,
  surface: CrawlerBudgetSurface,
  { counter, enabled = budgetEnabled, budgets = CRAWLER_BUDGET_PER_WINDOW }: CrawlerBudgetDeps = {}
): Promise<boolean> {
  try {
    if (!enabled()) return false;
    const store = countingOnly(counter ?? (redis as unknown as FixedWindowCounter));
    const result = await clusterCacheGuard.call(
      'crawlerBudget',
      () =>
        checkFixedWindowWith(
          store,
          crawlerBudgetKey(surface, family),
          budgets[surface],
          CRAWLER_BUDGET_WINDOW_SECONDS
        ),
      { deadlineMs: CRAWLER_BUDGET_COUNT_DEADLINE_MS }
    );
    return !result.allowed;
  } catch {
    return false;
  }
}

const REFUSAL_MESSAGE =
  'Too many requests from this crawler. Please slow down and try again later.';

/** Answers 429 for `family` on `surface` unless something already answered. */
function refuse(res: ServerResponse, family: CrawlerFamily, surface: CrawlerBudgetSurface) {
  if (res.headersSent) return false;
  sendTooManyRequests(res, CRAWLER_BUDGET_RETRY_AFTER_SECONDS, REFUSAL_MESSAGE);
  crawlerBudgetRejectionCounter.inc({ family, surface });
  return true;
}

/**
 * Counts a full-page render by `family`, for `_app`. Call it as soon as the request is known to be
 * a page render and await it only where the render would go on to the page, so the cache round trip
 * overlaps `_app`'s own work. Settles to the family when over its budget, else null. Pages `_app`
 * cannot shield (`isShieldablePageRender`: `/_next/data`, non-GET, `SSR_LOOP_UNSHIELDED_ROUTES`,
 * which includes `robots.txt` and the sitemaps) are never counted. NEVER REJECTS.
 */
export function startCrawlerPageBudget({
  req,
  pathname,
  family,
  ...deps
}: {
  req: IncomingMessage;
  pathname: string;
  family: CrawlerFamily;
} & CrawlerBudgetDeps): Promise<CrawlerFamily | null> {
  return (async () => {
    if (!isShieldablePageRender(req, pathname)) return null;
    return (await isCrawlerOverBudget(family, 'page', deps)) ? family : null;
  })().catch(() => null);
}

/**
 * Answers 429 on `res` for a page render over its crawler budget. Returns whether it answered: not
 * when the render is within the budget, or when something else already answered (an auth redirect,
 * the loop guard). Never throws.
 */
export async function finishCrawlerPageBudget(
  res: ServerResponse | undefined,
  pending: Promise<CrawlerFamily | null>
): Promise<boolean> {
  try {
    const family = await pending;
    if (!family || !res) return false;
    return refuse(res, family, 'page');
  } catch {
    return false;
  }
}

/**
 * Counts one Node tRPC request (one HTTP request, whatever its batch width) by `family` and answers
 * 429 when it is over the budget, before any procedure runs. Returns whether it answered. Never
 * throws.
 */
export async function refuseCrawlerTrpcRequest(
  res: ServerResponse,
  family: CrawlerFamily,
  deps: CrawlerBudgetDeps = {}
): Promise<boolean> {
  try {
    if (!(await isCrawlerOverBudget(family, 'trpc', deps))) return false;
    return refuse(res, family, 'trpc');
  } catch {
    return false;
  }
}
