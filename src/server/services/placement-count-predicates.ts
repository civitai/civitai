import { Prisma } from '@prisma/client';
import type { PlacementSurface, PlacementTargetType } from '~/shared/utils/placement';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import { FREE_SLOT_HOLDING_STATUSES, freePlacementDayStart } from '~/shared/utils/placement';

// The placement predicates, once each: the free-tier counts, and the ornament-hang list filter.
// The free-tier count predicates, once each. The claim's in-transaction Prisma counts and their
// display-only Kysely counts (`countPlacements`) both take these
// objects, so the two cannot drift. Plain data in their own module: free-placement.service.ts
// exports nothing that could reach its advisory locks.

type SpaceTarget = { surface: PlacementSurface; targetType: PlacementTargetType; targetId: number };

/** Free placements on one space whose status still holds a slot. */
export const reservedFreeSlotsWhere = ({ surface, targetType, targetId }: SpaceTarget) => ({
  surface,
  targetType,
  targetId,
  free: true,
  status: { in: [...FREE_SLOT_HOLDING_STATUSES] },
});

/** A placer's free placements since UTC midnight, every surface and status. */
export const freePlacementsTodayWhere = (placerId: number) => ({
  placerId,
  free: true,
  createdAt: { gte: freePlacementDayStart() },
});

/** A placer's free placements on one space, every status. */
export const freePlacementsOnWhere = ({
  placerId,
  surface,
  targetType,
  targetId,
}: SpaceTarget & { placerId: number }) => ({ placerId, free: true, surface, targetType, targetId });

/**
 * Marker on a free row that an event waiver paid for instead of the free tier, in `Placement.data`.
 * Such a row is free (no escrow, `amount` 0) but spends none of the tier's capacity: the counts
 * above are read net of it through `teamWaivedWhere`.
 */
export const TEAM_WAIVER = 'team';

/**
 * The team-waived rows among those a free-tier predicate matches. A positive JSON match, so a row
 * with no `waiver` key is simply not one: `NOT` over a JSON path would drop those rows too, since
 * the missing key compares NULL.
 */
export const teamWaivedWhere = <W extends object>(where: W) => ({
  ...where,
  data: { path: ['waiver'], equals: TEAM_WAIVER },
});

/** Not the team waiver: its daily cap counts `team` rows, which ornaments must stay out of. */
export const EVENT_WAIVER = 'event';

export const eventWaivedWhere = <W extends object>(where: W) => ({
  ...where,
  data: { path: ['waiver'], equals: EVENT_WAIVER },
});

/**
 * A free-tier count, net of team- and event-waived rows. Counts in sequence, so a transaction client
 * can run it under its lock; each waived set is a disjoint subset of the base (one `waiver` value per
 * row), so the difference is exact.
 */
export async function countFreeTier<W extends object>(
  count: (
    where: W | ReturnType<typeof teamWaivedWhere<W>> | ReturnType<typeof eventWaivedWhere<W>>
  ) => Promise<number>,
  where: W
) {
  const all = await count(where);
  if (!all) return 0;
  return all - (await count(teamWaivedWhere(where))) - (await count(eventWaivedWhere(where)));
}

/**
 * Not a Tree Farm ornament hang, for lists of stickers somebody placed. A hang is a sticker-surface
 * row too (`ornamentPlacementData` writes `data.event`). The `OR` keeps rows with no `event` key:
 * a bare `not` over a JSON path drops them, since the missing key compares NULL.
 */
export const notOrnamentHangWhere = {
  OR: [
    { data: { path: ['event'], equals: Prisma.AnyNull } },
    { data: { path: ['event'], not: TREE_FARM_2026_EVENT } },
  ],
};
