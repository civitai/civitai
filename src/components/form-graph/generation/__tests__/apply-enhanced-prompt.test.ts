import { describe, expect, it } from 'vitest';
import { applyEnhancedPrompt } from '~/components/form-graph/generation/apply-enhanced-prompt';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: { wildcards: true },
  gateRules: [],
};

/** Enhance from a form, then Apply: the form's Back restores the workflow and ecosystem. */
function enhanceAndApply(workflow: string, ecosystem: string, negativePrompt?: string) {
  const store = generationHub.createStore({ ext: EXT });
  store.set({ workflow, ecosystem });
  store.set({ prompt: 'a song about rain' });
  store.set({ workflow: 'prompt:enhance' });
  applyEnhancedPrompt(
    store,
    () => store.set({ workflow, ecosystem }),
    'a melancholic lo-fi song about rain on a tin roof',
    negativePrompt
  );
  return store.getSnapshot().state as {
    workflow?: string;
    prompt?: string;
    negativePrompt?: string;
  };
}

describe('applying an enhanced prompt', () => {
  it.each(['Ace', 'MiniMaxMusic3', 'SeedAudio'])('fills the %s music prompt', (ecosystem) => {
    expect(enhanceAndApply('txt2music', ecosystem)).toMatchObject({
      workflow: 'txt2music',
      prompt: 'a melancholic lo-fi song about rain on a tin roof',
    });
  });

  it('still fills an image prompt', () => {
    expect(enhanceAndApply('txt2img', 'Flux1')).toMatchObject({
      workflow: 'txt2img',
      prompt: 'a melancholic lo-fi song about rain on a tin roof',
    });
  });

  it('fills the negative prompt too, when the enhancement has one', () => {
    expect(enhanceAndApply('txt2img', 'SDXL', 'blurry, low quality')).toMatchObject({
      workflow: 'txt2img',
      negativePrompt: 'blurry, low quality',
    });
  });
});
