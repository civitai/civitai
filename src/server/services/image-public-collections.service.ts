import { Prisma } from '@prisma/client';
import { ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import { CacheTTL } from '~/server/common/constants';
import { filterCollectionCovers } from '~/server/services/collection-cover-filter';
import type { Context } from '~/server/createContext';
import { dbRead } from '~/server/db/client';
import { REDIS_KEYS } from '~/server/redis/client';
import {
  assertImageVisibleToViewer,
  canSeeSongs,
} from '~/server/services/image-visibility.service';
import { isSessionOrFullUserKey } from '~/server/services/oauth/enforce-token-scope';
import { collectionSemanticEligibleText } from '~/server/services/semantic-collection-eligibility';
import { viewerExcludedUserIds } from '~/server/services/semantic-search-client';
import { getAllHiddenForUser } from '~/server/services/user-preferences.service';
import { imageSelect } from '~/server/selectors/image.selector';
import { relatedPostsBrowsingLevel } from '~/server/utils/browsing-level';
import { createCachedObject } from '~/server/utils/cache-helpers';
import { listedToViewer } from '~/server/services/reaction-privacy.service';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import { TRPCError } from '@trpc/server';
import { imageForViewer } from '~/shared/utils/image-blocked';

/** How many rows the image page shows. */
export const PUBLIC_COLLECTIONS_LIMIT = 5;
/** How many candidates are kept per image, so viewer filters rarely empty the list. */
const CANDIDATES_PER_IMAGE = 50;

/**
 * Which collections may be listed: the semantic search's public rule, plus the spec's
 * `availability = 'Public'` (the shared rule also admits EarlyAccess), never contest-mode (the
 * Contests card shows those) or profile folders.
 */
const listableCollectionText = `${collectionSemanticEligibleText()}
  AND c.availability = 'Public' AND c.mode IS DISTINCT FROM 'Contest' AND c.mode IS DISTINCT FROM 'Folder'`;

type PublicCollectionCandidate = {
  id: number;
  name: string;
  type: string | null;
  userId: number;
  username: string | null;
  nsfwLevel: number;
  itemCount: number;
  coverImageId: number | null;
};
type CachedImageCollections = { imageId: number; collections: PublicCollectionCandidate[] };

// Per image, a top-N under LIMIT rather than ranking every membership row and cutting afterwards.
async function queryPublicCollectionCandidates(imageIds: number[]) {
  return dbRead.$queryRaw<(PublicCollectionCandidate & { imageId: number })[]>`
    SELECT ids."imageId", top.*
    FROM (SELECT DISTINCT unnest(${imageIds}::int[]) "imageId") ids
    CROSS JOIN LATERAL (
      SELECT
        c.id,
        c.name,
        c.type,
        c."userId",
        u.username,
        c."nsfwLevel",
        COALESCE(cm."itemCount", 0)::int "itemCount",
        c."imageId" "coverImageId"
      FROM "CollectionItem" ci
      JOIN "Collection" c ON c.id = ci."collectionId"
      JOIN "User" u ON u.id = c."userId"
      LEFT JOIN "CollectionMetric" cm ON cm."collectionId" = c.id AND cm.timeframe = 'AllTime'
      WHERE ci."imageId" = ids."imageId"
        AND ci.status = 'ACCEPTED'
        AND ${Prisma.raw(listableCollectionText)}
      ORDER BY COALESCE(cm."itemCount", 0) DESC, c.id DESC
      LIMIT ${CANDIDATES_PER_IMAGE}
    ) top
    ORDER BY ids."imageId", top."itemCount" DESC, top.id DESC`;
}

// Lazy, like the other module-level cached objects: a top-level createCachedObject() breaks any
// suite that partially mocks cache-helpers and only transitively imports this module.
let cacheInstance: ReturnType<typeof createImagePublicCollectionsCache> | undefined;
function createImagePublicCollectionsCache() {
  return createCachedObject<CachedImageCollections>({
    key: REDIS_KEYS.CACHES.IMAGE_PUBLIC_COLLECTIONS,
    idKey: 'imageId',
    ttl: CacheTTL.md,
    // Most images are in no public collection; those cache as notFound markers. Nothing busts this:
    // every request re-checks the candidates live (below), so it only delays a new membership.
    lookupFn: async (ids) => {
      const imageIds = (Array.isArray(ids) ? ids : [ids]).filter((id) => id != null);
      const rows = await queryPublicCollectionCandidates(imageIds);
      const byImage: Record<string, CachedImageCollections> = {};
      for (const { imageId, ...collection } of rows) {
        const entry = (byImage[String(imageId)] ??= { imageId, collections: [] });
        entry.collections.push({
          id: collection.id,
          name: collection.name,
          type: collection.type,
          userId: collection.userId,
          username: collection.username,
          nsfwLevel: collection.nsfwLevel,
          itemCount: collection.itemCount,
          coverImageId: collection.coverImageId,
        });
      }
      return byImage;
    },
  });
}
function imagePublicCollectionsCache() {
  return (cacheInstance ??= createImagePublicCollectionsCache());
}

/**
 * The candidates still listable now, still holding this image, within the viewer's level, whose owner
 * has not opted out of being named to this viewer.
 */
async function liveCollectionIds(
  imageId: number,
  ids: number[],
  browsingLevel: number,
  viewerId: number | undefined
) {
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT c.id
    FROM "Collection" c
    JOIN "User" u ON u.id = c."userId"
    WHERE c.id = ANY(${ids}::int[])
      AND ${Prisma.raw(listableCollectionText)}
      AND (c."nsfwLevel" & ~${browsingLevel}::int) = 0
      AND ${listedToViewer(Prisma.raw('c."userId"'), viewerId)}
      AND EXISTS (
        SELECT 1 FROM "CollectionItem" ci
        WHERE ci."collectionId" = c.id AND ci."imageId" = ${imageId} AND ci.status = 'ACCEPTED'
      )`;
  return new Set(rows.map((row) => Number(row.id)));
}

export type PublicImageCollection = Awaited<ReturnType<typeof getPublicCollectionsByImage>>[number];

/**
 * Up to five public collections holding `imageId`, for the image page: biggest first. The shared
 * per-image cache answers "none" for most images before any other read; everything that decides
 * what this viewer sees (the image's own visibility, each collection's state and membership, the
 * level, hidden, blocked and opted-out owners, each cover) is checked live.
 */
export async function getPublicCollectionsByImage({
  imageId,
  browsingLevel: requestedBrowsingLevel,
  ctx,
}: {
  imageId: number;
  browsingLevel?: number;
  ctx: Context;
}) {
  const cached = await imagePublicCollectionsCache().fetch([imageId]);
  const candidates = cached[String(imageId)]?.collections ?? [];
  if (!candidates.length) return [];

  const visible = await assertImageVisibleToViewer({
    id: imageId,
    userId: ownerOrModeratorViewer(ctx)?.id,
    isModerator: actsAsModerator(ctx),
    music: canSeeSongs(ctx.user ?? undefined),
    ownerSeesHeld: isSessionOrFullUserKey(ctx),
  }).catch((error) => {
    if (error instanceof TRPCError && error.code === 'NOT_FOUND') return null;
    throw error;
  });
  if (!visible) return [];

  const browsingLevel = relatedPostsBrowsingLevel(ctx, requestedBrowsingLevel);
  const [live, hidden] = await Promise.all([
    liveCollectionIds(
      imageId,
      candidates.map((c) => c.id),
      browsingLevel,
      ctx.user?.id
    ),
    getAllHiddenForUser({ userId: ctx.user?.id }),
  ]);
  const excludedUsers = new Set(viewerExcludedUserIds(hidden));
  const songsVisible = canSeeSongs(ctx.user ?? undefined);
  const kept = candidates
    .filter(
      (c) => live.has(c.id) && !excludedUsers.has(c.userId) && (songsVisible || c.type !== 'Music')
    )
    .slice(0, PUBLIC_COLLECTIONS_LIMIT);
  if (!kept.length) return [];

  // Covers are read live: nothing cached decides whether this viewer may see one.
  const coverIds = kept.map((c) => c.coverImageId).filter((id): id is number => id != null);
  const covers = coverIds.length
    ? await dbRead.image.findMany({
        where: { id: { in: coverIds } },
        select: { ...imageSelect, tosViolation: true, poi: true, minor: true },
      })
    : [];
  const coverById = new Map(covers.map((cover) => [cover.id, cover]));
  const rows = await filterCollectionCovers(
    kept.map((c) => ({
      ...c,
      image: c.coverImageId ? coverById.get(c.coverImageId) ?? null : null,
    })),
    ctx,
    requestedBrowsingLevel
  );

  return rows.map(({ image, ...collection }) => ({
    id: collection.id,
    name: collection.name,
    nsfwLevel: collection.nsfwLevel,
    itemCount: collection.itemCount,
    user: { id: collection.userId, username: collection.username },
    image:
      image && !excludedUsers.has(image.userId)
        ? // The feed's projection: server-owned metadata keys never leave the server.
          imageForViewer(
            {
              id: image.id,
              url: image.url,
              name: image.name,
              type: image.type,
              width: image.width,
              height: image.height,
              hash: image.hash,
              metadata: image.metadata as MixedObject | null,
              nsfwLevel: image.nsfwLevel,
              userId: image.userId,
              poi: image.poi,
              minor: image.minor,
              tagIds: image.tags.map((t) => t.tag.id),
            },
            false
          )
        : null,
  }));
}
