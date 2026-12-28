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

/** Enhance from a form, then Apply: the form's Back restores the workflow and base model. */
function enhanceAndApply(workflow: string, baseModel: string, negativePrompt?: string) {
  const store = generationHub.createStore({ ext: EXT });
  store.set({ workflow, baseModel });
  store.set({ prompt: 'a song about rain' });
  store.set({ workflow: 'prompt:enhance' });
  applyEnhancedPrompt(
    store,
    () => store.set({ workflow, baseModel }),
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
  it.each(['ACE Audio', 'MiniMax Music 3', 'Seed Audio'])(
    'fills the %s music prompt',
    (baseModel) => {
      expect(enhanceAndApply('txt2music', baseModel)).toMatchObject({
        workflow: 'txt2music',
        prompt: 'a melancholic lo-fi song about rain on a tin roof',
      });
    }
  );

  it('still fills an image prompt', () => {
    expect(enhanceAndApply('txt2img', 'Flux.1 D')).toMatchObject({
      workflow: 'txt2img',
      prompt: 'a melancholic lo-fi song about rain on a tin roof',
    });
  });

  it('fills the negative prompt too, when the enhancement has one', () => {
    expect(enhanceAndApply('txt2img', 'SDXL 1.0', 'blurry, low quality')).toMatchObject({
      workflow: 'txt2img',
      negativePrompt: 'blurry, low quality',
    });
  });
});
