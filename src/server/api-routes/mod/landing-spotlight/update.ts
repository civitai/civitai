import { updateSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { updateSpotlight } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.update', {
  summary: 'Change a landing spotlight row. Any change disables it until it is enabled again.',
  returns: '{ id }',
  notes: [
    '`enabled` and `position` are refused here: use enable, disable and reorder.',
    'A row keeps its surface. On a Music row, `entityId` is a song and `modelVersionId`, `coverImageId`, `articleId` and `isLaunch` are refused.',
  ],
  input: updateSpotlightSchema,
  async handler(input) {
    const { id } = await updateSpotlight(input);
    return { id, affected: { landingSpotlightIds: [id] } };
  },
});
