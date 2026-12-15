import { describe, expect, it } from 'vitest';
import {
  pageUploadRefusal,
  SEARCH_UPLOAD_REFUSED_MESSAGE,
  searchUploadRefusedTitle,
} from '../search-upload-refusal';

const PG = 1;
const R = 4;
const BLOCKED = 32;

describe('searchUploadRefusedTitle', () => {
  it("names a level the viewer's filters leave out", () => {
    expect(searchUploadRefusedTitle({ code: 'refused_upload_level', nsfwLevel: PG })).toBe(
      'This image is rated PG. Add PG to your filters to search with it.'
    );
    expect(searchUploadRefusedTitle({ code: 'refused_upload_level', nsfwLevel: R })).toContain(
      'rated R.'
    );
  });

  it.each(['minor', 'blocked', 'blob-blocked', 'timed-out', 'scan-failed'])(
    'never names a level for a %s refusal, even one carrying a level',
    (code) => {
      expect(searchUploadRefusedTitle({ code, nsfwLevel: PG })).toBe(SEARCH_UPLOAD_REFUSED_MESSAGE);
    }
  );

  it.each([
    ['no reason', undefined],
    ['a level mismatch without its level', { code: 'refused_upload_level' }],
    ['the Blocked level', { code: 'refused_upload_level', nsfwLevel: BLOCKED }],
    ['a combined level', { code: 'refused_upload_level', nsfwLevel: PG | R }],
  ])('keeps the generic line for %s', (_, refusal) => {
    expect(searchUploadRefusedTitle(refusal)).toBe(SEARCH_UPLOAD_REFUSED_MESSAGE);
  });
});

describe('pageUploadRefusal', () => {
  const uploadRefusal = { code: 'refused_upload_level', nsfwLevel: PG };

  it('reads the reason from a refused page only', () => {
    expect(pageUploadRefusal({ refused: true, uploadRefusal })).toEqual(uploadRefusal);
    expect(pageUploadRefusal({ refused: false, uploadRefusal })).toBeUndefined();
    expect(pageUploadRefusal(undefined)).toBeUndefined();
  });
});
