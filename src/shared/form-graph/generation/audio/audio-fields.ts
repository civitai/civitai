import { boolDef, enumDef, imagesDef, textDef, workflowScoped } from '../defs';
import { nonBlank } from '../shared';

/**
 * The fields every audio form shares, stored per workflow so a value follows the user between audio
 * models and does not take the image/video prompt, whose text block (`makeTextBlock`) is stored
 * apart. `audio-fields-memory.test.ts` fails if prompt, lyrics or speechText is stored anywhere but
 * per workflow, or if `musicMode` stops following between models.
 */

type AudioTextMeta = { label?: string; info?: string; placeholder?: string };
type AudioPromptOptions = {
  maxLength?: number;
  message?: string;
  meta?: AudioTextMeta;
  triggerWords?: string[];
};
type Options<E, O> = O | ((ext: E) => O);
const resolve = <E, O>(options: Options<E, O>, ext: E): O =>
  typeof options === 'function' ? (options as (ext: E) => O)(ext) : options;

export function audioPromptDef<E extends { workflow: string }>(
  options: Options<E, AudioPromptOptions> = {}
) {
  return workflowScoped(({ _ext }: { _ext: E }) => {
    const {
      maxLength,
      message = 'Prompt is required',
      meta,
      triggerWords = [],
    } = resolve(options, _ext);
    return {
      ...textDef('prompt', maxLength),
      refine: nonBlank(message),
      meta: { required: true, targetKey: 'prompt', snippets: undefined, triggerWords, ...meta },
    };
  });
}

/** The prompt's hint in a music generator's custom mode, where the lyrics have their own field. */
export const customMusicPromptMeta: AudioTextMeta = {
  info: 'Describe the music style, genre, mood, and instruments.',
  placeholder: 'Neo-Soul: A warm, organic neo-soul track with smooth Rhodes chords...',
};

type LyricsOptions = { required?: boolean; maxLength?: number; triggerWords?: string[] };

export function audioLyricsDef<E extends { workflow: string }>(
  options: Options<E, LyricsOptions> = {}
) {
  return workflowScoped(({ _ext }: { _ext: E }) => {
    const { required = false, maxLength, triggerWords = [] } = resolve(options, _ext);
    return {
      ...textDef('lyrics', maxLength),
      ...(required && { refine: nonBlank('Lyrics are required') }),
      meta: { required, targetKey: 'lyrics', snippets: undefined, triggerWords },
    };
  });
}

export const audioSpeechTextDef = (maxLength: number) =>
  workflowScoped(() => ({
    ...textDef('speechText', maxLength),
    refine: nonBlank('Words to speak are required'),
    meta: { required: true, targetKey: 'speechText', snippets: undefined, triggerWords: [] },
  }));

export type MusicMode = 'simple' | 'custom';

const musicModeOptions = [
  { label: 'Simple', value: 'simple' as const },
  { label: 'Custom', value: 'custom' as const },
];

/** Simple drafts the lyrics from the prompt; custom takes them as written. */
export const musicModeDef = workflowScoped(() =>
  enumDef<MusicMode>({ options: musicModeOptions, default: 'simple' })
);

export const instrumentalDef = (description: string) => ({
  ...boolDef(false),
  meta: { label: 'Instrumental', description },
});

export const generateCoverDef = boolDef(false);

/** A square cover the creator uploads, when none is generated. */
export const coverImageDef = ({ generateCover }: { generateCover?: boolean }) =>
  !generateCover ? imagesDef({ min: 0, max: 1, aspectRatios: ['1:1'] }) : null;
