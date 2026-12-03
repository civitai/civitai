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

/** Written beside an appeal approval whose image the lift kept under {@link RULE_HOLD_REVIEW}. */
export const APPEAL_KEPT_FOR_REVIEW_ACTIVITY = 'appealKeptForReview';

/** The appellant's copy for an approved appeal whose image is kept under {@link RULE_HOLD_REVIEW}. */
export const APPEAL_KEPT_FOR_REVIEW_NOTE = 'It gets one more review before it shows.';

/** The appeal-approved email's intro when some of its images are kept for review. */
export function appealKeptForReviewIntro(allKept: boolean): string {
  return allKept
    ? `We have reviewed your appeal and approved it. ${APPEAL_KEPT_FOR_REVIEW_NOTE}`
    : 'We have reviewed your appeal and approved it. Some of the content below gets one more review before it shows; the rest has been restored.';
}

/** The reviews a lift keeps from a grace block's record that rank above a rule's Hold. */
const KEPT_ABOVE_RULE_HOLD = REVIEWS_KEPT_WHEN_LIFTED.filter(
  (review) =>
    IMAGE_REVIEW_PRECEDENCE.indexOf(review) < IMAGE_REVIEW_PRECEDENCE.indexOf(RULE_HOLD_REVIEW)
);

/**
 * `settlesAppeal`: the lift is an approved appeal, which settles the appeal and never the Hold, so it
 * keeps the Hold even when the row is already under the Hold's own review (an unblock that settles a
 * pending appeal lifts the row twice).
 */
export type RuleHoldLift = { settlesAppeal?: boolean };

const textList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');

/**
 * Whether a lift of the "Image" row aliased `image` (an alias, or `"Image"`) leaves it under its
 * rule's Hold: it carries the keys of a rule whose current action is Hold, and the review being
 * cleared, if any, is neither the Hold's own (unless `settlesAppeal`) nor the CSAM review. A rule
 * since deleted or edited away from Hold keeps nothing. Every lift in both apps reads it, through the
 * two functions below.
 */
export function ruleHoldKeptSql(
  image: string,
  { settlesAppeal = false }: RuleHoldLift = {}
): string {
  const i = imageAlias(image);
  const ownReview = settlesAppeal
    ? ''
    : `${i}."needsReview" IS DISTINCT FROM '${RULE_HOLD_REVIEW}'
    AND `;
  // Reads the rule's action only, not `enabled`, as the rule-block check does.
  return `(${ownReview}${i}."needsReview" IS DISTINCT FROM '${CSAM_REVIEW_FLAG}'
    AND jsonb_typeof(${i}."metadata") = 'object'
    AND EXISTS (SELECT 1 FROM "ModerationRule" hold_rule
      WHERE hold_rule.id::text = ${i}."metadata"->>'ruleId' AND hold_rule.action::text = 'Hold'))`;
}

/** The metadata keys a lift strips from the "Image" row aliased `image`: the rule's, unless its Hold is kept. */
export function liftedRuleKeysSql(image: string, lift: RuleHoldLift = {}): string {
  return `(CASE WHEN ${ruleHoldKeptSql(image, lift)} THEN ARRAY[]::text[]
    ELSE ARRAY['ruleId', 'ruleReason']::text[] END)`;
}

/**
 * `needsReview` for the "Image" row aliased `image` once a moderator lifts it (an unblock or an
 * approved appeal), before the owner-deleted case: the higher of a kept Hold and the review a grace
 * block recorded, when lifting does not settle that one, else none.
 */
export function reviewKeptWhenLiftedSql(image: string, lift: RuleHoldLift = {}): string {
  const i = imageAlias(image);
  const prior = `${i}."metadata"->>'${GRACE_PRIOR_NEEDS_REVIEW_KEY}'`;
  return `(CASE
  WHEN ${prior} IN (${textList(KEPT_ABOVE_RULE_HOLD)}) THEN ${prior}
  WHEN ${ruleHoldKeptSql(image, lift)} THEN '${RULE_HOLD_REVIEW}'
  WHEN ${prior} IN (${textList(REVIEWS_KEPT_WHEN_LIFTED)}) THEN ${prior}
END)`;
}
