import { describe, expect, it } from 'vitest';
import { createNanoBananaInput } from '~/server/services/orchestrator/form-graph/nano-banana.handler';
import type { GenerationHandlerCtx } from '~/server/services/orchestrator/orchestration-new.service';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { nanoBananaVersionIds } from '~/shared/form-graph/generation/image/nano-banana.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

const ctx = {
  airs: { getOrThrow: (id: number) => `air:${id}` },
  user: { id: 1, isModerator: false },
  baseStepIndex: 0,
} as unknown as GenerationHandlerCtx;

const storeOn = (modelId: number, workflow = 'txt2img') => {
  const store = generationHub.createStore({ ext: EXT });
  store.set({ workflow, ecosystem: 'NanoBanana', prompt: 'x' });
  store.set({ model: { id: modelId } });
  return store;
};

const optionValues = (store: ReturnType<typeof storeOn>, field: string) =>
  (store.getField(field)?.meta as { options?: { value: string }[] } | undefined)?.options?.map(
    (o) => o.value
  ) ?? [];

describe('Nano Banana 3', () => {
  it('offers 8K and a thinking level, and no seed', () => {
    const store = storeOn(nanoBananaVersionIds.v3);

    expect(store.getField('nanoBananaMode')?.value).toBe('v3');
    expect(optionValues(store, 'resolution')).toEqual(['1K', '2K', '4K', '8K']);
    expect(store.getField('thinkingMode')?.value).toBe('medium');
    expect(store.getField('seed')).toBeNull();
  });

  it('offers a transparent background only on png output', () => {
    const store = storeOn(nanoBananaVersionIds.v3);

    expect(store.getField('transparent')).toBeNull();
    store.set({ outputFormat: 'png' });
    expect(store.getField('transparent')?.value).toBe(false);
  });

  it('keeps the extreme ratios but not 9:21', () => {
    const ratios = optionValues(storeOn(nanoBananaVersionIds.v3), 'aspectRatio');

    expect(ratios).toEqual(expect.arrayContaining(['8:1', '4:1', '1:4', '1:8']));
    expect(ratios).not.toContain('9:21');
  });

  it('takes 14 reference images where earlier versions take 7', () => {
    const max = (modelId: number) =>
      (storeOn(modelId, 'img2img:edit').getField('images')?.meta as { max?: number } | undefined)
        ?.max;

    expect(max(nanoBananaVersionIds.v3)).toBe(14);
    expect(max(nanoBananaVersionIds.v21)).toBe(7);
  });

  it('builds a nano-banana-3 google input', async () => {
    const [step] = await createNanoBananaInput(
      {
        ecosystem: 'NanoBanana',
        nanoBananaMode: 'v3',
        prompt: 'a banana',
        quantity: 2,
        resolution: '8K',
        aspectRatio: { value: '1:8', width: 8640, height: 69120 },
        images: [{ url: 'https://example.com/a.png' }],
        thinkingMode: 'minimal',
        transparent: false,
        outputFormat: 'jpeg',
      } as any,
      ctx
    );

    expect(step.input).toEqual({
      engine: 'google',
      model: 'nano-banana-3',
      prompt: 'a banana',
      aspectRatio: '1:8',
      resolution: '8K',
      images: ['https://example.com/a.png'],
      quantity: 2,
      thinkingLevel: 'minimal',
      outputFormat: 'jpeg',
    });
  });

  it('sends a transparent background, and caps the image count', async () => {
    const [step] = await createNanoBananaInput(
      {
        ecosystem: 'NanoBanana',
        nanoBananaMode: 'v3',
        prompt: 'a banana',
        quantity: 8,
        transparent: true,
        outputFormat: 'png',
      } as any,
      ctx
    );

    expect(step.input).toMatchObject({
      background: 'transparent',
      outputFormat: 'png',
      quantity: 6,
    });
  });
});
