import { Prisma } from '@prisma/client';
import { CacheTTL } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { REDIS_KEYS } from '~/server/redis/client';
import { profilePictureCache, userBasicCache } from '~/server/redis/caches';
import { keptOffPlacementIds } from '~/server/services/sticker-placement.service';
import { createCachedObject } from '~/server/utils/cache-helpers';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import { ornamentOnImageSql } from './ornament-row';

/** Faces a shipped tree's feed card shows; the rest are counted. */
export const TREE_CARD_FACES = 4;
/** Placers kept per tree: spares, so a deleted account among the first still leaves a full row. */
const FACE_CANDIDATES = TREE_CARD_FACES * 2;

type TreeCardLookup = {
  imageId: number;
  ornaments: number;
  people: number;
  /** The first people to hang one, in hanging order, at most FACE_CANDIDATES. */
  placerIds: number[];
};

/**
 * Each shipped tree among `ids`, keyed by image id; any other image gets no entry. An ornament a
 * moderator kept off the image is not drawn, so it is not counted either.
 */
export async function readTreeCards(
  db: Pick<typeof dbRead, '$queryRaw'>,
  ids: number[],
  keptOff = keptOffPlacementIds
) {
  if (!ids.length) return {};
  const rows = await db.$queryRaw<
    { id: number | null; imageId: number; placerId: number | null; cosmeticId: number | null }[]
  >`
    SELECT p.id, t."imageId", p."placerId", (p.data ->> 'cosmeticId')::int AS "cosmeticId"
    FROM "EventTree" t
    LEFT JOIN "Placement" p ON ${ornamentOnImageSql(Prisma.raw('t."imageId"'))}
    WHERE t.event = ${TREE_FARM_2026_EVENT} AND t.status = 'shipped'
      AND t."imageId" = ANY(${ids}::int[])
    ORDER BY p."createdAt", p.id
  `;
  const hidden = await keptOff(
    rows.flatMap((row) =>
      row.id === null ? [] : [{ id: row.id, targetId: row.imageId, cosmeticId: row.cosmeticId }]
    )
  );
  const cards: Record<number, TreeCardLookup> = {};
  const people = new Map<number, Set<number>>();
  for (const { id, imageId, placerId } of rows) {
    cards[imageId] ??= { imageId, ornaments: 0, people: 0, placerIds: [] };
    if (id === null || placerId === null || hidden.has(id)) continue;
    const card = cards[imageId];
    const seen = people.get(imageId) ?? new Set<number>();
    people.set(imageId, seen);
    card.ornaments++;
    if (seen.has(placerId)) continue;
    seen.add(placerId);
    card.people++;
    if (card.placerIds.length < FACE_CANDIDATES) card.placerIds.push(placerId);
  }
  return cards;
}

// A shipped tree takes no more ornaments; a moderator takedown reaches the card within the TTL.
// A miss is short so a tree that ships after its image was first looked up appears soon.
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
  // Only what a face draws: no cosmetics, which getEventUserMap would also fetch.
  const placerIds = [...new Set(cards.flatMap((card) => card.placerIds))];
  const [users, pictures] = await Promise.all([
    userBasicCache.fetch(placerIds),
    profilePictureCache.fetch(placerIds),
  ]);
  return Object.fromEntries(
    cards.map(({ imageId, ornaments, people, placerIds }) => [
      imageId,
      {
        ornaments,
        people,
        faces: placerIds
          .map((id) => users[id])
          .filter((user) => !!user && !user.deletedAt)
          .slice(0, TREE_CARD_FACES)
          .map((user) => ({
            id: user.id,
            username: user.username,
            image: user.image,
            profilePicture: (pictures[user.id] as (typeof pictures)[number] | undefined) ?? null,
          })),
      },
    ])
  );
}

export type TreeCard = Awaited<ReturnType<typeof getTreeCards>>[number];
