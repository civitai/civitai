import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

describe('minimax comfy steps under turbo', () => {
  it('turbo pins steps at 4; turning it off restores the standard value', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2vid', baseModel: 'MiniMax H3', prompt: 'x' });

    expect(store.getField('steps')?.value).toBe(30);
    store.set({ steps: 45 });

    store.set({ turbo: true });
    expect(store.getField('steps')?.value).toBe(4);
    expect(store.getField('steps')?.meta).toMatchObject({ min: 4, max: 4 });

    store.set({ turbo: false });
    expect(store.getField('steps')?.value).toBe(45);
  });

  it('a turbo remix carrying another step count submits 4', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow: 'txt2vid', baseModel: 'MiniMax H3', prompt: 'x', turbo: true });
    store.set({ steps: 20 });

    expect(store.getField('steps')?.value).toBe(4);
    const result = store.validate();
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toMatchObject({ turbo: true, steps: 4 });
  });
});
