import type { PrismaClient } from '@prisma/client';
import type { CosmeticEntity } from '~/shared/utils/prisma/enums';

export type TakenOffHat = {
  userId: number;
  equippedToId: number;
  equippedToType: CosmeticEntity;
  data: unknown;
};

/**
 * Takes every hat of `event` that `userId` has on content off it, and returns where each one was.
 * The row lock re-reads a hat moved since the select, so what comes back is where it was taken off.
 */
export function takeOffEventHats(
  db: Pick<PrismaClient, '$queryRaw'>,
  { userId, event }: { userId: number; event: string }
) {
  return db.$queryRaw<TakenOffHat[]>`
    WITH worn AS (
      SELECT uc."userId", uc."cosmeticId", uc."claimKey", uc."equippedToId", uc."equippedToType", c.data
      FROM "UserCosmetic" uc
      JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
      WHERE uc."userId" = ${userId}
        AND c.type = 'ContentDecoration'
        AND c.data->>'event' = ${event}
        AND uc."equippedToId" IS NOT NULL
      FOR UPDATE OF uc
    )
    UPDATE "UserCosmetic" uc
    SET "equippedToId" = NULL, "equippedToType" = NULL, "equippedAt" = NULL
    FROM worn
    WHERE uc."userId" = worn."userId"
      AND uc."cosmeticId" = worn."cosmeticId"
      AND uc."claimKey" = worn."claimKey"
    RETURNING worn."userId", worn."equippedToId", worn."equippedToType", worn.data
  `;
}
