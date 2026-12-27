import { describe, expect, it } from 'vitest';
import {
  baseModelKeys,
  getBaseModelLicence,
  getBaseModelPoweredBy,
} from '@civitai/shared/basemodel2';
import {
  getEffectiveCommercialUse,
  nonCommercialBaseModels,
  stopsCreatorEarnings,
} from '~/server/common/constants';
import { CommercialUse } from '~/shared/utils/prisma/enums';

const PERMALINK =
  'https://huggingface.co/black-forest-labs/FLUX.2-klein-9B/blob/92196c8e11f7b6cf2b7493e037d8c5345c559216/LICENSE.md';

// Matched by name so an added 9B base model fails here instead of going unlicensed.
const klein9b = baseModelKeys.filter((key) => key.startsWith('Flux.2 Klein 9B'));

describe('Flux.2 Klein 9B licence registration', () => {
  it('covers both 9B base models', () => {
    expect([...klein9b].sort()).toEqual(['Flux.2 Klein 9B', 'Flux.2 Klein 9B-base']);
  });

  it.each(klein9b)('%s shows the FLUX Non-Commercial License', (key) => {
    const license = getBaseModelLicence(key);
    expect(license, `no licence bound for base model '${key}'`).toBeDefined();
    expect(license!.name).toBe('FLUX Non-Commercial License v2.1');
    expect(license!.url).toBe(PERMALINK);
  });
});

describe('what a Flux.2 Klein 9B version shows', () => {
  it('shows no commercial use, whatever the creator chose', () => {
    expect(getEffectiveCommercialUse([CommercialUse.Sell], 'Flux.2 Klein 9B')).toEqual([
      CommercialUse.None,
    ]);
  });

  it('leaves the creator’s choices on Flux.2 Klein 4B (control)', () => {
    expect(getEffectiveCommercialUse([CommercialUse.Sell], 'Flux.2 Klein 4B')).toEqual([
      CommercialUse.Sell,
    ]);
  });
});

describe('which non-commercial base models stop creator earnings', () => {
  // Pins today's decision that the two rules match; narrow this deliberately if they diverge.
  it('every non-commercial base model, and no commercial one', () => {
    expect(nonCommercialBaseModels.filter((b) => stopsCreatorEarnings(b))).toEqual(
      nonCommercialBaseModels
    );
    expect(nonCommercialBaseModels).toEqual(
      expect.arrayContaining([
        'Flux.2 Klein 9B',
        'Flux.2 Klein 9B-base',
        'Flux.3 Klein',
        'Flux.3 Klein-base',
        'Ideogram 4.0',
      ])
    );
    for (const commercial of ['Flux.2 Klein 4B', 'Flux.2 Klein 4B-base', 'Qwen 2.1', 'SDXL 1.0'])
      expect(stopsCreatorEarnings(commercial)).toBe(false);
  });
});

describe('the older non-commercial base models', () => {
  const OLDER = ['Flux.1 Krea', 'Flux.1 Kontext', 'Flux.2 D', 'Stable Cascade'];

  it.each(OLDER)('%s is non-commercial and earns nothing', (name) => {
    expect(nonCommercialBaseModels).toContain(name);
    expect(stopsCreatorEarnings(name)).toBe(true);
    expect(getEffectiveCommercialUse([CommercialUse.Sell], name)).toEqual([CommercialUse.None]);
  });

  it.each(['Flux.1 D', 'SDXL 1.0'])('%s stays commercial (control)', (name) => {
    expect(nonCommercialBaseModels).not.toContain(name);
    expect(stopsCreatorEarnings(name)).toBe(false);
    expect(getEffectiveCommercialUse([CommercialUse.Sell], name)).toEqual([CommercialUse.Sell]);
  });

  it('Krea and Kontext keep the FLUX.1 [dev] licence Flux.1 D shows', () => {
    const { id: _id, nonCommercial: _nc, ...flux1D } = getBaseModelLicence('Flux.1 D')!;
    for (const name of ['Flux.1 Krea', 'Flux.1 Kontext']) {
      const { id: _i, nonCommercial: _n, ...rest } = getBaseModelLicence(name)!;
      expect(rest).toEqual(flux1D);
      expect(getBaseModelPoweredBy(name)).toBe(getBaseModelPoweredBy('Flux.1 D'));
    }
  });

  it('Flux.2 D shows the FLUX Non-Commercial License v2.1 from the FLUX.2 [dev] repository', () => {
    const license = getBaseModelLicence('Flux.2 D')!;
    expect(license.name).toBe('FLUX Non-Commercial License v2.1');
    expect(license.url).toBe(
      'https://huggingface.co/black-forest-labs/FLUX.2-dev/blob/26afe3a78bb242c0a8bb181dcc8937bb16e5c66c/LICENSE.md'
    );
  });
});
