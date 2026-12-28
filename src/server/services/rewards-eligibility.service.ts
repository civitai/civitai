import { NotificationCategory } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { notifications } from '~/server/notifications/client';
import { userUpdateCounter } from '~/server/prom/client';
import { rewardAccountCache, userMultipliersCache } from '~/server/redis/caches';
import { trackModActivity } from '~/server/services/moderator.service';
import type { RewardsEligibility } from '~/shared/utils/prisma/enums';

/** The ModActivity actor for an eligibility change no moderator made. */
export const SYSTEM_ACTOR_ID = -1;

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
  // Silent for the system actor: a notice tells an automated account the moment it was caught.
  if (actorId !== SYSTEM_ACTOR_ID) await notifyEligibilityChange(userId, eligibility);

  await trackModActivity(actorId, {
    entityType: 'user',
    entityId: userId,
    activity: 'setRewardsEligibility',
  });

  return true;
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
