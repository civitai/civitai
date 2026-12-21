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

/** A Cosmetic row `c` that was an ornament until the post-event job made it an ordinary sticker. */
export const retiredOrnamentCosmeticSql = () =>
  Prisma.sql`(c.data ->> 'event' = ${TREE_FARM_2026_EVENT} AND (c.data ->> 'ornamentRetired')::boolean IS TRUE)`;

/**
 * An ornament sticker, live or retired. For the boards' history (owned, showcase, most hung), which
 * run until claims close, a week past the event; every gate on hanging or sending stays live-only.
 */
export const stickerOrnamentEverSql = () =>
  Prisma.sql`c.type = 'Sticker'::"CosmeticType" AND (${ornamentCosmeticSql()} OR ${retiredOrnamentCosmeticSql()})`;

/** How long an ornament recharges after it is hung. */
export const ORNAMENT_RECHARGE_MS = 20 * 60 * 60 * 1000;
const rechargeInterval = Prisma.raw(`interval '${ORNAMENT_RECHARGE_MS / 1000} seconds'`);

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
  /** When the ornament can hang again, as an ISO instant. */
  readyAt: string;
}) => ({
  cosmeticId: o.cosmeticId,
  ...normalizeStickerPlacement(o.pose),
  ...(o.comment ? { comment: o.comment } : {}),
  waiver: EVENT_WAIVER,
  event: TREE_FARM_2026_EVENT,
  treeId: o.treeId,
  readyAt: o.readyAt,
  ...(o.autoHung ? { [AUTO_HUNG_KEY]: true } : {}),
});

/** A Placement `p` that is an ornament on the tree image: what fills a tree. */
export const ornamentOnImageSql = (imageId: Prisma.Sql) =>
  Prisma.sql`p.surface = 'sticker' AND p."targetType" = 'image' AND p."targetId" = ${imageId}
    AND p.status = 'approved'`;

/**
 * When the hang `p` lets its ornament hang again, as a UTC timestamp like `createdAt`. The recharge
 * caps a stored `data.readyAt`, so hangs written under the old 24-hour recharge get the shorter one. A
 * hang written before `data.readyAt` existed recharges at the next 00:00 UTC, the old daily reset.
 */
export const hangReadyAtSql = Prisma.sql`CASE WHEN p.data ->> 'readyAt' IS NULL
    THEN date_trunc('day', p."createdAt") + interval '1 day'
    ELSE least(
      (p.data ->> 'readyAt')::timestamptz AT TIME ZONE 'UTC',
      p."createdAt" + ${rechargeInterval}
    )
  END`;

/**
 * A Placement `p` that keeps this ornament recharging, in any status: a taken-down one still does.
 * Except an owner removal of a pre-START hang, so a tester can hang it again on launch day. Only the
 * preview reset makes one for a recent hang: the owner path's week-long lock refuses one, and a
 * moderator's takedown is `removedBy = 'moderator'`, which still counts.
 */
export const hungTodaySql = (
  placerId: Prisma.Sql,
  cosmeticId: Prisma.Sql,
  startsAt: Date = TREE_FARM_2026_STARTS_AT
) =>
  Prisma.sql`p."placerId" = ${placerId}
    AND p.free = true
    AND p."createdAt" > (now() AT TIME ZONE 'UTC') - interval '24 hours'
    AND ${hangReadyAtSql} > now() AT TIME ZONE 'UTC'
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
  if (hungToday) return 'That ornament is still recharging';
  return null;
}
