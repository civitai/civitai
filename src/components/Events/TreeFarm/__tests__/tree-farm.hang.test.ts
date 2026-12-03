import { beforeEach, describe, expect, it } from 'vitest';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { startHang } from '../tree-farm.hang';
import type { TreeFarmTree } from '../tree-farm.types';
import { defaultSpot } from '../tree-farm.utils';

const tree = (ornaments: number) =>
  ({ treeId: 1, slot: 0, imageId: 77, ornaments, status: 'line' } as TreeFarmTree);

describe('startHang', () => {
  beforeEach(() => useStickerPlacementDraftStore.getState().close());

  it('targets the tree and drafts the ornament at the default spot for its fill', () => {
    startHang(tree(6), 4881);
    const { targetImageId, drafts } = useStickerPlacementDraftStore.getState();
    expect(targetImageId).toBe(77);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ imageId: 77, cosmeticId: 4881, ...defaultSpot(6) });
  });

  it('starting on another tree drops the first draft rather than keeping two', () => {
    startHang(tree(0), 1);
    startHang({ ...tree(3), imageId: 78 }, 2);
    const { targetImageId, drafts } = useStickerPlacementDraftStore.getState();
    expect(targetImageId).toBe(78);
    expect(drafts.map((d) => d.cosmeticId)).toEqual([2]);
  });
});
