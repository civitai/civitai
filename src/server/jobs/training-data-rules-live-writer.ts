import {
  countTrainingDataRulesLiveWrite,
  type TrainingDataRulesLiveWriteOutcome,
} from '~/server/prom/training-data-rules-live-writer.metrics';
import { refreshTrainingDataRulesLive } from '~/server/services/feed-go-training-data-rules';
import { createJob } from './job';

/**
 * Keeps this build's field of `feed-go:training-data-rules-live` (REDIS_KEYS.FEED_GO
 * .TRAINING_DATA_RULES_LIVE, a hash of Training Data rule set ids) live for the Go feed service,
 * which reads it before serving a public model API body that lists a Training Data file and never
 * writes it. Today only Node's handlers for `GET /api/v1/models` and `GET /api/v1/models/[id]` write
 * it (`publishTrainingDataRulesLive`); once both are deleted nothing would, and the Go service, which
 * vouches only while the hash's live fields are exactly its own id, would fail every such body closed
 * (`v1-models-training-data-drift`).
 *
 * It runs BESIDE that publisher and writes exactly what it writes (`refreshTrainingDataRulesLive`:
 * the same hash, field, value '1' and 5-minute field TTL, and, like the publisher, no lock), so it
 * changes no value a reader sees, only whether this build's field is there. Every minute: a field it
 * wrote lives 5 minutes, so it lapses only after four runs in a row fail to write it.
 *
 * The key's outcome is counted (`civitai_app_training_data_rules_live_writes_total{key,outcome}`),
 * because a write the cache refused ends the run without an error. Reading the rule set id throwing
 * is counted `error` and fails the run.
 */
export const trainingDataRulesLiveWriterJob = createJob(
  'training-data-rules-live-writer',
  '* * * * *',
  () => writeTrainingDataRulesLiveCounted()
);

/** The job's run: write the field and count the outcome. `refresh` is a parameter for tests only. */
export async function writeTrainingDataRulesLiveCounted(
  refresh: () => Promise<
    Exclude<TrainingDataRulesLiveWriteOutcome, 'error'>
  > = refreshTrainingDataRulesLive
) {
  let outcome: TrainingDataRulesLiveWriteOutcome;
  try {
    outcome = await refresh();
  } catch (err) {
    countTrainingDataRulesLiveWrite('training-data-rules-live', 'error');
    throw err;
  }
  countTrainingDataRulesLiveWrite('training-data-rules-live', outcome);
  return { 'training-data-rules-live': outcome };
}
