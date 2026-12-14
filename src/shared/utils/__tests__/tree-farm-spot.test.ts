import { describe, expect, it } from 'vitest';
import { defaultSpot, pickAutoHangSpot } from '~/shared/utils/tree-farm-spot';

describe('defaultSpot', () => {
  it('starts near the top and lands lower as the tree fills, never leaving the tree', () => {
    const first = defaultSpot(0);
    const later = defaultSpot(12);
    expect(later.y).toBeGreaterThan(first.y);
    for (let n = 0; n <= 25; n++) {
      const spot = defaultSpot(n);
      expect(spot.x).toBeGreaterThan(0.1);
      expect(spot.x).toBeLessThan(0.9);
      expect(spot.y).toBeLessThan(0.85);
    }
  });
  it('alternates sides so neighbours do not stack', () => {
    expect(defaultSpot(0).x).not.toBeCloseTo(defaultSpot(1).x, 2);
  });
});

describe('pickAutoHangSpot', () => {
  it('takes the first zig-zag spot on an empty tree', () => {
    expect(pickAutoHangSpot([], 0.08)).toEqual(defaultSpot(0));
  });

  it('skips spots a person already hung near, keeping the zig-zag order', () => {
    const taken = [defaultSpot(0), defaultSpot(1)];
    const spot = pickAutoHangSpot(taken, 0.05);
    expect(spot).not.toEqual(defaultSpot(0));
    expect(spot).not.toEqual(defaultSpot(1));
    for (const o of taken) expect(Math.hypot(spot.x - o.x, spot.y - o.y)).toBeGreaterThan(0.05);
  });

  it('with every spot crowded, takes the one furthest from its nearest ornament', () => {
    const taken = Array.from({ length: 20 }, (_, n) => defaultSpot(n)).filter((_, n) => n !== 13);
    // No spot clears a gap this wide; spot 13 is the only one with nothing hung on it.
    expect(pickAutoHangSpot(taken, 0.5)).toEqual(defaultSpot(13));
  });
});
