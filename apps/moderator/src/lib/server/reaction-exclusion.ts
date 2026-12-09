import type { ExclusionOutcome } from '$lib/reaction-exclusion';
import { listReactionAbuseExclusions, undoReactionAbuseExclusion } from './user-actions.service';

/**
 * The `abuse_detection_run.detector` the reaction-abuse service reports under. An `fp` verdict lifts
 * the exclusion only on this detector's findings: "not abuse" on another detector's finding says
 * nothing about the reactions the exclusion was for.
 */
export const REACTION_ABUSE_DETECTOR = 'reaction-abuse';

/**
 * Which of `userIds` are excluded now. `null` when that cannot be known — the list read failed, or it
 * hit its cap and one of `userIds` is not in it — which callers treat as "unknown", never as "not
 * excluded".
 */
export async function getExcludedUserIds(userIds: number[]): Promise<Set<number> | null> {
  const ids = [...new Set(userIds)];
  if (!ids.length) return new Set();
  const list = await listReactionAbuseExclusions();
  if (!list.ok) {
    console.error('[reaction-exclusion] exclusion read failed:', list.error);
    return null;
  }
  const excluded = new Set(ids.filter((id) => list.userIds.has(id)));
  if (list.truncated && excluded.size < ids.length) return null;
  return excluded;
}

/**
 * Lift the exclusion for whichever of `userIds` are excluded now, one request per account so a
 * failure is reported against the account it belongs to.
 */
export async function liftReactionExclusions(
  userIds: number[],
  actorModId: number
): Promise<ExclusionOutcome> {
  const excluded = await getExcludedUserIds(userIds);
  if (excluded === null) return { state: 'unknown' };
  if (excluded.size === 0) return { state: 'none' };

  const results = await Promise.all(
    [...excluded].map(async (userId) => ({
      userId,
      result: await undoReactionAbuseExclusion(userId, actorModId),
    }))
  );
  const cleared: number[] = [];
  const failed: { userId: number; error: string }[] = [];
  let warning: string | undefined;
  for (const { userId, result } of results) {
    if (result.ok) {
      cleared.push(userId);
      if (result.warning) warning = result.warning;
    } else failed.push({ userId, error: result.error });
  }
  return { state: 'done', cleared, failed, warning };
}
