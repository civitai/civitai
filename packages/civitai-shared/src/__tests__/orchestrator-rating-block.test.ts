import { describe, expect, it } from 'vitest';
import { ratingBlock, withheldByRating } from '../orchestrator-rating-block';

describe('ratingBlock', () => {
  it('names a private generation above PG-13 first, whatever the cap', () => {
    expect(ratingBlock({ nsfwLevel: 'r', nsfwCap: 'pg13', privateGeneration: true })).toBe(
      'privateGen'
    );
    // The provider's own moderation ('na') and the private levels pass.
    for (const nsfwLevel of ['na', 'pg', 'pg13'])
      expect(ratingBlock({ nsfwLevel, privateGeneration: true })).toBeNull();
  });

  it("blocks above the request's cap, case-insensitively, and never an unrated output", () => {
    expect(ratingBlock({ nsfwLevel: 'PG13', nsfwCap: 'PG' })).toBe('nsfwCapped');
    expect(ratingBlock({ nsfwLevel: 'pg13', nsfwCap: 'pg13' })).toBeNull();
    expect(ratingBlock({ nsfwLevel: null, nsfwCap: 'pg' })).toBeNull();
    expect(ratingBlock({ nsfwLevel: 'na', nsfwCap: 'pg' })).toBeNull();
  });

  it('calls R and above mature, and leaves whether that blocks to the caller', () => {
    expect(ratingBlock({ nsfwLevel: 'r' })).toBe('mature');
    expect(ratingBlock({ nsfwLevel: 'XXX' })).toBe('mature');
    expect(withheldByRating({ nsfwLevel: 'x', allowMatureContent: true })).toBeNull();
    expect(withheldByRating({ nsfwLevel: 'x', allowMatureContent: false })).toBe('mature');
    expect(withheldByRating({ nsfwLevel: 'x', nsfwCap: 'r', allowMatureContent: true })).toBe(
      'nsfwCapped'
    );
  });
});
