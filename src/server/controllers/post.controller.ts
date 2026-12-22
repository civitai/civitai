import { ownerViewerId } from '~/server/auth/full-user-credential';
import {
  CollectionSubmissionLimitError,
  withCollectionSubmissionLimits,
} from '~/server/services/collection-submission-limit';
import { getPostTextsForViewer } from '~/server/services/post-text.service';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import { assertPostVisibleToViewer } from '~/server/services/post-viewer-visibility.service';
import { postDetailReader } from '~/server/services/post-detail-visibility';
import { storylineReaderLevel } from '~/server/utils/storyline-reader-level';
import { TRPCError } from '@trpc/server';
import dayjs from '~/shared/utils/dayjs';
import { increaseDate } from '~/utils/date-helpers';
import { env } from '~/env/server';
import { POST_MINIMUM_SCHEDULE_MINUTES } from '~/server/common/constants';
import type { Context, ProtectedContext } from '~/server/createContext';
import { getDbWithoutLag } from '~/server/db/db-lag-helpers';
import { eventEngine } from '~/server/events';
import { firstDailyPostReward, imagePostedToModelReward } from '~/server/rewards';
import type { CollectionMetadataSchema } from '~/server/schema/collection.schema';
import type { VideoMetadata } from '~/server/schema/media.schema';
import type {
  AddResourceToPostImageInput,
  CreatePostWithImagesInput,
  GeneratedOutputRef,
  PostCreateInput,
  RemoveResourceFromPostImageInput,
  GetPostResourceCoversInput,
} from '~/server/schema/post.schema';
import {
  assertCanPayContestEntryFee,
  bulkSaveItems,
  getCollectionById,
  getUserCollectionPermissionsById,
  validateContestCollectionEntry,
} from '~/server/services/collection.service';
import { sendMessagesToCollaborators } from '~/server/services/entity-collaborator.service';
import { readPostAppChip } from '~/server/services/blocks/post-app-chip.service';
import {
  getRequestBrowsingLevel,
  requestServableLevels,
  resolveRequestBrowsingLevels,
  viewerBrowsingLevel,
  modelFaceReader,
} from '~/server/utils/browsing-level';
import { publishModel3D } from '~/server/services/model3d.service';
import { createPostOwnerCheck } from '~/server/services/image.service';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { updateEntityMetric } from '~/server/utils/metric-helpers';
import { domainSpendType } from '~/server/utils/buzz-helpers';
import { contentRestriction } from '~/server/common/content-restriction';
import {
  credentialViews,
  isSessionOrFullUserKey,
} from '~/server/services/oauth/enforce-token-scope';
import { updateVimeoVideo } from '~/server/vimeo/client';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import { DELETE_PROCESSING_MESSAGE } from '~/shared/constants/delete-after-review.constants';
import {
  CollectionItemStatus,
  CollectionMode,
  CollectionType,
  EntityType,
} from '~/shared/utils/prisma/enums';
import { closeAppealsDeletedByOwner } from '~/server/services/report.service';
import { isDefined } from '~/utils/type-guards';
import { dbRead, dbWrite } from '../db/client';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';
import { withServedResourceNames } from '~/shared/utils/model-sfw-face';
import { dbReadFallbackCounter } from '~/server/prom/client';
import { getGalleryPostIds, getHeldGalleryLevel } from '~/server/services/model.service';
import { Flags } from '~/shared/utils/flags';
import type { GetByIdInput } from './../schema/base.schema';
import type {
  AddPostTagInput,
  GetPostTagsInput,
  PostsQueryInput,
  PostUpdateInput,
  RemovePostTagInput,
  ReorderPostImagesInput,
  UpdatePostCollectionTagIdInput,
  UpdatePostImageInput,
} from './../schema/post.schema';
import {
  revertRefusedPublish,
  addPostImage,
  addPostTag,
  addResourceToPostImage,
  createPost,
  deletePost,
  getPostContestCollectionDetails,
  getPostResources,
  getPostResourceCovers,
  getPostsInfinite,
  getPostTags,
  removePostTag,
  removeResourceFromPostImage,
  reorderPostImages,
  updatePost,
  updatePostCollectionTagId,
  updatePostImage,
} from './../services/post.service';

export const getPostsInfiniteHandler = async ({
  input,
  ctx,
}: {
  input: PostsQueryInput;
  ctx: Context;
}) => {
  try {
    // A minor or SFW-only model's posts are served only at its gallery's held level, and a
    // taken-down model's only to its owner, except to moderators, who must see what they may need
    // to remove.
    const selector = { ...input, postIds: input.ids };
    const views = credentialViews(ctx);
    const moderator = views.asModerator;
    const ownerId = ownerViewerId(ctx.user?.id, views.asOwner);
    const [heldLevel, gallery] = moderator
      ? [undefined, { postIds: input.ids }]
      : await Promise.all([getHeldGalleryLevel(selector), getGalleryPostIds(selector, ownerId)]);
    if (!gallery) return { items: [], nextCursor: undefined };
    input = { ...input, ids: gallery.postIds ?? undefined };
    if (heldLevel !== undefined) {
      const browsingLevel = Flags.intersection(input.browsingLevel, heldLevel);
      // An empty intersection is an empty page; passed on, the feed would read 0 as the public level.
      if (!browsingLevel) return { items: [], nextCursor: undefined };
      input = { ...input, browsingLevel };
    }
    return await getPostsInfinite({
      ...input,
      user: ctx.user,
      ...views,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

async function assertCanPostToCollection(collectionId: number, ctx: ProtectedContext) {
  const permissions = await getUserCollectionPermissionsById({
    id: collectionId,
    userId: ctx.user.id,
    isModerator: ctx.user.isModerator,
  });
  if (!permissions.write && !permissions.writeReview)
    throw throwAuthorizationError('You cannot post to this collection');
}

export const createPostHandler = async ({
  input,
  ctx,
}: {
  input: PostCreateInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { ip } = ctx;
    const today = new Date();
    // The storyline router's flag, for the one storyline write that goes through posts.
    if ((input.storylineId || input.parentChapterId) && !ctx.features.storylines)
      throw new TRPCError({ code: 'FORBIDDEN' });

    if (input.collectionId != null) await assertCanPostToCollection(input.collectionId, ctx);

    const post = await createPost({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    });
    const isPublished = !!post.publishedAt;
    const minimumScheduleTime = increaseDate(today, POST_MINIMUM_SCHEDULE_MINUTES, 'minutes');
    const isScheduled = isPublished && dayjs(post.publishedAt).isAfter(minimumScheduleTime); // Publishing more than minimum schedule time in the future
    const tags = post.tags.map((x) => x.name);
    if (isScheduled) tags.push('scheduled');

    await ctx.track.post({
      type: 'Create',
      nsfw: !getIsSafeBrowsingLevel(post.nsfwLevel),
      postId: post.id,
      tags,
    });

    if (isPublished && !isScheduled) {
      await firstDailyPostReward.apply({ postId: post.id, posterId: post.user.id }, { ip });

      await ctx.track.post({
        type: 'Publish',
        nsfw: !getIsSafeBrowsingLevel(post.nsfwLevel),
        postId: post.id,
        tags,
      });
      await eventEngine.processEngagement({
        userId: post.user.id,
        type: 'published',
        entityType: 'post',
        entityId: post.id,
      });
    }

    return post;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

/**
 * The router's image input, plus what only a server caller may set: the schema has none of these,
 * so a client value never reaches here. See `addPostImage`.
 */
type PostWithImagesImage = CreatePostWithImagesInput['images'][number] & {
  generationWorkflowId?: string;
  generatedOutput?: GeneratedOutputRef;
  serverMintedUrl?: boolean;
  songSource?: 'radio-import';
};

/**
 * Composite create-with-images handler for headless/agent (MCP) use.
 *
 * Creates the post, attaches each image in order, and optionally publishes —
 * all server-side — to eliminate the multi-round-trip + orphan-draft window the
 * MCP previously handled client-side. Reuses the existing createPost / addPostImage
 * services and the full updatePostHandler publish path (rewards, tracking,
 * collection items, contest validation) for the publish step.
 *
 * No single DB transaction is feasible here: createPost, addPostImage (which
 * triggers image ingestion + cache busting), and the publish path each manage
 * their own writes/side-effects. Instead we do best-effort sequential work and,
 * on any failure before returning, DELETE the created post so no orphan draft
 * remains.
 */
export const createPostWithImagesHandler = async ({
  input,
  ctx,
}: {
  input: Omit<CreatePostWithImagesInput, 'images'> & { images: PostWithImagesImage[] };
  ctx: ProtectedContext;
}) => {
  const { images, publish, collectionId, ...createInput } = input;

  // 1) Create the draft post (reuses createPostHandler for tracking + rewards
  //    on the no-image publish path; we publish separately below once images
  //    exist, so we always create as a draft here).
  const post = await createPostHandler({
    input: { ...createInput, collectionId },
    ctx,
  });

  try {
    // 2) Attach each image in order.
    const sortedImages = [...images].sort((a, b) => a.index - b.index);
    const attachedImageIds: number[] = [];
    // createImage's own primary-DB post-owner check runs once per request per post;
    // addPostImage keeps its existing per-image check.
    const assertPostOwnedBy = createPostOwnerCheck();
    for (const image of sortedImages) {
      const attached = await addPostImage({
        ...image,
        postId: post.id,
        user: ctx.user,
        assertPostOwnedBy,
      });
      attachedImageIds.push(attached.id);
    }

    // 3) Optionally publish. Route through updatePostHandler so the full publish
    //    path runs (rewards, tracking, collaborator messages, collection items,
    //    contest validation). updatePostHandler returns void.
    if (publish) {
      await updatePostHandler({
        input: { id: post.id, publishedAt: new Date(), collectionId },
        ctx,
      });
    }

    // Re-select the post's current persisted state so the response reflects
    // mutations that happen after the initial create: nsfwLevel is recomputed
    // once images are attached, and publish can adjust collectionId/publishedAt.
    // Returning the stale create-time `post` object would be inconsistent w/ DB.
    const current = await dbWrite.post.findUnique({
      where: { id: post.id },
      select: {
        title: true,
        detail: true,
        modelVersionId: true,
        collectionId: true,
        publishedAt: true,
        nsfwLevel: true,
      },
    });

    return {
      id: post.id,
      title: current?.title ?? post.title,
      detail: current?.detail ?? post.detail,
      modelVersionId: current?.modelVersionId ?? post.modelVersionId,
      collectionId: current?.collectionId ?? post.collectionId,
      publishedAt: current?.publishedAt ?? null,
      imageIds: attachedImageIds,
      nsfwLevel: current?.nsfwLevel ?? post.nsfwLevel,
    };
  } catch (error) {
    // Roll back the orphan draft so no empty/partial post lingers.
    await deletePost({
      id: post.id,
      isModerator: ctx.user.isModerator,
      actor: ctx.user,
    }).catch(handleLogError);
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const updatePostHandler = async ({
  input: { collectionTagId, expectedPrice, ...input },
  ctx,
}: {
  input: PostUpdateInput;
  ctx: ProtectedContext;
}) => {
  try {
    const db = await getDbWithoutLag('post', input.id);
    const post = await db.post.findFirst({
      where: { id: input.id },
      select: {
        publishedAt: true,
        collectionId: true,
        id: true,
        nsfwLevel: true,
        title: true,
        detail: true,
      },
    });

    // Throw error if trying to reschedule a post that is already published
    const today = new Date();
    if (input.publishedAt && post?.publishedAt && dayjs(post.publishedAt).isBefore(today)) {
      throw throwBadRequestError('You cannot reschedule a post that is already published');
    }

    const minimumScheduleTime = increaseDate(today, POST_MINIMUM_SCHEDULE_MINUTES, 'minutes');

    // Handle publishedAt adjustment: if the client-sent date is in the past or
    // before the minimum schedule time, publish immediately. This tolerates
    // client clock drift and network latency on normal "Publish" clicks. The
    // check above already blocks modifying an already-published post's date.
    if (input.publishedAt && dayjs(input.publishedAt).isBefore(minimumScheduleTime)) {
      input.publishedAt = today;
    }

    if (
      input.publishedAt &&
      !post?.publishedAt &&
      post?.collectionId &&
      dayjs(input.publishedAt).isAfter(minimumScheduleTime)
    ) {
      // Force be published right away.
      input.publishedAt = today;
    }

    // Pointing a post at a collection needs the same access as posting to it; clearing it doesn't.
    if (post && input.collectionId != null && input.collectionId !== post.collectionId)
      await assertCanPostToCollection(input.collectionId, ctx);

    // Publishing enters the post into its collection, whether this request names it or the post
    // already has it.
    const publishCollectionId =
      input.collectionId !== undefined ? input.collectionId : post?.collectionId;
    if (post && input.publishedAt && publishCollectionId) {
      // Confirm & Validate in the case of a contest collection
      // That a submission can be made. We only do this as the user publishes
      // Because images are ready only at this point.

      // Check if user has access to the collection
      const permissions = await getUserCollectionPermissionsById({
        id: publishCollectionId,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
      });

      if (!permissions.write && !permissions.writeReview) {
        throw throwAuthorizationError('You cannot post to this collection');
      }

      const collection = await getCollectionById({
        input: { id: publishCollectionId },
      });

      if (collection.type !== CollectionType.Post && collection.type !== CollectionType.Image) {
        throw throwBadRequestError(
          'The collection you are trying to select is not a post or image collection'
        );
      }

      if (
        collection.tags.length > 0 &&
        !collectionTagId &&
        !collection.metadata?.disableTagRequired
      ) {
        throw throwBadRequestError('You must select an entry category for this collection');
      }

      if (collection.metadata.entriesRequireTitle && !post.title) {
        throw throwBadRequestError('Your entry must have a title to be submitted');
      }

      if (collection.metadata.entriesRequireTools) {
        // Check all images within this post has tools:
        const exists = await dbRead.image.findFirst({
          where: {
            postId: input.id,
            tools: { none: {} },
          },
          select: { id: true },
        });

        if (exists) throw throwBadRequestError('All images must have tools to be submitted');
      }

      const isContest = collection.mode === CollectionMode.Contest;
      const isCapped = !isContest && !!collection.metadata?.maxItemsPerUser;
      const postIds = collection.type === CollectionType.Post ? [input.id] : [];
      const images =
        (isContest || isCapped) && collection.type === CollectionType.Image
          ? await dbWrite.image.findMany({
              where: { postId: post.id },
              select: { id: true },
            })
          : [];

      if (isCapped) {
        // Refuses a member already at the cap before the publish spends Buzz or writes a storyline
        // chapter. Writes nothing; the entry save after the publish still decides a race for the
        // last slot, and its take-back restores only the post.
        await withCollectionSubmissionLimits(
          {
            collections: [collection],
            items: [
              ...postIds.map((postId) => ({ postId })),
              ...images.map(({ id: imageId }) => ({ imageId })),
            ].map((entity) => ({
              ...entity,
              collectionId: collection.id,
              addedById: ctx.user.id,
              status: CollectionItemStatus.REVIEW,
            })),
            userId: ctx.user.id,
            isModerator: ctx.user.isModerator,
          },
          async () => undefined
        );
      }

      if (isContest) {
        await validateContestCollectionEntry({
          metadata: collection.metadata as CollectionMetadataSchema,
          collectionId: collection.id,
          userId: ctx.user.id,
          isModerator: ctx.user.isModerator,
          canAccessUserChallenges: ctx.features.userChallenges,
          impersonatedBy: ctx.impersonatedBy,
          postIds,
          imageIds: images.map((i) => i.id),
          // The entry save after the publish charges the fee once its entries are written, so a
          // publish that fails or writes no entry charges nothing.
          deferEntryFeeCharge: true,
        });

        // A contributor's continuation is charged inside updatePost, and the take-back below
        // restores only the post, so a member who cannot pay the fee is refused before it.
        const readsStoryline =
          ctx.features.storylines && isSessionOrFullUserKey(ctx) && images.length > 0;
        const storylineLink =
          readsStoryline &&
          // primary: the draft's link as the publish below will read it.
          (await dbWrite.storylinePendingChapter.findUnique({
            where: { postId: input.id },
            select: {
              userId: true,
              parentChapterId: true,
              storyline: { select: { userId: true } },
            },
          }));
        if (
          storylineLink &&
          storylineLink.parentChapterId != null &&
          storylineLink.userId === ctx.user.id &&
          storylineLink.userId !== storylineLink.storyline.userId
        ) {
          await assertCanPayContestEntryFee({
            collectionId: collection.id,
            userId: ctx.user.id,
            imageIds: images.map((i) => i.id),
            // createStorylinePlacement charges only this price; any other refuses unspent.
            spentFirst: { amount: expectedPrice ?? 0, spendType: domainSpendType(ctx.features) },
          });
        }
      }
    }

    const updatedPost = await updatePost({
      ...input,
      user: ctx.user,
      // `placement.submitStorylineContinuation`'s procedure guards, for the continuation a
      // storyline draft submits as it is published (its rate limit is on `post.update` itself).
      // An owner's draft is held to the owner's own standing in the service.
      storyline: ctx.features.storylines
        ? {
            expectedPrice,
            spendType: domainSpendType(ctx.features),
            submitRefusal: contentRestriction(ctx.user),
            // `post.update` asks a token only for MediaWrite, and a continuation spends Buzz.
            canSpend: isSessionOrFullUserKey(ctx),
          }
        : undefined,
    });
    const collection = updatedPost.collectionId
      ? await getCollectionById({
          input: { id: updatedPost.collectionId },
        })
      : undefined;

    const entryLanded = async ({
      collectionId,
      imageIds = [],
      postIds = [],
    }: Parameters<typeof bulkSaveItems>[0]['input']) =>
      // primary: read-your-write of the entry save that just failed, deciding the take-back.
      !!(await dbWrite.collectionItem.findFirst({
        where: {
          collectionId,
          OR: [{ imageId: { in: imageIds } }, { postId: { in: postIds } }],
        },
        select: { id: true },
      }));
    const saveCollectionEntry = async (args: Parameters<typeof bulkSaveItems>[0]) => {
      try {
        return await bulkSaveItems(args);
      } catch (error) {
        // A contest entry's fee is charged in the save, after the publish, so a save that refuses
        // it (no Buzz, or a charge that threw) takes the publish back, as the cap refusal does,
        // unless a paid entry survived: a post hidden under a paid entry is worse than a partial
        // entry. An unreadable outcome keeps the post as it is.
        if (
          error instanceof CollectionSubmissionLimitError ||
          (collection?.mode === CollectionMode.Contest &&
            !(await entryLanded(args.input).catch(() => true)))
        ) {
          await revertRefusedPublish({
            id: updatedPost.id,
            publishedAt: post?.publishedAt ?? null,
            stamps:
              'clearedUnpublishStamps' in updatedPost ? updatedPost.clearedUnpublishStamps : {},
          });
        }
        throw error;
      }
    };

    const wasPublished = !post?.publishedAt && updatedPost.publishedAt;
    if (wasPublished) {
      const postTags = await db.postTag.findMany({
        where: { postId: updatedPost.id },
        select: { tagName: true },
      });

      const minimumScheduleTimeForPublish = increaseDate(
        new Date(),
        POST_MINIMUM_SCHEDULE_MINUTES,
        'minutes'
      );
      const isScheduled = dayjs(updatedPost.publishedAt).isAfter(minimumScheduleTimeForPublish); // Publishing more than minimum schedule time in the future
      const tags = postTags.map((x) => x.tagName);

      // Technically, collectionPosts cannot be scheduled.
      if (!!updatedPost?.collectionId && collection) {
        // Create the relevant collectionItem:
        const permissions = await getUserCollectionPermissionsById({
          id: updatedPost.collectionId,
          userId: ctx.user.id,
          isModerator: ctx.user.isModerator,
        });
        if (!permissions.write && !permissions.writeReview)
          throw throwAuthorizationError('You cannot post to this collection');

        if (collection.type === CollectionType.Post) {
          await saveCollectionEntry({
            input: {
              collectionId: updatedPost.collectionId,
              postIds: [updatedPost.id],
              userId: ctx.user.id,
              tagId: collectionTagId,
              isModerator: ctx.user.isModerator,
              canAccessUserChallenges: ctx.features.userChallenges,
              impersonatedBy: ctx.impersonatedBy,
              ownerView: credentialViews(ctx).asOwner,
            },
            permissions,
          });
        } else if (collection.type === CollectionType.Image) {
          // get all images with this postId. We're using DB write in case there's some lag.
          const images = await dbWrite.image.findMany({
            where: {
              postId: updatedPost.id,
            },
            select: {
              id: true,
            },
          });

          if (!images.length) {
            throw throwBadRequestError('No images found for this post');
          }

          const resp = await saveCollectionEntry({
            input: {
              collectionId: updatedPost.collectionId,
              imageIds: images.map((i) => i.id),
              userId: ctx.user.id,
              tagId: collectionTagId,
              isModerator: ctx.user.isModerator,
              csamReview: !!ctx.features?.csamReports,
              canAccessUserChallenges: ctx.features.userChallenges,
              impersonatedBy: ctx.impersonatedBy,
              canUseMusic: ctx.features.music,
              ownerView: credentialViews(ctx).asOwner,
            },
            permissions,
          });

          for (const imgId of resp.imageIds) {
            await updateEntityMetric({
              ctx,
              entityType: 'Image',
              entityId: imgId,
              metricType: 'Collection',
              amount: 1,
            });
          }
        }
      }

      if (!isScheduled) {
        await sendMessagesToCollaborators({
          entityId: updatedPost.id,
          entityType: EntityType.Post,
          userId: ctx.user.id,
        });
      }

      if (isScheduled) tags.push('scheduled');

      await ctx.track.post({
        type: 'Publish',
        nsfw: !getIsSafeBrowsingLevel(updatedPost.nsfwLevel),
        postId: updatedPost.id,
        tags,
      });

      // Give reward to owner of modelVersion
      if (updatedPost.modelVersionId) {
        const modelVersion = await dbRead.modelVersion.findUnique({
          where: { id: updatedPost.modelVersionId },
        });

        await imagePostedToModelReward.apply(
          {
            modelId: modelVersion?.modelId,
            modelVersionId: updatedPost.modelVersionId,
            posterId: updatedPost.userId,
          },
          { ip: ctx.ip }
        );
      }

      // If the post is linked to a Model3D draft (queue-card "Post from
      // Generation" flow), flip that draft to Published in lockstep. We
      // swallow errors so a model3d-side hiccup doesn't block the post
      // publish — publishModel3D is idempotent and we'll surface failures
      // separately if it becomes a real problem.
      if (updatedPost.model3dId) {
        try {
          await publishModel3D({
            input: { id: updatedPost.model3dId },
            user: ctx.user,
          });
        } catch (error) {
          // Non-fatal: log via the standard tRPC error path but don't throw.
          // The post is already published; the user can retry from the
          // Model3D detail page if the draft is stuck.
          // eslint-disable-next-line no-console
          console.error('Failed to publish linked Model3D', {
            postId: updatedPost.id,
            model3dId: updatedPost.model3dId,
            error,
          });
        }
      }

      if (!isScheduled) {
        // Scheduled posts are rewarded by process-scheduled-publishing when they
        // actually go live. Granting here would spend the daily cap on the day the
        // post was scheduled and leave the publish day unrewarded.
        await firstDailyPostReward.apply(
          {
            postId: updatedPost.id,
            posterId: updatedPost.userId,
          },
          { ip: ctx.ip }
        );

        await eventEngine.processEngagement({
          userId: updatedPost.userId,
          type: 'published',
          entityType: 'post',
          entityId: updatedPost.id,
        });
      }
    }

    if (
      post?.collectionId &&
      collection?.metadata?.vimeoSupportEnabled &&
      (post.title !== updatedPost.title || post.detail !== updatedPost.detail) &&
      // We need title for Vimeo. This is required.
      !!updatedPost.title &&
      // We need the access token to update the video.
      env.VIMEO_ACCESS_TOKEN
    ) {
      // UPDATE VIMEO ITEMS IF EXISTS:
      const images = await dbWrite.image.findMany({
        where: {
          postId: updatedPost.id,
        },
        select: {
          id: true,
          metadata: true,
        },
      });

      const vimeoVideoIds = images
        .map((i) => (i.metadata as VideoMetadata).vimeoVideoId)
        .filter(isDefined);

      if (vimeoVideoIds.length) {
        await Promise.all(
          vimeoVideoIds.map(async (vimeoVideoId) => {
            try {
              await updateVimeoVideo({
                videoId: vimeoVideoId,
                title: updatedPost.title as string,
                description: updatedPost.detail,
                accessToken: env.VIMEO_ACCESS_TOKEN as string,
              });
            } catch (error) {
              // Do nothing atm. We just ignore the error.
            }
          })
        );
      }
    }

    if ('storyline' in updatedPost) return { storyline: updatedPost.storyline };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const getPostHandler = async ({ input, ctx }: { input: GetByIdInput; ctx: Context }) => {
  try {
    const views = credentialViews(ctx);
    const post = await assertPostVisibleToViewer({ ...input, user: ctx.user, views });

    // "Published with <app>" chip. Resolved HERE rather than inside
    // `getPostDetail` for two reasons: this is the single tRPC read the post
    // page actually renders from, and the chip needs the REQUEST's viewer and
    // host to resolve a store-visibility scope and a maturity gate — both
    // request-scoped concerns, like the block check above. `getPostDetail` has
    // two other callers (the page's SSR gating read, which throws its result
    // away, and `getPostEditDetail`) that would each pay for a resolution
    // nothing renders.
    //
    // 🔴 AFTER the authorisation above, never before, and keyed on `post.id` —
    // the id of the row that was actually RETURNED — never on `input.id`. The
    // resolver takes the post as already-admitted for this viewer and does not
    // re-derive its visibility, so handing it an unvetted id would disclose
    // whether that post was app-published. The chip READ is fail-open (`null` on any
    // error inside `readPostAppChip`), so a failed read cannot take the post page down.
    // Its `viewerBrowsingLevel` argument is computed HERE, outside that try: it is a pure
    // read of `ctx.features` and `ctx.user`, and a throw from it would fail this handler.
    //
    // `host` drives the store's maturity gate and is fail-closed on absence: a
    // missing host refuses a mature app, i.e. under-links rather than over-links.
    const publishedWithApp = await readPostAppChip({
      postId: post.id,
      user: ctx.user,
      host: ctx.req?.headers?.host ?? '',
      // The chip icon follows the store's listing-media rule, which on a red-capable host
      // admits the viewer's opted-in levels on top of the non-red ceiling.
      viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
    });

    // Storyline text items, after the post's own visibility above.
    const texts = ctx.features.storylineText
      ? await getPostTextsForViewer({
          postId: post.id,
          browsingLevel: storylineReaderLevel(ctx, undefined),
          seesAll:
            !!ctx.user && ((views.asOwner && ctx.user.id === post.user.id) || views.asModerator),
        })
      : [];

    return { ...post, publishedWithApp, texts };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

// export type PostEditDetail = AsyncReturnType<typeof getPostEditHandler>;
// export type PostEditImage = PostEditDetail['images'][0] & { previewUrl?: string };
// export const getPostEditHandler = async ({ input, ctx }: { input: GetByIdInput; ctx: Context }) => {
//   try {
//     const post = await getPostEditDetail(input);
//     if (!post) throw throwNotFoundError();
//     const isOwnerOrModerator = post.userId === ctx.user?.id || ctx.user?.isModerator;
//     if (!isOwnerOrModerator) throw throwAuthorizationError();
//     return post;
//   } catch (error) {
//     if (error instanceof TRPCError) throw error;
//     else throw throwDbError(error);
//   }
// };

export const deletePostHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    const result = await deletePost({
      ...input,
      actor: ctx.user,
      viewerIsModerator: ctx.user.isModerator,
    });
    if (result && 'id' in result) {
      // The deleter, not the content's owner: a moderator delete must not close the owner's appeal.
      await closeAppealsDeletedByOwner({
        entityType: EntityType.Image,
        entityIds: result.deletedImageIds,
        ownerId: ctx.user.id,
      });
      await ctx.track.post({
        type: 'Delete',
        nsfw: !getIsSafeBrowsingLevel(result.nsfwLevel),
        postId: result.id,
        tags: [],
      });
    }

    // A member's own delete answers the same whether it went or any hold kept it, a review they can
    // see included: that one lasts until the report is sent, so telling it apart would say when.
    if (!ctx.user.isModerator) return { deleteNotice: DELETE_PROCESSING_MESSAGE };
    return result;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

// #region [post images]
export const updatePostImageHandler = async ({
  input,
  ctx,
}: {
  input: UpdatePostImageInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await updatePostImage({ ...input }, { asModerator: actsAsModerator(ctx) });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const addResourceToPostImageHandler = async ({
  input,
  ctx,
}: {
  input: AddResourceToPostImageInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await addResourceToPostImage({ ...input, user: ctx.user });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const removeResourceFromPostImageHandler = async ({
  input,
  ctx,
}: {
  input: RemoveResourceFromPostImageInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await removeResourceFromPostImage({
      ...input,
      userId: ctx.user.id,
      isModerator: !!ctx.user.isModerator,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const reorderPostImagesHandler = async ({
  input,
  ctx,
}: {
  input: ReorderPostImagesInput;
  ctx: ProtectedContext;
}) => {
  // Text items move only with their flag; without it a reorder moves images alone.
  if (input.items && !ctx.features.storylineText) throw throwAuthorizationError();
  try {
    return await reorderPostImages({
      ...input,
      user: ctx.user,
      servableLevels: requestServableLevels(ctx),
      ownerSeesHeld: isSessionOrFullUserKey(ctx),
      asModerator: actsAsModerator(ctx),
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};
// #endregion

// #region [post tags]
export const getPostTagsHandler = async ({ input }: { input: GetPostTagsInput }) => {
  try {
    return await getPostTags({ ...input });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const addPostTagHandler = async ({
  input,
  ctx,
}: {
  input: AddPostTagInput;
  ctx: ProtectedContext;
}) => {
  try {
    const result = await addPostTag({ ...input });
    const postFindArgs = {
      where: {
        id: input.id,
      },
      select: {
        nsfw: true,
        tags: {
          select: {
            tag: {
              select: {
                name: true,
              },
            },
          },
        },
      },
    } as const;
    const post = await dbRead.post.findFirstOrThrow(postFindArgs).catch(() => {
      dbReadFallbackCounter.inc({ entity: 'post', caller: 'addPostTagHandler' });
      return dbWrite.post.findFirstOrThrow(postFindArgs);
    });
    await ctx.track.post({
      type: 'Tags',
      postId: input.id,
      nsfw: post.nsfw,
      tags: post.tags.map((x) => x.tag.name),
    });
    return result;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const removePostTagHandler = async ({
  input,
}: {
  input: RemovePostTagInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await removePostTag({ ...input });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};
// #endregion

// #region [post resources]
export const getPostResourcesHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  try {
    const views = credentialViews(ctx);
    await assertPostVisibleToViewer({ ...input, user: ctx.user, views });
    // The same reader the assert used: a narrow-scope key gets no owner or moderator rows.
    const reader = postDetailReader(ctx.user, views);
    const resources = await getPostResources({
      ...input,
      userId: reader?.id,
      isModerator: reader?.isModerator,
    });

    const rows = resources.filter((x) => x.name !== 'vae');
    const modelIds = [...new Set(rows.map((x) => x.modelId).filter(isDefined))];
    const models = modelIds.length
      ? await dbRead.model.findMany({
          where: { id: { in: modelIds } },
          select: { id: true, userId: true },
        })
      : [];
    const ownerByModelId = new Map(models.map((m) => [m.id, m.userId]));
    const { site, showSfwFace } = modelFaceReader(ctx);
    const served = await getServedModelNames(modelIds, site, showSfwFace);
    return withServedResourceNames(rows, served).map((x) => ({
      ...x,
      modelUserId: x.modelId != null ? ownerByModelId.get(x.modelId) ?? null : null,
    }));
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const getPostResourceCoversHandler = async ({
  input,
  ctx,
}: {
  input: GetPostResourceCoversInput;
  ctx: ProtectedContext;
}) => {
  try {
    // The level comes from the client: without this clamp it could ask for covers above its domain's cap.
    const levels = { browsingLevel: input.browsingLevel };
    resolveRequestBrowsingLevels(levels, ctx);
    return await getPostResourceCovers({
      id: input.id,
      user: ctx.user,
      browsingLevel: viewerBrowsingLevel(ctx, levels.browsingLevel ?? input.browsingLevel),
      asOwner: credentialViews(ctx).asOwner,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};
// #endregion

// #region [post for collections]
export const getPostContestCollectionDetailsHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  try {
    const views = credentialViews(ctx);
    const visible = await assertPostVisibleToViewer({ ...input, user: ctx.user, views }).catch(
      (e) => {
        if (e instanceof TRPCError && e.code === 'NOT_FOUND') return null;
        throw e;
      }
    );
    if (!visible) return { collection: null, permissions: null, items: [] };

    return await getPostContestCollectionDetails({
      ...input,
      userId: ctx.user?.id,
      isModerator: views.asModerator,
      ownerView: views.asOwner,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const updatePostCollectionTagIdHandler = async ({
  input,
  ctx,
}: {
  input: UpdatePostCollectionTagIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await updatePostCollectionTagId({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};
// #endregion
