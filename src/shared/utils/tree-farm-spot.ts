import { TREE_CAPACITY } from '~/shared/constants/treefarm2026.constants';

export type TreeSpot = { x: number; y: number };

/**
 * Where a freshly hung ornament lands before the player moves it (fractions of the tree): a
 * zig-zag down the tree, one step per ornament already on it, so a fuller tree starts lower.
 */
export function defaultSpot(hung: number) {
  const n = Math.max(0, Math.min(hung, TREE_CAPACITY - 1));
  const y = 0.2 + n * 0.03;
  const halfWidth = (0.34 * (y - 0.09)) / 0.83;
  const side = n % 2 === 0 ? -1 : 1;
  return { x: 0.5 + side * halfWidth * (0.3 + (n % 5) * 0.15), y };
}

const nearest = (spot: TreeSpot, existing: TreeSpot[]) =>
  existing.reduce(
    (min, o) => Math.min(min, Math.hypot(spot.x - o.x, spot.y - o.y)),
    Number.POSITIVE_INFINITY
  );

/**
 * Civchan's spot: the first zig-zag spot, in hanging order, at least `minGap` from every ornament
 * already on the tree; with none that far, the one furthest from its nearest ornament. First in order
 * rather than furthest keeps her trees filled top to bottom, as a person's are.
 */
export function pickAutoHangSpot(existing: TreeSpot[], minGap: number) {
  let best = defaultSpot(0);
  let bestGap = -1;
  for (let n = 0; n < TREE_CAPACITY; n++) {
    const spot = defaultSpot(n);
    const gap = nearest(spot, existing);
    if (gap >= minGap) return spot;
    if (gap > bestGap) [best, bestGap] = [spot, gap];
  }
  return best;
}
