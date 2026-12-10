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
