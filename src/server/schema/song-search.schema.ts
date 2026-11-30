import * as z from 'zod';

export const songSearchSorts = ['newest', 'mostPlayed', 'mostLiked'] as const;

export const searchSongsSchema = z.object({
  query: z.string().trim().max(200).default(''),
  /** The /music genre filter (`?tags=`): a genre's or song tag's id. */
  tagIds: z.array(z.number().int().positive()).max(10).optional(),
  sort: z.enum(songSearchSorts).default('newest'),
  browsingLevel: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).default(50),
  /** The offset to resume from: a previous page's `nextCursor`. */
  cursor: z.number().int().min(0).max(10_000).optional(),
});

export type SearchSongsInput = z.infer<typeof searchSongsSchema>;
