// The `training-data-rules-live-writer` job's writes (`~/server/jobs/training-data-rules-live-writer`),
// one count per key per run by outcome, as `civitai_app_training_data_rules_live_writes_total`
// (registerCounterWithLabels adds the `civitai_app_` prefix). Imported from `@civitai/telemetry/client`
// directly, like `profanity-blocklist-cache-writer.metrics.ts`.
//
// Why it exists: a write the cache cluster refused ends the job "successfully". The job's own success
// metric cannot tell it from a write that landed; this can. There is no lock outcome: the write it
// mirrors (`publishTrainingDataRulesLive`) takes no lock.
import { registerCounterWithLabels } from '@civitai/telemetry/client';

export const TRAINING_DATA_RULES_LIVE_WRITE_OUTCOMES = ['wrote', 'write_failed', 'error'] as const;
export type TrainingDataRulesLiveWriteOutcome =
  (typeof TRAINING_DATA_RULES_LIVE_WRITE_OUTCOMES)[number];

/** The keys the job writes, as their `key` label (one: the rule-set hash). */
export const TRAINING_DATA_RULES_LIVE_WRITE_KEYS = ['training-data-rules-live'] as const;
export type TrainingDataRulesLiveWriteKey = (typeof TRAINING_DATA_RULES_LIVE_WRITE_KEYS)[number];

export const trainingDataRulesLiveWriteCounter = registerCounterWithLabels({
  name: 'training_data_rules_live_writes_total',
  help:
    'training-data-rules-live-writer job writes, by key and outcome: wrote (the write landed), ' +
    'write_failed (the cache cluster refused the write), error (reading the rule set id threw)',
  labelNames: ['key', 'outcome'] as const,
});

// Seed every series at 0, so "never wrote" reads as 0 and not as an absent series.
try {
  for (const key of TRAINING_DATA_RULES_LIVE_WRITE_KEYS)
    for (const outcome of TRAINING_DATA_RULES_LIVE_WRITE_OUTCOMES)
      trainingDataRulesLiveWriteCounter.inc({ key, outcome }, 0);
} catch {
  /* never throw from telemetry */
}

/** Count one key's outcome. Never throws. */
export function countTrainingDataRulesLiveWrite(
  key: TrainingDataRulesLiveWriteKey,
  outcome: TrainingDataRulesLiveWriteOutcome
) {
  try {
    trainingDataRulesLiveWriteCounter.inc({ key, outcome });
  } catch {
    /* never throw from telemetry */
  }
}
