import { spotlightIdSchema } from '~/server/schema/landing-spotlight.schema';
import { deleteSpotlight } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.delete', {
  summary: 'Delete a landing spotlight row.',
  returns: '{ id }',
  notes: [
    'A disabled row can be deleted by any moderator credential; a live one only from a signed-in session. Disable it first.',
  ],
  input: spotlightIdSchema,
  async handler(input, ctx) {
    const { id } = await deleteSpotlight({ id: input.id, caller: ctx });
    return { id, affected: { landingSpotlightIds: [id] } };
  },
});
