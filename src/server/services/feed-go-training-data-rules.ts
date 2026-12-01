import { redis, REDIS_KEYS } from '~/server/redis/client';
import { hSetWithTTL } from '~/server/redis/atomic';
import { trainingDataListingRulesId } from '~/server/services/training-data-restricted.service';

/**
 * Tells feed-go which Training Data listing rules the Node builds answering the public model API
 * (`GET /api/v1/models`, `GET /api/v1/models/[id]`) list by, so a body it serves never lists a
 * dataset by rules other than those (apps/feed-go/DESIGN.md §16.8).
 *
 * Every process that answers one of those routes writes its rule set id
 * (`trainingDataListingRulesId`) as a field of one hash, each field expiring
 * FEED_GO_TRAINING_DATA_RULES_TTL_MS after the process last wrote it. feed-go lists Training Data
 * files only while the hash's live fields are exactly its own id: a build with other rules (a
 * rollout, a canary) still answering, or none having said, makes it hand the request to Node.
 *
 * Fire and forget: never awaited, never throws. A process writes at most once per
 * FEED_GO_TRAINING_DATA_RULES_EVERY_MS, or FEED_GO_TRAINING_DATA_RULES_RETRY_MS after a failed write.
 */

/** How long a build's field lives after its last write: well past the write interval. */
export const FEED_GO_TRAINING_DATA_RULES_TTL_MS = 5 * 60_000;

/** The least time between two writes from one process. */
export const FEED_GO_TRAINING_DATA_RULES_EVERY_MS = 60_000;

/**
 * How soon a process tries again after a write that failed. Short, because until this process's
 * field lands feed-go cannot see it: if another build's field is still live, feed-go would vouch
 * by that build's rules.
 */
export const FEED_GO_TRAINING_DATA_RULES_RETRY_MS = 5_000;

export type TrainingDataRulesPublisherDeps = {
  /** Sets `field` of the hash and its TTL (production: hSetWithTTL on the cache client). */
  write: (field: string, ttlMs: number) => Promise<unknown>;
  rulesId: () => string;
  now: () => number;
};

/** A throttled publisher. The module exports one wired to the cache client. */
export function createTrainingDataRulesPublisher(deps: TrainingDataRulesPublisherDeps) {
  let nextAt = 0;
  return function publish(): void {
    try {
      const now = deps.now();
      if (now < nextAt) return;
      nextAt = now + FEED_GO_TRAINING_DATA_RULES_EVERY_MS;
      deps.write(deps.rulesId(), FEED_GO_TRAINING_DATA_RULES_TTL_MS).catch(() => {
        // Not written: try again soon rather than a minute from now.
        nextAt = Math.min(nextAt, deps.now() + FEED_GO_TRAINING_DATA_RULES_RETRY_MS);
      });
    } catch {
      /* never throw from the handler */
    }
  };
}

/** Sets `field` of the hash to '1' and its TTL: the one write both writers below make. */
function writeTrainingDataRulesLive(field: string, ttlMs: number) {
  return hSetWithTTL(redis, REDIS_KEYS.FEED_GO.TRAINING_DATA_RULES_LIVE, field, '1', ttlMs);
}

/** Call on every request the public model routes answer. */
export const publishTrainingDataRulesLive = createTrainingDataRulesPublisher({
  write: writeTrainingDataRulesLive,
  // Read on each write, not at import, so a module that replaces the listing service loads this.
  rulesId: () => trainingDataListingRulesId(),
  now: Date.now,
});

/**
 * Write this build's field now, as `publishTrainingDataRulesLive` writes it: the same hash, field
 * (`trainingDataListingRulesId`, read at write time), value '1' and
 * FEED_GO_TRAINING_DATA_RULES_TTL_MS. Unlike the publisher it is awaited, skips the per-process
 * throttle (it neither reads nor moves the publisher's next write time) and says what happened:
 * `write_failed` when the cache cluster refused it; a `rulesId` that throws propagates. The
 * `training-data-rules-live-writer` job calls this with no argument so the field stays live without
 * a request to the public model routes; `rulesId` is a parameter only so a test can pass its own.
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
