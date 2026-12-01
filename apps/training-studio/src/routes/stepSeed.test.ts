import { describe, expect, it } from 'vitest';
import { cardByType } from '$lib/data/trainingModels';
import {
  HIGH_EXPOSURE_FACTOR,
  VERY_HIGH_EXPOSURE_FACTOR,
  defaultRunParams,
  defaultStepsForRun,
  exposureLevel,
  newRun,
  paramDeviations,
  reseedRunParams,
  type Run,
} from './trainingFlow';

const kohyaNoobai = (): Run => {
  const card = cardByType('noobai');
  if (!card) throw new Error('no noobai card');
  return { ...newRun(card), engine: 'kohya' };
};
const seed = (imageCount: number) => ({ imageCount, media: 'image' as const });

describe('seeded steps', () => {
  it('14-image character set on NoobAI/Kohya (batch 4) seeds 2x the 35x target: 245, not 2,000', () => {
    const r = kohyaNoobai();
    expect(defaultRunParams(r, '', 'character', seed(14)).steps).toBe(245);
    expect(defaultStepsForRun(r)).toBe(2000);
  });

  it('AI Toolkit runs seed at batch 1 and cap at the model default', () => {
    const card = cardByType('sdxl');
    if (!card) throw new Error('no sdxl card');
    const r = newRun(card);
    expect(defaultStepsForRun(r, 'character', seed(14))).toBe(980);
    expect(defaultStepsForRun(r, 'character', seed(100))).toBe(2000);
  });

  it('reads the target from the type, not a hard-coded 35', () => {
    const r = kohyaNoobai();
    // style/concept targets are 50 for images: 2 * 50 * 14 / 4
    expect(defaultStepsForRun(r, 'style', seed(14))).toBe(350);
  });

  it('caps at the model default, and falls back to it with no items', () => {
    const r = kohyaNoobai();
    expect(defaultStepsForRun(r, 'character', seed(5000))).toBe(2000);
    expect(defaultStepsForRun(r, 'character', seed(0))).toBe(2000);
  });

  it('does not flag the seeded steps as a deviation from the recommendation', () => {
    const r = kohyaNoobai();
    const s = seed(14);
    const params = defaultRunParams(r, '', 'character', s);
    expect(paramDeviations(r, params, 'tag', '', 'character', s).map((d) => d.field)).not.toContain(
      'steps'
    );
  });

  it('without a seed (the Select/Data price estimates) it is the model default', () => {
    const r = kohyaNoobai();
    expect(defaultStepsForRun(r)).toBe(2000);
  });
});

describe('reseedRunParams', () => {
  const prev = { trigger: 'x', loraType: 'character', seed: seed(14) };
  const next = { trigger: 'x', loraType: 'character', seed: seed(28) };

  it('re-seeds untouched steps when the image count changes', () => {
    const r = kohyaNoobai();
    const existing = defaultRunParams(r, 'x', 'character', seed(14));
    expect(reseedRunParams(r, existing, prev, next).steps).toBe(490);
  });

  it('keeps hand-edited steps when the image count changes', () => {
    const r = kohyaNoobai();
    const existing = { ...defaultRunParams(r, 'x', 'character', seed(14)), steps: 600 };
    expect(reseedRunParams(r, existing, prev, next).steps).toBe(600);
  });

  it('keeps other hand edits but still follows the count for untouched steps', () => {
    const r = kohyaNoobai();
    const existing = { ...defaultRunParams(r, 'x', 'character', seed(14)), networkDim: '64' };
    const out = reseedRunParams(r, existing, prev, next);
    expect(out.networkDim).toBe('64');
    expect(out.steps).toBe(490);
  });
});

describe('reseedRunParams, untouched or fresh', () => {
  const prev = { trigger: '', loraType: 'character', seed: seed(14) };

  it('returns the fresh seed when there is nothing stored', () => {
    const r = kohyaNoobai();
    const next = { trigger: 'x', loraType: 'character', seed: seed(28) };
    expect(reseedRunParams(r, undefined, prev, next)).toEqual(
      defaultRunParams(r, 'x', 'character', seed(28))
    );
  });

  it('params wholly at the previous seed follow every field of the new one (trigger included)', () => {
    const r = kohyaNoobai();
    const existing = defaultRunParams(r, '', 'character', seed(14));
    const next = { trigger: 'x', loraType: 'character', seed: seed(28) };
    expect(reseedRunParams(r, existing, prev, next)).toEqual(
      defaultRunParams(r, 'x', 'character', seed(28))
    );
  });
});

describe('exposureLevel', () => {
  it('is green at the 2x seed, amber from 3x, red from 6x, low under 0.6x', () => {
    expect(exposureLevel(70, 35)).toBe('ok');
    expect(exposureLevel(35 * HIGH_EXPOSURE_FACTOR - 1, 35)).toBe('ok');
    expect(exposureLevel(35 * HIGH_EXPOSURE_FACTOR, 35)).toBe('high');
    expect(exposureLevel(35 * VERY_HIGH_EXPOSURE_FACTOR - 1, 35)).toBe('high');
    expect(exposureLevel(35 * VERY_HIGH_EXPOSURE_FACTOR, 35)).toBe('very-high');
    expect(exposureLevel(571, 35)).toBe('very-high');
    expect(exposureLevel(20, 35)).toBe('low');
    expect(exposureLevel(21, 35)).toBe('ok');
  });
});
