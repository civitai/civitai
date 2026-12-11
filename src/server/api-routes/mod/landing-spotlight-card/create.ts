import { createSpotlightCardSchema } from '~/server/schema/landing-spotlight-card.schema';
import { createSpotlightCard } from '~/server/services/landing-spotlight-card.service';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { spotlightCsamReview } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlightCard.create', {
  summary:
    'Add a spotlight v2 card to a landing page (/models or /music), first in its order and not live.',
  returns:
    '{ id, surface, position, enabled, title, hook, href, buttons, badges, cover, createdById, updatedAt, skipReason, heroPosition, live }',
  notes: [
    "Upload the cover first: `POST /api/v1/image-upload` with your key, PUT the file to the returned URL, then send `cover: { url: <key>, type: 'image' | 'video' }`. Or reuse an existing image a moderator or the official account uploaded: `cover: { id, url }` (e.g. a cover from `list`).",
    'Links (`href` and each button `href`): a site path such as `/models/123`, or an `https://` URL. A card may link as a whole, through its buttons only, both, or neither.',
    "A new card is never live: a moderator enables it from a signed-in session (the main app's /moderator/spotlight page); API keys and tokens cannot enable.",
    'If the response is 503, the card was saved but the cache was not refreshed: the message names its id; send an `update` for that id, do not create it again.',
  ],
  input: createSpotlightCardSchema,
  async handler(input, ctx) {
    const card = await createSpotlightCard(input, {
      userId: ctx.actor.id,
      ...spotlightCsamReview(getFeatureFlags({ user: ctx.actor, req: ctx.req })),
    });
    return { ...card, affected: { landingSpotlightCardIds: [card.id] } };
  },
});
