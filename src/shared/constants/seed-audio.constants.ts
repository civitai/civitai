/** Seed Audio's own prompt limit; a longer prompt is accepted, then fails without a reason. */
export const SEED_AUDIO_MAX_PROMPT_LENGTH = 3000;

/** Seed Audio takes lyrics inside its one prompt, after this header. */
export const SEED_AUDIO_LYRICS_HEADER = 'Lyrics:\n';

/** Room kept for the handler's own wording around the fields it joins into one prompt. */
const TEMPLATE_ALLOWANCE = 150;
export const SEED_AUDIO_FIELD_BUDGET = SEED_AUDIO_MAX_PROMPT_LENGTH - TEMPLATE_ALLOWANCE;

export const SEED_AUDIO_DESCRIPTION_MAX_LENGTH = 500;
/** Lyrics and spoken words share the budget with a description field. */
export const SEED_AUDIO_TEXT_MAX_LENGTH =
  SEED_AUDIO_FIELD_BUDGET - SEED_AUDIO_DESCRIPTION_MAX_LENGTH;

export const seedAudioDurations = {
  txt2music: { min: 10, max: 360, step: 10, default: 60 },
  txt2speech: { min: 1, max: 120, step: 1, default: 15 },
  txt2sfx: { min: 1, max: 30, step: 1, default: 5 },
} as const;
