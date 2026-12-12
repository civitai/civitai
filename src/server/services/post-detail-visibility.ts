import type { Prisma } from '@prisma/client';
import type { CredentialViews } from '~/server/auth/full-user-credential';
import { Availability, CollectionContributorPermission } from '~/shared/utils/prisma/enums';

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
 * Which posts a post's comment section may be read on: `getPostDetailVisibility`, less a post removed
 * for a ToS violation or set to Private, which only its owner and moderators keep. A collection's
 * manager is refused both, as any other viewer.
 *
 * Private is the post page's own gate (`/posts/[postId]` answers 404 on a Private post unless
 * `hasEntityAccess` grants it: the owner or a moderator; no code in this repo writes a Post
 * EntityAccess grant, so that grant is not read here and a holder of one is refused). The post page
 * does not gate on `tosViolation`; the comment section does. Only the comment section reads this: the
 * post page and every other `getPostDetailVisibility` caller are unchanged.
 */
export function getPostCommentsVisibility(
  user: { id: number; isModerator?: boolean } | undefined
): Prisma.PostWhereInput {
  const detail = getPostDetailVisibility(user);
  if (user?.isModerator) return detail;
  const open: Prisma.PostWhereInput = {
    tosViolation: false,
    availability: { not: Availability.Private },
  };
  // Nested, not spread: a top-level key the detail rule adds (an AND of its own) is kept.
  return { AND: [detail, user ? { OR: [{ userId: user.id }, open] } : open] };
}

/**
 * Who `getPostDetail` reads as: a credential without owner rights (a narrow-scope key) reads as no
 * one, so it gets no author, model-owner or moderator view.
 *
 * Stricter than `ownerOrModeratorViewer`, which keeps a moderator on a narrow key: a post read by id
 * also opens the poi-restricted and unpublished posts, so a narrow key gets neither view here.
 */
export function postDetailReader<T extends { isModerator?: boolean | null }>(
  user: T | undefined,
  views: CredentialViews
): T | undefined {
  if (!user) return undefined;
  return views.asOwner ? { ...user, isModerator: views.asModerator } : undefined;
}
