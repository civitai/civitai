// The crawler budget (`~/server/utils/crawler-budget.server`). Imported from
// `@civitai/telemetry/client` directly, like `ssr-loop-guard.metrics.ts`, so the budget does not
// pull `~/server/prom/client`'s pool gauges in. Both labels are literals from fixed sets (a family
// in `CRAWLER_FAMILIES`, and `page` | `trpc`), never a URL or a user agent.
import { registerCounterWithLabels } from '@civitai/telemetry/client';

export const crawlerBudgetRejectionCounter = registerCounterWithLabels({
  name: 'crawler_budget_rejections_total',
  help: 'Requests from a known crawler family answered 429 by the crawler budget, by family and surface (page|trpc)',
  labelNames: ['family', 'surface'] as const,
});

// The budget fails open, so a failing window store admits every crawler request while the
// rejection counter reads 0, exactly as if no crawler were over its budget. This counter tells the
// two apart. `op` is the store command that failed: `incrBy` | `expire` | `ttl`.
export const crawlerBudgetStoreErrorCounter = registerCounterWithLabels({
  name: 'crawler_budget_store_errors_total',
  help: 'Crawler budget window-store commands that threw or answered something other than a count (the request was admitted), by op (incrBy|expire|ttl)',
  labelNames: ['op'] as const,
});
