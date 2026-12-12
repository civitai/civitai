import { describe, expect, it } from 'vitest';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import { migrateTextBlockStorage, moveTextBlockAddress } from '../migrate-text-block';
import { migrateV1GenerationStorage } from '../migrate-v1-storage';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

describe('moveTextBlockAddress', () => {
  it('moves bare text-block keys to the block address and leaves the rest', () => {
    expect(moveTextBlockAddress({ prompt: 'a fox', negativePrompt: 'blur', seed: 4 })).toEqual({
      'prompt@text': 'a fox',
      'negativePrompt@text': 'blur',
      seed: 4,
    });
  });

  it('keeps a value already at the block address and drops the stale bare one', () => {
    expect(moveTextBlockAddress({ prompt: 'old', 'prompt@text': 'new' })).toEqual({
      'prompt@text': 'new',
    });
  });

  it('is undefined when nothing is at a bare text-block key', () => {
    expect(moveTextBlockAddress({ 'prompt@text': 'a fox', seed: 4 })).toBeUndefined();
  });

  // The record a user saved before the move: without it, the first audio prompt erases this one.
  it('a saved image prompt survives typing an audio prompt', () => {
    const intent = moveTextBlockAddress({ workflow: 'txt2img', prompt: 'a castle at dusk' })!;
    const store = generationHub.createStore({
      ext: EXT,
      storage: { load: () => intent, save: () => undefined },
    });
    const prompt = () => (store.getSnapshot().state as { prompt?: string }).prompt;
    store.set({ workflow: 'txt2music', ecosystem: 'Ace' });
    expect(prompt()).toBe('');
    store.set({ prompt: 'a jazz song about rain' });
    store.set({ workflow: 'txt2img', ecosystem: 'Flux1' });
    expect(prompt()).toBe('a castle at dusk');
  });
});

// The form runs the v1 carry-over first (`BaseGenerationForm`), which writes the bare keys.
describe('migrateTextBlockStorage', () => {
  it('moves a v1 prompt, carried over in the same load, to the block address', () => {
    const KEY = 'form-graph:generation';
    const backing = new Map<string, string>([
      ['generation-graph', JSON.stringify({ workflow: 'txt2img', prompt: 'a fox in the snow' })],
    ]);
    const original = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => void backing.set(k, v),
      },
      configurable: true,
    });
    try {
      migrateV1GenerationStorage(KEY);
      migrateTextBlockStorage(KEY);
      const saved = JSON.parse(backing.get(KEY) ?? '{}');
      expect(saved['prompt@text']).toBe('a fox in the snow');
      expect(saved).not.toHaveProperty('prompt');
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { value: original, configurable: true });
    }
  });
});
