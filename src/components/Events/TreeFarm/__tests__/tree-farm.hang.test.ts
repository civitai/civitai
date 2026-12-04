import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { ensureOrnamentOwned, isTreeHang, startHang } from '../tree-farm.hang';
import type { TreeFarmTree } from '../tree-farm.types';
import { defaultSpot } from '../tree-farm.utils';

const tree = (ornaments: number) =>
  ({ treeId: 1, slot: 0, imageId: 77, ornaments, status: 'line' } as TreeFarmTree);

describe('startHang', () => {
  beforeEach(() => useStickerPlacementDraftStore.getState().close());

  it('targets the tree and drafts the ornament at the default spot for its fill', () => {
    startHang(tree(6), 4881);
    const { targetImageId, drafts, trayOpen } = useStickerPlacementDraftStore.getState();
    expect(targetImageId).toBe(77);
    expect(trayOpen).toBe(false);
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

describe('isTreeHang', () => {
  const place = async (key: unknown[], imageId: number, ids: number[], fail = false) => {
    const client = new QueryClient();
    const seen: boolean[] = [];
    client.getMutationCache().subscribe((event) => seen.push(isTreeHang(event, new Set(ids))));
    await new MutationObserver(client, {
      mutationKey: key,
      mutationFn: async () => {
        if (fail) throw new Error('refused');
        return {};
      },
    })
      .mutate({ imageId } as never)
      .catch(() => undefined);
    return seen.some(Boolean);
  };
  const KEY = [['placement', 'createSticker']];

  it('fires once a placement on a tree image succeeds', async () => {
    expect(await place(KEY, 77, [77, 78])).toBe(true);
  });
  it('ignores a placement on any other image, another mutation, or a refused placement', async () => {
    expect(await place(KEY, 5, [77])).toBe(false);
    expect(await place([['placement', 'remove']], 77, [77])).toBe(false);
    expect(await place(KEY, 77, [77], true)).toBe(false);
  });
});

describe('ensureOrnamentOwned', () => {
  it('is true without re-reading when the ornament is already owned', async () => {
    const refetch = vi.fn(async () => [] as number[]);
    const onMissing = vi.fn();
    expect(await ensureOrnamentOwned(5, [5], refetch, onMissing)).toBe(true);
    expect(refetch).not.toHaveBeenCalled();
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('re-reads a missing ornament and is true once it shows up', async () => {
    const onMissing = vi.fn();
    expect(await ensureOrnamentOwned(5, [], async () => [5], onMissing)).toBe(true);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('reports and is false when it is still missing after the re-read', async () => {
    const onMissing = vi.fn();
    expect(await ensureOrnamentOwned(5, [], async () => [], onMissing)).toBe(false);
    expect(onMissing).toHaveBeenCalledOnce();
  });
});
