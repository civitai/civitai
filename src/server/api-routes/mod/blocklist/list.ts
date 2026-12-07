import * as z from 'zod';
import { BlocklistType } from '~/server/common/enums';
import { listBlocklistAs } from '~/server/services/moderator-blocklist.service';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

export default defineModeratorEndpoint('blocklist.list', {
  method: 'GET',
  summary: "One blocklist's entries, as the moderator app's /blocklists page shows them.",
  returns: '{ type, id: number | null, count, entries: string[] }',
  notes: [
    'Requires the moderator app page grant for /blocklists.',
    '`id` is null when the list has no row yet and the site uses the list it ships with.',
    'Entries are stored lowercase. Profanity entries may carry `|` at either end: that anchors the match to the start or end of a word, and is part of the entry.',
    'Pass `contains` to list only entries holding that text, ignoring case and `|`.',
  ],
  rateLimit: { max: 60, windowSeconds: 60 },
  input: z.object({
    type: z.enum(BlocklistType).describe('The list, e.g. ProfanityWord or ProfanityBenignWord.'),
    contains: z.string().trim().min(1).max(100).optional(),
  }),
  handler: (input, ctx) => listBlocklistAs(ctx.actor, input),
});
