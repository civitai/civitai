import { describe, expect, it } from 'vitest';
import {
  allBaseModels,
  getBaseModelLicence,
  isNonCommercialBaseModel,
} from '@civitai/shared/basemodel2';
import { nonCommercialBaseModels } from '~/server/common/constants';

// Catch-alls with no single licence of their own.
const UNLICENSED = ['ODOR', 'Other', 'Upscaler'];

// Downloads, licensing fees and creator earnings stop on these. The flags follow each licence row in
// data.ts as the licence rows record them (docs/catalogue-integration-plan.md, licences): a change here is a policy change.
const NON_COMMERCIAL = [
  'Stable Cascade',
  'Flux.1 Krea',
  'Flux.1 Kontext',
  'Flux.3 Klein',
  'Flux.3 Klein-base',
  'Flux.2 D',
  'Flux.2 Klein 9B',
  'Flux.2 Klein 9B-base',
  'Ideogram 4.0',
];

describe('base model licences', () => {
  it('leaves only the catch-alls without a licence', () => {
    expect(
      allBaseModels
        .filter((b) => !getBaseModelLicence(b.key))
        .map((b) => b.key)
        .sort()
    ).toEqual([...UNLICENSED].sort());
  });

  it('marks exactly these base models non-commercial', () => {
    expect([...nonCommercialBaseModels].sort()).toEqual([...NON_COMMERCIAL].sort());
    expect(
      allBaseModels
        .map((b) => b.key)
        .filter((key) => isNonCommercialBaseModel(key))
        .sort()
    ).toEqual([...NON_COMMERCIAL].sort());
  });
});
