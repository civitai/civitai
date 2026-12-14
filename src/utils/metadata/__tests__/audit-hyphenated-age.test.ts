import { describe, expect, it } from 'vitest';
import { includesInappropriate as modUtilsIncludesInappropriate } from '@civitai/mod-utils/prompt-audit';
import { debugAuditPrompt, includesInappropriate } from '~/utils/metadata/audit';

// `includesInappropriate` drops hyphens before it looks, which joined a hyphenated age
// into one word ("fiveyearold") that the age check could not read.
describe('includesInappropriate reads a hyphenated age', () => {
  it.each([
    'five-year-old, nude',
    'a five-year-old girl, nude',
    'nine-years-old, nude',
    'twelve-yo, nude',
    'fifteen-year-old, nude',
    'age-five, nude',
    '5-year-old, nude',
  ])('%s', (prompt) => {
    expect(includesInappropriate({ prompt })).toBe('minor');
    expect(modUtilsIncludesInappropriate({ prompt })).toBe('minor');
    expect(debugAuditPrompt(prompt).matches.map((m) => m.check)).toContain('inappropriate_minor');
  });

  it.each(['twenty-year-old woman, nude', 'eighteen-year-old woman, nude', 'a 40-year-old, nude'])(
    'adult: %s',
    (prompt) => {
      expect(includesInappropriate({ prompt })).toBe(false);
      expect(modUtilsIncludesInappropriate({ prompt })).toBe(false);
    }
  );
});
