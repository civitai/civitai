import { describe, expect, it } from 'vitest';
import type { ShowcaseStagedItem } from '~/components/Profile/Folders/folder-showcase';
import {
  moveShowcased,
  showcaseIds,
  toggleShowcased,
} from '~/components/Profile/Folders/folder-showcase';

const item = (id: number, showcased = false, saved = true): ShowcaseStagedItem => ({
  type: 'Image',
  id,
  showcased,
  ...(saved ? { collectionItemId: id * 10 } : {}),
});

// The editor's list as the server returns it: the card's items first, in card order.
const staged = () => [item(1, true), item(2, true), item(3, true), item(4), item(5)];

describe('folder card order', () => {
  it('saves the card in the order it was dragged to, the first as the cover', () => {
    const list = moveShowcased(staged(), 'Image-3', 'Image-1');
    expect(showcaseIds(list)).toEqual([30, 10, 20]);
  });

  it('ignores a drop onto an item that is not on the card', () => {
    expect(showcaseIds(moveShowcased(staged(), 'Image-1', 'Image-5'))).toEqual([10, 20, 30]);
  });

  it('adds a newly starred item at the end of the card, even with unsaved adds listed first', () => {
    const list = [item(9, false, false), ...staged()];
    const target = list.find((entry) => entry.id === 5) as ShowcaseStagedItem;
    expect(showcaseIds(toggleShowcased(list, target))).toEqual([10, 20, 30, 50]);
  });

  it('moves a re-starred item from among the card to its end', () => {
    const list = staged();
    const unstarred = toggleShowcased(list, list[0]);
    const target = unstarred.find((entry) => entry.id === 1) as ShowcaseStagedItem;
    expect(showcaseIds(toggleShowcased(unstarred, target))).toEqual([20, 30, 10]);
  });

  it('drops an un-starred item from the card and keeps the rest in order', () => {
    const list = staged();
    expect(showcaseIds(toggleShowcased(list, list[0]))).toEqual([20, 30]);
  });

  it('leaves an unsaved item off what is saved', () => {
    expect(showcaseIds([item(1, true), item(2, true, false)])).toEqual([10]);
  });
});
