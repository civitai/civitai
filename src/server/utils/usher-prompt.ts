const PERFORMER =
  /^(?:singers?|sings|singing|rappers?|r&b|rnb|performs|performing|celebrity|celebrities)$/i;
const PERFORMER_DISTANCE = 3;
const WORKPLACE =
  /^(?:theat(?:er|re)|movie|cinema|playhouse|opera|auditorium|museum|church|chapel|wedding|funeral)$/i;
const ARTICLE = /^(?:a|an|one|the)$/i;
const SENTENCE_END = /[!?\n]|\.(?!\d)/;
const SPACE = /^[\s_]+$/;
const OPENING = /^[\s_("'[{]+$/;
const IN_LORA_NAME = /<lora:[^<>:\n]*$/i;
const LORA_NAME_LENGTH = 200;
const WORD = /r&b|[a-z][a-z0-9]*(?:['’][a-z]+)?/gi;
const USHER = /^usher$/i;

type Word = { text: string; start: number; end: number };

const wordsOf = (prompt: string): Word[] =>
  [...prompt.matchAll(WORD)].map(({ 0: text, index }) => ({
    text,
    start: index,
    end: index + text.length,
  }));

function readUse(prompt: string, words: Word[], at: number): 'person' | 'review' | 'ordinary' {
  const word = words[at];
  const previous = words[at - 1];
  if (/^raymond$/i.test(words[at + 1]?.text ?? '')) return 'person';

  const before = previous ? prompt.slice(previous.end, word.start) : '';
  if (previous && /^(?:by|like)$/i.test(previous.text) && SPACE.test(before)) return 'person';

  const from = Math.max(0, at - PERFORMER_DISTANCE);
  const describedAsPerformer = words.slice(from, at + PERFORMER_DISTANCE + 1).some((other) => {
    if (!PERFORMER.test(other.text)) return false;
    const [first, second] = other.start < word.start ? [other, word] : [word, other];
    return !SENTENCE_END.test(prompt.slice(first.end, second.start));
  });
  if (describedAsPerformer) return 'person';

  if (!word.text.startsWith('U') || !previous || SENTENCE_END.test(before)) return 'ordinary';
  if (ARTICLE.test(previous.text) && OPENING.test(before)) return 'ordinary';
  if (!SPACE.test(before)) return 'review';
  if (WORKPLACE.test(previous.text)) return 'ordinary';
  const nearby = prompt.slice(Math.max(0, word.start - LORA_NAME_LENGTH), word.start);
  return IN_LORA_NAME.test(nearby) ? 'ordinary' : 'review';
}

/**
 * "usher" is a job as well as a name on the POI list. If any use names the person, the word stays for
 * `includesPoi` to find. Otherwise every use is reworded, and `review` says whether one may be the name.
 */
export function readUsherInPrompt(prompt: string): { prompt: string; review: boolean } {
  // `includesPoi` deletes punctuation, which would join these two words into the name.
  const text = prompt.replace(/(?<![a-z0-9])(us)[—–-]+(her)(?![a-z0-9])/gi, '$1 $2');
  const words = wordsOf(text);
  const uses = words.flatMap((word, at) =>
    USHER.test(word.text) ? [readUse(text, words, at)] : []
  );
  if (uses.includes('person')) return { prompt: text, review: false };

  // A stand-in word, not a gap: a gap could join the words around it into another name.
  const reworded = text.replace(WORD, (word) => (USHER.test(word) ? 'attendant' : word));
  return { prompt: reworded, review: uses.includes('review') };
}
