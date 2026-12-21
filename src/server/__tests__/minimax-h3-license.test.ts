import { describe, expect, it } from 'vitest';
import {
  allBaseModels,
  getBaseModel,
  getBaseModelAttribution,
  getBaseModelLicence,
  getSurfaceFor,
} from '@civitai/shared/basemodel2';

const H3 = 'MiniMax H3';

// The 2 Aug 2026 revision the on-site weights carry. A moving ref here would let
// MiniMax rewrite the terms we point creators at, which is what section III.1's
// "provide a copy" exists to prevent.
const PERMALINK =
  'https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/42ed227ee7df40d41602854ae760620d6eb651fe/LICENSE';

// Section IV.2 names the string verbatim: "You shall prominently display
// "MiniMax H3" on the user interface". The generator renders it as the model
// header and the surface label, so the base model carries no `attribution`.
const REQUIRED_UI_STRING = 'MiniMax H3';

describe('MiniMax H3 licence registration', () => {
  it('binds the licence to the live base model key', () => {
    expect(getBaseModelLicence(H3)?.name).toBe('MiniMax H3 Community License Agreement');
  });

  // What satisfies section IV.2 with no `attribution`: the surface label the picker
  // renders IS the required string. A rename back to a Hailuo-branded label puts the
  // string nowhere in the generator except the selected model's name, which is a
  // product decision rather than a copy one.
  it('shows the required string as the surface label', () => {
    expect(getSurfaceFor(H3)?.name).toBe(REQUIRED_UI_STRING);
  });

  it('points at a pinned revision of the licence text', () => {
    expect(getBaseModelLicence(H3)?.url).toBe(PERMALINK);
  });

  // Both were considered and deliberately rejected: the agreement permits
  // commercial use below its revenue threshold, and does not bar mature
  // derivatives. Either flag appearing here would block creators.
  it('imposes no commercial or mature restriction', () => {
    expect(getBaseModelLicence(H3)?.nonCommercial).toBe(false);
    expect(getBaseModel(H3)?.matureRestricted).toBeFalsy();
  });
});

describe('attribution is not a dumping ground', () => {
  const carrying = allBaseModels.filter((b) => !!getBaseModelAttribution(b.key)).map((b) => b.key);

  // `poweredBy` holds a 300-character liability disclaimer for the Flux licences, so
  // anything iterating it renders that under the generator's CTA. `attribution` exists to
  // mean one thing only.
  it('is set only where a licence demands in-product naming', () => {
    expect([...carrying].sort()).toEqual(['MiniMax H3 Image', 'MiniMax Music 3']);
  });

  it('holds a short attribution string, never a disclaimer', () => {
    for (const key of carrying)
      expect(getBaseModelAttribution(key)!.length, `${key} attribution is too long`).toBeLessThan(
        60
      );
  });
});
