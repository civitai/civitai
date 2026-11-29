import { describe, expect, it } from 'vitest';
import { isImageSelectionEmpty, storedImageSelection } from '~/components/Comics/panel-selection';

describe("a regenerate's reference image selection", () => {
  it('opens with nothing selected, blocking Generate, when every stored image is withheld', () => {
    const selection = storedImageSelection({ selectedImageIds: [], selectionWithheld: true });
    expect(selection).toEqual([]);
    expect(isImageSelectionEmpty(selection)).toBe(true);
  });

  it('opens with every image selected when none was stored', () => {
    for (const metadata of [{ selectedImageIds: [] }, {}, null]) {
      const selection = storedImageSelection(metadata);
      expect(selection).toBeNull();
      expect(isImageSelectionEmpty(selection)).toBe(false);
    }
  });

  it('opens with the stored images that are still shown', () => {
    expect(storedImageSelection({ selectedImageIds: [11, 12] })).toEqual([11, 12]);
  });
});
