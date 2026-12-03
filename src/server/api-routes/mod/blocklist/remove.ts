import { blocklistEditRequest } from '@civitai/moderation';
import { removeBlocklistEntriesAs } from '~/server/services/moderator-blocklist.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('blocklist.remove', {
  summary: 'Remove entries from one blocklist, with the checks the /blocklists page applies.',
  returns: '{ type, count, cacheStale }; count is how many entries the list lost',
  notes: [
    'Requires the moderator app page grant for /blocklists, and `blocklists.scanMinorReview` for ScanMinorReviewTag.',
    'Entries are matched exactly, ignoring case: send a profanity entry with its `|` markers, as `blocklist/list` returns it.',
    'When none of the entries is on the list, nothing is written (409).',
    'A removal that would take the profanity list below its minimum size, or a protected scan tag, is refused (409).',
    'Recorded like the page: the mod activity row, and the edit log for the profanity and scan lists.',
  ],
  rateLimit: { max: 20, windowSeconds: 60 },
  input: blocklistEditRequest,
  async handler(input, ctx) {
    const result = await removeBlocklistEntriesAs(ctx.actor, input);
    return { ...result, affected: { blocklistTypes: [input.type] } };
  },
});
