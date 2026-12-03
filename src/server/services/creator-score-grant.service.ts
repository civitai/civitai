import type { Prisma } from '@prisma/client';
import dayjs from '~/shared/utils/dayjs';
import { dbWrite } from '~/server/db/client';
import { pgDbWrite } from '~/server/db/pgDb';
import {
  grantScoreTierCrossings,
  toScoreTotalTransitions,
  userScoreUpdateSql,
  type UserScoreUpdateRow,
} from '~/server/jobs/update-user-score';
import { CREATOR_SCORE_GRANT_LIMITS } from '~/server/services/creator-score-grant.constants';
import { getCreatorScoreUnlocks } from '~/server/services/creator-score-unlocks.service';
import type { ScoreTotalTransition } from '~/server/services/creator-milestone-grant.service';
import { trackModActivity } from '~/server/services/moderator.service';
import { lockUserRow } from '~/server/services/user-row-lock';
import {
  throwBadRequestError,
  throwConflictError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { throwRollingUsageLimited } from '~/server/utils/rate-limit-error';
import { resolveUsageLimit } from '~/server/services/usage-limit-config.service';
import { createLogger } from '~/utils/logging';

export { CREATOR_SCORE_GRANT_LIMITS } from '~/server/services/creator-score-grant.constants';

const log = createLogger('creator-score-grant');

const GRANT_LOCK_CLASS = 0x43530001;

type RawClient = Pick<Prisma.TransactionClient, '$queryRawUnsafe'>;

/**
 * Absolute, not an increment: a revoke, a retry or a hand-edited ledger row all converge on the
 * ledger. Goes through the job's own statement so the total cannot drift from the nightly job's.
 * The caller holds `lockUserRow`.
 */
export async function syncStaffAwarded(
  tx: RawClient,
  userId: number
): Promise<ScoreTotalTransition> {
  const [row] = await tx.$queryRawUnsafe<{ staffAwarded: unknown }[]>(
    `SELECT COALESCE(SUM(amount), 0)::int AS "staffAwarded"
     FROM "CreatorScoreGrant" WHERE "userId" = $1 AND "revokedAt" IS NULL`,
    userId
  );
  // Number(): a BigInt sum cannot be JSON-serialised.
  const staffAwarded = Number(row?.staffAwarded ?? 0);
  const rows = await tx.$queryRawUnsafe<UserScoreUpdateRow[]>(
    userScoreUpdateSql([[String(userId), { staffAwarded }]])
  );
  const [transition] = toScoreTotalTransitions(rows);
  if (!transition) throw throwNotFoundError(`No user with id ${userId}.`);
  return transition;
}

// The score is committed by the time this runs, so nothing here may fail the grant: a moderator who
// sees an error would grant again. A missed tier is picked up by the score-tier backfill.
async function grantTiersAfterCommit(transition: ScoreTotalTransition) {
  try {
    const tierGrantErrors: unknown[] = [];
    await grantScoreTierCrossings(
      { pg: pgDbWrite, tierUnlocks: await getCreatorScoreUnlocks(), tierGrantErrors },
      [transition]
    );
    if (tierGrantErrors.length) log('tier grant failed', transition.userId, tierGrantErrors[0]);
  } catch (e) {
    log('tier grant failed', transition.userId, e);
  }
}

export async function grantCreatorScore({
  userId,
  amount,
  reason,
  moderatorId,
  allowLarge = false,
}: {
  userId: number;
  amount: number;
  reason: string;
  moderatorId: number;
  /** The caller checked `user.creatorScore.grantLarge`. */
  allowLarge?: boolean;
}) {
  const limits = CREATOR_SCORE_GRANT_LIMITS;
  const maxAmount = allowLarge ? limits.largeMaxAmount : limits.maxAmount;
  if (!Number.isInteger(amount) || amount < 1 || amount > maxAmount)
    throw throwBadRequestError(`Amount must be a whole number from 1 to ${maxAmount}.`);
  const trimmedReason = reason.trim();
  if (!trimmedReason) throw throwBadRequestError('A reason is required.');
  if (trimmedReason.length > limits.maxReasonLength)
    throw throwBadRequestError(`The reason is longer than ${limits.maxReasonLength} characters.`);
  if (userId === moderatorId)
    throw throwBadRequestError('You cannot grant Creator Score to your own account.');

  const target = await dbWrite.user.findFirst({
    where: { id: userId },
    select: { id: true, deletedAt: true },
  });
  if (!target || target.deletedAt) throw throwNotFoundError(`No live user with id ${userId}.`);

  // Resolved before the lock: the config read is not held under it.
  const { limit: dailyLimit } = await resolveUsageLimit(
    'moderation.creator-score-grants',
    undefined
  );

  const { grant, transition } = await dbWrite.$transaction(async (tx) => {
    // Serialises one moderator's grants so two concurrent requests cannot both pass the cap.
    // Both arguments int4: Prisma binds a JS number as int8, and there is no (int4, int8) overload.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${GRANT_LOCK_CLASS}::int, ${moderatorId}::int)`;
    await lockUserRow(tx, userId);

    const inWindow = {
      grantedById: moderatorId,
      createdAt: { gt: dayjs().subtract(24, 'hour').toDate() },
    };
    const granted = await tx.creatorScoreGrant.count({ where: inWindow });
    if (granted >= dailyLimit) {
      const oldest = await tx.creatorScoreGrant.findFirst({
        where: inWindow,
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      });
      throwRollingUsageLimited('moderation.creator-score-grants', {
        limit: dailyLimit,
        used: granted,
        oldestAt: oldest?.createdAt,
        message: `Daily limit of ${dailyLimit} Creator Score grants per moderator reached.`,
      });
    }

    const grant = await tx.creatorScoreGrant.create({
      data: { userId, amount, reason: trimmedReason, grantedById: moderatorId },
      select: { id: true, amount: true, createdAt: true },
    });
    await trackModActivity(
      moderatorId,
      { entityType: 'user', entityId: userId, activity: `grantCreatorScore:${grant.id}:${amount}` },
      tx
    );
    return { grant, transition: await syncStaffAwarded(tx, userId) };
  });

  await grantTiersAfterCommit(transition);
  return { ...grant, total: transition.newTotal };
}

/** A tier milestone the grant already earned stays earned, as after any score drop. */
export async function revokeCreatorScoreGrant({
  grantId,
  userId,
  reason,
  moderatorId,
}: {
  grantId: number;
  userId: number;
  reason: string;
  moderatorId: number;
}) {
  const trimmedReason = reason.trim();
  if (!trimmedReason) throw throwBadRequestError('A reason is required.');
  if (trimmedReason.length > CREATOR_SCORE_GRANT_LIMITS.maxReasonLength)
    throw throwBadRequestError(
      `The reason is longer than ${CREATOR_SCORE_GRANT_LIMITS.maxReasonLength} characters.`
    );

  return dbWrite.$transaction(async (tx) => {
    await lockUserRow(tx, userId);
    const now = new Date();
    // Scoped to the account, so a grant cannot be revoked from another user's page; guarded on
    // still being active, so two revokes cannot both write an audit row.
    const { count } = await tx.creatorScoreGrant.updateMany({
      where: { id: grantId, userId, revokedAt: null },
      data: { revokedAt: now, revokedById: moderatorId, revokeReason: trimmedReason },
    });
    if (count !== 1) {
      const existing = await tx.creatorScoreGrant.findFirst({
        where: { id: grantId, userId },
        select: { revokedAt: true },
      });
      if (!existing)
        throw throwNotFoundError('No Creator Score grant with that id on this account.');
      throw throwConflictError('That grant has already been revoked.');
    }

    await trackModActivity(
      moderatorId,
      { entityType: 'user', entityId: userId, activity: `revokeCreatorScore:${grantId}` },
      tx
    );
    const transition = await syncStaffAwarded(tx, userId);
    return { id: grantId, revokedAt: now, total: transition.newTotal };
  });
}
