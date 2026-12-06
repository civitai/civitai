import * as z from 'zod';
import { CommentEntityType } from '~/shared/utils/prisma/enums';

const idList = z.array(z.coerce.number().int().positive()).max(500);

export const commentIdSchema = z.object({
  commentIds: idList.min(1).describe('Comment ids.'),
});

export const commentAffected = (input: { commentIds: number[] }) => ({
  commentIds: input.commentIds,
});

/** A moderator's hide or unhide of one Feature Pages comment, bound to what they saw. */
export const fpVisibilitySchema = z.discriminatedUnion('hidden', [
  z.object({
    commentId: z.number().int().positive().describe('A Feature Pages comment id.'),
    hidden: z.literal(true),
    seenVersion: z.number().int().positive().describe('The text version the moderator saw.'),
  }),
  z.object({
    commentId: z.number().int().positive(),
    hidden: z.literal(false),
    seenVersion: z.number().int().positive(),
    seenHiddenAt: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/)
      .describe('The hide the moderator saw: `hiddenAt::text`.'),
    exceptReportId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('The open report the moderator is ruling on, which does not hold the unhide.'),
  }),
]);

export const moveThreadSchema = z.object({
  commentId: z.coerce
    .number()
    .int()
    .positive()
    .describe('The top-level comment to move, with its replies.'),
  entityType: z.enum(CommentEntityType).describe('The kind of entity to move it to.'),
  entityId: z.coerce.number().int().positive().describe('The entity to move it to.'),
});
