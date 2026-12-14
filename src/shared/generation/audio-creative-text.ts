/**
 * Audio form fields, besides `prompt`, holding words to sing or speak: moderated on submit with the
 * prompt, skipped by the input-url scan, and left out of cost estimates (`whatif-content.ts`).
 */
export const AUDIO_CREATIVE_TEXT_FIELDS = ['lyrics', 'speechText'] as const;

/**
 * The text the submit audit judges for audio words: the prompt, then each non-blank creative field
 * on its own line, as the model hears them together. Undefined when there are no such words.
 */
export function audioAuditTextOf(data: object): string | undefined {
  const fields = data as Record<string, unknown>;
  const words = AUDIO_CREATIVE_TEXT_FIELDS.map((key) => fields[key]).filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0
  );
  if (!words.length) return undefined;
  const prompt = typeof fields.prompt === 'string' && fields.prompt ? [fields.prompt] : [];
  return [...prompt, ...words].join('\n');
}
