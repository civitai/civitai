import { describe, expect, it } from 'vitest';
import {
  imageWithStickersUrl,
  STICKER_HIGHLIGHT_PARAM,
  stickerHighlightRequested,
} from '~/components/Placement/queue-routes';
import { groupCivchanHangs } from '../TreeFarmCivchanHangs';

const hang = (placementId: number, imageId: number, removed = false) => ({
  placementId,
  cosmeticId: 1,
  imageId,
  imageUrl: 'u',
  treeNumber: 7,
  removed,
});

describe('groupCivchanHangs', () => {
  it('groups by tree in first-seen order and rings only the hangs still on it', () => {
    const trees = groupCivchanHangs([hang(5, 20), hang(4, 10, true), hang(3, 20), hang(2, 10)]);
    expect(trees.map((t) => [t.imageId, t.hangs.length, t.liveIds])).toEqual([
      [20, 2, [5, 3]],
      [10, 2, [2]],
    ]);
  });
});

describe('the highlight link', () => {
  it('reads back the ids it wrote, and drops what is not an id', () => {
    const url = new URL(imageWithStickersUrl(9, [5, 3]), 'https://x');
    expect(url.pathname).toBe('/images/9');
    expect(url.searchParams.get('stickers')).toBe('1');
    expect(stickerHighlightRequested(url.searchParams.get(STICKER_HIGHLIGHT_PARAM)!)).toEqual([
      5, 3,
    ]);
    expect(stickerHighlightRequested('5,x,-1,0,2.5,8')).toEqual([5, 8]);
    expect(imageWithStickersUrl(9)).toBe('/images/9?stickers=1');
  });
});
