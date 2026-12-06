import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { moveCommentV3Thread } from '~/server/services/commentv3/move.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';
import { moveThreadSchema } from '~/server/schema/moderator/comment';

export default defineModeratorEndpoint('comment.moveThread', {
  summary: 'Move a top-level comment and all its replies to another entity.',
  returns: '{ moved, from, to, unpinned }',
  notes: [
    'The whole move happens in one transaction: either all of it happens or none of it.',
    'Refused, with the reason, when the target section or the thread is locked, the thread has no live comment, the thread is too big, the source is not visible signed out, or any author could not post on the target (visibility, access, closed comments, a block with its owner).',
    'A pinned comment is unpinned. Comment counts on both entities refresh on the next metric run.',
    'Undo by moving it back.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  input: moveThreadSchema,
  async handler(input, ctx) {
    const result = await moveCommentV3Thread({
      commentId: input.commentId,
      to: { entityType: input.entityType, entityId: input.entityId },
      // No user: these are the flags a signed-out visitor gets on this host.
      signedOutFeatures: getFeatureFlags({ req: ctx.req }),
    });
    const { commentIds, ...response } = result;
    return {
      ...response,
      affected: { commentIds, from: result.from, to: result.to, unpinned: result.unpinned },
    };
  },
});
