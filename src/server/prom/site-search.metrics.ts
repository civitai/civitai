// The search backend call outcomes, read by the server's Meilisearch client metrics
// (meili-client.metrics.ts, search-http-client.ts). Site search's own counter
// (site_search_backend_calls_total) went with its Node implementation: the Go feed service makes
// those calls now.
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
