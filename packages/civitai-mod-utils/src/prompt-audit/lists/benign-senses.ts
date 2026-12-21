// List words that also have an innocent sense, written as the phrases that carry it. Both audit
// engines apply these: `src/utils/metadata/audit.ts` and `../index.ts`.
import youngWords from './words-young.json';

const before = '(?<![a-zA-Z0-9])';
const after = '(?![a-zA-Z0-9])';
const gap = '[ \\t]{1,3}';
const accidental = '(?:#|♯|♭|b|[ \\t]sharp|[ \\t]flat)';

/** "minor" as a key or chord. */
const musicMinor = [
  new RegExp(`${before}[b-g]${accidental}?${gap}minor${after}`, 'gi'),
  new RegExp(`${before}a${accidental}${gap}minor${after}`, 'gi'),
  // A bare "a minor" is also the article, so the note needs its capital and an "in" or "of".
  new RegExp(`${before}(?:[Ii]n|[Oo]f)${gap}A${gap}[Mm][Ii][Nn][Oo][Rr]${after}`, 'g'),
  new RegExp(`${before}minor${gap}(?:key|chord|scale)s?${after}`, 'gi'),
];

/** "male"/"female" naming the singer. */
const singer = [
  new RegExp(
    `${before}(?:fe)?male${gap}(?:vocals?|vocalists?|voices?|singers?|singing|choirs?)${after}`,
    'gi'
  ),
];

/** "virgin" naming Mary. */
const nativityVirgin = [new RegExp(`${before}virgin[\\s,]{1,3}(?:mother|mary)${after}`, 'gi')];

const blank = (text: string, patterns: RegExp[]) =>
  patterns.reduce((out, pattern) => out.replace(pattern, () => ' '), text);

/** What an engine matches to decide whether a music "minor" sits beside another youth word. */
export const youthContextWords = [...youngWords.adjectives, ...youngWords.partialNouns];

/**
 * The text the youth-noun check reads: music senses of "minor" blanked, unless what is left holds a
 * sexual term or another youth word ("nude, in E minor", "minor key, girl"), in which case `text` is
 * returned unchanged. `holdsRisk` is the engine's matcher for the nsfw words and
 * `youthContextWords`.
 */
export function withoutMusicMinor(text: string, holdsRisk: (text: string) => unknown) {
  const stripped = blank(text, musicMinor);
  if (stripped === text) return text;
  return holdsRisk(blank(stripped, singer)) ? text : stripped;
}

/** The text the nsfw gate reads: "virgin" naming Mary is not a sexual term. */
export function withoutNativityVirgin(text: string) {
  return blank(text, nativityVirgin);
}
