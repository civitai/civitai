import { describe, expect, it } from 'vitest';
import {
  getEcosystemDisplayItems,
  isBaseModelGenerationSupported,
  isSelfHostedEcosystem,
} from '@civitai/shared/basemodel.constants';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { normalizeSelection } from '~/shared/form-graph/generation/base-model';
import type { GenerationCtx } from '~/shared/generation/context';
import { getSurfaceStates } from '~/shared/form-graph/generation/surface-gates';
import { createFormGraphStepInput } from '../form-graph';
import { formatStepOutputs, type GenerationHandlerCtx } from '../orchestration-new.service';
import { mapDataToGraphInput } from '../legacy-metadata-mapper';
import type { GenerationResource } from '~/shared/types/generation.types';

const ext: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 1 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};
const ctx = {
  airs: {
    getOrThrow: () => {
      throw new Error('YuE2 uses the recipe checkpoint');
    },
  },
  user: { id: 1, isModerator: true },
  baseStepIndex: 0,
} as unknown as GenerationHandlerCtx;
const base = {
  workflow: 'txt2music',
  ecosystem: 'YuE2',
  musicMode: 'custom',
  prompt: 'Warm synth-pop, female vocals, 105 BPM',
  lyrics: '[verse]\nMorning light is on the water',
  seed: 42,
};

const parse = (input: Record<string, unknown>) =>
  generationHub.parse(normalizeSelection(input), ext);
const dispatch = createFormGraphStepInput;

describe('YuE2', () => {
  it('opens the official model card in the music generator with v2 selected', () => {
    const model = {
      id: 3337846,
      baseModel: 'YuE2',
      model: { id: 2944296, type: 'Checkpoint' },
    };
    const params = mapDataToGraphInput({}, [model as GenerationResource]);
    expect(params).toMatchObject({ ecosystem: 'YuE2', workflow: 'txt2music' });
    const parsed = parse({ ...params, model, prompt: 'A hopeful synth-pop song' });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toMatchObject({
      surface: 'YuE2',
      workflow: 'txt2music',
      model: { id: 3337846 },
      musicMode: 'simple',
    });
  });

  it('selects the official v2 checkpoint when starting from the ecosystem picker', () => {
    const parsed = parse(base);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toMatchObject({ model: { id: 3337846 } });
  });

  async function submit(overrides: Record<string, unknown> = {}) {
    const parsed = parse({ ...base, ...overrides });
    if (!parsed.success) throw new Error(JSON.stringify(parsed.errors));
    if (!('surface' in parsed.data)) throw new Error('Missing surface');
    expect(parsed.data.surface).toBe('YuE2');
    return dispatch(parsed.data, ctx);
  }

  // A snippet variant's steps follow earlier ones in the same workflow.
  it('reads the draft by its place in the whole workflow', async () => {
    const parsed = parse({ ...base, musicMode: 'simple', prompt: 'a song about rain' });
    if (!parsed.success) throw new Error(JSON.stringify(parsed.errors));
    if (!('surface' in parsed.data)) throw new Error('Missing surface');
    const [, music] = await dispatch(parsed.data, { ...ctx, baseStepIndex: 3 });
    expect((music.input as { style: unknown }).style).toEqual({
      $ref: '$3',
      path: 'output.parsed.caption',
    });
  });

  it('defaults to a single prompt and drops inactive Custom controls', () => {
    const parsed = parse({
      ...base,
      musicMode: undefined,
      prompt: 'A hopeful synth-pop song about sunrise',
      steps: 80,
      yue2Mode: 'off',
      yue2Abc: 'X:1\nK:C\nC D E G |',
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toMatchObject({ musicMode: 'simple', duration: 120 });
    for (const key of ['lyrics', 'steps', 'yue2Mode', 'yue2Abc']) {
      expect(parsed.data).not.toHaveProperty(key);
    }
  });

  it('requires only the prompt in Simple mode', () => {
    const parsed = parse({ workflow: 'txt2music', ecosystem: 'YuE2', prompt: '   ' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(Object.keys(parsed.errors)).toEqual(['prompt']);
  });

  it('drafts lyrics with the same hidden chat step and schema as MiniMax', async () => {
    const prompt = 'A hopeful synth-pop song about sunrise';
    const result = await submit({ musicMode: 'simple', prompt, duration: 60 });
    expect(result.map((step) => step.$type)).toEqual(['chatCompletion', 'yuE2']);
    const [chat, music] = result;
    expect(chat).toMatchObject({
      metadata: { suppressOutput: true },
      input: {
        model: 'openai/gpt-4o-mini',
        temperature: 0.9,
        responseFormat: {
          type: 'json_schema',
          jsonSchema: {
            name: 'song_concept',
            strict: true,
            schema: {
              type: 'object',
              properties: { caption: { type: 'string' }, lyrics: { type: 'string' } },
              required: ['caption', 'lyrics'],
              additionalProperties: false,
            },
          },
        },
      },
    });
    expect(music.input).toEqual({
      loras: {},
      style: { $ref: '$0', path: 'output.parsed.caption' },
      lyrics: { $ref: '$0', path: 'output.parsed.lyrics' },
      seed: 42,
      maxDuration: 60,
      steps: 32,
      mode: 'full',
    });

    const minimax = parse({
      workflow: 'txt2music',
      ecosystem: 'MiniMaxMusic3',
      prompt,
      duration: 60,
    });
    if (!minimax.success) throw new Error(JSON.stringify(minimax.errors));
    if (!('surface' in minimax.data)) throw new Error('Missing surface');
    expect((await dispatch(minimax.data, ctx))[0]).toEqual(chat);
  });

  it('uses automatic score planning and default steps despite stale Custom values', async () => {
    const [, music] = await submit({
      musicMode: 'simple',
      prompt: 'A hopeful synth-pop song',
      yue2Mode: 'off',
      yue2Abc: 'X:1\nK:C\nC D E G |',
      steps: 80,
    });
    expect(music.input).toMatchObject({ mode: 'full', steps: 32 });
    expect(music.input).not.toHaveProperty('abc');
  });

  it('submits instrumental Custom requests without lyrics and keeps score planning enabled', async () => {
    const [music] = await submit({ instrumental: true, lyrics: undefined, yue2Mode: 'off' });
    expect(music.input).toMatchObject({ instrumental: true, lyrics: '', mode: 'full' });
  });

  it('sends a Simple instrumental with empty lyrics, whatever the draft writes', async () => {
    const [, music] = await submit({
      musicMode: 'simple',
      instrumental: true,
      prompt: 'A quiet piano instrumental',
    });
    expect(music.input).toMatchObject({ instrumental: true, lyrics: '', mode: 'full' });
  });

  it('sends required text and the live contract defaults without a resource override', async () => {
    const steps = await submit();
    expect(steps).toEqual([
      {
        $type: 'yuE2',
        input: {
          loras: {},
          style: base.prompt,
          lyrics: base.lyrics,
          seed: 42,
          maxDuration: 120,
          steps: 32,
          mode: 'full',
          abc: undefined,
        },
      },
    ]);
  });

  it.each(['prompt', 'lyrics'])('rejects blank %s', (key) => {
    const parsed = parse({ ...base, [key]: '   ' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(Object.keys(parsed.errors)).toContain(key);
  });

  it('clamps stored duration and steps to the API limits', async () => {
    const [step] = await submit({ duration: 900, steps: 120 });
    expect(step.input).toMatchObject({ maxDuration: 360, steps: 100 });
  });

  it('preserves a supplied ABC melody', async () => {
    const abc = 'X:1\nM:4/4\nL:1/4\nK:C\nC D E G |';
    const [step] = await submit({ yue2Mode: 'melody', yue2Abc: abc });
    expect(step.input).toMatchObject({ mode: 'melody', abc });
  });

  it('omits a stale score when planning is off', async () => {
    const [step] = await submit({ yue2Mode: 'off', yue2Abc: 'X:1\nK:C\nC D E G |' });
    expect(step.input).toMatchObject({ mode: 'off' });
    expect(step.input).not.toHaveProperty('abc', expect.any(String));
  });

  it('generates an int32 seed when none was selected', async () => {
    const [step] = await submit({ seed: undefined });
    if (step.$type !== 'yuE2') throw new Error('Expected YuE2');
    expect(step.input.seed).toBeGreaterThanOrEqual(0);
    expect(step.input.seed).toBeLessThanOrEqual(2147483647);
  });
});

describe('YuE2 visibility', () => {
  it('is offered without a feature flag alongside the other music generators', () => {
    const states = getSurfaceStates('txt2music', { ...ext, flags: {} });
    expect(states.hiddenSurfaces).not.toContain('YuE2');
    expect(states.compatibleSurfaces).toEqual(
      expect.arrayContaining(['Ace', 'MiniMaxMusic3', 'YuE2'])
    );
  });

  // Gate rules are the ONLY mechanism that hides a surface now that the
  // feature-flag gate is gone, and this is the only absolute assertion that the
  // fold runs at all — deleting it otherwise breaks no test.
  it('hides a surface a gate rule targets, and leaves its siblings alone', () => {
    const gateRules = [
      {
        id: 'hide-yue2',
        name: '',
        availableTo: 'nobody' as const,
        presentation: 'hidden' as const,
        baseModels: [],
        ecosystems: ['YuE2'],
        workflows: [],
        modelVersionIds: [],
      },
    ];
    const gated = getSurfaceStates('txt2music', { ...ext, gateRules });
    expect(gated.hiddenSurfaces).toContain('YuE2');
    expect(gated.compatibleSurfaces).not.toContain('YuE2');
    expect(gated.compatibleSurfaces).toEqual(expect.arrayContaining(['Ace', 'MiniMaxMusic3']));
  });
});

it('formats a completed YuE2 song as playable audio', () => {
  const { output } = formatStepOutputs({
    $type: 'yuE2',
    name: '$0',
    output: {
      blob: { id: 'song.mp3', type: 'audio', url: 'https://example.com/song.mp3', available: true },
    },
  } as Parameters<typeof formatStepOutputs>[0]);
  expect(output).toHaveLength(1);
  expect(output[0]).toMatchObject({ type: 'audio', url: 'https://example.com/song.mp3' });
});

it('offers YuE2 in the audio picker and applies self-hosted availability', () => {
  expect(getEcosystemDisplayItems({ outputType: 'audio', compatibleEcosystems: ['YuE2'] })).toEqual(
    expect.arrayContaining([expect.objectContaining({ key: 'YuE2', compatible: true })])
  );
  expect(isSelfHostedEcosystem('YuE2')).toBe(true);
  expect(isBaseModelGenerationSupported('YuE2', 'Checkpoint')).toBe(true);
  expect(isBaseModelGenerationSupported('YuE2', 'LORA')).toBe(false);
});
