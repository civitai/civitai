import { describe, expect, it } from 'vitest';
import type { GenerationCtx } from '~/shared/generation/context';
import type { GenerationHandlerCtx } from '../../orchestration-new.service';
import { qwen, qwen3VersionIds } from '~/shared/form-graph/generation/image/qwen.graph';
import { createQwenInput } from '../qwen.handler';
import type { SurfaceData } from '../types';

const BASE: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

const ctx = {
  airs: { getOrThrow: (id: number) => `urn:air:test:${id}` },
  user: { id: 1, isModerator: false },
  baseStepIndex: 0,
} as unknown as GenerationHandlerCtx;

const image = (i: number) => ({ url: `https://example.com/${i}.png`, width: 1600, height: 900 });
const version = (id: number) => ({ id, model: { type: 'Checkpoint' } });

async function build(
  baseModel: 'Qwen 3' | 'Qwen 3.5',
  workflow: string,
  input: Record<string, unknown>,
  ext: Record<string, unknown> = {}
) {
  const parsed = qwen.parse({ prompt: 'a chalkboard menu', ...input }, {
    ...BASE,
    ecosystem: 'Qwen3',
    surface: 'Qwen3',
    baseModel,
    workflow,
    ...ext,
  } as never);
  if (!parsed.success) throw new Error(`parse failed: ${JSON.stringify(parsed.errors)}`);
  const data = { ...(parsed.data as SurfaceData<'Qwen3'>), surface: 'Qwen3' as const, workflow };
  const steps = await createQwenInput(data, ctx);
  return { data, input: (steps[0] as { input: Record<string, unknown> }).input };
}

describe('qwen.handler, Qwen3 surface', () => {
  it('v3.5 creates on fal at the 2K size, with no negative prompt field', async () => {
    const { data, input } = await build('Qwen 3.5', 'txt2img', {
      model: version(qwen3VersionIds.v35),
      resolution: '2K',
      aspectRatio: '16:9',
      negativePrompt: 'blurry',
    });
    expect(input).toMatchObject({
      engine: 'fal',
      model: 'qwenImage35',
      operation: 'createImage',
      width: 2048,
      height: 1152,
    });
    expect('negativePrompt' in data).toBe(false);
  });

  it('v3.5 is the Qwen 3.5 default and edits ten images at an explicit 1K size', async () => {
    const images = Array.from({ length: 10 }, (_, i) => image(i));
    const { input } = await build('Qwen 3.5', 'img2img:edit', { images });
    expect(input).toMatchObject({
      engine: 'fal',
      model: 'qwenImage35',
      operation: 'editImage',
      width: 1328,
      height: 1328,
    });
    expect(input.images).toEqual(images.map((x) => x.url));
  });

  it('v3.5 sends a transparent background only when asked', async () => {
    const model = version(qwen3VersionIds.v35);
    const png = { outputFormat: 'png' };
    const on = await build('Qwen 3.5', 'txt2img', { model, transparent: true }, png);
    const off = await build('Qwen 3.5', 'txt2img', { model, transparent: false }, png);
    expect(on.input.background).toBe('transparent');
    expect(off.input.background).toBeUndefined();
  });

  it('v3.0 stays on DashScope and keeps its negative prompt', async () => {
    const { input } = await build('Qwen 3', 'txt2img', {
      model: version(qwen3VersionIds.v3),
      negativePrompt: 'blurry',
    });
    expect(input).toMatchObject({
      engine: 'qwen',
      model: '3.0-pro',
      operation: 'createImage',
      negativePrompt: 'blurry',
    });
  });
});
