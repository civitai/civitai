import * as z from 'zod';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';

export const songSearchSorts = ['newest', 'mostPlayed', 'mostLiked', 'relevance'] as const;

export const searchSongsSchema = z.object({
  query: z.string().trim().max(200).default(''),
  /** The /music genre filter (`?tags=`): a genre's or song tag's id. */
  tagIds: z.array(z.number().int().positive()).max(10).optional(),
  sort: z.enum(songSearchSorts).default('newest'),
  /** The /music period: songs posted since the start of today less one of it. */
  period: z.enum(MetricTimeframe).default(MetricTimeframe.AllTime),
  browsingLevel: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).default(50),
  /** The offset to resume from: a previous page's `nextCursor`. */
  cursor: z.number().int().min(0).max(10_000).optional(),
  /** The search bar's dropdown: title, creator and genre matches only, returned as hits. */
  textOnly: z.boolean().default(false),
});

export type SearchSongsInput = z.infer<typeof searchSongsSchema>;
