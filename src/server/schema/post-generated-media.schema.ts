import * as z from 'zod';
import { imagePositionSchema } from '~/server/schema/image.schema';

/** A generator output, named only by its ids: the server reads everything else from the workflow. */
export const generatedMediaStatusSchema = z.object({
  postId: z.number().int().positive(),
  workflowId: z.string().min(1).max(64),
  blobId: z.string().min(1).max(256),
});
export type GeneratedMediaStatusInput = z.infer<typeof generatedMediaStatusSchema>;

export const addGeneratedMediaSchema = generatedMediaStatusSchema.extend({
  index: imagePositionSchema.optional(),
});
export type AddGeneratedMediaInput = z.infer<typeof addGeneratedMediaSchema>;
