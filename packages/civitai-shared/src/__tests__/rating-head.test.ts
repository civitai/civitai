import { describe, expect, it } from 'vitest';
import { parseRatingHead, ratingHeadSha, scoreRatingHead } from '../rating-head';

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

describe('ratingHeadSha', () => {
  const sha = (raw: string) => ratingHeadSha(parseRatingHead(JSON.parse(raw)));
  const compact = '{"classes":["a","b"],"dimensions":2,"W":[1,0,0,0,1,1]}';

  // The moderator app holds its own copy of the head's env value; formatting must not read as drift.
  it('is the same for the same weights however the JSON is written', () => {
    const reformatted =
      '{ "W": [1.0, 0, 0e0, 0, 1, 1.00],\n  "dimensions": 2, "classes": ["a", "b"] }';
    expect(sha(reformatted)).toBe(sha(compact));
    expect(sha(compact)).toMatch(/^[0-9a-f]{12}$/);
  });

  it('changes when one weight changes', () => {
    expect(sha('{"classes":["a","b"],"dimensions":2,"W":[1,0,0,0,1,1.5]}')).not.toBe(sha(compact));
  });
});
