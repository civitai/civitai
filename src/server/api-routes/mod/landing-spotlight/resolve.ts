import { resolveSpotlightSchema } from '~/server/schema/landing-spotlight.schema';
import { getFeatureFlags } from '~/server/services/feature-flags.service';
import { resolveSpotlight, spotlightCsamReview } from '~/server/services/landing-spotlight.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('landingSpotlight.resolve', {
  method: 'GET',
  summary:
    'Read a pasted civitai link for a landing spotlight row: what it features and whether it can be featured. Writes nothing.',
  returns:
    'Models: { kind: "model", entityType, entityId, modelVersionId, name, type, status, owner: { id, username }, eligible, reasons, coverCandidates: { id, url, type, width, height, hash }[] }. Music: { kind: "song", entityType, entityId, name, type: "Song", status, owner, eligible, reasons, songCover }. target article: { kind: "article", id, title, eligible, reasons }.',
  notes: [
    'Any domain color or a bare path. Models takes `/models/<id>` (a slug and `?modelVersionId=` are read too), Music takes a song `/images/<id>`, `target: article` takes `/articles/<id>` (Models only). A link of another kind, or not a civitai link, is a 400 that says what to paste; a missing entity is a 404.',
    "`reasons` are the message `create` would refuse with, or why the hero would skip the row (as `list`'s `skipReason`), and on Models a note when no image can be the cover; `eligible` is true when there are none. Check before `create`.",
    "`coverCandidates` (Models, a capped list) are the images `create` accepts as `coverImageId`: the official account's published PG images on the model, then the ones featured in its civitai.com showcase. A cover withheld from a moderator without the CSAM grant is left out, as `songCover` is null.",
  ],
  input: resolveSpotlightSchema,
  async handler(input, ctx) {
    return resolveSpotlight({
      ...input,
      ...spotlightCsamReview(getFeatureFlags({ user: ctx.actor, req: ctx.req })),
    });
  },
});
