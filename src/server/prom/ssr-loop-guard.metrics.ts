// The same-URL reload-loop guard (`~/server/utils/ssr-loop-guard.server`). Imported from
// `@civitai/telemetry/client` directly, like `cluster-cache-guard.metrics.ts`, so the guard does not
// pull `~/server/prom/client`'s pool gauges in. The one label is a literal chosen at the call site,
// never a URL or a user, so cardinality is fixed at two series.
import { registerCounterWithLabels } from '@civitai/telemetry/client';

export const ssrSameUrlLoopTripCounter = registerCounterWithLabels({
  name: 'ssr_same_url_loop_guard_trips_total',
  help: 'Full-page renders answered 429 by the same-URL reload-loop guard, by viewer (anon|signed_in)',
  labelNames: ['viewer'] as const,
});
