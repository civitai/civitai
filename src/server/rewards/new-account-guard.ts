import { z } from 'zod';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { sAddWithExpireGe } from '~/server/redis/atomic';
import { rewardAccountCache } from '~/server/redis/caches';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { SYSTEM_ACTOR_ID } from '~/server/common/system-actor';
import { excludeUsersFromMetrics } from '~/server/services/metric-exclusion.service';
import { setRewardsEligibility } from '~/server/services/rewards-eligibility.service';
import { createTtlMemo } from '~/server/utils/ttl-memoize';

/**
 * The KeyValue row that configures the signup burst: `images` distinct images reacted to within
 * `windowMs` of account creation. No row, or a row that does not parse, leaves the rule off.
 */
export const SIGNUP_BURST_CONFIG_KEY = 'rewards:signup-burst';
const signupBurstSchema = z
  .object({ images: z.number().int().min(2), windowMs: z.number().int().positive() })
  .strict();
export type SignupBurstConfig = z.infer<typeof signupBurstSchema>;
/** The `metricExcludedUsers.reason` on an account the burst rule excluded from reaction metrics. */
const SIGNUP_BURST_EXCLUSION_REASON = 'auto: signup burst';

type Loaded = { config: SignupBurstConfig } | { config: null; reason: string };
async function loadSignupBurstConfig(): Promise<Loaded> {
  const row = await dbRead.keyValue.findUnique({ where: { key: SIGNUP_BURST_CONFIG_KEY } });
  if (!row) return { config: null, reason: 'no config row' };
  const parsed = signupBurstSchema.safeParse(row.value);
  return parsed.success
    ? { config: parsed.data }
    : { config: null, reason: 'malformed config row' };
}
const configMemo = createTtlMemo(loadSignupBurstConfig, 60 * 1000, () => Date.now());

// The reason last logged for the rule being off, so it is logged once per change, not per reaction.
let loggedOffReason: string | null = null;
async function getSignupBurstConfig(): Promise<SignupBurstConfig | null> {
  let loaded: Loaded;
  let readError: unknown;
  try {
    loaded = await configMemo();
  } catch (error) {
    readError = error;
    loaded = { config: null, reason: 'config read failed' };
  }
  if (loaded.config) {
    loggedOffReason = null;
    return loaded.config;
  }
  if (loaded.reason !== loggedOffReason) {
    loggedOffReason = loaded.reason;
    logToAxiom({
      // First, so the error's own `message` cannot replace this line's.
      ...safeError(readError),
      name: 'buzz-rewards',
      type: 'warning',
      message: 'Signup burst rule is off',
      reason: loaded.reason,
      key: SIGNUP_BURST_CONFIG_KEY,
    });
  }
  return null;
}

/** For tests: forget the cached config and the last logged reason. */
export function invalidateSignupBurstConfig() {
  configMemo.clear();
  loggedOffReason = null;
}

/**
 * Counts an image reaction toward the signup burst; flags the account Ineligible once it reaches the
 * configured distinct images inside the window, and the call that flags it also excludes the account
 * from reaction metrics. Returns whether to withhold this reaction's reward (true when this call or a
 * concurrent one flagged it). Fails open if the burst counter's Redis call fails; a failed metric
 * exclusion is logged, never thrown; other failures throw.
 */
export async function recordSignupImageReaction(userId: number, imageId: number) {
  const burst = await getSignupBurstConfig();
  if (!burst) return false;
  const account = (await rewardAccountCache.fetch([userId]))[userId];
  if (!account || account.rewardsEligibility !== 'Eligible') return false;
  const windowEndsAt = account.createdAt + burst.windowMs;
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
      ...safeError(error),
      name: 'buzz-rewards',
      type: 'warning',
      message: 'Signup burst counter unavailable',
      userId,
    });
    return false;
  }
  if (images < burst.images) return false;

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
    await excludeFromMetrics(userId);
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

/**
 * The burst's reactions would otherwise still count toward rankings: Ineligible only stops the
 * rewards. Runs once per account, from the one call whose write flagged it. The rewards flag has
 * already landed, so a failure here is logged and the reaction path carries on as before.
 */
async function excludeFromMetrics(userId: number) {
  try {
    await excludeUsersFromMetrics({
      userIds: [userId],
      reason: SIGNUP_BURST_EXCLUSION_REASON,
      writer: 'signup-burst',
    });
  } catch (error) {
    logToAxiom({
      ...safeError(error),
      name: 'buzz-rewards',
      type: 'warning',
      message: 'Signup burst metric exclusion failed',
      userId,
    });
  }
}
