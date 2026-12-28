import { describe, expect, it } from 'vitest';
import {
  SEED_AUDIO_DESCRIPTION_MAX_LENGTH,
  SEED_AUDIO_FIELD_BUDGET,
  SEED_AUDIO_MAX_PROMPT_LENGTH,
  SEED_AUDIO_TEXT_MAX_LENGTH,
  seedAudioDurations,
} from '~/shared/constants/seed-audio.constants';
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
  airs: {
    getOrThrow: () => {
      throw new Error('Seed Audio takes no resources');
    },
  },
  user: { id: 1, isModerator: true },
  baseStepIndex: 0,
} as unknown as GenerationHandlerCtx;

const parse = (input: Record<string, unknown>, gateRules = ext.gateRules) =>
  generationHub.parse({ baseModel: 'Seed Audio', ...input }, { ...ext, gateRules });

async function submit(input: Record<string, unknown>, baseStepIndex = 0) {
  const parsed = parse(input);
  if (!parsed.success) throw new Error(JSON.stringify(parsed.errors));
  if (!('surface' in parsed.data)) throw new Error('Missing surface');
  expect(parsed.data.surface).toBe('SeedAudio');
  return createFormGraphStepInput(parsed.data, { ...ctx, baseStepIndex });
}

describe('Seed Audio', () => {
  describe('voice', () => {
    const voice = {
      workflow: 'txt2speech',
      prompt: 'A warm elderly British man, slow and gentle.',
      speechText: 'The garden remembers every season.',
      duration: 10,
    };

    it('quotes the words to speak after the voice, and sends the length', async () => {
      expect(await submit(voice)).toEqual([
        {
          $type: 'seedAudioGen',
          input: {
            operation: 'generate',
            prompt:
              'A warm elderly British man, slow and gentle. The speaker says exactly: "The garden remembers every season."',
            suggestedDuration: 10,
          },
        },
      ]);
    });

    it('refuses a voice with no words to speak', () => {
      expect(parse({ ...voice, speechText: '  ' }).success).toBe(false);
    });
  });

  it('drops an image carried over from another audio model', async () => {
    const [step] = await submit({
      workflow: 'txt2sfx',
      prompt: 'distant thunder',
      images: [{ url: 'https://x/cover.jpg', width: 512, height: 512 }],
    });
    expect(step.input).not.toHaveProperty('referenceImage');
  });

  it('asks for a sound effect without speech or music, 5 seconds by default', async () => {
    const [step] = await submit({ workflow: 'txt2sfx', prompt: 'distant thunder' });
    expect(step.input).toEqual({
      operation: 'generate',
      prompt: 'A sound effect with no speech or music: distant thunder',
      suggestedDuration: 5,
    });
  });

  describe('music', () => {
    it('custom: the description, then the lyrics block', async () => {
      const [step] = await submit({
        workflow: 'txt2music',
        musicMode: 'custom',
        prompt: 'Upbeat acoustic folk.',
        lyrics: '[Verse]\nSunlight on the river',
        duration: 30,
      });
      expect(step.input).toEqual({
        operation: 'generate',
        prompt: 'A song. Upbeat acoustic folk.\n\nLyrics:\n[Verse]\nSunlight on the river',
        suggestedDuration: 30,
      });
    });

    it('custom without lyrics sends the description alone', async () => {
      const [step] = await submit({
        workflow: 'txt2music',
        musicMode: 'custom',
        prompt: 'Lo-fi beat, no vocals.',
        duration: 30,
      });
      expect(step.input).toMatchObject({
        prompt: 'A song. Lo-fi beat, no vocals.',
      });
    });

    it('instrumental: the description alone, with no drafting step', async () => {
      const steps = await submit({
        workflow: 'txt2music',
        instrumental: true,
        musicMode: 'simple',
        prompt: 'Mellow lo-fi piano.',
        lyrics: '[Verse]\nSunlight on the river',
        duration: 30,
      });
      expect(steps).toEqual([
        {
          $type: 'seedAudioGen',
          input: {
            operation: 'generate',
            prompt: 'An instrumental piece with no vocals. Mellow lo-fi piano.',
            suggestedDuration: 30,
          },
        },
      ]);
    });

    it('simple: a drafting step writes the prompt the audio step reads', async () => {
      // $ref addresses the drafting step by its position in the whole workflow
      const steps = await submit({ workflow: 'txt2music', prompt: 'a jazz song about rain' }, 2);
      expect(steps).toHaveLength(2);
      expect(steps[0]).toMatchObject({ $type: 'chatCompletion' });
      const draft = JSON.stringify(steps[0].input);
      expect(draft).toContain('a jazz song about rain');
      expect(draft).toContain('a song of at most 60 seconds.');
      expect(draft).toContain(String(SEED_AUDIO_MAX_PROMPT_LENGTH));
      expect(draft).toContain(' at most 15 sung lines,');
      // a request for no vocals typed in the prompt rather than made with the switch
      expect(draft).toContain('If the request asks for an instrumental');
      // the audio step reads output.parsed.prompt, so the draft must be made to return it
      const format = (
        steps[0].input as { responseFormat: { jsonSchema: { schema: { required: string[] } } } }
      ).responseFormat.jsonSchema.schema;
      expect(format.required).toContain('prompt');
      // asked for a separate caption too, the drafting model returned only the opening line
      expect(format.required).not.toContain('caption');
      expect(steps[1]).toEqual({
        $type: 'seedAudioGen',
        input: {
          operation: 'generate',
          prompt: { $ref: '$2', path: 'output.parsed.prompt' },
          suggestedDuration: 60,
        },
      });
    });
  });

  // A gate rule on the workflow or the base model turns Seed Audio off; either way the parse refuses
  // instead of throwing.
  const gate = (
    target: 'workflows' | 'baseModels',
    key: string,
    presentation: 'hidden' | 'disabled'
  ) => ({
    id: 'off',
    name: 'off',
    availableTo: 'nobody' as const,
    presentation,
    workflows: target === 'workflows' ? [key] : [],
    baseModels: target === 'baseModels' ? [key] : [],
    ecosystems: [],
    modelVersionIds: [],
  });
  it.each([
    ['txt2speech', 'workflows', 'workflow'],
    ['txt2sfx', 'workflows', 'workflow'],
    ['txt2speech', 'baseModels', 'baseModel'],
    ['txt2sfx', 'baseModels', 'baseModel'],
  ] as const)('%s gated on its %s is refused on %s', (workflow, target, field) => {
    const input = { workflow, prompt: 'rain', speechText: 'hi' };
    expect(parse(input).success).toBe(true);
    for (const presentation of ['hidden', 'disabled'] as const) {
      const key = target === 'workflows' ? workflow : 'Seed Audio';
      const gated = parse(input, [gate(target, key, presentation)]);
      expect(gated.success ? [] : Object.keys(gated.errors), presentation).toContain(field);
    }
  });

  it.each([
    [
      'voice',
      {
        workflow: 'txt2speech',
        prompt: 'v'.repeat(SEED_AUDIO_DESCRIPTION_MAX_LENGTH),
        speechText: 's'.repeat(SEED_AUDIO_TEXT_MAX_LENGTH),
        duration: seedAudioDurations.txt2speech.max,
      },
    ],
    [
      'sound effect',
      {
        workflow: 'txt2sfx',
        prompt: 'p'.repeat(SEED_AUDIO_FIELD_BUDGET),
        duration: seedAudioDurations.txt2sfx.max,
      },
    ],
    [
      'custom music',
      {
        workflow: 'txt2music',
        musicMode: 'custom',
        prompt: 'd'.repeat(SEED_AUDIO_DESCRIPTION_MAX_LENGTH),
        lyrics: 'l'.repeat(SEED_AUDIO_TEXT_MAX_LENGTH),
        duration: seedAudioDurations.txt2music.max,
      },
    ],
  ])('keeps a %s prompt with every field full within the prompt limit', async (_, input) => {
    const [step] = await submit(input);
    expect((step.input as { prompt: string }).prompt.length).toBeLessThanOrEqual(
      SEED_AUDIO_MAX_PROMPT_LENGTH
    );
  });
});
