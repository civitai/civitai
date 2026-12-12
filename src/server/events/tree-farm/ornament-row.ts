import { Prisma } from '@prisma/client';
import { EVENT_WAIVER } from '~/server/services/placement-count-predicates';
import {
  TREE_CAPACITY,
  TREE_FARM_2026_EVENT,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import type { StickerPlacementInput } from '~/shared/utils/sticker-placement';
import { normalizeStickerPlacement } from '~/shared/utils/sticker-placement';

/** The start of the current UTC day: the once-a-day window and the line's daily counts. */
export const utcDayStartSql = Prisma.sql`date_trunc('day', now() AT TIME ZONE 'UTC')`;

/** SQL twin of `isOrnamentData`, over the Cosmetic row aliased `c`. */
export const ornamentCosmeticSql = (c: Prisma.Sql = Prisma.raw('c')) =>
  Prisma.sql`(${c}.data ->> 'event' = ${TREE_FARM_2026_EVENT} AND (${c}.data ->> 'ornament')::boolean IS TRUE)`;

/** A Cosmetic row `c` that is a Tree Farm ornament sticker. */
export const stickerOrnamentSql = () =>
  Prisma.sql`c.type = 'Sticker'::"CosmeticType" AND ${ornamentCosmeticSql()}`;

/** `Placement.data[AUTO_HUNG_KEY] = true` marks a hang Civchan made for its placer. */
export const AUTO_HUNG_KEY = 'autoHung';

/**
 * The `Placement.data` an ornament is written with. `waiver: 'event'` is what keeps it out of the
 * free sticker allowance and the team remix waiver (placement-count-predicates.ts).
 */
export const ornamentPlacementData = (o: {
  cosmeticId: number;
  pose: Omit<StickerPlacementInput, 'cosmeticId'>;
  comment?: string;
  treeId: number;
  autoHung?: boolean;
}) => ({
  cosmeticId: o.cosmeticId,
  ...normalizeStickerPlacement(o.pose),
  ...(o.comment ? { comment: o.comment } : {}),
  waiver: EVENT_WAIVER,
  event: TREE_FARM_2026_EVENT,
  treeId: o.treeId,
  ...(o.autoHung ? { [AUTO_HUNG_KEY]: true } : {}),
});

/** A Placement `p` that is an ornament on the tree image: what fills a tree. */
export const ornamentOnImageSql = (imageId: Prisma.Sql) =>
  Prisma.sql`p.surface = 'sticker' AND p."targetType" = 'image' AND p."targetId" = ${imageId}
    AND p.status = 'approved'`;

/**
 * A Placement `p` that used this ornament's day, in any status: a taken-down one still did. Except an
 * owner removal of a pre-START hang, so a tester can hang it again on launch day. Only the preview
 * reset makes one for a hang this day: the owner path's week-long lock refuses a recent hang, and a
 * moderator's takedown is `removedBy = 'moderator'`, which still uses the day.
 */
export const hungTodaySql = (
  placerId: Prisma.Sql,
  cosmeticId: Prisma.Sql,
  startsAt: Date = TREE_FARM_2026_STARTS_AT
) =>
  Prisma.sql`p."placerId" = ${placerId}
    AND p.free = true
    AND p."createdAt" >= ${utcDayStartSql}
    AND NOT (p.status = 'removed' AND p."removedBy" = 'owner' AND p."createdAt" < ${startsAt})
    AND p.data ->> 'waiver' = ${EVENT_WAIVER}
    AND p.data ->> 'event' = ${TREE_FARM_2026_EVENT}
    AND (p.data ->> 'cosmeticId')::int = ${cosmeticId}`;

/** Why placeOrnament refuses this hang, given what it read under its locks; null to hang it. */
export function ornamentRefusal({
  ornaments,
  hungToday,
}: {
  ornaments: number;
  hungToday: boolean;
}) {
  if (ornaments >= TREE_CAPACITY) return 'This tree is full';
  if (hungToday) return "You've already hung that ornament today";
  return null;
}
