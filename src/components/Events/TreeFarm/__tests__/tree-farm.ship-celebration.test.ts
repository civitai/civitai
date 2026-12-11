import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShippedTreeLabel } from '../tree-farm.ship-celebration';
import {
  createShipCelebrationQueue,
  SHIP_CELEBRATION_COOLDOWN_MS,
  SHIP_CELEBRATION_GATHER_MS,
  shipBannerText,
} from '../tree-farm.ship-celebration';

const tree = (treeId: number): ShippedTreeLabel => ({ treeId, number: treeId });

describe('createShipCelebrationQueue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('plays ships close together as one banner, then at most once per cooldown', () => {
    const played: number[][] = [];
    const queue = createShipCelebrationQueue((trees) => played.push(trees.map((t) => t.treeId)));

    queue.add([tree(1)]);
    vi.advanceTimersByTime(SHIP_CELEBRATION_GATHER_MS / 2);
    queue.add([tree(2), tree(1)]);
    vi.advanceTimersByTime(SHIP_CELEBRATION_GATHER_MS / 2);
    expect(played).toEqual([[1, 2]]);

    // Ships inside the cooldown wait for its end and share one banner.
    vi.advanceTimersByTime(2_000);
    queue.add([tree(3)]);
    vi.advanceTimersByTime(5_000);
    queue.add([tree(4)]);
    vi.advanceTimersByTime(SHIP_CELEBRATION_COOLDOWN_MS - 7_000 - 1);
    expect(played).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(played).toEqual([
      [1, 2],
      [3, 4],
    ]);

    // Long after the cooldown, a ship plays after the gather window alone.
    vi.advanceTimersByTime(SHIP_CELEBRATION_COOLDOWN_MS * 2);
    queue.add([tree(5)]);
    vi.advanceTimersByTime(SHIP_CELEBRATION_GATHER_MS);
    expect(played.at(-1)).toEqual([5]);
  });

  it('plays nothing after dispose', () => {
    const play = vi.fn();
    const queue = createShipCelebrationQueue(play);
    queue.add([tree(1)]);
    queue.dispose();
    vi.advanceTimersByTime(SHIP_CELEBRATION_COOLDOWN_MS);
    expect(play).not.toHaveBeenCalled();
  });
});

describe('shipBannerText', () => {
  it('names one tree, counts several', () => {
    expect(shipBannerText([tree(14)])).toBe('Tree #14 just shipped!');
    expect(shipBannerText([{ treeId: 9, number: null }])).toBe('A tree just shipped!');
    expect(shipBannerText([tree(1), tree(2), tree(3)])).toBe('3 trees just shipped!');
  });
});
