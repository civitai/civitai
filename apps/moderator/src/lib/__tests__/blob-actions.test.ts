import { describe, expect, it } from 'vitest';
import { blockedByCeiling, isReviewVerdict } from '../blob-actions';

describe('blockedByCeiling', () => {
  it.each([
    ['X', 'PG13', true],
    ['r', 'pg13', true],
    ['PG13', 'PG13', false],
    ['PG', 'PG13', false],
    ['X', null, false],
    [null, 'PG13', false],
  ])('a %s blob under a %s ceiling is held back: %s', (level, ceiling, held) => {
    expect(blockedByCeiling(level, ceiling)).toBe(held);
  });
});

describe('isReviewVerdict', () => {
  it('offers Not CSAM and Flag, never CSAM', () => {
    expect(isReviewVerdict('notCsam')).toBe(true);
    expect(isReviewVerdict('flagged')).toBe(true);
    expect(isReviewVerdict('csam')).toBe(false);
    expect(isReviewVerdict('unreviewed')).toBe(false);
  });
});
