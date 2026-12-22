import type { ChatCompletionStepTemplate } from '@civitai/orchestration-client';
import { DEFAULT_CHAT_COMPLETION_MODEL } from './chatCompletion';
import { buildStepRef } from './step-ref';

const SIMPLE_CHAT_TEMPERATURE = 0.9;

/**
 * MiniMax reads the caption as three labelled sections; a flat style sentence gets markedly weaker
 * arrangement control, so the drafting model is told the shape rather than left to invent one.
 */
const STRUCTURED_CAPTION =
  'a structured description with three labelled sections: Global Metadata (genre, subgenre, BPM, key, scale, emotional progression, production profile), Vocal Details (vocal gender, timbre, performance style, harmony, effects) and Arrangement (primary and secondary instruments, section-level evolution, groove, bass, percussion, textures)';
const BRIEF_CAPTION = "one or two sentences on genre, mood, instruments and the singer's voice";
/**
 * A line count, not "fit the length": asked only to fit, the drafting model overshoots, and
 * Seed Audio refuses lyrics too long for the length ("speech content … not fully specified").
 */
const lyricsRule = (duration: number, secondsPerLine = 4) =>
  `The lyrics use section markers such as [Intro], [Verse], [Pre-Chorus], [Chorus], [Bridge] and [Outro], and have at most ${Math.max(
    2,
    Math.floor(duration / secondsPerLine)
  )} sung lines, so they fit the length asked for.`;
const KEY_RULE =
  'key is the musical key that fits the mood: a minor key for a dark, sad or tense song, a major key for a bright or happy one.';
const INSTRUMENTAL =
  'This request is instrumental. Return an empty lyrics string. Describe instruments, not singers, and specify no vocals in the caption.';
const TEXT_INSTRUMENTAL =
  'If the request asks for an instrumental, or for no vocals or no lyrics, lyrics is an empty string, and prompt describes instruments, not a singer, says there are no vocals, and ends with that description: no blank line and no lyrics header after it.';

type MusicConcept = {
  /** How the music model reads its description. */
  caption: 'structured' | 'brief';
  instrumental?: boolean;
  secondsPerLine?: number;
  /** Also draft `bpm`, in this range. */
  bpm?: { min: number; max: number };
  /** Also draft `key`, one of these. */
  keys?: readonly string[];
  /**
   * Draft one `prompt`, in place of `caption`, for a model that takes one text: `opening`, the
   * description, then the lyrics under `lyricsHeader`. A `$ref` replaces a whole value, so the
   * step cannot be joined afterwards. Asked for beside a separate caption, or as a template to fill
   * in, the drafting model returned only part of the prompt.
   */
  singlePrompt?: { opening: string; lyricsHeader: string; maxLength: number };
};

/** Typed `never` so it fits any input field: the orchestrator swaps in the drafted value. */
export const conceptRef = (
  draftStepIndex: number,
  field: 'caption' | 'lyrics' | 'bpm' | 'key' | 'prompt'
) => buildStepRef(draftStepIndex, `output.parsed.${field}`) as never;

/** Simple mode's drafting step; the music step reads what it writes through `conceptRef`. */
export function createMusicConceptStep(
  idea: string | undefined,
  duration: number,
  concept: MusicConcept
): ChatCompletionStepTemplate {
  const description = concept.caption === 'structured' ? STRUCTURED_CAPTION : BRIEF_CAPTION;
  const text = { type: 'string' };
  // caption before lyrics, lyrics before the prompt that repeats them: the order the model writes in
  const fields: Record<string, object> = concept.singlePrompt
    ? { lyrics: text, prompt: text }
    : { caption: text, lyrics: text };
  const rules = [
    'You write song concepts for a music generation model.',
    concept.instrumental ? INSTRUMENTAL : lyricsRule(duration, concept.secondsPerLine),
  ];
  if (concept.singlePrompt) {
    rules.push(
      `Then write prompt, the model's whole input: begin with "${concept.singlePrompt.opening}", follow with ${description}, then, if there are lyrics, a blank line, "${concept.singlePrompt.lyricsHeader}" on its own line, and the lyrics exactly as you wrote them. Keep prompt under ${concept.singlePrompt.maxLength} characters.`
    );
    // a $ref replaces the whole prompt, so a typed no-vocals request survives only if the
    // draft says it
    rules.push(TEXT_INSTRUMENTAL);
  } else rules.push(`The caption is ${description}.`);
  if (concept.bpm) {
    fields.bpm = { type: 'integer', minimum: concept.bpm.min, maximum: concept.bpm.max };
    rules.push(`bpm is a whole number from ${concept.bpm.min} to ${concept.bpm.max}.`);
  }
  if (concept.keys) {
    fields.key = { type: 'string', enum: concept.keys };
    rules.push(KEY_RULE);
  }

  return draftStep(
    rules,
    `Write a song of at most ${duration} seconds. ${idea ?? ''}`.trim(),
    fields
  );
}

/** A drafting step that picks only the key, for a song whose description and lyrics the user wrote. */
export function createKeyDraftStep(
  description: string | undefined,
  lyrics: string | undefined,
  keys: readonly string[]
): ChatCompletionStepTemplate {
  const request = [
    `Description: ${description ?? ''}`,
    lyrics?.trim() ? `Lyrics:\n${lyrics}` : 'Instrumental.',
  ].join('\n\n');
  return draftStep(
    ['You choose the key for a song a music generation model will write.', KEY_RULE],
    request,
    { key: { type: 'string', enum: keys } }
  );
}

function draftStep(
  rules: string[],
  request: string,
  fields: Record<string, object>
): ChatCompletionStepTemplate {
  return {
    $type: 'chatCompletion',
    input: {
      model: DEFAULT_CHAT_COMPLETION_MODEL,
      messages: [
        {
          role: 'system',
          content: [...rules, 'Always respond with the requested JSON shape.'].join(' '),
        },
        { role: 'user', content: request },
      ],
      temperature: SIMPLE_CHAT_TEMPERATURE,
      responseFormat: {
        type: 'json_schema',
        jsonSchema: {
          name: 'song_concept',
          strict: true,
          schema: {
            type: 'object',
            properties: fields,
            required: Object.keys(fields),
            additionalProperties: false,
          },
        },
      },
    },
    metadata: { suppressOutput: true },
  };
}
