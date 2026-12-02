import { describe, expect, it } from 'vitest';
import {
  articleIngestionErrorReason,
  ingestionBlockedNotice,
  ingestionErrorNotice,
} from '~/shared/utils/article-ingestion-error';

describe('articleIngestionErrorReason', () => {
  it.each([
    [{ errorImages: 0, missingImages: 0, textError: false }, null],
    [{ errorImages: 2, missingImages: 0, textError: false }, '2 image(s) could not be scanned'],
    [{ errorImages: 0, missingImages: 1, textError: false }, null],
    [
      { errorImages: 0, missingImages: 1, textError: true },
      'the text check could not finish. 1 image(s) could not be found and are left out of the article',
    ],
    [
      { errorImages: 1, missingImages: 1, textError: true },
      '1 image(s) could not be scanned and the text check could not finish. 1 image(s) could not be found and are left out of the article',
    ],
  ])('%o: %s', (input, reason) => {
    expect(articleIngestionErrorReason(input)).toBe(reason);
  });
});

describe('ingestionErrorNotice', () => {
  it('promises a retry only while the retries still run', () => {
    expect(ingestionErrorNotice({ reason: 'x', retrying: true, imagesFailed: true })).toContain(
      'retry automatically'
    );
    expect(
      ingestionErrorNotice({ reason: 'x', retrying: false, imagesFailed: true })
    ).not.toContain('retry');
  });

  it('names no scan failure for an article held for review', () => {
    expect(
      ingestionErrorNotice({ reason: null, retrying: true, imagesFailed: false })
    ).not.toContain('could not finish');
  });

  it.each([true, false])('names no images for a text-only failure (retrying: %s)', (retrying) => {
    const reason = articleIngestionErrorReason({
      errorImages: 0,
      missingImages: 0,
      textError: true,
    });
    expect(ingestionErrorNotice({ reason, retrying, imagesFailed: false })).not.toMatch(/image/i);
  });

  it('offers a rescan when an image failed', () => {
    expect(ingestionErrorNotice({ reason: 'x', retrying: false, imagesFailed: true })).toContain(
      'rescan the affected images'
    );
  });
});

describe('ingestionBlockedNotice', () => {
  it('names no images when only the text was blocked', () => {
    const notice = ingestionBlockedNotice({ blockedImages: 0, textBlocked: true });
    expect(notice).toContain('text');
    expect(notice).not.toMatch(/image/i);
  });

  it.each([
    [{ blockedImages: 2, textBlocked: false }, /images/, /text/],
    [{ blockedImages: 1, textBlocked: true }, /text and one or more of its images/, null],
    [{ blockedImages: undefined, textBlocked: undefined }, /content/, /image|text/],
  ])('%o', (input, has, hasNot) => {
    const notice = ingestionBlockedNotice(input);
    expect(notice).toMatch(has);
    if (hasNot) expect(notice).not.toMatch(hasNot);
  });
});
