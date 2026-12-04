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
/** `details` on the `review` row the main app's unblock writes for an image restored out of the minor queue. */
export const MINOR_QUEUE_REVIEW_DETAILS = { queue: MINOR_REVIEW_QUEUE };
/** An image's owner flagged their own image as showing a minor. */
export const OWNER_MINOR_FLAG_ACTIVITY = 'minor:true';
/** An image's owner asked a moderator to review the flag. */
export const OWNER_MINOR_REVIEW_ACTIVITY = 'requestMinorReview';
/** `details.by` on a row the image's owner wrote, not a moderator. */
export const OWNER_ACTOR = 'owner';
/**
 * SQL: the ModActivity row aliased `alias` is a moderator's ruling on an image's minor flag, through
 * any door: the minor queue's accept, a moderator's own `minor:false` or `minor:true`, or the main
 * app's unblock out of the minor queue. Rows an owner wrote never count.
 */
export const minorRuledSql = (alias: string) => `(
  ${alias}.activity IN (${MINOR_RULED_ACTIVITIES.map((a) => `'${a}'`).join(', ')})
  OR (${alias}.activity IN ('minor:false', '${OWNER_MINOR_FLAG_ACTIVITY}')
    AND ${alias}.details->>'by' IS DISTINCT FROM '${OWNER_ACTOR}')
  OR (${alias}.activity = 'review' AND ${alias}.details->>'queue' = '${MINOR_REVIEW_QUEUE}')
)`;

/** SQL: the ModActivity row aliased `alias` was not written by an image's owner. */
export const notOwnerWrittenSql = (alias: string) =>
  `${alias}.details->>'by' IS DISTINCT FROM '${OWNER_ACTOR}'`;

/**
 * SQL: the ModActivity row aliased `alias` is a moderator's ruling that lets the image's minor flag be
 * cleared: `minorRuledSql` without a moderator's `minor:true`, which affirms the flag rather than
 * deciding it may go.
 */
const minorReleasedSql = (alias: string) => `(
  ${alias}.activity IN (${MINOR_RULED_ACTIVITIES.map((a) => `'${a}'`).join(', ')})
  OR (${alias}.activity = 'minor:false' AND ${notOwnerWrittenSql(alias)})
  OR (${alias}.activity = 'review' AND ${alias}.details->>'queue' = '${MINOR_REVIEW_QUEUE}')
)`;

/**
 * SQL: the image aliased `imageAlias`, at any rating, is flagged minor by its owner's own
 * `minor:true`, with no ruling since that lets the flag be cleared. A model's minor lift keeps it.
 */
export const ownerSelfFlagHeldSql = (imageAlias: string) => `(
  ${imageAlias}.minor AND EXISTS (
    SELECT 1 FROM "ModActivity" own
    WHERE own."entityType" = 'image' AND own."entityId" = ${imageAlias}.id
      AND own.activity = '${OWNER_MINOR_FLAG_ACTIVITY}' AND own.details->>'by' = '${OWNER_ACTOR}'
      AND NOT EXISTS (
        SELECT 1 FROM "ModActivity" ruled
        WHERE ruled."entityType" = 'image' AND ruled."entityId" = own."entityId"
          AND ${minorReleasedSql('ruled')}
          AND ruled."createdAt" >= own."createdAt"
      )
  )
)`;

/**
 * SQL: `ownerSelfFlagHeldSql` on an image rated R or above. A plain accept out of the minor queue
 * clears the flag at that rating, so it must not run unseen over the owner's word: the moderator
 * clears it explicitly or removes the image.
 */
export const ownerSelfFlagUnruledSql = (imageAlias: string) =>
  `(${imageAlias}."nsfwLevel" >= 4 AND ${ownerSelfFlagHeldSql(imageAlias)})`;
