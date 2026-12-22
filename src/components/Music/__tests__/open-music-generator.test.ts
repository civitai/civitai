import { describe, expect, it } from 'vitest';
import { applyGenerationData } from '~/components/form-graph/generation/ingestion';
import { MUSIC_GENERATOR_DATA } from '~/components/Music/open-music-generator';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: { wildcards: true },
  gateRules: [],
};
const makeStore = () => generationHub.createStore({ ext: EXT });
const state = (store: ReturnType<typeof makeStore>) =>
  store.getSnapshot().state as Record<string, unknown>;

describe('Create on /music opens the music generator', () => {
  it('switches a video generator to music', () => {
    const store = makeStore();
    store.set({ workflow: 'img2vid', baseModel: 'Wan Video 14B i2v 720p' });
    applyGenerationData(store, MUSIC_GENERATOR_DATA);
    expect(state(store).workflow).toBe('txt2music');
  });

  it('brings back the music model used last', () => {
    const store = makeStore();
    store.set({ workflow: 'txt2music', baseModel: 'MiniMax Music 3' });
    store.set({ workflow: 'txt2img', baseModel: 'Flux.1 D' });
    applyGenerationData(store, MUSIC_GENERATOR_DATA);
    expect(state(store)).toMatchObject({ workflow: 'txt2music', baseModel: 'MiniMax Music 3' });
  });

  it('leaves an open music generator as it is', () => {
    const store = makeStore();
    store.set({ workflow: 'txt2music', baseModel: 'ACE Audio' });
    applyGenerationData(store, MUSIC_GENERATOR_DATA);
    expect(state(store)).toMatchObject({ workflow: 'txt2music', baseModel: 'ACE Audio' });
  });
});
