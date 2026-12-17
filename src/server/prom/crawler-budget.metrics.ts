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
