import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { mossImageVersionIds } from '~/shared/form-graph/generation/image/moss-image.graph';
import {
  samplingModeMetaOf,
  type ResourcesSamplingModeMeta,
} from '~/shared/form-graph/generation/sampling-mode';
import type { GenerationCtx } from '~/shared/generation/context';
import type { ResourceData } from '~/store/resource-data.store';
import { hydratedResourcesPatch } from '../resource-write-back';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

const turboId = 9000003;
/** The previous release's Turbo toggle stored its family default LoRA bare. */
const bareTurbo = { id: turboId, model: { type: 'LORA' }, strength: 0.6 };
const otherLora = {
  id: 9000001,
  name: 'v1',
  baseModel: 'MOSS Image',
  model: { id: 1, name: 'Other', type: 'LORA' },
  strength: 1,
};
const served = {
  id: turboId,
  name: 'v1',
  baseModel: 'MOSS Image',
  model: { id: turboId - 1, name: 'MOSS Turbo', type: 'LORA' },
  strength: 1,
  samplingMode: 'turbo',
} as unknown as ResourceData;

describe('hydratedResourcesPatch', () => {
  it('turns on the sampling mode row for a bare Turbo LoRA once its data arrives', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({
      workflow: 'txt2img',
      baseModel: 'MOSS Image',
      model: {
        id: mossImageVersionIds.sft,
        baseModel: 'MOSS Image',
        model: { id: 3005406, type: 'Checkpoint' },
      },
      prompt: 'x',
      resources: [otherLora, bareTurbo],
    });
    const meta = () =>
      samplingModeMetaOf(store.getField('resources')?.meta) as ResourcesSamplingModeMeta;
    expect(meta().activeMode).toBeUndefined();

    const state = () => store.getSnapshot().state as Record<string, unknown>;
    expect(hydratedResourcesPatch(state(), () => undefined)).toBeUndefined();

    const getter = (id: number) => (id === turboId ? served : undefined);
    store.set(hydratedResourcesPatch(state(), getter)!);
    // The write-back runs on every store change, so a filled-in value must not need filling again.
    expect(hydratedResourcesPatch(state(), getter)).toBeUndefined();
    expect(meta()).toMatchObject({ active: { id: turboId, strength: 0.6 }, activeMode: 'turbo' });
    expect(meta().withoutSamplingMode.map((r) => r.id)).toEqual([otherLora.id]);
  });

  it('fills in a bare checkpoint and VAE, and leaves hydrated resources alone', () => {
    const model = {
      ...served,
      id: 1,
      baseModel: 'MOSS Image',
      model: { id: 2, name: 'C', type: 'Checkpoint' },
    };
    const vae = {
      ...served,
      id: 3,
      baseModel: 'SDXL 1.0',
      model: { id: 4, name: 'V', type: 'VAE' },
    };
    // A resource already hydrated is not looked up, even where newer data exists.
    const byId = new Map(
      [model, vae, { ...otherLora, name: 'v2' }].map((r) => [r.id, r as unknown as ResourceData])
    );
    const patch = hydratedResourcesPatch(
      {
        model: { id: 1, fileId: 70, model: { type: 'Checkpoint' } },
        vae: { id: 3 },
        resources: [otherLora],
      },
      (id) => byId.get(id)
    );
    // A file picked before the data arrived survives the fill-in.
    expect(patch?.model).toMatchObject({ id: 1, baseModel: 'MOSS Image', fileId: 70 });
    expect(patch?.vae).toMatchObject({ id: 3, baseModel: 'SDXL 1.0' });
    expect(patch).not.toHaveProperty('resources');
  });
});
