/**
 * The crawler budget (`~/server/utils/crawler-budget.server`): known crawler families, and how much
 * server work each family may cause across the whole site in one fixed window.
 *
 * WHY: a crawler that renders pages with JavaScript turns every page it fetches into a server
 * render plus the tRPC calls the page makes from the browser, and it can do that many times a
 * second for hours. A robots.txt `Crawl-delay` is only a request. This caps each listed family,
 * counted across every server, and answers 429 with `Retry-After` past the cap, which search
 * engines back off on.
 *
 * Here rather than in `~/server` so `_app` can match a family with no server import: a request
 * whose user agent names no family pays only this match.
 */

/**
 * 🔴 The ONLY place a family is added. A family is matched by a case-insensitive substring of the
 * User-Agent header. Never list a search engine whose traffic we want unthrottled (Googlebot,
 * bingbot): every family listed here is capped on every host.
 */
export const CRAWLER_FAMILIES = [
  { family: 'sogou', userAgent: 'Sogou web spider' },
  { family: 'baidu', userAgent: 'Baiduspider' },
  { family: 'bytespider', userAgent: 'Bytespider' },
  { family: 'exa', userAgent: 'ExaSearchBot' },
] as const;

export type CrawlerFamily = (typeof CRAWLER_FAMILIES)[number]['family'];

/** What a family's requests cost: a full page render, or one HTTP request to the Node tRPC route. */
export type CrawlerBudgetSurface = 'page' | 'trpc';

export const CRAWLER_BUDGET_WINDOW_SECONDS = 10;

/**
 * Per family, per surface, per window, summed over every server. A tRPC request counts once
 * whether it carries one procedure call or a batch.
 */
export const CRAWLER_BUDGET_PER_WINDOW: Readonly<Record<CrawlerBudgetSurface, number>> = {
  page: 20,
  trpc: 200,
};

export const CRAWLER_BUDGET_RETRY_AFTER_SECONDS = 30;

/** How long a request waits on the counter before it goes ahead uncounted. */
export const CRAWLER_BUDGET_COUNT_DEADLINE_MS = 50;

const LOWERCASED_FAMILIES = CRAWLER_FAMILIES.map(({ family, userAgent }) => ({
  family,
  needle: userAgent.toLowerCase(),
}));

/** The crawler family a User-Agent header names, or null. Case-insensitive substring match. */
export function matchCrawlerFamily(
  userAgent: string | string[] | null | undefined
): CrawlerFamily | null {
  const value = Array.isArray(userAgent) ? userAgent.join(' ') : userAgent;
  if (!value) return null;
  const lower = value.toLowerCase();
  for (const { family, needle } of LOWERCASED_FAMILIES) {
    if (lower.includes(needle)) return family;
  }
  return null;
}
