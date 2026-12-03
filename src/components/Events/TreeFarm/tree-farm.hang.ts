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
