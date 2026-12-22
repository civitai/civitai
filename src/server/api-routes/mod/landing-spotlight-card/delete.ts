import { spotlightCardIdSchema } from '~/server/schema/landing-spotlight-card.schema';
import { deleteSpotlightCard } from '~/server/services/landing-spotlight-card.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlightCard.delete', {
  summary: 'Delete a spotlight v2 card.',
  returns: '{ id }',
  notes: [
    'A card that is not live can be deleted by any moderator credential; a live one only from a signed-in session. Disable it first.',
  ],
  input: spotlightCardIdSchema,
  async handler(input, ctx) {
    const { id } = await deleteSpotlightCard(input, { caller: ctx });
    return { id, affected: { landingSpotlightCardIds: [id] } };
  },
});
