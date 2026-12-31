import { describe, expect, it } from 'vitest';
import { getBaseModelsByTrainingAir, getTrainingAirs } from '..';

describe('training AIRs', () => {
  it('a trained LoRA AIR finds every base model that trains under it', () => {
    expect(getBaseModelsByTrainingAir('sdxl').sort()).toEqual([
      'Illustrious',
      'NoobAI',
      'Pony',
      'SDXL 1.0',
    ]);
    expect(getBaseModelsByTrainingAir('flux2klein').sort()).toEqual([
      'Flux.2 Klein 4B-base',
      'Flux.2 Klein 9B-base',
    ]);
    expect(getBaseModelsByTrainingAir('ace_step_15_xl')).toEqual(['ACE Audio']);
    expect(getBaseModelsByTrainingAir('mossImage')).toEqual(['MOSS Image']);
    expect(getBaseModelsByTrainingAir('ltxv2')).toEqual([]);
  });

  it('a base model trains under its own AIR unless its training row says otherwise', () => {
    expect(getTrainingAirs('SDXL 1.0')).toEqual(['sdxl']);
    expect(getTrainingAirs('Flux.3 Klein-base')).toEqual(['flux3klein']);
    expect(getTrainingAirs('ACE Audio').sort()).toEqual(['ace_step_15', 'ace_step_15_xl']);
  });
});
