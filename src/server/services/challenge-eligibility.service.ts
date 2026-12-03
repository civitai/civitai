import { TRPCError } from '@trpc/server';
import { dbRead } from '~/server/db/client';
import { getHighestTierSubscription } from '~/server/services/subscriptions.service';
import {
  describeActiveLimitsByTier,
  CHALLENGE_MIN_CREATOR_SCORE,
} from '~/shared/constants/challenge.constants';
import { ChallengeSource, ChallengeStatus, StrikeStatus } from '~/shared/utils/prisma/enums';
import { MUTE_POINTS } from '~/shared/constants/strike.constants';
import { creatorScoreFromMeta } from '~/shared/utils/creator-score';
import {
  assertNotParticipationBanned,
  isParticipationBannedMeta,
} from '~/server/services/participation-ban';
import {
  resolveUsageLimit,
  resolveUsageLimitByTier,
} from '~/server/services/usage-limit-config.service';
import {
  STANDING_USAGE_LIMIT_RETRY_SECONDS,
  throwRollingUsageLimited,
  throwUsageLimited,
} from '~/server/utils/rate-limit-error';
import type { UsageLimitTier } from '~/shared/constants/usage-limits';

function forbidden(message: string) {
  return new TRPCError({ code: 'FORBIDDEN', message });
}

export type UserChallengeStanding = {
  scoreTotal: number;
  bannedAt: Date | null;
  muted: boolean;
  deletedAt: Date | null;
  participationBanned: boolean;
  activePoints: number;
};

export type ChallengeCreateRequirement =
  | { key: 'score'; met: boolean; current: number; min: number }
  | { key: 'standing'; met: boolean; muted: boolean; activePoints: number; banned: boolean }
  | { key: 'dailyLimit'; met: boolean; recentCount: number; limit: number }
  | {
      key: 'activeLimit';
      met: boolean;
      activeCount: number;
      limit: number;
      /** The limit on every membership tier, for "depends on membership: ...". */
      limitsByTier: Record<UsageLimitTier, number>;
    };

export type ChallengeCreateEligibility = {
  canCreate: boolean;
  requirements: ChallengeCreateRequirement[];
};

export async function getUserChallengeStanding(userId: number): Promise<UserChallengeStanding> {
  const user = await dbRead.user.findUnique({
    where: { id: userId },
    select: { meta: true, bannedAt: true, muted: true, deletedAt: true },
  });
  if (!user) throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });

  // POINTS, not the strike count — severity is what the ladder measures everywhere else. Gating on the
  // count locked an account out for a strike's full lifetime over one 1-point strike that mutes nobody.
  const { _sum } = await dbRead.userStrike.aggregate({
    where: { userId, status: StrikeStatus.Active, expiresAt: { gt: new Date() } },
    _sum: { points: true },
  });

  return {
    scoreTotal: creatorScoreFromMeta(user.meta),
    bannedAt: user.bannedAt,
    muted: user.muted,
    deletedAt: user.deletedAt,
    participationBanned: isParticipationBannedMeta(user.meta),
    activePoints: _sum.points ?? 0,
  };
}

/** Throws unless the user's account standing is clean (not banned/deleted/muted, no active
 * strikes). Does NOT check the creator-score threshold — that's a create-only gate (see
 * `assertUserInGoodStanding`). Used to re-check an existing creator on edit, where the
 * known-flaky user-score pipeline shouldn't be able to lock someone out of editing their own
 * Scheduled challenge. */
export async function assertUserAccountInGoodStanding(
  userId: number
): Promise<UserChallengeStanding> {
  const standing = await getUserChallengeStanding(userId);
  if (standing.bannedAt || standing.deletedAt || standing.participationBanned)
    throw forbidden('Your account is not eligible to create challenges.');
  if (standing.muted) throw forbidden('Muted accounts cannot create challenges.');
  if (standing.activePoints >= MUTE_POINTS)
    throw forbidden('Your account has active strikes and cannot create challenges right now.');
  return standing;
}

/** Throws unless the user is in good standing AND meets the creator-score threshold. */
export async function assertUserInGoodStanding(userId: number): Promise<UserChallengeStanding> {
  const standing = await assertUserAccountInGoodStanding(userId);
  if (standing.scoreTotal < CHALLENGE_MIN_CREATOR_SCORE)
    throw forbidden(
      `You need a creator score of at least ${CHALLENGE_MIN_CREATOR_SCORE.toLocaleString()} to create challenges.`
    );
  return standing;
}

/** User-source challenges the user created in the last 24h (rolling window). */
const recentUserChallenges = (userId: number) => ({
  createdById: userId,
  source: ChallengeSource.User,
  createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
});
function countRecentUserChallenges(userId: number): Promise<number> {
  return dbRead.challenge.count({ where: recentUserChallenges(userId) });
}

export type ChallengeCreateLimits = {
  dailyLimit: number;
  /** `null` while the usage limit is switched off. */
  activeLimit: number | null;
  activeLimitsByTier: Record<UsageLimitTier, number>;
};

/** The create limits for a caller on `tier` (shared by challenges and crucibles), from the config. */
export async function resolveChallengeCreateLimits(
  tier?: string | null
): Promise<ChallengeCreateLimits> {
  const [daily, active, activeLimitsByTier] = await Promise.all([
    resolveUsageLimit('challenges.daily', undefined),
    resolveUsageLimit('challenges.active', { tier }),
    resolveUsageLimitByTier('challenges.active'),
  ]);
  return {
    dailyLimit: daily.limit,
    activeLimit: active.applies ? active.limit : null,
    activeLimitsByTier,
  };
}

/** The refusal past the daily create limit; a slot frees when the oldest create in it ages out. */
export function throwDailyCreateLimited({
  limit,
  used,
  oldestAt,
  noun,
}: {
  limit: number;
  used: number;
  oldestAt?: Date;
  noun: string;
}): never {
  throwRollingUsageLimited('challenges.daily', {
    limit,
    used,
    oldestAt,
    message: `You can create at most ${limit} ${noun}s in any 24 hours. Please try again later.`,
  });
}

/** The refusal at the running-at-once limit, which frees only when one ends. */
export function throwActiveLimited({
  limit,
  used,
  limitsByTier,
  noun,
}: {
  limit: number;
  used: number;
  limitsByTier: Record<UsageLimitTier, number>;
  noun: string;
}): never {
  throwUsageLimited(
    'challenges.active',
    STANDING_USAGE_LIMIT_RETRY_SECONDS,
    `You've reached your limit of ${limit} ${noun}${
      limit === 1 ? '' : 's'
    } running at once for your membership tier (${describeActiveLimitsByTier(limitsByTier)}).`,
    { limit, used }
  );
}

/** User-source challenges the user currently has in Scheduled or Active status. */
function countActiveUserChallenges(userId: number): Promise<number> {
  return dbRead.challenge.count({
    where: {
      createdById: userId,
      source: ChallengeSource.User,
      status: { in: [ChallengeStatus.Scheduled, ChallengeStatus.Active] },
    },
  });
}

/** Throws if the user has created `challenges.daily` or more User-source challenges in the last
 * 24h. Anti-spam guard against rapid create->delete churn (deleted rows drop out of this count). */
export async function assertUnderDailyCreateLimit(
  userId: number
): Promise<{ limit: number; recentCount: number }> {
  const [{ limit }, recentCount] = await Promise.all([
    resolveUsageLimit('challenges.daily', undefined),
    countRecentUserChallenges(userId),
  ]);

  if (recentCount >= limit) {
    const oldest = await dbRead.challenge.findFirst({
      where: recentUserChallenges(userId),
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    throwDailyCreateLimited({
      limit,
      used: recentCount,
      oldestAt: oldest?.createdAt,
      noun: 'challenge',
    });
  }
  return { limit, recentCount };
}

/** Throws if the user already has as many Scheduled/Active challenges as their tier allows. */
export async function assertUnderActiveChallengeLimit(
  userId: number
): Promise<{ limit: number | null; activeCount: number }> {
  const [subscription, activeCount] = await Promise.all([
    getHighestTierSubscription(userId),
    countActiveUserChallenges(userId),
  ]);

  const { activeLimit: limit, activeLimitsByTier } = await resolveChallengeCreateLimits(
    subscription?.tier
  );
  if (limit !== null && activeCount >= limit)
    throwActiveLimited({
      limit,
      used: activeCount,
      limitsByTier: activeLimitsByTier,
      noun: 'challenge',
    });
  return { limit, activeCount };
}

/** Full gate for creating a new user challenge. */
export async function assertCanCreateUserChallenge(userId: number): Promise<void> {
  await assertNotParticipationBanned(userId);
  await assertUserInGoodStanding(userId);
  await assertUnderDailyCreateLimit(userId);
  await assertUnderActiveChallengeLimit(userId);
}

/** Non-throwing counterpart to `assertCanCreateUserChallenge` for surfacing the create requirements
 * in the UI. Evaluates every gate and returns each one's status; reuses the same standing/count
 * helpers and constants as the `assert*` path, so `canCreate` matches whether the mutation would be
 * allowed. */
export async function getUserChallengeCreateEligibility(
  userId: number
): Promise<ChallengeCreateEligibility> {
  const [standing, recentCount, activeCount, subscription] = await Promise.all([
    getUserChallengeStanding(userId),
    countRecentUserChallenges(userId),
    countActiveUserChallenges(userId),
    getHighestTierSubscription(userId),
  ]);
  const limits = await resolveChallengeCreateLimits(subscription?.tier);

  return buildCreateEligibility({ standing, recentCount, activeCount, limits });
}

/** Crucibles reuse this, so the `challenges.*` limits it applies gate crucible creation too. */
export function buildCreateEligibility({
  standing,
  recentCount,
  activeCount,
  limits,
}: {
  standing: UserChallengeStanding;
  recentCount: number;
  activeCount: number;
  limits: ChallengeCreateLimits;
}): ChallengeCreateEligibility {
  const banned = !!(standing.bannedAt || standing.deletedAt || standing.participationBanned);

  const requirements: ChallengeCreateRequirement[] = [
    {
      key: 'score',
      met: standing.scoreTotal >= CHALLENGE_MIN_CREATOR_SCORE,
      current: standing.scoreTotal,
      min: CHALLENGE_MIN_CREATOR_SCORE,
    },
    {
      key: 'standing',
      met: !banned && !standing.muted && standing.activePoints < MUTE_POINTS,
      muted: standing.muted,
      activePoints: standing.activePoints,
      banned,
    },
    {
      key: 'dailyLimit',
      met: recentCount < limits.dailyLimit,
      recentCount,
      limit: limits.dailyLimit,
    },
  ];
  if (limits.activeLimit !== null)
    requirements.push({
      key: 'activeLimit',
      met: activeCount < limits.activeLimit,
      activeCount,
      limit: limits.activeLimit,
      limitsByTier: limits.activeLimitsByTier,
    });

  return { canCreate: requirements.every((r) => r.met), requirements };
}
