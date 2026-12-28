/** The cosmetic standard: at least this share of the avatar has to stay visible under a frame. */
export const FRAME_VISIBLE_STANDARD = 50;

/** Frame offsets are authored at this avatar size (see `decorationFrameStyle`). */
export const FRAME_MEASURE_SIZE = 96;

/**
 * Percent of a round avatar left visible under a frame, from the frame's RGBA pixels drawn over a
 * `size`×`size` square. A pixel counts as covered when it is more than half opaque.
 */
export function avatarVisiblePercent(rgba: ArrayLike<number>, size: number) {
  const radius = size / 2;
  let inside = 0;
  let covered = 0;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - radius;
      const dy = y + 0.5 - radius;
      if (dx * dx + dy * dy > radius * radius) continue;
      inside++;
      if (rgba[(y * size + x) * 4 + 3] > 128) covered++;
    }
  return inside ? Math.round(100 * (1 - covered / inside)) : 100;
}
