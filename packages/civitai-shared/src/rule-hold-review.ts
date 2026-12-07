import { GRACE_PRIOR_INGESTION_KEY, GRACE_PRIOR_NEEDS_REVIEW_KEY } from './account-deletion-grace';
import { NsfwLevel } from './browsing-levels';
import { imageAlias } from './csam-held';
import {
  IMAGE_REVIEW_PRECEDENCE,
  REVIEWS_KEPT_WHEN_LIFTED,
  type ImageReviewType,
} from './image-review-types';

/** The review a moderation rule's Hold puts an image under. */
export const RULE_HOLD_REVIEW = 'modRule' satisfies ImageReviewType;

/** What a moderation rule's Block writes on an image, at scan and on a lift under a rule tightened
 *  to Block (`ruleBlockAppliedSql`). The rule's keys stay on the row. */
export const RULE_BLOCK_STATE = {
  ingestion: 'Blocked',
  nsfwLevel: NsfwLevel.Blocked,
  blockedFor: 'moderated',
  needsReview: null,
} as const;

/**
 * The owner's notice for a rule Block, sent by the scan and by a lift that applies the Block. One key
 * per image, so a row blocked twice gets one notice. Callers add the System category.
 */
export function ruleBlockNotice({
  imageId,
  reason,
  type,
}: {
  imageId: number;
  reason?: string | null;
  type?: string | null;
}) {
  return {
    key: `image-block:${imageId}`,
    type: 'system-message',
    details: {
      message: `One of your ${
        type === 'audio' ? 'songs' : 'images'
      } has been blocked due to a moderation rule violation${
        reason ? ` by the following reason: ${reason}` : ''
      }. If you believe this is a mistake, you can appeal this decision.`,
      url: `/images/${imageId}`,
    },
  } as const;
}

/** `needsReview` on an image whose approved appeal the lift put under its rule Block: the appeal goes
 *  back to Pending (`appealApprovalRestoredNothing`), so the image stays in the appeal queue. */
export const RULE_BLOCK_APPEAL_REVIEW = 'appeal' satisfies ImageReviewType;

/**
 * An image appeal's approval restored nothing, so the appeal goes back to Pending with no refund and
 * no approval notice or email: the image write failed or matched no row (`lifted` false), or the
 * lift applied the image's rule Block instead (`ruleBlocked`). Every approval path asks this.
 */
export function appealApprovalRestoredNothing({
  lifted,
  ruleBlocked,
}: {
  lifted: boolean;
  ruleBlocked?: boolean | null;
}): boolean {
  return !lifted || ruleBlocked === true;
}

/** Written for an appeal approval that applied the image's rule Block and so reopened the appeal
 *  (`appealApprovalRestoredNothing`): a later approval of it can be traced to this one. */
export const APPEAL_REOPENED_RULE_BLOCKED_ACTIVITY = 'appealReopenedRuleBlocked';

/** Written instead of `review` for a lift that applied the image's rule Block
 *  (`ruleBlockAppliedSql`): not a takedown, and not the deleted-owner keep. */
export const LIFT_RULE_BLOCKED_ACTIVITY = 'liftRuleBlocked';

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

/** The live row's reviews an approved appeal leaves in place under a Block rule: the Hold's own, and
 *  any that ranks above it. */
const APPEAL_KEEPS_UNDER_BLOCK_RULE = [RULE_HOLD_REVIEW, ...KEPT_ABOVE_RULE_HOLD];

/**
 * Whether a lift of the "Image" row aliased `image` (an alias, or `"Image"`) leaves it under its
 * rule's Hold: it carries the keys of a rule whose current action is Hold, or Block when the row is
 * a Blocked row the rule did not block (for an appeal, also a live row under the Hold's own review
 * or one above it), and the review being cleared, if any, is not the Hold's own (unless
 * `settlesAppeal`). A decision lifts only what it reviewed, so clearing any other review, the CSAM
 * review included, keeps the Hold. A rule since deleted, or edited to anything else, keeps nothing.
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
  const live = `${i}.ingestion::text <> 'Blocked'`;
  // A rule tightened to Block after it held the row: a Blocked row the rule did not block, and an
  // approved appeal on a live row under the Hold's own review or one above it, stay under review.
  const underBlockRule = settlesAppeal
    ? `((NOT ${live} AND NOT ${blockedByRuleSql(i)})
      OR (${live} AND ${i}."needsReview" IN (${textList(APPEAL_KEEPS_UNDER_BLOCK_RULE)})))`
    : `(NOT ${live} AND NOT ${blockedByRuleSql(i)})`;
  return `(${ownReview}(${ruleActionSql(i, 'Hold')}
    OR (${ruleActionSql(i, 'Block')} AND ${underBlockRule})))`;
}

/** The "Image" row `i` carries the keys of a rule whose current action is `action`. Ignores `enabled`
 *  unless `enabledOnly`: keeping a review under a disabled rule is the cautious outcome, but applying
 *  its Block would do more than the scan, which runs enabled rules only. */
function ruleActionSql(
  i: string,
  action: 'Hold' | 'Block',
  { enabledOnly = false }: { enabledOnly?: boolean } = {}
): string {
  const enabled = enabledOnly ? ' AND hold_rule.enabled' : '';
  return `(jsonb_typeof(${i}."metadata") = 'object'
    AND EXISTS (SELECT 1 FROM "ModerationRule" hold_rule
      WHERE hold_rule.id::text = ${i}."metadata"->>'ruleId' AND hold_rule.action::text = '${action}'${enabled}))`;
}

/**
 * The Blocked "Image" row `i` was blocked by its rule at scan: blocked as moderated, not by an account
 * deletion, under a rule whose history has no Hold. A row this cannot vouch for is not.
 */
function blockedByRuleSql(i: string): string {
  return `(${i}."blockedFor" = '${RULE_BLOCK_STATE.blockedFor}'
    AND (${i}."metadata" -> '${GRACE_PRIOR_INGESTION_KEY}') IS NULL
    AND NOT EXISTS (SELECT 1 FROM "ModerationRuleVersion" rule_version
      WHERE rule_version."ruleId"::text = ${i}."metadata"->>'ruleId' AND rule_version.action::text = 'Hold'))`;
}

/**
 * Whether a lift of the "Image" row aliased `image` applies its rule's Block instead: the row is live,
 * carries the keys of an enabled rule whose current action is Block, and the review being cleared is not the
 * rule's own. A moderator approving the rule's own review decided on the image, so that still lifts.
 * An approved appeal (`settlesAppeal`) clears no review, so a live row under one that ranks above the
 * Hold keeps it: an unblock that settles a pending appeal restored that row, and its second lift must
 * not block it again.
 */
export function ruleBlockAppliedSql(
  image: string,
  { settlesAppeal = false }: RuleHoldLift = {}
): string {
  const i = imageAlias(image);
  const notKept = settlesAppeal
    ? `(${i}."needsReview" IS NULL OR ${i}."needsReview" NOT IN (${textList(
        APPEAL_KEEPS_UNDER_BLOCK_RULE
      )}))`
    : `${i}."needsReview" IS DISTINCT FROM '${RULE_HOLD_REVIEW}'`;
  return `(${i}.ingestion::text <> 'Blocked'
    AND ${notKept}
    AND ${ruleActionSql(i, 'Block', { enabledOnly: true })})`;
}

/** The metadata keys a lift strips from the "Image" row aliased `image`: the rule's, unless its Hold is
 *  kept or its Block applied. */
export function liftedRuleKeysSql(image: string, lift: RuleHoldLift = {}): string {
  return `(CASE WHEN ${ruleHoldKeptSql(image, lift)} OR ${ruleBlockAppliedSql(
    image,
    lift
  )} THEN ARRAY[]::text[]
    ELSE ARRAY['ruleId', 'ruleReason']::text[] END)`;
}

/**
 * `needsReview` for the "Image" row aliased `image` once a moderator lifts it (an unblock or an
 * approved appeal), before the owner-deleted case: the higher of a kept Hold and the review a grace
 * block recorded, when lifting does not settle that one, else none. An approved appeal also keeps a
 * stored review that ranks above the Hold: an unblock that settles a pending appeal lifts the row
 * twice, and the first lift has already put back the review the grace block recorded.
 */
export function reviewKeptWhenLiftedSql(image: string, lift: RuleHoldLift = {}): string {
  const i = imageAlias(image);
  const prior = `${i}."metadata"->>'${GRACE_PRIOR_NEEDS_REVIEW_KEY}'`;
  const storedAboveHold = lift.settlesAppeal
    ? `
  WHEN ${i}."needsReview" IN (${textList(KEPT_ABOVE_RULE_HOLD)}) THEN ${i}."needsReview"`
    : '';
  return `(CASE
  WHEN ${prior} IN (${textList(KEPT_ABOVE_RULE_HOLD)}) THEN ${prior}${storedAboveHold}
  WHEN ${ruleHoldKeptSql(image, lift)} THEN '${RULE_HOLD_REVIEW}'
  WHEN ${prior} IN (${textList(REVIEWS_KEPT_WHEN_LIFTED)}) THEN ${prior}
END)`;
}
