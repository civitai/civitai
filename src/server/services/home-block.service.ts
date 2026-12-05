import type { Prisma } from '@prisma/client';
import type { SessionUser } from '~/types/session';
import type { CoverageAudience } from '~/server/services/generation/coverage-source';
import { CacheTTL } from '~/server/common/constants';
import { CrucibleSort, ImageSort, ModelSort } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { isFliptPublic } from '~/server/flipt/tester-segment';
import { dbReadFallbackCounter } from '~/server/prom/client';
import { countHomeBlockGet } from '~/server/prom/home-block-get.metrics';
import type { HomeBlockGetTier } from '~/server/prom/home-block-get.metrics';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import {
  homeBlockByIdSelect,
  readHomeBlockViaKysely,
  readHomeBlockViaPrisma,
} from '~/server/services/hot-reads-5.reads';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type {
  GetHomeBlockByIdInputSchema,
  GetHomeBlocksInputSchema,
  GetSystemHomeBlocksInputSchema,
  HomeBlockMetaSchema,
  SetHomeBlocksOrderInputSchema,
  UpsertHomeBlockInput,
} from '~/server/schema/home-block.schema';
import type { ImageInclude } from '~/server/schema/image.schema';
import type { getCurrentAnnouncements } from '~/server/services/announcement.service';
import {
  getCollectionById,
  getCollectionItemsByCollectionId,
} from '~/server/services/collection.service';
import { getShopSectionsWithItems } from '~/server/services/cosmetic-shop.service';
import { getAllImagesIndex } from '~/server/services/image.service';
import { getCrucibles, withEntryCounts } from '~/server/services/crucible.service';
import { crucibleListSelect } from '~/server/selectors/crucible.selector';
import {
  bustSystemHomeBlockCaches,
  forgetHomeBlockRows,
  readHomeBlockRowThrough,
  getHomeBlockCached,
} from '~/server/services/home-block-cache.service';
import {
  assertValidHomeBlockFeatureFlag,
  canViewHomeBlock,
  filterViewableHomeBlocks,
} from '~/server/services/home-block-access';
import type { EventViewer } from '~/server/events/event-access';
import { getLeaderboardsWithResults } from '~/server/services/leaderboard.service';
import type { GetModelsWithImagesAndModelVersions } from '~/server/services/model.service';
import {
  getFeaturedModels,
  getModelsWithImagesAndModelVersions,
} from '~/server/services/model.service';
import {
  computeFeaturedCollectionsState,
  getFeaturedCollectionsState,
} from '~/server/jobs/refresh-featured-collections-eligibility';
import { takeFeaturedCollectionCycle } from '~/server/services/featured-collections-rotation';
import { isCollectionReadShared } from '~/server/services/collection-item-access';
import { getCollectionBlockAudience } from '~/server/services/home-block-collection-access';
import { fetchThroughCache } from '~/server/utils/cache-helpers';
import { GET_ALL_IMAGES_PER_MODEL_SLIM } from '~/server/utils/model-getall-images';
import {
  isPrismaRecordNotFound,
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import {
  allBrowsingLevelsFlag,
  hasPublicBrowsingLevel,
  isPublicOnlyBrowsingLevel,
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { HOME_BLOCK_ITEMS_PER_ROW } from '~/shared/constants/home-block.constants';
import { capPerUser } from '~/shared/utils/cap-per-user';
import {
  COSMETIC_SHOP_ROTATION_DEFAULTS,
  rotateShopSectionItems,
  shopBlockMaxItems,
} from '~/shared/utils/cosmetic-shop-rotation';
import { CrucibleStatus, HomeBlockType, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { normalizeCrucibleEventTag } from '~/shared/constants/crucible.constants';
import type { DomainColor } from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { withoutImageMetaIf } from '~/server/utils/generation-data-access';

/**
 * A collection block's covers and items carry no image `meta` (prompt, settings), for any viewer.
 * A block's content is one shared cache entry and one edge-cached body for everyone, so it cannot
 * hold what `generationDataRequiresLogin` withholds from a signed-out viewer, and no home block
 * renders it.
 */
function homeBlockCoverWithoutMeta<
  T extends Parameters<typeof imageForViewer>[0] & { meta?: unknown }
>(image: T | null) {
  return image && withoutImageMetaIf(true, imageForViewer(image, false));
}

function homeBlockItemWithoutMeta<I extends { type: string; data: unknown }>(item: I): I {
  if (item.type === 'image')
    return { ...item, data: withoutImageMetaIf(true, item.data as { meta?: unknown }) };
  if (item.type === 'article') {
    const data = item.data as { coverImage?: { meta?: unknown } | null };
    if (data.coverImage)
      return { ...item, data: { ...data, coverImage: withoutImageMetaIf(true, data.coverImage) } };
  }
  return item;
}

/**
 * The list endpoint hands `metadata` straight to the block components (`src/pages/home/index.tsx`),
 * which render the title, link and layout from it — so a clone's empty column has to be resolved
 * here too, not only on the by-id content path.
 */
const resolveMetadataForAll = async <
  T extends { metadata: Prisma.JsonValue; sourceId?: number | null }
>(
  rows: T[]
) => {
  if (!rows.some((r) => r.sourceId)) return rows;
  return Promise.all(
    rows.map(async (r) => ({ ...r, metadata: await resolveHomeBlockMetadata(r) }))
  );
};

const homeBlockSelect = {
  id: true,
  metadata: true,
  type: true,
  userId: true,
  sourceId: true,
  index: true,
} as const;

type GetHomeBlocksArgs = {
  userId?: number;
  ownedOnly?: boolean;
  ids?: number[];
  includeSource?: boolean;
};

// Gated per viewer AFTER every read, including the shared permanent-block cache, which must keep
// holding rows unfiltered: a filtered list under a shared key would serve one viewer's set to all.
export const getHomeBlocks = async ({
  viewer,
  ...args
}: GetHomeBlocksArgs & { viewer: EventViewer }) => {
  const rows = await getUngatedHomeBlocks(args);
  return filterViewableHomeBlocks<(typeof rows)[number]>(rows, viewer);
};

const getUngatedHomeBlocks = async ({
  userId,
  ownedOnly,
  ids,
  includeSource = false,
}: GetHomeBlocksArgs) => {
  const hasCustomHomeBlocks = await userHasCustomHomeBlocks(userId);

  if (ownedOnly && !userId) {
    throw throwBadRequestError('You must be logged in to view your home blocks.');
  }

  if (!hasCustomHomeBlocks && !ownedOnly && !ids) {
    return getSystemHomeBlocks({ input: {} });
  }

  const select = {
    ...homeBlockSelect,
    ...(includeSource && { source: { select: { userId: true } } }),
  };

  // The editor's seed. Permanent blocks are unioned in for everyone and cannot be reordered or
  // removed, so offering them here gives the user controls that silently do nothing — and for a
  // user with no rows yet this branch reads back the SYSTEM blocks (userId -1 below), which is
  // how a clone of a permanent block got written in the first place.
  const excludePermanent: Prisma.HomeBlockWhereInput = {
    permanent: false,
    OR: [{ sourceId: null }, { source: { permanent: false } }],
  };

  const where: Prisma.HomeBlockWhereInput = ownedOnly
    ? { userId, ...excludePermanent }
    : { id: ids ? { in: ids } : undefined };

  const userBlocks = await resolveMetadataForAll(
    await dbRead.homeBlock.findMany({
      select,
      orderBy: { index: { sort: 'asc', nulls: 'last' } },
      where: { ...where, userId: hasCustomHomeBlocks ? userId : -1 },
    })
  );

  if (ownedOnly || ids) return userBlocks;

  // Fetch permanent blocks through cache since they rarely change
  const permanentBlocks = await fetchThroughCache(
    REDIS_KEYS.CACHES.HOME_BLOCKS_PERMANENT,
    async () =>
      dbRead.homeBlock.findMany({
        select,
        orderBy: { index: { sort: 'asc', nulls: 'last' } },
        where: { permanent: true },
      }),
    { ttl: CacheTTL.day }
  );

  // A clone carries its own row id, so dedupe by id can't see that it and the permanent block
  // below are the same block — drop clones of permanent blocks before the union or both render.
  const permanentIds = new Set(permanentBlocks.map((b) => b.id));
  const ownBlocks = userBlocks.filter((b) => !b.sourceId || !permanentIds.has(b.sourceId));

  // Combine and deduplicate - user blocks take precedence over permanent
  const blockMap = new Map(ownBlocks.map((b) => [b.id, b]));
  for (const block of permanentBlocks) {
    if (!blockMap.has(block.id)) blockMap.set(block.id, block);
  }

  return Array.from(blockMap.values()).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
};

export const getSystemHomeBlocks = async ({ input }: { input: GetSystemHomeBlocksInputSchema }) => {
  const homeBlocks = await dbRead.homeBlock.findMany({
    select: homeBlockSelect,
    orderBy: { index: { sort: 'asc', nulls: 'last' } },
    where: {
      userId: -1,
      permanent: input.permanent !== undefined ? input.permanent : undefined,
    },
  });

  // Resolved, because the gate reads the flag from a sourced row's source.
  return Promise.all(
    homeBlocks.map(async (homeBlock) => ({
      ...homeBlock,
      metadata: homeBlock.sourceId
        ? await resolveHomeBlockMetadata(homeBlock)
        : (homeBlock.metadata as HomeBlockMetaSchema),
    }))
  );
};

export const getHomeBlockById = async ({
  id,
  domain,
  viewer,
  onViewerOnly,
}: GetHomeBlockByIdInputSchema & {
  /** Called when the answer is for this viewer only, so the caller keeps it out of shared caches. */
  onViewerOnly?: () => void;
  // Read ONLY to refuse a gated row before the shared read, never to shape the body.
  //
  // 1. The result is stored in a SHARED Redis entry with no user segment. This path goes
  //    through `getHomeBlockCached` (`~/server/services/home-block-cache.service.ts`),
  //    whose key is built from the block's type, its identifier and the domain only.
  //    Personalizing the result off the viewer would therefore write one caller's body under
  //    a key every other caller reads — a cross-user leak that exists even with
  //    `edgeCacheIt` removed from the procedure entirely, because the leak is in the
  //    server-side cache, not in the response headers.
  //
  // 2. `homeBlock.getHomeBlock` is additionally edge-cached, so a personalized body would
  //    also be served from the edge to every other caller of the same URL. A gated row's
  //    200 is kept off the edge by the controller (`isHomeBlockGated`).
  viewer: EventViewer;
}) => {
  // Counted once per call in `home_block_get_total` (`~/server/prom/home-block-get.metrics`), under
  // the tier each path sets as it returns, or `error` if it throws.
  const answer: { tier: HomeBlockGetTier; type: string | undefined } = {
    tier: 'error',
    type: undefined,
  };
  try {
    const homeBlockFindArgs = {
      select: homeBlockByIdSelect,
      where: {
        id,
      },
    } as const;
    // A miss (a missing row, or any error) on the replica falls back to the primary, through Prisma.
    // A row missing there too answers null, the same answer as a block this viewer may not see. A call
    // with no `id` (the input allows it) stays on Prisma, which rejects it as before.
    const fallback = () => {
      dbReadFallbackCounter.inc({ entity: 'homeBlock', caller: 'getHomeBlockById' });
      return dbWrite.homeBlock.findUnique(homeBlockFindArgs);
    };
    // With `home-block-server-cache` on, through this process's copy of the row for up to 10s
    // (`readHomeBlockRowThrough`: the staleness bound and why it cannot widen who sees a block).
    const homeBlock =
      id !== undefined
        ? await readHomeBlockRowThrough(id, async (blockId) =>
            readHomeBlockViaKysely((await loadKyselyDb()).kyselyRead, blockId).then(
              (row) => row ?? fallback(),
              fallback
            )
          )
        : await readHomeBlockViaPrisma(dbRead, id).catch(fallback);

    if (!homeBlock) {
      answer.tier = 'not_found';
      return null;
    }

    answer.type = homeBlock.type;
    const row = { ...homeBlock, metadata: homeBlock.metadata as HomeBlockMetaSchema };
    const { metadata, fromSystem } = await resolveHomeBlockSource(row);
    if (!(await canViewHomeBlock({ type: row.type, metadata }, viewer))) {
      answer.tier = 'denied';
      return null;
    }

    if (row.type === HomeBlockType.Collection) {
      const audience = await getCollectionBlockAudience({
        // A clone of a system block shows the collection the system block chose.
        blockUserId: fromSystem ? -1 : row.userId,
        collectionId: metadata.collection?.id,
        viewer,
      });
      if (audience === 'none') {
        answer.tier = 'denied';
        return null;
      }
      if (audience === 'viewer') {
        onViewerOnly?.();
        // The same read as the shared path (`getHomeBlockCached`), with no user, kept out of it.
        const block = await getHomeBlockData({
          homeBlock: { ...row, metadata },
          input: { limit: 14 * 4, domain },
        });
        answer.tier = 'uncached';
        return block ? { ...block, ...row, metadata } : null;
      }
    }

    const block = await getHomeBlockCached(
      row,
      domain,
      metadata,
      { resolveHomeBlockMetadata, getHomeBlockData },
      (tier) => {
        answer.tier = tier;
      }
    );
    const rotation = metadata.cosmeticShopSection;
    if (!block?.cosmeticShopSection || !rotation?.random) return block;

    const visible = shopBlockMaxItems(rotation) ?? COSMETIC_SHOP_ROTATION_DEFAULTS.maxItems;
    const rotated = rotateShopSectionItems(block.cosmeticShopSection.items, {
      sectionId: rotation.id,
      rotateHours: rotation.rotateHours,
      now: Date.now(),
      visible,
      getId: (item) => item.shopItem.id,
    });
    return {
      ...block,
      cosmeticShopSection: {
        ...block.cosmeticShopSection,
        // A rotating block shows a handful of a section that can hold over a hundred. Three times
        // that is room for the client to drop blocked sellers and still fill the row.
        items: rotated.slice(0, 3 * visible),
      },
    };
  } catch (error) {
    // Even after a tier answered: a throw past it (the shop rotation) is still a failed call.
    answer.tier = 'error';
    throw error;
  } finally {
    countHomeBlockGet({ type: answer.type, tier: answer.tier, viewer });
  }
};

// `moreHref` is carried from the block's own metadata, not from the board row, so
// it has to be grafted onto the service's return type.
type GetLeaderboardsWithResults = (AsyncReturnType<typeof getLeaderboardsWithResults>[number] & {
  moreHref?: string;
})[];
type GetAnnouncements = AsyncReturnType<typeof getCurrentAnnouncements>;
type GetCollectionWithItems = AsyncReturnType<typeof getCollectionById> & {
  items: AsyncReturnType<typeof getCollectionItemsByCollectionId>['items'];
};
type GetShopSectionsWithItems = AsyncReturnType<typeof getShopSectionsWithItems>[number];

/** A Feed block's resolved slice. `entity` tells the renderer which card to use. */
export type FeedBlockItems =
  | { entity: 'images'; items: AsyncReturnType<typeof getAllImagesIndex>['items'] }
  | { entity: 'models'; items: GetModelsWithImagesAndModelVersions[] }
  | { entity: 'crucibles'; items: AsyncReturnType<typeof getFeedCrucibles> };

export type PickedFeaturedCollection = {
  collection: AsyncReturnType<typeof getCollectionById>;
  items: AsyncReturnType<typeof getCollectionItemsByCollectionId>['items'];
  rows: number;
  limit: number;
  // Optional because a Redis entry written before this field existed still deserializes
  // into this type; those render uncapped until the 3-minute block cache turns over.
  maxPerUser?: number;
};

export type HomeBlockWithData = {
  id: number;
  metadata: HomeBlockMetaSchema;
  type: HomeBlockType;
  userId?: number;
  index?: number | null;
  sourceId?: number | null;
  /** The source row's owner, on `getHomeBlocks` rows read with `includeSource`. */
  source?: { userId: number } | null;
  collection?: GetCollectionWithItems;
  leaderboards?: GetLeaderboardsWithResults;
  announcements?: GetAnnouncements;
  cosmeticShopSection?: GetShopSectionsWithItems;
  featuredModels?: GetModelsWithImagesAndModelVersions[];
  pickedCollections?: PickedFeaturedCollection[];
  feedItems?: FeedBlockItems;
};

// Baseline feed inputs a Feed block always applies. These are the shape the feed
// services require, not policy — anything a block should be able to vary belongs in
// the metadata allowlist instead.
const imageFeedDefaults = {
  period: MetricTimeframe.Week,
  periodMode: 'published',
  sort: ImageSort.MostReactions,
  // Every one of these is load-bearing for the card, and the feed returns null/[] for
  // whatever is missing rather than erroring:
  //   cosmetics + profilePictures -> the creator's avatar and frame
  //   tagIds -> what useApplyHiddenPreferences matches a viewer's hidden tags against,
  //             so omitting it silently stops honoring them
  // getInfiniteImagesHandler appends tagIds for the same reason; this path calls
  // getAllImagesIndex directly, so it has to ask for them itself.
  include: ['cosmetics', 'profilePictures', 'tagIds'] as ImageInclude[],
  withMeta: false,
  types: undefined,
} as const;

// Mirrors `homeBlockMetaSchema.feed.limit`, which never runs: `getHomeBlockData` casts the
// stored metadata rather than parsing it, and no route writes a Feed block — the only writer is
// hand-written SQL. So these are the sole guard against a typo, not a redundant second one.
const FEED_FETCH_CEILING = 100;
const FEED_FETCH_DEFAULT = 28;

/**
 * How many items a Feed block fetches. Nothing scales the configured value, so what the config
 * says is what ships — a `limit` of 42 fetches 42.
 *
 * The value has to sit well above the rendered slice (`rows * HOME_BLOCK_ITEMS_PER_ROW`), because
 * `maxPerUser` and the viewer's own hidden-preferences filter both thin the pool after the fetch.
 * Outside "new & upcoming" blocks the fetch applies no per-creator cap of its own, so the head of
 * the pool is creator-concentrated.
 *
 * Exported for unit tests.
 */
export function resolveFeedFetchLimit(limit?: number) {
  return Math.min(limit ?? FEED_FETCH_DEFAULT, FEED_FETCH_CEILING);
}

// "New & upcoming" blocks exist to show creators without an established following. Sorted by
// reactions alone, the pool went to a handful of the board's biggest accounts (2026-10-07: 42
// images from 15 of 200 creators, one holding 14), and the client's per-view cap only rotated
// which two of theirs showed. So these blocks cap each creator's share of the pool itself, not
// just of the view, and the images block caps followers in its creator list.
// The models board (`new_creators`) applies the same < 1000 rule in its own Leaderboard.query SQL,
// which lives in the database: retune both together.
const NEW_CREATORS_MAX_FOLLOWERS = 1000;
// Filling 42 at 2 per creator took the top 98 ranked images on 2026-10-07.
const NEW_CREATORS_POOL_OVERFETCH = 3;
const NEW_CREATORS_POOL_FETCH_CEILING = 150;

/** Exported for unit tests. */
export function newCreatorsPoolFetchLimit(limit: number) {
  return Math.min(limit * NEW_CREATORS_POOL_OVERFETCH, NEW_CREATORS_POOL_FETCH_CEILING);
}

// Both model-carrying home blocks take this pair. The images come straight from the shared
// cache, in `postId,index` order and never browsing-level filtered, so a plain cap can leave
// a mixed-level model with no image a given viewer may see — and the client-side filter then
// drops the whole model rather than the image. The bit-coverage slice is what makes the cap
// safe, which is why the two travel together.
const slimModelImages = {
  imagesPerModel: GET_ALL_IMAGES_PER_MODEL_SLIM,
  biasImageSlice: true,
} as const;

const modelFeedDefaults = {
  period: MetricTimeframe.Week,
  periodMode: 'published',
  sort: ModelSort.HighestRated,
  favorites: false,
  hidden: false,
} as const;

const CRUCIBLE_FEED_LIMIT = 8;

/**
 * Running crucibles first, then upcoming, each by prize pool: `getCrucibles` under the PrizePool
 * sort. No viewer, because the result is shared-cached; the client still applies the viewer's
 * hidden users and browsing level.
 */
const getFeedCrucibles = async ({
  eventTag,
  limit,
  browsingLevel,
  domain,
}: {
  eventTag: string;
  limit: number;
  browsingLevel: number;
  domain?: DomainColor;
}) => {
  const { items } = await getCrucibles({
    input: {
      limit: Math.min(limit, CRUCIBLE_FEED_LIMIT),
      sort: CrucibleSort.PrizePool,
      status: [CrucibleStatus.Active, CrucibleStatus.Pending],
      browsingLevel,
    },
    select: crucibleListSelect,
    isGreen: domain === 'green',
    eventTag,
  });
  return withEntryCounts(items);
};

// PG only unless a block opts up. The rest of the site treats PG+PG13 as "SFW", but
// nothing on the home page has passed human review before appearing there.
const feedBrowsingLevel = (level?: 'public' | 'sfw') =>
  level === 'sfw' ? sfwBrowsingLevelsFlag : publicBrowsingLevelsFlag;

/**
 * Every system block's metadata, in one cache entry. There are 9 rows, they change only when a
 * mod edits the homepage, and every clone render needs one of them — so this is read far more
 * often than the per-block content caches it feeds.
 *
 * Busted by `bustSystemHomeBlockCaches` on every write that goes through the app.
 *
 * The TTL bounds the OUT-OF-BAND window instead — a Retool or direct-SQL edit busts nothing, and
 * this entry now supplies both the config and the cache identifier, so a stale one cannot be
 * cleared by busting the content key. Three minutes matches the shortest content TTL below it,
 * which keeps that window no worse than it was when each clone re-read its source per render.
 * Do not raise it to a day to save 9 rows' worth of reads: that is a day of a moderator's
 * homepage edit not reaching the users who cloned it.
 */
const getSystemBlockMetadata = async () =>
  fetchThroughCache(
    REDIS_KEYS.CACHES.HOME_BLOCKS_SYSTEM,
    async () => {
      const rows = await dbRead.homeBlock.findMany({
        where: { userId: -1 },
        select: { id: true, metadata: true },
      });
      return Object.fromEntries(rows.map((r) => [r.id, r.metadata as HomeBlockMetaSchema]));
    },
    { ttl: CacheTTL.sm }
  );

/**
 * A linked clone is a POINTER: the system block it points at owns its content and its
 * presentation, and the clone's own `metadata` column is ignored entirely.
 *
 * Resolving the whole object rather than merging field-by-field is the point. A merge would keep
 * the clone's stale copy of anything the source no longer sets, which is the bug this replaces —
 * 494 users read a typo in the Buzz Beggars description for exactly that reason, because the fix
 * was applied to the source through a path that never propagated.
 *
 * Falls back to the clone's own metadata only when the source is missing from the system map,
 * which means someone sourced a block off a non-system row.
 */
export const resolveHomeBlockMetadata = async (homeBlock: {
  metadata?: HomeBlockMetaSchema | Prisma.JsonValue;
  sourceId?: number | null;
}): Promise<HomeBlockMetaSchema> => (await resolveHomeBlockSource(homeBlock)).metadata;

/**
 * The block's effective metadata, and whether it came from a system block (a clone's source),
 * rather than from the row's own column.
 */
export const resolveHomeBlockSource = async (homeBlock: {
  metadata?: HomeBlockMetaSchema | Prisma.JsonValue;
  sourceId?: number | null;
}): Promise<{ metadata: HomeBlockMetaSchema; fromSystem: boolean }> => {
  const own = (homeBlock.metadata || {}) as HomeBlockMetaSchema;
  if (!homeBlock.sourceId) return { metadata: own, fromSystem: false };

  const systemMetadata = await getSystemBlockMetadata();
  const source = systemMetadata[homeBlock.sourceId];
  if (source) return { metadata: source, fromSystem: true };

  // `userId: -1` is the point of this query, not decoration. Without it a row sourced off another
  // USER's block would resolve that stranger's content and presentation onto this homepage — and
  // the migration empties the clone's own column, so there would be nothing to fall back to.
  const row = await dbRead.homeBlock.findFirst({
    where: { id: homeBlock.sourceId, userId: -1 },
    select: { metadata: true },
  });
  return row?.metadata
    ? { metadata: row.metadata as HomeBlockMetaSchema, fromSystem: true }
    : { metadata: own, fromSystem: false };
};

export const getHomeBlockData = async ({
  user,
  asModerator = false,
  asOwner = false,
  input,
  homeBlock,
  coverage,
}: {
  homeBlock: {
    id: number;
    metadata?: HomeBlockMetaSchema | Prisma.JsonValue;
    type: HomeBlockType;
    userId?: number;
    sourceId?: number | null;
  };
  // `domain` isn't part of the public getHomeBlocks input — it's supplied by the
  // by-id cached path, which is the only caller whose blocks are domain-scoped.
  input: GetHomeBlocksInputSchema & { domain?: DomainColor };
  // Optional, and on the hot path it is absent. When supplied it IS read, in TWO places
  // below, both of which make the body caller-dependent: it is passed whole to
  // `getCollectionItemsByCollectionId` (which uses it for models/posts/etc.), and read as
  // `user?.isModerator` for `getLeaderboardsWithResults`. Either one is enough to poison
  // the shared entry described below.
  //
  // But the by-id path never supplies it: `getHomeBlockCached`
  // (`~/server/services/home-block-cache.service.ts`) calls this function with
  // `{ homeBlock, input }` and no `user`, so collection items already resolve as
  // ANONYMOUS there. That is the correct state, not an oversight to be tidied up.
  //
  // 🔴 Do NOT start passing a user through that caller. `getHomeBlockCached` stores the
  // result under a Redis key built from type/identifier/domain with no user segment, so
  // a user-dependent body would be written into an entry every other caller reads —
  // poisoning a shared cache entry and leaking one user's view to everyone else. If a
  // personalized variant is ever genuinely needed, it needs its own key, not this one.
  user?: SessionUser;
  /** The request's views (`credentialViews`), with `user`; without them its reads are a plain viewer's. */
  asModerator?: boolean;
  asOwner?: boolean;
  /** See `getModelsRaw`; the same never-from-the-shared-entry rule as `user`. */
  coverage?: CoverageAudience;
}): Promise<HomeBlockWithData | null> => {
  const metadata = await resolveHomeBlockMetadata(homeBlock);

  switch (homeBlock.type) {
    case HomeBlockType.Collection: {
      if (!metadata.collection || !metadata.collection.id) {
        return null;
      }

      const collection = await getCollectionById({
        input: { id: metadata.collection.id },
      });

      if (!collection) {
        return null;
      }

      const result = input.withCoreData
        ? { items: [], nextCursor: undefined }
        : await getCollectionItemsByCollectionId({
            user,
            asModerator,
            asOwner,
            input: {
              collectionId: collection.id,
              // Whichever pool is larger. `input.limit` used to win outright, which made a
              // block's own `limit` unreachable — so raising it to give `maxPerUser` more
              // creators to pick from had no effect. 100 is getAllCollectionItemsSchema's max.
              limit: Math.min(100, Math.max(input.limit ?? 0, metadata.collection.limit ?? 0)),
              browsingLevel: sfwBrowsingLevelsFlag,
              collectionTagId: metadata.collection.tagId,
            },
          });

      return {
        ...homeBlock,
        type: HomeBlockType.Collection,
        metadata,
        // One shared cache entry for every viewer: the cover and items go in stripped.
        collection: {
          ...collection,
          image: homeBlockCoverWithoutMeta(collection.image),
          items: result.items.map(homeBlockItemWithoutMeta),
        },
      };
    }
    case HomeBlockType.Leaderboard: {
      const leaderboards = metadata.leaderboards;
      if (!leaderboards) {
        return null;
      }

      const leaderboardIds = leaderboards.map((leaderboard) => leaderboard.id);

      const leaderboardsWithResults = await getLeaderboardsWithResults({
        ids: leaderboardIds,
        isModerator: user?.isModerator || false,
        domain: input.domain,
      });

      return {
        ...homeBlock,
        metadata,
        leaderboards: leaderboardsWithResults
          .map((board) => ({
            ...board,
            moreHref: leaderboards.find((item) => item.id === board.id)?.moreHref,
          }))
          .sort((a, b) => {
            const aIndex = leaderboards.find((item) => item.id === a.id)?.index ?? 0;
            const bIndex = leaderboards.find((item) => item.id === b.id)?.index ?? 0;

            return aIndex - bIndex;
          }),
      };
    }
    case HomeBlockType.Feed: {
      const feed = metadata.feed;
      if (!feed) return null;

      const limit = resolveFeedFetchLimit(feed.limit);
      const poolMaxPerUser = feed.newCreators ? feed.maxPerUser : undefined;
      const fetchLimit = poolMaxPerUser ? newCreatorsPoolFetchLimit(limit) : limit;
      // `[]` means "no filter" here, but the two consumers disagree about that: the images
      // path guards on `.length` and skips the filter, while model.service guards on
      // truthiness and strips every version off every model, ejecting the whole block.
      // Metadata is cast rather than parsed and is hand-written, so `[]` is reachable.
      const baseModels = feed.baseModels?.length ? feed.baseModels : undefined;

      if (feed.entity === 'crucibles') {
        // Without a tag the block would list every running crucible on the site.
        const eventTag = normalizeCrucibleEventTag(feed.eventTag ?? '');
        if (!eventTag) return null;

        const items = await getFeedCrucibles({
          eventTag,
          limit,
          browsingLevel: feedBrowsingLevel(feed.browsingLevel),
          domain: input.domain,
        });
        return { ...homeBlock, metadata, feedItems: { entity: 'crucibles' as const, items } };
      }

      if (feed.entity === 'images') {
        const { items } = await getAllImagesIndex({
          ...imageFeedDefaults,
          browsingLevel: feedBrowsingLevel(feed.browsingLevel),
          limit: fetchLimit,
          domain: input.domain,
          sort: (feed.sort as ImageSort) ?? ImageSort.MostReactions,
          period: feed.period ?? MetricTimeframe.Week,
          newCreators: feed.newCreators,
          newCreatorsMaxFollowers: feed.newCreators ? NEW_CREATORS_MAX_FOLLOWERS : undefined,
          types: feed.types,
          baseModels,
          user,
          asModerator,
          asOwner,
          headers: { src: 'getHomeBlockData:feed' },
        });

        return {
          ...homeBlock,
          metadata,
          feedItems: { entity: 'images' as const, items: capPerUser(items, limit, poolMaxPerUser) },
        };
      }

      const { items } = await getModelsWithImagesAndModelVersions({
        input: {
          ...modelFeedDefaults,
          browsingLevel: feedBrowsingLevel(feed.browsingLevel),
          limit: fetchLimit,
          sort: (feed.sort as ModelSort) ?? ModelSort.HighestRated,
          period: feed.period ?? MetricTimeframe.Week,
          newCreators: feed.newCreators,
          baseModels,
        },
        user,
        ownerView: asOwner,
        coverage,
        domain: input.domain,
        ...slimModelImages,
      });

      return {
        ...homeBlock,
        metadata,
        feedItems: { entity: 'models' as const, items: capPerUser(items, limit, poolMaxPerUser) },
      };
    }
    case HomeBlockType.CosmeticShop: {
      const cosmeticShopSectionMeta = metadata.cosmeticShopSection;
      if (!cosmeticShopSectionMeta) {
        return null;
      }

      // This body is shared by every viewer, so the creatorShop and stickers flags are resolved as
      // they are for a signed-out one: on while the flag is public, off when it is pulled or Flipt
      // can't answer. The per-viewer block filter the shop page applies can't live in a shared body
      // either; the block applies it on the client.
      const [creatorShopEnabled, stickersEnabled] = await Promise.all([
        isFliptPublic('creator-shop'),
        isFliptPublic('stickers'),
      ]);
      const data = await getShopSectionsWithItems({
        sectionId: cosmeticShopSectionMeta.id,
        creatorShopEnabled,
        stickersEnabled,
      });

      const [cosmeticShopSection] = data;

      // `_count.items` counts placed items only; a section filled by its event tag has none.
      if (!cosmeticShopSection || cosmeticShopSection.items.length === 0) {
        return null;
      }

      return {
        ...homeBlock,
        // Client slices by metadata.cosmeticShopSection.maxItems, so hand back the section we
        // actually resolved rather than the clone's snapshot of a different section.
        metadata,
        cosmeticShopSection,
      };
    }
    case HomeBlockType.FeaturedCollections: {
      const effectivePool = metadata.featuredCollections;
      if (!effectivePool?.collectionIds?.length) return null;

      const state = await getFeaturedCollectionsState();
      let candidates: number[];
      if (state === null) {
        // Redis miss (pre-first-job-run) — bootstrap with full pool.
        candidates = effectivePool.collectionIds;
      } else {
        const eligible = state.eligibleIds.filter((id) =>
          effectivePool!.collectionIds.includes(id)
        );
        // Job ran and determined nothing qualifies — hide the block rather than show stale.
        if (eligible.length === 0) return null;
        candidates = eligible;
      }

      const { limit, rows, maxPerUser, renderCount } = resolveFeaturedCollectionsLayout(
        effectivePool,
        candidates.length
      );

      // Round-robin over a shuffled pass rather than an independent draw each window. The block is
      // cached for 3 minutes in one shared entry, so an uncorrelated shuffle shows every visitor in
      // that window the same five and can repeat 4 of those 5 on the next one.
      // `withCoreData` renders no items — it is the admin block picker, not the homepage. Drawing
      // from the shared pass there would spend the homepage's turns on a modal nobody is looking at.
      const picks = input.withCoreData
        ? candidates.slice(0, renderCount)
        : await takeFeaturedCollectionCycle(candidates, renderCount);

      const hydrated = await Promise.all(
        picks.map(async (id) => {
          const col = await getCollectionById({ input: { id } });
          // The pool is chosen ahead of time; a collection that is no longer readable by everyone
          // drops out here, since this block renders the same for every viewer.
          if (!col || !isCollectionReadShared(col.read)) return null;
          const result = input.withCoreData
            ? { items: [], nextCursor: undefined }
            : await getCollectionItemsByCollectionId({
                user,
                asModerator,
                asOwner,
                input: {
                  collectionId: id,
                  limit,
                  browsingLevel: sfwBrowsingLevelsFlag,
                },
              });
          // Drop picks with zero items post-SFW filter — don't render an empty grid block
          // (e.g. a curator whose collection is all R/X would show a ghost section otherwise).
          if (!input.withCoreData && result.items.length === 0) return null;
          return {
            collection: { ...col, image: homeBlockCoverWithoutMeta(col.image) },
            items: result.items.map(homeBlockItemWithoutMeta),
            rows,
            limit,
            maxPerUser,
          };
        })
      );

      const pickedCollections = hydrated.filter(isDefined);
      if (pickedCollections.length === 0) return null;

      return {
        ...homeBlock,
        type: HomeBlockType.FeaturedCollections,
        // A clone's own copy is a snapshot from clone time; serving it advertises config that
        // isn't in effect.
        metadata,
        pickedCollections,
      };
    }
    case HomeBlockType.FeaturedModelVersion: {
      // TODO eventually switch this to the actual version
      const featured = await getFeaturedModels();

      const modelData =
        featured.length > 0
          ? (
              await getModelsWithImagesAndModelVersions({
                user,
                ownerView: asOwner,
                coverage,
                input: {
                  ids: featured.map((f) => f.modelId),
                  limit: featured.length,
                  hidden: false,
                  favorites: false,
                  sort: ModelSort.HighestRated,
                  period: MetricTimeframe.AllTime,
                  periodMode: 'stats',
                  browsingLevel: allBrowsingLevelsFlag,
                },
                faceBrowsingLevel: sfwBrowsingLevelsFlag,
                // An auction winner whose latest version has no PG image shows one from an older version.
                otherVersionImagesLevel: publicBrowsingLevelsFlag,
                ...slimModelImages,
              })
            ).items
          : ([] as GetModelsWithImagesAndModelVersions[]);

      // PG only, for every viewer, so the shared payload cannot carry PG-13 for the client to show.
      // Filtering after the slim slice is safe: `biasImageSlice` keeps one image of every level.
      const validModelData = modelData
        .filter((m) => hasPublicBrowsingLevel(m.nsfwLevel) && !m.nsfw && !m.poi)
        .map((m) => ({
          ...m,
          images: m.images.filter((image) => isPublicOnlyBrowsingLevel(image.nsfwLevel)),
          user: {
            ...m.user,
            // Unrated; an avatar renderer falls back to it once the rated picture is dropped.
            image: null,
            profilePicture:
              m.user.profilePicture && isPublicOnlyBrowsingLevel(m.user.profilePicture.nsfwLevel)
                ? m.user.profilePicture
                : null,
          },
        }))
        .filter((m) => m.images.length > 0);

      const validModelDataSorted = validModelData.sort((a, b) => {
        const matchA = featured.find((f) => f.modelId === a.id);
        const matchB = featured.find((f) => f.modelId === b.id);
        if (!matchA || !matchA.position) return 1;
        if (!matchB || !matchB.position) return -1;
        return matchA.position - matchB.position;
      });

      const filteredModelData: typeof validModelDataSorted = [];
      const creatorsSeen: Record<number, number> = {};
      const maxEntries = 3;

      validModelDataSorted.forEach((md) => {
        const creatorSeen = creatorsSeen[md.user.id] ?? 0;
        if (creatorSeen < maxEntries) {
          filteredModelData.push(md);
          creatorsSeen[md.user.id] = creatorSeen + 1;
        }
      });

      const limitedData = filteredModelData.slice(0, input.limit);
      // TODO optionally limit position to <= modelsToAddToCollection

      return {
        ...homeBlock,
        metadata,
        featuredModels: limitedData,
      };
    }
    default:
      return { ...homeBlock, metadata };
  }
};

export const userHasCustomHomeBlocks = async (userId?: number) => {
  if (!userId) {
    return false;
  }

  const [row]: { exists: boolean }[] = await dbRead.$queryRaw`
    SELECT EXISTS(
        SELECT 1 FROM "HomeBlock" hb WHERE hb."userId"=${userId}
      )
  `;

  const { exists } = row;

  return exists;
};

export const upsertHomeBlock = async ({
  input,
}: {
  input: UpsertHomeBlockInput & { userId: number; isModerator?: boolean };
}) => {
  const { userId, isModerator, id, type, sourceId } = input;
  let { index } = input;
  const metadata = { ...input.metadata };
  if (!isModerator) delete metadata.featureFlag;

  if (id) {
    const homeBlock = await dbRead.homeBlock.findUnique({
      select: { userId: true },
      where: { id },
    });

    if (!homeBlock) {
      throw throwNotFoundError('Home block not found.');
    }

    if (userId !== homeBlock.userId && !isModerator) {
      throw throwAuthorizationError('You are not authorized to edit this home block.');
    }

    // Only the row addressed. Clones resolve content and presentation from their source at
    // render, so propagating to them would write ~114k rows to no effect — and would refill the
    // metadata column that makes them pointers.
    // The check above reads the replica; the owner filter holds on the row actually written.
    const updated = await dbWrite.homeBlock
      .update({
        where: { id, userId: isModerator ? undefined : userId },
        data: { metadata, index },
        select: { id: true, type: true, metadata: true, userId: true },
      })
      .catch((e) => {
        if (isPrismaRecordNotFound(e))
          throw throwAuthorizationError('You are not authorized to edit this home block.');
        throw e;
      });

    forgetHomeBlockRows([updated.id]);
    if (updated.userId === SYSTEM_HOMEBLOCK_USER_ID) await bustSystemHomeBlockCaches(updated);

    return updated;
  }

  const userHasHomeBlocks = await userHasCustomHomeBlocks(userId);

  if (!userHasHomeBlocks) {
    index = 0; // new collection will be added on top.

    // Clone system home blocks:
    const homeBlockData = await getSystemHomeBlocks({ input: { permanent: false } });

    const data = homeBlockData
      .map((source) => {
        return {
          userId,
          index: (source.index ?? 0) + 1, // Ensures this will all fall below the new user created home block.
          type: source.type,
          sourceId: source?.id,
          // A pointer, not a copy. Content and presentation are resolved from the source at
          // render, so a snapshot here could only ever go stale.
          metadata: {},
        };
      })
      .filter(isDefined);

    if (data.length > 0) {
      await dbWrite.homeBlock.createMany({
        data,
      });
    }
  }

  return dbWrite.homeBlock.create({
    data: {
      metadata,
      type,
      sourceId,
      index,
      userId,
    },
  });
};

export const deleteHomeBlockById = async ({
  input,
}: {
  input: GetByIdInput & { userId: number; isModerator?: boolean };
}) => {
  const { id, userId, isModerator } = input;
  const where = { id, userId: isModerator ? undefined : userId };
  const homeBlock = await dbRead.homeBlock.findFirst({ where, select: { id: true, userId: true } });
  if (!homeBlock) return null;

  // The check above reads the replica; the owner filter holds on the row actually deleted.
  const deleted = await dbWrite.homeBlock.delete({ where }).catch((e) => {
    if (isPrismaRecordNotFound(e)) return null;
    throw e;
  });
  if (deleted) forgetHomeBlockRows([deleted.id]);
  return deleted;
};

type FeaturedCollectionsPool = NonNullable<HomeBlockMetaSchema['featuredCollections']>;

/**
 * `limit` is the fetch pool, not the visible count — it meant the visible count once, and stored
 * metadata predating that still says 8. Floored at the visible slice so it can't starve the grid.
 */
export function resolveFeaturedCollectionsLayout(
  // Partial: the caller's value is an unvalidated JSON cast, not schema output.
  pool: Partial<Pick<FeaturedCollectionsPool, 'limit' | 'rows' | 'renderCount' | 'maxPerUser'>>,
  candidateCount: number
) {
  const rows = Math.min(4, Math.max(1, pool.rows || 2));
  // Deliberately not `input.limit`: the by-id cache path passes one fixed number for every
  // block type, and letting it win made this block's own `limit` dead config.
  const limit = Math.min(
    100,
    Math.max(rows * HOME_BLOCK_ITEMS_PER_ROW, pool.limit || FEATURED_COLLECTIONS_DEFAULTS.limit)
  );
  const maxPerUser = pool.maxPerUser ?? FEATURED_COLLECTIONS_DEFAULTS.maxPerUser;
  const renderCount = Math.min(10, Math.max(1, pool.renderCount ?? 3), candidateCount);

  return { limit, rows, maxPerUser, renderCount };
}

export const FEATURED_COLLECTIONS_DEFAULTS = {
  // The fetch pool, not the visible count (rows * 7 of these render). Sized well above the
  // visible slice so `maxPerUser` has other creators to promote instead of leaving holes.
  limit: 100,
  rows: 2,
  renderCount: 3,
  maxPerUser: 2,
  title: 'Featured Collection',
};

async function getOrCreateFeaturedCollectionsSystemBlock() {
  const existing = await dbWrite.homeBlock.findFirst({
    where: { userId: -1, type: HomeBlockType.FeaturedCollections },
    select: homeBlockSelect,
  });
  if (existing) return existing;

  return dbWrite.homeBlock.create({
    data: {
      userId: -1,
      type: HomeBlockType.FeaturedCollections,
      metadata: {
        title: FEATURED_COLLECTIONS_DEFAULTS.title,
        featuredCollections: {
          collectionIds: [],
          limit: FEATURED_COLLECTIONS_DEFAULTS.limit,
          rows: FEATURED_COLLECTIONS_DEFAULTS.rows,
          renderCount: FEATURED_COLLECTIONS_DEFAULTS.renderCount,
          maxPerUser: FEATURED_COLLECTIONS_DEFAULTS.maxPerUser,
          nameSnapshots: {},
        },
      },
    },
    select: homeBlockSelect,
  });
}

export const getFeaturedCollectionsPool = async () => {
  const block = await dbRead.homeBlock.findFirst({
    where: { userId: -1, type: HomeBlockType.FeaturedCollections },
    select: homeBlockSelect,
  });
  const metadata = (block?.metadata || {}) as HomeBlockMetaSchema;
  const collectionIds = metadata.featuredCollections?.collectionIds ?? [];
  return {
    homeBlockId: block?.id ?? null,
    collectionIds,
    metadata,
  };
};

type PoolMutation = {
  ids?: (ids: number[]) => number[];
  nameSnapshots?: (snap: Record<string, string>) => Record<string, string>;
  writeSnapshots?: (snap: Record<string, string>) => Record<string, string>;
};

async function updateFeaturedPool(
  mutation: PoolMutation
): Promise<{ homeBlockId: number; collectionIds: number[] }> {
  const block = await getOrCreateFeaturedCollectionsSystemBlock();
  const metadata = (block.metadata || {}) as HomeBlockMetaSchema;
  const currentIds = metadata.featuredCollections?.collectionIds ?? [];
  const currentNameSnaps = metadata.featuredCollections?.nameSnapshots ?? {};
  const currentWriteSnaps = metadata.featuredCollections?.writeSnapshots ?? {};
  const nextIds = mutation.ids ? mutation.ids(currentIds) : currentIds;
  const nextNameSnaps = mutation.nameSnapshots
    ? mutation.nameSnapshots(currentNameSnaps)
    : currentNameSnaps;
  const nextWriteSnaps = mutation.writeSnapshots
    ? mutation.writeSnapshots(currentWriteSnaps)
    : currentWriteSnaps;

  const newMetadata: HomeBlockMetaSchema = {
    ...metadata,
    featuredCollections: {
      // Spread first: this object is rebuilt field by field, so anything stored here that these
      // endpoints don't know about is deleted by a pool edit. `autoFeature` was lost that way and
      // the job it configures silently stopped for three days.
      ...metadata.featuredCollections,
      collectionIds: nextIds,
      limit: metadata.featuredCollections?.limit ?? FEATURED_COLLECTIONS_DEFAULTS.limit,
      rows: metadata.featuredCollections?.rows ?? FEATURED_COLLECTIONS_DEFAULTS.rows,
      renderCount:
        metadata.featuredCollections?.renderCount ?? FEATURED_COLLECTIONS_DEFAULTS.renderCount,
      maxPerUser:
        metadata.featuredCollections?.maxPerUser ?? FEATURED_COLLECTIONS_DEFAULTS.maxPerUser,
      maxStaleDays: metadata.featuredCollections?.maxStaleDays,
      minRecentItems: metadata.featuredCollections?.minRecentItems,
      nameSnapshots: nextNameSnaps,
      writeSnapshots: nextWriteSnaps,
    },
  };

  // Only mutate the system block. Clones are pointers — they resolve this pool from here at
  // render, and their own metadata column is read by nothing.
  await dbWrite.homeBlock.update({
    where: { id: block.id },
    data: { metadata: newMetadata },
  });
  forgetHomeBlockRows([block.id]);

  // Bust the permanent-blocks list cache so if the FeaturedCollections row is flagged permanent,
  // the 1-day-TTL'd list doesn't serve stale metadata to cold-cache users. And the system map,
  // which every clone resolves its pool through.
  await Promise.all([
    redis.del(REDIS_KEYS.CACHES.HOME_BLOCKS_PERMANENT),
    redis.del(REDIS_KEYS.CACHES.HOME_BLOCKS_SYSTEM),
  ]);

  // Recompute Redis state after pool changes so eligibility reflects reality.
  await computeFeaturedCollectionsState();

  return { homeBlockId: block.id, collectionIds: nextIds };
}

export const addCollectionToFeaturedPool = async ({ collectionId }: { collectionId: number }) => {
  const collection = await dbRead.collection.findUnique({
    where: { id: collectionId },
    select: { id: true, name: true, write: true },
  });
  if (!collection) throw throwNotFoundError('Collection not found');

  return updateFeaturedPool({
    ids: (current) => (current.includes(collectionId) ? current : [...current, collectionId]),
    nameSnapshots: (snap) => ({ ...snap, [collectionId]: collection.name }),
    writeSnapshots: (snap) => ({ ...snap, [collectionId]: collection.write }),
  });
};

export const removeCollectionFromFeaturedPool = async ({
  collectionId,
}: {
  collectionId: number;
}) => {
  return updateFeaturedPool({
    ids: (current) => current.filter((id) => id !== collectionId),
    nameSnapshots: (snap) => {
      const next = { ...snap };
      delete next[collectionId];
      return next;
    },
    writeSnapshots: (snap) => {
      const next = { ...snap };
      delete next[collectionId];
      return next;
    },
  });
};

// Re-snapshot name + write for a single collection. Mods call this after reviewing
// a drift warning to re-approve the collection's current state.
export const acknowledgeFeaturedCollection = async ({ collectionId }: { collectionId: number }) => {
  const collection = await dbRead.collection.findUnique({
    where: { id: collectionId },
    select: { id: true, name: true, write: true },
  });
  if (!collection) throw throwNotFoundError('Collection not found');

  return updateFeaturedPool({
    nameSnapshots: (snap) => ({ ...snap, [collectionId]: collection.name }),
    writeSnapshots: (snap) => ({ ...snap, [collectionId]: collection.write }),
  });
};

/**
 * Mod-driven HomeBlock writes (Retool / future on-site Manager UI). Scoped to
 * the system user (userId = -1) — these endpoints must never mutate a regular
 * user's personalized home blocks. The system user owns the editorial homepage
 * configuration that everyone sees by default.
 */
const SYSTEM_HOMEBLOCK_USER_ID = -1;

async function assertSystemHomeBlock(id: number) {
  const row = await dbRead.homeBlock.findUnique({
    where: { id },
    select: { userId: true },
  });
  if (!row) throw throwNotFoundError(`No HomeBlock with id ${id}`);
  if (row.userId !== SYSTEM_HOMEBLOCK_USER_ID) {
    throw throwAuthorizationError(
      `HomeBlock ${id} is owned by user ${row.userId}; admin endpoints only operate on system blocks (userId=${SYSTEM_HOMEBLOCK_USER_ID}).`
    );
  }
}

export async function createHomeBlockAdmin({
  type,
  metadata,
  sourceId,
  index,
  permanent,
}: {
  type: HomeBlockType;
  metadata: Prisma.InputJsonValue;
  sourceId?: number;
  index?: number;
  permanent?: boolean;
}) {
  assertValidHomeBlockFeatureFlag(metadata);
  const created = await dbWrite.homeBlock.create({
    data: {
      userId: SYSTEM_HOMEBLOCK_USER_ID,
      type,
      metadata,
      sourceId,
      index,
      permanent: permanent ?? false,
    },
  });

  await bustSystemHomeBlockCaches(created);

  return created;
}

export async function updateHomeBlockAdmin({
  id,
  metadata,
  index,
  permanent,
  type,
  sourceId,
}: {
  id: number;
  metadata?: Prisma.InputJsonValue;
  index?: number | null;
  permanent?: boolean;
  type?: HomeBlockType;
  sourceId?: number | null;
}) {
  await assertSystemHomeBlock(id);
  assertValidHomeBlockFeatureFlag(metadata);
  const data: Prisma.HomeBlockUncheckedUpdateInput = {};
  if (metadata !== undefined) data.metadata = metadata;
  if (index !== undefined) data.index = index;
  if (permanent !== undefined) data.permanent = permanent;
  if (type !== undefined) data.type = type;
  if (sourceId !== undefined) data.sourceId = sourceId;
  const updated = await dbWrite.homeBlock.update({ where: { id }, data });

  // This is the path that stranded 494 users on a typo: it edits the system row, and before
  // read-through nothing carried that to the clones or dropped their cached copies.
  await bustSystemHomeBlockCaches(updated);

  return updated;
}

export async function deleteHomeBlockAdmin({ id }: { id: number }) {
  await assertSystemHomeBlock(id);
  const deleted = await dbWrite.homeBlock.delete({ where: { id } });
  await bustSystemHomeBlockCaches(deleted);
  return { deleted: true };
}

export async function reorderHomeBlocksAdmin({ orderedIds }: { orderedIds: number[] }) {
  const unique = new Set(orderedIds);
  if (unique.size !== orderedIds.length) {
    throw throwBadRequestError('orderedIds must not contain duplicates');
  }
  // Verify every block belongs to the system user before touching anything.
  const rows = await dbRead.homeBlock.findMany({
    where: { id: { in: orderedIds } },
    select: { id: true, userId: true },
  });
  const foreign = rows.filter((r) => r.userId !== SYSTEM_HOMEBLOCK_USER_ID);
  if (foreign.length) {
    throw throwAuthorizationError(
      `HomeBlocks [${foreign.map((r) => r.id).join(',')}] are not system-owned; reorder rejected.`
    );
  }
  if (rows.length !== orderedIds.length) {
    const found = new Set(rows.map((r) => r.id));
    const missing = orderedIds.filter((id) => !found.has(id));
    throw throwBadRequestError(`HomeBlocks not found: [${missing.join(',')}]`);
  }

  await dbWrite.$transaction(
    orderedIds.map((id, index) => dbWrite.homeBlock.update({ where: { id }, data: { index } }))
  );
  await bustSystemHomeBlockCaches();
  return { count: orderedIds.length };
}

export const setHomeBlocksOrder = async ({
  input,
  viewer,
}: {
  input: SetHomeBlocksOrderInputSchema & { userId: number };
  viewer: EventViewer;
}) => {
  const { userId, homeBlocks } = input;
  if (homeBlocks.find((homeBlock) => homeBlock.userId !== -1 && homeBlock.userId !== userId)) {
    throw throwBadRequestError('Cloning home blocks from other users is not supported.');
  }

  const homeBlockIds = homeBlocks.map((i) => i.id);
  const systemBlocksRequested = homeBlocks.filter((i) => i.userId === -1);
  const ownedHomeBlocks = homeBlocks.filter((i) => i.userId === userId);

  // Permanent blocks are unioned into every homepage already, so a clone of one is a second
  // copy rather than a preference. getHomeBlocks drops such clones on read; not writing them
  // keeps that from being load-bearing. Same predicate upsertHomeBlock's clone loop uses.
  const clonableSources = systemBlocksRequested.length
    ? await dbRead.homeBlock.findMany({
        select: { id: true, type: true },
        where: {
          id: { in: systemBlocksRequested.map((i) => i.id) },
          userId: -1,
          permanent: false,
        },
      })
    : [];

  const transactions = [];
  // Anything absent from the submitted list is a removal — but the editor is no longer seeded
  // with clones of permanent blocks, so for those absence means "never offered", not "removed".
  // Sweeping them would delete the last row of a user who kept only a permanent block, and this
  // app reads "no rows" as "never customized", which hands that user the full default homepage.
  // A row gated from this viewer was never offered either, so it is kept for when they can see it.
  const homeBlocksToRemove = await filterViewableHomeBlocks(
    await resolveMetadataForAll(
      await dbRead.homeBlock.findMany({
        select: { id: true, type: true, metadata: true, sourceId: true },
        where: {
          userId,
          id: { not: { in: homeBlockIds } },
          OR: [{ sourceId: null }, { source: { permanent: false } }],
        },
      })
    ),
    viewer
  );

  // if we have items to remove, add a deleteMany mutation to the transaction
  if (homeBlocksToRemove.length) {
    transactions.push(
      dbWrite.homeBlock.deleteMany({
        where: { id: { in: homeBlocksToRemove.map((i) => i.id) }, userId },
      })
    );
  }

  if (clonableSources.length) {
    const data = systemBlocksRequested
      .map((i) => {
        const source = clonableSources.find((item) => item.id === i.id);

        if (!source) {
          return null;
        }

        return {
          userId,
          index: i.index,
          type: source.type,
          sourceId: source.id,
          // A pointer — see the clone loop in upsertHomeBlock.
          metadata: {} as Prisma.InputJsonValue,
        };
      })
      .filter(isDefined);

    if (data.length > 0) {
      transactions.push(
        dbWrite.homeBlock.createMany({
          data,
        })
      );
    }
  }

  if (ownedHomeBlocks.length) {
    transactions.push(
      ...ownedHomeBlocks.map((homeBlock) =>
        // The submitted userId is the client's word; the row's owner is checked here.
        dbWrite.homeBlock.updateMany({
          where: { id: homeBlock.id, userId },
          data: { index: homeBlock.index },
        })
      )
    );
  }

  const result = await dbWrite.$transaction(transactions);
  // Only the removals change a column the row copy holds; the updates here move `index` alone.
  forgetHomeBlockRows(homeBlocksToRemove.map((i) => i.id));
  return result;
};
