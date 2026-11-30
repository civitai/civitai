import client from 'prom-client';
import { instrumentationRegistry, registerInstrumentationMetric } from '@civitai/telemetry/client';

// ---------------------------------------------------------------------------
// SSR prefetch via feed-go (see `~/server/trpc/feed-go-ssr-prefetch.ts`)
// ---------------------------------------------------------------------------
//
// Loaded lazily by that module (a page imports it, and must not pull prom-client into its client
// test graph). Every label comes from a fixed set, except `reason`, which is feed-go's own fallback
// reason for a hand-back: a code-defined set in feed-go (its literal fallback reasons and the
// `input-<key>` reasons of the procedure's known keys), checked against REASON_PATTERN here and
// `other` otherwise. Nothing is derived from the URL, the input or the viewer.
//
// The Node resolver's own prefetches are `civitai_app_ssr_prefetch_calls_total{path="image.getInfinite"}`
// (ssr-prefetch-calls.metrics.ts): a served answer is not one of them.

/**
 * What became of a page prefetch the switch applies to (`FEED_GO_SSR_PREFETCH_INFINITE` and the URL
 * set). The first six are the serving call's ends; the rest are decided before any call.
 */
export const FEED_GO_SSR_PREFETCH_OUTCOMES = [
  // feed-go answered: its value seeded the dehydrated state, Node's resolver did not run.
  'served',
  // feed-go handed it back (`reason`): Node's resolver ran.
  'fallback',
  // The endpoint is not there (a feed-go release without it): Node's resolver ran.
  'not_found',
  // Any other answer: Node's resolver ran.
  'rejected',
  // No answer within FEED_GO_SSR_PREFETCH_TIMEOUT_MS: Node's resolver ran.
  'timeout',
  // The call failed, or its answer did not decode: Node's resolver ran.
  'error',
  // The request's entity is outside the `feed-go-ssr-prefetch-infinite` rollout: Node's resolver.
  'flag_off',
  // The request carries an API credential (feed-go is sent only its presence and hands it back):
  // Node's resolver, without asking.
  'skipped_credential',
  // Taken for the parity compare (FEED_GO_SSR_PREFETCH_PARITY_RATE): Node's resolver seeded the
  // state, and feed-go's answer was compared with it (FEED_GO_SSR_PREFETCH_PARITY_RESULTS).
  'parity',
] as const;
export type FeedGoSsrPrefetchOutcome = (typeof FEED_GO_SSR_PREFETCH_OUTCOMES)[number];

/** The outcomes of one call to feed-go (the duration histogram's `outcome`). */
export const FEED_GO_SSR_CALL_OUTCOMES = [
  'served',
  'fallback',
  'not_found',
  'rejected',
  'timeout',
  'error',
] as const satisfies readonly FeedGoSsrPrefetchOutcome[];
export type FeedGoSsrCallOutcome = (typeof FEED_GO_SSR_CALL_OUTCOMES)[number];

/**
 * A parity compare's result: feed-go's decoded answer against Node's resolver's, both written as
 * superjson (shared references dropped), keys in any order. `membership`: the page's item ids differ
 * as a set; `order`: same ids, another order; `fields`: same ids in the same order (or no item list),
 * something else differs. `unsupported`: feed-go handed it back; `not_found` / `rejected` / `timeout` /
 * `error`: no answer to compare; `node_error`: Node's resolver threw; `dropped_overload`:
 * FEED_GO_SSR_PREFETCH_PARITY_MAX_IN_FLIGHT compares were already running (not taken).
 */
export const FEED_GO_SSR_PREFETCH_PARITY_RESULTS = [
  'match',
  'fields',
  'order',
  'membership',
  'unsupported',
  'not_found',
  'rejected',
  'timeout',
  'error',
  'node_error',
  'dropped_overload',
] as const;
export type FeedGoSsrPrefetchParityResult = (typeof FEED_GO_SSR_PREFETCH_PARITY_RESULTS)[number];

/** The procedures this prefetch covers (`procedure`). */
export const FEED_GO_SSR_PREFETCH_PROCEDURES = ['image.getInfinite'] as const;
export type FeedGoSsrPrefetchProcedure = (typeof FEED_GO_SSR_PREFETCH_PROCEDURES)[number];

/** A feed-go fallback reason as it may appear on a label. */
export const REASON_PATTERN = /^[a-z0-9][A-Za-z0-9-]{0,63}$/;

/** `reason` for a hand-back: feed-go's reason when it reads as one, else `other`; `none` otherwise. */
export function reasonLabel(outcome: FeedGoSsrPrefetchOutcome, reason: string | undefined): string {
  if (outcome !== 'fallback') return 'none';
  return reason && REASON_PATTERN.test(reason) ? reason : 'other';
}

const OUTCOMES = 'civitai_app_feed_go_ssr_prefetch_total';
const PARITY = 'civitai_app_feed_go_ssr_prefetch_parity_total';
const SECONDS = 'civitai_app_feed_go_ssr_prefetch_call_seconds';

const outcomeCounter = registerInstrumentationMetric(
  OUTCOMES,
  () =>
    new client.Counter({
      name: OUTCOMES,
      help:
        'Page prefetches (getServerSideProps) the SSR prefetch via feed-go applies to, by procedure, ' +
        'outcome (served, fallback, not_found, rejected, timeout, error, flag_off, skipped_credential, ' +
        "parity) and, for a fallback, feed-go's hand-back reason (other when unreadable; none otherwise). " +
        'Counted only with FEED_GO_SSR_PREFETCH_INFINITE=true or a parity rate, and FEED_GO_SHADOW_URL set.',
      labelNames: ['procedure', 'outcome', 'reason'],
      registers: [instrumentationRegistry],
    })
);

const parityCounter = registerInstrumentationMetric(
  PARITY,
  () =>
    new client.Counter({
      name: PARITY,
      help:
        "SSR prefetch parity compares (FEED_GO_SSR_PREFETCH_PARITY_RATE): feed-go's answer against " +
        "Node's resolver's for the same prefetch, by procedure and result (match, fields, order, " +
        'membership, unsupported, not_found, rejected, timeout, error, node_error, dropped_overload).',
      labelNames: ['procedure', 'result'],
      registers: [instrumentationRegistry],
    })
);

const callSeconds = registerInstrumentationMetric(
  SECONDS,
  () =>
    new client.Histogram({
      name: SECONDS,
      help:
        "Wall time of one call to feed-go's SSR serve endpoint from a page prefetch (serving or " +
        'parity), by procedure and outcome (served, fallback, not_found, rejected, timeout, error); ' +
        'a served call includes reading and decoding its answer.',
      labelNames: ['procedure', 'outcome'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
      registers: [instrumentationRegistry],
    })
);

// Seed every fixed series at 0 so "none" reads as 0 rather than as an absent series.
try {
  for (const procedure of FEED_GO_SSR_PREFETCH_PROCEDURES) {
    for (const outcome of FEED_GO_SSR_PREFETCH_OUTCOMES) {
      if (outcome !== 'fallback') outcomeCounter.inc({ procedure, outcome, reason: 'none' }, 0);
    }
    for (const result of FEED_GO_SSR_PREFETCH_PARITY_RESULTS) {
      parityCounter.inc({ procedure, result }, 0);
    }
  }
} catch {
  /* never throw from telemetry */
}

/** Count one prefetch's outcome. Never throws. */
export function recordFeedGoSsrPrefetch(
  procedure: FeedGoSsrPrefetchProcedure,
  outcome: FeedGoSsrPrefetchOutcome,
  reason?: string
): void {
  try {
    outcomeCounter.inc({ procedure, outcome, reason: reasonLabel(outcome, reason) });
  } catch {
    /* never throw from telemetry */
  }
}

/** Count one parity compare's result. Never throws. */
export function recordFeedGoSsrPrefetchParity(
  procedure: FeedGoSsrPrefetchProcedure,
  result: FeedGoSsrPrefetchParityResult
): void {
  try {
    parityCounter.inc({ procedure, result });
  } catch {
    /* never throw from telemetry */
  }
}

/** Observe one call's wall time. Never throws. */
export function observeFeedGoSsrCall(
  procedure: FeedGoSsrPrefetchProcedure,
  outcome: FeedGoSsrCallOutcome,
  seconds: number
): void {
  try {
    callSeconds.observe({ procedure, outcome }, seconds);
  } catch {
    /* never throw from telemetry */
  }
}
