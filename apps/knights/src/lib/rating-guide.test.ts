import { describe, expect, it } from 'vitest';
import { levelCases, levelName } from './rating-guide';

describe('levelName', () => {
  it('names each rating level the way the guide does', () => {
    expect(['PG', 'PG-13', 'R', 'X', 'XXX', 'Blocked'].map(levelName)).toEqual([
      'Safe for all',
      'Suggestive',
      'Mature',
      'Explicit',
      'Hardcore',
      'Not allowed',
    ]);
  });

  it('falls back to no name for a label it does not know', () => {
    expect(levelName('?')).toBeNull();
  });
});

describe('levelCases', () => {
  it('places each edge case the moderation lead ruled on at its level, and nothing on X or Blocked', () => {
    expect(['PG', 'PG-13', 'R', 'X', 'XXX', 'Blocked'].map(levelCases)).toEqual([
      ["A man's bare chest when he isn't posing or sexualized"],
      ['Visible underwear or thong straps'],
      ['A bare butt seen from behind'],
      [],
      ['Lactation'],
      [],
    ]);
  });
});
