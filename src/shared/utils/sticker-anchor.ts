import { isOrnamentData } from '~/shared/utils/ornament';

/**
 * Where a sticker is pinned, as an offset from the centre of its artwork in fractions of the
 * artwork's own width and height: `{ x: 0, y: -0.4 }` is a hanger 40% of the height above centre.
 * A placement's stored x/y is where this point lands, and rotation pivots on it. Absent = centre.
 */
export type StickerAnchor = { x: number; y: number };

const clampHalf = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(0.5, Math.max(-0.5, value)) : 0;

/** The anchor in a sticker cosmetic's `data`, kept inside the artwork; undefined when centred. */
export function parseStickerAnchor(data: unknown): StickerAnchor | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const anchor = (data as { anchor?: unknown }).anchor;
  if (!anchor || typeof anchor !== 'object') return undefined;
  const { x, y } = anchor as Record<string, unknown>;
  const parsed = { x: clampHalf(x), y: clampHalf(y) };
  return parsed.x || parsed.y ? parsed : undefined;
}

/** Clamp so a bad measurement cannot blow a sticker up or shrink it to nothing. */
export const STICKER_CONTENT_SCALE_MIN = 0.5;
export const STICKER_CONTENT_SCALE_MAX = 2;

/**
 * An ornament's art's longest side as a multiple of its image's width. `scale` is a share of the
 * target's width, so a tall image draws taller than a wide one; ornament size limits divide by this
 * so differently shaped art spans about the same length at its limit, within the placement bounds.
 * A saved `scale` still means the whole image's width, so existing placements do not move.
 * Ornaments only: the image-sticker server check (`createStickerPlacement`) does not divide, so
 * any other sticker reads 1 and its editor cap stays the creator's.
 */
export function parseStickerContentScale(data: unknown): number {
  if (!isOrnamentData(data)) return 1;
  const value = (data as { contentScale?: unknown }).contentScale;
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.min(STICKER_CONTENT_SCALE_MAX, Math.max(STICKER_CONTENT_SCALE_MIN, value));
}
