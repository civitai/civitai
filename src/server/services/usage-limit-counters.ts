import type { NextApiRequest } from 'next';
import { dbRead } from '~/server/db/client';
import {
  countActiveUserChallenges,
  resolveChallengeCreateLimits,
} from '~/server/services/challenge-eligibility.service';
import { countActiveCrucibles } from '~/server/services/crucible-eligibility.service';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { countCreatorGiftClaims } from '~/server/services/gift-claim-count';
import { redis } from '~/server/redis/client';
import { getHighestTierSubscription } from '~/server/services/subscriptions.service';
import { stickerAutoTrackRunsKey } from '~/server/utils/sticker-auto-track';
import type { UsageLimitId } from '~/shared/constants/usage-limits';
import type { SessionUser } from '~/types/session';

/**
 * How many times the user used a limit in `[start, end)`, or for a `standing` limit how many are
 * running now. For a product limit that its own service enforces: `rateLimit()` buckets keep a
 * rolling day, so they cannot count it. `null` gives no row: the user cannot reach the feature.
 * `{ used, limit }` when the service resolves the limit from something the session lacks.
 */
export type UsageLimitCounter = (args: {
  user: SessionUser;
  req: NextApiRequest;
  start: Date;
  end: Date;
}) => Promise<number | { used: number; limit: number } | null>;

/**
 * The counters `/me/limits` uses for calendar-window and standing product limits. Such an entry
 * gets a row only once its enforcing service registers its counter here.
 */
export const usageLimitCounters: Partial<Record<UsageLimitId, UsageLimitCounter>> = {
  'gifts.monthly': async ({ user, req, start, end }) =>
    (await getFeatureFlagsAsync({ user, req })).modelGiftLinks
      ? countCreatorGiftClaims(dbRead, user.id, start, end)
      : null,
  // Moderators get null: their cap is STICKER_AUTO_TRACK_MODERATOR_DAILY_RUNS, not this entry's limit.
  'stickers.auto-track-daily': async ({ user, req, start }) =>
    !user.isModerator && (await getFeatureFlagsAsync({ user, req })).stickerAutoTrack
      ? Number((await redis.get(stickerAutoTrackRunsKey(user.id, start))) ?? 0)
      : null,
  // Challenges and crucibles are each held to the limit on their own, so the row shows the type
  // closest to it. The tier is the one enforcement reads (the subscription), not the session's.
  'challenges.active': async ({ user, req }) => {
    const features = await getFeatureFlagsAsync({ user, req });
    if (!features.userChallenges && !features.crucible) return null;
    const [subscription, challenges, crucibles] = await Promise.all([
      getHighestTierSubscription(user.id),
      features.userChallenges ? countActiveUserChallenges(user.id) : 0,
      // Moderators' crucibles are not limited.
      features.crucible && !user.isModerator ? countActiveCrucibles(user.id) : 0,
    ]);
    const { activeLimit } = await resolveChallengeCreateLimits(subscription?.tier);
    return activeLimit === null
      ? null
      : { used: Math.max(challenges, crucibles), limit: activeLimit };
  },
};

/** The UTC day or month containing `now`. */
export function calendarWindow(type: 'utc-day' | 'utc-month', now: number) {
  const d = new Date(now);
  const start =
    type === 'utc-day'
      ? new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
      : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const end =
    type === 'utc-day'
      ? new Date(start.getTime() + 24 * 60 * 60 * 1000)
      : new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  return { start, end };
}
