/** The models the viewer opened most recently, latest first: the /models landing's Recently viewed row. */

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

export const RECENT_MODELS_LIMIT = 12;

export const useRecentModelsStore = create<{ ids: number[] }>()(
  persist(() => ({ ids: [] as number[] }), {
    name: 'recent-models',
    storage: createJSONStorage(() => localStorage),
    version: 1,
  })
);

/** Moves a model to the front of the list. */
export function trackRecentModel(id: number) {
  useRecentModelsStore.setState((state) => ({
    ids: [id, ...state.ids.filter((x) => x !== id)].slice(0, RECENT_MODELS_LIMIT),
  }));
}

export function removeRecentModel(id: number) {
  useRecentModelsStore.setState((state) => ({ ids: state.ids.filter((x) => x !== id) }));
}

export function clearRecentModels() {
  useRecentModelsStore.setState({ ids: [] });
}
