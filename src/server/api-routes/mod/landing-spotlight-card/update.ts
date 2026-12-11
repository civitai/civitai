import { updateSpotlightCardSchema } from '~/server/schema/landing-spotlight-card.schema';
import { updateSpotlightCard } from '~/server/services/landing-spotlight-card.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { spotlightCsamReview } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlightCard.update', {
  summary:
    'Change a spotlight v2 card: only the fields sent change. Any change takes it off the hero until it is enabled again.',
  returns:
    '{ id, surface, position, enabled, title, hook, href, buttons, badges, cover, createdById, updatedAt, skipReason, heroPosition, live }',
  notes: [
    'Send `href: null` or `hook: null` to clear them; `buttons` and `badges` replace the whole list.',
    'A card keeps its surface. `enabled` and `position` are refused here: use enable, disable and reorder.',
  ],
  input: updateSpotlightCardSchema,
  async handler(input, ctx) {
    const card = await updateSpotlightCard(input, {
      userId: ctx.actor.id,
      ...spotlightCsamReview(getFeatureFlags({ user: ctx.actor, req: ctx.req })),
    });
    return { ...card, affected: { landingSpotlightCardIds: [card.id] } };
  },
});
