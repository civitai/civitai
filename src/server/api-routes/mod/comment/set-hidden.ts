import { dbWrite } from '~/server/db/client';
import { prismaRunner, setCommentFlags } from '~/server/services/commentv3/write.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';
import { commentAffected, commentSetHiddenSchema } from '~/server/schema/moderator/comment';

export default defineModeratorEndpoint('comment.setHidden', {
  summary: 'Hide or unhide comments, the same flag the site toggle sets.',
  returns: '{ comments: { count } }',
  notes: [
    'Counts only the comments it changed: one already in that state, or deleted, is not counted.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  input: commentSetHiddenSchema,
  async handler(input) {
    const changed = await dbWrite.$transaction((tx) =>
      setCommentFlags(prismaRunner(tx), input.commentIds, { hidden: input.hidden })
    );
    return { comments: { count: changed.length }, affected: commentAffected(input) };
  },
});
