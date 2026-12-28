import { describe, expect, it } from 'vitest';
import { BLOB_ACTIONS, blockedByCeiling, isReviewVerdict } from '../blob-actions';
import { WORKFLOW_REFUND } from '../workflow-refund';

// What ships on: re-rating and refunds (so Overturn) passed their live tests. Release has not had
// one, and review verdicts wait on what each triggers in the orchestrator.
describe('the switches as committed', () => {
  it('turns on re-rating and refunds, and leaves release and review off', () => {
    expect({
      rerate: BLOB_ACTIONS.rerate.ready,
      refund: WORKFLOW_REFUND.ready,
      release: BLOB_ACTIONS.release.ready,
      review: BLOB_ACTIONS.review.ready,
    }).toEqual({ rerate: true, refund: true, release: false, review: false });
  });
});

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
