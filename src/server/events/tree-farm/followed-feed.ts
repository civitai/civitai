import { Prisma } from '@prisma/client';
import { constants } from '~/server/common/constants';
import { TREE_FARM_2026_ENDS_AT } from '~/shared/constants/treefarm2026.constants';

/**
 * The Followed feed's filter against shipped trees, or undefined when the viewer does not follow
 * CivitaiOfficial. Every shipped tree is a CivitaiOfficial post, and following that account is not
 * asking for every tree; trees stay on the images feed, Fresh Trees and the event page. `image`
 * filters rows aliased `i` (Image), `post` rows aliased `p` (Post).
 */
export function followedFeedTreeExclusion(
  follows: number[],
  feed: 'image' | 'post'
): Prisma.Sql | undefined {
  const official = constants.system.officialUserId;
  if (!followsOfficial(follows)) return undefined;
  return feed === 'image'
    ? Prisma.sql`(i."userId" <> ${official} OR NOT EXISTS (SELECT 1 FROM "EventTree" et WHERE et."imageId" = i.id))`
    : Prisma.sql`(p."userId" <> ${official} OR NOT EXISTS (SELECT 1 FROM "EventTree" et WHERE et."postId" = p.id))`;
}

export const followsOfficial = (follows: number[] | undefined) =>
  !!follows?.includes(constants.system.officialUserId);

/**
 * Feed calls one Followed page may take for a viewer who follows CivitaiOfficial: the feed picks
 * the page with the trees in it and the hydrate drops them (hq:feed_service_exclude_19zf).
 */
export const FOLLOWED_TREE_TOP_UP_CALLS = 3;

/**
 * The follow list the feed service is asked with: CivitaiOfficial is left out until the event ends,
 * because nearly everything it posts then is a tree (hq:feed_service_exclude_19zf). Its other
 * images are left out of Followed until then too, a cost accepted for the event.
 */
export function feedFollowList(follows: number[] | undefined, now = new Date()) {
  if (!follows || now >= TREE_FARM_2026_ENDS_AT) return follows;
  return follows.filter((id) => id !== constants.system.officialUserId);
}
