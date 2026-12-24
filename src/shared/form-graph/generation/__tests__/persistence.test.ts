import { describe, expect, it } from 'vitest';
import type { StorageAdapter } from 'form-graph';
import { generationHub } from '../hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

/**
 * The persistence scope layout (per-graph
 * scopes): family fields bucket per surface, seed/controlNets stay global, the
 * image/video text block lives at its own `text` address, audio prompts per
 * workflow, the base model selection buckets per output type, images per
 * workflow, and turbo-variant families refine cfg/steps per model version.
 */

const CTX: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

function captureAdapter(): StorageAdapter & { last: () => Record<string, unknown> } {
  let saved: Record<string, unknown> = {};
  return {
    load: () => saved,
    save: (intent) => {
      saved = intent as Record<string, unknown>;
    },
    last: () => saved,
  };
}

describe('scope layout through the store', () => {
  it('family fields bucket per surface; globals stay bare; base model per output', () => {
    const storage = captureAdapter();
    const store = generationHub.createStore({ ext: CTX, storage });
    store.set({ baseModel: 'SDXL 1.0', steps: 40, prompt: 'a cat', seed: 42, controlNets: [] });
    const saved = storage.last();
    expect(saved['steps@SDXL']).toBe(40);
    expect(saved['prompt@text']).toBe('a cat');
    expect(saved['seed']).toBe(42);
    expect(saved['baseModel@image']).toBe('SDXL 1.0');
    expect(saved['controlNets']).toEqual([]);
  });

  it('each surface bucket keeps its own memory across switches', () => {
    const store = generationHub.createStore({ ext: CTX, storage: captureAdapter() });
    store.set({ baseModel: 'SDXL 1.0', steps: 40 });
    store.set({ baseModel: 'Chroma' });
    store.set({ steps: 22 });
    store.set({ baseModel: 'SDXL 1.0' });
    expect((store.getSnapshot().state as { steps?: number }).steps).toBe(40);
    store.set({ baseModel: 'Chroma' });
    expect((store.getSnapshot().state as { steps?: number }).steps).toBe(22);
  });

  it('turbo-variant families refine cfg/steps per model version', () => {
    const storage = captureAdapter();
    const store = generationHub.createStore({ ext: CTX, storage });
    store.set({ baseModel: 'Boogu', model: 3050010, cfgScale: 1.5 });
    expect(storage.last()['cfgScale@Boogu/3050010']).toBe(1.5);
  });

  it('draft keeps its own steps per surface, leaving txt2img and the other SD surface intact', () => {
    const storage = captureAdapter();
    const store = generationHub.createStore({ ext: CTX, storage });
    const steps = () => (store.getSnapshot().state as { steps?: number }).steps;
    store.set({ workflow: 'txt2img', baseModel: 'SDXL 1.0', steps: 30 });
    store.set({ workflow: 'txt2img:draft' });
    store.set({ steps: 10 });
    expect(storage.last()['steps@txt2img:draft/SDXL']).toBe(10);

    store.set({ baseModel: 'SD 1.5' });
    expect(steps()).toBeLessThanOrEqual(8);
    store.set({ baseModel: 'SDXL 1.0' });
    expect(steps()).toBe(10);

    store.set({ workflow: 'txt2img' });
    expect(steps()).toBe(30);
  });

  it('images bucket per workflow', () => {
    const storage = captureAdapter();
    const store = generationHub.createStore({ ext: CTX, storage });
    store.set({ workflow: 'img2img', baseModel: 'SDXL 1.0' });
    const images = [{ url: 'https://example.com/a.png', width: 1216, height: 832 }];
    store.set({ images });
    expect(storage.last()['images@img2img']).toEqual(images);
  });

  it('a saved record REHYDRATES: scoped values restore, per bucket', () => {
    const stored: Record<string, unknown> = {
      workflow: 'txt2img',
      'baseModel@image': 'Chroma',
      'steps@Chroma': 22,
      'steps@SDXL': 40,
      prompt: 'a cat',
    };
    const adapter = { load: () => stored, save: () => undefined };
    const store = generationHub.createStore({ ext: CTX, storage: adapter });
    const state = store.getSnapshot().state as Record<string, unknown>;
    expect(state.surface).toBe('Chroma');
    expect(state.steps).toBe(22);
    expect(state.prompt).toBe('a cat');
    // switching families reads the OTHER bucket from the same record
    store.set({ baseModel: 'SDXL 1.0' });
    expect((store.getSnapshot().state as Record<string, unknown>).steps).toBe(40);
  });
});
