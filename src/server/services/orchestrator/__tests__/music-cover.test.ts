import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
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

type Step = { $type: string; input: unknown; metadata?: Record<string, unknown> };

async function submit(input: Record<string, unknown>, baseStepIndex = 0) {
  const parsed = generationHub.parse({ workflow: 'txt2music', ...input }, ext);
  if (!parsed.success) throw new Error(JSON.stringify(parsed.errors));
  if (!('surface' in parsed.data)) throw new Error('Missing surface');
  return (await createFormGraphStepInput(parsed.data, { ...ctx, baseStepIndex })) as Step[];
}

const cover = {
  url: 'https://orchestration.civitai.com/blob/cover.png',
  width: 1024,
  height: 1024,
};

describe.each([
  ['ACE Audio', 'aceStepAudio', { musicMode: 'simple', prompt: 'a jazz song about rain', seed: 7 }],
  [
    'MiniMax Music 3',
    'miniMaxMusic3',
    { musicMode: 'simple', prompt: 'a jazz song about rain', seed: 7 },
  ],
  ['YuE2', 'yuE2', { musicMode: 'simple', prompt: 'a jazz song about rain', seed: 7 }],
  ['Sonilo', 'soniloAudioGen', { prompt: 'a jazz song about rain' }],
  ['Seed Audio', 'seedAudioGen', { musicMode: 'simple', prompt: 'a jazz song about rain' }],
] as const)('%s song cover', (baseModel, songType, input) => {
  it('generates the cover in a hidden step before the song, leaving the song steps intact', async () => {
    const without = await submit({ baseModel, ...input }, 2);
    const withCover = await submit({ baseModel, ...input, generateCover: true }, 2);

    expect(withCover[0]).toMatchObject({
      $type: 'imageGen',
      input: { width: 1024, height: 1024 },
      metadata: { suppressOutput: true },
    });
    expect(JSON.stringify(withCover[0].input)).toContain('a jazz song about rain');
    // every step reference moves past the cover step
    const shifted = JSON.stringify(without).replace(/"\$(\d+)"/g, (_, n) => `"$${Number(n) + 1}"`);
    expect(JSON.stringify(withCover.slice(1))).toEqual(shifted);
  });

  it('keeps an uploaded cover on the song step, where posting reads it', async () => {
    const steps = await submit({ baseModel, ...input, images: [cover] });
    expect(steps.map((s) => s.$type)).not.toContain('imageGen');
    expect(steps.find((s) => s.$type === songType)?.metadata).toEqual({ coverImage: cover });
  });

  it('generates the cover rather than keeping an upload, when both are sent', async () => {
    const steps = await submit({ baseModel, ...input, generateCover: true, images: [cover] });
    expect(steps[0].$type).toBe('imageGen');
    expect(steps.find((s) => s.$type === songType)).not.toHaveProperty('metadata');
  });
});

it('Sonilo sound effects take no cover', async () => {
  const steps = await submit({
    baseModel: 'Sonilo',
    soniloOperation: 'soundEffect',
    prompt: 'A door creaks open',
    generateCover: true,
    images: [cover],
  });
  expect(steps).toHaveLength(1);
  expect(steps[0]).not.toHaveProperty('metadata');
});

describe('Seed Audio voice and sound effects', () => {
  it.each(['txt2speech', 'txt2sfx'])('%s takes no cover', async (workflow) => {
    const steps = await submit({
      baseModel: 'Seed Audio',
      workflow,
      prompt: 'A door creaks open',
      speechText: 'Hello there.',
      generateCover: true,
      images: [cover],
    });
    expect(steps).toHaveLength(1);
    expect(steps[0]).not.toHaveProperty('metadata');
  });
});
