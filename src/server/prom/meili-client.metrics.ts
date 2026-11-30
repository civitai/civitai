import { registerCounterWithLabels } from '@civitai/telemetry/client';

/**
 * One count per request the server's Meilisearch client (`searchClient`) makes, counted only when
 * SEARCH_CLIENT_INTERNAL_HOST is set. `internal` is that address and `public` is SEARCH_HOST, so a
 * `public` count is a fallback, and `internal` timeout|error is how often one was needed or refused.
 * Outcomes are site_search_backend_calls_total's (`searchBackendOutcome`, plus `timeout` for the
 * 1 s headers bound on reads and `error` for anything else thrown before a response).
 */
export const meiliClientBackendCalls = registerCounterWithLabels({
  name: 'meili_client_backend_calls_total',
  help: 'Meilisearch client requests by backend (internal|public) and outcome.',
  labelNames: ['backend', 'outcome'] as const,
});
