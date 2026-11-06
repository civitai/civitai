import { describe, expect, it } from 'vitest';
import { scopeRecommendedSettings } from '~/components/Resource/Forms/model-version-settings';

const range = { min: 4, max: 8, default: 8 };
const sampling = { steps: range, cfgScale: { min: 1, max: 1, default: 1 } };

describe('scopeRecommendedSettings', () => {
  // A LoRA moved to a base model with no accelerator keeps its old choice in the form; sent along,
  // the server refuses every later save of that version.
  it('drops an accelerator the editor no longer renders, with its sampling', () => {
    const scoped = scopeRecommendedSettings(
      { strength: 1, accelerator: 'turbo', sampling },
      { acceleratorSection: false, turboLoraPicker: false }
    );
    expect(scoped).toEqual({
      strength: 1,
      generation: undefined,
      accelerator: undefined,
      sampling: undefined,
      turbo: undefined,
    });
  });

  // The turbo block is rebuilt on submit; one loaded with the version must not ride along.
  it('keeps an accelerator the editor rendered, with its sampling, and no loaded turbo block', () => {
    const scoped = scopeRecommendedSettings(
      { accelerator: 'turbo', sampling, turbo: sampling },
      { acceleratorSection: true, turboLoraPicker: false }
    );
    expect(scoped).toMatchObject({ accelerator: 'turbo', sampling });
    expect(scoped?.turbo).toBeUndefined();
  });

  // Unticking the accelerator leaves the band inputs' values in the form; the server refuses a
  // band on a LoRA that is no accelerator.
  it('drops a band left over from an accelerator that was switched off', () => {
    const scoped = scopeRecommendedSettings(
      { accelerator: null, sampling },
      { acceleratorSection: true, turboLoraPicker: false }
    );
    expect(scoped?.sampling).toBeUndefined();
  });

  it('keeps only the turbo LoRA of a checkpoint block, and only while the picker renders', () => {
    const settings = { generation: { turboLora: { id: 3413516 } } };
    expect(
      scopeRecommendedSettings(settings, { acceleratorSection: false, turboLoraPicker: true })
        ?.generation
    ).toEqual({ turboLora: { id: 3413516 } });
    expect(
      scopeRecommendedSettings(settings, { acceleratorSection: false, turboLoraPicker: false })
        ?.generation
    ).toBeUndefined();
  });

  it('passes an absent settings object through', () => {
    expect(
      scopeRecommendedSettings(null, { acceleratorSection: true, turboLoraPicker: true })
    ).toBeNull();
  });
});
