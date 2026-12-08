import { createSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { createSpotlight } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.create', {
  summary: 'Add a row to the landing spotlight (the Featured hero), first in order and disabled.',
  returns: '{ id }',
  notes: [
    "A new row is never live: enabling it needs a moderator's signed-in session (the moderator app's spotlight screen, once it ships); API keys and tokens cannot enable.",
    'The model must be published and owned by the Civitai official account; the cover must be its published PG image on that model, or one featured in its civitai.com showcase.',
  ],
  input: createSpotlightSchema,
  async handler(input, { actor }) {
    const { id } = await createSpotlight({ ...input, createdById: actor.id });
    return { id, affected: { landingSpotlightIds: [id] } };
  },
});
