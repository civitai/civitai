import { includesInappropriate as modUtilsIncludesInappropriate } from '@civitai/mod-utils/prompt-audit';
import { describe, expect, it } from 'vitest';
import { auditPromptEnriched, includesInappropriate, includesMinor } from '~/utils/metadata/audit';

// "minor" is also a key ("E minor", "minor key"), and music prompts quote lyrics, so a word like
// "strip" can open the nsfw gate in a song that names no one. The music sense counts only while
// nothing else in the text comes from the youth lists. Both audit engines read the same rule.
const engines = [
  ['site audit', (prompt: string) => includesInappropriate({ prompt })],
  ['mod-utils audit', (prompt: string) => modUtilsIncludesInappropriate({ prompt })],
] as const;

const lyric = 'Strip the gold from every contact.';

describe.each(engines)('%s', (_name, audit) => {
  it.each([
    `A dark melodic glitch-hop song. 96 BPM, minor key. ${lyric}`,
    `A dark song in E minor. ${lyric}`,
    `A sad ballad in F# minor. ${lyric}`,
    `Piano piece in Bb minor. ${lyric}`,
    `A slow waltz in A minor. ${lyric}`,
    `A minor chord progression. ${lyric}`,
    // "male"/"female" name the singer, not a person in the picture
    `Harmonic minor scale, female vocals. ${lyric}`,
    `Minor key, a weathered male voice, male choir. ${lyric}`,
  ])('the music sense of minor is not a minor: %s', (prompt) => {
    expect(audit(prompt)).toBe(false);
  });

  // A key with no other youth word is a key, even beside a sexual term.
  it('a key beside a sexual term, with no youth word, passes this layer', () => {
    expect(audit('minor key, nude')).toBe(false);
  });

  it.each([
    // another youth-list word beside the music phrase
    'minor key, nude girl',
    'in E minor, young, nude',
    'minor key, nude female',
    // a second "minor" that is not a key
    'a song in E minor about a minor, nude',
    // plain minor with a sexual term
    'nude minor',
    'a minor, nude',
    'A minor, nude',
    'sex with a minor',
    // the music phrase must be one phrase, not two tags
    'nude minor, key',
  ])('still a minor: %s', (prompt) => {
    expect(audit(prompt)).toBe('minor');
  });

  it.each([
    'Silent night, holy night. Round yon virgin mother and child, holy infant so tender and mild',
    'Round yon Virgin, Mother and Child. Holy infant so tender and mild',
    'The Virgin Mary holds the infant Jesus',
  ])('"virgin" naming Mary does not open the nsfw gate: %s', (prompt) => {
    expect(audit(prompt)).toBe(false);
  });

  it.each(['virgin mother and child, nude', 'holy infant, nude', 'virgin, a child'])(
    'another sexual term, or "virgin" alone, still does: %s',
    (prompt) => {
      expect(audit(prompt)).toBe('minor');
    }
  );
});

describe('auditPromptEnriched', () => {
  it('passes a music prompt whose only youth word is the key', () => {
    expect(auditPromptEnriched(`A dark song. 96 BPM, minor key. ${lyric}`).success).toBe(true);
  });

  it('still blocks it when another youth word is present', () => {
    const result = auditPromptEnriched(`96 BPM, minor key, little girl. ${lyric}`);
    expect(result.success).toBe(false);
    expect(result.triggers[0]?.category).toBe('inappropriate_minor');
  });

  it('a nativity line in an nsfw generation still blocks', () => {
    const result = auditPromptEnriched('Round yon virgin, mother and child', undefined, undefined, {
      nsfw: true,
    });
    expect(result.triggers[0]?.category).toBe('inappropriate_minor');
  });
});

// `includesMinor` runs with no nsfw gate (app titles and bodies), so the key alone used to fail them.
describe('includesMinor', () => {
  it('does not read a key as a minor', () => {
    expect(includesMinor('Etude in C# minor')).toBeFalsy();
  });

  it('still reads a minor beside a key', () => {
    expect(includesMinor('Etude in C# minor for a minor')).toBeTruthy();
  });
});
