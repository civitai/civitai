import { sql } from '@civitai/db/kysely';
import { KEPT_HIDE_MARKER } from '@civitai/db-queries/pending-deletes';
import { isFeedbackCaptureOwner } from '@civitai/shared/feedback-capture';
import { csamBlockedForSql } from '@civitai/shared/retracted-media-tier';
import {
  GRACE_PRIOR_BLOCKED_FOR_KEY,
  GRACE_PRIOR_INGESTION_KEY,
  GRACE_PRIOR_KEYS,
  GRACE_PRIOR_NEEDS_REVIEW_KEY,
  GRACE_PRIOR_NSFW_LEVEL_KEY,
  GRACE_PRIOR_NSFW_LOCKED_KEY,
  LIFT_KEPT_ACTIVITY,
  LIFT_WHILE_OWNER_DELETED,
} from '@civitai/shared/account-deletion-grace';
import { dbRead, dbWrite } from './db';
import { dropBlockedImageDeleteQueue, restartBlockedImageDeleteClock } from './blocked-image-queue';
import {
  insertModActivity,
  insertModActivityBatch,
  recordLikenessRequest,
  recordModActivity,
} from './mod-activity';
import {
  MINOR_CLEARED_ACTIVITY,
  MINOR_KEPT_ACTIVITY,
  ownerSelfFlagUnruledSql,
} from '@civitai/shared/minor-review-activity';
import { syncSearchIndex } from './search-index';
import { logToAxiom } from './axiom';
import { disableMinorTagsAfterRuling, upsertTagsOnImageNew } from './tags-on-image.service';
import {
  applyBlockSideEffects,
  applyAcceptSideEffects,
  applyVisibilitySideEffects,
  CsamBlocklistWriteError,
  writeBlockBlocklistEntry,
  refundAppealFee,
  notifyAppealResolved,
  emailAppealResolution,
  notifyImageRuleBlocked,
  trackImageRestore,
} from './image-moderation-effects';
import { invalidateThumbnails, thumbnailParentId } from './thumbnail-cache';
import { bustProfilePictures } from './profile-picture-cache';
import { NsfwLevel } from '@civitai/shared';
import { FLAG_KEPT_THROUGH_BLOCK } from '$lib/image-review';
import { holdRemovals, type HeldRemoval } from './removal-hold';
import { assertNotWithheld, notWithheldTarget } from './withheld-write';
import {
  claimDeferredBlockEffects,
  dropDeferredBlockEffects,
  fireDeferredBlockEffects,
  type DeferredBlockEffect,
} from './deferred-block-effects';
import {
  imagesVersion,
  imageVersion,
  removedNotDismissed,
  setAsideCounts,
  setAsideState,
} from './csam-queue-set-aside';
import type { Kysely, RawBuilder, Transaction } from 'kysely';
import { queueDocumentsForImageMinorChanges } from './image-models-reindex';
import { queueArticlesForCoverImages } from './article-cover-reindex';
import type { DB } from '@civitai/db-schema/kysely';
import { confirmedLyricsHoldSql, releaseSongCsamHold } from '@civitai/shared/song-csam-hold';
import {
  APPEAL_KEPT_FOR_REVIEW_ACTIVITY,
  APPEAL_REOPENED_RULE_BLOCKED_ACTIVITY,
  LIFT_RULE_BLOCKED_ACTIVITY,
  RULE_BLOCK_APPEAL_REVIEW,
  RULE_BLOCK_STATE,
  RULE_HOLD_REVIEW,
  appealApprovalRestoredNothing,
  liftedRuleKeysSql,
  reviewKeptWhenLiftedSql,
  ruleBlockAppliedSql,
} from '@civitai/shared/rule-hold-review';
import { csamHeldImageSql } from '@civitai/shared/csam-held';

// The negation of `isFlagOnlyRemaining`, written null-safe: `NOT (needsReview = x AND ...)` is NULL,
// not true, for every row with no flag, and would refuse every ordinary accept.
const NOT_FLAG_ONLY_REMAINING = sql<boolean>`("needsReview" IS DISTINCT FROM ${FLAG_KEPT_THROUGH_BLOCK} OR "ingestion" <> 'Blocked')`;

const BLOCKED_REASON_MODERATED = 'moderated';
/** Twin of the main app's `csamBlockedSql`. */
const CSAM_BLOCKED = sql<boolean>`${sql.raw(csamBlockedForSql('"Image"'))}`;

/**
 * `csamHeldImageSql`, shared with the main app. A block of a held image sends no owner notice and
 * actions no report: for one under review they wait in `ImageDeferredBlockEffect` for the review to
 * close.
 */
const HELD_IMAGE = sql<boolean>`${sql.raw(csamHeldImageSql('"Image"'))}`;

/**
 * Re-decides the songs of covers whose csam review just closed as not csam (`releaseSongCsamHold`),
 * after that close committed, and re-indexes a released song. A failure leaves the song held. Returns
 * the released song ids.
 */
export async function releaseSongsOfClearedCovers(coverIds: number[]): Promise<number[]> {
  if (!coverIds.length) return [];
  try {
    const released = await dbWrite
      .transaction()
      .execute((trx) =>
        releaseSongCsamHold(
          async (text) =>
            (
              await sql.raw<{ id: number; released?: boolean }>(text).execute(trx)
            ).rows,
          { source: 'cover', coverIds }
        )
      );
    for (const id of released)
      syncSearchIndex({ entityType: 'image', entityId: id, action: 'update' });
    return released;
  } catch (e) {
    console.error('[song-csam-hold] release failed', { coverIds, error: (e as Error).message });
    return [];
  }
}

/** A song under the review flag whose lyrics hold a moderator confirmed: no lift applies to it. */
const CONFIRMED_SONG_HOLD = sql<boolean>`("needsReview" IS NOT DISTINCT FROM ${FLAG_KEPT_THROUGH_BLOCK} AND ${sql.raw(
  confirmedLyricsHoldSql('"Image"')
)})`;

/** Blocked by an automated moderation rule: it carries a rule's keys, unless that rule is a Hold rule and
 *  never was a Block rule. A Hold rule's keys can stay on an image a moderator later removed; a rule since deleted, or edited away from Block, still counts as the blocker.
 *  Compared as text, so a malformed `ruleId` matches no rule rather than failing. */
const RULE_BLOCKED = sql<boolean>`(("Image"."metadata" -> 'ruleId') IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM "ModerationRule" mr
  WHERE mr.id::text = "Image"."metadata"->>'ruleId' AND mr.action <> 'Block'
    AND NOT EXISTS (SELECT 1 FROM "ModerationRuleVersion" v WHERE v."ruleId" = mr.id AND v.action = 'Block')
))`;

/** Removed by a moderator, or under an account-deletion grace block, which a report verdict does not lift
 *  either. Not a block by an automated moderation rule (`metadata.ruleId`): a report review is where a rule's
 *  false positive is restored. Never NULL, so `NOT` of it is safe. */
const REMOVED_BY_MODERATOR = sql<boolean>`("ingestion" = 'Blocked' AND "blockedFor" IS NOT DISTINCT FROM ${BLOCKED_REASON_MODERATED} AND (NOT ${RULE_BLOCKED} OR ("metadata" -> ${GRACE_PRIOR_INGESTION_KEY}::text) IS NOT NULL))`;
/** `isModerationBlocked` as a condition: a grace block is not one. Remove still blocks a grace-blocked image,
 *  which strips its breadcrumbs, so a later account restore cannot put it back. */
const MODERATION_BLOCKED = sql<boolean>`(${REMOVED_BY_MODERATOR} AND ("metadata" -> ${GRACE_PRIOR_INGESTION_KEY}::text) IS NULL)`;
const OWNER_BANNED = sql<boolean>`EXISTS (SELECT 1 FROM "User" u WHERE u.id = "Image"."userId" AND u."bannedAt" IS NOT NULL)`;
/** A banned owner's image, blocked for anything but CSAM: a report verdict neither restores it nor blocks it
 *  again, whatever blocked it. The ban's own block skips rows already blocked, so a rule block can be the
 *  only cause on record. */
const BANNED_OWNER_BLOCKED = sql<boolean>`("ingestion" = 'Blocked' AND NOT ${CSAM_BLOCKED} AND ${OWNER_BANNED})`;
/** What Remove leaves as it is: a banned owner's grace-blocked image still gets the real block, which
 *  clears the breadcrumbs an account restore reads, and so does an image a kept delete hid, whose
 *  marker the block drops so the delete's release cannot lift it. */
const KEPT_BY_REMOVE = sql<boolean>`(NOT COALESCE("metadata" ? ${KEPT_HIDE_MARKER}::text, false)
  AND (${MODERATION_BLOCKED} OR (${BANNED_OWNER_BLOCKED} AND ("metadata" -> ${GRACE_PRIOR_INGESTION_KEY}::text) IS NULL)))`;

/** The metadata keys a lift strips: the rule's, unless its Hold is kept. */
const LIFTED_RULE_KEYS = sql`${sql.raw(liftedRuleKeysSql('"Image"'))}`;

/** `needsReview` for a row a moderator lifts (an unblock or an approved appeal), before the
 *  owner-deleted case. Shared with the main app's `reviewKeptWhenLiftedSql`. */
const reviewKeptWhenLifted = sql<string | null>`${sql.raw(reviewKeptWhenLiftedSql('"Image"'))}`;
/** The same for an approved appeal, which keeps a Hold under its own review too. */
const appealReviewKept = sql<string | null>`${sql.raw(
  reviewKeptWhenLiftedSql('"Image"', { settlesAppeal: true })
)}`;

/** The image's owner has deleted their account (in its grace period, or not yet purged). */
const OWNER_DELETED = sql<boolean>`EXISTS (SELECT 1 FROM "User" u WHERE u.id = "Image"."userId" AND u."deletedAt" IS NOT NULL)`;

const MINUS_GRACE_KEYS = sql.join(
  GRACE_PRIOR_KEYS.map((key) => sql`${key}::text`),
  sql` - `
);

/**
 * The grace-block breadcrumbs off `metadata`; a non-object value is left as it is.
 *
 * A block strips them: the main app's restore path un-blocks an image on the presence of the first
 * key alone, so a row marked during a grace period and then moderated would be put back by a later
 * account restore.
 */
const withoutGraceMarkers = (metadata: RawBuilder<unknown>) =>
  sql`(CASE WHEN jsonb_typeof(${metadata}) = 'object'
    THEN (${metadata}) - ${MINUS_GRACE_KEYS}
    ELSE ${metadata} END)`;

// A lift (approved appeal, accept) while the owner is deleted keeps the row blocked and records the
// lifted state for an account restore: LIFT_WHILE_OWNER_DELETED. Twin: ownerDeletedSql and the lifted*
// fragments in src/server/common/image-visibility.ts.
const { keeps: KEPT, records: RECORDED } = LIFT_WHILE_OWNER_DELETED;
/** The lift applies the row's rule Block instead (`ruleBlockAppliedSql`). Twin:
 *  `ruleBlockAppliedOnLiftSql` in src/server/common/image-visibility.ts. */
const RULE_BLOCK_APPLIED = sql<boolean>`${sql.raw(ruleBlockAppliedSql('"Image"'))}`;
/** The same for an approved appeal, which keeps a live row's review that ranks above the Hold. */
const RULE_BLOCK_APPLIED_ON_APPEAL = sql<boolean>`${sql.raw(
  ruleBlockAppliedSql('"Image"', { settlesAppeal: true })
)}`;
/** A lift column: `blocked` where the lift applies the rule Block (`applied`), else `lifted`. */
const unlessRuleBlock = <T>(
  blocked: RawBuilder<T>,
  lifted: RawBuilder<T>,
  applied: RawBuilder<boolean> = RULE_BLOCK_APPLIED
) => sql<T>`(CASE WHEN ${applied} THEN ${blocked} ELSE ${lifted} END)`;
/** `needsReview` under an applied rule Block: settled, as the scan's block leaves it, except that an
 *  appeal stays pending: one an accept out of another queue does not settle, and an approved one,
 *  which goes back to Pending (`appealApprovalRestoredNothing`). The lift settles a CSAM review only
 *  from the CSAM queue, whose accept clears it. */
const ruleBlockNeedsReview = (settlesAppeal: boolean) =>
  settlesAppeal
    ? sql<string | null>`${RULE_BLOCK_APPEAL_REVIEW}::text`
    : sql<string | null>`(CASE WHEN "needsReview" = 'appeal' OR EXISTS (SELECT 1 FROM "Appeal" a
        WHERE a."entityType" = 'Image' AND a."entityId" = "Image".id AND a.status = 'Pending')
      THEN 'appeal' ELSE ${RULE_BLOCK_STATE.needsReview}::text END)`;
const liftedNeedsReview = (kept: RawBuilder<string | null>, settlesAppeal: boolean) =>
  unlessRuleBlock(
    ruleBlockNeedsReview(settlesAppeal),
    sql<string | null>`(CASE WHEN ${OWNER_DELETED} THEN NULL ELSE ${kept} END)`,
    settlesAppeal ? RULE_BLOCK_APPLIED_ON_APPEAL : RULE_BLOCK_APPLIED
  );
const LIFTED_NEEDS_REVIEW = liftedNeedsReview(reviewKeptWhenLifted, false);
const APPEAL_LIFTED_NEEDS_REVIEW = liftedNeedsReview(appealReviewKept, true);
const liftedBlockedFor = (applied?: RawBuilder<boolean>) =>
  unlessRuleBlock(
    sql<string | null>`${RULE_BLOCK_STATE.blockedFor}::text`,
    sql<string | null>`(CASE WHEN ${OWNER_DELETED} THEN ${KEPT.blockedFor}::text END)`,
    applied
  );
const liftedIngestion = (applied?: RawBuilder<boolean>) =>
  sql<'Blocked' | 'Scanned'>`${unlessRuleBlock(
    sql`${RULE_BLOCK_STATE.ingestion}`,
    sql`(CASE WHEN ${OWNER_DELETED} THEN ${KEPT.ingestion} ELSE ${RECORDED.ingestion} END)`,
    applied
  )}::"ImageIngestionStatus"`;
// In the lift statement itself, so a later step that throws can't leave the row half-lifted.
const liftedNsfwLevel = (applied?: RawBuilder<boolean>) =>
  unlessRuleBlock(
    sql<number>`${RULE_BLOCK_STATE.nsfwLevel}::int`,
    sql<number>`(CASE WHEN ${OWNER_DELETED} THEN ${KEPT.nsfwLevel}::int WHEN "nsfwLevel" = ${NsfwLevel.Blocked} THEN 0 ELSE "nsfwLevel" END)`,
    applied
  );
// update_nsfw_levels_new skips a locked row; the caller recomputes.
const liftedNsfwLevelLocked = (applied?: RawBuilder<boolean>) =>
  unlessRuleBlock(
    sql<boolean>`"nsfwLevelLocked"`,
    sql<boolean>`(CASE WHEN NOT ${OWNER_DELETED} AND "nsfwLevel" = ${NsfwLevel.Blocked} THEN FALSE ELSE "nsfwLevelLocked" END)`,
    applied
  );
const LIFTED_BLOCKED_FOR = liftedBlockedFor();
const LIFTED_INGESTION = liftedIngestion();
const LIFTED_NSFW_LEVEL = liftedNsfwLevel();
const LIFTED_NSFW_LEVEL_LOCKED = liftedNsfwLevelLocked();
/** For RETURNING: the lifted row stayed blocked, because its owner is deleted or the lift applied its
 *  rule Block. */
const LIFT_KEPT_BLOCKED = sql<boolean>`(ingestion = ${KEPT.ingestion}::"ImageIngestionStatus")`;
/** For RETURNING: the lift applied the row's rule Block. A lift that keeps a row blocked for its
 *  deleted owner records the grace markers; the rule Block strips them. */
const LIFT_APPLIED_RULE_BLOCK = sql<boolean>`(${LIFT_KEPT_BLOCKED}
  AND ("metadata" -> ${GRACE_PRIOR_INGESTION_KEY}::text) IS NULL)`;
/** A recorded rating other than Blocked outlives a lift, so a restore still puts back a moderator's lock. */
const RATING_KEPT_WHEN_LIFTED = sql`(CASE
  WHEN jsonb_typeof("metadata"->${GRACE_PRIOR_NSFW_LEVEL_KEY}::text) = 'number'
    AND "metadata"->>${GRACE_PRIOR_NSFW_LEVEL_KEY}::text <> ${String(KEPT.nsfwLevel)}
  THEN jsonb_build_object(${GRACE_PRIOR_NSFW_LEVEL_KEY}::text, "metadata"->${GRACE_PRIOR_NSFW_LEVEL_KEY}::text,
    ${GRACE_PRIOR_NSFW_LOCKED_KEY}::text, "metadata"->${GRACE_PRIOR_NSFW_LOCKED_KEY}::text)
  ELSE '{}'::jsonb END)`;
/** `metadata` for a lifted row: `stripped`, or while the owner is deleted, that recording the lift.
 *  Under an applied rule Block, the grace markers off and the rule keys kept. */
const liftedMetadata = (
  stripped: RawBuilder<unknown>,
  kept: RawBuilder<string | null> = reviewKeptWhenLifted,
  applied: RawBuilder<boolean> = RULE_BLOCK_APPLIED
) => sql`(CASE WHEN ${applied} THEN ${withoutGraceMarkers(sql`"metadata"`)}
  WHEN ${OWNER_DELETED}
  THEN (CASE WHEN jsonb_typeof(${stripped}) = 'object' THEN ${stripped} ELSE '{}'::jsonb END) || jsonb_build_object(
    ${GRACE_PRIOR_INGESTION_KEY}::text, ${
  RECORDED.ingestion
}::text, ${GRACE_PRIOR_BLOCKED_FOR_KEY}::text, ${RECORDED.blockedFor}::text,
    ${GRACE_PRIOR_NEEDS_REVIEW_KEY}::text, ${kept}) || ${RATING_KEPT_WHEN_LIFTED}
  ELSE ${stripped} END)`;

/** An approved appeal's `metadata`: without the rule that held the image, unless its Hold is kept; a
 *  non-object value is left as it is. */
const APPEAL_WITHOUT_RULE_KEYS = sql`(CASE WHEN jsonb_typeof("metadata") = 'object'
  THEN "metadata" - ${sql.raw(liftedRuleKeysSql('"Image"', { settlesAppeal: true }))}
  ELSE "metadata" END)`;

const recompute = async (imageId: number) => {
  // A song is rated only by its own scans, never recomputed from its tags.
  await sql`SELECT update_nsfw_levels_new(ARRAY(SELECT id FROM "Image" WHERE id = ${imageId}::int AND type <> 'audio'))`.execute(
    dbWrite
  );
  await invalidateThumbnails(imageId);
  await bustProfilePictures({ imageIds: [imageId] });
  await queueDocumentsForImageMinorChanges({ levelImageIds: [imageId] });
};

// The recompute rates an image from its live tags, so one the scanner never tagged (blocked before
// its scan landed) stays at level 0. Rather than leave it Scanned with no rating, send it back to the
// scanner, as the main app's rescanUnratedImages does. An image with tags, live or disabled by this
// ruling, or with an earlier moderator review, is left as it is: a rescan would re-audit it over the
// moderator's decision. This accept's own review row is written after this runs, so it does not
// count. One out of rescan retries goes to Error instead.
const IMAGE_RESCAN_RETRY_LIMIT = 9; // the main app's IMAGE_RESCAN_RETRY_LIMIT (image-scan-failure.ts)
const rescanIfUnrated = async (imageId: number, csamReview: boolean) => {
  // Read first: most restores are rated, and need neither the tag check nor the write.
  const image = await dbWrite
    .selectFrom('Image')
    .select(['ingestion', 'nsfwLevel', 'blockedFor'])
    .where('id', '=', imageId)
    .executeTakeFirst();
  if (!image || image.ingestion !== 'Scanned' || image.nsfwLevel !== 0 || image.blockedFor) return;
  const tagged = await sql<{ one: number }>`
    SELECT 1 AS one FROM "TagsOnImageDetails" WHERE "imageId" = ${imageId} LIMIT 1`.execute(
    dbWrite
  );
  if (tagged.rows.length) return;
  const { rows } = await sql<{ retryCount: number | null }>`
    SELECT ("scanJobs"->>'retryCount')::int AS "retryCount" FROM "Image" WHERE id = ${imageId}`.execute(
    dbWrite
  );
  const outOfRetries = (rows[0]?.retryCount ?? 0) >= IMAGE_RESCAN_RETRY_LIMIT;
  const updated = await dbWrite
    .updateTable('Image')
    .set({ ingestion: outOfRetries ? 'Error' : 'Rescan' })
    .where('id', '=', imageId)
    .where(notWithheldTarget(csamReview))
    .where('ingestion', '=', 'Scanned')
    .where('nsfwLevel', '=', 0)
    .where('blockedFor', 'is', null)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('ModActivity')
            .select(sql<number>`1`.as('one'))
            .where('entityType', '=', 'image')
            .where('entityId', '=', imageId)
            // A lift kept blocked, for a deleted owner or under its rule's Block, is a moderator review too.
            .where('activity', 'in', ['review', LIFT_KEPT_ACTIVITY, LIFT_RULE_BLOCKED_ACTIVITY])
        )
      )
    )
    .executeTakeFirst();
  if (outOfRetries || !updated.numUpdatedRows) return;
  await dbWrite
    .insertInto('JobQueue')
    .values({ type: 'ImageScan', entityType: 'Image', entityId: imageId })
    .onConflict((oc) => oc.columns(['entityType', 'entityId', 'type']).doNothing())
    .execute();
};

// A song is rated only by its own scans, never by the recompute, so the lift's level 0 would stay:
// the main app's song rating rates it again. Best-effort, as the lift has committed.
const rerateIfSong = async (imageId: number, type: string | null) => {
  if (type !== 'audio') return;
  let error: string | undefined;
  try {
    // Loaded here: its `$app/server` import resolves only inside SvelteKit, not in this service's
    // unit tests.
    const { callModEndpoint } = await import('./user-actions.service');
    const result = await callModEndpoint('image/rerate-song', { songId: imageId }, 'Re-rate song');
    if (!result.ok) error = result.error;
  } catch (e) {
    error = (e as Error).message;
  }
  if (error)
    void logToAxiom({ type: 'error', name: 'song-rerate-after-lift', message: error, imageId });
};

// pHash is a signed 64-bit value; the Kysely clients parse INT8 as a float, which rounds it.
const pHashText = sql<string | null>`"pHash"::text`.as('pHash');

/** An accept refused because the image is removed and a review queue cannot put it back. */
export class RemovedImageNotRestorableError extends Error {
  constructor(readonly imageId: number) {
    super(`Image ${imageId} is removed, and a review queue cannot put it back`);
  }
}

/** A plain accept out of the minor queue that would clear the owner's own minor flag unseen. */
export class OwnerSelfFlaggedMinorError extends Error {
  constructor(readonly imageId: number) {
    super(
      `Image ${imageId} was flagged minor by its owner: clear the flag explicitly ("Accept + clear minor" on the minor queue) or remove it`
    );
  }
}

/** Refuses a plain minor-queue accept of an image under `ownerSelfFlagUnruledSql`. */
const OWNER_SELF_FLAG_UNRULED = sql<boolean>`${sql.raw(ownerSelfFlagUnruledSql('"Image"'))}`;

/** An accept refused because the image's review flag is no longer the one its page showed. */
export class ImageChangedError extends Error {
  constructor(readonly imageId: number) {
    super(`Image ${imageId} changed since it was shown`);
  }
}

/** A verdict on a report refused for an image under the CSAM review flag: that queue decides it. */
export class CsamReviewImageError extends Error {
  constructor(readonly imageId: number) {
    super(`Image ${imageId} is under CSAM review`);
  }
}

/** A verdict on a report refused to restore an image a moderator already removed. */
export class ModeratorRemovedImageError extends Error {
  /** `unpaid`: removed because of its owner's account (a deletion grace block, or a ban), not a
   *  ruling on the report, so closing the report pays no reporter. */
  constructor(readonly imageId: number, readonly unpaid = false) {
    super(`Image ${imageId} was already removed by a moderator`);
  }
}

/** An explicit restore that left the image removed: it is lifted only through its own review. */
export class ImageNotRestoredError extends Error {
  constructor(readonly imageId: number) {
    super(`Image ${imageId} was not restored`);
  }
}

/** An accept of a song whose lyrics hold a moderator confirmed: it stays held. */
export class ConfirmedSongHoldError extends Error {
  constructor(readonly imageId: number) {
    super(`Song ${imageId} stays held by its confirmed lyrics`);
  }
}

/** An explicit restore of an image that does not exist. */
export class ImageNotFoundError extends Error {
  constructor(readonly imageId: number) {
    super(`Image ${imageId} was not found`);
  }
}

type AcceptImageInput = {
  imageId: number;
  removeMinorFlag?: boolean;
  userId: number;
  deferAppealEmail?: boolean;
  /** A verdict on a report: an image a moderator removed stays removed, and this throws
   *  `ModeratorRemovedImageError`. */
  keepModeratorRemoved?: boolean;
  /** An explicit unblock. Review queues leave it off, so an image removed with only the review flag
   *  left cannot come back live from one; they throw `RemovedImageNotRestorableError` instead. Not even
   *  this lifts a CSAM block: it throws `ImageNotRestoredError`. */
  restoreRemoved?: boolean;
  /** The review flag a queue page showed. When given (and this is not a report verdict), an image whose
   *  flag has changed since is not accepted, and this throws `ImageChangedError`. */
  shownNeedsReview?: string | null;
  /** The queue or page the accept came from, for its ModActivity row. */
  releasedFrom?: string;
  /** The moderator's CSAM grant: an image withheld from them is left as it is, and this throws
   *  `WithheldImageError`. */
  csamReview: boolean;
};

/** Accepts an image. An image under the CSAM review flag is left as it is: only the CSAM review
 *  clears that flag, through `acceptCsamReviewedImage`. */
export function acceptImage(input: AcceptImageInput) {
  return acceptImageUnder(input, false);
}

/** The CSAM queue's accept, the one path that clears the CSAM review flag. Called only from that
 *  queue's own view, behind `holdsCsamReview`. */
export function acceptCsamReviewedImage(input: Omit<AcceptImageInput, 'restoreRemoved'>) {
  return acceptImageUnder(input, true);
}

async function acceptImageUnder(
  {
    imageId,
    removeMinorFlag = false,
    userId,
    deferAppealEmail = false,
    restoreRemoved = false,
    keepModeratorRemoved = false,
    shownNeedsReview,
    releasedFrom,
    csamReview,
  }: AcceptImageInput,
  clearsCsamReview: boolean
): Promise<ImageAppealOutcome | undefined> {
  const readImage = (db: Kysely<DB>) =>
    db
      .selectFrom('Image')
      .select(['needsReview', pHashText, 'postId', 'ingestion', 'blockedFor', 'userId', 'type'])
      .where('id', '=', imageId)
      .executeTakeFirst();
  // A replica miss is usually lag, not a deleted image: then every read here goes to the primary.
  const fromReplica = await readImage(dbRead);
  const reader = fromReplica ? dbRead : dbWrite;
  const img = fromReplica ?? (await readImage(dbWrite));
  if (!img) {
    if (restoreRemoved) throw new ImageNotFoundError(imageId);
    return;
  }
  const nr = img.needsReview;
  // Not for a report verdict: its page shows one image on several cards and does not reload between
  // verdicts, so a second verdict must not fail on the first one's flag change.
  const checksShown = shownNeedsReview !== undefined && !keepModeratorRemoved;

  // remixSource: stamp remixSourceReviewed so the audit job doesn't re-flag it. COALESCE guards the usual
  // metadata=NULL — both `-` and `||` NULL-propagate, silently dropping the stamp otherwise.
  // The account-deletion breadcrumbs come off too: a lifted row is not the deletion's to put back.
  const metadataExpr = withoutGraceMarkers(
    nr === 'remixSource'
      ? sql`(COALESCE("metadata", '{}'::jsonb) - ${LIFTED_RULE_KEYS}) || '{"remixSourceReviewed": true}'::jsonb`
      : sql`"metadata" - ${LIFTED_RULE_KEYS}`
  );
  // Refused in the statement itself, not off the replica read above. The row lock is taken in a
  // statement of its own first, so the UPDATE reads every refusal (a lyrics hold included) as
  // committed by whoever held the row, not as it found them before waiting.
  const updated = await dbWrite.transaction().execute(async (trx) => {
    await trx.selectFrom('Image').select('id').where('id', '=', imageId).forUpdate().execute();
    const row = await trx
      .updateTable('Image')
      .set({
        needsReview: LIFTED_NEEDS_REVIEW,
        blockedFor: LIFTED_BLOCKED_FOR,
        nsfwLevel: LIFTED_NSFW_LEVEL,
        nsfwLevelLocked: LIFTED_NSFW_LEVEL_LOCKED,
        ingestion: LIFTED_INGESTION,
        metadata: liftedMetadata(metadataExpr),
        ...(nr === 'poi' ? { poi: false } : {}),
        ...(nr === 'minor'
          ? {
              minor: removeMinorFlag
                ? false
                : sql<boolean>`CASE WHEN "nsfwLevel" >= 4 THEN FALSE ELSE TRUE END`,
            }
          : {}),
      })
      .where('id', '=', imageId)
      .where(sql<boolean>`NOT ${CSAM_BLOCKED}`)
      .where(notWithheldTarget(csamReview))
      .where(sql<boolean>`NOT ${CONFIRMED_SONG_HOLD}`)
      .$if(!clearsCsamReview, (qb) =>
        qb.where('needsReview', 'is distinct from', FLAG_KEPT_THROUGH_BLOCK)
      )
      .$if(!restoreRemoved, (qb) => qb.where(NOT_FLAG_ONLY_REMAINING))
      .$if(nr === 'minor' && !removeMinorFlag, (qb) =>
        qb.where(sql<boolean>`NOT ${OWNER_SELF_FLAG_UNRULED}`)
      )
      // A stale accept would lift an image whose child-safety case keeps a moderator's pending delete.
      .$if(checksShown, (qb) =>
        qb.where('needsReview', 'is not distinct from', shownNeedsReview ?? null)
      )
      .$if(keepModeratorRemoved, (qb) =>
        qb.where(
          sql<boolean>`NOT (${REMOVED_BY_MODERATOR} OR ${BANNED_OWNER_BLOCKED}) AND "needsReview" IS DISTINCT FROM ${FLAG_KEPT_THROUGH_BLOCK}`
        )
      )
      // A subquery in RETURNING reads the statement's snapshot, so `wasMinor` and `wasCsam` are the
      // values this update replaced, from the primary, not the replica. Only a minor-queue accept reads
      // the minor flag back.
      .returning([
        'id',
        'needsReview',
        LIFT_KEPT_BLOCKED.as('keptBlocked'),
        LIFT_APPLIED_RULE_BLOCK.as('ruleBlocked'),
        sql<string | null>`"metadata"->>'ruleReason'`.as('ruleReason'),
        sql<boolean>`COALESCE((SELECT pre."needsReview" = ${FLAG_KEPT_THROUGH_BLOCK} FROM "Image" pre WHERE pre."id" = ${imageId}), false)`.as(
          'wasCsam'
        ),
        sql<
          string | null
        >`(SELECT pre."needsReview" FROM "Image" pre WHERE pre."id" = ${imageId})`.as(
          'priorReview'
        ),
        sql<boolean | null>`${nr === 'minor' ? sql`"minor"` : sql`NULL`}`.as('minor'),
        sql<boolean | null>`${
          nr === 'minor'
            ? sql`(SELECT pre."minor" FROM "Image" pre WHERE pre."id" = ${imageId})`
            : sql`NULL`
        }`.as('wasMinor'),
      ])
      .executeTakeFirst();
    // Every accept out of the minor queue logs exactly one of these beside `review`, so the log shows
    // which queue it came from and whether it lifted the flag. Written with the flag and stamped after
    // the row lock, so it orders against an owner's flag by when each was written.
    if (row && nr === 'minor')
      await insertModActivityBatch(trx, {
        userId,
        entityType: 'image',
        entityIds: [imageId],
        activity: row.wasMinor && !row.minor ? MINOR_CLEARED_ACTIVITY : MINOR_KEPT_ACTIVITY,
        // Whether the flag is on after it: a model lift keeps only a flag a moderator left on.
        details: { minor: !!row.minor },
        stampOnWrite: true,
      });
    return row;
  });
  if (!updated) {
    await assertNotWithheld([imageId], csamReview);
    if (checksShown) {
      const now = await dbWrite
        .selectFrom('Image')
        .select('needsReview')
        .where('id', '=', imageId)
        .executeTakeFirst();
      if (now && now.needsReview !== shownNeedsReview) throw new ImageChangedError(imageId);
    }
    if (restoreRemoved) throw new ImageNotRestoredError(imageId);
    if (nr === 'minor' && !removeMinorFlag) {
      const selfFlagged = await dbWrite
        .selectFrom('Image')
        .select('id')
        .where('id', '=', imageId)
        .where(OWNER_SELF_FLAG_UNRULED)
        .executeTakeFirst();
      if (selfFlagged) throw new OwnerSelfFlaggedMinorError(imageId);
    }
    const confirmed = await dbWrite
      .selectFrom('Image')
      .select('id')
      .where('id', '=', imageId)
      .where(CONFIRMED_SONG_HOLD)
      .executeTakeFirst();
    if (confirmed) throw new ConfirmedSongHoldError(imageId);
    // An image under the review flag, removed or not and dismissed or not, is the CSAM queue's.
    if (keepModeratorRemoved || !clearsCsamReview) {
      const flagged = await dbWrite
        .selectFrom('Image')
        .select('id')
        .where('id', '=', imageId)
        .where('needsReview', '=', FLAG_KEPT_THROUGH_BLOCK)
        .executeTakeFirst();
      if (flagged) throw new CsamReviewImageError(imageId);
    }
    if (keepModeratorRemoved) {
      const removed = await dbWrite
        .selectFrom('Image')
        .select(
          sql<boolean>`(("metadata" -> ${GRACE_PRIOR_INGESTION_KEY}::text) IS NOT NULL OR ${OWNER_BANNED})`.as(
            'unpaid'
          )
        )
        .where('id', '=', imageId)
        .where(
          sql<boolean>`(${REMOVED_BY_MODERATOR} OR ${BANNED_OWNER_BLOCKED}) AND "needsReview" IS DISTINCT FROM ${FLAG_KEPT_THROUGH_BLOCK}`
        )
        .executeTakeFirst();
      if (removed) throw new ModeratorRemovedImageError(imageId, removed.unpaid);
    }
    throw new RemovedImageNotRestorableError(imageId);
  }
  const restored = !updated.keptBlocked;
  if (updated.wasCsam) await releaseSongsOfClearedCovers([imageId]);
  if (updated.ruleBlocked)
    await notifyImageRuleBlocked({
      imageId,
      ownerId: img.userId,
      reason: updated.ruleReason,
      type: img.type,
    });
  if (restored) {
    await dropBlockedImageDeleteQueue(imageId);
  } else await restartBlockedImageDeleteClock(imageId);

  const reviewTags = await reader
    .selectFrom('ImageTagForReview')
    .select('tagId')
    .where('imageId', '=', imageId)
    .execute();
  if (reviewTags.length) {
    await upsertTagsOnImageNew(
      reviewTags.map((t) => ({
        imageId,
        tagId: t.tagId,
        automated: false,
        disabled: true,
        needsReview: false,
      })),
      { withheldFor: { csamReview } }
    );
    await dbWrite.deleteFrom('ImageTagForReview').where('imageId', '=', imageId).execute();
  } else if (restored) {
    await recompute(imageId);
    syncSearchIndex({ entityType: 'image', entityId: imageId, action: 'update' });
  }
  // A plain accept that left the image unflagged is a ruling too. The accept has committed: a failed
  // tag disable is logged, never thrown.
  if (nr === 'minor' && updated.minor === false)
    await disableMinorTagsAfterRuling({
      imageIds: [imageId],
      moderatorId: userId,
      kind: removeMinorFlag ? 'explicit' : 'implicit',
    }).catch((error) =>
      console.error('[acceptImage] minor tag disable failed', { imageId, error })
    );
  if (!restored) syncSearchIndex({ entityType: 'image', entityId: imageId, action: 'delete' });
  // A minor-queue accept rewrites "minor", which no trigger watches.
  if (nr === 'minor') {
    await queueArticlesForCoverImages([imageId]);
    await queueDocumentsForImageMinorChanges({ minorImageIds: [imageId] });
  }
  if (restored) {
    await rerateIfSong(imageId, img.type);
    await rescanIfUnrated(imageId, csamReview);
  }

  // Only a moderator removal is logged as one, so only its undoing is a restore. A scanner block
  // (`AiNotVerified` in the POI queue) has no removal event to pair with.
  if (restored && img.ingestion === 'Blocked' && img.blockedFor === BLOCKED_REASON_MODERATED)
    await trackImageRestore({ imageId, actorUserId: userId, db: reader });

  // A kept row must not log 'review': that is a takedown activity, which licenses retraction.
  await recordModActivity({
    userId,
    entityType: 'image',
    entityId: imageId,
    activity: restored
      ? 'review'
      : updated.ruleBlocked
      ? LIFT_RULE_BLOCKED_ACTIVITY
      : LIFT_KEPT_ACTIVITY,
    // Not under `queue`: a `review` row with `queue: 'minor'` reads as a ruling (`minorRuledSql`).
    details: {
      releasedFrom: releasedFrom ?? null,
      clearedFlag: updated.priorReview === updated.needsReview ? null : updated.priorReview,
    },
  });

  // A row the lift put under its rule Block stays blocked, so its pHash stays on the blocklist.
  await applyAcceptSideEffects(
    updated.ruleBlocked ? { pHash: null, postId: img.postId } : img,
    imageId,
    userId
  );

  // Drops its blocks' deferred effects unfired. Last and best-effort: the image is already restored.
  await dropDeferredBlockEffects(dbWrite, [imageId]).catch((e: Error) =>
    console.error('[accept] deferred block effects not dropped', { imageId, error: e.message })
  );

  // A row the lift put under its rule Block keeps its appeal pending: approving it would lift it again.
  if (
    nr === 'appeal' &&
    !appealApprovalRestoredNothing({ lifted: true, ruleBlocked: updated.ruleBlocked })
  ) {
    const appeal = await closePendingAppeal(imageId, {
      status: 'Approved',
      resolvedBy: userId,
      resolvedAt: new Date(),
    });
    if (!appeal) return undefined;
    const keptForReview = restored && updated.needsReview === RULE_HOLD_REVIEW;
    await runAppealCascade(appeal, imageId, true, undefined, !deferAppealEmail, keptForReview);
    if (keptForReview) await recordAppealKeptForReview(userId, imageId);
    return { ...appeal, keptForReview };
  }
}

/** True when a lift left the image blocked because its owner is deleted (LIFT_WHILE_OWNER_DELETED). */
export async function isKeptForDeletedOwner(imageId: number): Promise<boolean> {
  const row = await dbWrite
    .selectFrom('Image')
    .select('id')
    .where('id', '=', imageId)
    .where(LIFT_KEPT_BLOCKED)
    .where(OWNER_DELETED)
    .executeTakeFirst();
  return !!row;
}

/**
 * True when the image already carries this app's moderation block. A block from anywhere else (an
 * account-deletion grace block, an automated reason) is weaker and reversible, so it does not count.
 */
export async function isModerationBlocked(imageId: number): Promise<boolean> {
  const row = await dbWrite
    .selectFrom('Image')
    .select('id')
    .where('id', '=', imageId)
    .where('ingestion', '=', 'Blocked')
    .where('blockedFor', '=', BLOCKED_REASON_MODERATED)
    .where(sql<boolean>`("metadata" -> ${GRACE_PRIOR_INGESTION_KEY}::text) IS NULL`)
    .executeTakeFirst();
  return !!row;
}

/** `HELD_IMAGE`, read on the primary. */
export async function isHeldImage(imageId: number): Promise<boolean> {
  const row = await dbWrite
    .selectFrom('Image')
    .select(HELD_IMAGE.as('held'))
    .where('id', '=', imageId)
    .executeTakeFirst();
  return !!row?.held;
}

/** A banned owner's image blocked for anything but CSAM, whose report closes unpaid. Read before a
 *  block, which clears the grace breadcrumbs. */
export async function isBannedOwnerBlocked(imageId: number) {
  const row = await dbWrite
    .selectFrom('Image')
    .select(sql<boolean>`${BANNED_OWNER_BLOCKED}`.as('blocked'))
    .where('id', '=', imageId)
    .executeTakeFirst();
  return !!row?.blocked;
}

export async function blockImage({
  imageId,
  userId,
  ip,
  userAgent,
  violationType,
  violationDetails,
  reportIds,
  source = 'moderator.block',
  skipAppealCheck = false,
  skipModeratorRemoved = false,
}: {
  imageId: number;
  userId: number;
  ip?: string;
  userAgent?: string;
  violationType?: string;
  violationDetails?: string;
  /** Reports the caller actions after the block; kept on a held removal so confirming actions them. */
  reportIds?: number[];
  /** The removal path, recorded on a held removal. */
  source?: string;
  /** The actor may confirm re-removals themselves, or this IS the confirmation. */
  skipAppealCheck?: boolean;
  /** A verdict on a report: an image a moderator already removed is not blocked again (no second owner
   *  notice); the result says `alreadyRemoved` and the caller only actions the report. */
  skipModeratorRemoved?: boolean;
}): Promise<{
  held?: HeldRemoval;
  /** `HELD_IMAGE`: the caller leaves its reports open. */
  skipped?: true;
  /** `skipModeratorRemoved` left it as it was. */
  alreadyRemoved?: true;
  /** A banned owner's blocked image: the ban removed it, so closing its report pays no reporter. */
  unpaid?: true;
}> {
  const img = await dbRead
    .selectFrom('Image')
    .select([
      'needsReview',
      pHashText,
      'blockedFor',
      'postId',
      'nsfwLevel',
      'userId',
      thumbnailParentId.as('parentId'),
    ])
    .where('id', '=', imageId)
    .executeTakeFirst();
  if (!img) return {};
  // An image under the review flag goes on to the block below, which decides its reports as before.
  let unpaid = false;
  if (skipModeratorRemoved) {
    const prior = await dbWrite
      .selectFrom('Image')
      .select([
        sql<boolean>`(${KEPT_BY_REMOVE} AND "needsReview" IS DISTINCT FROM ${FLAG_KEPT_THROUGH_BLOCK})`.as(
          'removed'
        ),
        sql<boolean>`${OWNER_BANNED}`.as('ownerBanned'),
        sql<boolean>`${BANNED_OWNER_BLOCKED}`.as('bannedOwnerBlocked'),
      ])
      .where('id', '=', imageId)
      .executeTakeFirst();
    if (prior?.removed) {
      // Removed for another reason: the request still stands, so its copies go.
      if (violationType === 'likenessRequest') await recordLikenessRequest(userId, imageId);
      return { alreadyRemoved: true, ...(prior.ownerBanned && { unpaid: true as const }) };
    }
    unpaid = !!prior?.bannedOwnerBlocked;
  }

  if (!skipAppealCheck) {
    const { held } = await holdRemovals(
      [{ imageId, violationType, violationDetails, reportIds }],
      userId,
      source
    );
    if (held.length) return { held: held[0] };
  }

  const { updated, state } = await dbWrite.transaction().execute(async (tx) => {
    const updated = await tx
      .updateTable('Image')
      .set({
        // The moderator-only review flag survives a block: only its own queue, a filed report or an
        // explicit unblock clears it.
        needsReview: sql<
          string | null
        >`CASE WHEN "needsReview" = ${FLAG_KEPT_THROUGH_BLOCK} THEN "needsReview" END`,
        ingestion: 'Blocked',
        nsfwLevel: NsfwLevel.Blocked,
        blockedFor: sql<string>`CASE WHEN ${CSAM_BLOCKED} THEN "blockedFor" ELSE ${BLOCKED_REASON_MODERATED} END`,
        updatedAt: new Date(),
        // Two things happen to `metadata` on a block, and they compose in one expression:
        //   - the account-deletion breadcrumbs come off, always. `jsonb - key` NULL-propagates, so a
        //     row whose metadata is NULL stays NULL rather than becoming `{}`.
        //   - a moderation rule's keys come off: the removal is the moderator's now, which is what
        //     `REMOVED_BY_MODERATOR` reads.
        //   - remixSource gets its stamp. COALESCE guards the usual metadata=NULL, because `||`
        //     NULL-propagates too and would drop the stamp.
        metadata:
          img.needsReview === 'remixSource'
            ? sql`(COALESCE("metadata", '{}'::jsonb) - ${MINUS_GRACE_KEYS} - 'ruleId' - 'ruleReason') || '{"remixSourceReviewed": true}'::jsonb`
            : sql`"metadata" - ${MINUS_GRACE_KEYS} - 'ruleId' - 'ruleReason'`,
      })
      .where('id', '=', imageId)
      // Already removed with only the review flag left: blocking again would only notify the uploader a
      // second time. Decided here, not off the replica read above.
      .where(NOT_FLAG_ONLY_REMAINING)
      // Decided again in the statement, for a block that landed since the check above.
      .$if(skipModeratorRemoved, (qb) => qb.where(sql<boolean>`NOT ${KEPT_BY_REMOVE}`))
      .returning('id')
      .executeTakeFirst();
    // The takedown's activity row commits with the block, as in the main app's writeModeratorBlock.
    if (updated)
      await insertModActivity(
        { userId, entityType: 'image', entityId: imageId, activity: 'review' },
        tx
      );
    // A statement of its own, after the UPDATE took the row lock: one that waited on a dismissal
    // reads the set-aside row that dismissal committed.
    const state = await tx
      .selectFrom('Image')
      .select([
        // Read here, not off the replica read above, which may not have the scan's hash yet.
        pHashText,
        HELD_IMAGE.as('held'),
        CSAM_BLOCKED.as('removedForCsam'),
        sql<boolean>`"needsReview" = ${FLAG_KEPT_THROUGH_BLOCK}`.as('underReview'),
      ])
      .where('id', '=', imageId)
      .executeTakeFirst();
    // A re-block of an image already removed under the flag defers its reports, not a notice.
    if (state?.held && !state.removedForCsam)
      await tx
        .insertInto('ImageDeferredBlockEffect')
        .values({
          imageId,
          violationType: violationType ?? null,
          notifyOwner: !!updated,
          reportIds: reportIds ?? [],
          blockedBy: userId,
        })
        .onConflict((oc) =>
          oc.column('imageId').doUpdateSet({
            notifyOwner: sql<boolean>`"ImageDeferredBlockEffect"."notifyOwner" OR excluded."notifyOwner"`,
            reportIds: sql<
              number[]
            >`ARRAY(SELECT DISTINCT unnest("ImageDeferredBlockEffect"."reportIds" || excluded."reportIds"))`,
          })
        )
        .execute();
    return { updated: !!updated, state };
  });
  const blockRow = { ...img, pHash: state?.pHash ?? null };
  if (!updated) {
    // Already removed: the request still stands, so its copies go (applyBlockSideEffects marks a
    // fresh block).
    if (violationType === 'likenessRequest') await recordLikenessRequest(userId, imageId);
    // Removed for CSAM already: a re-block repeats only its CSAM entry, which is how a moderator
    // retries one that failed (CSAM_BLOCKLIST_RETRY). A failure again throws as on a first block.
    // A TOS entry is best-effort, with no retry to honour.
    if (state?.removedForCsam)
      await writeBlockBlocklistEntry(blockRow, { imageId, actorUserId: userId, csam: true }).catch(
        (e: unknown) => {
          if (e instanceof CsamBlocklistWriteError) e.skipped = true;
          throw e;
        }
      );
    // From the reports queue an image under the review flag, even dismissed, keeps its reports open.
    if (state?.held || (skipModeratorRemoved && state?.underReview)) return { skipped: true };
    return skipModeratorRemoved ? { alreadyRemoved: true } : {};
  }
  const blocked = state!;
  await keepPendingAppealFlag(imageId);
  await invalidateThumbnails(imageId, [img.parentId]);
  await bustProfilePictures({ imageIds: [imageId] });

  syncSearchIndex({ entityType: 'image', entityId: imageId, action: 'delete' });

  // The pre-block row (read above, before the update), with the hash read under the block.
  await applyBlockSideEffects(blockRow, {
    imageId,
    actorUserId: userId,
    ip,
    userAgent,
    violationType,
    violationDetails,
    heldImage: blocked.held,
    underReview: blocked.underReview,
    removedForCsam: blocked.removedForCsam,
  }).catch((e: unknown) => {
    if (e instanceof CsamBlocklistWriteError && blocked.held) e.skipped = true;
    throw e;
  });
  if (blocked.held) return { skipped: true };
  return unpaid ? { unpaid: true } : {};
}

export type DismissResult = { ok: true } | { ok: false; reason: 'changed' | 'unavailable' };

/**
 * Takes an image out of the PoI review queue, which publishes it (`needsReview` is what held it),
 * unless a rule's Hold still holds it: then it goes back under that Hold's review, as in every lift;
 * or a rule now set to Block covers it: then it takes that Block (`keptBlocked`).
 * Unlike an accept, its `poi` flag stays set and its review tags stay enabled, so it stays hidden from
 * users with PoI content off and keeps the scan's confidence. A rescan that flags it again puts it back. `version` is the
 * `imageVersion` the moderator was shown; an image written since, or no longer in this queue, is
 * 'changed'.
 */
export async function dismissFromPoiQueue({
  imageId,
  version,
  userId,
  csamReview,
}: {
  imageId: number;
  version: string;
  userId: number;
  csamReview: boolean;
}): Promise<{ ok: true; keptBlocked: boolean } | { ok: false; reason: 'changed' }> {
  // A row under a rule now set to Block takes that Block, as every lift does (`RULE_BLOCK_APPLIED`).
  const dismissed = await dbWrite
    .updateTable('Image')
    .set({
      needsReview: unlessRuleBlock(ruleBlockNeedsReview(false), reviewKeptWhenLifted),
      // The ELSE arm types the CASE as the column's own.
      ingestion: unlessRuleBlock(
        sql<'Blocked' | 'Scanned'>`${RULE_BLOCK_STATE.ingestion}`,
        sql<'Blocked' | 'Scanned'>`ingestion`
      ),
      nsfwLevel: unlessRuleBlock(
        sql<number>`${RULE_BLOCK_STATE.nsfwLevel}::int`,
        sql<number>`"nsfwLevel"`
      ),
      blockedFor: unlessRuleBlock(
        sql<string | null>`${RULE_BLOCK_STATE.blockedFor}::text`,
        sql<string | null>`"blockedFor"`
      ),
    })
    .where('id', '=', imageId)
    .where('needsReview', '=', 'poi')
    .where('ingestion', '=', 'Scanned')
    .where(imageVersion('Image'), '=', version)
    .where(notWithheldTarget(csamReview))
    .returning([
      'postId',
      'userId',
      sql<string>`type::text`.as('type'),
      sql<boolean>`(ingestion::text = ${RULE_BLOCK_STATE.ingestion})`.as('keptBlocked'),
      sql<string | null>`"metadata"->>'ruleReason'`.as('ruleReason'),
    ])
    .executeTakeFirst();
  if (!dismissed) return { ok: false, reason: 'changed' };
  // Scanned before the write, so a Blocked row here is one the rule Block took.
  if (dismissed.keptBlocked) {
    await restartBlockedImageDeleteClock(imageId);
    await notifyImageRuleBlocked({
      imageId,
      ownerId: dismissed.userId,
      reason: dismissed.ruleReason,
      type: dismissed.type,
    });
  }

  await recordModActivity({
    userId,
    entityType: 'image',
    entityId: imageId,
    activity: 'poiQueueDismiss',
  });
  syncSearchIndex({
    entityType: 'image',
    entityId: imageId,
    action: dismissed.keptBlocked ? 'delete' : 'update',
  });
  await applyVisibilitySideEffects(imageId, dismissed.postId).catch((e: Error) =>
    console.error('[poi dismiss] visibility side effects failed', { imageId, error: e.message })
  );
  return { ok: true, keptBlocked: dismissed.keptBlocked };
}

/**
 * Takes a removed image out of the CSAM review queue as dismissed, leaving the image itself as it is:
 * flag and block untouched. What its block put off then runs (`fireDeferredBlockEffects`). `version` is the `imageVersion` the moderator was shown; an
 * image written since (reported again, say) is 'changed', as is one no longer removed and flagged or
 * already dismissed.
 */
export async function dismissFromCsamQueue({
  imageId,
  version,
  userId,
}: {
  imageId: number;
  version: string;
  userId: number;
}): Promise<DismissResult> {
  let claimed: DeferredBlockEffect[] = [];
  const result = await dbWrite.transaction().execute(async (tx) => {
    const state = await setAsideState(tx);
    if (!state.writable) return { ok: false, reason: 'unavailable' } as const;
    const image = await tx
      .selectFrom('Image as i')
      .select('i.userId')
      .where('i.id', '=', imageId)
      .where('i.needsReview', '=', FLAG_KEPT_THROUGH_BLOCK)
      .where('i.ingestion', '=', 'Blocked')
      .where(imageVersion('i'), '=', version)
      .forUpdate()
      .executeTakeFirst();
    if (!image) return { ok: false, reason: 'changed' } as const;
    const dismissed = await insertDismissals(tx, [{ imageId, userId: image.userId }], userId);
    claimed = dismissed.claimed;
    return dismissed.count === 1
      ? ({ ok: true } as const)
      : ({ ok: false, reason: 'changed' } as const);
  });
  if (result.ok) {
    await fireDeferredBlockEffects(claimed, { moderatorId: userId });
    await releaseSongsOfClearedCovers([imageId]);
  }
  return result;
}

export type DismissUserResult =
  | { ok: true; dismissed: number; remaining: number }
  | { ok: false; reason: 'changed' | 'unavailable' | 'capture' };

class QueueChanged extends Error {}

/**
 * `dismissFromCsamQueue` for every one of one user's removed, flagged images not already dismissed,
 * in one transaction. `expectedCount` and `version` (`imagesVersion` of those images) are what the
 * moderator was shown; anything else rolls back, so nothing is dismissed that was not shown as it is
 * now. `remaining` is what still needs a verdict.
 */
export async function dismissUserFromCsamQueue({
  userId,
  expectedCount,
  version,
  moderatorId,
}: {
  userId: number;
  expectedCount: number;
  version: string;
  moderatorId: number;
}): Promise<DismissUserResult> {
  // Captures belong to no one; each is dismissed on its own, from its image.
  if (isFeedbackCaptureOwner(userId)) return { ok: false, reason: 'capture' };
  let claimed: DeferredBlockEffect[] = [];
  let dismissedIds: number[] = [];
  try {
    const result = await dbWrite.transaction().execute(async (tx) => {
      const state = await setAsideState(tx);
      if (!state.writable) return { ok: false, reason: 'unavailable' } as const;
      const live = removedNotDismissed(tx, state).where('i.userId', '=', userId);
      const images = await live.select('i.id').orderBy('i.id').forUpdate().execute();
      if (images.length !== expectedCount) throw new QueueChanged();
      // Under the row locks just taken, so no write lands between this and the inserts.
      const shown = await live.select(imagesVersion('i').as('version')).executeTakeFirst();
      if (shown?.version !== version) throw new QueueChanged();
      const rows = images.map(({ id }) => ({ imageId: id, userId }));
      const dismissed = await insertDismissals(tx, rows, moderatorId);
      if (dismissed.count !== rows.length) throw new QueueChanged();
      claimed = dismissed.claimed;
      dismissedIds = rows.map((r) => r.imageId);
      const { remaining } = await tx
        .selectFrom('Image as i')
        .select(sql<number>`count(*)::int`.as('remaining'))
        .where('i.userId', '=', userId)
        .where('i.needsReview', '=', FLAG_KEPT_THROUGH_BLOCK)
        .where(sql<boolean>`not ${setAsideCounts('i', state)}`)
        .executeTakeFirstOrThrow();
      return { ok: true, dismissed: rows.length, remaining: Number(remaining) } as const;
    });
    await fireDeferredBlockEffects(claimed, { moderatorId });
    await releaseSongsOfClearedCovers(dismissedIds);
    return result;
  } catch (e) {
    if (e instanceof QueueChanged) return { ok: false, reason: 'changed' };
    throw e;
  }
}

/** Writes a Dismissed row and its log entry for each image without a row, and claims those images'
 *  deferred block effects. Returns how many rows it wrote. */
async function insertDismissals(
  tx: Transaction<DB>,
  rows: { imageId: number; userId: number }[],
  moderatorId: number
): Promise<{ count: number; claimed: DeferredBlockEffect[] }> {
  if (!rows.length) return { count: 0, claimed: [] };
  const inserted = await tx
    .insertInto('CsamQueueSetAside')
    .values(
      rows.map((r) => ({
        ...r,
        outcome: 'Dismissed' as const,
        moderatorId,
        createdAt: sql<Date>`now() AT TIME ZONE 'UTC'`,
      }))
    )
    .onConflict((oc) => oc.column('imageId').doNothing())
    .returning('imageId')
    .execute();
  // Never one of the main app's MODERATOR_TAKEDOWN_ACTIVITIES, which license destroying the image.
  await insertModActivityBatch(tx, {
    userId: moderatorId,
    entityType: 'image',
    entityIds: inserted.map((r) => r.imageId),
    activity: 'dismissFromCsamQueue',
  });
  const claimed = await claimDeferredBlockEffects(
    tx,
    inserted.map((r) => r.imageId)
  );
  return { count: inserted.length, claimed };
}

/**
 * The appeals queue reads `needsReview = 'appeal'` and the blocked-image purge spares only flagged
 * rows, so a block must leave the flag on while the appeal is Pending. A separate statement, not a
 * CASE in the block's own SET: that one re-checks under the row lock with its start-of-statement
 * snapshot, so it misses an appeal committed while it waited.
 */
async function keepPendingAppealFlag(imageId: number) {
  await keepPendingAppealFlags(dbWrite, [imageId]);
}

/** `keepPendingAppealFlag` for a close that takes the review flag off. */
export async function keepPendingAppealFlags(db: Kysely<DB>, imageIds: readonly number[]) {
  if (!imageIds.length) return;
  await db
    .updateTable('Image')
    .set({ needsReview: 'appeal' })
    .where('id', 'in', [...imageIds])
    .where('needsReview', 'is distinct from', FLAG_KEPT_THROUGH_BLOCK)
    // A row holding a CSAM block never takes the appeal flag (main app: keepPendingAppealFlags).
    .where(sql<boolean>`NOT ${CSAM_BLOCKED}`)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('Appeal')
          .select('Appeal.id')
          .where('Appeal.entityType', '=', 'Image')
          .whereRef('Appeal.entityId', '=', 'Image.id')
          .where('Appeal.status', '=', 'Pending')
      )
    )
    .execute();
}

export type AppealDecision = 'Approved' | 'Rejected';

export const APPEAL_RESTORE_REFUSED =
  'This image is removed, and approving its appeal cannot put it back. The appeal is still pending: reject it, or restore the image explicitly.';

export const APPEAL_RULE_BLOCKED =
  "This image is blocked by a scan rule set to Block, so approving its appeal applied that block instead of restoring the image. The appeal is still pending. Approving it again lifts that block: the image shows again, or first goes to the rule's review.";

/** An approval refused because the image is `HELD_IMAGE`: the appeal stays Pending. `refusal` is the
 *  moderator's copy. */
export class AppealRestoreRefusedError extends Error {
  readonly refusal: string = APPEAL_RESTORE_REFUSED;
  constructor(readonly imageId: number) {
    super(`Image ${imageId} is removed, and approving its appeal cannot put it back`);
  }
}

/** An approval whose lift applied the image's rule Block instead: the appeal stays Pending. */
export class AppealRuleBlockedError extends AppealRestoreRefusedError {
  override readonly refusal = APPEAL_RULE_BLOCKED;
  constructor(imageId: number, readonly appealId: number, readonly ruleId: string | null) {
    super(imageId);
  }
}

/** Puts an approval that restored nothing back to Pending, unresolved. Logs a failed revert, which
 *  leaves the appeal Approved. */
function reopenApprovedAppeal(appealId: number, imageId: number) {
  return dbWrite
    .updateTable('Appeal')
    .set({ status: 'Pending', resolvedBy: null, resolvedAt: null })
    .where('id', '=', appealId)
    .where('status', '=', 'Approved')
    .execute()
    .then(
      () => undefined,
      (e: Error) =>
        console.error('[resolveImageAppeal] revert to Pending failed', {
          appealId,
          imageId,
          error: e.message,
        })
    );
}

/**
 * Closes the image's pending appeal and returns it, or nothing when another resolution closed it
 * first. Closing and reading must stay one statement, or concurrent resolutions both refund the fee.
 */
function closePendingAppeal(
  imageId: number,
  decision: {
    status: AppealDecision;
    resolvedBy: number;
    resolvedAt: Date;
    resolvedMessage?: string | null;
    resolvedReason?: string;
    internalNotes?: string;
  }
) {
  return (
    dbWrite
      .updateTable('Appeal')
      .set(decision)
      .where('entityType', '=', 'Image')
      .where('entityId', '=', imageId)
      .where('status', '=', 'Pending')
      // Removed-content appeals are decided on /images/removed-appeals, not here.
      .where('entityRemovedAt', 'is', null)
      // An approval never closes over a `HELD_IMAGE`; the restore below re-checks it.
      .$if(decision.status === 'Approved', (qb) =>
        qb.where(
          sql<boolean>`NOT EXISTS (SELECT 1 FROM "Image" WHERE "id" = ${imageId} AND ${HELD_IMAGE})`
        )
      )
      .returning(['id', 'userId', 'buzzTransactionId'])
      .executeTakeFirst()
  );
}

export type ClosedAppeal = NonNullable<Awaited<ReturnType<typeof closePendingAppeal>>>;
/** An appeal an image moderation closed; `keptForReview` when its approval left the image under a rule's review. */
export type ImageAppealOutcome = ClosedAppeal & { keptForReview?: boolean };

/** Logs, beside the approval, that the image goes back under its rule's review. */
async function recordAppealKeptForReview(userId: number, imageId: number): Promise<void> {
  await recordModActivity({
    userId,
    entityType: 'image',
    entityId: imageId,
    activity: APPEAL_KEPT_FOR_REVIEW_ACTIVITY,
  });
}

async function runAppealCascade(
  appeal: ClosedAppeal,
  imageId: number,
  approved: boolean,
  resolvedMessage?: string,
  sendEmail = true,
  keptForReview = false
): Promise<void> {
  if (approved)
    await refundAppealFee({
      id: appeal.id,
      buzzTransactionId: appeal.buzzTransactionId,
      entityType: 'Image',
      entityId: imageId,
    });
  await notifyAppealResolved({
    appeal,
    entityId: imageId,
    status: approved ? 'Approved' : 'Rejected',
    resolvedMessage,
    ...(keptForReview && { details: { keptForReview: true } }),
  });
  if (sendEmail) {
    const appellant = await dbRead
      .selectFrom('User')
      .select(['email', 'username'])
      .where('id', '=', appeal.userId)
      .executeTakeFirst();
    if (appellant?.email)
      await emailAppealResolution({
        to: appellant.email,
        username: appellant.username ?? 'User',
        approved,
        imageIds: [imageId],
        keptForReviewIds: keptForReview ? [imageId] : [],
        userId: appeal.userId,
      });
  }
}

/** Pairs each image with the appeal its resolution closed, dropping images whose appeal it did not. */
export function closedAppellants(
  imageIds: number[],
  closed: (ImageAppealOutcome | undefined)[]
): { userId: number; imageId: number; keptForReview?: boolean }[] {
  return imageIds.flatMap((imageId, i) => {
    const appeal = closed[i];
    return appeal
      ? [{ userId: appeal.userId, imageId, ...(appeal.keptForReview && { keptForReview: true }) }]
      : [];
  });
}

export async function sendBulkAppealEmails(
  appellants: { userId: number; imageId: number; keptForReview?: boolean }[],
  approved: boolean
): Promise<void> {
  if (!appellants.length) return;
  const byUser = new Map<number, number[]>();
  const kept = new Set<number>();
  for (const { userId, imageId, keptForReview } of appellants) {
    const list = byUser.get(userId) ?? [];
    list.push(imageId);
    byUser.set(userId, list);
    if (keptForReview) kept.add(imageId);
  }
  const users = await dbRead
    .selectFrom('User')
    .select(['id', 'email', 'username'])
    .where('id', 'in', [...byUser.keys()])
    .execute();
  const userMap = new Map(users.map((u) => [u.id, u]));
  for (const [userId, imageIds] of byUser) {
    const u = userMap.get(userId);
    if (u?.email)
      await emailAppealResolution({
        to: u.email,
        username: u.username ?? 'User',
        approved,
        imageIds,
        keptForReviewIds: imageIds.filter((id) => kept.has(id)),
        userId,
      });
  }
}

export async function resolveImageAppeal({
  imageId,
  status,
  resolvedMessage,
  resolvedReason,
  internalNotes,
  userId,
  deferAppealEmail = false,
  csamReview,
}: {
  imageId: number;
  status: AppealDecision;
  resolvedMessage?: string;
  resolvedReason: string;
  internalNotes?: string;
  userId: number;
  deferAppealEmail?: boolean;
  /** The moderator's CSAM grant: an approval leaves an image withheld from them as it is. */
  csamReview: boolean;
}): Promise<ImageAppealOutcome | undefined> {
  const approved = status === 'Approved';

  const appeal = await closePendingAppeal(imageId, {
    status,
    resolvedBy: userId,
    resolvedMessage: resolvedMessage ?? null,
    resolvedReason,
    ...(internalNotes ? { internalNotes } : {}),
    resolvedAt: new Date(),
  });
  if (!appeal && approved && (await isHeldImage(imageId)))
    throw new AppealRestoreRefusedError(imageId);
  if (!appeal) {
    // Another resolution decided it, so this verdict must not reach the image. Only the queue flag is
    // cleared: an image flagged for appeal with no pending appeal would otherwise never leave the queue.
    await dbWrite
      .updateTable('Image')
      .set({ needsReview: null })
      .where('id', '=', imageId)
      .where('needsReview', '=', 'appeal')
      .execute();
    return undefined;
  }

  const img = await dbRead
    .selectFrom('Image')
    .select(['postId', pHashText])
    .where('id', '=', imageId)
    .executeTakeFirst();

  let restored = false;
  let written = false;
  let ruleBlocked = false;
  let restoredNothing = false;
  let ruleId: string | null = null;
  let keptForReview = false;
  // An appeal verdict never reaches an image under the moderator-only review flag; that flag's own
  // queue decides it.
  if (status === 'Approved') {
    const row = await dbWrite
      .updateTable('Image')
      // On a row an account deletion blocked, the approval settles the appeal but not a review the
      // deletion recorded, which comes back.
      .set({
        needsReview: APPEAL_LIFTED_NEEDS_REVIEW,
        blockedFor: liftedBlockedFor(RULE_BLOCK_APPLIED_ON_APPEAL),
        nsfwLevel: liftedNsfwLevel(RULE_BLOCK_APPLIED_ON_APPEAL),
        nsfwLevelLocked: liftedNsfwLevelLocked(RULE_BLOCK_APPLIED_ON_APPEAL),
        ingestion: liftedIngestion(RULE_BLOCK_APPLIED_ON_APPEAL),
        metadata: liftedMetadata(
          withoutGraceMarkers(APPEAL_WITHOUT_RULE_KEYS),
          appealReviewKept,
          RULE_BLOCK_APPLIED_ON_APPEAL
        ),
      })
      .where('id', '=', imageId)
      .where('needsReview', 'is distinct from', FLAG_KEPT_THROUGH_BLOCK)
      .where(sql<boolean>`NOT ${CSAM_BLOCKED}`)
      .where(notWithheldTarget(csamReview))
      .returning([
        'needsReview',
        'userId',
        sql<string>`type::text`.as('type'),
        LIFT_KEPT_BLOCKED.as('keptBlocked'),
        LIFT_APPLIED_RULE_BLOCK.as('ruleBlocked'),
        sql<string | null>`"metadata"->>'ruleReason'`.as('ruleReason'),
        sql<string | null>`"metadata"->>'ruleId'`.as('ruleId'),
      ])
      .executeTakeFirst();
    written = !!row;
    ruleId = row?.ruleId ?? null;
    ruleBlocked = !!row?.ruleBlocked;
    restoredNothing = appealApprovalRestoredNothing({ lifted: written, ruleBlocked });
    // Back to Pending before anything below can fail, so no approval stands for an image not restored.
    if (restoredNothing) await reopenApprovedAppeal(appeal.id, imageId);
    if (ruleBlocked && row)
      await notifyImageRuleBlocked({
        imageId,
        ownerId: row.userId,
        reason: row.ruleReason,
        type: row.type,
      });
    restored = written && !row?.keptBlocked;
    keptForReview = restored && row?.needsReview === RULE_HOLD_REVIEW;
    if (written && !restored) await restartBlockedImageDeleteClock(imageId);
    if (restored) {
      await dropBlockedImageDeleteQueue(imageId);
      await recompute(imageId);
      await rerateIfSong(imageId, row?.type ?? null);
      await rescanIfUnrated(imageId, csamReview);
    }
    syncSearchIndex({
      entityType: 'image',
      entityId: imageId,
      action: restored ? 'update' : 'delete',
    });
    if (restored) await trackImageRestore({ imageId, actorUserId: userId });
  } else {
    await dbWrite
      .updateTable('Image')
      .set({ needsReview: null })
      .where('id', '=', imageId)
      .where('needsReview', 'is distinct from', FLAG_KEPT_THROUGH_BLOCK)
      .execute();
    syncSearchIndex({ entityType: 'image', entityId: imageId, action: 'delete' });
  }

  // Restored nothing: the appeal is Pending again, with no refund and no notice.
  if (restoredNothing) {
    if (ruleBlocked) {
      await applyVisibilitySideEffects(imageId, img?.postId ?? null).catch((e: Error) =>
        console.error('[resolveImageAppeal] visibility effects failed', {
          imageId,
          error: e.message,
        })
      );
      // A later approval of the reopened appeal lifts the Block, so this one is traceable.
      await recordModActivity({
        userId,
        entityType: 'image',
        entityId: imageId,
        activity: APPEAL_REOPENED_RULE_BLOCKED_ACTIVITY,
      });
      throw new AppealRuleBlockedError(imageId, appeal.id, ruleId);
    }
    throw new AppealRestoreRefusedError(imageId);
  }

  const postId = img?.postId ?? null;
  // An approval takes the pHash off the blocklist even while the owner is deleted: an account restore
  // brings the image back but never revisits the blocklist.
  if (approved)
    await applyAcceptSideEffects({ pHash: img?.pHash ?? null, postId }, imageId, userId);
  else await applyVisibilitySideEffects(imageId, postId);

  await runAppealCascade(
    appeal,
    imageId,
    approved,
    resolvedMessage,
    !deferAppealEmail,
    keptForReview
  );

  await recordModActivity({
    userId,
    entityType: 'image',
    entityId: imageId,
    activity: 'resolveAppeal',
  });
  if (keptForReview) await recordAppealKeptForReview(userId, imageId);
  return { ...appeal, keptForReview };
}
