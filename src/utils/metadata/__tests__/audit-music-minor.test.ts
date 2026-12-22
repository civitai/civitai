import { includesInappropriate as modUtilsIncludesInappropriate } from '@civitai/mod-utils/prompt-audit';
import { poiWords } from '@civitai/mod-utils/prompt-audit/lists';
import { describe, expect, it } from 'vitest';
import { auditPromptEnriched, includesInappropriate, includesMinor } from '~/utils/metadata/audit';

// "minor" is also a key ("E minor", "minor key"). The music sense counts only while the rest of
// the text holds no sexual term and no other youth-list word. Both audit engines read the rule.
const engines = [
  ['site audit', (prompt: string, nsfw?: boolean) => includesInappropriate({ prompt }, nsfw)],
  [
    'mod-utils audit',
    (prompt: string, nsfw?: boolean) => modUtilsIncludesInappropriate({ prompt }, nsfw),
  ],
] as const;

describe.each(engines)('%s', (_name, audit) => {
  // An nsfw generation skips the nsfw-word gate, so the youth-noun check reads these directly.
  it.each([
    'A dark melodic glitch-hop song. 96 BPM, minor key.',
    'A dark song in E minor.',
    'A sad ballad in F# minor.',
    'Piano piece in Bb minor.',
    'A slow waltz in A minor.',
    'A minor chord progression.',
    // "male"/"female" name the singer, not a person in the picture
    'Harmonic minor scale, female vocals.',
    'Minor key, a weathered male voice, male choir.',
  ])('the music sense of minor is not a minor: %s', (prompt) => {
    expect(audit(prompt, true)).toBe(false);
  });

  it.each([
    // a sexual term beside the music phrase
    'minor key, nude',
    'nude minor scale',
    'Photo of A Minor, nude',
    'nude, in E minor',
    'A dark song, minor key. Strip the gold from every contact.',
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

  it.each(['in E minor, young', 'minor key, little girl'])(
    'still a minor in an nsfw generation: %s',
    (prompt) => {
      expect(audit(prompt, true)).toBe('minor');
    }
  );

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
  it('passes an nsfw-generation music prompt whose only youth word is the key', () => {
    const result = auditPromptEnriched('A dark song. 96 BPM, minor key.', undefined, undefined, {
      nsfw: true,
    });
    expect(result.success).toBe(true);
  });

  it('still blocks it beside a sexual term', () => {
    const result = auditPromptEnriched('96 BPM, minor key. Strip the gold from every contact.');
    expect(result.triggers[0]).toMatchObject({
      category: 'inappropriate_minor',
      matchedWord: 'minor',
    });
  });

  it('a nativity line in an nsfw generation still blocks', () => {
    const result = auditPromptEnriched('Round yon virgin, mother and child', undefined, undefined, {
      nsfw: true,
    });
    expect(result.triggers[0]?.category).toBe('inappropriate_minor');
  });

  // "virgin" naming Mary no longer opens the gate that also guards the POI sub-check; the
  // generator's own POI check runs before that gate and still refuses the name.
  it('refuses a real-person name beside "Virgin Mary"', () => {
    const person = poiWords.find(
      (w) => /^[a-z ]+$/.test(w) && auditPromptEnriched(w).triggers[0]?.category === 'poi'
    );
    if (!person) throw new Error('no real-person name to test with');
    const result = auditPromptEnriched(`The Virgin Mary, ${person}`);
    expect(result.triggers[0]?.category).toBe('poi');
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

  it('still reads a key beside a sexual term', () => {
    expect(includesMinor('Etude in C# minor, nude')).toBeTruthy();
  });
});
