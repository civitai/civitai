import { describe, expect, it } from 'vitest';

import { createKrea2Input } from '../form-graph/krea2.handler';
import {
  KREA2_TURBO_BASE_MODEL,
  krea2VersionIds,
} from '~/shared/form-graph/generation/image/krea2.graph';
import type { GenerationHandlerCtx } from '../orchestration-new.service';

const communityVersionId = 8888;

const airsByVersionId: Record<number, string> = {
  [krea2VersionIds.raw]: 'urn:air:krea2:checkpoint:civitai:2656567@3072329',
  [krea2VersionIds.turbo]: 'urn:air:krea2:checkpoint:civitai:2656567@3072332',
  [krea2VersionIds.large]: 'urn:air:krea2:checkpoint:civitai:2656567@2983022',
  9001: 'urn:air:krea2:lora:civitai:9000@9001',
  [communityVersionId]: 'urn:air:krea2:checkpoint:civitai:8000@8888',
};

const ctx = {
  airs: {
    get: (id: number) => airsByVersionId[id],
    getOrThrow: (id: number) => {
      const air = airsByVersionId[id];
      if (!air) throw new Error(`no air for ${id}`);
      return air;
    },
  },
  user: { id: 1, isModerator: false },
  baseStepIndex: 0,
} as unknown as GenerationHandlerCtx;

async function input(data: Record<string, unknown>) {
  const [step] = await createKrea2Input(data as Parameters<typeof createKrea2Input>[0], ctx);
  return step.input as Record<string, unknown>;
}

const editData = {
  ecosystem: 'Krea2',
  workflow: 'img2img:edit',
  prompt: 'give him a hat',
  quantity: 1,
  aspectRatio: { value: '1:1', width: 1024, height: 1024 },
  images: [{ url: 'https://example.com/a.png' }],
};

const createData = {
  ecosystem: 'Krea2',
  workflow: 'txt2img',
  prompt: 'a cat in a hat',
  quantity: 1,
  aspectRatio: { value: '1:1', width: 1024, height: 1024 },
};

describe('createKrea2Input — txt2img', () => {
  it.each([
    ['raw', krea2VersionIds.raw, 'raw'],
    ['turbo', krea2VersionIds.turbo, 'turbo'],
  ])(
    'runs the official %s build with its checkpoint as diffusionModel',
    async (_label, id, model) => {
      const result = await input({ ...createData, model: { id } });

      expect(result).toMatchObject({
        engine: 'comfy',
        ecosystem: 'krea2',
        model,
        operation: 'createImage',
      });
      expect(result.diffusionModel).toBe(airsByVersionId[id]);
    }
  );

  it('runs a community checkpoint on the raw build via diffusionModel', async () => {
    const result = await input({
      ...createData,
      model: { id: communityVersionId },
      resources: [{ id: 9001, strength: 0.8 }],
    });

    expect(result).toMatchObject({
      engine: 'comfy',
      ecosystem: 'krea2',
      model: 'raw',
      operation: 'createImage',
      diffusionModel: airsByVersionId[communityVersionId],
      loras: { [airsByVersionId[9001]]: 0.8 },
    });
  });

  it('runs a Turbo fine-tune on the turbo build via diffusionModel', async () => {
    const result = await input({
      ...createData,
      model: { id: communityVersionId, baseModel: KREA2_TURBO_BASE_MODEL },
    });

    expect(result).toMatchObject({
      engine: 'comfy',
      model: 'turbo',
      diffusionModel: airsByVersionId[communityVersionId],
    });
  });

  it('keeps the official Raw version on raw despite a Turbo tag', async () => {
    const result = await input({
      ...createData,
      model: { id: krea2VersionIds.raw, baseModel: KREA2_TURBO_BASE_MODEL },
    });

    expect(result.model).toBe('raw');
  });

  it('keeps the FAL size tiers off the comfy path', async () => {
    const result = await input({ ...createData, model: { id: krea2VersionIds.large } });

    expect(result).toMatchObject({ engine: 'fal', model: 'krea2', size: 'large' });
  });
});

describe('createKrea2Input — img2img:edit', () => {
  it.each([
    ['turbo', krea2VersionIds.turbo],
    ['raw', krea2VersionIds.raw],
  ])('runs the comfy edit build on the %s base', async (_label, id) => {
    const result = await input({ ...editData, model: { id }, cfgScale: 1, steps: 8 });

    expect(result).toMatchObject({
      engine: 'comfy',
      ecosystem: 'krea2',
      model: 'edit',
      operation: 'editImage',
      diffusionModel: airsByVersionId[id],
      images: ['https://example.com/a.png'],
      prompt: 'give him a hat',
      width: 1024,
      height: 1024,
      cfgScale: 1,
      steps: 8,
    });
  });

  it('sends community loras alongside the base', async () => {
    const result = await input({
      ...editData,
      model: { id: krea2VersionIds.turbo },
      resources: [{ id: 9001, strength: 0.8 }],
    });

    expect(result.loras).toEqual({ [airsByVersionId[9001]]: 0.8 });
  });

  it('rejects an edit with no source image', async () => {
    await expect(
      input({ ...editData, model: { id: krea2VersionIds.turbo }, images: [] })
    ).rejects.toThrow(/image is required/);
  });

  it('rejects an edit with no base model to run on', async () => {
    await expect(input({ ...editData, model: undefined })).rejects.toThrow(
      /base model is required/
    );
  });

  it('ignores a stale FAL size tier rather than emitting a FAL edit', async () => {
    const result = await input({ ...editData, model: { id: krea2VersionIds.large } });

    expect(result.engine).toBe('comfy');
    expect(result.operation).toBe('editImage');
  });
});
