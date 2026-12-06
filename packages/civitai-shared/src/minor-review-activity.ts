/**
 * ModActivity kinds the minor review flow writes and reads, shared by the main app (an owner's flag
 * and review request) and the moderator app (the minor queue), so a new ruling kind reaches both.
 */

/** A moderator accepted an image out of the minor queue and kept the flag. */
export const MINOR_KEPT_ACTIVITY = 'minorQueueAccept';
/** A moderator accepted an image out of the minor queue and cleared the flag. */
export const MINOR_CLEARED_ACTIVITY = 'clearMinor';
/** Every activity the minor queue logs when a moderator accepts an image out of it. */
export const MINOR_RULED_ACTIVITIES = [MINOR_KEPT_ACTIVITY, MINOR_CLEARED_ACTIVITY] as const;
/** The minor queue's `needsReview` key. */
export const MINOR_REVIEW_QUEUE = 'minor';
/** `details` on the `review` row the main app's unblock writes for an image restored out of the minor
 *  queue, with `minor`: whether the flag is still on after it. */
export const MINOR_QUEUE_REVIEW_DETAILS = { queue: MINOR_REVIEW_QUEUE };
/** An image's owner flagged their own image as showing a minor. */
export const OWNER_MINOR_FLAG_ACTIVITY = 'minor:true';
/** An image's owner asked a moderator to review the flag. */
export const OWNER_MINOR_REVIEW_ACTIVITY = 'requestMinorReview';
/** `details.by` on a row the image's owner wrote, not a moderator. */
export const OWNER_ACTOR = 'owner';
/** SQL: the ModActivity row aliased `alias` was not written by an image's owner. */
export const notOwnerWrittenSql = (alias: string) =>
  `${alias}.details->>'by' IS DISTINCT FROM '${OWNER_ACTOR}'`;

/**
 * SQL: the ModActivity row aliased `alias` is a moderator's ruling that let the image's minor flag go:
 * the minor queue's clear or a moderator's own `minor:false`. A ruling that kept the flag (a kept
 * accept, a moderator's `minor:true`, an unblock out of the minor queue, whose row does not say
 * whether it cleared) releases nothing: the moderator clears the flag explicitly.
 */
const minorReleasedSql = (alias: string) => `(
  ${alias}.activity = '${MINOR_CLEARED_ACTIVITY}'
  OR (${alias}.activity = 'minor:false' AND ${notOwnerWrittenSql(alias)})
)`;

/**
 * SQL: the ModActivity row aliased `alias` is a moderator's ruling on an image's minor flag, through
 * any door: a release (`minorReleasedSql`), the minor queue's kept accept, a moderator's own
 * `minor:true`, or the main app's unblock out of the minor queue. Rows an owner wrote never count.
 */
export const minorRuledSql = (alias: string) => `(
  ${minorReleasedSql(alias)}
  OR ${alias}.activity = '${MINOR_KEPT_ACTIVITY}'
  OR (${alias}.activity = '${OWNER_MINOR_FLAG_ACTIVITY}' AND ${notOwnerWrittenSql(alias)})
  OR (${alias}.activity = 'review' AND ${alias}.details->>'queue' = '${MINOR_REVIEW_QUEUE}')
)`;

/**
 * SQL: the ModActivity row aliased `alias` is a moderator's ruling that left the minor flag on: a
 * moderator's own `minor:true`, or a minor-queue accept or unblock whose `details.minor` is not false.
 * A row with no `details.minor` (written before it was recorded) is read as kept.
 */
const minorKeptSql = (alias: string) => `(
  (${alias}.activity = '${OWNER_MINOR_FLAG_ACTIVITY}' AND ${notOwnerWrittenSql(alias)})
  OR (
    (${alias}.activity = '${MINOR_KEPT_ACTIVITY}'
      OR (${alias}.activity = 'review' AND ${alias}.details->>'queue' = '${MINOR_REVIEW_QUEUE}'))
    AND ${alias}.details->>'minor' IS DISTINCT FROM 'false'
  )
)`;

/** SQL: the image aliased `imageAlias` is flagged minor, and a ModActivity row `held` on it matching
 *  `heldBy` has no release (`minorReleasedSql`) at or after it. */
const minorHeldSql = (imageAlias: string, heldBy: string) => `(
  ${imageAlias}.minor AND EXISTS (
    SELECT 1 FROM "ModActivity" held
    WHERE held."entityType" = 'image' AND held."entityId" = ${imageAlias}.id
      AND ${heldBy}
      AND NOT EXISTS (
        SELECT 1 FROM "ModActivity" ruled
        WHERE ruled."entityType" = 'image' AND ruled."entityId" = held."entityId"
          AND ${minorReleasedSql('ruled')}
          AND ruled."createdAt" >= held."createdAt"
      )
  )
)`;

const ownerFlaggedSql = (alias: string) =>
  `(${alias}.activity = '${OWNER_MINOR_FLAG_ACTIVITY}' AND ${alias}.details->>'by' = '${OWNER_ACTOR}')`;

/**
 * SQL: the image aliased `imageAlias`, at any rating, is flagged minor by its owner's own
 * `minor:true`, with no release (`minorReleasedSql`) since.
 */
export const ownerSelfFlagHeldSql = (imageAlias: string) =>
  minorHeldSql(imageAlias, ownerFlaggedSql('held'));

/**
 * SQL: the image aliased `imageAlias` carries a minor flag a model's minor lift must leave on: its
 * owner's own flag, or a moderator's kept ruling (`minorKeptSql`), from whatever source the flag came,
 * with no release since. Only a moderator's ruling on the image itself clears it.
 */
export const minorFlagHeldOnLiftSql = (imageAlias: string) =>
  minorHeldSql(imageAlias, `(${ownerFlaggedSql('held')} OR ${minorKeptSql('held')})`);

/**
 * SQL: `ownerSelfFlagHeldSql` on an image rated R or above. A plain accept out of the minor queue
 * clears the flag at that rating, so it must not run unseen over the owner's word: the moderator
 * clears it explicitly or removes the image.
 */
export const ownerSelfFlagUnruledSql = (imageAlias: string) =>
  `(${imageAlias}."nsfwLevel" >= 4 AND ${ownerSelfFlagHeldSql(imageAlias)})`;
