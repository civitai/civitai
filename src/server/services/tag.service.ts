import { Prisma } from '@prisma/client';
import { uniq } from 'lodash-es';
import type { SessionUser } from '~/types/session';
import { isDev } from '~/env/other';
import {
  styleTags,
  subjectTags,
  type TagVotableEntityType,
  type VotableTagModel,
} from '~/libs/tags';
import {
  listImageTagVotes,
  listImageTagVotesMany,
  listModelTagVotes,
} from '@civitai/db-queries/tag';
import { CacheTTL, constants } from '~/server/common/constants';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { NsfwLevel, TagSort } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { kyselyRead } from '~/server/db/kyselyDb';
import {
  imageTagsCache,
  modelVotableTagsCache,
  tagCache as basicTagCache,
} from '~/server/redis/caches';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import type {
  AdjustTagsSchema,
  DeleteTagsSchema,
  GetTagsInput,
  GetVotableTagsSchema,
  GetVotableTagsSchema2,
} from '~/server/schema/tag.schema';
import {
  clearFeedTagBarTagsCache,
  getCategoryTags,
  getReplacedTagIds,
  getSystemTags,
} from '~/server/services/system-cache';
import { upsertTagsOnImageNew } from '~/server/services/tagsOnImageNew.service';
import {
  HiddenImages,
  HiddenModels,
  ImplicitHiddenImages,
} from '~/server/services/user-preferences.service';
import { getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import { tagNameQuerySql } from '~/server/utils/tag-name-query';
import { Flags } from '~/shared/utils/flags';
import { TagSource, TagTarget, TagType } from '~/shared/utils/prisma/enums';
import { notSongGenreTagVote } from '~/shared/constants/song-genres';
import { bustCacheTag, fetchThroughCache, queryCache } from '~/server/utils/cache-helpers';
import { removeEmpty } from '~/utils/object-helpers';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { assertImageVisibleToViewer } from '~/server/services/image-visibility.service';
import { canViewerOpenModel } from '~/server/services/model-visibility.service';
import { notWithheldImageSql } from '@civitai/shared/retracted-media-tier';
import { assertMayLoosenImages } from '~/server/services/moderator-withheld.service';

const alwaysIncludeTags = [...styleTags, ...subjectTags];

// Read-through cache for the static, user-independent `getTags` listing hierarchy
// — the expensive `TagsOnTags EXISTS` isCategory + nsfwLevel-rollup subqueries that
// dominate this procedure's DB total-exec-time. Keyed by a hash of the full query
// SQL (so every param variation is a distinct key). Busted on every writer that
// changes the `Tag` taxonomy or the `TagsOnTags` hierarchy (see `bustGetTagsCache`).
export const GET_TAGS_CACHE_TAG = 'getTags';
const getTagsListingCache = queryCache(dbRead, 'getTags', 'v1');
export const bustGetTagsCache = () => bustCacheTag(GET_TAGS_CACHE_TAG);

type TagWithModelCount = {
  id: number;
  name: string;
  displayName: string | null;
  unfeatured: boolean;
  count: number;
};

// Cache key for `getTagWithModelCount`. `Tag.name` is `citext` (case-insensitive), so
// `WHERE "name" = $1` matches case-insensitively in the DB. We normalize the key to
// lowercase so `"Anime"`/`"anime"` dedup to ONE entry (matching citext semantics) — but
// we do NOT trim, because the DB WHERE is whitespace-SENSITIVE; trimming the key while
// the query stays untrimmed would let `" anime"` collide with the real `"anime"` entry
// and serve the wrong row. Mirrors `getTagPageSeoData`'s key normalization exactly.
// (JS `toLowerCase` folds ASCII the same way the DB collation's citext `lower()` does;
// exotic-Unicode case pairs could land in separate keys that each independently resolve
// to the same tag — correct output, marginally weaker dedup.)
const getTagWithModelCountCacheKey = (name: string) =>
  `${
    REDIS_KEYS.CACHES.TAG_WITH_MODEL_COUNT
  }:${name.toLowerCase()}` as `${typeof REDIS_KEYS.CACHES.TAG_WITH_MODEL_COUNT}:${string}`;

const queryTagWithModelCount = ({ name }: { name: string }) =>
  // No longer include count since we just have too many now...
  dbRead.$queryRaw<[TagWithModelCount]>`
    SELECT "id",
           "name",
           "displayName",
           "unfeatured",
           0 as count
    FROM "Tag"
    WHERE "name" = ${name}
    GROUP BY "id", "name", "displayName"
    LIMIT 1 OFFSET 0;
  `;

// Read-through cache over the near-static tag-name → {id,name,unfeatured,count:0} lookup.
// Output is byte-identical to the raw query (the cached `name` is the tag's ACTUAL
// stored-case DB name, not the normalized key). Bucket A: DB total-exec-time / call-count
// reduction only, no behaviour change — the DB runs ~4% CPU, so this is a pod-neutral
// cost/margin win, NOT a capacity win.
//
// Fail-open like `fetchThroughCache`: on any Redis error we degrade to the origin query
// (this is a hot path — ~2.5M calls/peak — so a Redis stall must not 500). No distributed
// stampede lock: the origin is a single-row indexed citext lookup (~0.4ms warm) that at
// worst runs once per name per TTL cluster-wide, so a brief cold-key stampede is trivially
// cheap — not worth the lock's added Redis round-trips on the hot read.
//
// NEGATIVE RESULTS ARE NOT CACHED (decision (a)): an unknown name always re-hits the DB,
// so a newly created/renamed tag becomes findable immediately (no create-then-view
// staleness). This also shrinks the invalidation surface to writers that change an
// EXISTING tag's cached shape — pure `tag.create` paths need no bust because a brand-new
// name had no cached (positive) entry.
export const getTagWithModelCount = async ({
  name,
}: {
  name: string;
}): Promise<TagWithModelCount[]> => {
  const key = getTagWithModelCountCacheKey(name);

  try {
    const cached = await redis.packed.get<TagWithModelCount[]>(key);
    if (cached) return cached;
  } catch {
    // Redis read degraded — fall through to the origin query (fail open).
  }

  const result = await queryTagWithModelCount({ name });

  if (result.length > 0) {
    try {
      await redis.packed.set(key, result, { EX: CacheTTL.hour });
    } catch {
      // Best-effort cache write; a Redis stall here never fails the request.
    }
  }

  return result;
};

// Bust a single tag-name key. Hard delete (not a staleness reset): because we never cache
// negatives, deleting the key means the next read re-queries and (finding the tag gone)
// leaves it uncached. Called by `deleteTags`.
const bustTagWithModelCountCache = async (name: string) => {
  try {
    await redis.del(getTagWithModelCountCacheKey(name));
  } catch {
    // Best-effort bust; the TTL bounds any residual staleness.
  }
};

export type TagPageSeoData = {
  count: number;
  /** Set only for `safeOnly` reads: whether the tag has any published model at all. */
  hasModels?: boolean;
  /** Set only for red reads: how many of `count` green cannot show. */
  matureCount?: number;
  /** `Tag.nsfwTerm`: the term itself is adult, whatever its models are rated. */
  nsfwTerm?: boolean;
  models: {
    id: number;
    name: string;
    type: string;
    creator: string;
    stats: { downloadCount: number; thumbsUpCount: number };
  }[];
};

// Mature-only tags are canonical on red; on green their grid is empty. `hasModels` is absent on
// red reads, so this can only ever fire for a green read.
export const shouldDeIndexMatureOnlyTag = (seoData: TagPageSeoData) =>
  seoData.hasModels === true && seoData.count === 0;

// Green does not publish a page for an adult TERM, however its models happen to be rated — the
// content rules cannot see this, because a term like `blowjob` can carry a handful of PG models.
export const shouldDeIndexAdultTermOnGreen = (seoData: TagPageSeoData) => seoData.nsfwTerm === true;

// Red de-indexes a tag green fully covers, so the two domains don't compete for it. `=== 0` is
// load-bearing: `matureCount` is absent on green reads, where `!matureCount` would fire.
export const shouldDeIndexSafeOnlyTag = (seoData: TagPageSeoData) =>
  seoData.matureCount === 0 && seoData.count > 0;

// A mixed tag is publishable on both domains, so the majority side takes the canonical; a tie stays
// red. An adult term never hands over: green does not want to rank for the word at all.
export const shouldPointTagCanonicalAtGreen = (seoData: TagPageSeoData) =>
  !seoData.nsfwTerm &&
  seoData.matureCount !== undefined &&
  seoData.count > 0 &&
  seoData.count - seoData.matureCount > seoData.count / 2;

/**
 * `safeOnly` restricts the count and the listed models to what green can show, so the meta
 * description and CollectionPage schema never advertise mature models there. The two variants
 * are cached separately.
 */
export async function getTagPageSeoData({
  name,
  safeOnly = false,
}: {
  name: string;
  safeOnly?: boolean;
}): Promise<TagPageSeoData> {
  // Bump on every cached-shape change: entries live an hour, and a v1 red entry has no `matureCount`.
  // The variant segment precedes the name because the name is raw user text: with the name first,
  // a tag literally called "anime:safe" would answer from — and poison — green's entry for "anime".
  const cacheKey = `${REDIS_KEYS.CACHES.TAG_PAGE_SEO}:v3:${
    safeOnly ? 'safe' : 'all'
  }:${name.toLowerCase()}` as `${typeof REDIS_KEYS.CACHES.TAG_PAGE_SEO}:${string}`;

  // Keep in step with the green rule in sitemap-models.xml, or the two disagree about indexing.
  const safeFilter = safeOnly
    ? Prisma.sql`AND m."nsfw" = false AND (m."nsfwLevel" & ${publicBrowsingLevelsFlag}) != 0`
    : Prisma.empty;

  return fetchThroughCache(
    cacheKey,
    async () => {
      const tag = await dbRead.tag.findFirst({
        where: { name },
        select: { id: true, nsfwTerm: true },
      });

      if (!tag)
        return safeOnly
          ? { count: 0, hasModels: false, models: [] }
          : { count: 0, matureCount: 0, models: [] };

      const [countResult, models, anyResult, matureResult] = await Promise.all([
        dbRead.$queryRaw<[{ count: bigint }]>`
          SELECT COUNT(*) as count
          FROM "TagsOnModels" tom
          JOIN "Model" m ON m."id" = tom."modelId"
          WHERE tom."tagId" = ${tag.id}
            AND m."status" = 'Published'::"ModelStatus"
            AND m."availability" != 'Unsearchable'::"Availability"
            ${safeFilter}
        `,
        dbRead.$queryRaw<
          {
            id: number;
            name: string;
            type: string;
            creator: string;
            downloadCount: number;
            thumbsUpCount: number;
          }[]
        >`
          SELECT
            m."id",
            m."name",
            m."type",
            u."username" as "creator",
            COALESCE(mm."downloadCount", 0)::int as "downloadCount",
            COALESCE(mm."thumbsUpCount", 0)::int as "thumbsUpCount"
          FROM "TagsOnModels" tom
          JOIN "Model" m ON m."id" = tom."modelId"
          JOIN "User" u ON u."id" = m."userId"
          LEFT JOIN "ModelMetric" mm ON mm."modelId" = m."id"
          WHERE tom."tagId" = ${tag.id}
            AND m."status" = 'Published'::"ModelStatus"
            AND m."availability" != 'Unsearchable'::"Availability"
            ${safeFilter}
          ORDER BY COALESCE(mm."downloadCount", 0) DESC
          LIMIT 20
        `,
        // Tells "no models at all" apart from "only mature models" once the count is filtered.
        safeOnly
          ? dbRead.$queryRaw<[{ exists: boolean }]>`
              SELECT EXISTS (
                SELECT 1
                FROM "TagsOnModels" tom
                JOIN "Model" m ON m."id" = tom."modelId"
                WHERE tom."tagId" = ${tag.id}
                  AND m."status" = 'Published'::"ModelStatus"
                  AND m."availability" != 'Unsearchable'::"Availability"
              ) AS "exists"
            `
          : undefined,
        safeOnly
          ? undefined
          : dbRead.$queryRaw<[{ count: bigint }]>`
              SELECT COUNT(*) as count
              FROM "TagsOnModels" tom
              JOIN "Model" m ON m."id" = tom."modelId"
              WHERE tom."tagId" = ${tag.id}
                AND m."status" = 'Published'::"ModelStatus"
                AND m."availability" != 'Unsearchable'::"Availability"
                AND (m."nsfw" = true OR (m."nsfwLevel" & ${publicBrowsingLevelsFlag}) = 0)
            `,
      ]);

      return {
        count: Number(countResult[0]?.count ?? 0),
        nsfwTerm: tag.nsfwTerm,
        ...(anyResult ? { hasModels: anyResult[0]?.exists ?? false } : {}),
        ...(matureResult ? { matureCount: Number(matureResult[0]?.count ?? 0) } : {}),
        models: models.map((m) => ({
          id: m.id,
          name: m.name,
          type: m.type,
          creator: m.creator,
          stats: {
            downloadCount: m.downloadCount,
            thumbsUpCount: m.thumbsUpCount,
          },
        })),
      };
    },
    { ttl: CacheTTL.day }
  );
}

// The edge-cache handle for `tag.getFeedTagBar`. Without it the chip list — including the
// nsfwLevel the client gates chips on — is unpurgeable for an hour.
export const FEED_TAG_BAR_EDGE_TAG = 'feed-tag-bar';

/**
 * Drops the chip list everywhere it is held: the per-pod memo, the redis blob, and the
 * edge response. Called alongside `bustGetTagsCache` on every taxonomy change, because a
 * `TagsOnTags` edge is what moves a chip's effective nsfwLevel.
 */
export async function bustFeedTagBarTagsCache() {
  await clearFeedTagBarTagsCache();

  // Deferred, not a top-level import: `~/server/cloudflare/client` pulls the `cloudflare`
  // SDK at module load, and `tag.service` is imported widely. Only the bust path needs it.
  const { purgeCache } = await import('~/server/cloudflare/client');
  await purgeCache({ tags: [FEED_TAG_BAR_EDGE_TAG] });
}

export const getTag = ({ id }: { id: number }) => {
  return dbRead.tag.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      type: true,
    },
  });
};

// unused
export const getTagCountForImages = async (imageIds: number[]) => {
  if (!imageIds.length) return {};
  const results = await dbRead.$queryRaw<{ imageId: number; count: number }[]>`
    SELECT "public"."TagsOnImageDetails"."imageId",
           CAST(COUNT("public"."TagsOnImageDetails"."tagId") AS INTEGER) as count
    FROM "public"."TagsOnImageDetails"
    WHERE "public"."TagsOnImageDetails"."imageId" IN (${Prisma.join(imageIds)})
    GROUP BY "public"."TagsOnImageDetails"."imageId"
  `;

  return results.reduce((acc, { imageId, count }) => {
    acc[imageId] = count;
    return acc;
  }, {} as Record<number, number>);
};

export const getTags = async ({
  take,
  skip,
  types,
  entityType,
  query,
  modelId,
  excludedTagIds,
  unlisted = false,
  categories,
  sort,
  withModels = false,
  includeAdminTags = false,
  nsfwLevel,
  include,
  moderation,
  includeModerationAliases,
  cursor,
}: Omit<GetTagsInput, 'limit' | 'page'> & {
  take?: number;
  skip?: number;
  includeAdminTags?: boolean;
}) => {
  const AND = [Prisma.sql`t."unlisted" = ${unlisted}`];
  if (cursor !== undefined) AND.push(Prisma.sql`t."id" > ${cursor}`);

  // Exclude replaced tags
  // Yeah, it's a little weird that the toTagId is what we exclude, but it's for a consistent hierarchy elsewhere...
  const replacedTagIds = await getReplacedTagIds();
  if (replacedTagIds.length > 0) {
    AND.push(Prisma.sql`t.id NOT IN (${Prisma.join(replacedTagIds)})`);
  }

  if (query) AND.push(tagNameQuerySql(query, { includeModerationAliases }));
  else {
    // When getting top tags,
    nsfwLevel = NsfwLevel.PG; // only get PG tags
    AND.push(Prisma.sql`NOT t.unfeatured`); // Exclude unfeatured tags
  }
  if (types?.length) AND.push(Prisma.sql`t."type"::text IN (${Prisma.join(types)})`);
  if (entityType)
    AND.push(Prisma.sql`t."target" && (ARRAY[${Prisma.join(entityType)}]::"TagTarget"[])`);
  if (modelId)
    AND.push(
      Prisma.sql`EXISTS (SELECT 1 FROM "TagsOnModels" tom WHERE tom."tagId" = t."id" AND tom."modelId" = ${modelId})`
    );
  if (excludedTagIds && excludedTagIds.length > 0 && !query) {
    AND.push(Prisma.sql`t."id" NOT IN (${Prisma.join(excludedTagIds)})`);
    AND.push(Prisma.sql`NOT EXISTS (
      SELECT 1 FROM "TagsOnTags" tot
      WHERE tot."toTagId" = t."id"
      AND tot."fromTagId" IN (${Prisma.join(excludedTagIds)})
      AND tot.type = 'Parent'
    )`);
  }

  const systemTags = await getSystemTags();
  const categoryTags = (
    entityType
      ? systemTags.filter((t) => entityType.some((et) => t.name === `${et} category`.toLowerCase()))
      : systemTags.filter((t) => t.name.endsWith('category'))
  ).map((x) => x.id);
  if (categories && categoryTags.length) {
    AND.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "TagsOnTags" tot
      WHERE tot."toTagId" = t."id"
      AND tot."fromTagId" IN (${Prisma.join(categoryTags)})
    )`);
  }
  if (!includeAdminTags) {
    AND.push(Prisma.sql`t."adminOnly" = false`);
  }

  if (moderation === false) {
    AND.push(Prisma.sql`t.type != 'Moderation'`);
  }

  if (nsfwLevel) AND.push(Prisma.sql`(t."nsfwLevel" & ${nsfwLevel}) != 0`);

  if (!sort) {
    if (entityType?.includes(TagTarget.Model)) sort = TagSort.MostModels;
    else if (entityType?.includes(TagTarget.Image)) sort = TagSort.MostImages;
    else if (entityType?.includes(TagTarget.Post)) sort = TagSort.MostPosts;
    else if (entityType?.includes(TagTarget.Article)) sort = TagSort.MostArticles;
  }

  const tagsOrderBy: string[] = [];
  if (query) tagsOrderBy.push(`LENGTH(t."name")`);
  if (isDev) tagsOrderBy.push(`t."name"`); // can't be bothered to update TagRank in gen_seed
  // else if (sort === TagSort.MostImages) tagsOrderBy.push(`r."imageCountAllTimeRank"`); // We don't update image tag counts anymore
  else if (sort === TagSort.MostModels) tagsOrderBy.push(`m."modelCount" DESC NULLS LAST`);
  else if (sort === TagSort.MostPosts) tagsOrderBy.push(`m."postCount" DESC NULLS LAST`);
  else if (sort === TagSort.MostArticles) tagsOrderBy.push(`m."articleCount" DESC NULLS LAST`);
  else if (sort === TagSort.MostHidden) tagsOrderBy.push(`m."hiddenCount" DESC NULLS LAST`);
  const orderBy = cursor !== undefined ? `t."id" ASC` : tagsOrderBy.join(', ') || `t."name" ASC`;

  const isCategory =
    !categories && !!categoryTags?.length
      ? Prisma.sql`, EXISTS (
        SELECT 1 FROM "TagsOnTags"
        WHERE "fromTagId" IN (${Prisma.join(categoryTags)})
        AND "toTagId" = t.id
      ) "isCategory"`
      : Prisma.sql``;

  const isNsfwLevel = include?.includes('nsfwLevel')
    ? Prisma.sql`, COALESCE(
      (
          SELECT MAX(pt."nsfwLevel")
          FROM "TagsOnTags" tot
          JOIN "Tag" pt ON tot."fromTagId" = pt.id
          WHERE tot."toTagId" = t.id
      ),
      t."nsfwLevel") "nsfwLevel"`
    : Prisma.sql``;

  type TagsRawRow = { id: number; name: string; isCategory?: boolean; nsfwLevel?: number };

  const tagsRawQuery = Prisma.sql`
    SELECT t."id",
           t."name"
           ${isCategory}
           ${isNsfwLevel}
    FROM "Tag" t
      ${Prisma.raw(
        orderBy.includes('m.')
          ? `LEFT JOIN "TagMetric" m ON m."tagId" = t."id" AND m.timeframe = 'AllTime'`
          : ''
      )}
    WHERE ${Prisma.join(AND, ' AND ')}
    ORDER BY ${Prisma.raw(orderBy)}
    LIMIT ${take} OFFSET ${skip}
  `;

  // Cache only the bounded-key-space listings — the ~28 calls/s category/trending
  // hierarchy reads that dominate this procedure. Bypass the cache for the
  // high-cardinality dimensions so the Redis key space can't explode:
  //   - `query`:          free-text `name LIKE` search — effectively unbounded.
  //   - `modelId`:        per-model `TagsOnModels EXISTS` filter (huge id space, and
  //                       would pull `TagsOnModels` into the invalidation surface).
  //   - `excludedTagIds`: caller-supplied id arrays (rare admin/form paths).
  //   - `cursor`:         one key per tag id.
  // The cacheable path is user-INDEPENDENT: every input (incl. `includeAdminTags`,
  // which toggles the `adminOnly = false` clause) is baked into `tagsRawQuery`, so
  // the query hash IS the full param key — no per-user data, no admin-tag leak to
  // non-admins. It depends only on `Tag` + `TagsOnTags` + `TagMetric`.
  const cacheableListing =
    cursor === undefined && !query && !modelId && !(excludedTagIds && excludedTagIds.length);

  const tagsRaw = cacheableListing
    ? await getTagsListingCache<TagsRawRow[]>(tagsRawQuery, {
        ttl: CacheTTL.hour,
        tag: GET_TAGS_CACHE_TAG,
      })
    : await dbRead.$queryRaw<TagsRawRow[]>(tagsRawQuery);

  const models: Record<number, number[]> = {};
  // if (withModels) {
  //   const modelTags = await dbRead.tagsOnModels.findMany({
  //     where: { tagId: { in: tagsRaw.map((t) => t.id) } },
  //     select: { tagId: true, modelId: true },
  //   });
  //   for (const { tagId, modelId } of modelTags) {
  //     if (!models[tagId]) models[tagId] = [];
  //     models[tagId].push(modelId);
  //   }
  // }

  const items = tagsRaw.map((t) =>
    removeEmpty({
      ...t,
      models: withModels ? models[t.id] ?? [] : undefined,
    })
  );

  // Removed 2025/10/16 because this is super expensive and
  // Nothing actually supports paging tags anyway...

  // const [{ count }] = await dbRead.$queryRaw<{ count: number }[]>`
  //   SELECT COUNT(*)::int count
  //   FROM "Tag" t
  //   WHERE ${Prisma.join(AND, ' AND ')}
  // `;

  return { items };
};

/**
 * The category chips for one entity type, identical for every viewer, so `tag.getCategories` can
 * share one edge-cache entry between all callers. The listing is the `getTags` call `tag.getAll`
 * makes for `useCategoryTags`, minus the two things that made that answer per-viewer:
 *  - the viewer's hidden tags (`applyUserPreferences` → `excludedTagIds`): the client drops them
 *    (`useApplyHiddenPreferences`). `getTags` also dropped a tag whose `Parent` is hidden; the
 *    client can only do that knowing the parents, so each tag carries its `parentIds`;
 *  - `adminOnly` tags (`includeAdminTags` follows the `adminTags` flag): never included here.
 * Without a `query`, `getTags` pins `nsfwLevel` to PG for every caller, so there is no
 * browsing-level dimension to vary on.
 */
export async function getCategoryTagsForTarget({ entityType }: { entityType: TagTarget }) {
  const { items } = await getTags({
    entityType: [entityType],
    unlisted: false,
    categories: true,
    include: ['nsfwLevel'],
    take: 100,
  });
  if (!items.length) return { items };

  const edges = await getTagsListingCache<{ fromTagId: number; toTagId: number }[]>(
    Prisma.sql`
      SELECT tot."fromTagId", tot."toTagId"
      FROM "TagsOnTags" tot
      WHERE tot.type = 'Parent'
      AND tot."toTagId" IN (${Prisma.join(items.map((t) => t.id))})
    `,
    { ttl: CacheTTL.hour, tag: GET_TAGS_CACHE_TAG }
  );
  const parentIds = new Map<number, number[]>();
  for (const { fromTagId, toTagId } of edges)
    parentIds.set(toTagId, [...(parentIds.get(toTagId) ?? []), fromTagId]);

  return {
    items: items.map((t) => (parentIds.has(t.id) ? { ...t, parentIds: parentIds.get(t.id) } : t)),
  };
}

// #region [tag voting]
// The ImageTag view already drops unlisted tags (`AND NOT t_1.unlisted` in its Tag
// lateral); ModelTag does not, so only the model path needs this. Mods keep them so
// they can see what content is flagged as.
async function stripUnlistedTags<T extends { id: number }>(
  tags: T[],
  isModerator: boolean
): Promise<T[]> {
  if (isModerator || !tags.length) return tags;
  const cached = await basicTagCache.fetch(tags.map((tag) => tag.id));
  return tags.filter((tag) => !cached[tag.id]?.unlisted);
}

export const getVotableTags = async ({
  userId,
  type,
  id,
  take = 100,
  isModerator = false,
  ownerSeesHeld = false,
}: GetVotableTagsSchema & {
  userId?: number;
  isModerator?: boolean;
  ownerSeesHeld?: boolean;
}) => {
  let results: VotableTagModel[] = [];
  if (type === 'model') {
    // modelVotableTagsCache is keyed by model id alone, so the viewer check runs first. A model the
    // viewer may not see answers as an unknown id does: no tags.
    if (!(await canViewerOpenModel(id, { id: userId, isModerator }))) return results;
    // Static, user-independent read of the ModelTag composite view — cache-backed
    // (mirrors the image path's imageTagsCache). The per-user vote is merged below,
    // uncached, so nothing user-specific is cached here.
    const cached = await modelVotableTagsCache.fetch([id]);
    const tags = cached[id]?.tags ?? [];
    results.push(
      ...tags.map(({ tagId, tagName, tagType, ...tag }) => ({
        ...tag,
        id: tagId,
        type: tagType,
        nsfwLevel: 0,
        name: tagName,
      }))
    );
    if (userId) {
      const userVotes = await listModelTagVotes(kyselyRead, { modelId: id, userId });

      for (const tag of results) {
        const userVote = userVotes.find((vote) => vote.tagId === tag.id);
        if (userVote) tag.vote = userVote.vote;
      }
    }
    results = await stripUnlistedTags(results, isModerator);
  } else if (type === 'image') {
    // imageTagsCache is keyed by image id alone, so the viewer check runs first.
    await assertImageVisibleToViewer({ id, userId, isModerator, ownerSeesHeld });
    const voteCutoff = new Date(Date.now() + constants.tagVoting.voteDuration);

    // Fetch from cache
    const cachedData = await imageTagsCache.fetch(id);
    const cacheItem = cachedData[id];

    if (cacheItem) {
      const tags = cacheItem.tags.slice(0, take ?? 100);
      const hasWDTags = tags.some((x) => x.source === TagSource.WD14);
      results.push(
        ...tags
          .filter((x) => {
            if (x.source === TagSource.Rekognition && hasWDTags) {
              if (x.tagType === TagType.Moderation) return true;
              if (alwaysIncludeTags.includes(x.tagName)) return true;
              return false;
            }
            return true;
          })
          .map(({ tagId, tagName, tagType, tagNsfwLevel, source, ...tag }) => ({
            ...tag,
            id: tagId,
            type: tagType,
            nsfwLevel: tagNsfwLevel,
            name: tagName,
          }))
      );
    }
    if (userId) {
      const userVotes = await listImageTagVotes(kyselyRead, { imageId: id, userId });

      for (const tag of results) {
        const userVote = userVotes.find((vote) => vote.tagId === tag.id);
        if (userVote) tag.vote = userVote.vote > 0 ? 1 : -1;
      }
    }
    results = results.filter(
      (tag) =>
        tag.concrete ||
        (tag.lastUpvote && tag.lastUpvote > voteCutoff) ||
        (tag.vote && tag.vote > 0) ||
        (tag.needsReview && isModerator)
    );
  }

  return results;
};

export async function getVotableImageTags({
  ids,
  user,
  nsfwLevel,
}: {
  ids: number[];
  user: SessionUser;
  nsfwLevel?: number;
}) {
  // Fetch from cache
  const cachedData = await imageTagsCache.fetch(ids);

  // Process cached data
  const allImageTags: (VotableTagModel & { imageId: number })[] = [];
  const nsfwLevelArray = nsfwLevel ? Flags.instanceToArray(nsfwLevel) : null;

  for (const imageId of ids) {
    const cacheItem = cachedData[imageId];
    if (!cacheItem) continue;

    const imageTags = cacheItem.tags.filter(
      (tag) => !nsfwLevelArray || nsfwLevelArray.includes(tag.tagNsfwLevel)
    );

    const hasWDTags = imageTags.some((x) => x.source === TagSource.WD14);
    const filteredTags = imageTags
      .filter((x) => {
        if (x.source === TagSource.Rekognition && hasWDTags) {
          if (x.tagType === TagType.Moderation) return true;
          if (alwaysIncludeTags.includes(x.tagName)) return true;
          return false;
        }
        return true;
      })
      .map(({ tagId, tagName, tagType, tagNsfwLevel, source, ...tag }) => ({
        ...tag,
        imageId,
        id: tagId,
        type: tagType,
        nsfwLevel: tagNsfwLevel,
        name: tagName,
      })) as (VotableTagModel & { imageId: number })[];

    allImageTags.push(...filteredTags);
  }

  const userVotes = await listImageTagVotesMany(kyselyRead, { imageIds: ids, userId: user.id });

  for (const tag of allImageTags) {
    const userVote = userVotes.find((vote) => vote.tagId === tag.id);
    if (userVote) tag.vote = userVote.vote > 0 ? 1 : -1;
  }

  return allImageTags;
}

// TODO - create function for getting model tag votes and then finish abstracting this fuction - replaces `getVotableTags`
export async function getVotableTags2({
  ids,
  user,
  type,
  nsfwLevel,
}: GetVotableTagsSchema2 & { user: SessionUser }) {
  const voteCutoff = new Date(Date.now() + constants.tagVoting.voteDuration);
  const tagsFn = type === 'image' ? getVotableImageTags : getVotableImageTags;
  const tags = await tagsFn({ ids, user, nsfwLevel });
  return tags.filter(
    (tag) =>
      tag.concrete ||
      (tag.lastUpvote && tag.lastUpvote > voteCutoff) ||
      (tag.vote && tag.vote > 0) ||
      (tag.needsReview && user.isModerator)
  );
}

type TagVotingInput = {
  userId: number;
  type: TagVotableEntityType;
  id: number;
  tags: number[] | string[];
  isModerator?: boolean;
};
const clearCache = async (userId: number, entityType: TagVotableEntityType) => {
  if (entityType === 'model') await HiddenModels.refreshCache({ userId });
  else if (entityType === 'image') {
    await HiddenImages.refreshCache({ userId });
    await ImplicitHiddenImages.refreshCache({ userId });
  }
};

/**
 * Whether a moderator's image-tag vote can lower the tag's score: anything below a full upvote can
 * replace a higher weighted vote, and a removal is a vote of 0. On a withheld image it needs the grant.
 */
const mayLowerTagScore = (vote: number) => vote < 1;

export const removeTagVotes = async ({
  userId,
  type,
  id,
  tags,
  isModerator,
  csamReview = false,
}: TagVotingInput & { csamReview?: boolean }) => {
  const gated = isModerator && type === 'image' && mayLowerTagScore(0);
  if (gated) await assertMayLoosenImages([id], { csamReview });
  const voteTable = type === 'model' ? 'TagsOnModelsVote' : 'TagsOnImageVote';
  const isTagIds = typeof tags[0] === 'number';
  const tagCondition = isTagIds
    ? Prisma.sql`"tagId" = ANY(${tags as number[]}::int[])`
    : Prisma.sql`"tagId" IN (SELECT id FROM "Tag" WHERE "name" = ANY(${tags as string[]}::text[]))`;
  await dbWrite.$executeRaw(Prisma.sql`
    DELETE
    FROM "${Prisma.raw(voteTable)}"
    WHERE "userId" = ${userId}
      AND "${Prisma.raw(type)}Id" = ${id}
      AND ${tagCondition}
      ${
        gated
          ? Prisma.raw(`AND ${notWithheldImageSql('"TagsOnImageVote"."imageId"', { csamReview })}`)
          : Prisma.empty
      }
  `);

  await clearCache(userId, type);

  // Bust the votable-tags cache for the affected entity
  if (type === 'image') {
    await imageTagsCache.bust(id);
  } else if (type === 'model') {
    await modelVotableTagsCache.bust(id);
  }
};

const MODERATOR_VOTE_WEIGHT = 10;
const CREATOR_VOTE_WEIGHT = 3;
export const addTagVotes = async ({
  userId,
  type,
  id,
  tags,
  isModerator,
  vote,
  csamReview = false,
}: TagVotingInput & { vote: number; csamReview?: boolean }) => {
  const gated = isModerator && type === 'image' && mayLowerTagScore(vote);
  if (gated) await assertMayLoosenImages([id], { csamReview });
  // Determine vote weight
  let isCreator = false;
  if (type === 'model') {
    const creator = await dbRead.model.findFirst({ where: { id }, select: { userId: true } });
    isCreator = creator?.userId === userId;
  } else if (type === 'image') {
    const creator = await dbRead.image.findFirst({ where: { id }, select: { userId: true } });
    isCreator = creator?.userId === userId;
  }
  let voteWeight = 1;
  if (isModerator) voteWeight = MODERATOR_VOTE_WEIGHT;
  else if (isCreator) voteWeight = CREATOR_VOTE_WEIGHT;

  vote *= voteWeight;
  const isTagIds = typeof tags[0] === 'number';
  const named = isTagIds
    ? Prisma.sql`"id" = ANY(${tags as number[]}::int[])`
    : Prisma.sql`"name" = ANY(${tags as string[]}::text[])`;
  const tagMatch =
    type === 'image'
      ? Prisma.sql`${named} AND ${notSongGenreTagVote(
          Prisma.sql,
          Prisma.sql`${id}`,
          Prisma.raw('"Tag".id')
        )}`
      : named;
  const voteTable = type === 'model' ? 'TagsOnModelsVote' : 'TagsOnImageVote';
  await dbWrite.$executeRaw(Prisma.sql`
    INSERT INTO "${Prisma.raw(voteTable)}" ("userId", "tagId", "${Prisma.raw(type)}Id", "vote")
    SELECT ${userId},
           id,
           ${id},
           ${vote}
    FROM "Tag"
    WHERE ${tagMatch}
      ${gated ? Prisma.raw(`AND ${notWithheldImageSql(id, { csamReview })}`) : Prisma.empty}
    ON CONFLICT ("userId", "tagId", "${Prisma.raw(type)}Id") DO UPDATE SET "vote"      = ${vote},
                                                               "createdAt" = NOW()
  `);

  // If voting up a tag
  if (vote > 0) {
    // Check if it's a moderation tag
    const [{ count }] = await dbRead.$queryRaw<{ count: number }[]>(Prisma.sql`
      SELECT COUNT(*)::int "count"
      FROM "Tag"
      WHERE ${tagMatch}
        AND "type" = 'Moderation'
    `);
    if (count > 0) await clearCache(userId, type); // Clear cache if it is
  }

  // Bust the votable-tags cache for the affected entity
  if (type === 'image') {
    await imageTagsCache.bust(id);
  } else if (type === 'model') {
    await modelVotableTagsCache.bust(id);
  }
};
/** A moderator's weighted votes on image tags, applied whole or not at all on what is withheld. */
export async function voteImageTagsAsModerator({
  votes,
  userId,
  csamReview,
}: {
  votes: { imageId: number; tagId: number; vote: number }[];
  userId: number;
  csamReview: boolean;
}) {
  // Grouped by (imageId, vote) so each group is one service call with an array of tag ids.
  const removals = new Map<number, number[]>();
  const additions = new Map<string, { imageId: number; vote: number; tagIds: number[] }>();
  for (const v of votes) {
    if (v.vote === 0) {
      const arr = removals.get(v.imageId) ?? [];
      arr.push(v.tagId);
      removals.set(v.imageId, arr);
    } else {
      const key = `${v.imageId}:${v.vote}`;
      const cur = additions.get(key) ?? { imageId: v.imageId, vote: v.vote, tagIds: [] };
      cur.tagIds.push(v.tagId);
      additions.set(key, cur);
    }
  }

  await assertMayLoosenImages(
    votes.filter((v) => mayLowerTagScore(v.vote)).map((v) => v.imageId),
    { csamReview }
  );

  await Promise.all([
    ...Array.from(removals.entries()).map(([id, tagIds]) =>
      removeTagVotes({ userId, type: 'image', id, tags: tagIds, isModerator: true, csamReview })
    ),
    ...Array.from(additions.values()).map((group) =>
      addTagVotes({
        userId,
        type: 'image',
        id: group.imageId,
        tags: group.tagIds,
        vote: group.vote,
        isModerator: true,
        csamReview,
      })
    ),
  ]);
}
// #endregion

export const addTags = async ({ tags, entityIds, entityType, relationship }: AdjustTagsSchema) => {
  const isTagIds = typeof tags[0] === 'number';
  // Explicit cast to number[] or string[] to avoid type errors
  const castedTags = isTagIds ? (tags as number[]) : (tags as string[]);
  const tagFilter = (alias: string) =>
    isTagIds
      ? Prisma.sql`${Prisma.raw(alias)}."id" = ANY(${castedTags as number[]}::int[])`
      : Prisma.sql`${Prisma.raw(alias)}."name" = ANY(${castedTags as string[]}::text[])`;

  if (entityType === 'model') {
    await dbWrite.$executeRaw(Prisma.sql`
      INSERT INTO "TagsOnModels" ("modelId", "tagId")
      SELECT m."id",
             t."id"
      FROM "Model" m
             JOIN "Tag" t ON ${tagFilter('t')}
      WHERE m."id" = ANY(${entityIds}::int[])
      ON CONFLICT DO NOTHING
    `);
    // The ModelTag view gives every TagsOnModels row a base score of 5 (independent
    // of votes), so a freshly-applied tag is immediately score>0 and would appear in
    // getVotableTags — bust so the votable-tags cache reflects it within the TTL.
    await modelVotableTagsCache.bust(entityIds);
  } else if (entityType === 'image') {
    const result = await dbWrite.$queryRaw<{ imageId: number; tagId: number }[]>(Prisma.sql`
      SELECT i."id" AS "imageId",  t."id" AS "tagId"
      FROM "Image" i
      JOIN "Tag" t ON ${tagFilter('t')}
      WHERE i."id" = ANY(${entityIds}::int[]);
    `);
    await upsertTagsOnImageNew(
      result.map(({ imageId, tagId }) => ({
        imageId,
        tagId,
        automated: false,
        disabled: false,
        needsReview: false,
      }))
    );
  } else if (entityType === 'article') {
    await dbWrite.$executeRaw(Prisma.sql`
      INSERT INTO "TagsOnArticle" ("articleId", "tagId")
      SELECT a."id",
             t."id"
      FROM "Article" a
             JOIN "Tag" t ON ${tagFilter('t')}
      WHERE a."id" = ANY(${entityIds}::int[])
      ON CONFLICT DO NOTHING
    `);
  } else if (entityType === 'tag') {
    if (!relationship) throw new Error('Relationship must be specified for tag tagging');

    await dbWrite.$executeRaw(Prisma.sql`
      INSERT INTO "TagsOnTags" ("fromTagId", "toTagId", type)
      SELECT fromTag."id",
             toTag."id",
             ${relationship}::"TagsOnTagsType"
      FROM "Tag" toTag
             JOIN "Tag" fromTag ON ${tagFilter('fromTag')}
      WHERE toTag."id" = ANY(${entityIds}::int[])
      ON CONFLICT DO NOTHING
    `);

    // Bust cache for tag rules
    // The changes with Replace and Append are handled in the `apply-tag-rules` job
    if (relationship === 'Replace' || relationship === 'Append') {
      await redis.del(REDIS_KEYS.SYSTEM.TAG_RULES);
    }

    // Clear cache for affected system tags
    const systemTags = await getSystemTags();
    for (const tag of systemTags) {
      if (
        isTagIds
          ? !(castedTags as number[]).includes(tag.id)
          : !(castedTags as string[]).includes(tag.name)
      )
        continue;

      try {
        await redis.del(`${REDIS_KEYS.SYSTEM.CATEGORIES}:${tag.name.replace(' category', '')}`);
      } catch {}
    }

    // Adding a TagsOnTags edge changes category membership + the nsfwLevel rollup
    // that the cached `getTags` listings compute — bust the listing cache.
    await bustGetTagsCache();
    await bustFeedTagBarTagsCache();
  }
};

export const findOrCreateTagsByName = async (tags: string[]) => {
  const uniqTags = uniq(tags.map((t) => t.toLowerCase().trim()));

  const foundTags = await dbWrite.tag.findMany({
    where: { name: { in: uniqTags } },
    select: { id: true, name: true },
  });

  const tagCache: { [p: string]: undefined | number } = Object.fromEntries(
    uniqTags.map((t) => [t, undefined])
  );

  for (const tag of foundTags) tagCache[tag.name] = tag.id;

  const newTags = Object.entries(tagCache)
    .filter(([, id]) => id === undefined)
    .map((t) => t[0]);
  if (newTags.length > 0) {
    // Only names no Tag row has: attaching an existing tag is not new text.
    await throwOnBlockedUserContent(newTags, { surface: 'post' });
    // prisma...my dude. you really can't return the created rows?
    await dbWrite.tag.createMany({
      data: newTags.map((x) => ({
        name: x,
        type: TagType.UserGenerated,
        target: [TagTarget.Post],
      })),
    });
    const newFoundTags = await dbWrite.tag.findMany({
      where: { name: { in: newTags } },
      select: { id: true, name: true },
    });
    for (const tag of newFoundTags) {
      tagCache[tag.name] = tag.id;
    }
  }

  return tagCache;
};

export const disableTags = async ({
  tags,
  entityIds,
  entityType,
  csamReview,
}: AdjustTagsSchema & { csamReview: boolean }) => {
  const isTagIds = typeof tags[0] === 'number';
  // Explicit cast to number[] or string[] to avoid type errors
  const castedTags = isTagIds ? (tags as number[]) : (tags as string[]);
  const tagIdMatch = (col: string) =>
    isTagIds
      ? Prisma.sql`${Prisma.raw(`"${col}"`)} = ANY(${castedTags as number[]}::int[])`
      : Prisma.sql`${Prisma.raw(`"${col}"`)} IN (SELECT id FROM "Tag" WHERE "name" = ANY(${
          castedTags as string[]
        }::text[]))`;

  // TODO.fix "disabled" doesnt exist for TagsOnModels, is this being used?
  if (entityType === 'model') {
    await dbWrite.$executeRaw(Prisma.sql`
      UPDATE "TagsOnModels"
      SET "disabled" = true
      WHERE "modelId" = ANY(${entityIds}::int[])
        AND ${tagIdMatch('tagId')}
    `);
    // Precautionary: the ModelTag view does NOT currently filter on `disabled`, so this
    // has no effect on getVotableTags output today — but bust to stay correct if the
    // view ever starts honoring `disabled`, and to keep model mutations uniformly busting.
    await modelVotableTagsCache.bust(entityIds);
  } else if (entityType === 'image') {
    await assertMayLoosenImages(entityIds, { csamReview });
    const toUpdate = await dbWrite.$queryRaw<{ imageId: number; tagId: number }[]>(Prisma.sql`
      SELECT "imageId", "tagId"
      FROM "TagsOnImageDetails"
      WHERE "imageId" = ANY(${entityIds}::int[])
        AND ${tagIdMatch('tagId')}
    `);

    await upsertTagsOnImageNew(
      toUpdate.map(({ imageId, tagId }) => ({
        imageId,
        tagId,
        disabled: true,
        needsReview: false,
      })),
      { withheld: { csamReview, then: 'skip' } }
    );
  } else if (entityType === 'tag') {
    await dbWrite.$executeRaw(Prisma.sql`
      DELETE
      FROM "TagsOnTags"
      WHERE "toTagId" = ANY(${entityIds}::int[])
        AND ${tagIdMatch('fromTagId')}
    `);

    // Bust cache for tag rules (since we can't easily check the type)
    await redis.del(REDIS_KEYS.SYSTEM.TAG_RULES);

    // Removing a TagsOnTags edge changes category membership + the nsfwLevel rollup
    // that the cached `getTags` listings compute — bust the listing cache.
    await bustGetTagsCache();
    await bustFeedTagBarTagsCache();
  }
};

export const deleteTags = async ({ tags }: DeleteTagsSchema) => {
  const isTagIds = typeof tags[0] === 'number';
  // Explicit cast to number[] or string[] to avoid type errors
  const castedTags = isTagIds ? (tags as number[]) : (tags as string[]);
  const tagMatch = isTagIds
    ? Prisma.sql`"id" = ANY(${castedTags as number[]}::int[])`
    : Prisma.sql`"name" = ANY(${castedTags as string[]}::text[])`;

  // Get affected images before deletion (cascade will delete ImageTag records)
  const affectedImages = await dbWrite.$queryRaw<{ imageId: number }[]>(Prisma.sql`
    SELECT DISTINCT "imageId"
    FROM "ImageTag"
    WHERE "tagId" IN (
      SELECT id FROM "Tag" WHERE ${tagMatch}
    )
  `);

  // Get affected models before deletion — the ModelTag view JOINs Tag, so deleting the
  // Tag row (cascading its TagsOnModels/TagsOnModelsVote rows) removes it from a model's
  // votable list. Read the view directly (mirrors the ImageTag query above).
  const affectedModels = await dbWrite.$queryRaw<{ modelId: number }[]>(Prisma.sql`
    SELECT DISTINCT "modelId"
    FROM "ModelTag"
    WHERE "tagId" IN (
      SELECT id FROM "Tag" WHERE ${tagMatch}
    )
  `);

  // Resolve the affected tag NAMES before deletion so we can bust the name-keyed
  // getTagWithModelCount cache. deleteTags accepts ids OR names; reading the stored names
  // here covers the id-input case and gives the exact stored case (the key is lowercased,
  // so either form maps to the same key — but this is the correct, unambiguous source).
  const affectedTags = await dbWrite.$queryRaw<{ name: string }[]>(Prisma.sql`
    SELECT "name" FROM "Tag" WHERE ${tagMatch}
  `);

  await dbWrite.$executeRaw(Prisma.sql`
    DELETE
    FROM "Tag"
    WHERE ${tagMatch}
  `);

  // Bust cache for affected images
  if (affectedImages.length > 0) {
    const imageIds = affectedImages.map((x) => x.imageId);
    await imageTagsCache.bust(imageIds);
  }

  // Bust cache for affected models
  if (affectedModels.length > 0) {
    const modelIds = affectedModels.map((x) => x.modelId);
    await modelVotableTagsCache.bust(modelIds);
  }

  // Bust the per-name getTagWithModelCount cache for every deleted tag (its cached row now
  // points at a gone tag). This is the ONLY app writer that mutates that cache's shape —
  // no app path renames a tag or flips `unfeatured` (see the PR body's invalidation surface).
  if (affectedTags.length > 0) {
    await Promise.all(affectedTags.map((t) => bustTagWithModelCountCache(t.name)));
  }

  // Deleting a Tag removes it from the cached `getTags` listings (and cascades its
  // TagsOnTags edges, changing category membership / nsfwLevel rollup) — bust.
  await bustGetTagsCache();
  await bustFeedTagBarTagsCache();
};

// unused
export const getTypeCategories = async ({
  type,
  excludeIds,
  limit,
  cursor,
}: {
  type: 'image' | 'model' | 'post' | 'article';
  excludeIds?: number[];
  limit?: number;
  cursor?: number;
}) => {
  let categories = await getCategoryTags(type);
  if (excludeIds) categories = categories.filter((c) => !excludeIds.includes(c.id));
  let start = 0;
  if (cursor) start = categories.findIndex((c) => c.id === cursor);
  if (limit) categories = categories.slice(start, start + limit);

  return categories;
};
