import { usageLimits } from '~/shared/constants/usage-limits';
import { credentialViews, isSessionOrFullUserKey } from '~/server/auth/full-user-credential';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import { dbWrite } from '~/server/db/client';
import { middleware, moderatorProcedure, protectedProcedure, router } from '~/server/trpc';
import { requestServableLevels } from '~/server/utils/browsing-level';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import * as z from 'zod';
import {
  addPostTagHandler,
  addResourceToPostImageHandler,
  createPostHandler,
  createPostWithImagesHandler,
  deletePostHandler,
  getPostContestCollectionDetailsHandler,
  getPostHandler,
  getPostResourceCoversHandler,
  getPostResourcesHandler,
  getPostsInfiniteHandler,
  getPostTagsHandler,
  removePostTagHandler,
  removeResourceFromPostImageHandler,
  reorderPostImagesHandler,
  updatePostCollectionTagIdHandler,
  updatePostHandler,
  updatePostImageHandler,
} from './../controllers/post.controller';
import { applyUserPreferences, rateLimit } from './../middleware.trpc';
import { getByIdSchema } from './../schema/base.schema';
import {
  addPostTagSchema,
  addResourceToPostImageInput,
  createPostWithImagesSchema,
  getPostTagsSchema,
  getImageMoveTargetsSchema,
  moveImagesToPostSchema,
  getScheduledPostsSchema,
  plannerPostIdSchema,
  plannerPublishNowSchema,
  getPostResourceCoversSchema,
  plannerRescheduleSchema,
  plannerShiftSchema,
  plannerUnscheduleSchema,
  postAddImageInput,
  postCreateSchema,
  POST_CREATE_RATE_LIMIT_KEY,
  postRateLimits,
  postsQuerySchema,
  postUpdateSchema,
  removePostTagSchema,
  removeResourceFromPostImageInput,
  reorderPostImagesSchema,
  scheduleBatchSchema,
  persistBatchMediaSchema,
  batchMediaStatusSchema,
  removeBatchMediaSchema,
  checkBatchDraftKeysSchema,
  updatePostCollectionTagIdInput,
  updatePostImageSchema,
  validateBatchScheduleSchema,
  setSongGenreSchema,
  addSongTagSchema,
  removeSongTagSchema,
  searchSongTagsSchema,
  songGenreOptionsSchema,
} from './../schema/post.schema';
import {
  addPostImage,
  addSongTag,
  getPostEditDetail,
  getSongGenreOptions,
  removeSongTag,
  setSongGenre,
  suggestSongTags,
} from './../services/post.service';
import { getImageMoveTargets, moveImagesToPost } from './../services/post-image-move.service';
import {
  getPlannerPostDetail,
  getScheduledPosts,
  reschedulePlannerPost,
  shiftPlannerPosts,
  unschedulePlannerPosts,
} from './../services/post-planner.service';
import {
  getBatchMediaStatus,
  persistBatchMedia,
  removeBatchMedia,
  scheduleBatch,
  validateBatchSchedule,
} from './../services/post-batch.service';
import { clientKeysToReupload } from '~/server/services/image-url-ownership';
import { guardedProcedure, isFlagProtected, publicProcedure, verifiedProcedure } from './../trpc';
import { enqueueJobs } from '~/server/services/job-queue.service';
import { clearPostTakedown, takeDownPost } from '~/server/services/post.service';
import { MANUAL_TAKEDOWN_KEY } from '@civitai/db-queries/post-takedown';
import { trackModActivity } from '~/server/services/moderator.service';
import { EntityType, JobQueueType } from '~/shared/utils/prisma/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type { PostUpdateInput } from '~/server/schema/post.schema';

const isOwnerOrModerator = middleware(async ({ ctx, next, input = {} }) => {
  if (!ctx.user) throw throwAuthorizationError();

  const { id } = input as { id: number };

  const userId = ctx.user.id;
  const isModerator = ctx?.user?.isModerator;
  if (!isModerator && !!id) {
    const ownerId = (await dbWrite.post.findUnique({ where: { id }, select: { userId: true } }))
      ?.userId;
    if (ownerId !== userId) throw throwAuthorizationError();
  }

  return next({
    ctx: {
      // infers the `user` as non-nullable
      user: ctx.user,
    },
  });
});

// TODO.hotfix: added this middleware to allow editing images and check if it's the owner
const isImageOwnerOrModerator = middleware(async ({ ctx, next, input = {} }) => {
  if (!ctx.user) throw throwAuthorizationError();

  const userId = ctx.user.id;
  const isModerator = ctx?.user?.isModerator;

  const { id: inputId } = input as { id: number | number[] | null };

  if (!isModerator && !!inputId) {
    const ids = !Array.isArray(inputId) ? [inputId] : inputId;
    const images = await dbWrite.image.findMany({
      where: { id: { in: ids } },
      select: { userId: true },
    });
    if (images.some((i) => i.userId !== userId)) throw throwAuthorizationError();
  }

  return next({
    ctx: {
      // infers the `user` as non-nullable
      user: ctx.user,
    },
  });
});

export const postRouter = router({
  getInfinite: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(postsQuerySchema)
    .use(applyUserPreferences)
    .query(getPostsInfiniteHandler),
  get: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(getPostHandler),
  getEdit: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(({ ctx, input }) =>
      getPostEditDetail({
        ...input,
        user: ctx.user,
        servableLevels: requestServableLevels(ctx),
        ownerSeesHeld: isSessionOrFullUserKey(ctx),
        asModerator: actsAsModerator(ctx),
      })
    ),
  create: guardedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(postCreateSchema)
    .use(rateLimit(postRateLimits, undefined, { sharedKey: POST_CREATE_RATE_LIMIT_KEY }))
    .mutation(createPostHandler),
  createWithImages: guardedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(createPostWithImagesSchema)
    .use(rateLimit(postRateLimits, undefined, { sharedKey: POST_CREATE_RATE_LIMIT_KEY }))
    .mutation(createPostWithImagesHandler),
  update: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(postUpdateSchema)
    .use(isOwnerOrModerator)
    // A publish that submits a drafted continuation counts against the submit quota. Every one
    // carries `expectedPrice`: without it the price check refuses the submission.
    .use(
      rateLimit(
        usageLimits('storylines.continuations'),
        (input: PostUpdateInput) => input.expectedPrice !== undefined
      )
    )
    .mutation(updatePostHandler),
  delete: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaDelete })
    .input(getByIdSchema)
    .use(isOwnerOrModerator)
    .mutation(deletePostHandler),
  addImage: guardedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(postAddImageInput)
    .mutation(({ ctx, input }) =>
      addPostImage({ ...input, user: ctx.user, asModerator: actsAsModerator(ctx) })
    ),
  updateImage: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(updatePostImageSchema)
    .use(isImageOwnerOrModerator)
    .mutation(updatePostImageHandler),
  // A song's genre and tags; the service checks the song and the caller again.
  setSongGenre: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(setSongGenreSchema)
    .use(isImageOwnerOrModerator)
    .mutation(({ ctx, input }) => setSongGenre({ ...input, user: ctx.user })),
  // Tags the song on first ask (an orchestrator call and its writes), so scoped like the writes.
  getSongGenreOptions: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(songGenreOptionsSchema)
    .use(isImageOwnerOrModerator)
    .query(({ ctx, input }) => getSongGenreOptions({ ...input, user: ctx.user })),
  searchSongTags: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(searchSongTagsSchema)
    .query(({ ctx, input }) => suggestSongTags({ ...input, user: ctx.user })),
  addSongTag: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(addSongTagSchema)
    .use(isImageOwnerOrModerator)
    .mutation(({ ctx, input }) => addSongTag({ ...input, user: ctx.user })),
  removeSongTag: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(removeSongTagSchema)
    .use(isImageOwnerOrModerator)
    .mutation(({ ctx, input }) => removeSongTag({ ...input, user: ctx.user })),
  addResourceToImage: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(addResourceToPostImageInput)
    .use(isImageOwnerOrModerator)
    .mutation(addResourceToPostImageHandler),
  removeResourceFromImage: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(removeResourceFromPostImageInput)
    .use(isImageOwnerOrModerator)
    .mutation(removeResourceFromPostImageHandler),
  reorderImages: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(reorderPostImagesSchema)
    .use(isOwnerOrModerator)
    .mutation(reorderPostImagesHandler),
  getImageMoveTargets: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getImageMoveTargetsSchema)
    .query(({ ctx, input }) =>
      getImageMoveTargets({ ...input, userId: ctx.user.id, asOwner: credentialViews(ctx).asOwner })
    ),
  moveImages: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(moveImagesToPostSchema)
    .mutation(({ ctx, input }) => moveImagesToPost({ ...input, userId: ctx.user.id })),
  getTags: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getPostTagsSchema)
    .use(applyUserPreferences)
    .query(getPostTagsHandler),
  addTag: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(addPostTagSchema)
    .use(isOwnerOrModerator)
    .mutation(addPostTagHandler),
  removeTag: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(removePostTagSchema)
    .use(isOwnerOrModerator)
    .mutation(removePostTagHandler),
  getResources: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(getPostResourcesHandler),
  getResourceCovers: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getPostResourceCoversSchema)
    .query(getPostResourceCoversHandler),
  getContestCollectionDetails: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(getPostContestCollectionDetailsHandler),
  updateCollectionTagId: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(updatePostCollectionTagIdInput)
    .use(isOwnerOrModerator)
    .mutation(updatePostCollectionTagIdHandler),
  getScheduled: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getScheduledPostsSchema)
    .use(isFlagProtected('postPlanner'))
    .query(({ ctx, input }) =>
      getScheduledPosts({
        ...input,
        user: ctx.user,
        servableLevels: requestServableLevels(ctx),
        asOwner: credentialViews(ctx).asOwner,
      })
    ),
  getPlannerDetail: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(plannerPostIdSchema)
    .use(isFlagProtected('postPlanner'))
    .query(({ ctx, input }) =>
      getPlannerPostDetail({
        ...input,
        user: ctx.user,
        servableLevels: requestServableLevels(ctx),
        ownerSeesHeld: isSessionOrFullUserKey(ctx),
        asModerator: actsAsModerator(ctx),
      })
    ),
  reschedule: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(plannerRescheduleSchema)
    .use(rateLimit(usageLimits('posts.planner')))
    .use(isFlagProtected('postPlanner'))
    .mutation(({ ctx, input }) =>
      reschedulePlannerPost({
        id: input.id,
        target: input.publishedAt,
        expectedScope: input.expectedScope,
        ctx,
      })
    ),
  publishNow: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(plannerPublishNowSchema)
    .use(rateLimit(usageLimits('posts.planner')))
    .use(isFlagProtected('postPlanner'))
    .mutation(({ ctx, input }) =>
      reschedulePlannerPost({
        id: input.id,
        target: 'now',
        expectedScope: input.expectedScope,
        ctx,
      })
    ),
  unschedule: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(plannerUnscheduleSchema)
    .use(rateLimit(usageLimits('posts.planner')))
    .use(isFlagProtected('postPlanner'))
    .mutation(({ ctx, input }) => unschedulePlannerPosts({ ...input, user: ctx.user })),
  shiftSchedule: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(plannerShiftSchema)
    .use(rateLimit(usageLimits('posts.planner')))
    .use(isFlagProtected('postPlanner'))
    .mutation(({ ctx, input }) => shiftPlannerPosts({ ...input, user: ctx.user })),
  validateBatchSchedule: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(validateBatchScheduleSchema)
    .use(isFlagProtected('batchPostScheduling'))
    .query(({ ctx, input }) => validateBatchSchedule({ input, user: ctx.user })),
  /** The keys of a restored batch draft that must be uploaded again; nothing else about them. */
  checkBatchDraftKeys: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(checkBatchDraftKeysSchema)
    .use(isFlagProtected('batchPostScheduling'))
    .use(rateLimit(usageLimits('posts.batch-draft-checks')))
    .mutation(async ({ ctx, input }) => ({
      reupload: await clientKeysToReupload({ keys: input.keys, userId: ctx.user.id }),
    })),
  scheduleBatch: guardedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(scheduleBatchSchema)
    .use(isFlagProtected('batchPostScheduling'))
    .use(rateLimit(usageLimits('posts.batch-schedules')))
    .mutation(({ ctx, input }) => scheduleBatch({ input, ctx })),
  takeDown: moderatorProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        brokeRule: z.boolean(),
        reason: z.string().trim().min(1).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { takenDown } = await takeDownPost({
        postId: input.id,
        key: MANUAL_TAKEDOWN_KEY,
        kind: input.brokeRule ? 'rules' : 'other',
        moderatorId: ctx.user.id,
        reason: input.reason,
      });
      if (!takenDown) throw throwNotFoundError();
      await trackModActivity(ctx.user.id, {
        entityType: 'post',
        activity: 'takedown',
        entityId: input.id,
        details: { reason: input.reason, brokeRule: String(input.brokeRule) },
      });
    }),
  clearTakedown: moderatorProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        keys: z.array(z.string().max(32)).min(1).max(20).default([MANUAL_TAKEDOWN_KEY]),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const result = await clearPostTakedown({
        postId: input.id,
        keys: input.keys,
        moderatorId: ctx.user.id,
      });
      if (result.cleared) return { stillDown: result.stillDown };
      throw throwBadRequestError(
        result.refused === 'standing-hold'
          ? "A hold's takedown can't be cleared here while the hold stands."
          : 'This post has no such takedown.'
      );
    }),
  persistBatchMedia: guardedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(persistBatchMediaSchema)
    .use(isFlagProtected('batchPostScheduling'))
    .use(rateLimit(usageLimits('posts.batch-uploads')))
    .mutation(({ ctx, input }) => persistBatchMedia({ input, user: ctx.user })),
  getBatchMediaStatus: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(batchMediaStatusSchema)
    .use(isFlagProtected('batchPostScheduling'))
    .use(rateLimit(usageLimits('posts.batch-scan-status')))
    .query(({ ctx, input }) => getBatchMediaStatus({ input, user: ctx.user })),
  removeBatchMedia: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaDelete })
    .input(removeBatchMediaSchema)
    .use(isFlagProtected('batchPostScheduling'))
    .use(rateLimit(usageLimits('posts.batch-upload-removals')))
    .mutation(({ ctx, input }) => removeBatchMedia({ input, user: ctx.user })),
  enqueueNsfwLevelUpdate: moderatorProcedure.input(getByIdSchema).mutation(({ input }) =>
    enqueueJobs([
      {
        entityId: input.id,
        entityType: EntityType.Post,
        type: JobQueueType.UpdateNsfwLevel,
      },
    ])
  ),
});
