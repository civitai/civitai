import { describe, expect, it } from 'vitest';
import { BLOCK_REASONS, offeredAnswers } from './block-reasons';

it('lists the five reasons of the original game, in order', () => {
  expect(BLOCK_REASONS.map((r) => r.label)).toEqual([
    'Inappropriate Minors',
    'Realistic Minors',
    'Depicts Real Person',
    'Bestiality',
    'Other',
  ]);
});

describe('offeredAnswers', () => {
  const options = ['16', '32'].map((value) => ({ value }));

  it('leaves Blocked out of the rating question only', () => {
    expect(offeredAnswers('knights.image.nsfwLevel', options)).toEqual([{ value: '16' }]);
    expect(offeredAnswers('knights.image.other', options)).toEqual(options);
  });
});
