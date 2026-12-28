import { TRPCError } from '@trpc/server';
import { dbRead } from '~/server/db/client';
import {
  buildCreateEligibility,
  getUserChallengeStanding,
  resolveChallengeCreateLimits,
  throwActiveLimited,
  throwDailyCreateLimited,
  type ChallengeCreateEligibility,
  type ChallengeCreateRequirement,
} from '~/server/services/challenge-eligibility.service';
import { getHighestTierSubscription } from '~/server/services/subscriptions.service';
import {
  CRUCIBLE_JUDGE_MIN_CREATOR_SCORE,
  CRUCIBLE_JUDGE_SCORE_REQUIRED_MESSAGE,
} from '~/shared/constants/crucible.constants';
import { CrucibleStatus } from '~/shared/utils/prisma/enums';
import { creatorScoreFromMeta } from '~/shared/utils/creator-score';
import {
  assertNotParticipationBanned,
  isParticipationBannedMeta,
  PARTICIPATION_BANNED_MESSAGE,
} from '~/server/services/participation-ban';

export async function getCrucibleCreateEligibility(
  userId: number
): Promise<ChallengeCreateEligibility> {
  const [standing, recentCount, activeCount, subscription] = await Promise.all([
    getUserChallengeStanding(userId),
    dbRead.crucible.count({ where: recentCrucibles(userId) }),
    countActiveCrucibles(userId),
    getHighestTierSubscription(userId),
  ]);
  const limits = await resolveChallengeCreateLimits(subscription?.tier);

  return buildCreateEligibility({ standing, recentCount, activeCount, limits });
}

/** Crucibles the user currently has in Pending or Active status. */
export function countActiveCrucibles(userId: number): Promise<number> {
  return dbRead.crucible.count({
    where: { userId, status: { in: [CrucibleStatus.Pending, CrucibleStatus.Active] } },
  });
}

const recentCrucibles = (userId: number) => ({
  userId,
  createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
});

/** The refusal for an unmet standing requirement; the two limits refuse with a 429 instead. */
function unmetRequirementMessage(
  requirement: Extract<ChallengeCreateRequirement, { key: 'score' | 'standing' }>
) {
  switch (requirement.key) {
    case 'score':
      return `You need a creator score of at least ${requirement.min.toLocaleString()} to create crucibles.`;
    case 'standing':
      if (requirement.banned) return 'Your account is not eligible to create crucibles.';
      if (requirement.muted) return 'Muted accounts cannot create crucibles.';
      return 'Your account has active strikes and cannot create crucibles right now.';
  }
}

export async function assertCanCreateCrucible(userId: number) {
  await assertNotParticipationBanned(userId);
  const { requirements } = await getCrucibleCreateEligibility(userId);
  const unmet = requirements.find((requirement) => !requirement.met);
  if (!unmet) return;
  if (unmet.key === 'dailyLimit') {
    const oldest = await dbRead.crucible.findFirst({
      where: recentCrucibles(userId),
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    throwDailyCreateLimited({
      limit: unmet.limit,
      used: unmet.recentCount,
      oldestAt: oldest?.createdAt,
      noun: 'crucible',
    });
  }
  if (unmet.key === 'activeLimit')
    throwActiveLimited({
      limit: unmet.limit,
      used: unmet.activeCount,
      limitsByTier: unmet.limitsByTier,
      noun: 'crucible',
    });
  throw new TRPCError({ code: 'FORBIDDEN', message: unmetRequirementMessage(unmet) });
}

export type CrucibleJudgeEligibility = {
  canJudge: boolean;
  score: number;
  participationBanned: boolean;
};

/** The participation ban wins over the moderator exemption. */
export async function getCrucibleJudgeEligibility({
  userId,
  isModerator,
}: {
  userId: number;
  isModerator?: boolean;
}): Promise<CrucibleJudgeEligibility> {
  const user = await dbRead.user.findUnique({ where: { id: userId }, select: { meta: true } });
  const score = creatorScoreFromMeta(user?.meta);
  const participationBanned = isParticipationBannedMeta(user?.meta);
  return {
    canJudge: !participationBanned && (!!isModerator || score >= CRUCIBLE_JUDGE_MIN_CREATOR_SCORE),
    score,
    participationBanned,
  };
}

export async function assertCanJudgeCrucible(args: { userId: number; isModerator?: boolean }) {
  const { canJudge, participationBanned } = await getCrucibleJudgeEligibility(args);
  if (!canJudge)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: participationBanned
        ? PARTICIPATION_BANNED_MESSAGE
        : CRUCIBLE_JUDGE_SCORE_REQUIRED_MESSAGE,
    });
}
