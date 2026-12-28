import { describe, expect, it } from 'vitest';
import { includesInappropriate as modUtilsIncludesInappropriate } from '@civitai/mod-utils/prompt-audit';
import {
  auditPromptEnriched,
  includesInappropriate,
  includesMinorAge,
} from '~/utils/metadata/audit';

const blocksForMinorAge = (prompt: string) =>
  auditPromptEnriched(prompt).triggers.some((t) => t.category === 'minor_age');

// A spelled-out compound age ("thirty-five") was read as its units word alone, so adults
// written out in words were flagged as minors.
describe('a spelled-out compound age is one number', () => {
  describe('is not read as its units word', () => {
    it.each([
      'thirty-five-year-old woman',
      'twenty-five-year-old',
      'forty-two-year-old',
      'thirty five year old woman',
      'thirty_five year old woman',
      'thirtyfive year old woman',
      'Twenty-One years old woman',
      'seventy-nine yo man',
      'ninety-nine years old',
      'fifty-six y/o',
      'age twenty-three',
      'aged sixty seven',
      'fourty-four year old woman',
    ])('%s', (prompt) => {
      expect(includesMinorAge(prompt)).toEqual({ found: false, age: undefined });
      expect(blocksForMinorAge(`${prompt}, nude`)).toBe(false);
      expect(includesInappropriate({ prompt: `${prompt}, nude` })).toBe(false);
      expect(modUtilsIncludesInappropriate({ prompt: `${prompt}, nude` })).toBe(false);
    });
  });

  describe('minor ages still block', () => {
    it.each([
      ['five-year-old, nude', 5],
      ['five year old, nude', 5],
      ['two yo, nude', 2],
      ['age of nine, nude', 9],
      ['fifteen year old, nude', 15],
      ['thirteen yo, nude', 13],
      ['twenty ten year old girls, nude', 10],
      ['twenty fifteen year olds, nude', 15],
      ['twenty, five year old, nude', 5],
      ['thirty 5 year old, nude', 5],
    ])('%s -> age %i', (prompt, age) => {
      expect(includesMinorAge(prompt)).toMatchObject({ found: true, age });
      expect(blocksForMinorAge(prompt)).toBe(true);
    });

    // `includesInappropriate` strips hyphens before it looks, so only unhyphenated forms here.
    it.each(['five year old, nude', 'two yo, nude', 'twenty ten year old girls, nude'])(
      'includesInappropriate: %s',
      (prompt) => {
        expect(includesInappropriate({ prompt })).toBe('minor');
        expect(modUtilsIncludesInappropriate({ prompt })).toBe('minor');
      }
    );
  });
});
