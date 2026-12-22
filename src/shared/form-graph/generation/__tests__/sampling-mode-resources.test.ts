import { describe, expect, it } from 'vitest';
import { getSamplingModes, samplingModes } from '@civitai/shared/basemodel2';
import {
  additionalResources,
  samplingModeLoraToAdd,
  samplingModeMetaOf,
  type ResourcesSamplingModeMeta,
} from '~/shared/form-graph/generation/sampling-mode';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { normalizeSelection } from '~/shared/form-graph/generation/base-model';
import { animaVersionIds } from '~/shared/form-graph/generation/image/anima.graph';
import { mossImageVersionIds } from '~/shared/form-graph/generation/image/moss-image.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import { TURBO_VARIANT_MODEL_TYPES } from '~/shared/constants/generation.constants';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

// The sliders each sampling mode takes: what the range spans with a Turbo LoRA on.
const animaTurbo = getSamplingModes('Anima').find((m) => m.mode === 'turbo')!.sampling!;
const mossTurbo = getSamplingModes('MOSS Image').find((m) => m.mode === 'turbo')!.sampling!;

const lora = (id: number, baseModel: string, extra: Record<string, unknown> = {}) => ({
  id,
  baseModel,
  model: { id: id - 1, type: 'LORA' },
  strength: 1,
  ...extra,
});
const otherLora = lora(9000001, 'MOSS Image');
const mossTurboLora = lora(9000003, 'MOSS Image', { samplingMode: 'turbo' });
/** A band reaching past the mode's on both sides. */
const wideTurboLora = lora(9000005, 'Anima', {
  samplingMode: 'turbo',
  recommendedSettings: { steps: { min: 0, max: 40, default: 30 } },
});

type Store = ReturnType<typeof generationHub.createStore>;

function storeFor(model: Record<string, unknown> & { baseModel: string }) {
  const store = generationHub.createStore({ ext: EXT });
  store.set({ workflow: 'txt2img', baseModel: model.baseModel, model, prompt: 'x' });
  return store;
}
const mossStore = () =>
  storeFor({
    id: mossImageVersionIds.sft,
    baseModel: 'MOSS Image',
    model: { id: 3005406, type: 'Checkpoint' },
  });
const animaStore = (variant: 'anima' | 'turbo' = 'anima') =>
  storeFor({
    id: animaVersionIds[variant],
    baseModel: variant === 'turbo' ? 'Anima Turbo' : 'Anima',
    model: { id: 2000000, type: 'Checkpoint' },
  });

const samplingModeMeta = (store: Store) =>
  samplingModeMetaOf(store.getField('resources')?.meta) as ResourcesSamplingModeMeta;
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

describe('the sampling mode row', () => {
  it.each([
    ['MOSS Image', mossStore],
    ['Anima', () => animaStore()],
  ])('%s offers its Turbo sampling mode', (_, make) => {
    const meta = samplingModeMeta(make());
    expect(meta.modes.map((m) => m.mode)).toEqual(['turbo']);
    expect(meta.active).toBeUndefined();
  });

  it('offers nothing on a checkpoint whose base model offers no sampling mode', () => {
    const sdxl = generationHub.createStore({ ext: EXT });
    sdxl.set({ workflow: 'txt2img', baseModel: 'SDXL 1.0', prompt: 'x' });
    const meta = sdxl.getField('resources')?.meta as {
      options: { excludeSamplingModes?: unknown };
    };
    expect(samplingModeMetaOf(meta)).toBeUndefined();
    expect(meta.options.excludeSamplingModes).toBeUndefined();
  });

  it('hides sampling mode LoRAs from a checkpoint with no row for their mode', () => {
    const meta = animaStore('turbo').getField('resources')?.meta as {
      options: { excludeSamplingModes?: string[] };
    };
    expect(samplingModeMetaOf(meta)).toBeUndefined();
    expect(meta.options.excludeSamplingModes).toEqual([...samplingModes]);
  });

  it('a sampling mode LoRA is the row on', () => {
    const store = mossStore();
    store.set({ resources: [otherLora, mossTurboLora] });
    const meta = samplingModeMeta(store);
    expect(meta.active?.id).toBe(mossTurboLora.id);
    expect(meta.activeMode).toBe('turbo');
    expect(meta.withoutSamplingMode.map((r) => r.id)).toEqual([otherLora.id]);
  });

  // A previous-release server marks it `turbo: true` only; older saved form state holds the band.
  it.each([
    ['turbo: true', true],
    ['a band in turbo', { steps: { min: 4, max: 8, default: 6 } }],
  ])('a previous-release turbo LoRA (%s) is the row on, and replaced by the next', (_, turbo) => {
    const store = mossStore();
    const legacy = { ...lora(9000011, 'MOSS Image'), turbo };
    store.set({ resources: [otherLora, legacy] });
    expect(samplingModeMeta(store)).toMatchObject({
      active: { id: legacy.id },
      activeMode: 'turbo',
    });
    store.set({ resources: [otherLora, legacy, mossTurboLora] });
    expect(resourceIds(store)).toEqual([otherLora.id, mossTurboLora.id]);
  });

  it('a stored sampling mode wins over a legacy turbo flag beside it', () => {
    const store = mossStore();
    store.set({
      resources: [lora(9000013, 'MOSS Image', { samplingMode: 'lightning', turbo: true })],
    });
    expect(samplingModeMeta(store).activeMode).toBeUndefined();
  });

  it('a second sampling mode LoRA replaces the first', () => {
    const store = mossStore();
    const second = lora(9000007, 'MOSS Image', { samplingMode: 'turbo' });
    store.set({ resources: [mossTurboLora, otherLora, second] });
    expect(resourceIds(store)).toEqual([otherLora.id, second.id]);
  });

  // The server parses the request through the same graph.
  it('the server keeps one sampling mode LoRA from a request that sends two', () => {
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
          lora(9000007, 'MOSS Image', { samplingMode: 'turbo' }),
        ],
      }),
      EXT
    );
    const resources = parsed.success
      ? (parsed.data as { resources?: { id: number }[] }).resources
      : undefined;
    expect(resources?.map((r) => r.id)).toEqual([otherLora.id, 9000007]);
  });

  // A previous-release client mid-deploy marks a turbo LoRA `turbo: true` only.
  it('the server reads a previous-release turbo LoRA as the turbo mode', () => {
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
        resources: [otherLora, { ...lora(9000009, 'MOSS Image'), turbo: true }],
      }),
      EXT
    );
    const resources = parsed.success
      ? (parsed.data as { resources?: { id: number; samplingMode?: string }[] }).resources
      : undefined;
    expect(resources?.find((r) => r.id === 9000009)?.samplingMode).toBe('turbo');
  });

  it('cannot be switched on when every resource slot is taken', () => {
    const store = mossStore();
    const full = Array.from({ length: EXT.limits.maxResources }, (_, i) =>
      lora(9100000 + i, 'MOSS Image')
    );
    store.set({ resources: full });
    expect(samplingModeMeta(store).full).toBe(true);
  });

  it('the Additional Resources list hides the sampling mode LoRA and gives it back on every edit', () => {
    const store = mossStore();
    store.set({ resources: [otherLora, mossTurboLora] });
    const resources = store.getField('resources')?.value as { id: number }[];
    const list = additionalResources(samplingModeMeta(store), resources, EXT.limits.maxResources);
    expect(list.value?.map((r) => r.id)).toEqual([otherLora.id]);
    expect(list.limit).toBe(EXT.limits.maxResources - 1);

    const second = { ...otherLora, id: otherLora.id + 1 };
    store.set({ resources: list.commit([otherLora, second]) });
    expect(resourceIds(store)).toEqual([otherLora.id, second.id, mossTurboLora.id]);

    const bare = additionalResources(undefined, resources, EXT.limits.maxResources);
    expect(bare.value).toBe(resources);
    expect(bare.limit).toBe(EXT.limits.maxResources);
  });

  it('Additional Resources offers no sampling mode LoRA where the row is mounted', () => {
    const options = (store: Store) =>
      (store.getField('resources')?.meta as { options: { excludeSamplingModes?: string[] } })
        .options;
    expect(options(mossStore()).excludeSamplingModes).toEqual([...samplingModes]);
    const sdxl = generationHub.createStore({ ext: EXT });
    sdxl.set({ workflow: 'txt2img', baseModel: 'SDXL 1.0', prompt: 'x' });
    expect(options(sdxl).excludeSamplingModes).toBeUndefined();
  });

  it('the picker lists LoRA types from the base models the checkpoint loads', () => {
    const resources = samplingModeMeta(mossStore()).options.resources;
    expect(resources.length).toBeGreaterThan(0);
    for (const r of resources) {
      expect(r.baseModels).toContain('MOSS Image');
      expect(TURBO_VARIANT_MODEL_TYPES).toContain(r.type);
    }
  });
});

describe('the sliders with a sampling mode LoRA on', () => {
  it('widen to take in the mode’s band, below the base checkpoint’s floor', () => {
    const store = animaStore();
    expect(slider(store, 'steps').min).toBe(8);
    store.set({ resources: [lora(9000006, 'Anima', { samplingMode: 'turbo' })] });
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

  // Bands are advisory: a mode band narrower than the graph's range leaves the range alone.
  it("never narrow the graph's range", () => {
    const store = mossStore();
    store.set({ resources: [mossTurboLora] });
    const cfg = slider(store, 'cfgScale');
    expect(cfg).toMatchObject({ min: 1, max: 10 });
    expect(cfg.recommended).toEqual({ min: mossTurbo.cfgScale!.min, max: mossTurbo.cfgScale!.max });
  });

  // The mode's band uses a finer CFG step than Anima's own, which must win for the band to be reachable.
  it("take the finer of the graph's and the mode's step", () => {
    const store = animaStore();
    expect(slider(store, 'cfgScale').step).toBe(0.5);
    store.set({ resources: [lora(9000006, 'Anima', { samplingMode: 'turbo' })] });
    expect(slider(store, 'cfgScale').step).toBe(Math.min(0.5, animaTurbo.cfgScale!.step ?? 1));
  });

  it('remember a value per sampling mode LoRA', () => {
    const store = animaStore();
    const first = lora(9000006, 'Anima', { samplingMode: 'turbo' });
    const second = lora(9000008, 'Anima', { samplingMode: 'turbo' });
    store.set({ resources: [first] });
    store.set({ steps: 5 });
    store.set({ resources: [second] });
    expect(slider(store, 'steps').value).toBe(animaTurbo.steps!.default);
    store.set({ resources: [first] });
    expect(slider(store, 'steps').value).toBe(5);
  });

  // The Anima Turbo checkpoint takes no sampling mode, so its own narrower sliders apply.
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

describe('the turbo LoRA switching Turbo on adds', () => {
  it("starts on the catalogue's default for the base model", () => {
    expect(samplingModeMeta(mossStore()).turboPick?.id).toBe(
      getSamplingModes('MOSS Image').find((m) => m.mode === 'turbo')!.defaultLoraVersionId
    );
  });

  it("starts on the checkpoint's own turbo LoRA, with its strength, where it names one", () => {
    const store = storeFor({
      id: mossImageVersionIds.sft,
      baseModel: 'MOSS Image',
      model: { id: 3005406, type: 'Checkpoint' },
      settings: { turboLora: { id: 9000007, strength: 0.8 } },
    });
    expect(samplingModeMeta(store).turboPick).toMatchObject({ id: 9000007, strength: 0.8 });
  });

  it("falls back to the base model's default, not the checkpoint's own", () => {
    const store = storeFor({
      id: mossImageVersionIds.sft,
      baseModel: 'MOSS Image',
      model: { id: 3005406, type: 'Checkpoint' },
      settings: { turboLora: { id: 9000007 } },
    });
    expect(samplingModeMeta(store).turboDefault?.id).toBe(
      getSamplingModes('MOSS Image').find((m) => m.mode === 'turbo')!.defaultLoraVersionId
    );
  });

  it('is the last one used, still after Turbo is switched off', () => {
    const store = mossStore();
    store.set({ resources: [otherLora, mossTurboLora] });
    store.set({ resources: [otherLora] });
    expect(samplingModeMeta(store).active).toBeUndefined();
    expect(samplingModeMeta(store).turboPick?.id).toBe(mossTurboLora.id);
  });

  it('counts the remembered pick as the Turbo LoRA before it is hydrated', () => {
    const store = mossStore();
    store.set({ resources: [mossTurboLora] });
    store.set({ resources: [otherLora, { id: mossTurboLora.id, model: { type: 'LORA' } }] });
    expect(samplingModeMeta(store).active?.id).toBe(mossTurboLora.id);
    expect(samplingModeMeta(store).withoutSamplingMode.map((r) => r.id)).toEqual([otherLora.id]);
  });

  it('is not sent', () => {
    const result = generationHub.parse(
      {
        workflow: 'txt2img',
        prompt: 'x',
        baseModel: 'MOSS Image',
        model: {
          id: mossImageVersionIds.sft,
          baseModel: 'MOSS Image',
          model: { type: 'Checkpoint' },
        },
        resources: [mossTurboLora],
        turboLora: mossTurboLora,
      },
      EXT
    );
    expect(result.success).toBe(true);
    expect(result.success && (result.data as Record<string, unknown>).turboLora).toBeUndefined();
  });
});

describe('samplingModeLoraToAdd', () => {
  const pick = { id: 1, model: { type: 'LORA' }, strength: 0.7 };
  const fallback = { id: 2, model: { type: 'LORA' } };
  const hydrated = (id: number, canGenerate = true) =>
    ({ id, model: { id: id + 100, type: 'LORA' }, canGenerate, strength: 1 } as never);

  it('adds the pick, at its strength, once hydrated', () => {
    expect(
      samplingModeLoraToAdd({
        pick,
        hydrated: hydrated(1),
        loading: false,
        fallback,
        fallbackHydrated: undefined,
      })
    ).toMatchObject({ status: 'ready', lora: { id: 1, strength: 0.7 } });
  });

  it("falls back to the default while the pick can't be generated with", () => {
    expect(
      samplingModeLoraToAdd({
        pick,
        hydrated: hydrated(1, false),
        loading: false,
        fallback,
        fallbackHydrated: hydrated(2),
      })
    ).toMatchObject({ status: 'fallback', lora: { id: 2, strength: 1 } });
  });

  it('waits while either is loading', () => {
    expect(
      samplingModeLoraToAdd({
        pick,
        hydrated: undefined,
        loading: true,
        fallback,
        fallbackHydrated: undefined,
      }).status
    ).toBe('loading');
  });

  it.each([
    ['there is no default', undefined, undefined],
    ['the default is the pick', pick, hydrated(1, false)],
    ['the default is not found', fallback, undefined],
  ])('has nothing to add when %s', (_, fb, fbHydrated) => {
    expect(
      samplingModeLoraToAdd({
        pick,
        hydrated: hydrated(1, false),
        loading: false,
        fallback: fb,
        fallbackHydrated: fbHydrated,
      }).status
    ).toBe('unavailable');
  });

  it('has nothing to add when neither can be generated with', () => {
    expect(
      samplingModeLoraToAdd({
        pick,
        hydrated: hydrated(1, false),
        loading: false,
        fallback,
        fallbackHydrated: hydrated(2, false),
      }).status
    ).toBe('unavailable');
  });
});

describe('a checkpoint switch with Turbo on', () => {
  const mossCheckpoint = (id: number, turboLora?: number) => ({
    id,
    baseModel: 'MOSS Image',
    model: { id: id + 1, type: 'Checkpoint' },
    ...(turboLora != null && { settings: { turboLora: { id: turboLora } } }),
  });

  it("swaps the old checkpoint's default for the new one's", () => {
    const store = storeFor(mossCheckpoint(9100001, 9000011));
    store.set({ resources: [otherLora, { id: 9000011, model: { type: 'LORA' } }] });
    store.set({ model: mossCheckpoint(9100002, 9000013) });
    expect(resourceIds(store)).toEqual([otherLora.id, 9000013]);
    expect(samplingModeMeta(store).active?.id).toBe(9000013);
  });

  it('turns Turbo on with the new default, which replaces the pick that checkpoint remembered', () => {
    const store = storeFor(mossCheckpoint(9100002, 9000013));
    store.set({ resources: [mossTurboLora] });
    store.set({ resources: [] });
    store.set({ model: mossCheckpoint(9100001, 9000011) });
    store.set({ resources: [{ id: 9000011, model: { type: 'LORA' } }] });
    store.set({ model: mossCheckpoint(9100002, 9000013) });
    expect(resourceIds(store)).toEqual([9000013]);
    expect(samplingModeMeta(store).active?.id).toBe(9000013);
    expect(samplingModeMeta(store).turboPick?.id).toBe(9000013);
  });

  it('takes the new default as the Turbo LoRA where it is already a resource', () => {
    const store = storeFor(mossCheckpoint(9100001, 9000011));
    store.set({
      resources: [
        { id: 9000013, model: { type: 'LORA' }, strength: 0.6 },
        { id: 9000011, model: { type: 'LORA' } },
      ],
    });
    store.set({ model: mossCheckpoint(9100002, 9000013) });
    expect(resourceIds(store)).toEqual([9000013]);
    expect(samplingModeMeta(store).active).toMatchObject({ id: 9000013, strength: 0.6 });
  });

  it('leaves the resources alone with Turbo off', () => {
    const store = storeFor(mossCheckpoint(9100001, 9000011));
    store.set({ resources: [otherLora] });
    store.set({ model: mossCheckpoint(9100002, 9000013) });
    expect(resourceIds(store)).toEqual([otherLora.id]);
  });

  it('keeps a turbo LoRA the user chose', () => {
    const store = storeFor(mossCheckpoint(9100001, 9000011));
    store.set({ resources: [mossTurboLora] });
    store.set({ model: mossCheckpoint(9100002, 9000013) });
    expect(resourceIds(store)).toEqual([mossTurboLora.id]);
  });
});

describe('a remix that brings its own resources with a checkpoint', () => {
  it('keeps its turbo LoRA', () => {
    const checkpoint = (id: number, turboLora: number) => ({
      id,
      baseModel: 'MOSS Image',
      model: { id: id + 1, type: 'Checkpoint' },
      settings: { turboLora: { id: turboLora } },
    });
    const store = storeFor(checkpoint(9100001, 9000011));
    store.set({ resources: [{ id: 9000011, model: { type: 'LORA' } }] });
    store.set({
      model: checkpoint(9100002, 9000013),
      resources: [{ id: 9000011, model: { type: 'LORA' } }],
    });
    expect(resourceIds(store)).toEqual([9000011]);
  });
});
