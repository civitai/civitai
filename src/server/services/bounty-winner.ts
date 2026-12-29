import type { Prisma } from '@prisma/client';
import type { Currency } from '~/shared/utils/prisma/enums';

/** The entry an expired bounty goes to when its creator picked none, or null if none can win. */
export async function pickExpiredBountyWinner(
  tx: Prisma.TransactionClient,
  {
    bountyId,
    creatorId,
    currency,
    blockedEntryIds,
  }: {
    bountyId: number;
    creatorId: number | null;
    currency: Currency;
    blockedEntryIds: number[];
  }
): Promise<{ id: number; userId: number } | null> {
  // An entry nobody has reacted to has no stat row, and NULL would sort above every count.
  const [winner] = await tx.$queryRaw<{ id: number; userId: number }[]>`
    SELECT
      be.id,
      be."userId",
      COALESCE(SUM(bb."unitAmount"), 0) AS "awardedUnitAmount",
      COALESCE(bes."reactionCountAllTime", 0) AS "reactionCount"
    FROM "BountyEntry" be
    LEFT JOIN "BountyEntryStat" bes ON bes."bountyEntryId" = be.id
    LEFT JOIN "BountyBenefactor" bb ON bb."awardedToId" = be.id AND bb.currency = ${currency}::"Currency"
    WHERE be."bountyId" = ${bountyId} AND be."userId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "BountyBenefactor" own
        WHERE own."bountyId" = ${bountyId}
          AND own."userId" = be."userId"
          AND own.currency = ${currency}::"Currency"
          AND own."awardedToId" IS NULL
      )
      AND be."userId" IS DISTINCT FROM ${creatorId}
      AND NOT (be.id = ANY(${blockedEntryIds}::int[]))
      AND NOT EXISTS (
        SELECT 1 FROM "UserEngagement" ue
        WHERE ue.type = 'Block'
          AND (
            (ue."userId" = be."userId" AND ue."targetUserId" = ${creatorId})
            OR (ue."userId" = ${creatorId} AND ue."targetUserId" = be."userId")
          )
      )
    GROUP BY be.id, be."userId", bes."reactionCountAllTime"
    ORDER BY "awardedUnitAmount" DESC, "reactionCount" DESC, be.id ASC
    LIMIT 1
  `;
  return winner ?? null;
}
