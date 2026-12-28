import { describe, expect, it } from 'vitest';
import {
  minorReviewAnsweredMessage,
  minorReviewAnsweredNotification,
} from '../minor-review-activity';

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

// nsfwLevel: PG 1, PG-13 2, R 4, X 8; 0 unrated, null unread.
describe('minorReviewAnsweredNotification', () => {
  const linkFor = (nsfwLevel: number | null) =>
    minorReviewAnsweredNotification({
      imageId: 7,
      kept: true,
      ruledAt: new Date('2026-12-16T20:00:00Z'),
      nsfwLevel,
      redBaseUrl: 'https://civitai.red',
    }).details.url;

  it('leaves a PG or PG-13 image on its civitai.com path', () => {
    expect([1, 2, 3].map(linkFor)).toEqual([undefined, undefined, undefined]);
  });

  it('sends a mature, mixed, unrated or unread image to .red', () => {
    const red = 'https://civitai.red/images/7';
    expect([4, 8, 6, 0, null].map(linkFor)).toEqual([red, red, red, red, red]);
  });
});
