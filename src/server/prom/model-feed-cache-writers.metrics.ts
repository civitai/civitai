// The `model-feed-cache-writers` job's writes (`~/server/jobs/model-feed-cache-writers`), one count
// per key per run by outcome, as `civitai_app_model_feed_cache_writes_total` (registerCounterWithLabels
// adds the `civitai_app_` prefix). Imported from `@civitai/telemetry/client` directly, like
// `home-block-l1.metrics.ts`, so the services it is recorded beside pull in no pool gauges.
//
// Why it exists: every write goes through the cluster-cache guard's best-effort write, so a refused
// write, a run that found the refresh lock held and a lock command that failed all end the job
// "successfully". The job's own
// success metric cannot tell them from a write that landed; this can.
import { registerCounterWithLabels } from '@civitai/telemetry/client';

export const MODEL_FEED_CACHE_WRITE_OUTCOMES = [
  'wrote',
  'lock_held',
  'lock_failed',
  'write_failed',
  'error',
] as const;
export type ModelFeedCacheWriteOutcome = (typeof MODEL_FEED_CACHE_WRITE_OUTCOMES)[number];

/** The keys the job writes, as their `key` label (bounded: one per key, not per id). */
export const MODEL_FEED_CACHE_WRITE_KEYS = [
  'personal-hot-lead-candidates',
  'new-creators:new_creators',
  'new-creators:new_creators-red',
  'new-creators:images-new',
  'new-creators:images-new-red',
] as const;
export type ModelFeedCacheWriteKey = (typeof MODEL_FEED_CACHE_WRITE_KEYS)[number];

export const modelFeedCacheWriteCounter = registerCounterWithLabels({
  name: 'model_feed_cache_writes_total',
  help:
    'model-feed-cache-writers job writes, by key and outcome: wrote (the write landed), lock_held ' +
    '(another writer held the refresh lock: nothing written), lock_failed (the lock command itself ' +
    'failed, as in a cache cluster outage: nothing written), write_failed (the cache cluster ' +
    'refused the write), error (the read before the write threw)',
  labelNames: ['key', 'outcome'] as const,
});

// Seed every series at 0, so "never wrote" reads as 0 and not as an absent series.
try {
  for (const key of MODEL_FEED_CACHE_WRITE_KEYS)
    for (const outcome of MODEL_FEED_CACHE_WRITE_OUTCOMES)
      modelFeedCacheWriteCounter.inc({ key, outcome }, 0);
} catch {
  /* never throw from telemetry */
}

/** Count one key's outcome. Never throws. */
export function countModelFeedCacheWrite(
  key: ModelFeedCacheWriteKey,
  outcome: ModelFeedCacheWriteOutcome
) {
  try {
    modelFeedCacheWriteCounter.inc({ key, outcome });
  } catch {
    /* never throw from telemetry */
  }
}
