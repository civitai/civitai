import { createSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { createSpotlight } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.create', {
  summary:
    'Add a row to a landing spotlight (the Featured hero of /models or /music), first in its order and disabled.',
  returns: '{ id }',
  notes: [
    "A new row is never live: enabling it needs a moderator's signed-in session (the moderator app's spotlight screen, once it ships); API keys and tokens cannot enable.",
    '`surface: Models`: the model must be published and owned by the Civitai official account; the cover must be its published PG image on that model, or one featured in its civitai.com showcase.',
    "`surface: Music`: `entityType: Image` and the song's image id. Any creator's song, published, open to a signed-out viewer, rated PG and not removed or blocked; the tile shows the song's own cover, so no cover, version, article or isLaunch.",
  ],
  input: createSpotlightSchema,
  async handler(input, { actor }) {
    const { id } = await createSpotlight({ ...input, createdById: actor.id });
    return { id, affected: { landingSpotlightIds: [id] } };
  },
});
