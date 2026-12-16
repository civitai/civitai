import { blocklistAddRequest } from '@civitai/moderation';
import { addBlocklistEntriesAs } from '~/server/services/moderator-blocklist.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('blocklist.add', {
  summary: 'Add entries to one blocklist, with the checks the /blocklists page applies.',
  returns: '{ type, count, cacheStale }; count is how many entries the list gained',
  notes: [
    'Requires the moderator app page grant for /blocklists, and `blocklists.scanMinorReview` for ScanMinorReviewTag.',
    'Entries already on the list are skipped; when none is new, nothing is written (409).',
    'An entry the filter could never match is refused (400) with the reason.',
    'A ProfanityWord entry that matches allowed words is refused (409) naming them; send it again with `confirmImpact: true` to add it anyway.',
    'Recorded like the page: the mod activity row, and the edit log for the profanity and scan lists.',
  ],
  rateLimit: { max: 20, windowSeconds: 60 },
  input: blocklistAddRequest,
  async handler(input, ctx) {
    const result = await addBlocklistEntriesAs(ctx.actor, input);
    return { ...result, affected: { blocklistTypes: [input.type] } };
  },
});
