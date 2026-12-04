import { registerCounterWithLabels } from '@civitai/telemetry/client';

export const SITE_SEARCH_BACKENDS = ['internal', 'public'] as const;
export type SiteSearchBackend = (typeof SITE_SEARCH_BACKENDS)[number];

/**
 * How a call ended: `ok` (2xx), `rejected` (another 4xx, the query's own fault), `refused`
 * (401/403), `failed` (5xx), or no response at all: `timeout` (the 5 s call bound, or on `internal`
 * the 1 s headers bound, fired) and `error` (anything else thrown before a response, such as a
 * refused or reset connection).
 */
export const SITE_SEARCH_OUTCOMES = [
  'ok',
  'rejected',
  'refused',
  'failed',
  'timeout',
  'error',
] as const;
export type SiteSearchOutcome = (typeof SITE_SEARCH_OUTCOMES)[number];

/** The outcome of a call that got a response with `status`. */
export function searchBackendOutcome(status: number): SiteSearchOutcome {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401 || status === 403) return 'refused';
  if (status >= 400 && status < 500) return 'rejected';
  return 'failed';
}

/**
 * One count per call the /api/search proxy makes to the search backend. `internal` is
 * SEARCH_INTERNAL_HOST and `public` is NEXT_PUBLIC_SEARCH_HOST. When both are set, an `internal`
 * call that ends in `timeout` or `error` is retried once on `public`, so that pair is the fallback
 * rate. With only SEARCH_INTERNAL_HOST set there is no retry, and the pair is plain failures.
 */
export const siteSearchBackendCalls = registerCounterWithLabels({
  name: 'site_search_backend_calls_total',
  help: 'Site-search proxy calls to the search backend, by backend (internal|public) and outcome.',
  labelNames: ['backend', 'outcome'] as const,
});
