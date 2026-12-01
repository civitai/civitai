import { describe, expect, it } from 'vitest';
import { parseRatingHead } from '@civitai/shared/rating-head';
import {
  judgeCandidates,
  loadSelectorConfig,
  parsePreemptPolicy,
} from '~/server/services/curation-selector';

// Synthetic head, not real weights: class "a" reads dim 0, class "b" reads dim 1.
const head = parseRatingHead({ classes: ['a', 'b'], dimensions: 2, W: [4, 0, 0, 0, 4, 0] });
const policy = parsePreemptPolicy({ classes: ['b'], minProb: 0.9 }, head);

const judge = (ids: number[], gateKept: number[], vectors: Record<number, number[]>) =>
  judgeCandidates({
    ids,
    gateKept: new Set(gateKept),
    vectors: new Map(Object.entries(vectors).map(([id, v]) => [Number(id), v])),
    head,
    policy,
  });

// The four outcomes, each with a control, are pinned through runSelector
// (curation-selector.service.test.ts); these are the two rules only this layer decides.
describe('judgeCandidates', () => {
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

describe('loadSelectorConfig', () => {
  const rawHead = JSON.stringify({ classes: ['a', 'b'], dimensions: 1, W: [1, 0, 0, 1] });
  const rawPolicy = JSON.stringify({ classes: ['b'], minProb: 0.5 });

  it('is null when either value is unset, so the run skips', () => {
    expect(loadSelectorConfig({ head: rawHead })).toBeNull();
    expect(loadSelectorConfig({ policy: rawPolicy })).toBeNull();
  });

  it('loads both when set', () => {
    expect(loadSelectorConfig({ head: rawHead, policy: rawPolicy })?.policy).toEqual({
      classes: ['b'],
      minProb: 0.5,
    });
  });

  it('throws on a malformed value rather than skipping quietly', () => {
    expect(() => loadSelectorConfig({ head: '{', policy: rawPolicy })).toThrow();
  });
});

describe('parsePreemptPolicy', () => {
  it('refuses a class the head does not have', () => {
    expect(() => parsePreemptPolicy({ classes: ['z'], minProb: 0.5 }, head)).toThrow('z');
  });
});
