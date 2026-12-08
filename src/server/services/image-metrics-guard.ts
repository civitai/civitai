import { AsyncLocalStorage } from 'node:async_hooks';
import { env } from '~/env/server';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { registerCounterWithLabels, registerGaugeWithLabels } from '~/server/prom/client';
import { createCachedFlagGate, readFliptSwitch } from '~/server/utils/otel-withspan-gate';
import type { IClickhouseClient } from '../../../event-engine-common/types/package-stubs';

/**
 * Bounds on the image page's ClickHouse metric read, behind the `image-metrics-ssr-guard` flag.
 *
 * `ssr` is the page's server render: a short budget, after which the page renders with stats
 * unknown and the browser fills them in. `fill` is that fill-in and the client's own image reads:
 * the long budget. Each mode has its own per-process bulkhead (never queues) and circuit breaker,
 * so the short SSR budget tripping its breaker does not stop the fill-in.
 */
export type ImageMetricsReadMode = 'ssr' | 'fill';

export const BREAKER_WINDOW_MS = 10_000;
export const BREAKER_MIN_READS = 20;
export const BREAKER_FAILURE_RATIO = 0.5;
export const BREAKER_OPEN_MS = 30_000;

export type BreakerState = 'closed' | 'open' | 'half_open';
/** `read`: a normal read. `probe`: the one read a half-open breaker lets through. */
export type BreakerAdmission = 'read' | 'probe';

export type CircuitBreaker = {
  admit: () => BreakerAdmission | null;
  record: (ok: boolean, admission: BreakerAdmission) => void;
  /** Hand back an admission whose read never ran. */
  cancel: (admission: BreakerAdmission) => void;
  state: () => BreakerState;
};

export function createCircuitBreaker({
  windowMs = BREAKER_WINDOW_MS,
  minReads = BREAKER_MIN_READS,
  failureRatio = BREAKER_FAILURE_RATIO,
  openMs = BREAKER_OPEN_MS,
  now = () => Date.now(),
}: {
  windowMs?: number;
  minReads?: number;
  failureRatio?: number;
  openMs?: number;
  now?: () => number;
} = {}): CircuitBreaker {
  // Ten buckets over the window: O(1) per read at any read rate.
  const BUCKETS = 10;
  const bucketMs = windowMs / BUCKETS;
  const buckets = Array.from({ length: BUCKETS }, () => ({ index: -1, total: 0, failed: 0 }));
  let state: BreakerState = 'closed';
  let openedAt = 0;
  let probeInFlight = false;

  const clearWindow = () => {
    for (const bucket of buckets) bucket.index = -1;
  };
  const current = () => {
    if (state === 'open' && now() - openedAt >= openMs) state = 'half_open';
    return state;
  };
  const trip = (at: number) => {
    state = 'open';
    openedAt = at;
    clearWindow();
  };

  return {
    admit: () => {
      const s = current();
      if (s === 'closed') return 'read';
      if (s === 'half_open' && !probeInFlight) {
        probeInFlight = true;
        return 'probe';
      }
      return null;
    },
    record: (ok, admission) => {
      const at = now();
      if (admission === 'probe') {
        probeInFlight = false;
        if (ok) {
          state = 'closed';
          clearWindow();
        } else trip(at);
        return;
      }
      // A read admitted before the breaker opened says nothing new about a breaker already open.
      if (state !== 'closed') return;
      const index = Math.floor(at / bucketMs);
      const bucket = buckets[index % BUCKETS];
      if (bucket.index !== index) Object.assign(bucket, { index, total: 0, failed: 0 });
      bucket.total += 1;
      if (!ok) bucket.failed += 1;
      let total = 0;
      let failed = 0;
      for (const b of buckets) {
        if (b.index <= index - BUCKETS) continue;
        total += b.total;
        failed += b.failed;
      }
      if (total >= minReads && failed / total > failureRatio) trip(at);
    },
    cancel: (admission) => {
      if (admission === 'probe') probeInFlight = false;
    },
    state: current,
  };
}

export type Bulkhead = { tryAcquire: () => (() => void) | null };

/** A concurrency cap that never queues: full answers null at once. */
export function createBulkhead(limit: () => number): Bulkhead {
  let active = 0;
  return {
    tryAcquire: () => {
      if (active >= limit()) return null;
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active -= 1;
      };
    },
  };
}

type GuardState = {
  breakers: Record<ImageMetricsReadMode, CircuitBreaker>;
  bulkheads: Record<ImageMetricsReadMode, Bulkhead>;
};

// Per process, not per module graph: the server evaluates this module once per bundler graph, and
// a cap held per graph would multiply the limit.
declare global {
  // eslint-disable-next-line no-var
  var __civitaiImageMetricsGuard: GuardState | undefined;
}

const guardState = () =>
  (globalThis.__civitaiImageMetricsGuard ??= {
    breakers: { ssr: createCircuitBreaker(), fill: createCircuitBreaker() },
    bulkheads: {
      ssr: createBulkhead(() => env.IMAGE_METRICS_SSR_MAX_CONCURRENT ?? 4),
      fill: createBulkhead(() => env.IMAGE_METRICS_FILL_MAX_CONCURRENT ?? 16),
    },
  });

const readsCounter = registerCounterWithLabels({
  name: 'image_metrics_guard_reads_total',
  help: 'Guarded image-metrics ClickHouse reads (image-metrics-ssr-guard), by mode and outcome: ok, timeout and error ran; breaker_open and bulkhead_full were rejected without reaching ClickHouse; cache_only was a signed-out client read served from the cache alone (image-metrics-anon-guard)',
  labelNames: ['mode', 'outcome'] as const,
});

const breakerGauge = registerGaugeWithLabels({
  name: 'image_metrics_guard_breaker_state',
  help: 'Guarded image-metrics read circuit breaker, by mode: 0 closed, 1 half-open, 2 open',
  labelNames: ['mode'] as const,
});

const BREAKER_STATE_VALUE: Record<BreakerState, number> = { closed: 0, half_open: 1, open: 2 };

export type GuardedReadOutcome = 'ok' | 'timeout' | 'error' | 'breaker_open' | 'bulkhead_full';
export type GuardedReadResult<T> =
  | { ok: true; value: T }
  | { ok: false; outcome: Exclude<GuardedReadOutcome, 'ok'>; error?: unknown };

/**
 * The per-query cap a `fill` read sends with `image-metrics-fill-query-cap` on. ClickHouse refuses a
 * query (TOO_MANY_SIMULTANEOUS_QUERIES) when its login already runs this many, counting every query
 * of the login, while a query without it keeps the login's profile cap. So fill reads stop at 24
 * running per server and the rest of the profile's cap stays free for server renders and the
 * login's other clients. Must stay within the login's SET constraint, [1, 64].
 */
export const FILL_MAX_CONCURRENT_QUERIES_FOR_USER = 24;

type GuardedReadContext = {
  signal: AbortSignal;
  clickhouseSettings?: Record<string, number>;
};

const guardedReadStore = new AsyncLocalStorage<GuardedReadContext>();

/**
 * `client` with the running guarded read's abort signal on every query, so a read the guard gives
 * up on closes its HTTP request. With `sendsSettings`, also its ClickHouse settings (the fill read's
 * per-query cap) merged over the query's own: only for the dedicated metrics login, whose profile
 * allows that SET; another login may refuse it. Outside a guarded read it passes every query
 * through unchanged.
 */
export function withGuardedReadAbortSignal(
  client: IClickhouseClient,
  { sendsSettings = false }: { sendsSettings?: boolean } = {}
): IClickhouseClient {
  return {
    query: (params) => {
      const context = guardedReadStore.getStore();
      if (!context) return client.query(params);
      return client.query({
        ...params,
        ...(params.abort_signal ? {} : { abort_signal: context.signal }),
        ...(sendsSettings && context.clickhouseSettings
          ? {
              clickhouse_settings: { ...params.clickhouse_settings, ...context.clickhouseSettings },
            }
          : {}),
      });
    },
  };
}

/**
 * Run `read` under `mode`'s breaker and bulkhead, for at most `timeoutMs`. With `abortOnTimeout`,
 * its ClickHouse queries are aborted past the deadline; without it they run on and still fill the
 * cache, holding the slot. With `cancelAfter`, they are aborted once the read settles too,
 * so nothing it started in the background (a repopulate) keeps running.
 *
 * The bulkhead slot is held until `read` itself settles, not until this returns, so the cap counts
 * the reads still running.
 */
export async function runGuardedImageMetricsRead<T>(
  mode: ImageMetricsReadMode,
  timeoutMs: number,
  read: () => Promise<T>,
  {
    abortOnTimeout = true,
    cancelAfter = false,
  }: { abortOnTimeout?: boolean; cancelAfter?: boolean } = {}
): Promise<GuardedReadResult<T>> {
  const { breakers, bulkheads } = guardState();
  const breaker = breakers[mode];
  const finish = <R extends GuardedReadResult<T>>(result: R): R => {
    readsCounter.inc({ mode, outcome: result.ok ? 'ok' : result.outcome });
    breakerGauge.set({ mode }, BREAKER_STATE_VALUE[breaker.state()]);
    return result;
  };

  const admission = breaker.admit();
  if (!admission) return finish({ ok: false, outcome: 'breaker_open' });
  const release = bulkheads[mode].tryAcquire();
  if (!release) {
    breaker.cancel(admission);
    return finish({ ok: false, outcome: 'bulkhead_full' });
  }

  const controller = new AbortController();
  let work: Promise<T>;
  try {
    const clickhouseSettings =
      mode === 'fill' && imageMetricsFillQueryCapEnabled()
        ? { max_concurrent_queries_for_user: FILL_MAX_CONCURRENT_QUERIES_FOR_USER }
        : undefined;
    work = guardedReadStore.run({ signal: controller.signal, clickhouseSettings }, read);
  } catch (error) {
    work = Promise.reject(error);
  }
  void work.then(release, release);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const settled = await Promise.race([work.then((value) => ({ value })), deadline]);
    if (settled === 'timeout') {
      if (abortOnTimeout) controller.abort();
      breaker.record(false, admission);
      return finish({ ok: false, outcome: 'timeout' });
    }
    breaker.record(true, admission);
    return finish({ ok: true, value: settled.value });
  } catch (error) {
    breaker.record(false, admission);
    return finish({ ok: false, outcome: 'error', error });
  } finally {
    clearTimeout(timer);
    if (cancelAfter) controller.abort();
  }
}

/** Whether `mode`'s breaker is open now: no guarded read of that mode reaches ClickHouse. */
export function imageMetricsBreakerOpen(mode: ImageMetricsReadMode) {
  return guardState().breakers[mode].state() === 'open';
}

const readGuardFlag = readFliptSwitch(() => FLIPT_FEATURE_FLAGS.IMAGE_METRICS_SSR_GUARD);
const guardGate = createCachedFlagGate(readGuardFlag);

/** `image-metrics-ssr-guard`, read at most once per 5s per process; unknown or a throw reads as OFF. */
export const imageMetricsGuardEnabled = () => guardGate();

const fillQueryCapGate = createCachedFlagGate(
  readFliptSwitch(() => FLIPT_FEATURE_FLAGS.IMAGE_METRICS_FILL_QUERY_CAP)
);

/** `image-metrics-fill-query-cap`, read at most once per 5s per process; unknown or a throw reads as OFF. */
export const imageMetricsFillQueryCapEnabled = () => fillQueryCapGate();

const readAnonGuardFlag = readFliptSwitch(() => FLIPT_FEATURE_FLAGS.IMAGE_METRICS_ANON_GUARD);
const anonGuardGate = createCachedFlagGate(readAnonGuardFlag);

/** `image-metrics-anon-guard`, read at most once per 5s per process; unknown or a throw reads as OFF. */
export const imageMetricsAnonGuardEnabled = () => anonGuardGate();

/** A signed-out client read answered from the metrics cache alone (`image-metrics-anon-guard`). */
export const countCacheOnlyImageMetricsRead = () =>
  readsCounter.inc({ mode: 'fill', outcome: 'cache_only' });
