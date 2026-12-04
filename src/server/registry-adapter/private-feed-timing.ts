/**
 * TIME TO LIVE of an authorized private stream (`private-feed.ts`): how long each step of one
 * subscription takes until its consumer holds everything, so a slow one names its slow step.
 *
 * Measured once per PRIVATE subscription: from the private feed's routing decision, once it has
 * resolved the stream as private (a snapshot), or from its `changes` (a resume), until the stream's
 * first poll is done, the moment it first sleeps: by then `live` is sent and, for a resume asking
 * for it, the first poll's `sync: 'done'` too. Later polls are not timed. A subscription that ends
 * first is finished then, with its outcome: `aborted` when its signal aborts (the consumer went
 * away, or its binding ended it, `slow_consumer` included), `error` when a step threw; a step still
 * in progress at an abort (the snapshot's send, `live`'s send, the first poll) is observed for the
 * time it had run.
 *
 * Three outputs, none naming a user, a client, an app, a collection or a token:
 *   - `registry_adapter_private_feed_step_seconds{step}`: every timed step, observed each time it
 *     runs (a snapshot runs `advance` twice, so `resolve` … `versions` are observed twice). Steps
 *     nest (`first_poll` holds the `store_save` it makes), so a sum across steps is not a total;
 *   - `registry_adapter_private_feed_time_to_live_seconds{outcome}`: the whole time, once per
 *     subscription, by outcome (`live`, `aborted`, `error`);
 *   - one log line per subscription whose whole time exceeds {@link SLOW_TO_LIVE_MS}, whatever its
 *     outcome, every step's summed milliseconds on it ({@link slowPrivateStreamLine}).
 */
import type { Registry } from 'prom-client';
import { Histogram } from 'prom-client';

/**
 * Every step, in the order a snapshot subscription meets them:
 *   - `route`: the catalog resolve that routes the subscription to the private feed (snapshot only);
 *   - `resolve`, `revoked`, `decide`, `run_gate`, `head`, `versions`, `documents`: one `advance`'s
 *     reads, in its order (`run_gate` only after an `apps_disabled` refusal, `revoked` only for a
 *     block-exchange token, `documents` only when the read digest moved);
 *   - `build`: turning the documents into entities (schema claims, revs: no I/O);
 *   - `store_save`, `store_load`: the snapshot store's write (a cursor) and read (a resume);
 *   - `entities_send`: between the snapshot's return and `changes`, the subscriber sending the
 *     snapshot's entities to the consumer, its flow control included;
 *   - `live_send`: between `changes` returning and its iterable's first read, the subscriber
 *     sending `live`, its flow control included;
 *   - `first_poll`: the first poll's changes and its `progress`, sent after `live` (a `store_save`
 *     it makes is in it, and observed on its own as well).
 */
export const PRIVATE_FEED_STEPS = [
  'route',
  'resolve',
  'revoked',
  'decide',
  'run_gate',
  'head',
  'versions',
  'documents',
  'build',
  'store_save',
  'store_load',
  'entities_send',
  'live_send',
  'first_poll',
] as const;
export type PrivateFeedStep = (typeof PRIVATE_FEED_STEPS)[number];

/** How a timed subscription ended its timing (see the file comment). */
export type PrivateFeedOutcome = 'live' | 'aborted' | 'error';

/** A subscription slower than this to go live logs one {@link slowPrivateStreamLine}. */
export const SLOW_TO_LIVE_MS = 2_000;

/** Seconds; from a cached read to well past a consumer's live wait. */
export const PRIVATE_FEED_STEP_BUCKETS = [
  0.001, 0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 40,
];

/** What the private feed reports its timings to (`PrivateFeedOptions.timing`). */
export type PrivateFeedTiming = {
  observe(step: PrivateFeedStep, seconds: number): void;
  /** The whole time, once per subscription, by how it ended. */
  observeTotal(outcome: PrivateFeedOutcome, seconds: number): void;
  /** Called with one line per subscription slower than {@link slowMs} to go live. */
  slow(line: string): void;
  /** {@link SLOW_TO_LIVE_MS} unless given. */
  slowMs?: number;
  /** Milliseconds, monotonic: `performance.now` unless given. */
  clock?: () => number;
};

/** The step and time-to-live histograms on `registry` (the adapter's one `/metrics`). */
export function createPrivateFeedTimingMetrics(registry: Registry) {
  const steps = new Histogram({
    name: 'registry_adapter_private_feed_step_seconds',
    help: 'Authorized private streams: seconds each step took before the stream went live (its first poll done), by step. Steps nest; their sum is not the time to live.',
    labelNames: ['step'],
    buckets: PRIVATE_FEED_STEP_BUCKETS,
    registers: [registry],
  });
  const total = new Histogram({
    name: 'registry_adapter_private_feed_time_to_live_seconds',
    help: 'Authorized private streams: seconds from routing (a snapshot) or changes (a resume) until the stream went live (its first poll done), once per subscription, by outcome: live, aborted (it ended first: the consumer went away or the binding ended it), error (a step threw).',
    labelNames: ['outcome'],
    buckets: PRIVATE_FEED_STEP_BUCKETS,
    registers: [registry],
  });
  return { steps, total };
}

/** {@link PrivateFeedTiming} over the histograms, logging slow subscriptions with `log`. */
export function privateFeedTiming(
  metrics: {
    steps: Pick<Histogram<'step'>, 'observe'>;
    total: Pick<Histogram<'outcome'>, 'observe'>;
  },
  log: (line: string) => void,
  slowMs: number = SLOW_TO_LIVE_MS
): PrivateFeedTiming {
  return {
    observe: (step, seconds) => metrics.steps.observe({ step }, seconds),
    observeTotal: (outcome, seconds) => metrics.total.observe({ outcome }, seconds),
    slow: log,
    slowMs,
  };
}

/**
 * The slow-subscription line: how it started and ended, its whole time and entity count, then each
 * step that ran, in {@link PRIVATE_FEED_STEPS} order, as whole milliseconds summed over its runs.
 */
export function slowPrivateStreamLine(
  mode: 'snapshot' | 'resume',
  outcome: PrivateFeedOutcome,
  totalMs: number,
  entities: number,
  steps: ReadonlyMap<PrivateFeedStep, number>
): string {
  const parts = PRIVATE_FEED_STEPS.filter((s) => steps.has(s)).map(
    (s) => `${s}=${Math.round(steps.get(s) ?? 0)}`
  );
  return `registry-adapter: slow private stream: mode=${mode} outcome=${outcome} elapsed_ms=${Math.round(
    totalMs
  )} entities=${entities} ${parts.join(' ')}`.trimEnd();
}

/** {@link PrivateFeedTiming.clock}, or `performance.now`. */
export const timingClock = (timing: PrivateFeedTiming): (() => number) =>
  timing.clock ?? (() => performance.now());

/** One subscription's timer (see the file comment). */
export type LiveTimer = ReturnType<typeof createLiveTimer>;

export function createLiveTimer(
  timing: PrivateFeedTiming,
  mode: 'snapshot' | 'resume',
  opts: {
    /** When its clock started; now unless given. */
    startedAt?: number;
    /** The subscription's signal: an abort before the stream is live finishes it `aborted`. */
    signal?: AbortSignal;
  } = {}
) {
  const clock = timingClock(timing);
  const startedAt = opts.startedAt ?? clock();
  const steps = new Map<PrivateFeedStep, number>();
  let entities = 0;
  // The phase in progress between the feed's own calls, and when it began.
  let snapshotDoneAt: number | null = null;
  let changesDoneAt: number | null = null;
  let firstPollAt: number | null = null;
  let finished = false;

  const record = (step: PrivateFeedStep, ms: number) => {
    if (finished) return;
    steps.set(step, (steps.get(step) ?? 0) + ms);
    timing.observe(step, ms / 1000);
  };

  /** Observes the whole time and logs a slow subscription. Once. */
  const finish = (outcome: PrivateFeedOutcome) => {
    if (finished) return;
    opts.signal?.removeEventListener('abort', onAbort);
    const total = clock() - startedAt;
    timing.observeTotal(outcome, total / 1000);
    finished = true;
    if (total > (timing.slowMs ?? SLOW_TO_LIVE_MS)) {
      timing.slow(slowPrivateStreamLine(mode, outcome, total, entities, steps));
    }
  };

  /** Ended before live: the phase in progress is observed for the time it ran. */
  function onAbort() {
    if (finished) return;
    const now = clock();
    if (snapshotDoneAt !== null) record('entities_send', now - snapshotDoneAt);
    if (changesDoneAt !== null) record('live_send', now - changesDoneAt);
    if (firstPollAt !== null) record('first_poll', now - firstPollAt);
    finish('aborted');
  }
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });

  return {
    mode,
    record,
    async time<T>(step: PrivateFeedStep, fn: () => Promise<T>): Promise<T> {
      const at = clock();
      try {
        return await fn();
      } finally {
        record(step, clock() - at);
      }
    },
    timeSync<T>(step: PrivateFeedStep, fn: () => T): T {
      const at = clock();
      try {
        return fn();
      } finally {
        record(step, clock() - at);
      }
    },
    /** The snapshot returned `n` entities; the subscriber now sends them. */
    snapshotDone(n: number) {
      entities = n;
      snapshotDoneAt = clock();
    },
    /** A resume's first poll read `n` entities. */
    count(n: number) {
      entities = n;
    },
    /** `changes` began: the snapshot's entities were sent. */
    changesStarted() {
      if (snapshotDoneAt !== null) record('entities_send', clock() - snapshotDoneAt);
      snapshotDoneAt = null;
    },
    /** `changes` returned: the subscriber now sends `live`. */
    changesDone() {
      changesDoneAt = clock();
    },
    /** The first poll began: `live` was sent. */
    followStarted() {
      const at = clock();
      if (changesDoneAt !== null) record('live_send', at - changesDoneAt);
      changesDoneAt = null;
      firstPollAt = at;
    },
    /** The first poll is done: the stream is live. */
    firstPollDone() {
      if (firstPollAt !== null) record('first_poll', clock() - firstPollAt);
      firstPollAt = null;
      finish('live');
    },
    /** A step threw before the stream was live. */
    failed() {
      finish('error');
    },
  };
}
