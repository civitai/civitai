import { participationBannedSql } from '~/server/services/participation-ban';
import { Prisma } from '@prisma/client';
import dayjs from '~/shared/utils/dayjs';
import { dbRead, dbWrite } from '~/server/db/client';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { NotificationCategory } from '~/server/common/enums';
import {
  imageMayLeaveSiteSql,
  imageNotRestrictedSql,
  imageRestrictedSql,
} from '~/server/common/image-visibility';
import {
  createBuzzTransactionMany,
  getTransactionByExternalId,
} from '~/server/services/buzz.service';
import { createNotification } from '~/server/services/notification.service';
import { withRetries } from '~/utils/errorHandling';
import { bustContestCollectionItemsCache } from '~/server/services/contest-collection-items.cache';
import { getChallengeById } from '~/server/games/daily-challenge/challenge-helpers';
import { parseChallengeMetadata } from '~/server/schema/challenge.schema';
import {
  getJudgingConfig,
  type DailyChallengeDetails,
  type ChallengeConfig,
} from '~/server/games/daily-challenge/daily-challenge.utils';
function selectPayableUsers(qualifierIds: number[], excludeUserIds: number[]): number[] {
  const exclude = new Set(excludeUserIds);
  const seen = new Set<number>();
  const result: number[] = [];
  for (const id of qualifierIds) {
    if (exclude.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export async function promoteChallengeEntries(args: {
  collectionId: number;
  allowedNsfwLevel: number;
  modelVersionIds: number[];
  challengeDate: Date;
  reviewerId: number;
}): Promise<number> {
  const { collectionId, allowedNsfwLevel, modelVersionIds, challengeDate, reviewerId } = args;
  const hasModelVersionRestriction = modelVersionIds.length > 0;

  return dbWrite.$executeRaw`
    WITH source AS (
      SELECT
        i.id,
        (i."nsfwLevel" & ${allowedNsfwLevel}) > 0 AND ${imageNotRestrictedSql()} as "isSafe",
        ${
          hasModelVersionRestriction
            ? Prisma.sql`EXISTS (SELECT 1 FROM "ImageResourceNew" ir WHERE ir."modelVersionId" = ANY(${modelVersionIds}) AND ir."imageId" = i.id AND ir.detected IS TRUE)`
            : Prisma.sql`true`
        } as "hasResource",
        i."createdAt" >= ${challengeDate} as "isRecent"
      FROM "CollectionItem" ci
      JOIN "Image" i ON i.id = ci."imageId"
      WHERE ci."collectionId" = ${collectionId}
        AND ci.status = 'REVIEW'
        AND i."nsfwLevel" != 0
    )
    UPDATE "CollectionItem" ci SET
      status = CASE
        WHEN "isSafe" AND "hasResource" AND "isRecent" THEN 'ACCEPTED'::"CollectionItemStatus"
        ELSE 'REJECTED'::"CollectionItemStatus"
      END,
      "reviewedAt" = now(),
      "reviewedById" = ${reviewerId}
    FROM source s
    WHERE s.id = ci."imageId"
      AND ci."collectionId" = ${collectionId}
      AND ci.status = 'REVIEW';
  `;
}

export async function distributeParticipationPrizes(args: {
  challengeId: number;
  collectionId: number;
  title: string;
  entryPrize: { buzz: number; points: number };
  entryPrizeRequirement: number;
  excludeUserIds: number[];
  notificationKey: string;
}): Promise<number[]> {
  const {
    challengeId,
    collectionId,
    title,
    entryPrize,
    entryPrizeRequirement,
    excludeUserIds,
    notificationKey,
  } = args;

  if (!entryPrize || entryPrize.buzz <= 0) return [];

  // Primary, not replica: this pays Buzz outright, so a ban made moments ago must be seen.
  const earned = await dbWrite.$queryRaw<{ userId: number }[]>`
    SELECT i."userId"
    FROM "CollectionItem" ci
    JOIN "Image" i ON i.id = ci."imageId"
    JOIN "User" u ON u.id = i."userId"
    WHERE ci."collectionId" = ${collectionId}
      AND ci.status = 'ACCEPTED'
      AND u."bannedAt" IS NULL
      AND NOT ${participationBannedSql()}
      AND ${imageNotRestrictedSql()}
    GROUP BY i."userId"
    HAVING COUNT(*) >= ${entryPrizeRequirement}
  `;

  const payUserIds = selectPayableUsers(
    earned.map((e) => e.userId),
    excludeUserIds
  );
  if (payUserIds.length === 0) return [];

  await withRetries(() =>
    createBuzzTransactionMany(
      payUserIds.map((userId) => ({
        type: TransactionType.Reward,
        toAccountId: userId,
        fromAccountId: 0,
        amount: entryPrize.buzz,
        description: `Challenge Entry Prize: ${title}`,
        externalTransactionId: `challenge-entry-prize-${challengeId}-${userId}`,
        toAccountType: 'blue',
      }))
    )
  );

  await createNotification({
    type: 'challenge-participation',
    category: NotificationCategory.System,
    key: notificationKey,
    userIds: payUserIds,
    details: { challengeId, challengeName: title, prize: entryPrize.buzz },
  });

  return payUserIds;
}

export const challengeReviewRefundTxId = (challengeId: number, imageId: number) =>
  `challenge-review-refund-${challengeId}-${imageId}`;

export const challengeFlatReviewRefundTxId = (challengeId: number, userId: number) =>
  `challenge-review-flat-refund-${challengeId}-${userId}`;

/**
 * Refunds paid reviews still waiting at completion that the judge will never run, for the
 * purchase's own amount. Per entry: a banned or participation-banned entrant's, or an entry
 * restricted by its base model after it was paid for. Flat rate: a participation-banned entrant's
 * whole purchase, once per user, even when some of its entries were judged before the ban
 * (deliberately not pro-rated, #10774).
 */
export async function refundBannedEntrantReviews(args: {
  challengeId: number;
  collectionId: number;
  reviewMeTagId: number;
}): Promise<number[]> {
  const { challengeId, collectionId, reviewMeTagId } = args;

  const waiting = await dbWrite.$queryRaw<{ imageId: number; userId: number }[]>`
    SELECT ci."imageId", i."userId"
    FROM "CollectionItem" ci
    JOIN "Image" i ON i.id = ci."imageId"
    JOIN "User" u ON u.id = i."userId"
    WHERE ci."collectionId" = ${collectionId}
      -- REVIEW: still awaiting its scan, but the review was paid for.
      AND ci.status IN ('ACCEPTED', 'REVIEW')
      AND ci."tagId" = ${reviewMeTagId}
      AND ci.note = 'challenge-review-' || ${String(challengeId)} || '-' || ci."imageId"
      -- An image that may not leave the site is never sent to the judge (imageMayLeaveSiteSql).
      AND (
        u."bannedAt" IS NOT NULL
        OR ${participationBannedSql()}
        OR ${imageRestrictedSql()}
        OR NOT ${imageMayLeaveSiteSql()}
      )
    ORDER BY ci."imageId"
  `;
  const flatRefunded = await refundParticipationBannedFlatReviews(args);
  if (waiting.length === 0) return flatRefunded;

  const refunds: { imageId: number; userId: number; amount: number }[] = [];
  for (const entry of waiting) {
    const purchase = await getTransactionByExternalId(
      `challenge-review-${challengeId}-${entry.imageId}`
    );
    if (!purchase || purchase.fromAccountId !== entry.userId || purchase.amount <= 0) continue;
    refunds.push({ ...entry, amount: purchase.amount });
  }
  if (refunds.length === 0) return flatRefunded;

  await withRetries(() =>
    createBuzzTransactionMany(
      refunds.map((e) => ({
        fromAccountId: 0,
        toAccountId: e.userId,
        type: TransactionType.Refund,
        amount: e.amount,
        description: `Challenge review refund: entry ${e.imageId}`,
        externalTransactionId: challengeReviewRefundTxId(challengeId, e.imageId),
      }))
    )
  );

  const refundedIds = refunds.map((e) => e.imageId);
  await dbWrite.$executeRaw`
    UPDATE "CollectionItem"
    SET note = 'refunded-' || note, "tagId" = NULL
    WHERE "collectionId" = ${collectionId}
      AND "imageId" = ANY(${refundedIds}::int[])
  `;
  await bustContestCollectionItemsCache(refundedIds);
  return [...refundedIds, ...flatRefunded].sort((a, b) => a - b);
}

async function refundParticipationBannedFlatReviews({
  challengeId,
  collectionId,
  reviewMeTagId,
}: {
  challengeId: number;
  collectionId: number;
  reviewMeTagId: number;
}): Promise<number[]> {
  const waiting = await dbWrite.$queryRaw<{ imageId: number; userId: number }[]>`
    SELECT ci."imageId", i."userId"
    FROM "CollectionItem" ci
    JOIN "Image" i ON i.id = ci."imageId"
    JOIN "User" u ON u.id = i."userId"
    WHERE ci."collectionId" = ${collectionId}
      AND ci.status IN ('ACCEPTED', 'REVIEW')
      AND ci."tagId" = ${reviewMeTagId}
      AND ci.note = 'challenge-review-flat-' || ${String(challengeId)} || '-' || ci."imageId"
      AND ${participationBannedSql()}
    ORDER BY ci."imageId"
  `;
  if (waiting.length === 0) return [];

  const userIds = [...new Set(waiting.map((e) => e.userId))];
  const refunds: { userId: number; amount: number }[] = [];
  for (const userId of userIds) {
    const purchase = await getTransactionByExternalId(
      `challenge-review-flat-${challengeId}-${userId}`
    );
    if (!purchase || purchase.fromAccountId !== userId || purchase.amount <= 0) continue;
    refunds.push({ userId, amount: purchase.amount });
  }
  if (refunds.length === 0) return [];

  await withRetries(() =>
    createBuzzTransactionMany(
      refunds.map((e) => ({
        fromAccountId: 0,
        toAccountId: e.userId,
        type: TransactionType.Refund,
        amount: e.amount,
        description: 'Challenge review refund: all entries (flat rate)',
        externalTransactionId: challengeFlatReviewRefundTxId(challengeId, e.userId),
      }))
    )
  );

  const refundedUsers = new Set(refunds.map((e) => e.userId));
  const refundedIds = waiting.filter((e) => refundedUsers.has(e.userId)).map((e) => e.imageId);
  await dbWrite.$executeRaw`
    UPDATE "CollectionItem"
    SET note = 'refunded-' || note, "tagId" = NULL
    WHERE "collectionId" = ${collectionId}
      AND "imageId" = ANY(${refundedIds}::int[])
  `;
  await bustContestCollectionItemsCache(refundedIds);
  return refundedIds;
}

export async function reconcileCompletedChallenge(
  challenge: DailyChallengeDetails,
  config: ChallengeConfig
): Promise<{ promoted: number; paid: number; buzzGranted: number }> {
  const record = await getChallengeById(challenge.challengeId);
  const allowedNsfwLevel = record?.allowedNsfwLevel ?? 1;

  // Resolve judge — avoid importing from daily-challenge-processing.ts (circular dep)
  const judgeId = record?.judgeId ?? config.defaultJudgeId;
  if (!judgeId) throw new Error('No judge assigned and no defaultJudgeId configured');
  const judgingConfig = await getJudgingConfig(judgeId, record?.judgingPrompt);

  // 0. Snapshot users already at/over the participation threshold BEFORE this run's promotion.
  //    Invariant: anyone at/above threshold here was already paid — either at completion
  //    (pickWinnersForChallenge pays, then atomically writes status=Completed + paidUserIds in
  //    one update) or by a prior reconcile run (recorded in metadata.reconciliation.paidUserIds).
  //    So only users who cross the threshold via entries promoted in THIS run are net-new payees.
  //    Excluding the pre-eligible set keeps `paid`/`buzzGranted` an accurate net-new count and
  //    skips dedup no-op Buzz calls for everyone already paid.
  //    Caveat: challenges completed before this feature have no paidUserIds metadata; their
  //    completion-payees are still covered because they sit at/above threshold. A user that OLD
  //    completion failed to pay despite meeting threshold would be excluded here — a pre-existing,
  //    ledger-only edge we accept (see the backfill endpoint's "Known limitations").
  const preEligible = await dbRead.$queryRaw<{ userId: number }[]>`
    SELECT i."userId"
    FROM "CollectionItem" ci
    JOIN "Image" i ON i.id = ci."imageId"
    WHERE ci."collectionId" = ${challenge.collectionId} AND ci.status = 'ACCEPTED'
      AND ${imageNotRestrictedSql()}
    GROUP BY i."userId"
    HAVING COUNT(*) >= ${challenge.entryPrizeRequirement}
  `;

  // 1. Promote any now-scanned REVIEW entries (skips nsfwLevel = 0)
  const promoted = await promoteChallengeEntries({
    collectionId: challenge.collectionId,
    allowedNsfwLevel,
    modelVersionIds: challenge.modelVersionIds,
    challengeDate: challenge.date,
    reviewerId: judgingConfig.userId,
  });

  // 2. Winners + already-paid + pre-eligible are excluded from participation back-pay
  const winners = await dbRead.$queryRaw<{ userId: number }[]>`
    SELECT "userId" FROM "ChallengeWinner" WHERE "challengeId" = ${challenge.challengeId}
  `;
  const metadata = parseChallengeMetadata(record?.metadata);
  const alreadyPaid = metadata.reconciliation?.paidUserIds ?? [];
  const excludeUserIds = [
    ...winners.map((w) => w.userId),
    ...alreadyPaid,
    ...preEligible.map((u) => u.userId),
  ];

  // 3. Pay newly-eligible users (idempotent), hour-bucketed notification key
  const hourBucket = dayjs().utc().format('YYYY-MM-DD-HH');
  const paid = await distributeParticipationPrizes({
    challengeId: challenge.challengeId,
    collectionId: challenge.collectionId,
    title: challenge.title,
    entryPrize: challenge.entryPrize,
    entryPrizeRequirement: challenge.entryPrizeRequirement,
    excludeUserIds,
    notificationKey: `challenge-participation:${challenge.challengeId}:reconcile:${hourBucket}`,
  });

  // 4. Count remaining REVIEW items to determine if the queue has drained
  const remainingReview = await dbRead.$queryRaw<{ count: bigint }[]>`
    SELECT COUNT(*)::bigint as count FROM "CollectionItem"
    WHERE "collectionId" = ${challenge.collectionId} AND status = 'REVIEW'
  `;
  const done = Number(remainingReview[0]?.count ?? 0) === 0;

  // 5. Persist bookkeeping in challenge metadata
  await dbWrite.challenge.update({
    where: { id: challenge.challengeId },
    data: {
      metadata: {
        ...metadata,
        reconciliation: {
          ...(metadata.reconciliation ?? {}),
          paidUserIds: Array.from(new Set([...alreadyPaid, ...paid])),
          lastRunAt: new Date().toISOString(),
          done,
        },
      },
    },
  });

  return {
    promoted,
    paid: paid.length,
    buzzGranted: paid.length * (challenge.entryPrize?.buzz ?? 0),
  };
}
