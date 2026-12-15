import type { MutationCacheNotifyEvent } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useQueryUserCosmetics } from '~/components/Cosmetics/cosmetics.util';
import { resolveOwnedStickers, useOwnedSticker } from '~/components/Sticker/sticker.util';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { useStickerPlacementDraftStore } from '~/store/sticker-placement-draft.store';
import type { TreeFarmTree } from './tree-farm.types';
import { useTreeFarmLineIsLive } from './tree-farm-live';
import { useTreeFarmImagesStore } from './tree-farm.store';
import { defaultSpot } from '~/shared/utils/tree-farm-spot';
import { scaleForContent } from '~/shared/utils/sticker-placement';

/** Puts an ornament on a tree as a draft at its default spot, ready to drag and place. */
export function startHang(tree: TreeFarmTree, cosmeticId: number, contentScale?: number) {
  const { open, beginOnce, closeTray } = useStickerPlacementDraftStore.getState();
  const { ornamentScale } = useTreeFarmImagesStore.getState();
  open(tree.imageId);
  beginOnce(
    cosmeticId,
    defaultSpot(tree.ornaments),
    scaleForContent(ornamentScale.max, contentScale),
    undefined,
    scaleForContent(ornamentScale.default, contentScale)
  );
  // `open` raises the sticker tray; the ornaments under the tree are the picker.
  closeTray();
}

export const treeElementId = (tree: Pick<TreeFarmTree, 'treeId'>) =>
  `tree-farm-tree-${tree.treeId}`;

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
 * its success on a tree's image and refresh the player's ornaments, and the tree counts unless the
 * line is live. The ornaments are re-read always: a stale tray offers one the server then refuses.
 */
export function useRefreshAfterHang(trees: TreeFarmTree[]) {
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  const live = useRef(false);
  live.current = useTreeFarmLineIsLive();
  const key = trees.map((t) => t.imageId).join(',');
  useEffect(() => {
    const ids = new Set(trees.map((t) => t.imageId));
    return queryClient.getMutationCache().subscribe((event) => {
      if (!isTreeHang(event, ids)) return;
      if (!live.current) void utils.treeFarm.getLine.invalidate();
      void utils.treeFarm.getMine.invalidate();
      void utils.treeFarm.getMyPrivate.invalidate();
      void utils.treeFarm.getProfileTree.invalidate();
      void utils.treeFarm.getReadyCount.invalidate();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryClient, utils, key]);
}

/**
 * The draft draws its ornament from the player's owned cosmetics. One claimed after they were last
 * read is missing, and drafting it would draw nothing, so read them again first; false (after
 * `onMissing`) if it is still missing, e.g. replica lag.
 */
export async function ensureOrnamentOwned(
  cosmeticId: number,
  ownedIds: number[],
  refetchOwnedIds: () => Promise<number[]>,
  onMissing: () => void
) {
  if (ownedIds.includes(cosmeticId)) return true;
  if ((await refetchOwnedIds()).includes(cosmeticId)) return true;
  onMissing();
  return false;
}

export function useEnsureOrnamentOwned() {
  const { sticker } = useOwnedSticker({ includeOrnaments: true });
  const { refetch } = useQueryUserCosmetics();
  return (cosmeticId: number) =>
    ensureOrnamentOwned(
      cosmeticId,
      sticker.map((s) => s.id),
      async () =>
        resolveOwnedStickers((await refetch()).data?.sticker ?? [], true).map((s) => s.id),
      () =>
        showErrorNotification({
          title: 'Ornament not ready',
          error: new Error('We could not load your ornament. Reload the page and try again.'),
        })
    );
}
