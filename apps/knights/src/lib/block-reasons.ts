import { NsfwLevel } from '@civitai/shared';
import { KNIGHTS_BLOCK_REASONS, KNIGHTS_NSFW_LEVEL_QUESTION } from '@civitai/shared/new-order';

/** The rating question's Blocked value: the answer of past Blocked votes and of a report's ledger row. */
export const BLOCKED_ANSWER = String(NsfwLevel.Blocked);

/**
 * The options players are offered and may answer with. The rating question still lists Blocked, for the labels of past
 * votes, but players report an image instead (`recordRatingReport`).
 */
export const offeredAnswers = <T extends { value: string }>(questionKey: string, options: T[]): T[] =>
  questionKey === KNIGHTS_NSFW_LEVEL_QUESTION
    ? options.filter((option) => option.value !== BLOCKED_ANSWER)
    : options;

export const BLOCK_REASONS = KNIGHTS_BLOCK_REASONS;

export type BlockReason = (typeof BLOCK_REASONS)[number]['value'];

export const isBlockReason = (value: unknown): value is BlockReason =>
  BLOCK_REASONS.some((reason) => reason.value === value);
