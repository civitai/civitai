import { deletePostRows } from '@civitai/db-queries/content-deletion';
import { keptHideTriggerOn } from '@civitai/db-queries/pending-deletes';
import { sql } from 'kysely';
import { kyselyOver } from '~/server/db/prisma-kysely';
import { fromPrismaSql } from '~/server/db/prisma-sql-kysely';
import { Prisma } from '@prisma/client';
import dayjs from '~/shared/utils/dayjs';
import { chunk, uniq } from 'lodash-es';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { bustContestCollectionItemsCache } from '~/server/services/contest-collection-items.cache';
import { collectionsSearchIndex, imagesMetricsSearchIndex } from '~/server/search-index';
import {
  getNsfwLevelRelatedEntities,
  updateCollectionsNsfwLevels,
  updateNsfwLevels,
} from '~/server/services/nsfwLevels.service';
import { limitConcurrency, Limiter } from '~/server/utils/concurrency-helpers';
import { EntityType, JobQueueType } from '~/shared/utils/prisma/enums';
// TEMP: unused while collection enqueue is disabled below. REVERT.
// import { enqueueJobs } from '~/server/services/job-queue.service';
import { createJob } from './job';
import { logToAxiom } from '~/server/logging/client';
import { queueImageSearchIndexUpdate } from '~/server/services/image.service';
import { queueArticlesAndComicsForImages } from '~/server/services/image-models-reindex.service';
import { rescanTextAfterCoverLoss } from '~/server/services/model-com-face-recheck.service';
import { rerateArticleForImageChange } from '~/server/services/article.service';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { isPrismaLockTimeout } from '~/server/utils/errorHandling';

const jobQueueMap = {
  [EntityType.Image]: 'imageIds',
  [EntityType.Post]: 'postIds',
  [EntityType.Article]: 'articleIds',
  [EntityType.Bounty]: 'bountyIds',
  [EntityType.BountyEntry]: 'bountyEntryIds',
  [EntityType.Collection]: 'collectionIds',
  [EntityType.Model]: 'modelIds',
  [EntityType.ModelVersion]: 'modelVersionIds',
  [EntityType.CommentV3]: 'commentV3Ids', // unused
  [EntityType.User]: 'userIds', // unused
  [EntityType.UserProfile]: 'userProfileIds', // unused
  [EntityType.ResourceReview]: 'resourceReviewIds', // unused
  [EntityType.ChatMessage]: 'chatMessageIds', // unused
  [EntityType.Model3D]: 'model3dIds',
  [EntityType.Storyline]: 'storylineIds', // unused
} as const;
type JobQueueMap = typeof jobQueueMap;
type JobQueueIds = {
  [K in JobQueueMap[keyof JobQueueMap]]: number[];
};

export function reduceJobQueueToIds(jobs: { entityId: number; entityType: EntityType }[]) {
  const jobIds: Partial<JobQueueIds> = {};
  for (const key in jobQueueMap) {
    jobIds[jobQueueMap[key as keyof JobQueueMap]] = [];
  }
  for (const job of jobs) {
    // An entity type that no longer queues (Comment, CommentV2) has no ids to collect.
    const key = jobQueueMap[job.entityType as keyof JobQueueMap] as
      | JobQueueMap[keyof JobQueueMap]
      | undefined;
    if (!key) continue;
    if (!jobIds[key]) jobIds[key] = [];
    jobIds[key]!.push(job.entityId);
  }
  return jobIds as JobQueueIds;
}

/**
 * Removes the rows a run processed, each only if it is no newer than when the run read it: a row
 * re-dated since (see `queuePostNsfwLevelUpdates`) was queued after the work it asks for.
 */
export async function deleteProcessedJobQueueItems(
  rows: { entityId: number; entityType: EntityType; createdAt: Date }[],
  type: JobQueueType
) {
  for (const batch of chunk(rows, 1000))
    await dbWrite.$executeRaw`
      DELETE FROM "JobQueue" q
      USING jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
        AS r("entityType" text, "entityId" int, "createdAt" timestamp(3))
      WHERE q.type = ${type}::"JobQueueType"
        AND q."entityType" = r."entityType"::"EntityType"
        AND q."entityId" = r."entityId"
        AND q."createdAt" <= r."createdAt"
    `;
}

// Bounds how much of a backlog one run pulls in. The job runs every minute and
// deletes only what it processed, so the remainder drains across later runs.
const UPDATE_NSFW_LEVEL_BATCH_SIZE = 10000;

/** Article re-rates one run takes from `UpdateArticleImages`; the rest wait, in order. */
export const ARTICLE_RERATE_BATCH_SIZE = 200;
export const ARTICLE_RERATE_MAX_ATTEMPTS = 3;

/** What a failed re-rate does with its row: a lock miss waits for a later run; others retry, then drop. */
function rerateFailureStep(error: unknown, attempts: number): 'redate' | 'retry' | 'drop' {
  if (isPrismaLockTimeout(error)) return 'redate';
  return attempts >= ARTICLE_RERATE_MAX_ATTEMPTS ? 'drop' : 'retry';
}

/**
 * Re-rates the articles the "Image" triggers queued for an image deleted or blocked outside the
 * editor (`queue_articles_for_image`). Never takes an article out of Blocked. Never throws.
 */
export async function rerateQueuedArticles() {
  const type = JobQueueType.UpdateArticleImages;
  try {
    if (!(await isFlipt(FLIPT_FEATURE_FLAGS.ARTICLE_RERATE_ON_IMAGE_CHANGE))) return;
    // Without it a kept delete's hide carries no marker and queues like a block.
    const { rows } = await sql<{ on: boolean }>`SELECT ${keptHideTriggerOn} AS "on"`.execute(
      kyselyOver(dbWrite)
    );
    if (!rows[0]?.on) {
      logToAxiom({
        type: 'error',
        name: 'article-rerate-paused',
        message: 'kept-hide trigger off',
      });
      return;
    }

    const queue = await dbRead.jobQueue.findMany({
      where: { type },
      orderBy: { createdAt: 'asc' },
      take: ARTICLE_RERATE_BATCH_SIZE + 1,
    });
    if (queue.length > ARTICLE_RERATE_BATCH_SIZE)
      logToAxiom({
        type: 'error',
        name: 'article-rerate-overflow',
        payload: {
          depth: await dbRead.jobQueue.count({ where: { type } }),
          cap: ARTICLE_RERATE_BATCH_SIZE,
        },
      });

    const done: typeof queue = [];
    for (const row of queue.slice(0, ARTICLE_RERATE_BATCH_SIZE)) {
      const key = Prisma.sql`type = ${type}::"JobQueueType" AND "entityType" = 'Article'::"EntityType"
        AND "entityId" = ${row.entityId}`;
      try {
        const result = await rerateArticleForImageChange(row.entityId);
        if (
          result &&
          (result.before.nsfwLevel !== result.after.nsfwLevel ||
            result.before.ingestion !== result.after.ingestion)
        )
          logToAxiom({
            type: 'info',
            name: 'article-rerate',
            articleId: row.entityId,
            payload: { before: result.before, after: result.after },
          });
        done.push(row);
      } catch (e) {
        const attempts = ((row.data as { attempts?: number } | null)?.attempts ?? 0) + 1;
        const step = rerateFailureStep(e, attempts);
        if (step === 'redate') {
          await dbWrite.$executeRaw`UPDATE "JobQueue" SET "createdAt" = clock_timestamp() WHERE ${key}`;
          continue;
        }
        const message = (e as Error).message;
        if (step === 'drop') {
          logToAxiom({
            type: 'error',
            name: 'article-rerate-dropped',
            articleId: row.entityId,
            message,
          });
          done.push(row);
        } else {
          logToAxiom({
            type: 'warning',
            name: 'article-rerate-failed',
            articleId: row.entityId,
            attempts,
            message,
          });
          // Skipped for a row re-dated since the read: its new queueing cleared the count.
          await dbWrite.$executeRaw`UPDATE "JobQueue" SET data = ${JSON.stringify({
            attempts,
          })}::jsonb WHERE ${key} AND "createdAt" <= ${row.createdAt}`;
        }
      }
    }
    await deleteProcessedJobQueueItems(done, type);
  } catch (e) {
    logToAxiom({ type: 'error', name: 'article-rerate', message: (e as Error).message });
  }
}

const updateNsfwLevelJob = createJob('update-nsfw-levels', '*/1 * * * *', async (e) => {
  // const [lastRun, setLastRun] = await getJobDate('update-nsfw-levels');
  // const now = new Date();
  try {
    const jobQueue = await dbRead.jobQueue.findMany({
      where: { type: JobQueueType.UpdateNsfwLevel, entityType: { not: EntityType.Collection } },
      orderBy: { createdAt: 'asc' },
      take: UPDATE_NSFW_LEVEL_BATCH_SIZE,
    });

    const jobQueueIds = reduceJobQueueToIds(jobQueue);
    const relatedEntities = await getNsfwLevelRelatedEntities(jobQueueIds);

    await queueImageSearchIndexUpdate({
      ids: jobQueueIds.imageIds,
      action: SearchIndexUpdateQueueAction.Update,
    });
    // Every Image."nsfwLevel" write lands here through the image trigger.
    await queueArticlesAndComicsForImages(jobQueueIds.imageIds);
    // A .com cover re-rated above .com's level: its model's text may now need a rating.
    await rescanTextAfterCoverLoss(jobQueueIds.imageIds);

    const postIds = uniq([...jobQueueIds.postIds, ...relatedEntities.postIds]);
    const articleIds = uniq([...jobQueueIds.articleIds, ...relatedEntities.articleIds]);
    const bountyIds = uniq([...jobQueueIds.bountyIds, ...relatedEntities.bountyIds]);
    const bountyEntryIds = uniq([...jobQueueIds.bountyEntryIds, ...relatedEntities.bountyEntryIds]);
    const modelVersionIds = uniq([
      ...jobQueueIds.modelVersionIds,
      ...relatedEntities.modelVersionIds,
    ]);
    const modelIds = uniq([...jobQueueIds.modelIds, ...relatedEntities.modelIds]);

    // TEMP: collection discovery/enqueue disabled to drain the stuck Image/Post
    // backlog locally without the 708k-collection fan-out failing the run. REVERT.
    // const collectionIds = uniq([
    //   ...jobQueueIds.collectionIds,
    //   ...relatedEntities.collectionIds,
    // ]);

    // if (collectionIds.length > 0) {
    //   await enqueueJobs(
    //     collectionIds.map((entityId) => ({
    //       entityId,
    //       entityType: EntityType.Collection,
    //       type: JobQueueType.UpdateNsfwLevel,
    //     }))
    //   );
    // }

    const comicProjectIds = relatedEntities.comicProjectIds;
    const model3dIds = uniq([...jobQueueIds.model3dIds, ...relatedEntities.model3dIds]);

    await updateNsfwLevels({
      postIds,
      articleIds,
      bountyIds,
      bountyEntryIds,
      modelVersionIds,
      modelIds,
      collectionIds: [], // Collections processed by separate job
      comicProjectIds,
      model3dIds,
      serviceOfferingIds: relatedEntities.serviceOfferingIds,
      crucibleIds: relatedEntities.crucibleIds,
    });

    const processed = new Set<EntityType>([
      EntityType.Image,
      EntityType.Post,
      EntityType.Article,
      EntityType.Model,
      EntityType.ModelVersion,
      EntityType.Bounty,
      EntityType.BountyEntry,
      EntityType.Model3D,
    ]);
    await deleteProcessedJobQueueItems(
      jobQueue.filter((row) => processed.has(row.entityType)),
      JobQueueType.UpdateNsfwLevel
    );
  } catch (e: any) {
    console.log(e);
    logToAxiom({ type: 'error', name: 'update-nsfw-levels', message: e.message });
    throw e;
  } finally {
    await rerateQueuedArticles();
  }

  // await dbWrite.jobQueue.deleteMany({
  //   where: {
  //     createdAt: { lt: now },
  //     type: JobQueueType.UpdateNsfwLevel,
  //     entityType: { not: EntityType.Collection },
  //   },
  // });
});

const updateNsfwLevelsCollectionsJob = createJob(
  'update-nsfw-levels-collections',
  '*/10 * * * *', // Reduced frequency to every 10 minutes
  async (e) => {
    try {
      // Process smaller batches more frequently to avoid timeouts
      const jobQueue = await dbRead.jobQueue.findMany({
        where: {
          type: JobQueueType.UpdateNsfwLevel,
          entityType: EntityType.Collection,
        },
        take: 2000,
        orderBy: { createdAt: 'asc' }, // Process oldest items first
      });

      if (!jobQueue.length) return;

      const collectionIds = jobQueue.map((x) => x.entityId);

      // Smaller batch size for more granular processing
      await Limiter({ batchSize: 20, limit: 3 }).process(collectionIds, async (batchIds) => {
        try {
          // Every id in the batch, not just the ones `updateCollectionsNsfwLevels`
          // returns — it returns only collections whose level actually moved
          // (`AND c."nsfwLevel" != c2."nsfwLevel"`), which removing an item rarely does.
          // The queue row is the signal that membership changed; the level change is a
          // rare side effect of it, and gating on it left documents stale.
          //
          // Ahead of the recompute, not after it: the recompute is two EXISTS
          // subqueries over five LEFT JOINs per collection and collections of ~191k
          // items exist, so it can time out — and a batch that fails deterministically
          // would otherwise never tell the index about any of its 20 collections. On
          // retry the duplicate costs nothing; the queue is a Redis set.
          await collectionsSearchIndex.queueUpdate(
            batchIds.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
          );

          await updateCollectionsNsfwLevels(batchIds);

          await dbWrite.jobQueue.deleteMany({
            where: {
              type: JobQueueType.UpdateNsfwLevel,
              entityType: EntityType.Collection,
              entityId: { in: batchIds },
            },
          });
        } catch (error: any) {
          logToAxiom({
            type: 'error',
            name: 'update-nsfw-levels-collections-batch',
            message: error.message,
            data: { batchIds, batchSize: batchIds.length },
          });
          // Continue processing other batches even if one fails
          console.error('Failed to update collection batch:', batchIds, error);
        }
      });
    } catch (error: any) {
      logToAxiom({
        type: 'error',
        name: 'update-nsfw-levels-collections',
        message: error.message,
      });
      throw error;
    }
  }
);

const batchSize = 1000;
const handleJobQueueCleanup = createJob('job-queue-cleanup', '*/1 * * * *', async (e) => {
  const jobQueue = await dbRead.jobQueue.findMany({
    where: { type: JobQueueType.CleanUp },
  });

  const jobQueueIds = reduceJobQueueToIds(jobQueue);
  const relatedEntities = await getNsfwLevelRelatedEntities(jobQueueIds);

  //handle cleanup
  const cleanupImages = () =>
    chunk(jobQueueIds.imageIds, batchSize).map((ids) => async () => {
      await dbWrite.imageConnection.deleteMany({ where: { imageId: { in: ids } } });
      await dbWrite.collectionItem.deleteMany({ where: { imageId: { in: ids } } });
      await bustContestCollectionItemsCache(ids);
    });
  const cleanupPosts = () =>
    chunk(jobQueueIds.postIds, batchSize).map((ids) => async () => {
      await dbWrite.collectionItem.deleteMany({ where: { postId: { in: ids } } });
    });
  const cleanupArticles = () =>
    chunk(jobQueueIds.articleIds, batchSize).map((ids) => async () => {
      await dbWrite.collectionItem.deleteMany({ where: { articleId: { in: ids } } });
    });
  const cleanupModels = () =>
    chunk(jobQueueIds.modelIds, batchSize).map((ids) => async () => {
      await dbWrite.collectionItem.deleteMany({ where: { modelId: { in: ids } } });
    });

  const tasks = [cleanupImages(), cleanupPosts(), cleanupArticles(), cleanupModels()].flat();
  await limitConcurrency(tasks, 5);

  await updateNsfwLevels(relatedEntities);
  // Every Image delete lands here through the image trigger; a deleted .com cover leaves its model's
  // text to be rated again.
  await rescanTextAfterCoverLoss(jobQueueIds.imageIds);

  // Only the rows read: the read is on the replica, so a row it has not yet received would be
  // deleted unprocessed.
  await deleteProcessedJobQueueItems(jobQueue, JobQueueType.CleanUp);
});

const handleJobQueueCleanIfEmpty = createJob(
  'job-queue-clean-if-empty',
  '0 */1 * * *',
  async () => {
    const cutoff = dayjs().subtract(1, 'day').toDate();
    const jobQueue = await dbRead.jobQueue.findMany({
      where: { type: JobQueueType.CleanIfEmpty, createdAt: { lt: cutoff } },
    });

    const jobQueueIds = reduceJobQueueToIds(jobQueue);

    //handle cleanup
    const cleanupPosts = () =>
      chunk(jobQueueIds.postIds, batchSize).map((ids) => async () => {
        if (!ids.length) return;
        // Delete posts that have no images, but preserve the empty anchor post of a published
        // version — deleting it cascades to auto-unpublishing the version (reason 'no-posts'),
        // stranding the creator. Keeping the shell lets them re-add showcase images. A storyline
        // chapter's post is kept for the same reason: deleting it leaves the chapter without content.
        await deletePostRows(kyselyOver(dbWrite), {
          ids,
          actor: { system: 'job-queue-clean-if-empty' },
          where: fromPrismaSql(Prisma.sql`
            NOT EXISTS (SELECT 1 FROM "Image" WHERE "postId" = "Post".id)
            AND NOT EXISTS (
              SELECT 1 FROM "ModelVersion" mv
              JOIN "Model" m ON m.id = mv."modelId"
              WHERE mv.id = "Post"."modelVersionId"
                AND "Post"."userId" = m."userId"
                AND mv.status = 'Published'::"ModelStatus"
            )
            AND NOT EXISTS (SELECT 1 FROM "StorylineChapter" sc WHERE sc."postId" = "Post".id)
            -- Text items are content: a post with them is not empty.
            AND NOT EXISTS (SELECT 1 FROM "PostText" t WHERE t."postId" = "Post".id)`),
          // A post its child-safety case keeps stays: a pending delete would take it unchecked, even
          // after its owner filled it again.
          queueKept: false,
        });
      });

    const tasks = [cleanupPosts()].flat();
    await limitConcurrency(tasks, 5);

    await dbWrite.jobQueue.deleteMany({
      where: { type: JobQueueType.CleanIfEmpty, createdAt: { lt: cutoff } },
    });
  }
);

export const jobQueueJobs = [
  updateNsfwLevelJob,
  handleJobQueueCleanup,
  handleJobQueueCleanIfEmpty,
  updateNsfwLevelsCollectionsJob,
];
