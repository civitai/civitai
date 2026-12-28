export type PeekToggleCorner = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left';

/** Bottom-left last: on the detail view that is where Hat Turf draws its cone. */
const PREFERENCE: PeekToggleCorner[] = ['top-right', 'top-left', 'bottom-right', 'bottom-left'];

/** An event hat is always worn in the media's top-left corner (`ImageMediaHat`). */
export const EVENT_HAT_CORNERS: PeekToggleCorner[] = ['top-left'];

export const PEEK_TOGGLE_CORNER_CLASS: Record<PeekToggleCorner, string> = {
  'top-right': 'right-2 top-2',
  'top-left': 'left-2 top-2',
  'bottom-right': 'right-2 bottom-2',
  'bottom-left': 'left-2 bottom-2',
};

/**
 * Fractions of the box around a corner that count as "near" it, at least: a
 * pending sticker's controls hang below its centre, and a pending sticker is
 * drawn at `scale` ≈ 0.3 of the width, so a centre this close is one the pill
 * would cover on a wide image.
 */
const NEAR_X = 0.5;
const NEAR_Y = 0.4;

/** The labelled toggle at `size="sm"` plus its `*-2` inset, and half a sticker at scale ≈ 0.3. */
const PILL_REACH_PX = 158;
const STICKER_HALF_WIDTH = 0.15;

/**
 * On a narrow box the pill spans more than half the width, so a sticker at the
 * top centre is under it from either top corner: the near distance grows with
 * the pill's share of the box.
 */
const nearX = (boxWidth?: number) =>
  boxWidth && boxWidth > 0
    ? Math.max(NEAR_X, PILL_REACH_PX / boxWidth + STICKER_HALF_WIDTH)
    : NEAR_X;

const cornerPoint = (corner: PeekToggleCorner) => ({
  x: corner.endsWith('right') ? 1 : 0,
  y: corner.startsWith('bottom') ? 1 : 0,
});

/**
 * Where the peek toggle goes, given the centres (fractions of the box) of the
 * stickers it is drawn over, the corners something else already draws in, and
 * the box's width in px: the first free corner in preference order with none of
 * the stickers nearby; else the free corner farthest from the nearest one, with
 * the toggle drawn `compact` (icon only) because it covers a sticker there.
 */
export function peekTogglePlacement(
  stickers: { x: number; y: number }[],
  taken: PeekToggleCorner[] = [],
  boxWidth?: number
): { corner: PeekToggleCorner; compact: boolean } {
  const free = PREFERENCE.filter((corner) => !taken.includes(corner));
  const corners = free.length ? free : PREFERENCE;
  const near = nearX(boxWidth);
  const clear = corners.find((corner) => {
    const c = cornerPoint(corner);
    return stickers.every(({ x, y }) => Math.abs(x - c.x) >= near || Math.abs(y - c.y) >= NEAR_Y);
  });
  if (clear) return { corner: clear, compact: false };

  const nearest = (corner: PeekToggleCorner) => {
    const c = cornerPoint(corner);
    return Math.min(...stickers.map(({ x, y }) => Math.hypot(x - c.x, y - c.y)));
  };
  return {
    corner: corners.reduce((best, corner) => (nearest(corner) > nearest(best) ? corner : best)),
    compact: true,
  };
}
