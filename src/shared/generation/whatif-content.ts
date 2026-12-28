import { AUDIO_CREATIVE_TEXT_FIELDS } from '~/shared/generation/audio-creative-text';

/** Content the client leaves out of whatIf queries: it never changes the cost. */
export const WHAT_IF_CONTENT_KEYS = [
  'prompt',
  'negativePrompt',
  ...AUDIO_CREATIVE_TEXT_FIELDS,
  'styleReferences',
];

/** What the server puts back for the content keys a graph requires, so the estimate parses. */
export const WHAT_IF_CONTENT_DEFAULTS: Record<string, string> = {
  prompt: 'cost-estimation',
  negativePrompt: '',
  ...Object.fromEntries(AUDIO_CREATIVE_TEXT_FIELDS.map((key) => [key, 'cost-estimation'])),
};
