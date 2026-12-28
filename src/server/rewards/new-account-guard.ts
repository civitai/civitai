import { dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { sAddWithExpireGe } from '~/server/redis/atomic';
import { rewardAccountCache } from '~/server/redis/caches';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { SYSTEM_ACTOR_ID } from '~/server/common/system-actor';
import { setRewardsEligibility } from '~/server/services/rewards-eligibility.service';

/** A signup burst: SIGNUP_BURST_IMAGES distinct images within SIGNUP_BURST_WINDOW_MS of account creation. */
export const SIGNUP_BURST_WINDOW_MS = 5 * 60 * 1000;
export const SIGNUP_BURST_IMAGES = 20;

/**
 * Counts an image reaction toward the signup burst and, once the account has reacted to
 * `SIGNUP_BURST_IMAGES` distinct images inside its first minutes, makes it rewards-ineligible.
 * Returns whether to withhold this reaction's reward: true when this call, or a concurrent one,
 * flagged the account. An account already Ineligible in the cache returns false (the reward's own
 * eligibility check withholds it). Fails open when the burst counter's Redis call fails: the
 * reaction is paid as usual. A failure reading the account or writing the flag throws, and
 * base.reward's fail-soft envelope skips this reaction's reward.
 */
export async function recordSignupImageReaction(userId: number, imageId: number) {
  const account = (await rewardAccountCache.fetch([userId]))[userId];
  if (!account || account.rewardsEligibility !== 'Eligible') return false;
  const windowEndsAt = account.createdAt + SIGNUP_BURST_WINDOW_MS;
  const now = Date.now();
  if (now >= windowEndsAt) return false;

  const key = `${REDIS_KEYS.SIGNUP_REACTED_IMAGES}:${userId}` as const;
  let images: number;
  try {
    // The window's end is fixed, so the never-shorten TTL only ever sets or keeps it.
    await sAddWithExpireGe(redis, key, String(imageId), Math.ceil((windowEndsAt - now) / 1000));
    images = await redis.sCard(key);
  } catch (error) {
    logToAxiom({
      name: 'buzz-rewards',
      type: 'warning',
      message: 'Signup burst counter unavailable',
      userId,
      ...safeError(error),
    });
    return false;
  }
  if (images < SIGNUP_BURST_IMAGES) return false;

  const flagged = await setRewardsEligibility({
    userId,
    eligibility: 'Ineligible',
    actorId: SYSTEM_ACTOR_ID,
    // Never overrides a moderator's Protected, and runs the side effects once per account.
    onlyFrom: 'Eligible',
    location: 'rewards:signup-burst',
  });
  if (flagged) {
    logToAxiom({ name: 'buzz-rewards', type: 'info', message: 'Signup burst flagged', userId });
    return true;
  }
  // Nothing written: the account left Eligible since it was cached. Withhold only if it is now
  // Ineligible (a concurrent reaction flagged it); a moderator's Protected is paid as usual.
  // primary: the write above just missed, so a replica may still answer the cached state.
  const current = await dbWrite.user.findUnique({
    where: { id: userId },
    select: { rewardsEligibility: true },
  });
  return current?.rewardsEligibility === 'Ineligible';
}
