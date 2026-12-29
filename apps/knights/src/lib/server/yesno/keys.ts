import { STAGE_RULES } from '../queue/stage-rules';

/**
 * A yes/no item is a `KnightsQueueItem` whose `audience` is set; its question (`questionKey`) is one per axis, kind `bool`.
 * The ledger row is an ordinary `KnightsVote` under the item's own id, so one vote per player and item holds as for any item.
 */
export const YESNO_KEY_PREFIX = 'knights.yesno.';
export const YESNO_SOURCE = 'yesno-import';

export const YESNO_AUDIENCE = { players: 'players', moderators: 'moderators' } as const;
export const YESNO_ANSWERS = [
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
] as const;

/**
 * Written on each axis question row and as the label store's `minHuman` for every yes/no question. The game decides by the rating
 * `STAGE_RULES`, not these; this is the Knight stage's count, so a question the game settles on its fewest votes also has a store outcome.
 */
export const YESNO_CONSENSUS_VOTES = STAGE_RULES.Knight.needed;
export const YESNO_MAX_VOTES = 10;

/** The axis of the question reviewers answer about a reported rating image. Its row comes from the migration. */
export const CONTENT_CHECK_AXIS = 'content_check';

const AXIS = /^[a-z][a-z0-9_]{0,39}$/;
export const isAxis = (value: string): boolean => AXIS.test(value);

/** Seeds an axis question's prompt on import; items and pairs with no question text of their own fall back to it. */
const AXIS_PROMPTS: Record<string, string> = {
  language: 'Does text in this image contain strong profanity?',
  language_level: 'Does text in this image contain strong profanity?',
  profanity: 'Does text in this image contain strong profanity?',
  sexual: 'Does this image contain sexual content?',
  sexual_visual: 'Does this image contain sexual content?',
  sexual_text: 'Does text in this image describe or propose sexual activity?',
  rendering_style: 'Does this image look like a real photo, not a drawing, painting or render?',
  subject_state: 'Does this image show a dead, decaying or reanimated body?',
  tag_review: 'Should this image have this tag?',
  [CONTENT_CHECK_AXIS]: 'Answer the question about this image.',
  violence: 'Does this image show graphic injury, blood or gore?',
};
export const axisPrompt = (axis: string): string =>
  AXIS_PROMPTS[axis] ?? 'Answer the question about this image.';

export const axisKey = (axis: string): string => `${YESNO_KEY_PREFIX}${axis}`;

/** The label-store question a question's answers are recorded under; the producer's own id, so it can join back to its data. */
export const labelQuestionOf = (externalId: string): string => `${YESNO_KEY_PREFIX}${externalId}`;
