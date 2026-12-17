import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { museImageVersionIds } from '~/shared/form-graph/generation/image/muse-image.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import { createFormGraphStepInput } from '../form-graph';
import type { GenerationHandlerCtx } from '../orchestration-new.service';

const ext: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 1 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};
const ctx = {
  airs: { getOrThrow: (id: number) => `air:${id}` },
  user: { id: 1, isModerator: true },
  baseStepIndex: 0,
} as unknown as GenerationHandlerCtx;

async function stepInput(input: Record<string, unknown>) {
  const parsed = generationHub.parse(input, ext);
  if (!parsed.success) throw new Error(JSON.stringify(parsed.errors));
  if (!('ecosystem' in parsed.data)) throw new Error('Missing ecosystem');
  const [step] = (await createFormGraphStepInput(parsed.data, ctx)) as {
    input: Record<string, unknown>;
  }[];
  return step.input;
}

const images = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ url: `https://x/${i}.png`, width: 1024, height: 1024 }));

describe('Muse Image', () => {
  const image = (model: number, extra: Record<string, unknown>) =>
    stepInput({ ecosystem: 'MuseImage', model: { id: model }, prompt: 'a lighthouse', ...extra });

  it('runs v2 on museImage2 with the picked ratio', async () => {
    const input = await image(museImageVersionIds.v2, {
      workflow: 'txt2img',
      aspectRatio: { value: '4:5', width: 1392, height: 1728 },
    });
    expect(input).toMatchObject({
      engine: 'fal',
      model: 'museImage2',
      operation: 'createImage',
      aspectRatio: '4:5',
    });
  });

  it('lets a v2 edit take up to ten images, where v1 takes four', async () => {
    const v2 = await image(museImageVersionIds.v2, {
      workflow: 'img2img:edit',
      images: images(10),
    });
    expect(v2).toMatchObject({ model: 'museImage2', operation: 'editImage', aspectRatio: 'auto' });
    expect(v2.images).toHaveLength(10);

    const v1 = await image(museImageVersionIds.v1, {
      workflow: 'img2img:edit',
      images: images(10),
    });
    expect(v1).toMatchObject({ model: 'museImage', operation: 'editImage' });
    expect(v1.images).toHaveLength(4);
  });

  it('sends the picked output format', async () => {
    const input = await image(museImageVersionIds.v2, {
      workflow: 'txt2img',
      outputFormat: 'png',
      aspectRatio: { value: '1:1', width: 1552, height: 1552 },
    });
    expect(input.outputFormat).toBe('png');
  });

  it('keeps v1 on museImage', async () => {
    const input = await image(museImageVersionIds.v1, {
      workflow: 'txt2img',
      aspectRatio: { value: '16:9', width: 2048, height: 1152 },
    });
    expect(input).toMatchObject({
      model: 'museImage',
      operation: 'createImage',
      aspectRatio: '16:9',
    });
  });
});

describe('Muse Video 2', () => {
  const video = (workflow: string, extra: Record<string, unknown> = {}) =>
    stepInput({ ecosystem: 'MuseVideo', workflow, prompt: 'a red panda', duration: 6, ...extra });

  it('text to video sends the ratio and no inputs', async () => {
    const input = await video('txt2vid', { aspectRatio: { value: '9:16' } });
    expect(input).toEqual({
      engine: 'muse-v2',
      operation: 'textToVideo',
      prompt: 'a red panda',
      duration: 6,
      aspectRatio: '9:16',
    });
  });

  it('image to video sends the first frame as sourceImage only', async () => {
    const input = await video('img2vid', { images: images(1) });
    expect(input).toMatchObject({ operation: 'imageToVideo', sourceImage: 'https://x/0.png' });
    expect(input).not.toHaveProperty('images');
    expect(input).not.toHaveProperty('aspectRatio');
  });

  it('references go in images', async () => {
    const input = await video('img2vid:ref2vid', { images: images(3) });
    expect(input).toMatchObject({ operation: 'referenceToVideo' });
    expect(input.images).toHaveLength(3);
  });

  it('extend continues the source video, with optional reference images', async () => {
    const input = await video('vid2vid:extend', {
      video: { url: 'https://x/clip.mp4' },
      images: images(2),
    });
    expect(input).toMatchObject({ operation: 'extendVideo', sourceVideo: 'https://x/clip.mp4' });
    expect(input.images).toHaveLength(2);
    expect(input).not.toHaveProperty('videos');
  });

  it('refuses a source video Muse cannot take', async () => {
    const clip = (duration: number) => ({
      url: 'https://x/clip.mp4',
      metadata: { fps: 24, width: 1280, height: 720, duration },
    });
    await expect(video('vid2vid:extend', { video: clip(3) })).rejects.toThrow(/at least 4 seconds/);
    await expect(video('vid2vid:edit', { video: clip(31) })).rejects.toThrow(/at most 30 seconds/);
    await expect(video('vid2vid:edit', { video: clip(10) })).resolves.toMatchObject({
      operation: 'videoToVideo',
    });
  });

  it('edit sends the source as videos, with optional reference images', async () => {
    const input = await video('vid2vid:edit', {
      video: { url: 'https://x/clip.mp4' },
      images: images(1),
    });
    expect(input).toMatchObject({
      operation: 'videoToVideo',
      videos: ['https://x/clip.mp4'],
      images: ['https://x/0.png'],
    });
    expect(input).not.toHaveProperty('sourceVideo');
  });
});
