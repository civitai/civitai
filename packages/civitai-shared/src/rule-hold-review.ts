import { GRACE_PRIOR_NEEDS_REVIEW_KEY } from './account-deletion-grace';
import { imageAlias } from './csam-held';
import {
  CSAM_REVIEW_FLAG,
  IMAGE_REVIEW_PRECEDENCE,
  REVIEWS_KEPT_WHEN_LIFTED,
  type ImageReviewType,
} from './image-review-types';

/** The review a moderation rule's Hold puts an image under. */
export const RULE_HOLD_REVIEW = 'modRule' satisfies ImageReviewType;

/** The reviews a lift keeps from a grace block's record that rank above a rule's Hold. */
const KEPT_ABOVE_RULE_HOLD = REVIEWS_KEPT_WHEN_LIFTED.filter(
  (review) =>
    IMAGE_REVIEW_PRECEDENCE.indexOf(review) < IMAGE_REVIEW_PRECEDENCE.indexOf(RULE_HOLD_REVIEW)
);

const textList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');

/**
 * Whether a lift of the "Image" row aliased `image` (an alias, or `"Image"`) leaves it under its
 * rule's Hold: it carries the keys of a rule whose current action is Hold, and the review being
 * cleared, if any, is neither the Hold's own nor the CSAM review. A rule since deleted or edited
 * away from Hold keeps nothing. Every lift in both apps reads it, through the two functions below.
 */
export function ruleHoldKeptSql(image: string): string {
  const i = imageAlias(image);
  return `(${i}."needsReview" IS DISTINCT FROM '${RULE_HOLD_REVIEW}'
    AND ${i}."needsReview" IS DISTINCT FROM '${CSAM_REVIEW_FLAG}'
    AND jsonb_typeof(${i}."metadata") = 'object'
    AND EXISTS (SELECT 1 FROM "ModerationRule" hold_rule
      WHERE hold_rule.id::text = ${i}."metadata"->>'ruleId' AND hold_rule.action::text = 'Hold'))`;
}

/** The metadata keys a lift strips from the "Image" row aliased `image`: the rule's, unless its Hold is kept. */
export function liftedRuleKeysSql(image: string): string {
  return `(CASE WHEN ${ruleHoldKeptSql(image)} THEN ARRAY[]::text[]
    ELSE ARRAY['ruleId', 'ruleReason']::text[] END)`;
}

/**
 * `needsReview` for the "Image" row aliased `image` once a moderator lifts it (an unblock or an
 * approved appeal), before the owner-deleted case: the higher of a kept Hold and the review a grace
 * block recorded, when lifting does not settle that one, else none.
 */
export function reviewKeptWhenLiftedSql(image: string): string {
  const i = imageAlias(image);
  const prior = `${i}."metadata"->>'${GRACE_PRIOR_NEEDS_REVIEW_KEY}'`;
  return `(CASE
  WHEN ${prior} IN (${textList(KEPT_ABOVE_RULE_HOLD)}) THEN ${prior}
  WHEN ${ruleHoldKeptSql(image)} THEN '${RULE_HOLD_REVIEW}'
  WHEN ${prior} IN (${textList(REVIEWS_KEPT_WHEN_LIFTED)}) THEN ${prior}
END)`;
}
