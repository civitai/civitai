import { describe, expect, it } from 'vitest';
import '~/__tests__/mocks/db.mock';

const { assertRecommendedSettingsForType, withPairedStrength } = await import(
  '~/server/services/model-version.service'
);

const range = { min: 4, max: 12, default: 8 };
const turbo = { steps: range, cfgScale: { min: 1, max: 1.5, default: 1 } };

describe('assertRecommendedSettingsForType', () => {
  const accelerator = 'turbo' as const;

  it('takes an accelerator on a LoRA whose base model has that accelerator', () => {
    expect(() =>
      assertRecommendedSettingsForType(
        { accelerator, sampling: turbo },
        { modelType: 'LORA', baseModel: 'MOSS Image' }
      )
    ).not.toThrow();
  });

  it('takes an accelerator with no band of its own', () => {
    expect(() =>
      assertRecommendedSettingsForType({ accelerator }, { modelType: 'LORA', baseModel: 'Anima' })
    ).not.toThrow();
  });

  it.each(['LoCon', 'DoRA'] as const)('takes an accelerator on a %s too', (modelType) => {
    expect(() =>
      assertRecommendedSettingsForType({ accelerator }, { modelType, baseModel: 'MOSS Image' })
    ).not.toThrow();
  });

  // A client that predates `accelerator` still sends the block during the deploy.
  it('reads a turbo block as the turbo accelerator', () => {
    expect(() =>
      assertRecommendedSettingsForType({ turbo }, { modelType: 'LORA', baseModel: 'HiDream' })
    ).toThrow(/Turbo LoRAs are not supported for HiDream/);
  });

  it('refuses an accelerator on a checkpoint', () => {
    expect(() =>
      assertRecommendedSettingsForType(
        { accelerator },
        { modelType: 'Checkpoint', baseModel: 'MOSS Image' }
      )
    ).toThrow(/LoRA/);
  });

  // The editor never offers a kind the base model has no row for; the API must not either.
  it('refuses a kind the base model has no accelerator row for', () => {
    expect(() =>
      assertRecommendedSettingsForType({ accelerator }, { modelType: 'LORA', baseModel: 'HiDream' })
    ).toThrow(/not supported/);
    expect(() =>
      assertRecommendedSettingsForType(
        { accelerator: 'lightning' },
        { modelType: 'LORA', baseModel: 'Anima' }
      )
    ).toThrow(/Lightning LoRAs are not supported/);
  });

  it('refuses a band on a LoRA that is no accelerator', () => {
    expect(() =>
      assertRecommendedSettingsForType(
        { sampling: turbo },
        { modelType: 'LORA', baseModel: 'Anima' }
      )
    ).toThrow(/sampling/);
  });
});

describe('withPairedStrength', () => {
  const resource = {
    id: 1,
    settings: { strength: { min: 0, max: 1, default: 0.7 } },
    turbo: true,
  } as unknown as Parameters<typeof withPairedStrength>[0];

  it("takes the row's strength and nothing else from its settings JSON", () => {
    const paired = withPairedStrength(resource, {
      strength: 0.6,
      minStrength: 5,
      turbo: { steps: { min: 1, max: 2, default: 1 } },
    });
    expect(paired).toEqual({ ...resource, strength: 0.6 });
  });

  it.each([null, undefined, {}, { strength: null }])(
    "falls back to the version's default for %s",
    (row) => {
      expect(withPairedStrength(resource, row)).toEqual({ ...resource, strength: 0.7 });
    }
  );
});
