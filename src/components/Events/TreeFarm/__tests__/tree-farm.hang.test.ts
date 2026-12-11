import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import { TREE_ORNAMENT_SCALE } from '~/shared/constants/treefarm2026.constants';
import { ensureOrnamentOwned, isTreeHang, startHang } from '../tree-farm.hang';
import { useTreeFarmImagesStore } from '../tree-farm.store';
import type { TreeFarmTree } from '../tree-farm.types';
import { defaultSpot } from '~/shared/utils/tree-farm-spot';

const tree = (ornaments: number) =>
  ({ treeId: 1, slot: 0, imageId: 77, ornaments, status: 'line' } as TreeFarmTree);

describe('startHang', () => {
  beforeEach(() => {
    useStickerPlacementDraftStore.getState().close();
    useTreeFarmImagesStore.getState().setOrnamentScale(TREE_ORNAMENT_SCALE);
  });

  it('targets the tree and drafts the ornament at the default spot for its fill', () => {
    startHang(tree(6), 4881);
    const { targetImageId, drafts, trayOpen } = useStickerPlacementDraftStore.getState();
    expect(targetImageId).toBe(77);
    expect(trayOpen).toBe(false);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ imageId: 77, cosmeticId: 4881, ...defaultSpot(6) });
  });

  it('starts a tall ornament smaller and a squat one larger, so their art spans the same length', () => {
    startHang(tree(0), 1, 1.5);
    startHang(tree(1), 2, 0.8);
    const [tall, squat] = useStickerPlacementDraftStore.getState().drafts;
    expect(tall.scale).toBeCloseTo(TREE_ORNAMENT_SCALE.default / 1.5);
    expect(squat.scale).toBeCloseTo(TREE_ORNAMENT_SCALE.default / 0.8);
  });

  it('starts the ornament at the size the line reported, not the sticker default', () => {
    startHang(tree(0), 1);
    expect(useStickerPlacementDraftStore.getState().drafts[0].scale).toBe(
      TREE_ORNAMENT_SCALE.default
    );

    useStickerPlacementDraftStore.getState().close();
    useTreeFarmImagesStore.getState().setOrnamentScale({ default: 0.12, max: 0.1 });
    startHang(tree(0), 1);
    // Never above the ceiling, even when a hand-edited row says otherwise.
    expect(useStickerPlacementDraftStore.getState().drafts[0].scale).toBe(0.1);

    // The ceiling shrinks with the art too: a tall ornament stops at max / contentScale.
    useStickerPlacementDraftStore.getState().close();
    startHang(tree(0), 1, 1.5);
    expect(useStickerPlacementDraftStore.getState().drafts[0].scale).toBeCloseTo(0.1 / 1.5);
  });

  it('keeps the last ornament size when the line comes back without one', () => {
    useTreeFarmImagesStore.getState().setOrnamentScale({ default: 0.07, max: 0.12 });
    expect(() => useTreeFarmImagesStore.getState().setOrnamentScale(undefined)).not.toThrow();
    startHang(tree(0), 1);
    expect(useStickerPlacementDraftStore.getState().drafts[0].scale).toBe(0.07);
  });

  // A note was lost this way (12/07): two drafts of one ornament, the note typed into one
  // and Place pressed on the other. Do not let a second tap draft the same ornament again.
  it('tapping an ornament already drafted selects that draft instead of adding a second', () => {
    startHang(tree(0), 1);
    startHang(tree(0), 2);
    const first = useStickerPlacementDraftStore.getState().drafts[0];
    startHang(tree(0), 1);
    const { drafts, selectedDraftId } = useStickerPlacementDraftStore.getState();
    expect(drafts.map((d) => d.cosmeticId)).toEqual([1, 2]);
    expect(selectedDraftId).toBe(first.id);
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
