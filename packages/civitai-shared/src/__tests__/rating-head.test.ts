import { describe, expect, it } from 'vitest';
import { parseRatingHead, scoreRatingHead } from '../rating-head';

// Two classes over 2 dims: class a reads dim 0, class b reads dim 1, b carries a bias of 1.
const head = parseRatingHead({ classes: ['a', 'b'], dimensions: 2, W: [1, 0, 0, 0, 1, 1] });

describe('scoreRatingHead', () => {
  it('normalises the vector before the linear layer', () => {
    // [3, 4] normalises to [0.6, 0.8]; unnormalised logits would be [3, 5].
    const [pa, pb] = scoreRatingHead(head, [3, 4]);
    const za = 0.6;
    const zb = 0.8 + 1;
    expect(pa).toBeCloseTo(Math.exp(za) / (Math.exp(za) + Math.exp(zb)), 12);
    expect(pa + pb).toBeCloseTo(1, 12);
  });

  it('scores a zero vector on the biases alone', () => {
    const [pa] = scoreRatingHead(head, [0, 0]);
    expect(pa).toBeCloseTo(1 / (1 + Math.E), 12);
  });

  it('refuses a vector of the wrong size', () => {
    expect(() => scoreRatingHead(head, [1, 2, 3])).toThrow('3 dims');
  });
});

describe('parseRatingHead', () => {
  it('refuses W of the wrong length', () => {
    expect(() => parseRatingHead({ classes: ['a', 'b'], dimensions: 2, W: [1, 2, 3] })).toThrow(
      'W must hold 6'
    );
  });

  it('refuses a non-finite weight', () => {
    expect(() =>
      parseRatingHead({ classes: ['a', 'b'], dimensions: 1, W: [1, 0, 0, Number.NaN] })
    ).toThrow('finite');
  });
});
