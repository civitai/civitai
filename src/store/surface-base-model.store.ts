import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { getSurfaceKeyFor } from '@civitai/shared/basemodel2';
import { pickSurfaceBaseModel } from '~/shared/generation/config/workflow-availability';

export const useSurfaceBaseModelStore = create<{ lastUsed: Record<string, string> }>()(
  persist(() => ({ lastUsed: {} }), {
    name: 'surface-base-models',
    storage: createJSONStorage(() => localStorage),
    version: 1,
  })
);

export function trackSurfaceBaseModel(baseModel: string | undefined) {
  const surface = getSurfaceKeyFor(baseModel);
  if (!surface || !baseModel) return;
  if (useSurfaceBaseModelStore.getState().lastUsed[surface] === baseModel) return;
  useSurfaceBaseModelStore.setState((state) => ({
    lastUsed: { ...state.lastUsed, [surface]: baseModel },
  }));
}

export function baseModelForSurface(surface: string, workflow?: string): string | undefined {
  return pickSurfaceBaseModel(
    surface,
    workflow,
    useSurfaceBaseModelStore.getState().lastUsed[surface]
  );
}
