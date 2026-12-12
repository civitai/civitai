import { describe, expect, it } from 'vitest';
import { getSurfaceGeneratingBaseModels, getSurfaces } from '@civitai/shared/basemodel2';
import {
  getDefaultBaseModelForWorkflow,
  getWorkflowsFor,
} from '~/shared/generation/config/workflow-availability';
import type { GenerationCtx } from '~/shared/generation/context';
import { generationHub } from '../hub.graph';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

// A hub branches on `surface`, and a surface with no arm throws when the form resolves. Every
// surface a base model generates under must reach one, under every workflow that base model has.
describe('every generating surface', () => {
  it('reaches a hub arm under each listed workflow its base models offer', () => {
    let checked = 0;
    const missing = getSurfaces().flatMap((surface) =>
      getSurfaceGeneratingBaseModels(surface.key).flatMap((baseModel) =>
        getWorkflowsFor(baseModel)
          .filter((w) => getDefaultBaseModelForWorkflow(w.graphKey))
          .flatMap((w) => {
            const store = generationHub.createStore({ ext: EXT });
            try {
              store.set({ workflow: w.graphKey, baseModel } as never);
              const state = store.getSnapshot().state as { baseModel?: string; surface?: string };
              // A standalone workflow (upscale) has no selection, so no hub to branch.
              if (state.baseModel === undefined) return [];
              checked++;
              return state.surface === surface.key
                ? []
                : [`${baseModel} × ${w.graphKey} → ${state.surface}`];
            } catch (error) {
              return [`${baseModel} × ${w.graphKey}: ${(error as Error).message}`];
            }
          })
      )
    );
    expect(checked).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });
});
