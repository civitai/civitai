import client from 'prom-client';
import { instrumentationRegistry, registerInstrumentationMetric } from '@civitai/telemetry/client';

// ---------------------------------------------------------------------------
// The thin forwarder to the Go feed service (see `~/server/trpc/feed-go-forwarder.ts`)
// ---------------------------------------------------------------------------
//
// Loaded lazily by that module. Every label is from a fixed set, except `reason`, the Go service's own
// hand-back reason (a code-defined set there), checked against REASON_PATTERN and `other` otherwise.
// Nothing is derived from the URL, the input or the viewer.

/** A Go feed service hand-back reason as it may appear on a label. */
export const REASON_PATTERN = /^[a-z0-9][A-Za-z0-9-]{0,63}$/;

/** What became of one forwarded call. */
export const FEED_GO_FORWARD_OUTCOMES = [
  // The Go service answered the route with a 200 (or Next's 304 to a conditional request).
  'served',
  // The Go service answered with another status of its own, no hand-back reason (a route's 4xx such as
  // `[id]`'s 404 or a fixed answer, the 451, a tRPC error, a 503 without a reason): passed on as is.
  'go_status',
  // The Go service did not compute it and answered its 503 (`reason`): written or thrown as is.
  'handed_back',
  // An answer that is not the route's (no x-feed-go-served: the mux's 404 of a release without the
  // route) or that does not decode: the app's 503.
  'rejected',
  // No answer within the route's timeout: the app's 503.
  'timeout',
  // The call failed: the app's 503.
  'error',
  // FEED_GO_PUBLIC_URL unset (or not an http(s) URL): nothing sent; the app's 503.
  'off',
] as const;
export type FeedGoForwardOutcome = (typeof FEED_GO_FORWARD_OUTCOMES)[number];

/** The outcomes of the call itself (the duration histogram's `outcome`). */
export const FEED_GO_FORWARD_CALL_OUTCOMES = ['answered', 'rejected', 'timeout', 'error'] as const;
export type FeedGoForwardCallOutcome = (typeof FEED_GO_FORWARD_CALL_OUTCOMES)[number];

/** The routes (`route`): the tRPC procedure, or the REST route's name. */
export const FEED_GO_FORWARD_ROUTE_LABELS = [
  'image.getImagesAsPostsInfinite',
  'model.getAll',
  'image.getInfinite',
  'v1-images',
  'v1-models',
  'v1-models-id',
  'site-search',
] as const;
export type FeedGoForwardRouteLabel = (typeof FEED_GO_FORWARD_ROUTE_LABELS)[number];

/** `reason` for a hand-back: the Go service's reason when it reads as one, else `other`; `none` otherwise. */
export function forwardReasonLabel(outcome: FeedGoForwardOutcome, reason?: string): string {
  if (outcome !== 'handed_back') return 'none';
  return reason && REASON_PATTERN.test(reason) ? reason : 'other';
}

const OUTCOMES = 'civitai_app_feed_go_forward_total';
const SECONDS = 'civitai_app_feed_go_forward_call_seconds';

const outcomeCounter = registerInstrumentationMetric(
  OUTCOMES,
  () =>
    new client.Counter({
      name: OUTCOMES,
      help:
        'Calls forwarded to the Go feed service by a route whose Node implementation is deleted, by ' +
        'route, outcome (served, go_status, handed_back, rejected, timeout, error, off) and, for ' +
        "handed_back, the Go service's reason (other when unreadable; none otherwise). served is a 200 (or " +
        '304); go_status passes on the status the Go route wrote; every other outcome is a 503.',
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
        'Wall time of one forwarded call to the Go feed service, by route and outcome (answered, ' +
        'rejected, timeout, error), the answer read whole.',
      labelNames: ['route', 'outcome'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 90],
      registers: [instrumentationRegistry],
    })
);

// Seed every fixed series at 0 so "none" reads as 0 rather than as an absent series.
try {
  for (const route of FEED_GO_FORWARD_ROUTE_LABELS) {
    for (const outcome of FEED_GO_FORWARD_OUTCOMES) {
      if (outcome !== 'handed_back') outcomeCounter.inc({ route, outcome, reason: 'none' }, 0);
    }
  }
} catch {
  /* never throw from telemetry */
}

/** Count one forwarded call's outcome. Never throws. */
export function recordFeedGoForward(
  route: FeedGoForwardRouteLabel,
  outcome: FeedGoForwardOutcome,
  reason?: string
): void {
  try {
    outcomeCounter.inc({ route, outcome, reason: forwardReasonLabel(outcome, reason) });
  } catch {
    /* never throw from telemetry */
  }
}

/** Observe one forwarded call's wall time. Never throws. */
export function observeFeedGoForwardCall(
  route: FeedGoForwardRouteLabel,
  outcome: FeedGoForwardCallOutcome,
  seconds: number
): void {
  try {
    callSeconds.observe({ route, outcome }, seconds);
  } catch {
    /* never throw from telemetry */
  }
}
