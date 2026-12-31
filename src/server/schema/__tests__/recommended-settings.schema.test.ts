import { describe, expect, it } from 'vitest';
import { recommendedSettingsSchema } from '~/server/schema/model-version.schema';

const range = (min: number | string, max: number | string, def: number | string) => ({
  min,
  max,
  default: def,
});
const cfg = range(1, 1.5, 1);

describe('recommendedSettingsSchema', () => {
  it('keeps the strength trio parsing as before', () => {
    expect(recommendedSettingsSchema.parse({ minStrength: '0.5', maxStrength: 1 })).toEqual({
      minStrength: 0.5,
      maxStrength: 1,
    });
  });

  it('accepts a band whose default sits inside it, coercing the form strings', () => {
    const parsed = recommendedSettingsSchema.parse({
      samplingMode: 'turbo',
      sampling: { steps: range('4', '12', '8'), cfgScale: cfg },
    });
    expect(parsed.sampling).toEqual({ steps: range(4, 12, 8), cfgScale: cfg });
  });

  // A cleared number input submits '', which plain coercion would read as 0 and accept.
  it('refuses a cleared field rather than reading it as zero', () => {
    const result = recommendedSettingsSchema.safeParse({
      samplingMode: 'turbo',
      sampling: { steps: range('', 12, 8), cfgScale: cfg },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toContain('sampling.steps.min');
  });

  it('refuses an inverted band and names the field', () => {
    const result = recommendedSettingsSchema.safeParse({
      samplingMode: 'turbo',
      sampling: { steps: range(40, 20, 25), cfgScale: cfg },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toContain('sampling.steps.min');
  });

  it('refuses a default outside its band and names the field', () => {
    const result = recommendedSettingsSchema.safeParse({
      samplingMode: 'turbo',
      sampling: { steps: range(4, 12, 8), cfgScale: range(2, 5, 7) },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join('.'))).toContain(
      'sampling.cfgScale.default'
    );
  });

  // Saves replace the whole settings JSON.
  it("keeps a checkpoint's stored Turbo LoRA", () => {
    const generation = { turboLora: { id: 3413516, strength: 0.8 } };
    expect(recommendedSettingsSchema.parse({ generation })).toEqual({ generation });
  });
});

describe('recommendedSettingsSchema: a sampling mode LoRA', () => {
  const blank = { min: '', max: '', default: '' };

  // The editor's band inputs are optional: a row left empty submits blanks, not a band.
  it('reads a band left empty as no band', () => {
    const result = recommendedSettingsSchema.safeParse({
      samplingMode: 'turbo',
      sampling: { steps: blank, cfgScale: { min: 1, max: 2, default: 1 } },
    });
    expect(result.success).toBe(true);
    expect(result.data?.sampling).toEqual({ cfgScale: { min: 1, max: 2, default: 1 } });
  });

  it('refuses a band filled in part', () => {
    const result = recommendedSettingsSchema.safeParse({
      samplingMode: 'turbo',
      sampling: { steps: { min: 4, max: '', default: '' } },
    });
    expect(result.success).toBe(false);
  });

  it('refuses a value that is not a sampling mode', () => {
    expect(recommendedSettingsSchema.safeParse({ samplingMode: 'fast' }).success).toBe(false);
  });
});
