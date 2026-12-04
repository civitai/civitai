import { create } from 'zustand';

/** Image ids the client knows are Tree Farm trees, set by whatever opens one for hanging. */
export const useTreeFarmImagesStore = create<{
  ids: ReadonlySet<number>;
  mark: (id: number) => void;
}>((set) => ({
  ids: new Set<number>(),
  mark: (id) => set((s) => (s.ids.has(id) ? s : { ids: new Set(s.ids).add(id) })),
}));

export const useIsTreeFarmImage = (imageId?: number) =>
  useTreeFarmImagesStore((s) => imageId != null && s.ids.has(imageId));
