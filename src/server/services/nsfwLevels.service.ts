import { keptHiddenSqlText } from '@civitai/db-queries/pending-deletes';
import { Prisma } from '@prisma/client';
import { chunk, uniq } from 'lodash-es';
import {
  ImageConnectionType,
  MODEL_DESCRIPTION_CONNECTION_TYPES,
  NsfwLevel,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { onStorySparkPostsHidden, onStorySparkPostsRestored } from '~/server/events/points/hooks';
import { logToAxiom } from '~/server/logging/client';
import { userModelCountCache } from '~/server/redis/caches';
import { REDIS_SYS_KEYS, sysRedis } from '~/server/redis/client';
import { articlesSearchIndex } from '~/server/search-index/articles.search-index';
import { bountiesSearchIndex } from '~/server/search-index/bounties.search-index';
import { collectionsSearchIndex } from '~/server/search-index/collections.search-index';
import { comicsSearchIndex } from '~/server/search-index/comics.search-index';
import { modelsSearchIndex } from '~/server/search-index/models.search-index';
import {
  articleModerationFloorSql,
  collectionTextFloorBucketSql,
  ratedEntityDerivedNsfwLevelSql,
  scanFloorSql,
  serviceOfferingTextFloorSql,
} from '~/server/services/text-scan/scan-floor';
import { updateCrucibleStartingImageNsfwLevels } from '~/server/services/crucible-starting-image-rules';
import { Limiter, limitConcurrency } from '~/server/utils/concurrency-helpers';
import {
  nsfwBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { CollectionItemStatus } from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import { notifyPostFloorRaises } from '~/server/services/text-scan/post-floor-notice';

// Postgres caps a prepared statement at 32767 bind variables, and an `in` list
// spends one per id. A backlogged JobQueue easily exceeds that, which fails the
// whole run with P2035 and leaves the backlog to grow. (Bit us 2026-07-24.)
const ID_QUERY_BATCH_SIZE = 5000;
const idQueryLimiter = () => Limiter({ batchSize: ID_QUERY_BATCH_SIZE, limit: 2 });

async function getImageConnectedEntities(imageIds: number[]) {
  // these dbReads could be run concurrently
  const [images, connections, articles, collectionItems, model3ds, serviceOfferings] =
    await Promise.all([
      idQueryLimiter().process(imageIds, (ids) =>
        dbRead.image.findMany({
          where: { id: { in: ids } },
          select: { postId: true },
        })
      ),
      idQueryLimiter().process(imageIds, (ids) =>
        dbRead.imageConnection.findMany({
          where: { imageId: { in: ids } },
          select: { entityType: true, entityId: true },
        })
      ),
      idQueryLimiter().process(imageIds, (ids) =>
        dbRead.article.findMany({
          where: { OR: [{ coverId: { in: ids } }, { bannerId: { in: ids } }] },
          select: { id: true },
        })
      ),
      idQueryLimiter().process(imageIds, (ids) =>
        dbRead.collectionItem.findMany({
          where: { imageId: { in: ids }, status: CollectionItemStatus.ACCEPTED },
          select: { collectionId: true },
        })
      ),
      idQueryLimiter().process(imageIds, (ids) =>
        dbRead.model3D.findMany({
          where: { thumbnailImageId: { in: ids } },
          select: { id: true },
        })
      ),
      idQueryLimiter().process(imageIds, (ids) =>
        dbRead.serviceOffering.findMany({
          where: { coverImageId: { in: ids } },
          select: { id: true },
        })
      ),
    ]);

  const comicProjectIds = await getComicProjectIdsForImages(imageIds);

  return {
    postIds: images.map((x) => x.postId).filter(isDefined),
    articleIds: [
      ...new Set([
        ...articles.map((x) => x.id),
        ...connections
          .filter((x) => x.entityType === ImageConnectionType.Article)
          .map((x) => x.entityId),
      ]),
    ],
    bountyIds: connections
      .filter((x) => x.entityType === ImageConnectionType.Bounty)
      .map((x) => x.entityId),
    bountyEntryIds: connections
      .filter((x) => x.entityType === ImageConnectionType.BountyEntry)
      .map((x) => x.entityId),
    crucibleIds: connections
      .filter((x) => x.entityType === ImageConnectionType.CrucibleStartingImage)
      .map((x) => x.entityId),
    modelIds: uniq(
      connections
        .filter((x) => MODEL_DESCRIPTION_CONNECTION_TYPES.includes(x.entityType))
        .map((x) => x.entityId)
    ),
    comicProjectIds,
    collectionIds: collectionItems.map((x) => x.collectionId),
    model3dIds: model3ds.map((x) => x.id),
    serviceOfferingIds: serviceOfferings.map((x) => x.id),
  };
}

async function getPostConnectedEntities(postIds: number[]) {
  const [posts, collectionItems] = await Promise.all([
    idQueryLimiter().process(postIds, (ids) =>
      dbRead.post.findMany({
        where: { id: { in: ids } },
        select: { modelVersionId: true },
      })
    ),
    idQueryLimiter().process(postIds, (ids) =>
      dbRead.collectionItem.findMany({
        where: { postId: { in: ids }, status: CollectionItemStatus.ACCEPTED },
        select: { collectionId: true },
      })
    ),
  ]);

  return {
    modelVersionIds: posts.map((x) => x.modelVersionId).filter(isDefined),
    collectionIds: collectionItems.map((x) => x.collectionId),
  };
}

async function getModelVersionConnectedEntities(modelVersionIds: number[]) {
  const modelVersions = await idQueryLimiter().process(modelVersionIds, (ids) =>
    dbRead.modelVersion.findMany({
      where: { id: { in: ids } },
      select: { modelId: true },
    })
  );

  return {
    modelIds: modelVersions.map((x) => x.modelId),
  };
}

async function getModelConnectedEntities(modelIds: number[]) {
  const collectionItems = await idQueryLimiter().process(modelIds, (ids) =>
    dbRead.collectionItem.findMany({
      where: { modelId: { in: ids }, status: CollectionItemStatus.ACCEPTED },
      select: { collectionId: true },
    })
  );

  return {
    collectionIds: collectionItems.map((x) => x.collectionId),
  };
}

async function getArticleConnectedEntities(articleIds: number[]) {
  const collectionItems = await idQueryLimiter().process(articleIds, (ids) =>
    dbRead.collectionItem.findMany({
      where: { articleId: { in: ids }, status: CollectionItemStatus.ACCEPTED },
      select: { collectionId: true },
    })
  );

  return {
    collectionIds: collectionItems.map((x) => x.collectionId),
  };
}

export async function getNsfwLevelRelatedEntities(source: {
  imageIds?: number[];
  postIds?: number[];
  articleIds?: number[];
  bountyIds?: number[];
  bountyEntryIds?: number[];
  collectionIds?: number[];
  modelIds?: number[];
  modelVersionIds?: number[];
  comicProjectIds?: number[];
}) {
  let postIds: number[] = [];
  let articleIds: number[] = [];
  let bountyIds: number[] = [];
  let bountyEntryIds: number[] = [];
  let collectionIds: number[] = [];
  let modelIds: number[] = [];
  let modelVersionIds: number[] = [];
  let comicProjectIds: number[] = [];
  let model3dIds: number[] = [];
  let serviceOfferingIds: number[] = [];
  let crucibleIds: number[] = [];

  function mergeRelated(
    data: Partial<{
      postIds: number[];
      articleIds: number[];
      bountyIds: number[];
      bountyEntryIds: number[];
      collectionIds: number[];
      modelIds: number[];
      modelVersionIds: number[];
      comicProjectIds: number[];
      model3dIds: number[];
      serviceOfferingIds: number[];
      crucibleIds: number[];
    }>
  ) {
    if (data.postIds) postIds = uniq(postIds.concat(data.postIds));
    if (data.articleIds) articleIds = uniq(articleIds.concat(data.articleIds));
    if (data.bountyIds) bountyIds = uniq(bountyIds.concat(data.bountyIds));
    if (data.bountyEntryIds) bountyEntryIds = uniq(bountyEntryIds.concat(data.bountyEntryIds));
    if (data.collectionIds) collectionIds = uniq(collectionIds.concat(data.collectionIds));
    if (data.modelIds) modelIds = uniq(modelIds.concat(data.modelIds));
    if (data.modelVersionIds) modelVersionIds = uniq(modelVersionIds.concat(data.modelVersionIds));
    if (data.comicProjectIds) comicProjectIds = uniq(comicProjectIds.concat(data.comicProjectIds));
    if (data.model3dIds) model3dIds = uniq(model3dIds.concat(data.model3dIds));
    if (data.serviceOfferingIds)
      serviceOfferingIds = uniq(serviceOfferingIds.concat(data.serviceOfferingIds));
    if (data.crucibleIds) crucibleIds = uniq(crucibleIds.concat(data.crucibleIds));
  }

  if (source.imageIds?.length) {
    const imageRelations = await getImageConnectedEntities(source.imageIds);
    mergeRelated(imageRelations);
  }

  if (source.postIds?.length || postIds.length) {
    const postRelations = await getPostConnectedEntities([...(source.postIds ?? []), ...postIds]);
    mergeRelated(postRelations);
  }

  if (source.articleIds?.length || articleIds.length) {
    const articleRelations = await getArticleConnectedEntities([
      ...(source.articleIds ?? []),
      ...articleIds,
    ]);
    mergeRelated(articleRelations);
  }

  if (source.modelVersionIds?.length || modelVersionIds.length) {
    const modelVersionRelations = await getModelVersionConnectedEntities([
      ...(source.modelVersionIds ?? []),
      ...modelVersionIds,
    ]);
    mergeRelated(modelVersionRelations);
  }

  if (source.modelIds?.length || modelIds.length) {
    const modelRelations = await getModelConnectedEntities([
      ...(source.modelIds ?? []),
      ...modelIds,
    ]);
    mergeRelated(modelRelations);
  }

  return {
    postIds,
    articleIds,
    bountyIds,
    bountyEntryIds,
    collectionIds,
    modelIds,
    modelVersionIds,
    comicProjectIds: uniq([...(source.comicProjectIds ?? []), ...comicProjectIds]),
    model3dIds,
    serviceOfferingIds,
    crucibleIds,
  };
}

const batchSize = 1000;
function batcher(ids: number[], fn: (ids: number[]) => Promise<void>) {
  return chunk(ids, batchSize).map((chunk) => async () => {
    try {
      if (chunk.length > 0) {
        // console.log('processing chunk', chunk.length, fn.name);
        await fn(chunk);
      }
    } catch (e: any) {
      logToAxiom({ type: 'error', name: 'update-nsfw-levels-batcher', message: e.message });
      console.log('processing chunk', chunk.length, fn.name);
    }
  });
}

export async function updateNsfwLevels({
  postIds,
  articleIds,
  bountyIds,
  bountyEntryIds,
  collectionIds,
  modelIds,
  modelVersionIds,
  comicProjectIds = [],
  model3dIds = [],
  serviceOfferingIds = [],
  crucibleIds = [],
}: {
  postIds: number[];
  articleIds: number[];
  bountyIds: number[];
  bountyEntryIds: number[];
  collectionIds: number[];
  modelIds: number[];
  modelVersionIds: number[];
  comicProjectIds?: number[];
  model3dIds?: number[];
  serviceOfferingIds?: number[];
  crucibleIds?: number[];
}) {
  const updatePosts = batcher(postIds, async (ids) =>
    notifyPostFloorRaises(await updatePostNsfwLevels(ids))
  );
  const updateArticles = batcher(articleIds, updateArticleNsfwLevels);
  const updateBounties = batcher(bountyIds, updateBountyNsfwLevels);
  const updateBountyEntries = batcher(bountyEntryIds, updateBountyEntryNsfwLevels);
  const updateModelVersions = batcher(modelVersionIds, updateModelVersionNsfwLevels);
  const updateModels = batcher(modelIds, updateModelNsfwLevels);
  const updateComicChapters = batcher(comicProjectIds, updateComicChapterNsfwLevels);
  const updateComicProjects = batcher(comicProjectIds, updateComicProjectNsfwLevels);
  // Model3D nsfwLevel comes from the thumbnail Image alone — no aggregation
  // across child entities, so it can run in the leaf batch alongside Posts /
  // Articles / Bounties (none of those depend on Model3D either).
  const updateModel3Ds = batcher(model3dIds, updateModel3DNsfwLevels);
  const updateServiceOfferings = batcher(serviceOfferingIds, updateServiceOfferingNsfwLevels);
  const updateCrucibles = batcher(crucibleIds, updateCrucibleStartingImageNsfwLevels);
  // Collections are processed by separate optimized job
  // const updateCollections = batcher(collectionIds, updateCollectionsNsfwLevels);

  const nsfwLevelChangeBatches = [
    [
      updatePosts,
      updateArticles,
      updateBounties,
      updateBountyEntries,
      updateComicChapters,
      updateModel3Ds,
      updateServiceOfferings,
      updateCrucibles,
    ],
    [updateModelVersions, updateComicProjects],
    [updateModels],
    // Collections handled by dedicated job for performance
    // [updateCollections],
  ];

  for (const batch of nsfwLevelChangeBatches) {
    const tasks = batch.flat();
    await limitConcurrency(tasks, 5);
  }
}

export type PostNsfwLevelChange = { id: number; before: number; after: number };

/** Returns the posts whose level changed. */
export async function updatePostNsfwLevels(postIds: number[]): Promise<PostNsfwLevelChange[]> {
  if (!postIds.length) return [];
  const changes = await dbWrite.$queryRaw<PostNsfwLevelChange[]>(Prisma.sql`
    WITH next AS (
      SELECT
        p.id,
        p."nsfwLevel" "before",
        COALESCE(p."moderatorNsfwLevel", ${ratedEntityDerivedNsfwLevelSql('Post', 'p')}) "nsfwLevel"
      FROM "Post" p
      WHERE p.id IN (${Prisma.join(postIds)})
        AND EXISTS (SELECT 1 FROM "Image" i WHERE i."postId" = p.id)
    )
    UPDATE "Post" p
    SET "nsfwLevel" = next."nsfwLevel",
      -- A post published before it was rated is first readable now: stamp it so the post @mention
      -- read (postMentionsSql) sees it.
      "updatedAt" = CASE WHEN p."nsfwLevel" = 0 THEN now() ELSE p."updatedAt" END
    FROM next
    WHERE next.id = p.id AND next."nsfwLevel" != p."nsfwLevel"
    RETURNING p.id, next."before", p."nsfwLevel" "after";
  `);
  // A story's chapter 1 is not shown while its post is Blocked or unrated.
  const unshown = (level: number) => level === 0 || level === NsfwLevel.Blocked;
  const hidden = changes.filter((c) => unshown(c.after));
  const shown = changes.filter((c) => unshown(c.before) && !unshown(c.after));
  if (hidden.length) void onStorySparkPostsHidden({ postIds: hidden.map((c) => c.id) });
  if (shown.length) void onStorySparkPostsRestored({ postIds: shown.map((c) => c.id) });
  return changes;
}

/** Images a kept delete hid are left out, as if deleted. */
export async function updateArticleNsfwLevels(articleIds: number[], tx?: Prisma.TransactionClient) {
  if (!articleIds.length) return;
  const visible = (alias: string) => Prisma.raw(`AND NOT ${keptHiddenSqlText(alias)}`);
  // Run the UPDATE under the caller's transaction when one is supplied so the
  // write participates in any advisory lock / snapshot the caller established
  // (see updateArticleImageScanStatus). The search index queue call below is
  // idempotent and stays out-of-band either way.
  const dbClient = tx ?? dbWrite;
  const articles = await dbClient.$queryRaw<{ id: number }[]>(Prisma.sql`
      WITH level AS (
        SELECT
          a.id,
          GREATEST(
            -- Cover and banner are a single row per article, so max() is effectively identity.
            COALESCE(max(cover."nsfwLevel"), 0),
            COALESCE(max(banner."nsfwLevel"), 0),
            -- Content images can be many-per-article. Take the highest rating
            -- rather than bit_or'ing them: image nsfwLevel values are powers of
            -- 2 (PG=1, PG13=2, R=4, X=8, XXX=16), so integer max == highest
            -- rating. bit_or would produce multi-bit masks that leak through
            -- the downstream (nsfwLevel & browsingLevel) != 0 filter when an
            -- article mixes PG + NSFW images.
            COALESCE(max(content_imgs."nsfwLevel"), 0)
          ) AS "nsfwLevel"
        FROM "Article" a

        -- Cover image (left join - may not exist).
        -- Include Blocked covers too: a blocked cover has a real nsfwLevel
        -- (32 == NsfwLevel.Blocked) and MUST contribute to the derivation so
        -- the article drops out of any browsingLevel that doesn't include
        -- Blocked — otherwise a post-publish cover block silently leaves the
        -- article at its author-declared PG/PG13 level.
        LEFT JOIN "Image" cover
          ON a."coverId" = cover.id
          AND cover."ingestion" IN ('Scanned', 'Blocked')
          ${visible('cover')}

        -- Banner image: same rule as the cover.
        LEFT JOIN "Image" banner
          ON a."bannerId" = banner.id
          AND banner."ingestion" IN ('Scanned', 'Blocked')
          ${visible('banner')}

        -- Content images (left join - may not exist)
        LEFT JOIN "ImageConnection" ic
          ON ic."entityId" = a.id
          AND ic."entityType" = 'Article'
        LEFT JOIN "Image" content_imgs
          ON ic."imageId" = content_imgs.id
          AND content_imgs."ingestion" = 'Scanned'
          ${visible('content_imgs')}

        WHERE a.id IN (${Prisma.join(articleIds)})
        GROUP BY a.id
      ),
      -- R for a flagged XGuard row or an Actioned NSFW report; the detected level for a
      -- text-scan verdict. Recomputed every time, so it drops when its source does.
      moderation_floor AS (
        SELECT a.id, ${articleModerationFloorSql('a.id')} AS "floor"
        FROM "Article" a
        WHERE a.id IN (${Prisma.join(articleIds)})
      )
      -- moderatorNsfwLevel is the moderator override and takes precedence over
      -- every other signal when set. It can force the rating either direction:
      -- mods can pin a wholesome article that got mis-scanned back down to PG,
      -- or raise a borderline article that the auto-derivation undersold.
      -- When null we fall back to GREATEST(userNsfwLevel, scanned images,
      -- moderation floor) as before. A mod clearing the override (setting it
      -- back to NULL) immediately returns the article to auto-derivation.
      UPDATE "Article" a
      SET "nsfwLevel" = COALESCE(
        a."moderatorNsfwLevel",
        GREATEST(a."userNsfwLevel", level."nsfwLevel", mf."floor")
      )
      FROM level
      JOIN moderation_floor mf ON mf.id = level.id
      WHERE level.id = a.id
        AND COALESCE(
          a."moderatorNsfwLevel",
          GREATEST(a."userNsfwLevel", level."nsfwLevel", mf."floor")
        ) != a."nsfwLevel"
      RETURNING a.id;
    `);
  await articlesSearchIndex.queueUpdate(
    articles.map(({ id }) => ({ id, action: SearchIndexUpdateQueueAction.Update })),
    { reason: 'nsfw-level' }
  );
}

/**
 * A service offering's rating: the highest of the seller's declared level, its text floor and its
 * cover's level once the cover is scanned, capped at XXX. A row with no declared level yet (last
 * written before that column existed) takes its stored rating as the seller's pick, and keeps it.
 */
export async function updateServiceOfferingNsfwLevels(offeringIds: number[]) {
  if (!offeringIds.length) return;
  await dbWrite.$executeRaw(Prisma.sql`
    WITH level AS (
      SELECT
        o.id,
        LEAST(
          GREATEST(
            COALESCE(o."declaredNsfwLevel", o."maxNsfwLevel"),
            ${serviceOfferingTextFloorSql('o.id')},
            COALESCE(cover."nsfwLevel", 0)
          ),
          ${NsfwLevel.XXX}
        ) AS "nsfwLevel",
        COALESCE(o."declaredNsfwLevel", o."maxNsfwLevel") AS "declaredNsfwLevel"
      FROM "ServiceOffering" o
      LEFT JOIN "Image" cover
        ON cover.id = o."coverImageId"
        AND cover."ingestion" = 'Scanned'
      WHERE o.id IN (${Prisma.join(offeringIds)})
    )
    UPDATE "ServiceOffering" o
    SET "maxNsfwLevel" = level."nsfwLevel", "declaredNsfwLevel" = level."declaredNsfwLevel"
    FROM level
    WHERE level.id = o.id
      AND (o."maxNsfwLevel" IS DISTINCT FROM level."nsfwLevel" OR o."declaredNsfwLevel" IS NULL)
  `);
}

export async function updateBountyNsfwLevels(bountyIds: number[]) {
  if (!bountyIds.length) return;
  // A bounty can lose its last image (the image-delete cleanup unlinks it). With no image, the
  // derivation is 0 unless the bounty is flagged, so its text verdict stands in; and when there is
  // none, the bounty keeps its stored level, because 0 would unrate it and drop it from search.
  const bounties = await dbWrite.$queryRaw<{ id: number }[]>(Prisma.sql`
    WITH derived AS (
      SELECT
        b.id,
        COALESCE(b."moderatorNsfwLevel", ${ratedEntityDerivedNsfwLevelSql(
          'Bounty',
          'b'
        )}) "nsfwLevel",
        EXISTS (SELECT 1 FROM "ImageConnection" ic WHERE ic."entityType" = 'Bounty' AND ic."entityId" = b.id) "hasImages",
        ${scanFloorSql('Bounty', 'b.id')} "textFloor"
      FROM "Bounty" b
      WHERE b.id IN (${Prisma.join(bountyIds)})
    ), next AS (
      SELECT
        id,
        "hasImages",
        CASE WHEN "hasImages" OR "nsfwLevel" != 0 THEN "nsfwLevel" ELSE "textFloor" END "nsfwLevel"
      FROM derived
    )
    UPDATE "Bounty" b
    SET "nsfwLevel" = next."nsfwLevel"
    FROM next
    WHERE next.id = b.id AND next."nsfwLevel" != b."nsfwLevel"
      AND (next."hasImages" OR next."nsfwLevel" != 0)
    RETURNING b.id;
  `);
  await bountiesSearchIndex.queueUpdate(
    bounties.map(({ id }) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
  );
}

export async function updateBountyEntryNsfwLevels(bountyEntryIds: number[]) {
  if (!bountyEntryIds.length) return;
  await dbWrite.$queryRaw<{ id: number }[]>(Prisma.sql`
    WITH next AS (
      SELECT
        be.id,
        COALESCE(be."moderatorNsfwLevel", ${ratedEntityDerivedNsfwLevelSql(
          'BountyEntry',
          'be'
        )}) "nsfwLevel"
      FROM "BountyEntry" be
      WHERE be.id IN (${Prisma.join(bountyEntryIds)})
        AND EXISTS (SELECT 1 FROM "ImageConnection" ic WHERE ic."entityType" = 'BountyEntry' AND ic."entityId" = be.id)
    )
    UPDATE "BountyEntry" be
    SET "nsfwLevel" = next."nsfwLevel"
    FROM next
    WHERE next.id = be.id AND next."nsfwLevel" != be."nsfwLevel"
    RETURNING be.id;
  `);
}

// Collection nsfwLevel is bucketed: 0=unrated, 1=safe-only, 28=nsfw-only, 29=mixed.
// Safe bucket is stored as PG (1) so unauthed/public browsingLevel=1 matches.
// NSFW bucket = R|X|XXX (28). Blocked (32) is intentionally excluded from the
// bucket value: blocked items are hidden everywhere and shouldn't classify the
// collection. The nsfw-probe still matches on (level & 60) so blocked-only
// items still flip the collection into the nsfw bucket.
//
// Precedence:
//   1. metadata.forcedBrowsingLevel set → map forced bits to bucket
//   2. otherwise → two-probe scan of ACCEPTED items
//   2b. text-scan floor / moderator override ≥ R adds the nsfw bucket
// Collection.nsfw boolean is ignored — it's a legacy flag and not a reliable
// signal of collection content.
const COLLECTION_NSFW_BUCKET = 28; // R|X|XXX
export async function updateCollectionsNsfwLevels(collectionIds: number[]) {
  if (!collectionIds.length) return;
  const collections = await dbWrite.$queryRaw<{ id: number }[]>(Prisma.sql`
    WITH collections AS (
      SELECT
        c.id,
        (
          CASE
            WHEN (c.metadata->>'forcedBrowsingLevel') IS NOT NULL
              AND (c.metadata->>'forcedBrowsingLevel') ~ '^[0-9]+$' THEN
              (
                (CASE WHEN ((c.metadata->>'forcedBrowsingLevel')::int & ${sfwBrowsingLevelsFlag}) != 0 THEN 1 ELSE 0 END)
                | (CASE WHEN ((c.metadata->>'forcedBrowsingLevel')::int & ${nsfwBrowsingLevelsFlag}) != 0 THEN ${COLLECTION_NSFW_BUCKET} ELSE 0 END)
              )
            ELSE
              (
                (CASE WHEN EXISTS (
                  SELECT 1 FROM "CollectionItem" ci
                  LEFT JOIN "Image"   i ON i.id = ci."imageId"
                  LEFT JOIN "Post"    p ON p.id = ci."postId"    AND p."publishedAt" IS NOT NULL
                  LEFT JOIN "Model"   m ON m.id = ci."modelId"   AND m."status" = 'Published'
                  LEFT JOIN "Article" a ON a.id = ci."articleId" AND a."publishedAt" IS NOT NULL
                  LEFT JOIN "Model3D" m3 ON m3.id = ci."model3dId" AND m3."status" = 'Published'
                  WHERE ci."collectionId" = c.id AND ci.status = 'ACCEPTED'
                    AND (COALESCE(i."nsfwLevel", p."nsfwLevel", m."nsfwLevel", a."nsfwLevel", m3."nsfwLevel", 0) & ${sfwBrowsingLevelsFlag}) != 0
                ) THEN 1 ELSE 0 END)
                | (CASE WHEN EXISTS (
                  SELECT 1 FROM "CollectionItem" ci
                  LEFT JOIN "Image"   i ON i.id = ci."imageId"
                  LEFT JOIN "Post"    p ON p.id = ci."postId"    AND p."publishedAt" IS NOT NULL
                  LEFT JOIN "Model"   m ON m.id = ci."modelId"   AND m."status" = 'Published'
                  LEFT JOIN "Article" a ON a.id = ci."articleId" AND a."publishedAt" IS NOT NULL
                  LEFT JOIN "Model3D" m3 ON m3.id = ci."model3dId" AND m3."status" = 'Published'
                  WHERE ci."collectionId" = c.id AND ci.status = 'ACCEPTED'
                    AND (COALESCE(i."nsfwLevel", p."nsfwLevel", m."nsfwLevel", a."nsfwLevel", m3."nsfwLevel", 0) & ${nsfwBrowsingLevelsFlag}) != 0
                ) THEN ${COLLECTION_NSFW_BUCKET} ELSE 0 END)
                | ${collectionTextFloorBucketSql('c', COLLECTION_NSFW_BUCKET)}
              )
          END
        ) AS "nsfwLevel"
      FROM "Collection" c
      WHERE c."id" IN (${Prisma.join(collectionIds)})
        AND c."availability" = 'Public'
        AND c."read" IN ('Public', 'Unlisted')
    )
    UPDATE "Collection" c
    SET "nsfwLevel" = c2."nsfwLevel"
    FROM collections c2
    WHERE c.id = c2.id
      AND c."nsfwLevel" != c2."nsfwLevel"
    RETURNING c.id;
  `);
  await collectionsSearchIndex.queueUpdate(
    collections.map(({ id }) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
  );
  return collections;
}

export async function updateModelNsfwLevels(modelIds: number[]) {
  if (!modelIds.length) return;
  // A model's level is its Published versions' levels and the mature levels of its scanned
  // description images (`Model` connections): a description image only raises it, never adds a
  // safe bit, which would list a mature model where safe content shows. One with no Published
  // version keeps its stored level and only gains bits.
  const models = await dbWrite.$queryRaw<{ id: number; userId: number }[]>(Prisma.sql`
    WITH level AS (
      SELECT
        m.id,
        (
          SELECT bit_or(mv."nsfwLevel")
          FROM "ModelVersion" mv
          WHERE mv."modelId" = m.id AND mv.status = 'Published'
        ) AS "versionLevel",
        COALESCE((
          SELECT bit_or(i."nsfwLevel")
          FROM "ImageConnection" ic
          JOIN "Image" i ON i.id = ic."imageId"
          WHERE ic."entityType" = ${ImageConnectionType.Model}
            AND ic."entityId" = m.id
            AND i.ingestion = 'Scanned'
            AND i."nsfwLevel" NOT IN (0, ${NsfwLevel.Blocked})
        ), 0) & ${nsfwBrowsingLevelsFlag} AS "descriptionLevel"
      FROM "Model" m
      WHERE m.id IN (${Prisma.join(modelIds)})
    ), next AS (
      SELECT
        level.id,
        level."versionLevel",
        COALESCE(level."versionLevel", m."nsfwLevel") | level."descriptionLevel" AS "nsfwLevel"
      FROM level
      JOIN "Model" m ON m.id = level.id
    )
    UPDATE "Model" m
    SET "nsfwLevel" = (
      CASE
        -- A mature model with a complete .com face also carries its .com cover's safe level,
        -- which is what lets it match .com's browsing level. Its .red standing is unchanged.
        WHEN m.nsfw = TRUE THEN ${nsfwBrowsingLevelsFlag} | COALESCE((
          SELECT i."nsfwLevel"
          FROM "Image" i
          JOIN "Post" p ON p.id = i."postId"
          JOIN "ModelVersion" cv ON cv.id = p."modelVersionId"
          WHERE m."sfwName" IS NOT NULL
            AND i.id = m."sfwCoverImageId"
            AND cv."modelId" = m.id
            AND cv.status = 'Published'
            AND p."userId" = m."userId"
            AND p."publishedAt" IS NOT NULL
            AND i."nsfwLevel" != 0
            AND (i."nsfwLevel" & ${sfwBrowsingLevelsFlag}) = i."nsfwLevel"
            AND i."needsReview" IS NULL
            AND i."acceptableMinor" = FALSE
            AND i."tosViolation" = FALSE
            AND i.ingestion = 'Scanned'
            -- Fails closed: every image linked to the .com face description (ModelSfw) is scanned and within
            -- .com's level. An image with no linked row is not checked here.
            AND NOT EXISTS (
              SELECT 1
              FROM "ImageConnection" fc
              JOIN "Image" fi ON fi.id = fc."imageId"
              WHERE fc."entityType" = ${ImageConnectionType.ModelSfw}
                AND fc."entityId" = m.id
                AND NOT (
                  fi.ingestion = 'Scanned'
                  AND fi."nsfwLevel" != 0
                  AND (fi."nsfwLevel" & ${sfwBrowsingLevelsFlag}) = fi."nsfwLevel"
                  AND fi."needsReview" IS NULL
                  AND fi."tosViolation" = FALSE
                )
            )
        ), 0)
        ELSE next."nsfwLevel"
      END
    )
    FROM next
    WHERE next.id = m.id
      AND (
        (m.nsfw = TRUE AND next."versionLevel" IS NOT NULL)
        OR (m.nsfw = FALSE AND next."nsfwLevel" != m."nsfwLevel")
      )
    RETURNING m.id, m."userId";
  `);
  await modelsSearchIndex.queueUpdate(
    models.map(({ id }) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
  );
  // The profile's sfw/public model counts filter on the level just written.
  const userIds = uniq(models.map(({ userId }) => userId));
  if (userIds.length) await userModelCountCache.refresh(userIds);
}

/**
 * Propagate the thumbnail Image's nsfwLevel up to the Model3D row and its
 * denormalized copy on Model3DMetric. Only the thumbnail is scanned in v1
 * (see plan §2.10), so the thumbnail's nsfwLevel is the single signal for
 * the entire Model3D record.
 *
 * Mirrors the `updateModelNsfwLevels` / `updateArticleNsfwLevels` pattern:
 * single SQL pass keyed off Model3D ids, only writes rows whose level has
 * actually changed, returns the affected ids for downstream search-index
 * fan-out (the dedicated `model3d` Meilisearch index lands in Phase 2).
 */
export async function updateModel3DNsfwLevels(model3dIds: number[]): Promise<void> {
  if (!model3dIds.length) return;
  // Honor `lockedProperties` — rows where a mod has manually locked the
  // nsfwLevel (via `setModel3DNsfwLevel({ lock: true })`) must not be
  // clobbered by the thumbnail-derived recompute. We filter at the CTE level
  // so both the Model3D + Model3DMetric branches naturally exclude locked
  // rows. (R8 in `docs/3d-models-followups.md`.)
  await dbWrite.$queryRaw<{ id: number }[]>(Prisma.sql`
    WITH level AS (
      SELECT
        m.id,
        COALESCE(i."nsfwLevel", 0) AS "nsfwLevel"
      FROM "Model3D" m
      LEFT JOIN "Image" i ON i.id = m."thumbnailImageId"
      WHERE m.id IN (${Prisma.join(model3dIds)})
        AND NOT ('nsfwLevel' = ANY(m."lockedProperties"))
    ), model_update AS (
      UPDATE "Model3D" m
      SET "nsfwLevel" = level."nsfwLevel"
      FROM level
      WHERE level.id = m.id AND level."nsfwLevel" != m."nsfwLevel"
      RETURNING m.id
    )
    UPDATE "Model3DMetric" mm
    SET "nsfwLevel" = level."nsfwLevel"
    FROM level
    WHERE mm."model3dId" = level.id AND mm."nsfwLevel" != level."nsfwLevel"
    RETURNING mm."model3dId" AS id;
  `);
  // TODO(phase2): queue the dedicated `model3d` Meilisearch index for the
  // affected ids once `model3dSearchIndex` lands (plan §2.9). Currently we
  // intentionally do not surface Model3D via any of the existing search
  // indexes, so there's no fan-out to do here.
}

/**
 * The level a version's own images give it, for a version `mv` of model `m`: the bit_or of the
 * owner's first 20 published images on it, leaving out unrated (0) and Blocked (32) images. The
 * version rollup stores this for a non-mature model; anything that needs to know what that rollup
 * would compute reads it from here.
 */
export const imageDerivedVersionLevelSql = Prisma.sql`(
  SELECT COALESCE(bit_or(i."nsfwLevel"), 0)
  FROM (
    SELECT i."nsfwLevel"
    FROM "Post" p
    JOIN "Image" i ON i."postId" = p.id
    WHERE p."modelVersionId" = mv.id
      AND p."userId" = m."userId"
      AND p."publishedAt" IS NOT NULL AND i."nsfwLevel" != 0 AND i."nsfwLevel" != 32
    ORDER BY p."id", i."index"
    LIMIT 20
  ) AS i
)`;

/** Read-only: each version's image-derived level (see `imageDerivedVersionLevelSql`), by id. */
export async function imageDerivedVersionLevels(versionIds: number[]) {
  if (!versionIds.length) return new Map<number, number>();
  const rows = await dbRead.$queryRaw<{ id: number; nsfwLevel: number }[]>(Prisma.sql`
    SELECT mv.id, ${imageDerivedVersionLevelSql} AS "nsfwLevel"
    FROM "ModelVersion" mv
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE mv.id IN (${Prisma.join(versionIds)})
  `);
  return new Map(rows.map((row) => [row.id, row.nsfwLevel]));
}

export async function updateModelVersionNsfwLevels(modelVersionIds: number[]) {
  if (!modelVersionIds.length) return;
  // sysRedis.hGet is typed string but the HA/Sentinel client returns a
  // Buffer for BLOB_STRING replies. `Buffer !== 'false'` is always true,
  // so the kill-switch silently never fires in sentinel mode. Coerce to
  // utf8 string before comparing. See PR #2697 for the canonical case.
  const rawFlag = await sysRedis.hGet(
    REDIS_SYS_KEYS.SYSTEM.FEATURES,
    'update-system-model-version-nsfw-level'
  );
  const flag = Buffer.isBuffer(rawFlag) ? rawFlag.toString('utf8') : rawFlag;
  const updateSystemNsfwLevel = flag !== 'false';

  await dbWrite.$queryRaw<{ id: number }[]>(Prisma.sql`
    WITH level as (
      SELECT
        mv.id,
        CASE
          WHEN m.nsfw = TRUE THEN ${nsfwBrowsingLevelsFlag}
          -- WHEN m."userId" = -1 THEN (
          --   SELECT COALESCE(bit_or(ranked."nsfwLevel"), 0) "nsfwLevel"
          --   FROM (
          --     SELECT
          --     ir."imageId" id,
          --     i."nsfwLevel"
          --     FROM "ImageResourceNew" ir
          --     JOIN "Image" i ON i.id = ir."imageId"
          --     JOIN "Post" p ON p.id = i."postId"
          --     JOIN "ImageMetric" im ON im."imageId" = ir."imageId" AND im.timeframe = 'AllTime'::"MetricTimeframe"
          --     WHERE ir."modelVersionId" = mv.id
          --     AND p."publishedAt" IS NOT NULL AND i."nsfwLevel" != 0 AND i."nsfwLevel" != 32
          --     ORDER BY im."reactionCount" DESC
          --     LIMIT 20
          --   ) AS ranked
          -- )
          WHEN m."userId" != -1 THEN ${imageDerivedVersionLevelSql}
        END AS "nsfwLevel"
      FROM "ModelVersion" mv
      JOIN "Model" m ON mv."modelId" = m.id
      WHERE mv.id IN (${Prisma.join(modelVersionIds)})
      ${updateSystemNsfwLevel ? Prisma.sql`` : Prisma.raw('AND m."userId" > 0')}
    )
    UPDATE "ModelVersion" mv
    SET "nsfwLevel" = level."nsfwLevel"
    FROM level
    WHERE level.id = mv.id AND level."nsfwLevel" != mv."nsfwLevel"
    RETURNING mv.id;
  `);
}

export async function updateComicChapterNsfwLevels(projectIds: number[]) {
  if (!projectIds.length) return;
  // Use LEFT JOINs so chapters with no remaining panels (or no panel images)
  // get their nsfwLevel reset to 0 instead of being silently skipped.
  await dbWrite.$queryRaw(Prisma.sql`
    WITH level AS (
      SELECT ch."projectId", ch."position" AS "chapterPosition",
             COALESCE(bit_or(i."nsfwLevel"), 0) "nsfwLevel"
      FROM "ComicChapter" ch
      LEFT JOIN "ComicPanel" p ON p."projectId" = ch."projectId"
        AND p."chapterPosition" = ch."position"
      LEFT JOIN "Image" i ON i.id = p."imageId"
      WHERE ch."projectId" IN (${Prisma.join(projectIds)})
      GROUP BY ch."projectId", ch."position"
    )
    UPDATE "ComicChapter" ch
    SET "nsfwLevel" = level."nsfwLevel"
    FROM level
    WHERE ch."projectId" = level."projectId"
      AND ch."position" = level."chapterPosition"
      AND ch."nsfwLevel" != level."nsfwLevel";
  `);
}

export async function updateComicProjectNsfwLevels(projectIds: number[]) {
  if (!projectIds.length) return;
  await dbWrite.$queryRaw(Prisma.sql`
    WITH level AS (
      SELECT cp.id,
             COALESCE((SELECT bit_or(ch."nsfwLevel") FROM "ComicChapter" ch WHERE ch."projectId" = cp.id), 0)
               | COALESCE(ci."nsfwLevel", 0)
               | COALESCE(hi."nsfwLevel", 0) "nsfwLevel"
      FROM "ComicProject" cp
      LEFT JOIN "Image" ci ON ci.id = cp."coverImageId"
      LEFT JOIN "Image" hi ON hi.id = cp."heroImageId"
      WHERE cp.id IN (${Prisma.join(projectIds)})
    )
    UPDATE "ComicProject" cp
    SET "nsfwLevel" = level."nsfwLevel"
    FROM level
    WHERE level.id = cp.id AND level."nsfwLevel" != cp."nsfwLevel";
  `);
}

// Project nsfwLevel is bit_or'd from chapter nsfwLevels (themselves bit_or'd from
// panel image nsfwLevels) plus the cover and hero images — so the chapter recompute MUST finish before the project
// recompute runs, otherwise the project reads stale (often 0) chapter levels and
// stays unrated. Use this helper at every callsite instead of firing the two
// underlying functions side-by-side.
export async function updateComicNsfwLevels(projectIds: number[]) {
  if (!projectIds.length) return;
  await updateComicChapterNsfwLevels(projectIds);
  await updateComicProjectNsfwLevels(projectIds);
}

/** Comic projects that use any of `imageIds` as a panel, cover or hero image. */
async function getComicProjectIdsForImages(imageIds: number[]) {
  if (!imageIds.length) return [];
  const [panels, projects] = await Promise.all([
    idQueryLimiter().process(imageIds, (ids) =>
      dbRead.comicPanel.findMany({
        where: { imageId: { in: ids } },
        select: { projectId: true },
      })
    ),
    idQueryLimiter().process(imageIds, (ids) =>
      dbRead.comicProject.findMany({
        where: { OR: [{ coverImageId: { in: ids } }, { heroImageId: { in: ids } }] },
        select: { id: true },
      })
    ),
  ]);
  return uniq([...panels.map((p) => p.projectId), ...projects.map((p) => p.id)]);
}

export async function updateComicNsfwLevelsForImage(imageId: number) {
  await updateComicNsfwLevels(await getComicProjectIdsForImages([imageId]));
}

/**
 * Queue the parent comic project(s) of `imageId` for a Meilisearch refresh.
 *
 * Called any time a panel image's moderation-relevant state changes —
 * `ingestion`, `needsReview`, or `tosViolation`. The comics search index's
 * WHERE clause (`comics.search-index.ts`) gates project visibility on
 * those exact fields, so without this hook, mod-driven block/unblock /
 * appeal flows would leave the comic indexed under its old (visible)
 * state even after the listing route would hide it.
 *
 * Safe to fire-and-forget — only does work when the image is actually
 * tied to a comic (panel, cover or hero).
 */
export async function queueComicsForPanelImage(imageId: number) {
  await queueComicsForPanelImages([imageId]);
}

/**
 * Same as {@link queueComicsForPanelImage} but for a batch of image IDs.
 * Used by moderator bulk paths (block/unblock/appeal) that touch many
 * images at once.
 */
export async function queueComicsForPanelImages(imageIds: number[]) {
  const projectIds = await getComicProjectIdsForImages(imageIds);
  if (!projectIds.length) return;
  await comicsSearchIndex.queueUpdate(
    projectIds.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update })),
    { reason: 'nsfw-level' }
  );
}

/**
 * Prompt inline recompute of a Model3D's nsfwLevel from its thumbnail Image,
 * for the image scan/mod paths. Call it unconditionally with the image's
 * `postId` — a Model3D thumbnail is always a standalone image (no post — see
 * `ingestThumbnailImage`), so a posted image provably isn't a thumbnail and
 * short-circuits before the lookup. Keeping that gate here (not at each call
 * site) lets callers treat it as a plain fire-and-forget side effect. The
 * `update-nsfw-levels` cron independently re-derives Model3Ds from changed
 * images (`getImageConnectedEntities`), so a rare replica-lag miss here still
 * heals on the next tick — no `dbWrite` needed.
 *
 * NB: the `postId` short-circuit is specific to Model3D. Do NOT copy it to the
 * comic-panel lookups nearby — a comic panel's image CAN be posted (import mode
 * links an existing image), so gating those on `!postId` would skip real work.
 */
export async function updateModel3DNsfwLevelForThumbnailImage({
  imageId,
  postId,
}: {
  imageId: number;
  postId: number | null;
}) {
  if (postId != null) return;
  const model3ds = await dbRead.model3D.findMany({
    where: { thumbnailImageId: imageId },
    select: { id: true },
  });
  if (model3ds.length) await updateModel3DNsfwLevels(model3ds.map((m) => m.id));
}
