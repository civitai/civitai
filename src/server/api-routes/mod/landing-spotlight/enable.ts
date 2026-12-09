import { enableSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { enableSpotlight } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.enable', {
  summary: 'Put a landing spotlight row live, after re-checking it.',
  returns: '{ id }',
  notes: [
    'Signed-in sessions only; API keys and tokens are refused.',
    "Send the row's `updatedAt` from `list` (the version the person reviewed); a row changed since is refused with CONFLICT.",
  ],
  input: enableSpotlightSchema,
  async handler(input, ctx) {
    const { id } = await enableSpotlight({ ...input, caller: ctx });
    return { id, affected: { landingSpotlightIds: [id] } };
  },
});
