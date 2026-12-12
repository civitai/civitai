import { Availability } from '~/shared/utils/prisma/enums';

/**
 * Whether `getPostDetail` may return a post its row rule (`getPostDetailVisibility`) already found:
 *   - a moderator and the post's owner: always (`open`);
 *   - anyone else, a post removed for a ToS violation: never (`refused`);
 *   - a Private post: never signed out (`refused`); signed in, only with a Post EntityAccess grant
 *     (`grant`: the caller asks `hasEntityAccess`, the post page's own Private check);
 *   - otherwise `open`.
 * A collection's manager is "anyone else": the row rule admits them to the collection's drafts, not
 * to a Private or ToS-removed post.
 */
export type PostDetailAccess = 'open' | 'refused' | 'grant';

export function postDetailAccess(
  post: { availability: Availability | string; tosViolation: boolean; user: { id: number } },
  viewer: { id: number; isModerator?: boolean | null } | undefined
): PostDetailAccess {
  if (viewer?.isModerator) return 'open';
  if (viewer && viewer.id === post.user.id) return 'open';
  if (post.tosViolation) return 'refused';
  if (post.availability === Availability.Private) return viewer ? 'grant' : 'refused';
  return 'open';
}
