import { describe, expect, it } from 'vitest';
import {
  isGenerateBlockedBySelection,
  isImageSelectionEmpty,
  selectionAfterMentionChange,
  storedImageSelection,
} from '~/components/Comics/panel-selection';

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

describe('the selection when the mentioned references change', () => {
  it('stays empty, still blocking Generate, when nothing was picked yet', () => {
    expect(selectionAfterMentionChange([], new Set(), [])).toEqual([]);
    expect(selectionAfterMentionChange([], new Set([5]), [])).toEqual([]);
    expect(selectionAfterMentionChange([], new Set(), [7])).toEqual([7]);
  });

  it('drops the images of a removed reference and takes in those of an added one', () => {
    expect(selectionAfterMentionChange([1, 2], new Set([1]), [7])).toEqual([2, 7]);
  });

  it('falls back to every image when removing a reference empties a picked selection', () => {
    expect(selectionAfterMentionChange([1], new Set([1]), [])).toBeNull();
  });
});

describe('whether Generate waits on a pick', () => {
  it('waits only while the picker is shown and nothing is picked', () => {
    expect(isGenerateBlockedBySelection(true, [])).toBe(true);
    expect(isGenerateBlockedBySelection(true, null)).toBe(false);
    expect(isGenerateBlockedBySelection(true, [1])).toBe(false);
    expect(isGenerateBlockedBySelection(false, [])).toBe(false);
  });
});
