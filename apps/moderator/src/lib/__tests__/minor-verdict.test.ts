import { describe, expect, it } from 'vitest';
import {
  MINOR_CLEARS_CLASS,
  MINOR_SETS_CLASS,
  minorBulkAcceptLabel,
  minorPlainAcceptClass,
  minorPlainAcceptLabel,
  offersClearMinor,
} from '../minor-verdict';

// nsfwLevel: PG 1, PG-13 2, R 4, X 8.
describe('minorBulkAcceptLabel', () => {
  it('names an all-uphold batch as upholding the flag', () => {
    expect(minorBulkAcceptLabel([1, 2])).toBe('Set minor flag (2)');
  });

  it('names an all-clear batch as clearing the flag', () => {
    expect(minorBulkAcceptLabel([4, 8, 4])).toBe('Accept 3, not a minor (clears flag)');
  });

  it('says how a mixed batch splits, R counted with the clears', () => {
    expect(minorBulkAcceptLabel([1, 4, 2, 8, 2])).toBe('Accept 5: set flag on 3, clear 2 (R+)');
  });

  it('agrees with the single-image label at the R boundary', () => {
    expect(minorPlainAcceptLabel(2, true)).toBe('Uphold minor flag');
    expect(minorPlainAcceptLabel(4, true)).toBe('Accept, not a minor (clears flag)');
  });

  it('marks an unflagged image below R, since the plain Accept sets the flag there', () => {
    expect(minorPlainAcceptLabel(2, false)).toBe('Mark as minor');
    expect(minorPlainAcceptLabel(4, false)).toBe('Accept, not a minor (clears flag)');
  });
});

describe('offersClearMinor', () => {
  it('is redundant when every image is R+ and none is owner-flagged', () => {
    expect(offersClearMinor([4, 8], false)).toBe(false);
  });

  it('stays when any image is below R', () => {
    expect(offersClearMinor([4, 2], false)).toBe(true);
  });

  it('stays for an owner-flagged image, which the plain Accept refuses, even at R+', () => {
    expect(offersClearMinor([4], true)).toBe(true);
  });
});

describe('minorPlainAcceptClass', () => {
  it('is green only when every image is cleared by the plain Accept', () => {
    expect(minorPlainAcceptClass([4, 8])).toBe(MINOR_CLEARS_CLASS);
  });

  it('is amber when any image ends up flagged, so a mixed batch is amber', () => {
    expect(minorPlainAcceptClass([1])).toBe(MINOR_SETS_CLASS);
    expect(minorPlainAcceptClass([4, 2])).toBe(MINOR_SETS_CLASS);
  });
});
