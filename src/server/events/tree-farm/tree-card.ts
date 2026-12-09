import { Prisma } from '@prisma/client';
import { CacheTTL } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { REDIS_KEYS } from '~/server/redis/client';
import { getEventUserMap } from '~/server/services/event.service';
import { createCachedObject } from '~/server/utils/cache-helpers';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import { ornamentOnImageSql } from './ornament-row';

/** Faces a shipped tree's feed card shows; the rest are counted. */
export const TREE_CARD_FACES = 4;

type TreeCardLookup = {
  imageId: number;
  ornaments: number;
  people: number;
  /** The first people to hang one, in hanging order, at most TREE_CARD_FACES. */
  placerIds: number[];
};

/** Each shipped tree among `ids`, keyed by image id; any other image gets no entry. */
export async function readTreeCards(db: Pick<typeof dbRead, '$queryRaw'>, ids: number[]) {
  if (!ids.length) return {};
  const rows = await db.$queryRaw<{ imageId: number; placerId: number | null }[]>`
    SELECT t."imageId", p."placerId" FROM "EventTree" t
    LEFT JOIN "Placement" p ON ${ornamentOnImageSql(Prisma.raw('t."imageId"'))}
    WHERE t.event = ${TREE_FARM_2026_EVENT} AND t.status = 'shipped'
      AND t."imageId" = ANY(${ids}::int[])
    ORDER BY p."createdAt", p.id
  `;
  const cards: Record<number, TreeCardLookup> = {};
  const people = new Map<number, Set<number>>();
  for (const { imageId, placerId } of rows) {
    cards[imageId] ??= { imageId, ornaments: 0, people: 0, placerIds: [] };
    if (placerId === null) continue;
    const card = cards[imageId];
    const seen = people.get(imageId) ?? new Set<number>();
    people.set(imageId, seen);
    card.ornaments++;
    if (seen.has(placerId)) continue;
    seen.add(placerId);
    card.people++;
    if (card.placerIds.length < TREE_CARD_FACES) card.placerIds.push(placerId);
  }
  return cards;
}

// A shipped tree is full, so its ornaments change only when a moderator takes one down: the TTL
// is that refresh. An image that is not a shipped tree is remembered for less, so a tree that ships
// after its image was looked up gets its card soon, and ids a caller invents expire soon.
const treeCardCache = createCachedObject<TreeCardLookup>({
  key: REDIS_KEYS.CACHES.TREE_FARM_TREE_CARD,
  idKey: 'imageId',
  staleWhileRevalidate: false,
  ttl: CacheTTL.hour,
  notFoundTtl: CacheTTL.md,
  lookupFn: async (ids, fromWrite) => readTreeCards(fromWrite ? dbWrite : dbRead, ids),
});

/** What the feed card of each shipped tree among `imageIds` shows, keyed by image id. */
export async function getTreeCards(imageIds: number[]) {
  if (!imageIds.length) return {};
  const cards = Object.values(await treeCardCache.fetch(imageIds));
  const users = await getEventUserMap([...new Set(cards.flatMap((card) => card.placerIds))]);
  return Object.fromEntries(
    cards.map(({ imageId, ornaments, people, placerIds }) => [
      imageId,
      {
        ornaments,
        people,
        faces: placerIds
          .map((id) => users.get(id))
          .filter((user) => !!user && !user.deletedAt)
          .map((user) => ({
            id: user!.id,
            username: user!.username,
            image: user!.image,
            profilePicture: user!.profilePicture ?? null,
          })),
      },
    ])
  );
}

export type TreeCard = Awaited<ReturnType<typeof getTreeCards>>[number];
