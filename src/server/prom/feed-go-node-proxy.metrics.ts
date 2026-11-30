import client from 'prom-client';
import { instrumentationRegistry, registerInstrumentationMetric } from '@civitai/telemetry/client';
import { REASON_PATTERN } from '~/server/prom/feed-go-ssr-prefetch.metrics';

// ---------------------------------------------------------------------------
// feed-go's node-proxy endpoints (see `~/server/trpc/feed-go-node-proxy.ts`)
// ---------------------------------------------------------------------------
//
// Loaded lazily by that module. Every label is from a fixed set, except `reason`, which is feed-go's
// own fallback reason for a hand-back (a code-defined set in feed-go), checked against REASON_PATTERN
// and `other` otherwise. Nothing is derived from the URL, the input or the viewer.

/** What became of one call through the node-proxy client. */
export const FEED_GO_NODE_PROXY_OUTCOMES = [
  // feed-go answered: its answer was returned (tRPC) or written (REST).
  'served',
  // feed-go handed it back (`reason`): the route answered its 503.
  'fallback',
  // The endpoint is not there (a feed-go release without it): the route answered its 503.
  'not_found',
  // Any other answer from feed-go: the route answered its 503.
  'rejected',
  // No answer within the route's timeout: the route answered its 503.
  'timeout',
  // The call failed, or its answer did not decode: the route answered its 503.
  'error',
  // FEED_GO_SHADOW_URL unset (or not an http(s) URL): nothing was asked; the route answered its 503.
  'off',
  // A REST request carrying `?token=` (the query string is the credential): not sent; 503.
  'skipped_credential',
] as const;
export type FeedGoNodeProxyOutcome = (typeof FEED_GO_NODE_PROXY_OUTCOMES)[number];

/** The routes (`route`): the tRPC procedure, or the REST route's name. */
export const FEED_GO_NODE_PROXY_ROUTE_LABELS = [
  'image.getImagesAsPostsInfinite',
  'model.getAll',
  'image.getInfinite',
  'v1-images',
  'v1-models',
  'v1-models-id',
  'site-search',
] as const;
export type FeedGoNodeProxyRouteLabel = (typeof FEED_GO_NODE_PROXY_ROUTE_LABELS)[number];

/** `reason` for a hand-back: feed-go's reason when it reads as one, else `other`; `none` otherwise. */
export function nodeProxyReasonLabel(outcome: FeedGoNodeProxyOutcome, reason?: string): string {
  if (outcome !== 'fallback') return 'none';
  return reason && REASON_PATTERN.test(reason) ? reason : 'other';
}

const OUTCOMES = 'civitai_app_feed_go_node_proxy_total';
const SECONDS = 'civitai_app_feed_go_node_proxy_call_seconds';

const outcomeCounter = registerInstrumentationMetric(
  OUTCOMES,
  () =>
    new client.Counter({
      name: OUTCOMES,
      help:
        "Calls to feed-go's node-proxy endpoints (a route whose Node implementation is deleted), by " +
        'route, outcome (served, fallback, not_found, rejected, timeout, error, off, ' +
        "skipped_credential) and, for a fallback, feed-go's hand-back reason (other when unreadable; " +
        'none otherwise). Every outcome but served is answered with a 503.',
      labelNames: ['route', 'outcome', 'reason'],
      registers: [instrumentationRegistry],
    })
);

const callSeconds = registerInstrumentationMetric(
  SECONDS,
  () =>
    new client.Histogram({
      name: SECONDS,
      help:
        'Wall time of one call to a feed-go node-proxy endpoint, by route and outcome (served, ' +
        'fallback, not_found, rejected, timeout, error); a served call excludes reading its answer.',
      labelNames: ['route', 'outcome'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 90],
      registers: [instrumentationRegistry],
    })
);

// Seed every fixed series at 0 so "none" reads as 0 rather than as an absent series.
try {
  for (const route of FEED_GO_NODE_PROXY_ROUTE_LABELS) {
    for (const outcome of FEED_GO_NODE_PROXY_OUTCOMES) {
      if (outcome !== 'fallback') outcomeCounter.inc({ route, outcome, reason: 'none' }, 0);
    }
  }
} catch {
  /* never throw from telemetry */
}

/** Count one call's outcome. Never throws. */
export function recordFeedGoNodeProxy(
  route: FeedGoNodeProxyRouteLabel,
  outcome: FeedGoNodeProxyOutcome,
  reason?: string
): void {
  try {
    outcomeCounter.inc({ route, outcome, reason: nodeProxyReasonLabel(outcome, reason) });
  } catch {
    /* never throw from telemetry */
  }
}

/** Observe one call's wall time. Never throws. */
export function observeFeedGoNodeProxyCall(
  route: FeedGoNodeProxyRouteLabel,
  outcome: FeedGoNodeProxyOutcome,
  seconds: number
): void {
  try {
    callSeconds.observe({ route, outcome }, seconds);
  } catch {
    /* never throw from telemetry */
  }
}
