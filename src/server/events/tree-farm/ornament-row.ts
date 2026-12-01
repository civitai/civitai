import { Prisma } from '@prisma/client';
import { EVENT_WAIVER } from '~/server/services/placement-count-predicates';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import type { StickerPlacementInput } from '~/shared/utils/sticker-placement';
import { normalizeStickerPlacement } from '~/shared/utils/sticker-placement';

/** SQL twin of `isOrnamentData`, over the Cosmetic row aliased `c`. */
export const ornamentCosmeticSql = (c: Prisma.Sql = Prisma.raw('c')) =>
  Prisma.sql`(${c}.data ->> 'event' = ${TREE_FARM_2026_EVENT} AND (${c}.data ->> 'ornament')::boolean IS TRUE)`;

/**
 * The `Placement.data` an ornament is written with. `waiver: 'event'` is what keeps it out of the
 * free sticker allowance and the team remix waiver (placement-count-predicates.ts).
 */
export const ornamentPlacementData = (o: {
  cosmeticId: number;
  pose: Omit<StickerPlacementInput, 'cosmeticId'>;
  comment?: string;
  treeId: number;
}) => ({
  cosmeticId: o.cosmeticId,
  ...normalizeStickerPlacement(o.pose),
  ...(o.comment ? { comment: o.comment } : {}),
  waiver: EVENT_WAIVER,
  event: TREE_FARM_2026_EVENT,
  treeId: o.treeId,
});
