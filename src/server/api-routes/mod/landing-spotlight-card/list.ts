import { listSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { listSpotlightCards } from '~/server/services/landing-spotlight-card.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { spotlightCsamReview } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlightCard.list', {
  method: 'GET',
  summary:
    "List one surface's spotlight v2 cards (the Featured hero while landing-spotlight-cards is on), live or not, in order.",
  returns:
    '{ items: { id, surface, position, enabled, title, hook, href, buttons, badges, cover, createdById, updatedAt, skipReason, heroPosition, live }[] }',
  notes: [
    '`live`: the card is on the hero right now (`heroPosition` 1-7). `skipReason` says why an enabled card would not show (null when it would); the hero shows the first 7 enabled cards that pass.',
    '`cover` is null when the cover was removed or is withheld from a moderator without the CSAM grant.',
  ],
  input: listSpotlightSchema,
  async handler(input, ctx) {
    const items = await listSpotlightCards({
      ...input,
      ...spotlightCsamReview(getFeatureFlags({ user: ctx.actor, req: ctx.req })),
    });
    return { items };
  },
});
