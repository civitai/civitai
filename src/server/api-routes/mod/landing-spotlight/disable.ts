import { spotlightIdSchema } from '~/server/schema/landing-spotlight.schema';
import { disableSpotlight } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.disable', {
  summary: 'Take a landing spotlight row out of the hero.',
  returns: '{ id }',
  notes: [
    'Signed-out pages can keep showing it for a few minutes: the edge copy lives 180 s plus a 30 s stale-while-revalidate window, and a browser may keep its own copy up to 60 s more.',
  ],
  input: spotlightIdSchema,
  async handler(input) {
    const { id } = await disableSpotlight(input);
    return { id, affected: { landingSpotlightIds: [id] } };
  },
});
