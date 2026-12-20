import { describe, expect, it } from 'vitest';
import { normalizeSelection } from '~/shared/form-graph/generation/base-model';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { seedanceVersionIds } from '~/shared/form-graph/generation/video/seedance.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

function v26Store() {
  const store = generationHub.createStore({ ext: EXT });
  store.set(normalizeSelection({ workflow: 'txt2vid', ecosystem: 'Seedance', prompt: 'x' }));
  store.set({ model: { id: seedanceVersionIds['v2.6'], model: { type: 'Checkpoint' } } });
  return store;
}

describe('Seedance v2.6', () => {
  it('runs up to 30 seconds', () => {
    const store = v26Store();
    store.set({ duration: 30 });

    expect(store.getField('duration')?.value).toBe(30);
  });

  it('4K keeps the aspect ratio picker populated', () => {
    const store = v26Store();
    store.set({ resolution: '4k' });

    expect(store.getField('resolution')?.value).toBe('4k');
    const aspectRatio = store.getField('aspectRatio');
    expect(aspectRatio?.value).toMatchObject({ value: '16:9', width: 3840, height: 2160 });
  });
});
