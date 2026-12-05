import { describe, expect, it } from 'vitest';
import { turboSettingsSchema } from '~/server/schema/model-version.schema';
import {
  getLoraAccelerator,
  readAcceleratorSettings,
  writeAcceleratorSettings,
} from '~/shared/utils/lora-accelerator';

// The stored shape, so a written turbo block type-checks where the literal input has none.
type Stored = Parameters<typeof writeAcceleratorSettings>[0];

const band = { steps: { min: 4, max: 8, default: 8 }, cfgScale: { min: 1, max: 1, default: 1 } };

// A turbo LoRA saved before `accelerator` must still read as one, or it drops out of the Turbo
// picker and the generator stops applying its band.
describe('getLoraAccelerator', () => {
  it('reads a turbo block as the turbo accelerator with that band', () => {
    expect(getLoraAccelerator({ strength: 1, turbo: band })).toEqual({
      kind: 'turbo',
      sampling: band,
    });
  });

  it('reads the accelerator and its own band', () => {
    expect(getLoraAccelerator({ accelerator: 'turbo', sampling: band })).toEqual({
      kind: 'turbo',
      sampling: band,
    });
    expect(getLoraAccelerator({ accelerator: 'turbo' })).toEqual({ kind: 'turbo' });
  });

  it('reads an accelerator switched off as none, whatever block is beside it', () => {
    expect(getLoraAccelerator({ accelerator: null, turbo: band })).toBeNull();
  });

  it.each([null, undefined, {}, { strength: 1 }])('reads %s as no accelerator', (settings) => {
    expect(getLoraAccelerator(settings)).toBeNull();
  });
});

describe('readAcceleratorSettings', () => {
  it('moves a turbo block with no accelerator to the accelerator and its band', () => {
    expect(readAcceleratorSettings({ strength: 1, turbo: band })).toEqual({
      strength: 1,
      accelerator: 'turbo',
      sampling: band,
    });
  });

  // The block beside an accelerator is the copy kept for the previous release; unticking the
  // accelerator in the editor must not leave it behind to read as turbo again.
  it('drops the turbo block kept beside an accelerator', () => {
    expect(
      readAcceleratorSettings({
        accelerator: 'turbo',
        sampling: { steps: band.steps },
        turbo: band,
      })
    ).toEqual({ accelerator: 'turbo', sampling: { steps: band.steps } });
  });

  it('leaves settings without a turbo block as they are', () => {
    const settings = { strength: 1, accelerator: 'turbo' as const };
    expect(readAcceleratorSettings(settings)).toBe(settings);
    expect(readAcceleratorSettings(null)).toBeNull();
  });
});

// The previous release reads only the turbo block, and its editor and server need both bands. A
// save in this release must leave it reading the same LoRA, mid-deploy or after a rollback.
describe('writeAcceleratorSettings', () => {
  const preset = {
    steps: { min: 8, max: 16, default: 12 },
    cfgScale: { min: 1, max: 1.4, default: 1 },
  };

  it('keeps a full turbo block beside a turbo accelerator: its own band over the preset', () => {
    const written = writeAcceleratorSettings<Stored>(
      { accelerator: 'turbo', sampling: { steps: band.steps } },
      preset
    );
    expect(written).toEqual({
      accelerator: 'turbo',
      sampling: { steps: band.steps },
      turbo: { steps: band.steps, cfgScale: preset.cfgScale },
    });
    expect(turboSettingsSchema.safeParse(written?.turbo).success).toBe(true);
  });

  // The editor's parsed form keeps an empty band row as a key holding undefined.
  it('fills a band left empty from the preset', () => {
    const written = writeAcceleratorSettings<Stored>(
      { accelerator: 'turbo', sampling: { steps: band.steps, cfgScale: undefined } },
      preset
    );
    expect(written?.turbo?.cfgScale).toEqual(preset.cfgScale);
    expect(turboSettingsSchema.safeParse(written?.turbo).success).toBe(true);
  });

  // The previous release's schema needs both bands in a block.
  it('writes no turbo block where neither the LoRA nor the preset has both bands', () => {
    const written = writeAcceleratorSettings<Stored>(
      { accelerator: 'turbo', sampling: { steps: band.steps } },
      { steps: preset.steps }
    );
    expect(written).toEqual({ accelerator: 'turbo', sampling: { steps: band.steps } });
  });

  it('writes no turbo block once the accelerator is switched off', () => {
    expect(writeAcceleratorSettings({ accelerator: null, turbo: band }, preset)).toEqual({
      accelerator: null,
    });
  });

  it('turns a block from a client of the previous release into an accelerator, keeping the block', () => {
    expect(writeAcceleratorSettings({ turbo: band }, preset)).toEqual({
      accelerator: 'turbo',
      sampling: band,
      turbo: band,
    });
  });
});
