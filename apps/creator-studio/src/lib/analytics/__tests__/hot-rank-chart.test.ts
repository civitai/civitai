import { describe, expect, it } from 'vitest';
import { defaultHotRankPicks, resolveHotRankPicks } from '../hot-rank-chart';

describe('defaultHotRankPicks', () => {
  it('opens on the five best current ranks, best first, among models with a line', () => {
    const ranks = { 1: 900, 2: 5, 3: 70, 4: 12, 5: 3000, 6: 40, 7: 1 };
    const history = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] }; // 7 is past the history cap

    expect(defaultHotRankPicks(ranks, history)).toEqual([2, 4, 6, 3, 1]);
  });
});

describe('resolveHotRankPicks', () => {
  const ranks = { 1: 5, 2: 10, 3: 20 };
  const history = { 1: [], 2: [], 3: [] };

  it('uses the defaults when nothing is saved', () => {
    expect(resolveHotRankPicks(null, ranks, history)).toEqual([1, 2, 3]);
  });

  it('keeps saved picks in the saved order and drops ones with no line', () => {
    expect(resolveHotRankPicks([3, 99, 1], ranks, history)).toEqual([3, 1]);
  });

  it('keeps a cleared chart cleared', () => {
    expect(resolveHotRankPicks([], ranks, history)).toEqual([]);
  });

  it('falls back to the defaults when no saved pick still has a line', () => {
    expect(resolveHotRankPicks([99], ranks, history)).toEqual([1, 2, 3]);
  });

  it('opens on the defaults for a stored value that is not a list of ids', () => {
    expect(resolveHotRankPicks({ 1: true }, ranks, history)).toEqual([1, 2, 3]);
    expect(resolveHotRankPicks(['1', '2'], ranks, history)).toEqual([1, 2, 3]);
  });
});
