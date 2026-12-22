import { describe, expect, it } from 'vitest';

import { createAceAudioInput } from '../form-graph/ace.handler';
import type { GenerationHandlerCtx } from '../orchestration-new.service';

const ctx = {
  airs: { getOrThrow: (id: number) => `air:${id}` },
  user: { id: 1, isModerator: false },
  baseStepIndex: 0,
} as unknown as GenerationHandlerCtx;

const custom = (extra: Record<string, unknown>) => ({
  ecosystem: 'Ace',
  musicMode: 'custom',
  prompt: 'synthwave, dreamy',
  lyrics: '[Verse]\nneon rain',
  duration: 30,
  seed: 7,
  ...extra,
});

async function steps(data: Record<string, unknown>) {
  return (await createAceAudioInput(data as never, ctx)) as unknown as {
    $type: string;
    input: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }[];
}

// Each $ref path must name a field the drafting step is made to return, or ACE gets `undefined`.
describe('an ACE song in simple mode', () => {
  it('reads every drafted field from the drafting step, which is made to return them', async () => {
    const all = await steps({
      ecosystem: 'Ace',
      musicMode: 'simple',
      prompt: 'rain',
      duration: 30,
    });
    expect(all.map((s) => s.$type)).toEqual(['chatCompletion', 'aceStepAudio']);
    const format = all[0].input.responseFormat as {
      jsonSchema: { schema: { required: string[] } };
    };
    const refs = Object.values(all[1].input).filter(
      (v): v is { $ref: string; path: string } => typeof v === 'object' && v !== null && '$ref' in v
    );
    expect(refs.map((r) => r.path).sort()).toEqual(
      ['caption', 'key', 'lyrics', 'bpm'].map((f) => `output.parsed.${f}`).sort()
    );
    for (const { $ref, path } of refs) {
      expect($ref).toBe('$0');
      expect(format.jsonSchema.schema.required).toContain(path.replace('output.parsed.', ''));
    }
  });
});

describe('an ACE song in custom mode', () => {
  it('sends the chosen key', async () => {
    const all = await steps(custom({ key: 'E minor' }));
    expect(all.map((s) => s.$type)).toEqual(['aceStepAudio']);
    expect(all[0].input.key).toBe('E minor');
  });

  it('with an Auto key, drafts one from the description and lyrics', async () => {
    const all = await steps(custom({ key: 'auto', generateCover: true }));
    expect(all.map((s) => s.$type)).toEqual(['imageGen', 'chatCompletion', 'aceStepAudio']);
    expect(all[2].input.key).toEqual({ $ref: '$1', path: 'output.parsed.key' });
    const draft = all[1].input as {
      messages: { content: string }[];
      responseFormat: { jsonSchema: { schema: { properties: { key: { enum: string[] } } } } };
    };
    expect(draft.messages.at(-1)!.content).toContain('neon rain');
    expect(draft.responseFormat.jsonSchema.schema.properties.key.enum).toContain('E minor');
    expect(draft.responseFormat.jsonSchema.schema.properties.key.enum).not.toContain('auto');
  });
});

// A snippet variant's steps follow earlier ones in the same workflow, and a cover step comes first.
it.each([
  [false, '$3'],
  [true, '$4'],
] as const)('with a cover step: %s, ACE reads the draft at %s', async (generateCover, draft) => {
  const all = (await createAceAudioInput(
    { ecosystem: 'Ace', musicMode: 'simple', prompt: 'rain', duration: 30, generateCover } as never,
    { ...ctx, baseStepIndex: 3 }
  )) as unknown as { $type: string; input: Record<string, unknown> }[];
  expect(all.at(-1)!.input.lyrics).toEqual({ $ref: draft, path: 'output.parsed.lyrics' });
});
