import { listSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { listSpotlights } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.list', {
  method: 'GET',
  summary: "List one surface's landing spotlight rows (the Featured hero), live or not, in order.",
  returns:
    '{ items: { id, position, enabled, title, hook, isLaunch, entityType, entityId, modelVersionId, articleId, coverImageId, createdById, updatedAt, skipReason }[] }',
  notes: [
    '`skipReason` says why an enabled row would not show right now (null when it would); the hero shows the first 7 enabled rows that pass. A Music row has no model fields (they are null).',
  ],
  input: listSpotlightSchema,
  async handler(input) {
    return { items: await listSpotlights(input) };
  },
});
