import { z } from 'zod';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

export type GetStickerBookSectionInput = z.infer<typeof getStickerBookSectionSchema>;
export const getStickerBookSectionSchema = z.object({
  username: z.string(),
  /** `placer` is "images they stickered"; `owner` is "their images that got stickered". */
  side: z.enum(['placer', 'owner']),
  /** The previous page's `nextCursor`, an offset into the section's groups. */
  cursor: z.number().int().min(0).max(12_000).optional(),
  browsingLevel: z.number().min(0).default(allBrowsingLevelsFlag),
});

export type GetStickerBookInput = z.infer<typeof getStickerBookSchema>;
export const getStickerBookSchema = z.object({
  username: z.string(),
  /** As every image listing takes it; clamped by the domain middleware. */
  browsingLevel: z.number().min(0).default(allBrowsingLevelsFlag),
  limit: z.number().min(1).max(60).optional(),
});
