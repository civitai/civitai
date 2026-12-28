import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 12, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

function storeFor(baseModel: string, ext: GenerationCtx = EXT) {
  const store = generationHub.createStore({ ext });
  store.set({ workflow: 'txt2img', baseModel, prompt: 'x' });
  return store;
}
type Store = ReturnType<typeof storeFor>;
const meta = (store: Store, field: string) =>
  store.getField(field)?.meta as { min?: number; max?: number; limit?: number } | undefined;

// Pins fal's limits for Flux.2 Klein 9B and Flux.3 Klein, as set in PR #12544.
describe('Klein on fal', () => {
  it.each(['Flux.3 Klein', 'Flux.3 Klein-base'])(
    '%s takes at most 4 images and 3 LoRAs',
    (baseModel) => {
      const store = storeFor(baseModel);
      store.set({ quantity: 12 });
      expect(store.getField('quantity')?.value).toBe(4);
      expect(meta(store, 'resources')?.limit).toBe(3);
    }
  );

  it.each(['Flux.2 Klein 9B', 'Flux.2 Klein 9B-base'])('%s takes at most 3 LoRAs', (baseModel) => {
    expect(meta(storeFor(baseModel), 'resources')?.limit).toBe(3);
  });

  it('4B keeps the tier quantity and LoRA limit', () => {
    const store = storeFor('Flux.2 Klein 4B');
    store.set({ quantity: 12 });
    expect(store.getField('quantity')?.value).toBe(12);
    expect(meta(store, 'resources')?.limit).toBe(9);
  });

  it('9B steps run 4 to 8 and default to 8; 4B keeps 4 to 12', () => {
    const nineB = storeFor('Flux.2 Klein 9B');
    expect(meta(nineB, 'steps')).toMatchObject({ min: 4, max: 8 });
    expect(nineB.getField('steps')?.value).toBe(8);
    expect(meta(storeFor('Flux.2 Klein 4B'), 'steps')).toMatchObject({ min: 4, max: 12 });
  });

  it('9B hides the negative prompt; 9B Base and 4B keep it', () => {
    expect(storeFor('Flux.2 Klein 9B').getField('negativePrompt')).toBeNull();
    expect(storeFor('Flux.2 Klein 9B-base').getField('negativePrompt')).not.toBeNull();
    expect(storeFor('Flux.2 Klein 4B').getField('negativePrompt')).not.toBeNull();
  });

  it('Flux.3 Klein Base takes steps 4 to 50 and CFG 0 to 20', () => {
    const store = storeFor('Flux.3 Klein-base');
    expect(meta(store, 'steps')).toMatchObject({ min: 4, max: 50 });
    expect(meta(store, 'cfgScale')).toMatchObject({ min: 0, max: 20 });
  });

  describe('2-for-1 bonus', () => {
    const bogo: GenerationCtx = {
      ...EXT,
      flags: { enhancedCompatibilitySdcpp: true } as GenerationCtx['flags'],
    };

    it.each(['Flux.2 Klein 9B', 'Flux.2 Klein 9B-base', 'Flux.3 Klein', 'Flux.3 Klein-base'])(
      '%s is off it, so a quantity of 1 stands',
      (baseModel) => {
        const store = storeFor(baseModel, bogo);
        store.set({ quantity: 1 });
        expect(store.getField('quantity')?.value).toBe(1);
      }
    );

    it('4B, on our own workers, keeps it', () => {
      const store = storeFor('Flux.2 Klein 4B', bogo);
      store.set({ quantity: 1 });
      expect(Number(store.getField('quantity')?.value)).toBeGreaterThanOrEqual(2);
    });
  });
});
