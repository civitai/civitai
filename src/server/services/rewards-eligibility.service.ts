import { NotificationCategory } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { notifications } from '~/server/notifications/client';
import { userUpdateCounter } from '~/server/prom/client';
import { rewardAccountCache, userMultipliersCache } from '~/server/redis/caches';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { SYSTEM_ACTOR_ID } from '~/server/common/system-actor';
import { liftSignupBurstExclusion } from '~/server/services/metric-exclusion.service';
import { trackModActivity } from '~/server/services/moderator.service';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import type { RewardsEligibility } from '~/shared/utils/prisma/enums';

const eligibilityMessage: Record<RewardsEligibility, string> = {
  Eligible: 're-enabled',
  Ineligible: 'disabled due to suspicious activity',
  Protected: 're-enabled',
};

/**
 * Sets a user's rewards eligibility and runs what follows from it: the multiplier and reward-account
 * caches, the user's notification (none for a system change) and the ModActivity row. With
 * `onlyFrom`, the write applies only while the user is in that state, and nothing else runs when it
 * did not apply.
 * Returns whether the eligibility was written.
 */
export async function setRewardsEligibility({
  userId,
  eligibility,
  actorId,
  onlyFrom,
  location,
}: {
  userId: number;
  eligibility: RewardsEligibility;
  actorId: number;
  onlyFrom?: RewardsEligibility;
  location: string;
}) {
  const { count } = await dbWrite.user.updateMany({
    where: { id: userId, ...(onlyFrom ? { rewardsEligibility: onlyFrom } : {}) },
    data: { rewardsEligibility: eligibility, eligibilityChangedAt: new Date() },
  });
  if (count === 0) return false;

  userUpdateCounter?.inc({ location });

  await Promise.all([userMultipliersCache.refresh(userId), rewardAccountCache.refresh(userId)]);
  // A moderator's decision starts the signup burst count over, so an account they re-enable is not
  // flagged again by the images it reacted to before.
  if (actorId !== SYSTEM_ACTOR_ID) await clearSignupBurst(userId);
  // The burst rule also excluded the account from reaction metrics; a moderator re-enabling it
  // reverses that too (only the rule's own exclusion, never another one).
  if (actorId !== SYSTEM_ACTOR_ID && eligibility !== 'Ineligible')
    await liftBurstExclusion(userId, actorId);
  // No notice for the system actor: it would tell an automated account it was caught.
  if (actorId !== SYSTEM_ACTOR_ID) await notifyEligibilityChange(userId, eligibility);

  await trackModActivity(actorId, {
    entityType: 'user',
    entityId: userId,
    activity: 'setRewardsEligibility',
  });

  return true;
}

async function clearSignupBurst(userId: number) {
  try {
    await redis.del(`${REDIS_KEYS.SIGNUP_REACTED_IMAGES}:${userId}`);
  } catch (error) {
    logToAxiom({
      ...safeError(error),
      name: 'buzz-rewards',
      type: 'warning',
      message: 'Signup burst count not cleared',
      userId,
    });
  }
}

/** A stalled ClickHouse must not hold up the moderator's re-enable; the lift is abandoned past this. */
const LIFT_TIMEOUT_MS = 5_000;

async function liftBurstExclusion(userId: number, actorId: number) {
  try {
    await withTimeoutFallback(
      liftSignupBurstExclusion({ userId, actorUserId: actorId }),
      LIFT_TIMEOUT_MS,
      false,
      () =>
        logToAxiom({
          name: 'buzz-rewards',
          type: 'warning',
          message: 'Signup burst metric exclusion lift timed out',
          userId,
        })
    );
  } catch (error) {
    logToAxiom({
      ...safeError(error),
      name: 'buzz-rewards',
      type: 'warning',
      message: 'Signup burst metric exclusion not lifted',
      userId,
    });
  }
}

// The notifications client rather than notification.service, whose type registry this would pull
// into every module that imports a reward.
function notifyEligibilityChange(userId: number, eligibility: RewardsEligibility) {
  return notifications
    .createNotification({
      userId,
      category: NotificationCategory.System,
      type: 'system-announcement',
      key: `system-announcement:rewards:${crypto.randomUUID()}`,
      details: {
        message: `Your Buzz rewards have been ${eligibilityMessage[eligibility]}.`,
        url: '/user/buzz-dashboard',
      },
    })
    .catch((error: Error) =>
      logToAxiom({
        type: 'warning',
        name: 'rewards-eligibility-notification-failed',
        userId,
        message: error.message,
      })
    );
}
