import { spotlightIdSchema } from '~/server/schema/landing-spotlight.schema';
import { disableSpotlightCard } from '~/server/services/landing-spotlight-card.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { spotlightCsamReview } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlightCard.disable', {
  summary: 'Take a spotlight v2 card off the hero. Any moderator credential may.',
  returns:
    '{ id, surface, position, enabled, title, hook, href, buttons, badges, cover, createdById, updatedAt, skipReason, heroPosition, live }',
  input: spotlightIdSchema,
  async handler(input, ctx) {
    const card = await disableSpotlightCard(
      input,
      spotlightCsamReview(getFeatureFlags({ user: ctx.actor, req: ctx.req }))
    );
    return { ...card, affected: { landingSpotlightCardIds: [card.id] } };
  },
});
