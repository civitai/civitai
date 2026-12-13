import * as z from 'zod';
import { CommentEntityType } from '~/shared/utils/prisma/enums';

const idList = z.array(z.coerce.number().int().positive()).max(500);

export const commentIdSchema = z.object({
  commentIds: idList.min(1).describe('Comment ids.'),
});

export const commentSetHiddenSchema = commentIdSchema.extend({
  hidden: z.boolean().describe('true hides them, false shows them again.'),
});

export const commentAffected = (input: { commentIds: number[] }) => ({
  commentIds: input.commentIds,
});

export const moveThreadSchema = z.object({
  commentId: z.coerce
    .number()
    .int()
    .positive()
    .describe('The top-level comment to move, with its replies.'),
  entityType: z.enum(CommentEntityType).describe('The kind of entity to move it to.'),
  entityId: z.coerce.number().int().positive().describe('The entity to move it to.'),
});
