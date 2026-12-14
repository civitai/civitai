import type { Prisma } from '@prisma/client';
import { Availability } from '~/shared/utils/prisma/enums';

type PostAccessViewer = { id: number; isModerator?: boolean | null } | undefined;

/**
 * Whether a viewer may read a post that is Private or removed for a ToS violation: only its owner
 * and moderators. A post that is neither is open to anyone its row rule (`getPostDetailVisibility`)
 * already admits. Everyone else, a collection's manager and a holder of a Post EntityAccess row
 * included, is refused, as the comment section refuses them (no code writes a Post EntityAccess row).
 */
export function canViewRestrictedPost(
  post: { availability: Availability | string; tosViolation: boolean; userId: number },
  viewer: PostAccessViewer
): boolean {
  if (post.availability !== Availability.Private && !post.tosViolation) return true;
  return !!viewer && (!!viewer.isModerator || viewer.id === post.userId);
}

/**
 * The same rule as a Prisma `where` on Post, for reads that list or look up posts by something other
 * than their detail row: a non-moderator sees a Private or ToS-removed post only when it is their own.
 */
export function restrictedPostWhere(viewer: PostAccessViewer): Prisma.PostWhereInput {
  if (viewer?.isModerator) return {};
  // Key order is the comment section's recorded read (feed-go comment-section-route golden).
  const open: Prisma.PostWhereInput = {
    tosViolation: false,
    availability: { not: Availability.Private },
  };
  return viewer ? { OR: [{ userId: viewer.id }, open] } : open;
}
