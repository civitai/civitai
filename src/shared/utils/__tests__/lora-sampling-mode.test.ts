import { describe, expect, it } from 'vitest';
import { turboSettingsSchema } from '~/server/schema/model-version.schema';
import {
  getLoraSamplingMode,
  readSamplingModeSettings,
  writeSamplingModeSettings,
} from '~/shared/utils/lora-sampling-mode';

// The stored shape, so a written turbo block type-checks where the literal input has none.
type Stored = Parameters<typeof writeSamplingModeSettings>[0];

const band = { steps: { min: 4, max: 8, default: 8 }, cfgScale: { min: 1, max: 1, default: 1 } };

// A turbo LoRA saved before `samplingMode` must still read as one, or it drops out of the Turbo
// picker and the generator stops applying its band.
describe('getLoraSamplingMode', () => {
  it('reads a turbo block as the turbo mode with that band', () => {
    expect(getLoraSamplingMode({ strength: 1, turbo: band })).toEqual({
      mode: 'turbo',
      sampling: band,
    });
  });

  it('reads the sampling mode and its own band', () => {
    expect(getLoraSamplingMode({ samplingMode: 'turbo', sampling: band })).toEqual({
      mode: 'turbo',
      sampling: band,
    });
    expect(getLoraSamplingMode({ samplingMode: 'lcm' })).toEqual({ mode: 'lcm' });
  });

  it('reads the earlier accelerator key, under a samplingMode key that replaces it', () => {
    expect(getLoraSamplingMode({ accelerator: 'lightning' })).toEqual({ mode: 'lightning' });
    expect(getLoraSamplingMode({ samplingMode: 'lcm', accelerator: 'turbo', turbo: band })).toEqual(
      { mode: 'lcm' }
    );
  });

  it('reads a mode switched off as none, whatever is beside it', () => {
    expect(getLoraSamplingMode({ samplingMode: null, accelerator: 'turbo' })).toBeNull();
    expect(getLoraSamplingMode({ accelerator: null, turbo: band })).toBeNull();
  });

  it.each([null, undefined, {}, { strength: 1 }])('reads %s as no sampling mode', (settings) => {
    expect(getLoraSamplingMode(settings)).toBeNull();
  });
});

describe('readSamplingModeSettings', () => {
  it('moves a turbo block with no mode to the turbo mode and its band', () => {
    expect(readSamplingModeSettings({ strength: 1, turbo: band })).toEqual({
      strength: 1,
      samplingMode: 'turbo',
      sampling: band,
    });
  });

  it('moves the earlier accelerator key to samplingMode', () => {
    expect(readSamplingModeSettings({ accelerator: 'turbo', sampling: band, turbo: band })).toEqual(
      { samplingMode: 'turbo', sampling: band }
    );
    expect(readSamplingModeSettings({ accelerator: null, turbo: band })).toEqual({
      samplingMode: null,
    });
  });

  // The block beside a mode is the copy kept for the previous release; unticking the mode in the
  // editor must not leave it behind to read as turbo again.
  it('drops the turbo block and accelerator key kept beside a mode', () => {
    expect(
      readSamplingModeSettings({
        samplingMode: 'turbo',
        accelerator: 'turbo',
        sampling: { steps: band.steps },
        turbo: band,
      })
    ).toEqual({ samplingMode: 'turbo', sampling: { steps: band.steps } });
  });

  it('leaves settings with none of those keys as they are', () => {
    const settings = { strength: 1, sampling: { steps: band.steps } };
    expect(readSamplingModeSettings(settings)).toBe(settings);
    expect(readSamplingModeSettings(null)).toBeNull();
  });
});

// The previous release's editor and server read only the turbo block, and need both bands. A
// save in this release must leave it reading the same LoRA, mid-deploy or after a rollback.
describe('writeSamplingModeSettings', () => {
  const preset = {
    steps: { min: 8, max: 16, default: 12 },
    cfgScale: { min: 1, max: 1.4, default: 1 },
  };

  it('keeps a full turbo block beside the turbo mode: its own band over the preset', () => {
    const written = writeSamplingModeSettings<Stored>(
      { samplingMode: 'turbo', sampling: { steps: band.steps } },
      preset
    );
    expect(written).toEqual({
      samplingMode: 'turbo',
      sampling: { steps: band.steps },
      turbo: { steps: band.steps, cfgScale: preset.cfgScale },
    });
    expect(turboSettingsSchema.safeParse(written?.turbo).success).toBe(true);
  });

  // The editor's parsed form keeps an empty band row as a key holding undefined.
  it('fills a band left empty from the preset', () => {
    const written = writeSamplingModeSettings<Stored>(
      { samplingMode: 'turbo', sampling: { steps: band.steps, cfgScale: undefined } },
      preset
    );
    expect(written?.turbo?.cfgScale).toEqual(preset.cfgScale);
    expect(turboSettingsSchema.safeParse(written?.turbo).success).toBe(true);
  });

  // The previous release's schema needs both bands in a block.
  it('writes no turbo block where neither the LoRA nor the preset has both bands', () => {
    const written = writeSamplingModeSettings<Stored>(
      { samplingMode: 'turbo', sampling: { steps: band.steps } },
      { steps: preset.steps }
    );
    expect(written).toEqual({ samplingMode: 'turbo', sampling: { steps: band.steps } });
  });

  it('writes no turbo block once the mode is switched off', () => {
    expect(writeSamplingModeSettings({ samplingMode: null, turbo: band }, preset)).toEqual({
      samplingMode: null,
    });
  });

  it('writes samplingMode for a LoRA saved under the earlier accelerator key', () => {
    expect(writeSamplingModeSettings({ accelerator: 'turbo', sampling: band }, preset)).toEqual({
      samplingMode: 'turbo',
      sampling: band,
      turbo: band,
    });
  });

  it('turns a block from a client of the previous release into the turbo mode, keeping the block', () => {
    expect(writeSamplingModeSettings({ turbo: band }, preset)).toEqual({
      samplingMode: 'turbo',
      sampling: band,
      turbo: band,
    });
  });
});
