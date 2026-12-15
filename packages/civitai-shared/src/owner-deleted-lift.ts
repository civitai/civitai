import {
  GRACE_PRIOR_BLOCKED_FOR_KEY,
  GRACE_PRIOR_INGESTION_KEY,
  GRACE_PRIOR_KEYS,
  GRACE_PRIOR_NEEDS_REVIEW_KEY,
  GRACE_PRIOR_NSFW_LEVEL_KEY,
  GRACE_PRIOR_NSFW_LOCKED_KEY,
  LIFT_WHILE_OWNER_DELETED,
} from './account-deletion-grace';
import { NsfwLevel } from './browsing-levels';
import {
  reviewKeptWhenLiftedSql,
  RULE_BLOCK_APPEAL_REVIEW,
  RULE_BLOCK_STATE,
  ruleBlockAppliedSql,
  type RuleHoldLift,
} from './rule-hold-review';

const { keeps: KEPT, records: RECORDED } = LIFT_WHILE_OWNER_DELETED;

/** A SQL literal. Constants only: nothing here escapes. */
const literal = (value: string | null) => (value === null ? 'NULL' : `'${value}'`);

/** The image's owner has deleted their account (in its grace period, or not yet purged). */
export const OWNER_DELETED_SQL = `EXISTS (SELECT 1 FROM "User" u WHERE u.id = "Image"."userId" AND u."deletedAt" IS NOT NULL)`;

/** For RETURNING: the lifted row stayed blocked, because its owner is deleted or the lift applied its
 *  rule Block. */
export const LIFT_KEPT_BLOCKED_SQL = `(ingestion = ${literal(
  KEPT.ingestion
)}::"ImageIngestionStatus")`;

/** For RETURNING: the lift applied the row's rule Block. A lift that keeps a row blocked for its
 *  deleted owner records the grace markers; the rule Block strips them. */
export const LIFT_APPLIED_RULE_BLOCK_SQL = `(${LIFT_KEPT_BLOCKED_SQL}
  AND ("metadata" -> '${GRACE_PRIOR_INGESTION_KEY}'::text) IS NULL)`;

/** Every grace marker, for after a jsonb value and ` - `. */
export const MINUS_GRACE_KEYS_SQL = GRACE_PRIOR_KEYS.map((key) => `'${key}'::text`).join(' - ');

/**
 * `metadata` (SQL) without the grace markers; a non-object value is left as it is. An account restore
 * un-blocks an image on the first marker alone, so a row a moderator decides must not keep them.
 */
export const withoutGraceMarkersText = (metadata: string) =>
  `(CASE WHEN jsonb_typeof(${metadata}) = 'object'
    THEN (${metadata}) - ${MINUS_GRACE_KEYS_SQL}
    ELSE ${metadata} END)`;

/** A recorded rating other than Blocked outlives a lift, so a restore still puts back a moderator's lock. */
const RATING_KEPT_WHEN_LIFTED = `(CASE
  WHEN jsonb_typeof("metadata"->'${GRACE_PRIOR_NSFW_LEVEL_KEY}'::text) = 'number'
    AND "metadata"->>'${GRACE_PRIOR_NSFW_LEVEL_KEY}'::text <> '${KEPT.nsfwLevel}'
  THEN jsonb_build_object('${GRACE_PRIOR_NSFW_LEVEL_KEY}'::text, "metadata"->'${GRACE_PRIOR_NSFW_LEVEL_KEY}'::text,
    '${GRACE_PRIOR_NSFW_LOCKED_KEY}'::text, "metadata"->'${GRACE_PRIOR_NSFW_LOCKED_KEY}'::text)
  ELSE '{}'::jsonb END)`;

/**
 * The columns a moderator's lift (an unblock, an accept, an approved appeal) writes on the "Image" row
 * it updates. This and every export here is SQL text with no bind parameters: splice it with
 * `Prisma.raw` or `sql.raw`. While the owner is deleted the row stays blocked and records the lifted
 * state for an account restore (`LIFT_WHILE_OWNER_DELETED`); under a rule tightened to Block it takes
 * that rule's block instead. An approved appeal passes `settlesAppeal` ({@link RuleHoldLift}).
 */
export function imageLiftSql(lift: RuleHoldLift = {}) {
  const ruleBlockApplied = ruleBlockAppliedSql('"Image"', lift);
  const reviewKept = reviewKeptWhenLiftedSql('"Image"', lift);
  const unlessRuleBlock = (blocked: string, lifted: string) =>
    `(CASE WHEN ${ruleBlockApplied} THEN ${blocked} ELSE ${lifted} END)`;
  const liftedReview = `(CASE WHEN ${OWNER_DELETED_SQL} THEN NULL ELSE ${reviewKept} END)`;
  return {
    /** The lift applies the row's rule Block (`ruleBlockAppliedSql`). */
    ruleBlockApplied,
    /** `needsReview` where no rule Block applies. Under one, each app's unblock or accept writes its
     *  own value; an approved appeal writes `appealNeedsReview`. */
    liftedReview,
    /** `needsReview` for an approved appeal: an applied rule Block puts the appeal back to Pending. */
    appealNeedsReview: unlessRuleBlock(`${literal(RULE_BLOCK_APPEAL_REVIEW)}::text`, liftedReview),
    blockedFor: unlessRuleBlock(
      `${literal(RULE_BLOCK_STATE.blockedFor)}::text`,
      `(CASE WHEN ${OWNER_DELETED_SQL} THEN ${literal(KEPT.blockedFor)}::text END)`
    ),
    ingestion: `${unlessRuleBlock(
      literal(RULE_BLOCK_STATE.ingestion),
      `(CASE WHEN ${OWNER_DELETED_SQL} THEN ${literal(KEPT.ingestion)} ELSE ${literal(
        RECORDED.ingestion
      )} END)`
    )}::"ImageIngestionStatus"`,
    /** Blocked while the row stays blocked. A restored one comes off Blocked here, in the lift itself,
     *  for the recompute after it to rate. */
    nsfwLevel: unlessRuleBlock(
      `${RULE_BLOCK_STATE.nsfwLevel}::int`,
      `(CASE WHEN ${OWNER_DELETED_SQL} THEN ${KEPT.nsfwLevel}::int WHEN "nsfwLevel" = ${NsfwLevel.Blocked} THEN 0 ELSE "nsfwLevel" END)`
    ),
    /** A block can leave the lock on, and the recompute skips a locked row. */
    nsfwLevelLocked: unlessRuleBlock(
      '"nsfwLevelLocked"',
      `(CASE WHEN NOT ${OWNER_DELETED_SQL} AND "nsfwLevel" = ${NsfwLevel.Blocked} THEN FALSE ELSE "nsfwLevelLocked" END)`
    ),
    /**
     * `stripped` (the caller's `metadata` without the grace markers and the rule keys a lift takes
     * off), or while the owner is deleted, that recording the lift. Under an applied rule Block only
     * the grace markers come off.
     */
    metadata: (stripped: string) => `(CASE WHEN ${ruleBlockApplied} THEN ${withoutGraceMarkersText(
      '"metadata"'
    )}
  WHEN ${OWNER_DELETED_SQL}
  THEN (CASE WHEN jsonb_typeof(${stripped}) = 'object' THEN ${stripped} ELSE '{}'::jsonb END) || jsonb_build_object(
    '${GRACE_PRIOR_INGESTION_KEY}'::text, ${literal(
      RECORDED.ingestion
    )}::text, '${GRACE_PRIOR_BLOCKED_FOR_KEY}'::text, ${literal(RECORDED.blockedFor)}::text,
    '${GRACE_PRIOR_NEEDS_REVIEW_KEY}'::text, ${reviewKept}) || ${RATING_KEPT_WHEN_LIFTED}
  ELSE ${stripped} END)`,
  };
}
