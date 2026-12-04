import * as z from 'zod';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { setImagesNsfwLevel } from '~/server/services/image.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';
import { imageId, nsfwLevel } from '~/server/schema/moderator/image';
import { ReportStatus } from '~/shared/utils/prisma/enums';

// Exported for set-nsfw-level-exchange.test.ts, which pins it to the resource the hub registers.
export const exchange = {
  path: '/api/mod/image/set-nsfw-level',
  clientId: 'knights',
  actsOnlyOn: (input: { items: { imageId: number }[] }, imageId: number) =>
    input.items.length === 1 && input.items[0].imageId === imageId,
};

export default defineModeratorEndpoint('image.setNsfwLevel', {
  summary: 'Set the rating on images, and lock it against further automatic change.',
  returns: '{ count }',
  notes: [
    'Each item writes the Image row with `nsfwLevelLocked = true` and upserts a `setNsfwLevel` ModActivity row.',
    "With `status`, each image's Pending `ImageRatingRequest` rows move to it, so they stop counting toward the rating review queue; the Knights in-game Inquisitor sends `Actioned`.",
    'The deprecated `research_ratings` insert the original Retool query did is deliberately not carried over — Knights of New Order replaced that data source.',
  ],
  rateLimit: { max: 30, windowSeconds: 60 },
  exchange,
  input: z.object({
    items: z
      .array(z.object({ imageId, nsfwLevel }))
      .min(1)
      .max(500)
      .describe('Image id and the rating to set on it.'),
    status: z
      .enum(ReportStatus)
      .optional()
      .describe(
        "Moves each image's Pending rating requests to this status. Without it they stay Pending."
      ),
  }),
  async handler(input, ctx) {
    const imageIds = await setImagesNsfwLevel({
      items: input.items,
      userId: ctx.actor.id,
      csamReview: !!getFeatureFlags({ user: ctx.actor, req: ctx.req }).csamReports,
      status: input.status,
    });
    return { count: imageIds.length, affected: { imageIds } };
  },
});
