import * as z from 'zod';
import type { NsfwLevel } from '~/server/common/enums';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { updateImageNsfwLevel } from '~/server/services/image.service';
import { revertRestrictedReviewLifts } from '~/server/services/knights/restricted-review';
import { defineModeratorEndpoint, moderatorBoolean } from '~/server/utils/moderator-endpoint';

const INT4_MAX = 2_147_483_647;
const date = z.iso.datetime().transform((value) => new Date(value));

// No `privileged`: re-rating an image is the moderator role's own action (`image.setNsfwLevel`), and this only re-rates.
export default defineModeratorEndpoint('knights.restrictedReviewRevert', {
  summary:
    'Undo the Knights restricted-review unhides logged in a window: each image goes back to its level before.',
  rateLimit: { max: 10, windowSeconds: 60 },
  input: z
    .object({
      since: date.describe('Start of the window, inclusive. Always required.'),
      until: date.optional().describe('End of the window, inclusive. Open-ended without it.'),
      imageIds: z
        .array(z.number().int().positive().max(INT4_MAX))
        .min(1)
        .max(1000)
        .optional()
        .describe('Only these images.'),
      dryRun: moderatorBoolean.default(true).describe('Defaults to true: only lists.'),
    })
    .refine((input) => !input.until || input.until >= input.since, {
      error: '`until` is before `since`.',
      path: ['until'],
    }),
  returns:
    '{ dryRun, reverted: [{ imageId, from, to }], wouldRevert: [{ imageId, from, to }], skipped: [{ imageId, reason }] }',
  notes: [
    'Reads `setNsfwLevelKono` activity rows whose `details.lifted` is true, the latest per image in the window, and keeps the images still at `details.to` under the Knights lock; an image a moderator or a later vote re-rated since is skipped (`level-changed`, `not-knights-locked`).',
    'Each image is re-rated to `details.from` as a moderator rating, one at a time: it is then moderator-locked, so Knights never reviews it again, and gets its own `setNsfwLevel` activity row. A refusal (a blocked image) is listed in `skipped` with its message and does not stop the rest.',
  ],
  async handler(input, ctx) {
    // primary: the level is compared with the logged one right before it is overwritten.
    const result = await revertRestrictedReviewLifts(kyselyWrite, input, (id, nsfwLevel) =>
      updateImageNsfwLevel({
        id,
        nsfwLevel: nsfwLevel as NsfwLevel,
        userId: ctx.actor.id,
        isModerator: true,
        csamReview: !!getFeatureFlags({ user: ctx.actor, req: ctx.req }).csamReports,
      })
    );
    return {
      dryRun: input.dryRun,
      ...result,
      affected: { dryRun: input.dryRun, imageIds: result.reverted.map((r) => r.imageId) },
    };
  },
});
