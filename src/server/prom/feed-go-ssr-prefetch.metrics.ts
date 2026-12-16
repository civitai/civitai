import client from 'prom-client';
import { instrumentationRegistry, registerInstrumentationMetric } from '@civitai/telemetry/client';
import { parseVerifiedBotHeader, VERIFIED_BOT_HEADER } from '~/server/utils/bot-detection/header';
import type { SsrPrefetchCallInput } from '~/server/prom/ssr-prefetch-calls.metrics';
import { ssrPrefetchRequest } from '~/server/prom/ssr-prefetch-calls.metrics';

// ---------------------------------------------------------------------------
// SSR prefetch via feed-go (see `~/server/trpc/feed-go-ssr-prefetch.ts`)
// ---------------------------------------------------------------------------
//
// Loaded lazily by that module (a page imports it, and must not pull prom-client into its client
// test graph). Every label comes from a fixed set, except `reason`, which is feed-go's own fallback
// reason for a hand-back: a code-defined set in feed-go (its literal fallback reasons and the
// `input-<key>` reasons of the procedure's known keys), checked against REASON_PATTERN here and
// `other` otherwise. `request` is the page request's kind (`ssrPrefetchRequest`) and `bot_class` its
// verified-crawler class; nothing else is derived from the URL, the input or the viewer.
//
// The Node resolver's own prefetches are `civitai_app_ssr_prefetch_calls_total{path="image.getInfinite"}`
// (ssr-prefetch-calls.metrics.ts): a served answer is not one of them.

/**
 * What became of a page prefetch the prefetch via feed-go applies to (`FEED_GO_SHADOW_URL`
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
  // The request's entity is outside the procedure's rollout (`feed-go-ssr-prefetch-infinite`,
  // `feed-go-ssr-prefetch-user-creator`, `feed-go-ssr-prefetch-hidden-prefs`,
  // `feed-go-ssr-prefetch-generation-data`): Node's resolver.
  'flag_off',
  // The request carries an API credential (feed-go is sent only its presence and hands it back):
  // Node's resolver, without asking.
  'skipped_credential',
  // A bot-cache candidate (its render may be stored and served to others): Node's resolver, without
  // asking, until the crawler class's SSR parity is clean.
  'skipped_bot_cache',
  // FEED_GO_SSR_PREFETCH_MAX_IN_FLIGHT calls were already open in this process: Node's resolver,
  // without asking.
  'overload',
  // Inside the rollout, but the page's viewer is one feed-go only hands back (image.getGenerationData:
  // signed out, or a moderator): Node's resolver, without asking.
  'skipped_viewer',
  // Taken for parity (FEED_GO_SSR_PREFETCH_PARITY_RATE): Node's resolver seeded the state, and its
  // value was handed to the shadow sampler as an `infinite` sample (feed-go compares it).
  // image.getInfinite only; `skipped_bot_cache` likewise.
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

/** The procedures this prefetch covers (`procedure`). */
export const FEED_GO_SSR_PREFETCH_PROCEDURES = [
  'image.getInfinite',
  'user.getCreator',
  'hiddenPreferences.getHidden',
  'image.getGenerationData',
] as const;
export type FeedGoSsrPrefetchProcedure = (typeof FEED_GO_SSR_PREFETCH_PROCEDURES)[number];

/** A feed-go fallback reason as it may appear on a label. */
export const REASON_PATTERN = /^[a-z0-9][A-Za-z0-9-]{0,63}$/;

/** `reason` for a hand-back: feed-go's reason when it reads as one, else `other`; `none` otherwise. */
export function reasonLabel(outcome: FeedGoSsrPrefetchOutcome, reason: string | undefined): string {
  if (outcome !== 'fallback') return 'none';
  return reason && REASON_PATTERN.test(reason) ? reason : 'other';
}

const OUTCOMES = 'civitai_app_feed_go_ssr_prefetch_total';
const SECONDS = 'civitai_app_feed_go_ssr_prefetch_call_seconds';

const outcomeCounter = registerInstrumentationMetric(
  OUTCOMES,
  () =>
    new client.Counter({
      name: OUTCOMES,
      help:
        'Page prefetches (getServerSideProps) the SSR prefetch via feed-go applies to, by procedure, ' +
        'outcome (served, fallback, not_found, rejected, timeout, error, flag_off, skipped_credential, ' +
        'skipped_bot_cache, overload, skipped_viewer, ' +
        "parity) and, for a fallback, feed-go's hand-back reason (other when unreadable; none otherwise), " +
        'request (document, next_data, api, none) and bot_class (googlebot, bingbot, none). Counted ' +
        'only with FEED_GO_SHADOW_URL set.',
      labelNames: ['procedure', 'outcome', 'reason', 'request', 'bot_class'],
      registers: [instrumentationRegistry],
    })
);

const callSeconds = registerInstrumentationMetric(
  SECONDS,
  () =>
    new client.Histogram({
      name: SECONDS,
      help:
        "Wall time of one call to feed-go's SSR serve endpoint from a page prefetch (the serving " +
        'path), by procedure and outcome (served, fallback, not_found, rejected, timeout, error); ' +
        'request and bot_class as on civitai_app_feed_go_ssr_prefetch_total; a served call includes ' +
        'reading and decoding its answer.',
      labelNames: ['procedure', 'outcome', 'request', 'bot_class'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
      registers: [instrumentationRegistry],
    })
);

const REQUESTS = ['document', 'next_data', 'api', 'none'] as const;
const BOT_CLASSES = ['googlebot', 'bingbot', 'none'] as const;

// Seed every fixed series at 0 so "none" reads as 0 rather than as an absent series.
try {
  for (const procedure of FEED_GO_SSR_PREFETCH_PROCEDURES) {
    for (const request of REQUESTS) {
      for (const bot_class of BOT_CLASSES) {
        for (const outcome of FEED_GO_SSR_PREFETCH_OUTCOMES) {
          if (outcome !== 'fallback') {
            outcomeCounter.inc({ procedure, outcome, reason: 'none', request, bot_class }, 0);
          }
        }
      }
    }
  }
} catch {
  /* never throw from telemetry */
}

/**
 * The page request's `request` (document, next_data, api, none: `ssrPrefetchRequest`, the labels of
 * civitai_app_ssr_prefetch_calls_total) and `bot_class` (the verified-crawler header the app decided).
 */
export function requestLabels(req: SsrPrefetchCallInput['req']) {
  return {
    request: ssrPrefetchRequest(req),
    bot_class: parseVerifiedBotHeader(req?.headers?.[VERIFIED_BOT_HEADER]) ?? 'none',
  };
}

/** Count one prefetch's outcome. Never throws. */
export function recordFeedGoSsrPrefetch(
  procedure: FeedGoSsrPrefetchProcedure,
  outcome: FeedGoSsrPrefetchOutcome,
  req: SsrPrefetchCallInput['req'],
  reason?: string
): void {
  try {
    outcomeCounter.inc({
      procedure,
      outcome,
      reason: reasonLabel(outcome, reason),
      ...requestLabels(req),
    });
  } catch {
    /* never throw from telemetry */
  }
}

/** Observe one call's wall time. Never throws. */
export function observeFeedGoSsrCall(
  procedure: FeedGoSsrPrefetchProcedure,
  outcome: FeedGoSsrCallOutcome,
  req: SsrPrefetchCallInput['req'],
  seconds: number
): void {
  try {
    callSeconds.observe({ procedure, outcome, ...requestLabels(req) }, seconds);
  } catch {
    /* never throw from telemetry */
  }
}
