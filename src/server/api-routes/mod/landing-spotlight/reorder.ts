import { reorderSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { reorderSpotlights } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.reorder', {
  summary: 'Set the order of the landing spotlight rows.',
  returns: '{ count }',
  notes: [
    'Signed-in sessions only; API keys and tokens are refused.',
    'Rows left out of `orderedIds` keep their relative order after the listed ones.',
  ],
  input: reorderSpotlightSchema,
  async handler(input, ctx) {
    const { count } = await reorderSpotlights({ ...input, caller: ctx });
    return { count, affected: { landingSpotlightIds: input.orderedIds } };
  },
});
