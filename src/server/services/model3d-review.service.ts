import type { Prisma } from '@prisma/client';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { TRPCError } from '@trpc/server';
import { dbRead, dbWrite } from '~/server/db/client';
import { throwIfBlockedByOwners } from '~/server/services/block-check.service';
import { canServeModel3DById } from '~/server/services/model3d.service';
import { getImageIdsVisibleToViewer } from '~/server/services/image-visibility.service';
import { isServableLevel, isServableLevelOrOwnUnrated } from '~/server/common/image-visibility';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { userWithCosmeticsSelect } from '~/server/selectors/user.selector';
import { getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import { Model3DStatus } from '~/shared/utils/prisma/enums';
import type {
  DeleteModel3DReviewInput,
  GetModel3DReviewsInput,
  UpsertModel3DReviewInput,
} from '~/server/schema/model3d.schema';

type SessionUser = {
  id: number;
  isModerator?: boolean | null;
  username?: string | null;
};

const reviewSelect = {
  id: true,
  model3dId: true,
  userId: true,
  recommended: true,
  details: true,
  nsfw: true,
  tosViolation: true,
  exclude: true,
  metadata: true,
  createdAt: true,
  updatedAt: true,
  user: { select: userWithCosmeticsSelect },
  post: {
    select: {
      id: true,
      // Post images for hydration. Keep the projection minimal — the detail
      // page can re-fetch the post for the full hydration if needed.
      images: {
        select: {
          id: true,
          userId: true,
          url: true,
          name: true,
          width: true,
          height: true,
          nsfwLevel: true,
          type: true,
          metadata: true,
        },
        orderBy: { index: 'asc' as const },
      },
    },
  },
} satisfies Prisma.Model3DReviewSelect;

export type Model3DReviewGetById = NonNullable<Awaited<ReturnType<typeof getModel3DReviewById>>>;
export const getModel3DReviewById = async ({ id }: { id: number }) => {
  try {
    return await dbRead.model3DReview.findUnique({
      where: { id },
      select: reviewSelect,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const upsertModel3DReview = async ({
  input,
  user,
}: {
  input: UpsertModel3DReviewInput;
  user: SessionUser;
}) => {
  const { model3dId, recommended, details, postId } = input;
  let { id } = input;

  await throwOnBlockedUserContent(details, {
    isModerator: !!user.isModerator,
    surface: 'model3dReview',
  });

  // Resolve the (model3dId, userId) uniqueness up-front: if a row already
  // exists, treat the call as an update of that row. Avoids recursion + a
  // duplicate-key crash if the client forgets to send `id`.
  if (!id) {
    const dupe = await dbRead.model3DReview.findUnique({
      where: { model3dId_userId: { model3dId, userId: user.id } },
      select: { id: true },
    });
    if (dupe) id = dupe.id;
  }

  // Guard: must target a real, non-deleted Model3D. Published-or-owner gating
  // happens elsewhere — reviewers may be reviewing a mod's draft for QA.
  const model3d = await dbRead.model3D.findUnique({
    where: { id: model3dId },
    select: { id: true, userId: true, status: true, deletedAt: true },
  });
  if (!model3d || model3d.deletedAt) {
    throw throwNotFoundError(`No 3D model with id ${model3dId}`);
  }
  if (
    model3d.status !== Model3DStatus.Published &&
    !user.isModerator &&
    model3d.userId !== user.id
  ) {
    throw throwBadRequestError('Cannot review a 3D model that has not been published.');
  }

  // A review is content on someone else's model, so the owner's block applies here as it does on
  // comments and resource reviews. Edits included — a review written before a block would otherwise
  // stay editable into anything afterwards; re-homing is already refused below.
  await throwIfBlockedByOwners({
    userId: user.id,
    ownerIds: [model3d.userId],
    isModerator: !!user.isModerator,
  });

  // If a postId is provided, validate it actually exists + belongs to this user
  // (or a mod). Post.model3dReviewId is @unique, so we have to be careful to
  // not stomp on another review.
  if (postId) {
    const post = await dbRead.post.findUnique({
      where: { id: postId },
      select: { id: true, userId: true, model3dReviewId: true },
    });
    if (!post) throw throwNotFoundError(`No post with id ${postId}`);
    if (post.userId !== user.id && !user.isModerator) {
      throw throwAuthorizationError('You do not own that post.');
    }
    if (post.model3dReviewId && post.model3dReviewId !== id) {
      throw throwBadRequestError('That post is already linked to a different 3D review.');
    }
  }

  try {
    if (id) {
      const existing = await dbWrite.model3DReview.findUnique({
        where: { id },
        select: { id: true, userId: true, model3dId: true },
      });
      if (!existing) throw throwNotFoundError(`No review with id ${id}`);
      if (!user.isModerator && existing.userId !== user.id) throw throwAuthorizationError();
      if (existing.model3dId !== model3dId) {
        throw throwBadRequestError('Cannot move a review between 3D models.');
      }

      return await dbWrite.$transaction(async (tx) => {
        const updated = await tx.model3DReview.update({
          where: { id },
          data: { recommended, details },
          select: reviewSelect,
        });
        if (postId !== undefined) {
          // Detach any existing post first.
          await tx.post.updateMany({
            where: { model3dReviewId: id, NOT: { id: postId ?? -1 } },
            data: { model3dReviewId: null },
          });
          if (postId) {
            await tx.post.update({
              where: { id: postId },
              data: { model3dReviewId: id },
            });
          }
        }
        return updated;
      });
    }

    // Create — Model3DReview is unique on (model3dId, userId). The
    // dedup-then-update above ensures we only reach this branch when there's
    // truly no existing row.
    return await dbWrite.$transaction(async (tx) => {
      const created = await tx.model3DReview.create({
        data: {
          model3dId,
          userId: user.id,
          recommended,
          details,
        },
        select: reviewSelect,
      });
      if (postId) {
        await tx.post.update({
          where: { id: postId },
          data: { model3dReviewId: created.id },
        });
      }
      return created;
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const getModel3DReviews = async ({
  input,
  user,
  browsingLevel = publicBrowsingLevelsFlag,
  asModerator = false,
  asOwner = false,
}: {
  input: GetModel3DReviewsInput;
  user?: SessionUser | null;
  /** The viewer's resolved, capped level (`relatedPostsBrowsingLevel`); unset reads PG only. */
  browsingLevel?: number;
  /** `actsAsModerator(ctx)`: excluded reviews are listed, and review images at every level. */
  asModerator?: boolean;
  /** `isSessionOrFullUserKey(ctx)`: the viewer's own held review images are listed. */
  asOwner?: boolean;
}) => {
  try {
    const { model3dId, username, hasDetails } = input;
    if (!(await canServeModel3DById(model3dId, { userId: user?.id, isModerator: asModerator })))
      throw throwNotFoundError(`No 3D model with id ${model3dId}`);
    const { take, skip } = getPagination(input.limit, input.page);

    const where: Prisma.Model3DReviewWhereInput = {
      model3dId,
      ...(username ? { user: { username } } : {}),
      ...(hasDetails ? { details: { not: null } } : {}),
      // Hide reviews that were excluded by a mod, unless the requester is the
      // mod or the review's author.
      ...(asModerator ? {} : { OR: [{ exclude: false }, ...(user ? [{ userId: user.id }] : [])] }),
    };

    const [items, count] = await Promise.all([
      dbRead.model3DReview.findMany({
        where,
        take,
        skip,
        orderBy: { createdAt: 'desc' },
        select: reviewSelect,
      }),
      dbRead.model3DReview.count({ where }),
    ]);

    const ownerId = asOwner ? user?.id : undefined;
    const visibleImageIds = await getImageIdsVisibleToViewer({
      ids: items.flatMap((review) => review.post?.images.map((image) => image.id) ?? []),
      userId: ownerId,
      isModerator: asModerator,
      ownerKeepsBlockedRow: false,
    });
    const visibleItems = items.map((review) =>
      review.post
        ? {
            ...review,
            post: {
              ...review.post,
              images: review.post.images.filter(
                (image) =>
                  visibleImageIds.has(image.id) &&
                  (asModerator ||
                    (ownerId
                      ? isServableLevelOrOwnUnrated(image, browsingLevel, ownerId)
                      : isServableLevel(image.nsfwLevel, browsingLevel)))
              ),
            },
          }
        : review
    );

    return getPagingData({ items: visibleItems, count }, take, input.page);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const deleteModel3DReview = async ({
  input,
  user,
}: {
  input: DeleteModel3DReviewInput;
  user: SessionUser;
}) => {
  const existing = await dbWrite.model3DReview.findUnique({
    where: { id: input.id },
    select: { id: true, userId: true },
  });
  if (!existing) throw throwNotFoundError(`No review with id ${input.id}`);
  if (!user.isModerator && existing.userId !== user.id) throw throwAuthorizationError();

  try {
    return await dbWrite.model3DReview.delete({
      where: { id: input.id },
      select: { id: true },
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};
