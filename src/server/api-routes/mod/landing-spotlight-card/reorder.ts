import { reorderSpotlightCardsSchema } from '~/server/schema/landing-spotlight-card.schema';
import { reorderSpotlightCards } from '~/server/services/landing-spotlight-card.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlightCard.reorder', {
  summary: 'Set the order of the spotlight v2 cards on one surface.',
  returns: '{ count }',
  notes: [
    'Signed-in sessions only; API keys and tokens are refused.',
    'Cards left out of `orderedIds` keep their relative order after the listed ones.',
  ],
  input: reorderSpotlightCardsSchema,
  async handler(input, ctx) {
    const { count } = await reorderSpotlightCards(input, { caller: ctx });
    return { count, affected: { landingSpotlightCardIds: input.orderedIds } };
  },
});
