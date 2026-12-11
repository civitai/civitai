import { enableSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { enableSpotlightCard } from '~/server/services/landing-spotlight-card.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { spotlightCsamReview } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlightCard.enable', {
  summary: 'Put a spotlight v2 card live, after checking its cover is public and rated PG.',
  returns:
    '{ id, surface, position, enabled, title, hook, href, buttons, badges, cover, createdById, updatedAt, skipReason, heroPosition, live }',
  notes: [
    'Signed-in sessions only; API keys and tokens are refused.',
    "Send the card's `updatedAt` from `list` (the version the person reviewed); a card changed since is refused with CONFLICT.",
  ],
  input: enableSpotlightSchema,
  async handler(input, ctx) {
    const card = await enableSpotlightCard(input, {
      caller: ctx,
      ...spotlightCsamReview(getFeatureFlags({ user: ctx.actor, req: ctx.req })),
    });
    return { ...card, affected: { landingSpotlightCardIds: [card.id] } };
  },
});
