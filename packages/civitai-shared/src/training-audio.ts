export type ParsedAudioCaption = {
  caption?: string;
  lyrics?: string;
  duration?: number;
  language?: string;
};

const extractTag = (input: string, tag: string): string | undefined => {
  const re = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*<\\/${tag}>`, 'i');
  const m = input.match(re);
  return m ? m[1].trim() : undefined;
};

/** Parse the XML-tagged audio caption emitted by the audioCaptioning step.
 *  Returns plain fields when present; ignores `<LANGUAGE>unknown</LANGUAGE>` and
 *  non-numeric `<DURATION>` values so callers don't need to re-validate. */
export const parseAudioCaption = (text: string | undefined | null): ParsedAudioCaption => {
  if (!text) return {};
  const result: ParsedAudioCaption = {};
  const caption = extractTag(text, 'CAPTION');
  if (caption) result.caption = caption;
  const lyrics = extractTag(text, 'LYRICS');
  if (lyrics) result.lyrics = lyrics;
  const duration = extractTag(text, 'DURATION');
  if (duration) {
    const n = Number(duration);
    if (Number.isFinite(n) && n > 0) result.duration = n;
  }
  const language = extractTag(text, 'LANGUAGE');
  if (language && language.toLowerCase() !== 'unknown') result.language = language;
  return result;
};

/** The ecosystems whose sampler takes `samplesOverrides` in the `AceStepSampleOverride` shape. */
export const isAceStepEcosystem = (ecosystem: string | undefined): boolean =>
  ecosystem === 'ace_step_15' || ecosystem === 'ace_step_15_xl';

/** ACE-Step sampling reads the style from the prompt and lyrics/duration/language only from
 *  `samplesOverrides`; tags left in the prompt are sampled as style text. Unwraps `<CAPTION>`, keeps
 *  any text outside the tags (the trigger word), and moves the other tags into the override. */
export function splitAceStepSamplePrompt(text: string): {
  prompt: string;
  override: Omit<ParsedAudioCaption, 'caption'>;
} {
  const { lyrics, duration, language } = parseAudioCaption(text);
  const prompt = text
    .replace(/<CAPTION>\s*([\s\S]*?)\s*<\/CAPTION>/i, '$1')
    .replace(/<(LYRICS|DURATION|LANGUAGE)>[\s\S]*?<\/\1>/gi, '')
    .trim();
  return {
    prompt,
    override: {
      ...(lyrics && { lyrics }),
      ...(duration && { duration }),
      ...(language && { language }),
    },
  };
}

/** YuE2 sampling expects native style/lyrics text; dataset captions also accept the XML form. */
export function formatYue2SamplePrompt(text: string): string {
  const caption = text.match(/<CAPTION>\s*([\s\S]*?)\s*<\/CAPTION>/i);
  const lyrics = text.match(/<LYRICS>\s*([\s\S]*?)\s*<\/LYRICS>/i);
  if (!caption && !lyrics) return text;

  const style = caption?.[1]?.trim() ?? '';
  const words = lyrics?.[1]?.trim();
  return words ? `${style}\n[Lyrics]\n${words}`.trim() : style;
}
