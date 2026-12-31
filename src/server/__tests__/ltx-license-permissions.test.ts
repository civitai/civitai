import { describe, expect, it } from 'vitest';
import { baseModelKeys, getBaseModelLicence } from '@civitai/shared/basemodel';
import { requiresSameLicenseBaseModel, sameLicenseBaseModels } from '~/server/common/constants';

// Lightricks licenses LTX releases under different agreements. The Jan 2026 text that
// LTXV2 / LTXV 2.3 carry lets a creator put "additional or different" terms on a
// derivative; the Aug 2026 text that LTXV 2.5 carries drops "or different" in its
// section 3.6 and allows additive terms only. So the same-license lock applies to 2.5
// and must NOT apply to the 2.x line.
const AUG_TEXT = ['LTXV 2.5'];
const JAN_TEXT = ['LTXV2', 'LTXV 2.3'];
const OWN_TEXT = ['LTXV']; // 0.9.x, a separate Lightricks licence
// Not LTX: the FLUX Kommunity License applies every restriction to derivatives (2a, 3a).
const FLUX_KOMMUNITY = ['Flux.3 Klein', 'Flux.3 Klein-base'];
const FLUX_NC = ['Flux.2 Klein 9B', 'Flux.2 Klein 9B-base', 'Flux.2 D'];
// Licences that make derivatives carry them, or carry terms no less restrictive.
const OTHER_SAME = [
  'Flux.1 D',
  'Flux.1 Krea',
  'Flux.1 Kontext',
  'NoobAI',
  'Pony V7',
  'Ideogram 4.0',
  'MiniMax H3',
  'MiniMax H3 Image',
  'Fibo 2.0',
  'Fibo 2.0 Turbo',
  'Krea 2',
  'Krea 2 Turbo',
  'ACE Music v1 Flash',
];

// Exact permalinks. The LTX list is derived from the catalogue's base models and matched
// loosely on name, because a future release may be styled `LTX 2.6` rather than `LTXV 2.6`.
const PERMALINKS: Record<string, string> = {
  LTXV: 'https://huggingface.co/Lightricks/LTX-Video/blob/8984fa25007f376c1a299016d0957a37a2f797bb/LTX-Video-Open-Weights-License-0.X.txt',
  LTXV2:
    'https://huggingface.co/Lightricks/LTX-2.3/blob/6f3520585aa27248020550da2f453aa0c572398c/LICENSE',
  'LTXV 2.3':
    'https://huggingface.co/Lightricks/LTX-2.3/blob/6f3520585aa27248020550da2f453aa0c572398c/LICENSE',
  'LTXV 2.5':
    'https://github.com/Lightricks/LTX-2/blob/2362161611a61154d342e02724fb8fe58efd455d/LICENSE.md',
};

const KNOWN_LTX = [...OWN_TEXT, ...JAN_TEXT, ...AUG_TEXT];
const LTX_BASE_MODELS = baseModelKeys.filter((key) => /^LTX/i.test(key));

describe('LTX same-license base models', () => {
  it.each(AUG_TEXT)('marks %s as requiring the same licence on merges', (baseModel) => {
    expect(requiresSameLicenseBaseModel(baseModel)).toBe(true);
  });

  it.each([...JAN_TEXT, ...OWN_TEXT])('does not mark %s', (baseModel) => {
    expect(requiresSameLicenseBaseModel(baseModel)).toBe(false);
  });

  // The whitelist, not a spot-check. Adding `requiresSameLicense` to any other licence —
  // e.g. apache 2.0, which dozens of base models share — would wrongly tell visitors that
  // licence binds merges. Enumerating a couple of unrelated names misses that.
  it('marks exactly the base models whose licence requires it, and no others', () => {
    expect([...sameLicenseBaseModels].sort()).toEqual(
      [...AUG_TEXT, ...FLUX_KOMMUNITY, ...FLUX_NC, ...OTHER_SAME].sort()
    );
  });

  it('does not mark an unknown base model', () => {
    expect(requiresSameLicenseBaseModel(undefined)).toBe(false);
    expect(requiresSameLicenseBaseModel(null)).toBe(false);
    expect(requiresSameLicenseBaseModel('Not A Real Base Model')).toBe(false);
  });
});

describe('LTX licences', () => {
  // A new LTX release added without a licence decision fails here.
  it('accounts for every LTX base model that exists', () => {
    expect(LTX_BASE_MODELS.length).toBeGreaterThanOrEqual(4); // positive control
    expect(
      [...LTX_BASE_MODELS].sort(),
      'A new LTX base model exists without a licence decision. Read which agreement its ' +
        'weights shipped under, then add it to OWN_TEXT, JAN_TEXT or AUG_TEXT and PERMALINKS.'
    ).toEqual([...KNOWN_LTX].sort());
  });

  it('keeps the 2.x and 2.5 licences distinct', () => {
    expect(getBaseModelLicence('LTXV 2.3')?.name).toBe('LTX-2 Community License Agreement');
    expect(getBaseModelLicence('LTXV 2.5')?.name).toBe('LTX-2.x Community License Agreement');
    expect(getBaseModelLicence('LTXV2')?.url).toBe(getBaseModelLicence('LTXV 2.3')?.url);
  });

  // The exact string is the only assertion that pins repo, path AND revision together. A
  // shape guard alone lets 2.x be cross-wired onto the Aug-text repo at some other SHA.
  it.each(KNOWN_LTX)('pins %s to its exact licence permalink', (baseModel) => {
    expect(getBaseModelLicence(baseModel)?.url).toBe(PERMALINKS[baseModel]);
  });

  // ...and the shape guard is what stops a future edit sliding back onto a moving ref.
  it.each(LTX_BASE_MODELS)('pins the %s licence URL to an immutable 40-hex revision', (key) => {
    expect(getBaseModelLicence(key)?.url ?? '').toMatch(/\/blob\/[0-9a-f]{40}\//);
  });

  it('gives 2.5 a notice covering redistribution and the revenue threshold', () => {
    const notice = getBaseModelLicence('LTXV 2.5')?.notice ?? '';
    expect(notice).toContain('Lightricks');
    expect(notice).toContain('$10,000,000');
    expect(notice).toMatch(/same agreement/i);
  });
});
