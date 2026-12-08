import { describe, expect, it } from 'vitest';
import { defaultHotRankPicks } from '../hot-rank-chart';

describe('defaultHotRankPicks', () => {
  it("opens on the five best current ranks, best first, among models with a line", () => {
    const ranks = { 1: 900, 2: 5, 3: 70, 4: 12, 5: 3000, 6: 40, 7: 1 };
    const history = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] }; // 7 is past the history cap

    expect(defaultHotRankPicks(ranks, history)).toEqual([2, 4, 6, 3, 1]);
  });
});
