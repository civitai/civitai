import { describe, expect, it } from 'vitest';
import type { GateRule } from '~/shared/generation/gates';
import { fluxUltraAirId } from '~/shared/constants/generation.constants';
import { getSurfaceStates, supportsSdcpp } from '../surface-gates';

const hide = (baseModels: string[]): GateRule => ({
  id: 'r',
  name: 'r',
  availableTo: 'moderators',
  presentation: 'hidden',
  baseModels,
  ecosystems: [],
  workflows: [],
  modelVersionIds: [],
});

describe('the self-hosted toggle', () => {
  // The toggle stores old ecosystem keys; a split family's key must reach only its own base model.
  it('disables the base model of a split-family key and leaves the surface open', () => {
    const states = getSurfaceStates('txt2img', {
      selfHostedDisabledEcosystems: ['Flux2Klein_9B'],
      gateRules: [],
    });
    expect(states.disabledBaseModels.map((b) => b.key)).toEqual(['Flux.2 Klein 9B']);
    expect(states.compatibleSurfaces).toContain('Flux2Klein');
  });

  it('gives way to a rule that hides the same base model', () => {
    const states = getSurfaceStates('txt2img', {
      selfHostedDisabledEcosystems: ['Flux2Klein_9B'],
      gateRules: [hide(['Flux.2 Klein 9B'])],
      flags: { seedAudioGenerator: true },
    });
    expect(states.hiddenBaseModels).toEqual(['Flux.2 Klein 9B']);
    expect(states.disabledBaseModels).toEqual([]);
  });

  it('marks a fully gated surface member-only in member-only mode', () => {
    const all = getSurfaceStates('txt2img', {
      selfHostedDisabledEcosystems: [
        'Flux2Klein_9B',
        'Flux2Klein_9B_base',
        'Flux2Klein_4B',
        'Flux2Klein_4B_base',
      ],
      selfHostedMode: 'memberOnly',
      gateRules: [],
    });
    expect(all.surfaceStates.find((s) => s.key === 'Flux2Klein')?.state).toBe('memberOnly');
  });
});

describe('the 2-for-1 bonus', () => {
  it('applies to a supported surface unless the model is excluded', () => {
    expect(supportsSdcpp('SDXL')).toBe(true);
    expect(supportsSdcpp('Flux2Klein', 123)).toBe(true);
    expect(supportsSdcpp('Qwen')).toBe(false);
  });

  it('never applies to Flux Ultra, even on a supported surface', () => {
    expect(supportsSdcpp('SDXL', fluxUltraAirId)).toBe(false);
  });
});

describe('a feature-flagged surface', () => {
  it('stays hidden until its flag is on for the user', () => {
    const off = getSurfaceStates('txt2music', {});
    expect(off.hiddenBaseModels).toContain('Seed Audio');
    expect(off.compatibleSurfaces).not.toContain('SeedAudio');

    const on = getSurfaceStates('txt2music', { flags: { seedAudioGenerator: true } });
    expect(on.hiddenBaseModels).not.toContain('Seed Audio');
    expect(on.compatibleSurfaces).toContain('SeedAudio');
  });
});
