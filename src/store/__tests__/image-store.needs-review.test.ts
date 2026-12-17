import { describe, expect, it } from 'vitest';
import { mergeStoredImage } from '~/store/image.store';

// The review badge renders while `needsReview` is set; a moderation clears it in the store, and the
// page's loaded value must not show through, or the badge stays until a reload.
describe('a moderated review flag on the open page', () => {
  it('stays cleared over the flag the page loaded', () => {
    const image = mergeStoredImage(
      { id: 1, needsReview: 'minor', ingestion: 'Scanned' as const },
      { needsReview: null, ingestion: 'Scanned' }
    );
    expect(image.needsReview).toBeNull();
  });

  it('keeps the loaded flag when the store says nothing about it', () => {
    const image = mergeStoredImage({ id: 1, needsReview: 'minor' }, { nsfwLevel: 1 });
    expect(image.needsReview).toBe('minor');
  });
});
