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
});

export type SearchSongsInput = z.infer<typeof searchSongsSchema>;

export const SONG_SEARCH_AS_YOU_TYPE_MAX_QUERY = 100;

/** The search bar's keystroke search: one dropdown page, by relevance. */
export const searchSongsAsYouTypeSchema = z.object({
  query: z.string().trim().min(1).max(SONG_SEARCH_AS_YOU_TYPE_MAX_QUERY),
  limit: z.number().int().min(1).max(20).default(6),
  browsingLevel: z.number().int().positive().optional(),
});
