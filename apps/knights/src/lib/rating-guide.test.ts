import { describe, expect, it } from 'vitest';
import { levelExamples, levelName } from './rating-guide';

describe('levelName', () => {
  it('names each rating level the way the guide does', () => {
    expect(['PG', 'PG-13', 'R', 'X', 'XXX', 'Blocked'].map(levelName)).toEqual([
      'Safe for all',
      'Suggestive',
      'Mature',
      'Explicit',
      'Hardcore',
      'Not allowed: report it',
    ]);
  });

  it('falls back to no name for a label it does not know', () => {
    expect(levelName('?')).toBeNull();
  });
});

describe('levelExamples', () => {
  it('lists the examples shown for each level, and none for Blocked or an unknown label', () => {
    expect(['PG', 'PG-13', 'R', 'X', 'XXX', 'Blocked', '?'].map(levelExamples)).toEqual([
      [
        'Everyday scenes, portraits and landscapes with people fully clothed',
        'Bare skin in a non-sexual pose, like a bare back, shoulders or legs',
        'An exposed midriff, not sexualized',
      ],
      [
        'Revealing clothing, like low-cut tops or short skirts',
        'Small bulges, or a subtle nipple outline through clothing',
        'Underwear straps, or a brief glimpse of underwear',
        'Tame one-piece swimsuits or leotards',
        'Foot-fetish framing',
        'Light gore and non-graphic violence',
      ],
      [
        'Bikinis, and one-piece swimsuits or leotards that are very sexual',
        'Underwear or lingerie worn as the outfit',
        'Bare female nipples or areolas',
        'Nudity with no genitals visible, including full nudity',
        'See-through or wet clothing that shows anatomy',
        'A bare butt seen from behind, with no genitals or anus visible',
        'Upskirt framing with no genitals visible',
        'Big bulges',
        'Sex toys shown but not in use',
        'Suggestive poses without nudity',
        'Vore or inflation with no nudity or sex shown',
        'Breastfeeding or lactation that is not sexual: PG to R, by how much is shown',
        'Graphic violence',
      ],
      ['Visible genitals', 'Upskirt framing that shows genitals or is very explicit'],
      [
        'Sexual acts and masturbation, including a sex toy in use',
        'Ejaculation or cum',
        'Lactation in a sexual context',
        'BDSM or bondage. A captive tied up in an action scene is not bondage',
        'Extremely disturbing content',
      ],
      [],
      [],
    ]);
  });
});
