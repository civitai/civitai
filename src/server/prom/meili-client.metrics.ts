import { registerCounterWithLabels } from '@civitai/telemetry/client';
import type { SiteSearchOutcome } from '~/server/prom/site-search.metrics';

/**
 * The search backend call outcomes (`SiteSearchOutcome`), where `timeout` is only a connect timeout,
 * plus `canceled`: the caller's own signal aborted the call.
 */
export type MeiliClientOutcome = SiteSearchOutcome | 'canceled';

/**
 * One count per request the server's Meilisearch client (`searchClient`) makes, counted only when
 * SEARCH_CLIENT_INTERNAL_HOST is set. `internal` is that address and `public` is SEARCH_HOST: a
 * request goes to `public` while the internal address is down (its last probe failed, or a
 * connection to it just failed) or turned off, and is resent there once when its connection to
 * `internal` failed before anything was sent.
 */
export const meiliClientBackendCalls = registerCounterWithLabels({
  name: 'meili_client_backend_calls_total',
  help: 'Meilisearch client requests by backend (internal|public) and outcome.',
  labelNames: ['backend', 'outcome'] as const,
});

export type MeiliClientProbeResult = 'ok' | 'timeout' | 'error';

/** The connect probes of SEARCH_CLIENT_INTERNAL_HOST, at most one per 10 s per client. */
export const meiliClientInternalProbes = registerCounterWithLabels({
  name: 'meili_client_internal_probe_total',
  help: 'Connect probes of the Meilisearch client internal address, by result (ok|timeout|error).',
  labelNames: ['result'] as const,
});
