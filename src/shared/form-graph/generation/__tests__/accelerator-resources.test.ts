import { describe, expect, it } from 'vitest';
import { getAccelerators } from '@civitai/shared/basemodel2';
import {
  additionalResources,
  acceleratorMetaOf,
  type ResourcesAcceleratorMeta,
} from '~/shared/form-graph/generation/accelerator';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { normalizeSelection } from '~/shared/form-graph/generation/base-model';
import { animaVersionIds } from '~/shared/form-graph/generation/image/anima.graph';
import { mossImageVersionIds } from '~/shared/form-graph/generation/image/moss-image.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

// The catalogue's targets: what the sliders span with a Turbo LoRA on.
const animaTurbo = getAccelerators('Anima').find((a) => a.kind === 'turbo')!.sampling!;
const mossTurbo = getAccelerators('MOSS Image').find((a) => a.kind === 'turbo')!.sampling!;

const lora = (id: number, baseModel: string, extra: Record<string, unknown> = {}) => ({
  id,
  baseModel,
  model: { id: id - 1, type: 'LORA' },
  strength: 1,
  ...extra,
});
const otherLora = lora(9000001, 'MOSS Image');
const mossTurboLora = lora(9000003, 'MOSS Image', { accelerator: 'turbo' });
/** A band reaching past the target's on both sides. */
const wideTurboLora = lora(9000005, 'Anima', {
  accelerator: 'turbo',
  recommendedSettings: { steps: { min: 0, max: 40, default: 30 } },
});

type Store = ReturnType<typeof generationHub.createStore>;

function storeFor(ecosystem: string, model: Record<string, unknown>) {
  const store = generationHub.createStore({ ext: EXT });
  store.set({ workflow: 'txt2img', ecosystem, model, prompt: 'x' });
  return store;
}
const mossStore = () =>
  storeFor('MossImage', {
    id: mossImageVersionIds.sft,
    baseModel: 'MOSS Image',
    model: { id: 3005406, type: 'Checkpoint' },
  });
const animaStore = (variant: 'anima' | 'turbo' = 'anima') =>
  storeFor('Anima', {
    id: animaVersionIds[variant],
    baseModel: variant === 'turbo' ? 'Anima Turbo' : 'Anima',
    model: { id: 2000000, type: 'Checkpoint' },
  });

const accelerator = (store: Store) =>
  acceleratorMetaOf(store.getField('resources')?.meta) as ResourcesAcceleratorMeta;
const resourceIds = (store: Store) =>
  (store.getField('resources')?.value as { id: number }[] | undefined)?.map((r) => r.id);
const slider = (store: Store, key: 'steps' | 'cfgScale') => {
  const field = store.getField(key);
  return {
    value: field?.value,
    ...(field?.meta as {
      min: number;
      max: number;
      step?: number;
      recommended?: { min: number; max: number };
    }),
  };
};

describe('the accelerator row', () => {
  it.each([
    ['MOSS Image', mossStore],
    ['Anima', () => animaStore()],
  ])('%s offers its Turbo accelerator', (_, make) => {
    const meta = accelerator(make());
    expect(meta.accelerators.map((a) => a.kind)).toEqual(['turbo']);
    expect(meta.active).toBeUndefined();
  });

  it('offers nothing on a checkpoint whose base model has no accelerator row', () => {
    const sdxl = generationHub.createStore({ ext: EXT });
    sdxl.set({ workflow: 'txt2img', ecosystem: 'SDXL', prompt: 'x' });
    const meta = sdxl.getField('resources')?.meta as { options: { excludeAccelerators?: unknown } };
    expect(acceleratorMetaOf(meta)).toBeUndefined();
    expect(meta.options.excludeAccelerators).toBeUndefined();
  });

  it('hides accelerator LoRAs from an accelerated checkpoint', () => {
    const meta = animaStore('turbo').getField('resources')?.meta as {
      options: { excludeAccelerators?: string[] };
    };
    expect(acceleratorMetaOf(meta)).toBeUndefined();
    expect(meta.options.excludeAccelerators).toEqual(['turbo', 'lightning', 'hyper', 'lcm']);
  });

  it('an accelerator LoRA is the row on', () => {
    const store = mossStore();
    store.set({ resources: [otherLora, mossTurboLora] });
    const meta = accelerator(store);
    expect(meta.active?.id).toBe(mossTurboLora.id);
    expect(meta.activeKind).toBe('turbo');
    expect(meta.withoutAccelerator.map((r) => r.id)).toEqual([otherLora.id]);
  });

  it('a second accelerator LoRA replaces the first', () => {
    const store = mossStore();
    const second = lora(9000007, 'MOSS Image', { accelerator: 'turbo' });
    store.set({ resources: [mossTurboLora, otherLora, second] });
    expect(resourceIds(store)).toEqual([otherLora.id, second.id]);
  });

  // The server parses the request through the same graph.
  it('the server keeps one accelerator LoRA from a request that sends two', () => {
    const parsed = generationHub.parse(
      normalizeSelection({
        workflow: 'txt2img',
        ecosystem: 'MossImage',
        model: {
          id: mossImageVersionIds.sft,
          baseModel: 'MOSS Image',
          model: { type: 'Checkpoint' },
        },
        prompt: 'x',
        resources: [
          otherLora,
          mossTurboLora,
          lora(9000007, 'MOSS Image', { accelerator: 'turbo' }),
        ],
      }),
      EXT
    );
    const resources = parsed.success
      ? (parsed.data as { resources?: { id: number }[] }).resources
      : undefined;
    expect(resources?.map((r) => r.id)).toEqual([otherLora.id, 9000007]);
  });

  it('cannot be switched on when every resource slot is taken', () => {
    const store = mossStore();
    const full = Array.from({ length: EXT.limits.maxResources }, (_, i) =>
      lora(9100000 + i, 'MOSS Image')
    );
    store.set({ resources: full });
    expect(accelerator(store).full).toBe(true);
  });

  it('the Additional Resources list hides the accelerator LoRA and gives it back on every edit', () => {
    const store = mossStore();
    store.set({ resources: [otherLora, mossTurboLora] });
    const resources = store.getField('resources')?.value as { id: number }[];
    const list = additionalResources(accelerator(store), resources, EXT.limits.maxResources);
    expect(list.value?.map((r) => r.id)).toEqual([otherLora.id]);
    expect(list.limit).toBe(EXT.limits.maxResources - 1);

    const second = { ...otherLora, id: otherLora.id + 1 };
    store.set({ resources: list.commit([otherLora, second]) });
    expect(resourceIds(store)).toEqual([otherLora.id, second.id, mossTurboLora.id]);

    const bare = additionalResources(undefined, resources, EXT.limits.maxResources);
    expect(bare.value).toBe(resources);
    expect(bare.limit).toBe(EXT.limits.maxResources);
  });

  it('Additional Resources offers no LoRA of a kind the row owns', () => {
    const options = (store: Store) =>
      (store.getField('resources')?.meta as { options: { excludeAccelerators?: string[] } })
        .options;
    expect(options(mossStore()).excludeAccelerators).toEqual(['turbo']);
    const sdxl = generationHub.createStore({ ext: EXT });
    sdxl.set({ workflow: 'txt2img', ecosystem: 'SDXL', prompt: 'x' });
    expect(options(sdxl).excludeAccelerators).toBeUndefined();
  });

  it('the picker lists LoRA types from the base models the checkpoint loads', () => {
    const resources = accelerator(mossStore()).options.resources;
    expect(resources.length).toBeGreaterThan(0);
    for (const r of resources) expect(r.baseModels).toContain('MOSS Image');
  });
});

describe('the sliders with an accelerator LoRA on', () => {
  // Anima's own steps slider starts at 8; Anima Turbo's band goes lower.
  it('widen to take in the target base model’s band, below the base checkpoint’s floor', () => {
    const store = animaStore();
    expect(slider(store, 'steps').min).toBe(8);
    store.set({ resources: [lora(9000006, 'Anima', { accelerator: 'turbo' })] });
    const steps = slider(store, 'steps');
    expect(steps).toMatchObject({ min: animaTurbo.steps!.min, max: 50 });
    expect(steps.value).toBe(animaTurbo.steps!.default);
    expect(steps.recommended).toEqual({ min: animaTurbo.steps!.min, max: animaTurbo.steps!.max });
  });

  it("recommend the LoRA's own band, clamped to the slider's range", () => {
    const store = animaStore();
    store.set({ resources: [wideTurboLora] });
    const steps = slider(store, 'steps');
    expect(steps.recommended).toEqual({ min: animaTurbo.steps!.min, max: 40 });
    expect(steps.value).toBe(30);
  });

  // Bands are advisory: a target band narrower than the graph's range leaves the range alone.
  it("never narrow the graph's range", () => {
    const store = mossStore();
    store.set({ resources: [mossTurboLora] });
    const cfg = slider(store, 'cfgScale');
    expect(cfg).toMatchObject({ min: 1, max: 10 });
    expect(cfg.recommended).toEqual({ min: mossTurbo.cfgScale!.min, max: mossTurbo.cfgScale!.max });
  });

  // Anima's own CFG moves in 0.5s; the target's band needs the finer step to be reachable.
  it("take the finer of the graph's and the target's step", () => {
    const store = animaStore();
    expect(slider(store, 'cfgScale').step).toBe(0.5);
    store.set({ resources: [lora(9000006, 'Anima', { accelerator: 'turbo' })] });
    expect(slider(store, 'cfgScale').step).toBe(Math.min(0.5, animaTurbo.cfgScale!.step ?? 1));
  });

  it('remember a value per accelerator LoRA', () => {
    const store = animaStore();
    const first = lora(9000006, 'Anima', { accelerator: 'turbo' });
    const second = lora(9000008, 'Anima', { accelerator: 'turbo' });
    store.set({ resources: [first] });
    store.set({ steps: 5 });
    store.set({ resources: [second] });
    expect(slider(store, 'steps').value).toBe(animaTurbo.steps!.default);
    store.set({ resources: [first] });
    expect(slider(store, 'steps').value).toBe(5);
  });

  // The Anima Turbo checkpoint takes no accelerator, so its own narrower sliders apply.
  it('leave the Anima Turbo checkpoint on its own sliders', () => {
    const store = animaStore('turbo');
    expect(slider(store, 'steps')).toMatchObject({ min: 1, max: 15, value: 8 });
    expect(slider(store, 'cfgScale')).toMatchObject({ min: 1, max: 2, value: 1 });
  });

  it("with it off, the checkpoint's own slider applies again", () => {
    const store = mossStore();
    store.set({ resources: [mossTurboLora] });
    expect(slider(store, 'steps').recommended).toEqual({
      min: mossTurbo.steps!.min,
      max: mossTurbo.steps!.max,
    });
    store.set({ resources: [] });
    expect(slider(store, 'steps')).toMatchObject({ min: 4, max: 60, value: 40 });
    expect(slider(store, 'steps').recommended).toBeUndefined();
  });
});
