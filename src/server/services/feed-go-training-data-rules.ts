import { redis, REDIS_KEYS } from '~/server/redis/client';
import { hSetWithTTL } from '~/server/redis/atomic';
import { trainingDataListingRulesId } from '~/server/services/training-data-restricted.service';

/**
 * Tells feed-go which Training Data listing rules the Node app lists by, so a public model API body
 * it serves (`GET /api/v1/models`, `GET /api/v1/models/[id]`) never lists a dataset by rules it has
 * not vouched for (apps/feed-go/DESIGN.md §16.8).
 *
 * The one writer is the `training-data-rules-live-writer` job (`refreshTrainingDataRulesLive`, every
 * minute on the jobs pool): it writes its build's rule set id (`trainingDataListingRulesId`) as a
 * field of one hash, each field expiring FEED_GO_TRAINING_DATA_RULES_TTL_MS after it was last
 * written. The handlers of the model routes write nothing. feed-go lists Training Data files only
 * while the hash's live fields are exactly its own id: two builds' fields (a jobs-pool rollout), none
 * (the job not running), or another build's makes it hand the request to Node, which answers by its
 * own rules.
 */

/** How long a build's field lives after its last write: well past the job's one-minute interval. */
export const FEED_GO_TRAINING_DATA_RULES_TTL_MS = 5 * 60_000;

/** Sets `field` of the hash to '1' and its TTL. */
function writeTrainingDataRulesLive(field: string, ttlMs: number) {
  return hSetWithTTL(redis, REDIS_KEYS.FEED_GO.TRAINING_DATA_RULES_LIVE, field, '1', ttlMs);
}

/**
 * Write this build's field now: the hash, field (`trainingDataListingRulesId`, read at write time),
 * value '1' and FEED_GO_TRAINING_DATA_RULES_TTL_MS, in one EVAL with no lock. Says what happened:
 * `write_failed` when the cache cluster refused it; a `rulesId` that throws propagates. The
 * `training-data-rules-live-writer` job calls this with no argument; `rulesId` is a parameter only so
 * a test can pass its own.
 */
export async function refreshTrainingDataRulesLive(
  rulesId: () => string = trainingDataListingRulesId
): Promise<'wrote' | 'write_failed'> {
  const field = rulesId();
  try {
    await writeTrainingDataRulesLive(field, FEED_GO_TRAINING_DATA_RULES_TTL_MS);
    return 'wrote';
  } catch {
    return 'write_failed';
  }
}
