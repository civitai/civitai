import type { MutationCacheNotifyEvent } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { trpc } from '~/utils/trpc';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import type { TreeFarmTree } from './tree-farm.types';
import { defaultSpot } from './tree-farm.utils';

/**
 * Puts an ornament on a tree as a draft at its default spot, ready to drag and place. The one way
 * any entry point starts a hang.
 */
export function startHang(tree: TreeFarmTree, cosmeticId: number) {
  const { open, begin, closeTray } = useStickerPlacementDraftStore.getState();
  open(tree.imageId);
  begin(cosmeticId, defaultSpot(tree.ornaments));
  // `open` raises the sticker tray; the ornaments under the tree are the picker.
  closeTray();
}

export const treeElementId = (tree: TreeFarmTree) => `tree-farm-tree-${tree.treeId}`;

/** Starts a hang from outside the line (the ornaments section) and brings the tree into view. */
export function startHangAndReveal(tree: TreeFarmTree, cosmeticId: number) {
  startHang(tree, cosmeticId);
  document
    .getElementById(treeElementId(tree))
    ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** A finished sticker placement on one of these tree images. */
export function isTreeHang(event: MutationCacheNotifyEvent, treeImageIds: ReadonlySet<number>) {
  if (event.type !== 'updated' || event.action.type !== 'success') return false;
  const key = event.mutation.options.mutationKey?.flat() ?? [];
  if (!key.includes('placement') || !key.includes('createSticker')) return false;
  const imageId = (event.mutation.state.variables as { imageId?: number } | undefined)?.imageId;
  return imageId != null && treeImageIds.has(imageId);
}

/**
 * Hanging goes through the ordinary sticker placement, which knows nothing about trees: watch for
 * its success on a tree's image and refresh the tree counts and the player's ornaments.
 */
export function useRefreshAfterHang(trees: TreeFarmTree[]) {
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  const key = trees.map((t) => t.imageId).join(',');
  useEffect(() => {
    const ids = new Set(trees.map((t) => t.imageId));
    return queryClient.getMutationCache().subscribe((event) => {
      if (!isTreeHang(event, ids)) return;
      void utils.treeFarm.getLine.invalidate();
      void utils.treeFarm.getMine.invalidate();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, utils, key]);
}
