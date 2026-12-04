import { deletePostRows } from '@civitai/db-queries/content-deletion';
import { kyselyOver } from '~/server/db/prisma-kysely';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import {
  validateBatchSchedule as validateBatchScheduleDates,
  type ScheduleIssue,
  type SchedulePerDay,
} from '@civitai/shared/post-scheduling';
import { createPostHandler, updatePostHandler } from '~/server/controllers/post.controller';
import type { ProtectedContext } from '~/server/createContext';
import { dbWrite } from '~/server/db/client';
import { withPostScheduleLock } from '~/server/services/post-schedule-lock';
import { logToAxiom } from '~/server/logging/client';
import { trpcSlowLogThresholdMs } from '~/server/logging/trpc-slow-log';
import { ModelStatus } from '~/shared/utils/prisma/enums';
import {
  redis,
  REDIS_KEYS,
  sysRedis,
  type RedisKeyTemplateCache,
  type RedisKeyTemplateSys,
} from '~/server/redis/client';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import { getDailyPostLimit } from '~/server/services/usage-limit-config.service';
import type { ScheduleBatchInput, ValidateBatchScheduleInput } from '~/server/schema/post.schema';
import { addImageTechniques, addImageTools, deleteImages } from '~/server/services/image.service';
import {
  canViewModelVersion,
  MODEL_VERSION_NOT_FOUND,
  modelVersionVisibilitySelect,
} from '~/server/services/model-version-visibility.service';
import {
  addPostImage,
  creditResourcesToImages,
  findCreditableModelVersion,
} from '~/server/services/post.service';
import { refreshHasReceivedReviews } from '~/server/redis/caches';
import {
  announceReviewsInBackground,
  unreleasedReviewIdsOfPosts,
} from '~/server/services/resourceReview.visibility';
import {
  handleLogError,
  throwBadRequestError,
  throwConflictError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import type { SessionUser } from '~/types/session';

export type BatchScheduleValidationResult = {
  ok: boolean;
  issues: ScheduleIssue[];
  dailyLimit: number;
  perDay: SchedulePerDay[];
};

export type ScheduleBatchResult = {
  /** In `posts` order. `alreadyCreated` marks a post an earlier attempt made; its `publishedAt` is
   *  the one that attempt set, whatever this request asked for. */
  created: { postId: number; publishedAt: string; alreadyCreated?: true }[];
  /** Index into `posts` of the one that failed; it was deleted, the ones before it stay. */
  failedAt?: number;
  message?: string;
};

const POST_FAILED_MESSAGE = 'Something went wrong while creating this post. Try again.';

// On dbWrite: a post the previous chunk created seconds ago must count against this one.
async function loadBatchScheduleContext(user: SessionUser, now: Date) {
  const startOfTodayUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  );
  const rows = await dbWrite.$queryRaw<{ publishedAt: Date }[]>`
    SELECT "publishedAt" FROM "Post" WHERE "userId" = ${user.id} AND "publishedAt" >= ${startOfTodayUtc}
  `;
  return {
    dailyLimit: await getDailyPostLimit(user),
    existingPublishedAts: rows.map((row) => row.publishedAt),
  };
}

export async function validateBatchSchedule({
  input,
  user,
}: {
  input: ValidateBatchScheduleInput;
  user: SessionUser;
}): Promise<BatchScheduleValidationResult> {
  const now = new Date();
  const { dailyLimit, existingPublishedAts } = await loadBatchScheduleContext(user, now);
  const { ok, issues, perDay } = validateBatchScheduleDates({
    now,
    publishedAts: input.publishedAts,
    existingPublishedAts,
    dailyLimit: user.isModerator ? Infinity : dailyLimit,
  });
  return { ok, issues, dailyLimit, perDay };
}

async function assertCanUseModelVersion(modelVersionId: number, user: SessionUser) {
  const version = await dbWrite.modelVersion.findUnique({
    where: { id: modelVersionId },
    select: modelVersionVisibilitySelect,
  });
  if (!version || !(await canViewModelVersion(version, user)))
    throw throwNotFoundError(MODEL_VERSION_NOT_FOUND);
  // Publishing or rescheduling a version moves every pending post on it to the release instant,
  // which would collapse a spread-out batch past the gap and the cap.
  if (version.model.status !== ModelStatus.Published)
    throw throwBadRequestError('This model is not published, so it cannot be promoted.');
  if (version.status !== ModelStatus.Published)
    throw throwBadRequestError('Publish this version before promoting it with a batch.');
}

/** Drops a half-made post and its image rows but keeps the uploaded files: the creator retries
 *  with the same upload keys, which `deletePost` would have removed from storage. */
async function discardFailedPost(postId: number) {
  const unreleasedReviewIds = await unreleasedReviewIdsOfPosts([postId]);
  const images = await dbWrite.image.findMany({ where: { postId }, select: { id: true } });
  const actor = { system: 'post-batch-rollback' };
  await deleteImages(
    images.map((image) => image.id),
    { actor, updatePosts: false, keepStoredFiles: true }
  );
  await deletePostRows(kyselyOver(dbWrite), { ids: [postId], actor });
  announceReviewsInBackground({
    reviewIds: unreleasedReviewIds,
    onReviews: (reviews) => refreshHasReceivedReviews(reviews),
  });
}

const IDEMPOTENCY_TTL_SECONDS = 60 * 60;
/** How long a created post is recognised when an attempt to create it is repeated. */
const RETRY_WINDOW_SECONDS = 6 * 60 * 60;

// On the cache client, so a marker can be evicted before RETRY_WINDOW_SECONDS, at any time. A retry
// then falls back to the first-upload match, which only finds a post still scheduled
// (publishedAt > now): if the post has already gone live, a retry with the same keys creates a
// duplicate post. That is the accepted cost of keeping this marker out of sysRedis.
const createdPostKey = (userId: number, clientKey: string): RedisKeyTemplateCache =>
  `${REDIS_KEYS.POST_BATCH.CREATED}:${userId}:${clientKey}`;

/**
 * The posts in `posts` that an earlier attempt already created, by index. A call can outlive the
 * client's wait and still finish here, so a retry has to get those posts back rather than be
 * checked against them: at the same instant they fail the gap rule.
 *
 * - `clientKey` recognises a retry of the same attempt; it is recorded once a post is complete.
 * - The first upload recognises a resubmit from the composer, which mints new keys. Upload keys
 *   are unique per upload, so that image on a still-scheduled post made within the window is this
 *   post. On a post that has gone live it is a deliberate reuse, which gets a new post.
 */
async function findAlreadyCreated(
  posts: ScheduleBatchInput['posts'],
  user: SessionUser,
  now: Date
): Promise<Map<number, { postId: number; publishedAt: Date }>> {
  const found = new Map<number, { postId: number; publishedAt: Date }>();

  // A cache that cannot answer counts as no marker: the first-upload match below still applies.
  const recorded = await Promise.all(
    posts.map(({ clientKey }) =>
      clientKey
        ? clusterCacheGuard.readOr(
            'post-batch.findAlreadyCreated',
            () => redis.get(createdPostKey(user.id, clientKey)),
            null
          )
        : null
    )
  );
  const keyedIds = new Map<number, number>();
  recorded.forEach((value, index) => {
    const postId = Number(value);
    if (value && Number.isInteger(postId) && postId > 0) keyedIds.set(index, postId);
  });
  if (keyedIds.size) {
    const rows = await dbWrite.post.findMany({
      where: { id: { in: [...keyedIds.values()] }, userId: user.id, publishedAt: { not: null } },
      select: { id: true, publishedAt: true },
    });
    for (const [index, postId] of keyedIds) {
      const row = rows.find((r) => r.id === postId);
      if (row?.publishedAt) found.set(index, { postId, publishedAt: row.publishedAt });
    }
  }

  const unmatched = posts.flatMap((post, index) => (found.has(index) ? [] : [index]));
  if (!unmatched.length) return found;
  const firstUrls = unmatched.map((index) => posts[index].images[0].url);
  const scheduled = await dbWrite.post.findMany({
    where: {
      userId: user.id,
      publishedAt: { gt: now },
      createdAt: { gte: new Date(now.getTime() - RETRY_WINDOW_SECONDS * 1000) },
      images: { some: { url: { in: firstUrls } } },
    },
    select: {
      id: true,
      publishedAt: true,
      images: { where: { url: { in: firstUrls } }, select: { url: true } },
    },
  });
  for (const index of unmatched) {
    const url = posts[index].images[0].url;
    const match = scheduled.find((post) => post.images.some((image) => image.url === url));
    if (match?.publishedAt) found.set(index, { postId: match.id, publishedAt: match.publishedAt });
  }
  return found;
}

/**
 * Every post either exists complete and scheduled or does not exist. Not a transaction:
 * `addPostImage` and the publish path do their own I/O (ingestion, caches, tracking), so a failed
 * post is deleted instead, as `createPostWithImagesHandler` does.
 */
async function runScheduleBatch({
  input,
  ctx,
  steps,
}: {
  input: ScheduleBatchInput;
  ctx: ProtectedContext;
  steps: BatchSteps;
}): Promise<ScheduleBatchResult> {
  const { user } = ctx;
  if (input.idempotencyKey) {
    const claimed = await sysRedis.set(
      `lock:post-batch:${user.id}:${input.idempotencyKey}` as RedisKeyTemplateSys,
      '1',
      { NX: true, EX: IDEMPOTENCY_TTL_SECONDS }
    );
    if (!claimed)
      throw throwConflictError('This batch was already submitted. Refresh your scheduled posts.');
  }
  const alreadyCreated = await timed(steps, 'lookupMs', () =>
    findAlreadyCreated(input.posts, user, new Date())
  );
  steps.alreadyCreated = alreadyCreated.size;
  const toCreate = input.posts.filter((_, index) => !alreadyCreated.has(index));
  // Checked once per call, not per post: every post is credited with the same versions.
  let resourceVersions: Awaited<ReturnType<typeof findCreditableModelVersion>>[] = [];
  if (toCreate.length)
    await timed(steps, 'validateMs', async () => {
      const validation = await validateBatchSchedule({
        input: { publishedAts: toCreate.map((post) => post.publishedAt) },
        user,
      });
      if (!validation.ok)
        throw throwBadRequestError(validation.issues.map((issue) => issue.message).join(' '));
      if (input.modelVersionId) await assertCanUseModelVersion(input.modelVersionId, user);
      resourceVersions = await Promise.all(
        input.resourceIds.map((id) => findCreditableModelVersion(id, user))
      );
    });

  const created: ScheduleBatchResult['created'] = [];
  for (const [postIndex, post] of input.posts.entries()) {
    const prior = alreadyCreated.get(postIndex);
    if (prior) {
      created.push({
        postId: prior.postId,
        publishedAt: prior.publishedAt.toISOString(),
        alreadyCreated: true,
      });
      continue;
    }
    let postId: number | undefined;
    try {
      const draft = await timed(steps, 'createPostMs', () =>
        createPostHandler({
          input: { modelVersionId: input.modelVersionId, title: post.title, tags: input.tags },
          ctx,
        })
      );
      postId = draft.id;

      const imageIds: number[] = [];
      for (const [index, image] of post.images.entries()) {
        const startedAt = performance.now();
        const attached = await addPostImage({ ...image, postId, index, user });
        const ms = performance.now() - startedAt;
        steps.images++;
        steps.addImageMs += ms;
        steps.addImageMaxMs = Math.max(steps.addImageMaxMs, ms);
        imageIds.push(attached.id);
      }
      // On-site generations already carry their resources and refuse hand-credited ones.
      if (resourceVersions.length)
        await timed(steps, 'resourcesMs', () =>
          creditResourcesToImages({
            imageIds,
            modelVersions: resourceVersions,
            user,
            skipOnSite: true,
          })
        );
      if (input.tools.length)
        await timed(steps, 'toolsMs', () =>
          addImageTools({
            data: imageIds.flatMap((imageId) => input.tools.map((toolId) => ({ imageId, toolId }))),
            user,
          })
        );
      if (input.techniques.length)
        await timed(steps, 'techniquesMs', () =>
          addImageTechniques({
            data: imageIds.flatMap((imageId) =>
              input.techniques.map((techniqueId) => ({ imageId, techniqueId }))
            ),
            user,
          })
        );

      const postIdToPublish = postId;
      await timed(steps, 'publishMs', () =>
        updatePostHandler({ input: { id: postIdToPublish, publishedAt: post.publishedAt }, ctx })
      );
      steps.created++;
      created.push({ postId, publishedAt: post.publishedAt.toISOString() });
      const { clientKey } = post;
      // Best-effort, under the same guard as the read: the guard logs a failure and this swallows it.
      if (clientKey)
        await clusterCacheGuard.writeBestEffort('post-batch.recordCreated', () =>
          redis.set(createdPostKey(user.id, clientKey), String(postId), {
            EX: RETRY_WINDOW_SECONDS,
          })
        );
    } catch (error) {
      steps.failed = true;
      if (postId !== undefined) await discardFailedPost(postId).catch(handleLogError);
      // Only a client error's text is the creator's business; anything else is logged with a
      // generic message, as the tRPC error formatter would do.
      const status = error instanceof TRPCError ? getHTTPStatusCodeFromError(error) : 500;
      if (status >= 500) handleLogError(error as Error);
      return {
        created,
        failedAt: postIndex,
        message: status < 500 && error instanceof TRPCError ? error.message : POST_FAILED_MESSAGE,
      };
    }
  }
  return { created };
}

/**
 * Where one call's time went, so a slow call can be read step by step. Durations (ms) and counts
 * only: no URLs, titles, prompts or other user content.
 */
type BatchSteps = {
  posts: number;
  created: number;
  alreadyCreated: number;
  images: number;
  failed: boolean;
  lockWaitMs: number;
  lookupMs: number;
  validateMs: number;
  createPostMs: number;
  addImageMs: number;
  addImageMaxMs: number;
  toolsMs: number;
  techniquesMs: number;
  resourcesMs: number;
  publishMs: number;
};
type TimedStep =
  | 'lookupMs'
  | 'validateMs'
  | 'createPostMs'
  | 'toolsMs'
  | 'techniquesMs'
  | 'resourcesMs'
  | 'publishMs';

async function timed<T>(steps: BatchSteps, step: TimedStep, run: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await run();
  } finally {
    steps[step] += performance.now() - startedAt;
  }
}

/** Logged beside `trpc-procedure-slow` for the same call, at the same threshold. */
function logSlowBatchSteps(steps: BatchSteps, durationMs: number, userId: number) {
  if (!(durationMs >= trpcSlowLogThresholdMs())) return;
  const round = (ms: number) => Math.round(ms);
  logToAxiom({
    name: 'post-schedule-batch-steps',
    type: 'info',
    userId,
    durationMs: round(durationMs),
    posts: steps.posts,
    created: steps.created,
    alreadyCreated: steps.alreadyCreated,
    images: steps.images,
    failed: steps.failed,
    lockWaitMs: round(steps.lockWaitMs),
    lookupMs: round(steps.lookupMs),
    validateMs: round(steps.validateMs),
    createPostMs: round(steps.createPostMs),
    addImageMs: round(steps.addImageMs),
    addImageMaxMs: round(steps.addImageMaxMs),
    toolsMs: round(steps.toolsMs),
    techniquesMs: round(steps.techniquesMs),
    publishMs: round(steps.publishMs),
    payload: { resourcesMs: round(steps.resourcesMs) },
  });
}

export async function scheduleBatch(args: {
  input: ScheduleBatchInput;
  ctx: ProtectedContext;
}): Promise<ScheduleBatchResult> {
  const startedAt = performance.now();
  const steps: BatchSteps = {
    posts: args.input.posts.length,
    created: 0,
    alreadyCreated: 0,
    images: 0,
    failed: false,
    lockWaitMs: 0,
    lookupMs: 0,
    validateMs: 0,
    createPostMs: 0,
    addImageMs: 0,
    addImageMaxMs: 0,
    toolsMs: 0,
    techniquesMs: 0,
    resourcesMs: 0,
    publishMs: 0,
  };
  try {
    return await withPostScheduleLock(args.ctx.user.id, () => {
      steps.lockWaitMs = performance.now() - startedAt;
      return runScheduleBatch({ ...args, steps });
    });
  } catch (error) {
    steps.failed = true;
    throw error;
  } finally {
    logSlowBatchSteps(steps, performance.now() - startedAt, args.ctx.user.id);
  }
}
