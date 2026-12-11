import { create } from 'zustand';
import type { TreeOrnamentScale } from '~/shared/constants/treefarm2026.constants';
import { TREE_ORNAMENT_SCALE } from '~/shared/constants/treefarm2026.constants';

type TreeSource = 'line' | 'private';

/**
 * Image ids the client knows are Tree Farm trees, which of them still take ornaments, and the
 * ornament sizes the line last reported.
 */
export const useTreeFarmImagesStore = create<{
  ids: ReadonlySet<number>;
  /** Trees on the line with room left. A full tree, or one that has shipped, is in `ids` only. */
  open: ReadonlySet<number>;
  /** Open trees by the section that drew them: the line, and the player's private trees. */
  openBy: Readonly<Record<TreeSource, ReadonlySet<number>>>;
  syncLine: (
    trees: readonly { imageId: number; status: 'line' | 'full' }[],
    source?: TreeSource
  ) => void;
  ornamentScale: TreeOrnamentScale;
  setOrnamentScale: (scale: TreeOrnamentScale | undefined) => void;
}>((set) => ({
  ids: new Set<number>(),
  open: new Set<number>(),
  openBy: { line: new Set<number>(), private: new Set<number>() },
  // A tree stays known once seen, so its ornaments keep drawing after it fills or ships.
  syncLine: (trees, source = 'line') =>
    set((s) => {
      const ids = new Set(s.ids);
      trees.forEach((t) => ids.add(t.imageId));
      const openBy = {
        ...s.openBy,
        [source]: new Set(trees.filter((t) => t.status === 'line').map((t) => t.imageId)),
      };
      return { ids, openBy, open: new Set([...openBy.line, ...openBy.private]) };
    }),
  ornamentScale: TREE_ORNAMENT_SCALE,
  // A line read from an API pod still on the release before ornament sizes has no scale: keep the last one.
  setOrnamentScale: (scale) =>
    set((s) =>
      !scale || (s.ornamentScale.default === scale.default && s.ornamentScale.max === scale.max)
        ? s
        : { ornamentScale: scale }
    ),
}));

export const useIsTreeFarmImage = (imageId?: number) =>
  useTreeFarmImagesStore((s) => imageId != null && s.ids.has(imageId));

export const useIsOpenTreeFarmImage = (imageId?: number) =>
  useTreeFarmImagesStore((s) => imageId != null && s.open.has(imageId));
