import { minorRelatedTagIds } from './browsing-addon-tags';
import { getIsSafeBrowsingLevel, NsfwLevel } from './browsing-levels';
import { cooldownEndDate } from './lock-review';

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
/** `KeyValue` row: images held for a second reviewer, as `{ "<image id>": true }`. Only a release
 *  removes an id, so check the image is still in the minor queue. */
export const SECOND_REVIEW_KEY = 'image-review:second-reviewer';
/** `details` on the `review` row the main app's unblock writes for an image restored out of the minor queue. */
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
 * the minor queue's clear (Mod Studio's accept or the main app's unblock) or a moderator's own
 * `minor:false`. A ruling that kept the flag releases nothing: the moderator clears it explicitly.
 */
export const minorReleasedSql = (alias: string) => `(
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
 * moderator's own `minor:true`, or a minor-queue accept (Mod Studio's, or the main app's unblock) whose
 * `details.minor` is not false. One with no `details.minor` (written before it was recorded) is read
 * as kept.
 */
export const minorKeptSql = (alias: string) => `(
  (${alias}.activity = '${OWNER_MINOR_FLAG_ACTIVITY}' AND ${notOwnerWrittenSql(alias)})
  OR (${alias}.activity = '${MINOR_KEPT_ACTIVITY}' AND ${alias}.details->>'minor' IS DISTINCT FROM 'false')
)`;

/** SQL: the image aliased `imageAlias` is flagged minor, and a ModActivity row `held` on it matching
 *  `heldBy` has no release (`minorReleasedSql`) after it; a tie keeps the hold, failing closed as
 *  `standingMinorClearSql` does. */
const minorHeldSql = (imageAlias: string, heldBy: string) => `(
  ${imageAlias}.minor AND EXISTS (
    SELECT 1 FROM "ModActivity" held
    WHERE held."entityType" = 'image' AND held."entityId" = ${imageAlias}.id
      AND ${heldBy}
      AND NOT EXISTS (
        SELECT 1 FROM "ModActivity" ruled
        WHERE ruled."entityType" = 'image' AND ruled."entityId" = held."entityId"
          AND ${minorReleasedSql('ruled')}
          AND ruled."createdAt" > held."createdAt"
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
  `(${imageAlias}."nsfwLevel" >= ${MINOR_PLAIN_ACCEPT_CLEARS_AT} AND ${ownerSelfFlagHeldSql(
    imageAlias
  )})`;

/** The rating at and above which the minor queue's plain accept clears the flag; below it, the accept
 *  keeps the flag. The button label, the accept's write and the owner's-flag hold all split here. */
export const MINOR_PLAIN_ACCEPT_CLEARS_AT = NsfwLevel.R;

/** The ModActivity row a ruling's tag disable writes per image; `details` holds `kind` and each
 *  tag's attributes before the write, so it can be undone. */
export const MINOR_TAGS_DISABLED_ACTIVITY = 'minorTagsDisabled';
/** `explicit`: the moderator chose to clear the flag. `implicit`: a plain minor-queue accept left the
 *  image unflagged (it cleared the flag itself at R+, or the image was already unflagged).
 *  `backfill`: disabled later, for a ruling made before rulings did this. */
export type MinorTagsDisabledKind = 'explicit' | 'implicit' | 'backfill';
/** The `MINOR_TAGS_DISABLED_ACTIVITY` rows for the tags `minorTagsToDisableSql` returned, one per
 *  image. `moderatorId` is the row's actor; a backfill's is the system user, naming the moderator
 *  whose ruling it carries out in `rulingModeratorId`. */
export function minorTagsDisabledActivityRows(
  tags: { imageId: number; tagId: number; attributes: number }[],
  {
    moderatorId,
    kind,
    rulingModeratorId,
  }: { moderatorId: number; kind: MinorTagsDisabledKind; rulingModeratorId?: number }
) {
  const byImage = new Map<number, { tagId: number; attributes: number }[]>();
  for (const { imageId, tagId, attributes } of tags)
    byImage.set(imageId, [...(byImage.get(imageId) ?? []), { tagId, attributes }]);
  return [...byImage].map(([imageId, imageTags]) => ({
    userId: moderatorId,
    entityId: imageId,
    details: JSON.stringify({ kind, rulingModeratorId, tags: imageTags }),
  }));
}

/** SQL: the ModActivity row aliased `alias` is a minor-queue accept that left the image unflagged. */
export const minorQueueAcceptUnflaggedSql = (alias: string) =>
  `(${alias}.activity = '${MINOR_KEPT_ACTIVITY}' AND ${alias}.details->>'minor' = 'false')`;

/** SQL: the ModActivity row aliased `alias` is a moderator's ruling that the image does not show a
 *  minor, through any door. */
export const minorClearedSql = (alias: string) =>
  `(${minorReleasedSql(alias)} OR ${minorQueueAcceptUnflaggedSql(alias)})`;

/** SQL: the image whose id is `imageIdExpr` has a moderator's not-a-minor ruling that no kept ruling
 *  (`minorKeptSql`) and no owner's own flag came at or after; a tie ends the clear, failing closed.
 *  One lookup on ModActivity's (entityType, entityId, createdAt) index. */
export const standingMinorClearSql = (imageIdExpr: string) => `EXISTS (
  SELECT 1 FROM "ModActivity" r
  WHERE r."entityType" = 'image' AND r."entityId" = ${imageIdExpr}
    AND ${minorClearedSql('r')}
    AND NOT EXISTS (
      SELECT 1 FROM "ModActivity" k
      WHERE k."entityType" = 'image' AND k."entityId" = r."entityId"
        AND k."createdAt" >= r."createdAt" AND (${minorKeptSql('k')} OR ${ownerFlaggedSql('k')})
    )
)`;

/**
 * SQL: the `TagsOnImageDetails` row aliased `tag` is a live minor-related tag on the "Image" row aliased
 * `image`, and that image is now ruled not a minor: unflagged and not marked a realistic depiction
 * of a minor. A moderator's ruling that clears the flag disables these rows on the image.
 */
export const liveMinorTagOnClearedImageSql = (tag: string, image: string) => `(
  ${tag}."tagId" IN (${minorRelatedTagIds.join(', ')})
  AND ${tag}.disabled = false
  AND ${image}.minor = false
  AND ${image}."acceptableMinor" = false
)`;

/** Days after a moderator's ruling on an image's minor flag before its owner may ask for another
 *  review of it. */
export const MINOR_REVIEW_COOLDOWN_DAYS = 7;

/** The owner's notices when a minor-queue ruling answers their review request. */
export const MINOR_FLAG_KEPT_NOTICE = 'image-minor-flag-kept';
export const MINOR_FLAG_REMOVED_NOTICE = 'image-minor-flag-removed';

/** The notification an image's owner gets when a minor-queue ruling answered their review request,
 *  from whichever app made the ruling. civitai.com will not show a mature, mixed or unrated image
 *  (`nsfwLevel` after the ruling; null when unread), so those link to `redBaseUrl`. */
export function minorReviewAnsweredNotification(input: {
  imageId: number;
  kept: boolean;
  ruledAt: Date;
  nsfwLevel: number | null;
  redBaseUrl: string;
}) {
  const type = input.kept ? MINOR_FLAG_KEPT_NOTICE : MINOR_FLAG_REMOVED_NOTICE;
  const ruledAt = input.ruledAt.toISOString();
  const comServable = input.nsfwLevel !== null && getIsSafeBrowsingLevel(input.nsfwLevel);
  return {
    type,
    key: `${type}:${input.imageId}:${ruledAt}`,
    details: {
      imageId: input.imageId,
      ruledAt,
      ...(!comServable && { url: `${input.redBaseUrl}/images/${input.imageId}` }),
    },
  };
}

/** What an image's owner is told when a moderator ruled on the minor flag they asked to have reviewed:
 *  the outcome and, when it was kept, the date the cooldown lets them ask again. Never the reason, the
 *  moderator, or what flagged it. */
export function minorReviewAnsweredMessage(kept: boolean, ruledAt?: Date | string | null) {
  if (!kept) return 'A moderator reviewed the minor flag on your image and removed it.';
  const line = 'A moderator reviewed the minor flag on your image and kept it.';
  const at = ruledAt ? new Date(ruledAt) : null;
  return at && !Number.isNaN(at.getTime())
    ? `${line} You can ask for another review after ${cooldownEndDate(
        at,
        MINOR_REVIEW_COOLDOWN_DAYS
      )}.`
    : line;
}

/** SQL: the image whose id is `imageIdExpr` has an owner's ask matching `askSql` (on the row aliased
 *  `req`) that no moderator ruling (`minorRuledSql`) came at or after. */
const unruledOwnerAskSql = (imageIdExpr: string, askSql: string) => `EXISTS (
  SELECT 1 FROM "ModActivity" req
  WHERE req."entityType" = 'image' AND req."entityId" = ${imageIdExpr}
    AND ${askSql}
    AND NOT EXISTS (
      SELECT 1 FROM "ModActivity" ruled
      WHERE ruled."entityType" = 'image' AND ruled."entityId" = req."entityId"
        AND ${minorRuledSql('ruled')}
        AND ruled."createdAt" >= req."createdAt"
    )
)`;

const reviewRequestSql = (alias: string) => `${alias}.activity = '${OWNER_MINOR_REVIEW_ACTIVITY}'`;

/**
 * SQL: the image whose id is `imageIdExpr` has an owner's review request that no moderator ruling
 * came at or after: the request the next minor-queue ruling answers. An owner's own flag is not one;
 * the queue shows it beside requests (`ownerAskedMinorReviewSql`), but its owner did not ask.
 */
export const unansweredMinorReviewRequestSql = (imageIdExpr: string) =>
  unruledOwnerAskSql(imageIdExpr, reviewRequestSql('req'));

/** SQL: `unansweredMinorReviewRequestSql`, or the owner's own `minor:true` with no ruling since: what
 *  the minor queue marks as the owner asking for a review. */
export const ownerAskedMinorReviewSql = (imageIdExpr: string) =>
  unruledOwnerAskSql(imageIdExpr, `(${reviewRequestSql('req')} OR ${ownerFlaggedSql('req')})`);
