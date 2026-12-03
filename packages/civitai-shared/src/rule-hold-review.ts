import { imageAlias } from './csam-held';
import { CSAM_REVIEW_FLAG, type ImageReviewType } from './image-review-types';

/** The review a moderation rule's Hold puts an image under. */
export const RULE_HOLD_REVIEW = 'modRule' satisfies ImageReviewType;

/**
 * Whether clearing the review on the "Image" row aliased `image` (an alias, or `"Image"`) puts it back
 * under its rule's Hold: it carries the keys of a rule whose current action is Hold, and the review
 * being cleared is another one, not the CSAM review. A rule since deleted or edited away from Hold
 * keeps nothing. Plain SQL text each app wraps in its own builder; every lift in both apps reads it.
 */
export function ruleHoldKeptSql(image: string): string {
  const i = imageAlias(image);
  return `(${i}."needsReview" IS NOT NULL
    AND ${i}."needsReview" NOT IN ('${RULE_HOLD_REVIEW}', '${CSAM_REVIEW_FLAG}')
    AND jsonb_typeof(${i}."metadata") = 'object'
    AND EXISTS (SELECT 1 FROM "ModerationRule" hold_rule
      WHERE hold_rule.id::text = ${i}."metadata"->>'ruleId' AND hold_rule.action::text = 'Hold'))`;
}

/** The metadata keys a lift strips from the "Image" row aliased `image`: the rule's, unless its Hold is kept. */
export function liftedRuleKeysSql(image: string): string {
  return `(CASE WHEN ${ruleHoldKeptSql(image)} THEN ARRAY[]::text[]
    ELSE ARRAY['ruleId', 'ruleReason']::text[] END)`;
}
