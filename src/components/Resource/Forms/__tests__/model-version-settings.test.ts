import { describe, expect, it } from 'vitest';
import { scopeRecommendedSettings } from '~/components/Resource/Forms/model-version-settings';
import { recommendedSettingsSchema } from '~/server/schema/model-version.schema';

const range = { min: 4, max: 8, default: 8 };
const sampling = { steps: range, cfgScale: { min: 1, max: 1, default: 1 } };

describe('scopeRecommendedSettings', () => {
  // A LoRA moved to a base model with no sampling mode keeps its old choice in the form; sent along,
  // the server refuses every later save of that version.
  it('drops a sampling mode the editor no longer renders, with its sampling', () => {
    const scoped = scopeRecommendedSettings(
      { strength: 1, samplingMode: 'turbo', sampling },
      { samplingModeSection: false, turboLoraPicker: false }
    );
    expect(scoped).toEqual({
      strength: 1,
      generation: undefined,
      samplingMode: undefined,
      sampling: undefined,
      turbo: undefined,
    });
  });

  // The turbo block is rebuilt on submit; one loaded with the version must not ride along.
  it('keeps a sampling mode the editor rendered, with its sampling, and no loaded turbo block', () => {
    const scoped = scopeRecommendedSettings(
      { samplingMode: 'turbo', sampling, turbo: sampling },
      { samplingModeSection: true, turboLoraPicker: false }
    );
    expect(scoped).toMatchObject({ samplingMode: 'turbo', sampling });
    expect(scoped?.turbo).toBeUndefined();
  });

  // Unticking the sampling mode leaves the band inputs' values in the form; the server refuses a
  // band on a LoRA with no sampling mode.
  it('drops a band left over from a sampling mode that was switched off', () => {
    const scoped = scopeRecommendedSettings(
      { samplingMode: null, sampling },
      { samplingModeSection: true, turboLoraPicker: false }
    );
    expect(scoped?.sampling).toBeUndefined();
  });

  // Saves replace the whole settings JSON, and the generator's Turbo starts on this key.
  it("keeps a checkpoint's Turbo LoRA through the form schema where the editor shows its picker", () => {
    const generation = { turboLora: { id: 7, strength: 0.8 } };
    const parsed = recommendedSettingsSchema.parse({ strength: 1, generation });
    expect(
      scopeRecommendedSettings(parsed, { samplingModeSection: false, turboLoraPicker: true })
        ?.generation
    ).toEqual(generation);
  });

  // A checkpoint moved to a base model with no turbo mode keeps its old pick in the form.
  it("drops a Turbo LoRA the editor didn't show", () => {
    const settings = { generation: { turboLora: { id: 7 } } };
    expect(
      scopeRecommendedSettings(settings, { samplingModeSection: false, turboLoraPicker: false })
        ?.generation
    ).toBeUndefined();
  });

  it('passes an absent settings object through', () => {
    expect(
      scopeRecommendedSettings(null, { samplingModeSection: true, turboLoraPicker: false })
    ).toBeNull();
  });
});
