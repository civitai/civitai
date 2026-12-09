import { listSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { listSpotlights, spotlightCsamReview } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.list', {
  method: 'GET',
  summary: "List one surface's landing spotlight rows (the Featured hero), live or not, in order.",
  returns:
    '{ items: { id, position, enabled, title, hook, isLaunch, entityType, entityId, modelVersionId, articleId, coverImageId, createdById, updatedAt, skipReason, heroPosition, thumbnail }[] }',
  notes: [
    '`skipReason` says why an enabled row would not show right now (null when it would); the hero shows the first 7 enabled rows that pass. A Music row has no model fields (they are null).',
    "`heroPosition` is the row's place on the hero right now (1-7), null when it is not shown; `thumbnail` is the row's cover (the song's own cover on a Music row), null when there is none or it is withheld from a moderator without the CSAM grant.",
  ],
  input: listSpotlightSchema,
  async handler(input, ctx) {
    const items = await listSpotlights({
      ...input,
      ...spotlightCsamReview(getFeatureFlags({ user: ctx.actor, req: ctx.req })),
    });
    return { items };
  },
});
