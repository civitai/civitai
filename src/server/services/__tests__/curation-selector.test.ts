import { describe, expect, it } from 'vitest';
import { parseRatingHead } from '@civitai/shared/rating-head';
import { judgeCandidates, parsePreemptPolicy } from '~/server/services/curation-selector';

// Synthetic head, not real weights: class "a" reads dim 0, class "b" reads dim 1.
const head = parseRatingHead({ classes: ['a', 'b'], dimensions: 2, W: [4, 0, 0, 0, 4, 0] });
const policy = parsePreemptPolicy({ classes: ['b'], minProb: 0.9 }, head);

const CONTROL = 1; // passes the gate, has a vector, scores "a": stays picked
const A = [1, 0];
const B = [0, 1];

const judge = (ids: number[], gateKept: number[], vectors: Record<number, number[]>) =>
  judgeCandidates({
    ids,
    gateKept: new Set(gateKept),
    vectors: new Map(Object.entries(vectors).map(([id, v]) => [Number(id), v])),
    head,
    policy,
  });

describe('judgeCandidates', () => {
  it('drops a gate-failed candidate and keeps the control', () => {
    const got = judge([CONTROL, 2], [CONTROL], { [CONTROL]: A, 2: A });
    expect(got).toEqual({ keep: [CONTROL], gateFailed: [2], noVector: [], preempt: [] });
  });

  it('drops a candidate with no vector and keeps the control', () => {
    const got = judge([CONTROL, 3], [CONTROL, 3], { [CONTROL]: A });
    expect(got).toEqual({ keep: [CONTROL], gateFailed: [], noVector: [3], preempt: [] });
  });

  it('pre-empts a candidate whose top class is a policy class, and keeps the control', () => {
    const got = judge([CONTROL, 4], [CONTROL, 4], { [CONTROL]: A, 4: B });
    expect(got).toEqual({ keep: [CONTROL], gateFailed: [], noVector: [], preempt: [4] });
  });

  it('keeps a policy-class candidate the head is not sure enough of', () => {
    // [1, 1.1] normalises to near-equal logits: top class "b" at well under 0.9.
    const got = judge([5], [5], { 5: [1, 1.1] });
    expect(got).toEqual({ keep: [5], gateFailed: [], noVector: [], preempt: [] });
  });

  it('checks the gate before the vector, so a gate failure is never counted as no-vector', () => {
    const got = judge([6], [], {});
    expect(got.gateFailed).toEqual([6]);
    expect(got.noVector).toEqual([]);
  });
});

describe('parsePreemptPolicy', () => {
  it('refuses a class the head does not have', () => {
    expect(() => parsePreemptPolicy({ classes: ['z'], minProb: 0.5 }, head)).toThrow('z');
  });
});
