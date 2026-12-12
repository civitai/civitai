import { describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

const {
  assertRecommendedSettingsForType,
  fitsAsTurboLora,
  withCheckedTurboLora,
  withPairedStrength,
} = await import('~/server/services/model-version.service');

const range = { min: 4, max: 12, default: 8 };
const turbo = { steps: range, cfgScale: { min: 1, max: 1.5, default: 1 } };

describe('assertRecommendedSettingsForType', () => {
  const samplingMode = 'turbo' as const;

  it('takes a sampling mode on a LoRA whose base model has that sampling mode', () => {
    expect(() =>
      assertRecommendedSettingsForType(
        { samplingMode, sampling: turbo },
        { modelType: 'LORA', baseModel: 'MOSS Image' }
      )
    ).not.toThrow();
  });

  it('takes a sampling mode with no band of its own', () => {
    expect(() =>
      assertRecommendedSettingsForType({ samplingMode }, { modelType: 'LORA', baseModel: 'Anima' })
    ).not.toThrow();
  });

  it.each(['LoCon', 'DoRA'] as const)('takes a sampling mode on a %s too', (modelType) => {
    expect(() =>
      assertRecommendedSettingsForType({ samplingMode }, { modelType, baseModel: 'MOSS Image' })
    ).not.toThrow();
  });

  // A client that predates `samplingMode` still sends the block during the deploy.
  it('reads a turbo block as the turbo sampling mode', () => {
    expect(() =>
      assertRecommendedSettingsForType({ turbo }, { modelType: 'LORA', baseModel: 'HiDream' })
    ).toThrow(/Turbo LoRAs are not supported for HiDream/);
  });

  it('refuses a sampling mode on a checkpoint', () => {
    expect(() =>
      assertRecommendedSettingsForType(
        { samplingMode },
        { modelType: 'Checkpoint', baseModel: 'MOSS Image' }
      )
    ).toThrow(/LoRA/);
  });

  // The editor never offers a mode the base model has no row for; the API must not either.
  it('refuses a mode the base model has no sampling mode row for', () => {
    expect(() =>
      assertRecommendedSettingsForType(
        { samplingMode },
        { modelType: 'LORA', baseModel: 'HiDream' }
      )
    ).toThrow(/not supported/);
    expect(() =>
      assertRecommendedSettingsForType(
        { samplingMode: 'lightning' },
        { modelType: 'LORA', baseModel: 'Anima' }
      )
    ).toThrow(/Lightning LoRAs are not supported/);
  });

  it('refuses a band on a LoRA with no sampling mode', () => {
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

// The previous release serves a checkpoint's stored Turbo LoRA to every viewer.
describe('fitsAsTurboLora', () => {
  const mossTurbo = {
    baseModel: 'MOSS Image',
    type: 'LORA' as const,
    settings: { samplingMode: 'turbo' },
  };

  it('keeps a Turbo LoRA that loads on the checkpoint', () => {
    expect(fitsAsTurboLora('MOSS Image', mossTurbo)).toBe(true);
    expect(fitsAsTurboLora('MOSS Image', { ...mossTurbo, settings: { turbo } })).toBe(true);
  });

  it('drops a LoRA that is not a Turbo LoRA', () => {
    expect(fitsAsTurboLora('MOSS Image', { ...mossTurbo, settings: {} })).toBe(false);
    expect(fitsAsTurboLora('MOSS Image', { ...mossTurbo, type: 'Checkpoint' })).toBe(false);
  });

  it('drops a Turbo LoRA of a base model that does not load on the checkpoint', () => {
    expect(fitsAsTurboLora('MOSS Image', { ...mossTurbo, baseModel: 'Anima' })).toBe(false);
  });

  it('drops it on a checkpoint whose base model has no Turbo', () => {
    expect(fitsAsTurboLora('HiDream', { ...mossTurbo, baseModel: 'HiDream' })).toBe(false);
  });
});

describe('withCheckedTurboLora', () => {
  const generation = { turboLora: { id: 7, strength: 0.8 } };
  const stored = (row: unknown) => {
    dbMock.dbRead.modelVersion.findUnique.mockResolvedValue(row);
    dbMock.dbWrite.modelVersion.findUnique.mockResolvedValue(row);
  };
  const checkpoint = { modelType: 'Checkpoint' as const, baseModel: 'MOSS Image' };
  const mossTurbo = {
    baseModel: 'MOSS Image',
    settings: { samplingMode: 'turbo' },
    model: { type: 'LORA' },
  };

  it('keeps a Turbo LoRA that fits the checkpoint', async () => {
    stored(mossTurbo);
    expect(await withCheckedTurboLora({ generation }, checkpoint)).toEqual({ generation });
  });

  it('drops one that does not fit, or no longer exists', async () => {
    stored({ ...mossTurbo, settings: {} });
    expect(
      (await withCheckedTurboLora({ generation }, checkpoint))?.generation?.turboLora
    ).toBeNull();
    stored(null);
    expect(
      (await withCheckedTurboLora({ generation }, checkpoint))?.generation?.turboLora
    ).toBeNull();
  });

  it('drops one it cannot check, with no base model', async () => {
    stored(mossTurbo);
    const settings = await withCheckedTurboLora({ generation }, { modelType: 'Checkpoint' });
    expect(settings?.generation?.turboLora).toBeNull();
  });

  it('drops the key on a version that is not a checkpoint', async () => {
    stored(mossTurbo);
    const settings = await withCheckedTurboLora(
      { strength: 1, generation },
      { modelType: 'LORA', baseModel: 'MOSS Image' }
    );
    expect(settings).toEqual({ strength: 1, generation: undefined });
  });
});
