import { describe, expect, it } from 'vitest';
import { minorReviewAnsweredMessage } from '../minor-review-activity';

describe('minorReviewAnsweredMessage', () => {
  it('gives a kept flag the date the cooldown ends', () => {
    expect(minorReviewAnsweredMessage(true, '2026-12-16T20:00:00Z')).toBe(
      'A moderator reviewed the minor flag on your image and kept it. You can ask for another review after December 23rd.'
    );
  });

  it('names the year when the cooldown ends in the next one', () => {
    expect(minorReviewAnsweredMessage(true, '2026-12-28T20:00:00Z')).toMatch(
      /after January 4th, 2027\.$/
    );
  });

  it('says only that a removed flag was removed', () => {
    expect(minorReviewAnsweredMessage(false, '2026-12-16T20:00:00Z')).toBe(
      'A moderator reviewed the minor flag on your image and removed it.'
    );
  });
});
