import type { Prisma } from '@prisma/client';
import type { CredentialViews } from '~/server/auth/full-user-credential';
import { CollectionContributorPermission } from '~/shared/utils/prisma/enums';

/**
 * Which posts `getPostDetail` may return to a viewer.
 *
 * The owner and collection-manager branches are only added for a real viewer: Prisma drops a
 * `userId: undefined` filter, so for an anonymous caller the manager branch would match every post
 * in any collection that has a manager, published or not.
 */
export function getPostDetailVisibility(
  user: { id: number; isModerator?: boolean } | undefined
): Prisma.PostWhereInput {
  if (user?.isModerator) return { OR: undefined };

  // `canViewPoiModel` on the post's model: a model restricted to its owner shows only to that owner.
  // A negation, as the Kysely twin's NOT EXISTS: a version or model row that is missing hides nothing.
  const modelVisible: Prisma.PostWhereInput = {
    NOT: {
      modelVersion: {
        is: { model: { is: { poi: true, ...(user ? { userId: { not: user.id } } : {}) } } },
      },
    },
  };
  const published: Prisma.PostWhereInput = {
    publishedAt: { lt: new Date() },
    nsfwLevel: { not: 0 },
    AND: [modelVisible],
  };
  if (!user) return { OR: [published] };

  return {
    OR: [
      { userId: user.id },
      published,
      // Collection judges see every post in the collection, whatever its level or status.
      {
        collectionId: { not: null },
        collection: {
          contributors: {
            some: { userId: user.id, permissions: { has: CollectionContributorPermission.MANAGE } },
          },
        },
        AND: [modelVisible],
      },
    ],
  };
}

/**
 * Who `getPostDetail` reads as: a credential without owner rights (a narrow-scope key) reads as no
 * one, so it gets no author, model-owner or moderator view. Without `views`, the user as given.
 *
 * Stricter than `ownerOrModeratorViewer`, which keeps a moderator on a narrow key: a post read by id
 * also opens the poi-restricted and unpublished posts, so a narrow key gets neither view here.
 */
export function postDetailReader<T extends { isModerator?: boolean | null }>(
  user: T | undefined,
  views?: CredentialViews
): T | undefined {
  if (!user || !views) return user;
  return views.asOwner ? { ...user, isModerator: views.asModerator } : undefined;
}
