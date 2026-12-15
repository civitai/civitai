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
  it('disables a base model and leaves its surface open', () => {
    const states = getSurfaceStates('txt2img', {
      selfHostedDisabledBaseModels: ['Flux.2 Klein 9B'],
      gateRules: [],
    });
    expect(states.disabledBaseModels.map((b) => b.key)).toEqual(['Flux.2 Klein 9B']);
    expect(states.compatibleSurfaces).toContain('Flux2Klein');
  });

  it('gives way to a rule that hides the same base model', () => {
    const states = getSurfaceStates('txt2img', {
      selfHostedDisabledBaseModels: ['Flux.2 Klein 9B'],
      gateRules: [hide(['Flux.2 Klein 9B'])],
    });
    expect(states.hiddenBaseModels).toEqual(['Flux.2 Klein 9B']);
    expect(states.disabledBaseModels).toEqual([]);
  });

  it('marks a fully gated surface member-only in member-only mode', () => {
    const all = getSurfaceStates('txt2img', {
      selfHostedDisabledBaseModels: [
        'Flux.2 Klein 9B',
        'Flux.2 Klein 9B-base',
        'Flux.2 Klein 4B',
        'Flux.2 Klein 4B-base',
      ],
      selfHostedMode: 'memberOnly',
      gateRules: [],
    });
    expect(all.surfaceStates.find((s) => s.key === 'Flux2Klein')?.state).toBe('memberOnly');
  });
});

describe('the 2-for-1 bonus', () => {
  it('applies to a supported surface or base model unless the model is excluded', () => {
    expect(supportsSdcpp('SDXL')).toBe(true);
    expect(supportsSdcpp('Flux2Klein', 'Flux.2 Klein 4B', 123)).toBe(true);
    expect(supportsSdcpp('Qwen')).toBe(false);
  });

  it('leaves out the base models that run on fal, on a surface that has others', () => {
    expect(supportsSdcpp('Flux2Klein', 'Flux.2 Klein 9B')).toBe(false);
    expect(supportsSdcpp('Flux3Klein', 'Flux.3 Klein')).toBe(false);
  });

  it('never applies to Flux Ultra, even on a supported surface', () => {
    expect(supportsSdcpp('SDXL', undefined, fluxUltraAirId)).toBe(false);
  });
});
