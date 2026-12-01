import type { Prisma } from '@prisma/client';
import { dbRead, dbWrite } from '~/server/db/client';
import { ornamentCosmeticSql } from '~/server/events/tree-farm/ornament-row';
import { treeFarmPlayerSql } from '~/server/events/tree-farm/player';
import { cosmeticCache, refreshOwnedStickerCache } from '~/server/redis/caches';
import { ITEM_HOLDER_BUSY_MESSAGE, lockItemHolder } from '~/server/services/item-holder-lock';
import {
  isPrismaLockTimeout,
  throwBadRequestError,
  throwConflictError,
  throwAuthorizationError,
} from '~/server/utils/errorHandling';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';

const EVENT = TREE_FARM_2026_EVENT;

/** The UserCosmetic claimKey of a user's one starter ornament; the event's getMine reads it. */
export const TREE_FARM_STARTER_CLAIM_KEY = `${EVENT}:starter`;

async function getStarterIds(db: typeof dbRead | Prisma.TransactionClient = dbRead) {
  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT c.id FROM "Cosmetic" c
    WHERE ${ornamentCosmeticSql()} AND (c.data->>'starter')::boolean IS TRUE
    ORDER BY c.id
  `;
  return rows.map((row) => row.id);
}

/** The starter ornaments to pick from (the same for every viewer). */
export async function getTreeFarmStarters() {
  const ids = await getStarterIds();
  if (!ids.length) return [];
  const cosmetics = await cosmeticCache.fetch(ids);
  return ids.flatMap((id) => {
    const cosmetic = cosmetics[id];
    return cosmetic
      ? [{ id: cosmetic.id, name: cosmetic.name, type: cosmetic.type, data: cosmetic.data }]
      : [];
  });
}

/**
 * Grants the user's one starter ornament. Under the user's item-holder lock (shared with purchases and
 * box opens), so two tabs choosing two different starters cannot both pass the "none yet" check: the
 * UserCosmetic key is per cosmetic and would not stop them.
 */
export async function claimTreeFarmStarter({
  userId,
  cosmeticId,
}: {
  userId: number;
  cosmeticId: number;
}) {
  try {
    await dbWrite.$transaction(async (tx) => {
      await lockItemHolder(tx, userId);

      const starterIds = await getStarterIds(tx);
      if (!starterIds.includes(cosmeticId))
        throw throwBadRequestError('That is not a starter ornament');

      const [player] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT ${treeFarmPlayerSql()} AS ok FROM "User" u WHERE u.id = ${userId}
      `;
      if (!player?.ok) throw throwAuthorizationError("You can't pick a starter ornament right now");

      const existing = await tx.userCosmetic.findFirst({
        where: { userId, claimKey: TREE_FARM_STARTER_CLAIM_KEY },
        select: { cosmeticId: true },
      });
      if (existing) throw throwConflictError('You already picked your starter ornament');

      await tx.userCosmetic.create({
        data: { userId, cosmeticId, claimKey: TREE_FARM_STARTER_CLAIM_KEY },
        select: { userId: true },
      });
    });
  } catch (e) {
    if (isPrismaLockTimeout(e)) throw throwConflictError(ITEM_HOLDER_BUSY_MESSAGE);
    throw e;
  }

  await refreshOwnedStickerCache([userId]);
  return { cosmeticId };
}
