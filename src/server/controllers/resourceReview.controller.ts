import type { Context, ProtectedContext } from '~/server/createContext';
import { getInfiniteImagesHandler } from '~/server/controllers/image.controller';
import { getInfiniteImagesSchema } from '~/server/schema/image.schema';
import { getRequestBrowsingLevel } from '~/server/utils/browsing-level';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { Flags } from '~/shared/utils/flags';
import { dbRead } from '~/server/db/client';
import { redis, REDIS_KEYS, REDIS_SUB_KEYS } from '~/server/redis/client';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type { GetByUsernameSchema } from '~/server/schema/user.schema';
import {
  createResourceReview,
  deleteResourceReview,
  getReviewImageIds,
  getUserRatingTotals,
  getUserResourceReview,
  toggleExcludeResourceReview,
  updateResourceReview,
  upsertResourceReview,
} from '~/server/services/resourceReview.service';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
} from '~/server/utils/errorHandling';
import type {
  CreateResourceReviewInput,
  GetResourceReviewImagesInput,
  GetUserResourceReviewInput,
  UpdateResourceReviewInput,
  UpsertResourceReviewInput,
} from '../schema/resourceReview.schema';
import { hasEntityAccess } from '../services/common.service';
import { withMaskedDetails } from '~/server/services/profanity-mask.service';

/** The viewer's own reviews of a model or version, with their masked details. */
export const getUserResourceReviewHandler = async ({
  input,
  ctx,
}: {
  input: GetUserResourceReviewInput;
  ctx: ProtectedContext;
}) => {
  const reviews = await getUserResourceReview({ ...input, userId: ctx.user.id });
  return reviews ? withMaskedDetails(reviews) : reviews;
};

export const upsertResourceReviewHandler = async ({
  input,
  ctx,
}: {
  input: UpsertResourceReviewInput;
  ctx: ProtectedContext;
}) => {
  try {
    const [access] = await hasEntityAccess({
      entityType: 'ModelVersion',
      entityIds: [input.modelVersionId],
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
      // Reviews are not gated by purchase.
      ignorePaidAccess: true,
    });

    if (!access?.hasAccess) {
      throw throwAuthorizationError('You do not have access to this model version.');
    }

    return await upsertResourceReview({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    });
  } catch (error) {
    throw throwDbError(error);
  }
};

export const createResourceReviewHandler = async ({
  input,
  ctx,
}: {
  input: CreateResourceReviewInput;
  ctx: ProtectedContext;
}) => {
  try {
    const [access] = await hasEntityAccess({
      entityType: 'ModelVersion',
      entityIds: [input.modelVersionId],
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
      // Reviews are not gated by purchase.
      ignorePaidAccess: true,
    });

    if (!access?.hasAccess) {
      throw throwAuthorizationError('You do not have access to this model version.');
    }

    const result = await createResourceReview({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    });
    await ctx.track.resourceReview({
      type: 'Create',
      modelId: result.modelId,
      modelVersionId: result.modelVersionId,
      rating: result.recommended ? 5 : 1,
      nsfw: false,
    });
    await redis.del(
      `${REDIS_KEYS.USER.BASE}:${ctx.user.id}:${REDIS_SUB_KEYS.USER.MODEL_ENGAGEMENTS}`
    );
    return result;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const updateResourceReviewHandler = async ({
  input,
  ctx,
}: {
  input: UpdateResourceReviewInput;
  ctx: ProtectedContext;
}) => {
  try {
    const result = await updateResourceReview({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    });
    await ctx.track.resourceReview({
      type: 'Update',
      modelId: result.modelId,
      modelVersionId: result.modelVersionId,
      rating: result.rating,
      nsfw: result.nsfw,
    });
    await redis.del(
      `${REDIS_KEYS.USER.BASE}:${ctx.user.id}:${REDIS_SUB_KEYS.USER.MODEL_ENGAGEMENTS}`
    );
    return result;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const deleteResourceReviewHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    const result = await deleteResourceReview(input);
    await ctx.track.resourceReview({
      type: 'Delete',
      modelId: result.modelId,
      modelVersionId: result.modelVersionId,
      rating: result.rating,
      nsfw: result.nsfw,
    });
    return result;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const toggleExcludeResourceReviewHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    const result = await toggleExcludeResourceReview(input);
    await ctx.track.resourceReview({
      type: result.exclude ? 'Exclude' : 'Include',
      modelId: result.modelId,
      modelVersionId: result.modelVersionId,
      rating: result.rating,
      nsfw: result.nsfw,
    });
    return result;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserRatingTotalHandler = async ({ input }: { input: GetByUsernameSchema }) => {
  try {
    const { username } = input;
    const user = await dbRead.user.findUnique({
      where: { username },
    });

    if (!user) {
      throw throwBadRequestError('User not found');
    }

    const rating = await getUserRatingTotals({ userId: user.id });
    return rating;
  } catch (error) {
    throw throwDbError(error);
  }
};

/**
 * The images a review card shows. Ids come from the predicate `imageCount` counts with; hydration
 * reuses the feed's by-id read for `ImageGuard2`'s fields.
 */
export const getResourceReviewImagesHandler = async ({
  input,
  ctx,
}: {
  input: GetResourceReviewImagesInput;
  ctx: Context;
}) => {
  const browsingLevel = Flags.intersection(input.browsingLevel, getRequestBrowsingLevel(ctx));
  if (!browsingLevel) return { items: [] };
  const ids = await getReviewImageIds({
    reviewId: input.reviewId,
    limit: input.limit,
    browsingLevel,
    userId: ctx.user?.id,
  });
  if (!ids.length) return { items: [] };

  const { items } = await getInfiniteImagesHandler({
    input: getInfiniteImagesSchema.parse({
      ids,
      limit: ids.length,
      browsingLevel,
      period: MetricTimeframe.AllTime,
      excludedTagIds: input.excludedTagIds,
      disablePoi: input.disablePoi,
      disableMinor: input.disableMinor,
    }),
    ctx,
  });
  const order = new Map(ids.map((id, index) => [id, index]));
  return { items: [...items].sort((a, b) => order.get(a.id)! - order.get(b.id)!) };
};
