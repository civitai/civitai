import { describe, expect, it } from 'vitest';
import { LISTING_PIECES } from '@civitai/app-assistant';
import { FLOOR_PROBLEM_CODES } from '~/shared/utils/listing-publish-floor';

/**
 * App Assistant holds a first submission to its REQUIRED listing pieces; a moderator cannot
 * approve a listing below the store's publish floor. If a floor code were not required by the
 * assistant, it would let a user submit a version no moderator can approve. The package cannot
 * import `src/`, so the parity is checked here.
 */
describe('App Assistant required listing pieces cover the publish floor', () => {
  const required = new Set(LISTING_PIECES.filter((p) => p.required).map((p) => p.code));

  it('the floor names at least one code (the check below is not vacuous)', () => {
    expect(FLOOR_PROBLEM_CODES.size).toBeGreaterThan(0);
  });

  it.each([...FLOOR_PROBLEM_CODES])('floor code %s is a required assistant piece', (code) => {
    expect(required.has(code as never)).toBe(true);
  });
});
