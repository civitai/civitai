import { describe, expect, it } from 'vitest';
import {
  getBaseModel,
  getBaseModelLicence,
  getSurfaceBaseModels,
  getSurfaceKeyFor,
} from '@civitai/shared/basemodel2';

// The licence link on the Krea 2 Raw and Turbo model cards, pinned to the commit that
// published the 22 Jun 2026 text.
const PERMALINK =
  'https://cdn.jsdelivr.net/gh/krea-ai/krea-2@db3984fbc6e13b34c0064990fc2d95ac64d00058/assets/hf_samples/LICENSE.pdf';

// From the surface so an added Krea 2 base model fails here instead of going unlicensed.
const krea2 = getSurfaceBaseModels(getSurfaceKeyFor('Krea 2') ?? '');

describe('Krea 2 licence registration', () => {
  it('covers both checkpoints', () => {
    expect([...krea2].sort()).toEqual(['Krea 2', 'Krea 2 Turbo']);
  });

  it.each(krea2)('%s shows the Krea 2 Community License', (key) => {
    const license = getBaseModelLicence(key);
    expect(license, `no licence bound for base model '${key}'`).toBeDefined();
    expect(license!.name).toBe('Krea 2 Community License Agreement');
    expect(license!.url).toBe(PERMALINK);
  });

  // Commercial use is allowed below a revenue threshold, so it is not non-commercial.
  it('imposes no commercial or mature restriction', () => {
    expect(getBaseModelLicence('Krea 2')!.nonCommercial).toBe(false);
    expect(getBaseModel('Krea 2')?.matureRestricted).toBeFalsy();
  });
});
