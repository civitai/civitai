/**
 * The surfaces picked in the generation form or generated with, most recent first: the base model
 * picker's Recent tab. Stored under its old name: the picker's keys were already surface keys, and
 * a split family's key recorded on submit matches no surface, so it drops out of the tab.
 */

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

/** Where the list lived before this store; read once so nobody's recents reset. */
const LEGACY_KEY = 'generation-recent-ecosystems';

function readLegacy(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LEGACY_KEY) ?? '[]');
    return Array.isArray(value)
      ? value.filter((key): key is string => typeof key === 'string')
      : [];
  } catch {
    return [];
  }
}

export const useRecentSurfacesStore = create<{ recent: string[] }>()(
  persist(() => ({ recent: typeof window === 'undefined' ? [] : readLegacy() }), {
    name: 'recent-ecosystems',
    storage: createJSONStorage(() => localStorage),
    version: 1,
  })
);

/** Moves a surface to the front of the list. */
export function trackRecentSurface(surface: string) {
  useRecentSurfacesStore.setState((state) => ({
    recent: [surface, ...state.recent.filter((key) => key !== surface)],
  }));
}
