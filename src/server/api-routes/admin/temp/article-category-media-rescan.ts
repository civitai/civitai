/**
 * Temporary: sends the category call again for short story articles with a picture or video, now that
 * the call sees where the media was. Delete once the Story Writers window has been re-asked.
 * Re-running a chunk before its callbacks land resubmits (and bills) those calls, so page with
 * `nextAfterId`.
 */
import * as z from 'zod';
import { runShortMediaStoryRescan } from '~/server/services/text-scan/article-category-backfill';
import { defineModeratorEndpoint } from '~/server/utils/moderator-endpoint';

const schema = z.object({
  afterId: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(200).default(100),
  concurrency: z.number().int().min(1).max(4).default(2),
  dryRun: z.boolean().default(true),
  maxChars: z.number().int().min(1).max(5000).default(2000),
});

export default defineModeratorEndpoint('textScan.articleCategoryMediaRescan', {
  summary: 'Story Writers re-scan: re-send the category call for short story articles with media.',
  returns: '{ dryRun, selection, afterId, maxChars, selected, nextAfterId, byStatus, results }',
  notes: [
    'dryRun defaults to true and only lists the selection.',
    'Selects story-categorised articles the board can score that have an edge-media or img and fewer than maxChars characters of text once tags are stripped.',
    'Each submitted article is one billed category call; the category is written by its callback.',
  ],
  rateLimit: { max: 10, windowSeconds: 60 },
  input: schema,
  handler: (input) => runShortMediaStoryRescan(input),
});
