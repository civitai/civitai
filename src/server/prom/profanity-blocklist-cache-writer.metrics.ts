// The `profanity-blocklist-cache-writer` job's writes (`~/server/jobs/profanity-blocklist-cache-writer`),
// one count per key per run by outcome, as `civitai_app_profanity_blocklist_cache_writes_total`
// (registerCounterWithLabels adds the `civitai_app_` prefix). Imported from `@civitai/telemetry/client`
// directly, like `model-feed-cache-writers.metrics.ts`.
//
// Why it exists: the write goes through the cluster-cache guard's best-effort write, so a refused
// write ends the job "successfully". The job's own success metric cannot tell it from a write that
// landed; this can. There is no lock outcome: the write it mirrors (the on-demand populate in
// `readBlocklistWithSource`) takes no lock.
import { registerCounterWithLabels } from '@civitai/telemetry/client';

export const PROFANITY_BLOCKLIST_CACHE_WRITE_OUTCOMES = ['wrote', 'write_failed', 'error'] as const;
export type ProfanityBlocklistCacheWriteOutcome =
  (typeof PROFANITY_BLOCKLIST_CACHE_WRITE_OUTCOMES)[number];

/** The blocklist types the job writes, as their `key` label. */
export const PROFANITY_BLOCKLIST_CACHE_WRITE_KEYS = [
  'ProfanityWord',
  'ProfanityBenignWord',
] as const;
export type ProfanityBlocklistCacheWriteKey = (typeof PROFANITY_BLOCKLIST_CACHE_WRITE_KEYS)[number];

export const profanityBlocklistCacheWriteCounter = registerCounterWithLabels({
  name: 'profanity_blocklist_cache_writes_total',
  help:
    'profanity-blocklist-cache-writer job writes, by blocklist type and outcome: wrote (the write ' +
    'landed), write_failed (the cache cluster refused the write), error (the database read before ' +
    'the write threw)',
  labelNames: ['key', 'outcome'] as const,
});

// Seed every series at 0, so "never wrote" reads as 0 and not as an absent series.
try {
  for (const key of PROFANITY_BLOCKLIST_CACHE_WRITE_KEYS)
    for (const outcome of PROFANITY_BLOCKLIST_CACHE_WRITE_OUTCOMES)
      profanityBlocklistCacheWriteCounter.inc({ key, outcome }, 0);
} catch {
  /* never throw from telemetry */
}

/** Count one key's outcome. Never throws. */
export function countProfanityBlocklistCacheWrite(
  key: ProfanityBlocklistCacheWriteKey,
  outcome: ProfanityBlocklistCacheWriteOutcome
) {
  try {
    profanityBlocklistCacheWriteCounter.inc({ key, outcome });
  } catch {
    /* never throw from telemetry */
  }
}
