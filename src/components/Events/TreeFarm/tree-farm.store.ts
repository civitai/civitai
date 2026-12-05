import { create } from 'zustand';
import type { TreeOrnamentScale } from '~/shared/constants/treefarm2026.constants';
import { TREE_ORNAMENT_SCALE } from '~/shared/constants/treefarm2026.constants';

/**
 * Image ids the client knows are Tree Farm trees, set by whatever opens one for hanging, and the
 * ornament sizes the line last reported.
 */
export const useTreeFarmImagesStore = create<{
  ids: ReadonlySet<number>;
  mark: (id: number) => void;
  ornamentScale: TreeOrnamentScale;
  setOrnamentScale: (scale: TreeOrnamentScale | undefined) => void;
}>((set) => ({
  ids: new Set<number>(),
  mark: (id) => set((s) => (s.ids.has(id) ? s : { ids: new Set(s.ids).add(id) })),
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
