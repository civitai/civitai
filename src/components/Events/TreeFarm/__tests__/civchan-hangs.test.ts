import { describe, expect, it } from 'vitest';
import {
  imageWithStickersUrl,
  STICKER_HIGHLIGHT_PARAM,
  stickerHighlightRequested,
} from '~/components/Placement/queue-routes';
import { civchanTreeTarget, groupCivchanHangs } from '../TreeFarmCivchanHangs';

const hang = (placementId: number, imageId: number, removed = false, treeStatus = 'line') => ({
  placementId,
  cosmeticId: 1,
  imageId,
  imageUrl: 'u' as string | null,
  treeId: imageId + 1,
  treeStatus,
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

describe('civchanTreeTarget', () => {
  // A line tree is a draft post: its image page 404s for a player, so it must never get an image link.
  it('sends a line tree to its place on the event page and a shipped one to its image page', () => {
    const [line] = groupCivchanHangs([hang(5, 20)]);
    expect(civchanTreeTarget(line)).toEqual({ kind: 'line', anchor: 'tree-farm-tree-21' });
    const [full] = groupCivchanHangs([hang(5, 20, false, 'full')]);
    expect(civchanTreeTarget(full)).toEqual({ kind: 'line', anchor: 'tree-farm-tree-21' });
    const [shipped] = groupCivchanHangs([
      hang(5, 20, false, 'shipped'),
      hang(4, 20, true, 'shipped'),
    ]);
    expect(civchanTreeTarget(shipped)).toEqual({
      kind: 'image',
      href: '/images/20?stickers=1&placements=5',
    });
  });

  it('gives no target to a tree whose hangs are all gone, or whose picture the server withheld', () => {
    expect(civchanTreeTarget(groupCivchanHangs([hang(5, 20, true)])[0])).toBeNull();
    expect(
      civchanTreeTarget(groupCivchanHangs([{ ...hang(5, 20), imageUrl: null }])[0])
    ).toBeNull();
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
