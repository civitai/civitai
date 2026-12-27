import { checkFixedWindowWith, type FixedWindowCounter } from '@civitai/redis';
import { logToAxiom } from '~/server/logging/client';
import type { RewardAccount } from '~/server/redis/caches';
import { rewardAccountCache } from '~/server/redis/caches';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import {
  setRewardsEligibility,
  SYSTEM_ACTOR_ID,
} from '~/server/services/rewards-eligibility.service';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Engagement rewards earn nothing for an email-only account younger than this. */
export const NEW_ACCOUNT_REWARD_HOLD_MS = 24 * HOUR;
/** This many reactions this soon after signup makes an account rewards-ineligible. */
export const SIGNUP_BURST_WINDOW_MS = 5 * MINUTE;
export const SIGNUP_BURST_REACTIONS = 20;

/** Which engagement a reward pays for; a `reaction` also counts toward the signup burst. */
export type EngagementKind = 'reaction' | 'action';

export function isInNewAccountHold(account: RewardAccount | undefined, now: number) {
  if (!account) return false;
  if (account.rewardsEligibility === 'Protected' || account.hasOAuth) return false;
  return now - account.createdAt < NEW_ACCOUNT_REWARD_HOLD_MS;
}

function isInSignupBurstWindow(account: RewardAccount | undefined, now: number) {
  if (!account || account.rewardsEligibility !== 'Eligible') return false;
  return now - account.createdAt < SIGNUP_BURST_WINDOW_MS;
}

async function getRewardAccount(userId: number) {
  return (await rewardAccountCache.fetch([userId]))[userId];
}

/** Whether `userId` earns nothing from an engagement reward right now. */
export async function isNewAccountRewardHeld(userId: number) {
  return isInNewAccountHold(await getRewardAccount(userId), Date.now());
}

/**
 * Counts a reaction toward the signup burst and, on the one that reaches it, makes the account
 * rewards-ineligible. Returns whether the account is now flagged by this call or an earlier one.
 */
export async function recordSignupReaction(userId: number) {
  const account = await getRewardAccount(userId);
  if (!isInSignupBurstWindow(account, Date.now())) return false;

  const window = await checkFixedWindowWith(
    redis as unknown as FixedWindowCounter,
    `${REDIS_KEYS.SIGNUP_REACTIONS}:${userId}`,
    SIGNUP_BURST_REACTIONS - 1,
    SIGNUP_BURST_WINDOW_MS / 1000
  );
  if (window.allowed) return false;

  const flagged = await setRewardsEligibility({
    userId,
    eligibility: 'Ineligible',
    actorId: SYSTEM_ACTOR_ID,
    // Never overrides a moderator's Protected, and runs the side effects once per account.
    onlyFrom: 'Eligible',
    location: 'rewards:signup-burst',
  });
  if (flagged)
    logToAxiom({ name: 'buzz-rewards', type: 'info', message: 'Signup burst flagged', userId });
  return true;
}
