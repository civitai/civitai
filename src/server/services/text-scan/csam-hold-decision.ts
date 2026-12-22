import { Prisma } from '@prisma/client';
import { ownerReportedText } from '@civitai/shared/held-url';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import type { Tracker } from '~/server/clickhouse/client';
import { BanReasonCode, SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { lockCsamHold } from '~/server/services/text-scan/actions/csam-hold';
import { dataForModelsCache } from '~/server/redis/caches';
import type { ArticleMetadata } from '~/server/schema/article.schema';
import { lockAccessTokens, revokeActiveAccessTokens } from '~/server/services/access-token.service';
import { unpublishArticleById } from '~/server/services/article.service';
import { TRACK_LYRICS_ENTITY_TYPE } from '~/server/services/audio-scan/track-lyrics';
import { holdSongForCsam, releaseSongCsamHold } from '~/server/services/csam-image-review';
import { violationMetadata } from '~/server/services/text-scan/public-content';
import { deleteChatMessage } from '~/server/services/chat.service';
import {
  blockServiceDealReviewText,
  requeueBlockedServiceDealReviewText,
} from '~/server/services/service-deal-review-moderation.adapter';
import { requeueBlockedServiceOffering } from '~/server/services/service-offering-moderation.adapter';
import type { ServiceDealReviewTextType } from '~/server/services/text-scan/profiles/service-deal-review.profile';
import { bulkSetCommentV3TosViolation } from '~/server/services/commentv3/moderation.service';
import {
  CSAM_HOLD_POST_UNPUBLISH_REASON,
  MATURE_UNDERAGE_REASON,
} from '~/server/services/cdn-access.service';
import { unpublishModelById } from '~/server/services/model.service';
import { trackModActivity } from '~/server/services/moderator.service';
import { takeDownPost } from '~/server/services/post.service';
import { clearPostTakedown, holdTakedownKey } from '@civitai/db-queries/post-takedown';
import { kyselyOver } from '~/server/db/prisma-kysely';
import { createStrike } from '~/server/services/strike.service';
import { archiveUserProfile } from '~/server/services/csam.service-new';
import { PROFILE_CLEAR_FIELDS } from '~/server/schema/moderator/user';
import { clearUserProfileFields, toggleBan } from '~/server/services/user.service';
import { throwBadRequestError, throwConflictError } from '~/server/utils/errorHandling';
import type { EntityType } from '~/shared/utils/prisma/enums';
import {
  ArticleStatus,
  ReportStatus,
  ServiceOfferingIngestionStatus,
  StrikeReason,
} from '~/shared/utils/prisma/enums';

const EVERY_UNACTIONED_STATUS = Object.values(ReportStatus).filter(
  (status) => status !== ReportStatus.Actioned
);

/** What a moderator can do with a pending csam hold. `dismiss` is "do nothing". */
export const CSAM_HOLD_DECISIONS = [
  'dismiss',
  'remove',
  'remove_strike',
  'remove_ban',
  'remove_ban_report',
] as const;
export type CsamHoldDecision = (typeof CSAM_HOLD_DECISIONS)[number];

/**
 * The reportable category a moderator picks when confirming a csam hold, or `none`. Any category means a
 * CSAM report is filed in the existing report form; `none` files none.
 */
export const CSAM_REPORT_CHOICES = [
  'enticement',
  'trafficking',
  'identifiable_child',
  'imagery',
  'none',
] as const;
export type CsamReportChoice = (typeof CSAM_REPORT_CHOICES)[number];

const PLAN: Record<CsamHoldDecision, { remove: boolean; strike: boolean; ban: boolean }> = {
  dismiss: { remove: false, strike: false, ban: false },
  remove: { remove: true, strike: false, ban: false },
  remove_strike: { remove: true, strike: true, ban: false },
  remove_ban: { remove: true, strike: false, ban: true },
  // The NCMEC report is filed by a person in the existing CSAM report form; this only removes and bans.
  remove_ban_report: { remove: true, strike: false, ban: true },
};

/**
 * Every csam hold type has a removal that keeps the content: a flag, a field clear, an unpublish or a
 * soft delete.
 */
const REMOVABLE_ENTITY_TYPES = [
  'ChatMessage',
  'CommentV3',
  'UserProfile',
  'Post',
  'Model',
  'Article',
  TRACK_LYRICS_ENTITY_TYPE,
  'ServiceOffering',
  'PostText',
  'ServiceDealReview',
  'ServiceDealReviewReply',
] as const;
const isRemovable = (type: string): type is (typeof REMOVABLE_ENTITY_TYPES)[number] =>
  (REMOVABLE_ENTITY_TYPES as readonly string[]).includes(type);

// Shown to the author in the strike notice.
const STRIKE_DESCRIPTION = 'Content you posted violated our Terms of Service.';
const STRIKE_POINTS = 1;
const POST_UNPUBLISH_REASON = CSAM_HOLD_POST_UNPUBLISH_REASON;
const MODEL_UNPUBLISH_REASON = MATURE_UNDERAGE_REASON;
const ARTICLE_UNPUBLISH_REASON = 'csam-text-hold';

/** The moderator-app grants a decision needs beyond `csam.report.file`: the ones the ban and strike actions carry elsewhere. */
export const CSAM_HOLD_DECISION_GRANTS: Partial<
  Record<CsamHoldDecision, 'user.ban' | 'user.strike'>
> = {
  remove_strike: 'user.strike',
  remove_ban: 'user.ban',
  remove_ban_report: 'user.ban',
};

type DecideArgs = {
  holdId: number;
  /** The text hash the moderator reviewed; a rescan may have replaced the held text since. */
  textHash: string;
  decision: CsamHoldDecision;
  /**
   * Refused with `dismiss`. Missing on a confirm decided with another hold (a batch never carries one)
   * or sent by an older moderator app: decided with no choice.
   */
  reportChoice?: CsamReportChoice;
  note?: string;
  actor: { id: number; ip?: string };
  tracker: Tracker;
  /** Decided along with another hold of the author, without the moderator opening this one. */
  batched?: boolean;
};

/** The label-store reason of a batched decision, so training can tell it from a reviewed one. */
export const CSAM_HOLD_BATCH_REASON = 'batch_apply';

export const STALE_HOLD_MESSAGE =
  'This hold changed after you opened it (the author edited the content). Reload to review the new text.';

type HeldRow = {
  id: number;
  status: string;
  entityType: string;
  entityId: number;
  userId: number | null;
  text: string;
  meta: Prisma.JsonValue;
};

async function removeContent(hold: HeldRow, { actor, tracker, holdId }: DecideArgs) {
  const { entityType, entityId } = hold;
  switch (entityType) {
    case 'CommentV3':
      // Dismissed reports included on purpose; the default would skip them.
      await bulkSetCommentV3TosViolation({
        ids: [entityId],
        actor,
        fromStatuses: EVERY_UNACTIONED_STATUS,
      });
      return;
    case 'UserProfile':
      await clearUserProfileFields({
        userId: entityId,
        fields: [...PROFILE_CLEAR_FIELDS],
        actorId: actor.id,
        archive: archiveUserProfile,
        alwaysArchive: true,
      });
      return;
    case 'ChatMessage': {
      // The hold judged the sender's recent window, not one message. A soft delete: rows and content are kept.
      const window = (hold.meta as { messageIds?: unknown } | null)?.messageIds;
      const ids = Array.isArray(window) && window.length ? (window as number[]) : [entityId];
      for (const messageId of new Set([entityId, ...ids]))
        await deleteChatMessage({
          messageId,
          actorId: actor.id,
          isModerator: true,
          audit: (event) => tracker.chatAudit(event),
        });
      return;
    }
    case 'PostText':
      // Kept, not deleted: the decision's own update holds it from every reader.
      return;
    case 'Post':
      // Unpublish, not delete: the post and its images stay.
      await takeDownPost({
        postId: entityId,
        key: holdTakedownKey(holdId),
        kind: 'rules',
        moderatorId: actor.id,
        reason: POST_UNPUBLISH_REASON,
      });
      return;
    case TRACK_LYRICS_ENTITY_TYPE: {
      // A song is an image in a post: unpublished with its post, as a Post hold is.
      // primary: guards the unpublish write below
      const song = await dbWrite.image.findUnique({
        where: { id: entityId },
        select: { postId: true },
      });
      if (!song?.postId) return;
      await takeDownPost({
        postId: song.postId,
        key: holdTakedownKey(holdId),
        kind: 'rules',
        moderatorId: actor.id,
        reason: POST_UNPUBLISH_REASON,
      });
      return;
    }
    case 'Model': {
      const model = await dbWrite.model.findUnique({
        where: { id: entityId },
        select: { nsfw: true },
      });
      if (!model) return;
      await unpublishModelById({
        id: entityId,
        reason: MODEL_UNPUBLISH_REASON,
        userId: actor.id,
        isModerator: true,
      });
      await tracker.modelEvent({ type: 'Unpublish', modelId: entityId, nsfw: model.nsfw });
      await dataForModelsCache.refresh(entityId);
      return;
    }
    case 'Article': {
      // The advisory lock is the one an ingestion recompute holds, so this status check and write
      // cannot interleave with its publish. A Published article is never flipped by a recompute.
      const published = await dbWrite.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${entityId})`;
        // Share links end with the hold, under the lock a link being created takes.
        await lockAccessTokens(tx, entityId);
        const article = await tx.article.findUnique({
          where: { id: entityId },
          select: { status: true, scheduledAt: true, metadata: true },
        });
        if (!article || article.status === ArticleStatus.UnpublishedViolation) return null;
        await revokeActiveAccessTokens('Article', entityId, tx);
        const metadata = violationMetadata(
          article,
          (article.metadata as ArticleMetadata | null) || {}
        );
        if (article.status === ArticleStatus.Published) return { metadata };
        // unpublishArticleById refuses anything not Published. The violation status is what stops
        // ingestion, the scheduler or the owner from publishing it later; it is not in search now.
        await tx.article.updateMany({
          where: { id: entityId, status: article.status },
          data: {
            status: ArticleStatus.UnpublishedViolation,
            metadata: {
              ...metadata,
              unpublishedReason: ARTICLE_UNPUBLISH_REASON,
              unpublishedAt: new Date().toISOString(),
              unpublishedBy: actor.id,
            },
          },
        });
        return null;
      });
      if (!published) return;
      const { metadata } = published;
      await unpublishArticleById({
        id: entityId,
        reason: ARTICLE_UNPUBLISH_REASON,
        metadata,
        userId: actor.id,
        isModerator: true,
        systemTakedown: true,
      });
      await tracker.article({ type: 'Unpublish', articleId: entityId, nsfw: false });
      return;
    }
    case 'ServiceOffering':
      // Hidden, not deleted: the offering and its text stay for the record.
      await dbWrite.serviceOffering.updateMany({
        where: { id: entityId, ingestion: { not: ServiceOfferingIngestionStatus.Blocked } },
        data: { ingestion: ServiceOfferingIngestionStatus.Blocked },
      });
      return;
    case 'ServiceDealReview':
    case 'ServiceDealReviewReply':
      await blockServiceDealReviewText(entityType, entityId);
      return;
  }
}

async function banAuthor(hold: HeldRow, { actor, tracker, holdId }: DecideArgs) {
  const userId = hold.userId as number;
  const author = await dbWrite.user.findUnique({
    where: { id: userId },
    select: { bannedAt: true },
  });
  // `toggleBan` flips the state, so an already banned author is left alone rather than unbanned.
  if (author?.bannedAt) return;
  await toggleBan({
    id: userId,
    reasonCode: BanReasonCode.SexualMinor,
    detailsInternal: `csam text hold #${holdId}`,
    userId: actor.id,
    isModerator: true,
    alwaysArchiveProfile: true,
  });
  await tracker.userActivity({ type: 'Banned', targetUserId: userId });
}

async function strikeAuthor(hold: HeldRow, { actor, holdId }: DecideArgs) {
  await createStrike({
    userId: hold.userId as number,
    // A moderator's call is never rate limited; the other reasons are limited to one a day.
    reason: StrikeReason.ManualModAction,
    points: STRIKE_POINTS,
    description: STRIKE_DESCRIPTION,
    internalNotes: `csam text hold #${holdId}`,
    // Every other csam hold type is an `EntityType`; a song's lyrics belong to its image.
    entityType: (hold.entityType === TRACK_LYRICS_ENTITY_TYPE
      ? 'Image'
      : hold.entityType) as EntityType,
    entityId: hold.entityId,
    expiresInDays: 365,
    issuedBy: actor.id,
  });
}

/** Snake case for the subject type: `CommentV2` becomes `comment_v2_text`. */
const subjectTypeOf = (entityType: string) =>
  `${entityType.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}_text`;

const REPORT_NEEDS_CATEGORY = 'Filing a report needs a reportable category, not "none".';

/** Clears a PostText's held flag unless another csam hold on it is still Pending or Confirmed. */
const releasePostTextCsamHeld = (tx: Prisma.TransactionClient, postTextId: number) =>
  tx.$executeRaw`
    UPDATE "PostText" SET "csamHeld" = false WHERE "id" = ${postTextId}
      AND NOT EXISTS (SELECT 1 FROM "TextScanHold" h WHERE h."entityType" = 'PostText'
        AND h."entityId" = ${postTextId} AND h."label" = 'csam'
        AND h."status" IN ('Pending', 'Confirmed'))
  `;

/** Removes the hold's own takedown entry from the post it took down (a Post hold, or a lyrics hold's post). */
async function clearHoldTakedown(
  tx: Prisma.TransactionClient,
  hold: { entityType: string; entityId: number },
  holdId: number
) {
  const postId =
    hold.entityType === 'Post'
      ? hold.entityId
      : hold.entityType === TRACK_LYRICS_ENTITY_TYPE
      ? (await tx.image.findUnique({ where: { id: hold.entityId }, select: { postId: true } }))
          ?.postId
      : null;
  const cleared = postId
    ? await clearPostTakedown(kyselyOver(tx), { postId, keys: [holdTakedownKey(holdId)] })
    : null;
  return { postId: postId ?? null, cleared };
}

/**
 * Applies a moderator's decision to a pending csam hold. The content, strike and ban run first and each is
 * safe to repeat, so the hold is claimed first, and a failure releases the claim and leaves it pending for a retry; the decision and its label-store
 * record are one transaction.
 */
export async function decideCsamHold(args: DecideArgs) {
  const { holdId, textHash, decision, reportChoice, note, actor, batched } = args;
  const plan = PLAN[decision];
  if (decision === 'dismiss' && reportChoice !== undefined)
    throw throwBadRequestError('A dismissal takes no report choice.');
  if (decision === 'remove_ban_report' && reportChoice === 'none')
    throw throwBadRequestError(REPORT_NEEDS_CATEGORY);

  const hold = await dbWrite.textScanHold.findFirst({
    where: { id: holdId, label: 'csam' },
    select: {
      id: true,
      status: true,
      entityType: true,
      entityId: true,
      userId: true,
      text: true,
      textHash: true,
      meta: true,
    },
  });
  if (!hold || hold.status !== 'Pending')
    throw throwConflictError('Hold already decided or missing.');
  if (hold.textHash !== textHash) throw throwConflictError(STALE_HOLD_MESSAGE);

  if (plan.remove && !isRemovable(hold.entityType))
    throw throwBadRequestError(
      `Removing a ${hold.entityType} is not supported from a hold yet. Dismiss it, or remove it by hand.`
    );
  if ((plan.strike || plan.ban) && !hold.userId)
    throw throwBadRequestError('This hold has no recorded author to strike or ban.');

  // A claim older than this is a crashed decision; the slowest ban or NCMEC decision seen took under 20 s.
  const claimed = await dbWrite.$queryRaw<{ at: string }[]>`
    UPDATE "TextScanHold"
    SET "meta" = (CASE WHEN jsonb_typeof("meta") = 'object' THEN "meta" ELSE '{}'::jsonb END)
      || jsonb_build_object('decisionClaim', jsonb_build_object('by', ${actor.id}::int, 'at', now()))
    WHERE "id" = ${holdId} AND "label" = 'csam' AND "status" = 'Pending' AND "textHash" = ${textHash}
      AND ("meta"->'decisionClaim' IS NULL
        OR ("meta"->'decisionClaim'->>'at')::timestamptz < now() - interval '5 minutes')
    RETURNING "meta"->'decisionClaim'->>'at' AS "at"
  `;
  // The claim also checks the hash, so a rescan landing after the read above fails here as stale.
  if (!claimed.length) throw throwConflictError('Hold already decided, changed or missing.');

  const status: 'Dismissed' | 'Confirmed' = decision === 'dismiss' ? 'Dismissed' : 'Confirmed';
  try {
    if (plan.remove) await removeContent(hold, args);
    if (plan.strike) await strikeAuthor(hold, args);
    if (plan.ban) await banAuthor(hold, args);

    const status = decision === 'dismiss' ? 'Dismissed' : 'Confirmed';
    const decidedAt = new Date();
    await dbWrite.$transaction(async (tx) => {
      // Same lock a new detection takes, so the two never interleave.
      if (hold.entityType !== 'ChatMessage') await lockCsamHold(tx, hold.entityType, hold.entityId);
      const { count } = await tx.textScanHold.updateMany({
        where: { id: holdId, label: 'csam', status: 'Pending', textHash },
        data: {
          status,
          decidedAt,
          decidedById: actor.id,
          decisionNote: note || null,
          meta: {
            ...((hold.meta as Prisma.JsonObject | null) ?? {}),
            decision,
            ...(reportChoice ? { reportChoice } : {}),
            // A report counts a confirmed text as reviewed only when decided on its own.
            reviewedDecision: !batched,
          },
        },
      });
      if (count === 0) throw throwConflictError('Hold already decided or missing.');
      // A confirm sets the text's held flag and a dismissal clears it unless another hold stands, so a
      // confirmed text stays from readers even when its scan never marked it held.
      if (hold.entityType === 'PostText') {
        if (status === 'Confirmed')
          await tx.postText.updateMany({ where: { id: hold.entityId }, data: { csamHeld: true } });
        else await releasePostTextCsamHeld(tx, hold.entityId);
      }
      // A confirm re-flags the song (a lift may have cleared the flag while Pending); any other status releases it.
      if (hold.entityType === TRACK_LYRICS_ENTITY_TYPE) {
        if (status === 'Confirmed') await holdSongForCsam(tx, hold.entityId, { lyrics: holdId });
        else await releaseSongCsamHold(tx, { source: 'lyrics', songIds: [hold.entityId] });
      }
      // A failed confirm can leave its takedown entry on a hold that stays Pending; dismissing removes it.
      if (status === 'Dismissed') await clearHoldTakedown(tx, hold, holdId);

      // Records nothing and returns NULL on bad input rather than raising, so a bad record never undoes the
      // decision; it lands in `label_store.record_failure`.
      await tx.$queryRaw`
        SELECT label_store.record_label(
          p_subject_type => ${subjectTypeOf(hold.entityType)},
          p_subject_id => ${String(hold.entityId)},
          p_content_hash => label_store.text_hash(${hold.text}),
          p_family => 'csam_text_hold',
          p_question => 'csam_text.verdict',
          p_value => ${decision === 'dismiss' ? 'not_csam' : 'csam'},
          p_labeller_kind => 'moderator',
          p_source_ref => ${`TextScanHold:${holdId}`},
          p_labelled_at => ${decidedAt}::timestamptz,
          p_labeller_user_id => ${actor.id}::int,
          p_reason => ${batched ? CSAM_HOLD_BATCH_REASON : decision},
          p_reason_note => ${note || null},
          p_snapshot => ${JSON.stringify({ text: hold.text })}::jsonb,
          p_owner_user_id => ${hold.userId}::int
        )
      `;
    });
  } catch (error) {
    // Only our own claim, so a takeover after expiry is not undone by a late failure here.
    await dbWrite.$executeRaw`UPDATE "TextScanHold" SET "meta" = "meta" - 'decisionClaim'
        WHERE "id" = ${holdId} AND "status" = 'Pending' AND "meta"->'decisionClaim'->>'at' = ${claimed[0].at}`.catch(
      () => null
    );
    throw error;
  }

  // The song left search when it was held. The decision is stored, so a failure here must not throw.
  if (status === 'Dismissed' && hold.entityType === TRACK_LYRICS_ENTITY_TYPE) {
    const { queueImageSearchIndexUpdate } = await import('~/server/services/image.service');
    await queueImageSearchIndexUpdate({
      ids: [hold.entityId],
      action: SearchIndexUpdateQueueAction.Update,
    }).catch((error) =>
      logToAxiom({
        name: 'text-scan',
        type: 'error',
        message: 'csam hold: re-index after dismissal failed',
        holdId,
        error: (error as Error).message,
      })
    );
  }
  // A block for this queue files no report, so its dismiss is the way out. The requeue still refuses
  // while another hold or an undismissed verdict applies; the reconcile job settles what it lets out.
  const requeue =
    decision !== 'dismiss'
      ? null
      : hold.entityType === 'ServiceOffering'
      ? requeueBlockedServiceOffering
      : hold.entityType === 'ServiceDealReview' || hold.entityType === 'ServiceDealReviewReply'
      ? (id: number) =>
          requeueBlockedServiceDealReviewText(hold.entityType as ServiceDealReviewTextType, id)
      : null;
  if (requeue)
    await requeue(hold.entityId).catch((error) =>
      logToAxiom({
        name: 'text-scan',
        type: 'error',
        message: 'csam hold dismiss requeue failed',
        holdId,
        entityId: hold.entityId,
        errorName: error instanceof Error ? error.name : typeof error,
      })
    );

  return { status, entityType: hold.entityType, entityId: hold.entityId, userId: hold.userId };
}

/**
 * "Not sure": sends a pending csam hold to the Moderation Lead without deciding it. The hold stays
 * Pending and records no report choice; `meta.needsLeadReview` puts it on the
 * holds page's lead-review filter. Refused like a decision when the hold moved on or its text changed.
 */
export async function referCsamHoldToLead({
  holdId,
  textHash,
  note,
  actor,
}: {
  holdId: number;
  textHash: string;
  note?: string;
  actor: { id: number };
}) {
  const referred = await dbWrite.$queryRaw<{ id: number }[]>`
    UPDATE "TextScanHold"
    SET "meta" = (CASE WHEN jsonb_typeof("meta") = 'object' THEN "meta" ELSE '{}'::jsonb END)
      || jsonb_build_object('needsLeadReview', jsonb_strip_nulls(jsonb_build_object(
           'by', ${actor.id}::int, 'at', now(), 'note', ${note || null}::text)))
    WHERE "id" = ${holdId} AND "label" = 'csam' AND "status" = 'Pending' AND "textHash" = ${textHash}
    RETURNING "id"
  `;
  if (!referred.length) throw throwConflictError('Hold already decided, changed or missing.');
  return { holdId, status: 'Pending' as const };
}

/**
 * A moderator confirms that a confirmed csam hold's item went into a CSAM report or a supplemental one,
 * or takes a wrong mark back (`included: false`). `meta.reportIncluded` takes the hold off the
 * "Report not filed" queue: for a hold type whose text a report never captures, nothing else can.
 * Only a confirmed csam hold with a reportable choice can be marked.
 */
export async function markCsamHoldReported({
  holdId,
  included = true,
  actor,
}: {
  holdId: number;
  included?: boolean;
  actor: { id: number };
}) {
  const changed = included
    ? await dbWrite.$queryRaw<{ id: number }[]>`
        UPDATE "TextScanHold"
        SET "meta" = "meta"
          || jsonb_build_object('reportIncluded', jsonb_build_object('by', ${actor.id}::int, 'at', now()))
        WHERE "id" = ${holdId} AND "label" = 'csam' AND "status" = 'Confirmed'
          AND jsonb_typeof("meta") = 'object' AND "meta" ->> 'reportChoice' <> 'none'
          AND NOT ("meta" ? 'reportIncluded')
        RETURNING "id"
      `
    : await dbWrite.$queryRaw<{ id: number }[]>`
        UPDATE "TextScanHold" SET "meta" = "meta" - 'reportIncluded'
        WHERE "id" = ${holdId} AND "label" = 'csam' AND "status" = 'Confirmed'
          AND jsonb_typeof("meta") = 'object' AND "meta" ? 'reportIncluded'
        RETURNING "id"
      `;
  if (!changed.length)
    throw throwConflictError(
      included
        ? 'Hold not confirmed with a reportable choice, already marked or missing.'
        : 'Hold not marked or missing.'
    );
  return { holdId, reportIncluded: included };
}

/**
 * Records the report choice on a confirmed csam hold that has none: one decided alongside another
 * (a batch never carries the on-screen hold's choice) or by a moderator app that predates the choice.
 * `meta.reportChoiceSet` records who set it and when. A choice once set is never replaced here.
 */
export async function setCsamHoldReportChoice({
  holdId,
  reportChoice,
  actor,
}: {
  holdId: number;
  reportChoice: CsamReportChoice;
  actor: { id: number };
}) {
  const changed = await dbWrite.$queryRaw<{ id: number }[]>`
    UPDATE "TextScanHold"
    SET "meta" = "meta" || jsonb_build_object(
      'reportChoice', ${reportChoice}::text,
      'reportChoiceSet', jsonb_build_object('by', ${actor.id}::int, 'at', now()))
    WHERE "id" = ${holdId} AND "label" = 'csam' AND "status" = 'Confirmed'
      AND jsonb_typeof("meta") = 'object' AND "meta" ->> 'reportChoice' IS NULL
      AND NOT (${reportChoice}::text = 'none' AND "meta" ->> 'decision' = 'remove_ban_report')
    RETURNING "id"
  `;
  if (!changed.length)
    throw throwConflictError(
      'Hold not confirmed, already has a report choice, needs a reportable category, or missing.'
    );
  return { holdId, reportChoice };
}

/** The label-store reason of a reversal; its record is a new row, never an edit of the confirm's. */
export const CSAM_HOLD_REVERSAL_REASON = 'reversal';

/** What a confirm removed that a reversal leaves for a moderator to restore by hand. */
const RESTORE_BY_HAND: Record<string, string> = {
  Post: 'The post stays unpublished: its owner can republish it, or a moderator republishes it.',
  [TRACK_LYRICS_ENTITY_TYPE]:
    "The song's post stays unpublished: its owner can republish it, or a moderator republishes it.",
  Model: `The model stays unpublished (${MODEL_UNPUBLISH_REASON}): republish it from model moderation.`,
  Article: 'The article stays UnpublishedViolation: restore it from article moderation.',
  ServiceOffering: 'The offering stays blocked: requeue it from the service offering queue.',
  ServiceDealReview: 'The review stays blocked: restore it from the service review queue.',
  ServiceDealReviewReply: 'The reply stays blocked: restore it from the service review queue.',
  CommentV3: 'The comment stays hidden as a ToS violation: restore it from comment moderation.',
  UserProfile: 'The cleared profile fields are not restored; the archived copy holds them.',
  ChatMessage: 'The deleted chat messages stay deleted.',
};

export type CsamHoldReversal = {
  holdId: number;
  status: 'Reversed';
  entityType: string;
  entityId: number;
  userId: number | null;
  /** Left as the confirm made it; a moderator restores each by hand. */
  restore: { entityType: string; entityId: number; note: string }[];
  /** Why the author's media can still be held after the reversal. */
  warnings: string[];
};

/** Whether the `Reversed` value is applied yet: the migration is applied by hand after this deploys. */
async function reversedStatusApplied() {
  // primary: the migration is applied on the primary first
  const [row] = await dbWrite.$queryRaw<{ applied: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'TextScanHoldStatus' AND e.enumlabel = 'Reversed') AS "applied"
  `;
  return !!row?.applied;
}

/**
 * Reverses a Confirmed csam hold: the hold turns `Reversed`, keeping the confirm's decider, time and
 * decision and adding `meta.reversal`; the hold's own hold on its text and its post's takedown entry
 * end; a new `not_csam` label-store record and a ModActivity row are written. One transaction.
 * Nothing the confirm removed is restored, a strike or ban stays, and no CsamReport or archive row is
 * touched. Refused for the moderator who confirmed the hold.
 */
export async function reverseCsamHold({
  holdId,
  reason,
  actor,
}: {
  holdId: number;
  reason: string;
  actor: { id: number };
}): Promise<CsamHoldReversal> {
  // primary: guards the reversal written below
  const hold = await dbWrite.textScanHold.findFirst({
    where: { id: holdId, label: 'csam' },
    select: {
      status: true,
      entityType: true,
      entityId: true,
      userId: true,
      text: true,
      decidedById: true,
      decidedAt: true,
      meta: true,
    },
  });
  if (!hold || hold.status !== 'Confirmed')
    throw throwConflictError('Only a confirmed csam hold can be reversed.');
  // A confirm always records its decider; one without is refused rather than trusted.
  if (hold.decidedById === null || hold.decidedById === actor.id)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'The moderator who confirmed a hold cannot reverse it.',
    });
  if (!(await reversedStatusApplied()))
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Reversing holds is not available yet: its database migration is not applied.',
    });

  const at = new Date();
  const reversal = {
    by: actor.id,
    at: at.toISOString(),
    reason,
    confirmedBy: hold.decidedById,
    confirmedAt: hold.decidedAt?.toISOString() ?? null,
  };
  const postTakedown = await dbWrite.$transaction(async (tx) => {
    if (hold.entityType !== 'ChatMessage') await lockCsamHold(tx, hold.entityType, hold.entityId);
    // `meta ||` so a mark written since the read above is kept. Matches Confirmed only: a second
    // reversal, or one racing this, finds nothing.
    const changed = await tx.$executeRaw`
      UPDATE "TextScanHold" SET "status" = 'Reversed'::"TextScanHoldStatus", "updatedAt" = now(),
        "meta" = (CASE WHEN jsonb_typeof("meta") = 'object' THEN "meta" ELSE '{}'::jsonb END)
          || jsonb_build_object('reversal', ${JSON.stringify(reversal)}::jsonb)
      WHERE "id" = ${holdId} AND "label" = 'csam' AND "status" = 'Confirmed'
        AND "decidedById" = ${hold.decidedById}
    `;
    if (!changed) throw throwConflictError('Only a confirmed csam hold can be reversed.');

    if (hold.entityType === 'PostText') await releasePostTextCsamHeld(tx, hold.entityId);
    if (hold.entityType === TRACK_LYRICS_ENTITY_TYPE)
      await releaseSongCsamHold(tx, { source: 'lyrics', songIds: [hold.entityId] });
    const { postId, cleared } = await clearHoldTakedown(tx, hold, holdId);

    // Its own source ref: the store ignores a second record under the confirm's.
    await tx.$queryRaw`
      SELECT label_store.record_label(
        p_subject_type => ${subjectTypeOf(hold.entityType)},
        p_subject_id => ${String(hold.entityId)},
        p_content_hash => label_store.text_hash(${hold.text}),
        p_family => 'csam_text_hold',
        p_question => 'csam_text.verdict',
        p_value => 'not_csam',
        p_labeller_kind => 'moderator',
        p_source_ref => ${`TextScanHold:${holdId}:reversal`},
        p_labelled_at => ${at}::timestamptz,
        p_labeller_user_id => ${actor.id}::int,
        p_reason => ${CSAM_HOLD_REVERSAL_REASON},
        p_reason_note => ${reason},
        p_snapshot => ${JSON.stringify({ text: hold.text })}::jsonb,
        p_owner_user_id => ${hold.userId}::int
      )
    `;
    await trackModActivity(
      actor.id,
      {
        entityType: 'textScanHold',
        activity: 'reverseCsamHold',
        entityId: holdId,
        // The confirm's own audit is the hold row and its label; this row records the reversal.
        details: {
          reason,
          confirmedBy: String(hold.decidedById),
          confirmedAt: reversal.confirmedAt ?? '',
          entityType: hold.entityType,
          entityId: String(hold.entityId),
        },
      },
      tx
    );
    return postId ? { postId, cleared: !!cleared?.cleared } : null;
  });

  if (hold.entityType === TRACK_LYRICS_ENTITY_TYPE) {
    const { queueImageSearchIndexUpdate } = await import('~/server/services/image.service');
    await queueImageSearchIndexUpdate({
      ids: [hold.entityId],
      action: SearchIndexUpdateQueueAction.Update,
    }).catch((error) =>
      logToAxiom({
        name: 'text-scan',
        type: 'error',
        message: 'csam hold: re-index after reversal failed',
        holdId,
        error: (error as Error).message,
      })
    );
  }

  const restore: CsamHoldReversal['restore'] = [];
  const note = RESTORE_BY_HAND[hold.entityType];
  if (note)
    restore.push({
      entityType: postTakedown ? 'Post' : hold.entityType,
      entityId: postTakedown?.postId ?? hold.entityId,
      // A confirm from before takedown entries left only the unpublish reason, which holds the
      // post's images until it is republished.
      note:
        postTakedown && !postTakedown.cleared
          ? `${note} Its images stay held until it is republished.`
          : note,
    });
  const decision = (hold.meta as { decision?: unknown } | null)?.decision;
  if (decision === 'remove_strike' && hold.userId)
    restore.push({
      entityType: 'User',
      entityId: hold.userId,
      note: "The confirm's strike stands: void it from the user's strikes if it should go.",
    });

  const warnings: string[] = [];
  if (hold.userId) {
    // primary: read right after the reversal commits
    // The reversal is committed: a failed read must not report it as failed.
    const [author] = await dbWrite.$queryRaw<{ banned: boolean; reported: boolean }[]>`
      SELECT u."bannedAt" IS NOT NULL AS "banned",
        ${Prisma.raw(ownerReportedText('u."id"'))} AS "reported"
      FROM "User" u WHERE u."id" = ${hold.userId}
    `.catch(() => {
      warnings.push(
        "Could not check whether the author is banned or named on a CSAM report; either keeps the author's media held."
      );
      return [];
    });
    if (author?.banned)
      warnings.push(
        "The author is banned, so the author's media stays held. Lifting the ban is a separate decision."
      );
    if (author?.reported)
      warnings.push(
        "The author is named on a CSAM report, so the author's media stays held. That report is not changed by a reversal."
      );
  }

  return {
    holdId,
    status: 'Reversed',
    entityType: hold.entityType,
    entityId: hold.entityId,
    userId: hold.userId,
    restore,
    warnings,
  };
}

export const CSAM_HOLD_BATCH_MAX = 50;
/** A strike or ban belongs to the author once, with the hold the moderator is on, never per hold. */
const BATCH_DECISIONS = ['remove', 'dismiss'] as const;

const holdId = z.coerce.number().int().positive().max(2147483647);
const textHash = z.string().min(1).max(200);
const note = z.string().trim().max(500).optional();

export const markCsamHoldReportedInput = z.object({
  holdId,
  included: z.boolean().default(true).describe('false takes a mark back.'),
});

export const setCsamHoldReportChoiceInput = z.object({
  holdId,
  reportChoice: z
    .enum(CSAM_REPORT_CHOICES)
    .describe('The reportable category, or `none` when nothing in it is reportable.'),
});

export const referCsamHoldInput = z.object({
  holdId,
  textHash,
  note: note.describe('Moderator-only note for the Moderation Lead.'),
});

export const reverseCsamHoldInput = z.object({
  holdId,
  reason: z
    .string()
    .trim()
    .min(10)
    .max(500)
    .describe(
      'Why the confirm was wrong. Recorded on the hold, the label store and the audit row.'
    ),
});

export const resolveCsamHoldInput = z
  .object({
    holdId: holdId.optional().describe('The hold to decide. Give this or `holds`, not both.'),
    textHash: textHash
      .optional()
      .describe(
        'Required with `holdId`: the text hash of the hold as the moderator saw it; a hold whose text changed since is refused.'
      ),
    holds: z
      .array(z.object({ holdId, textHash }))
      .min(1)
      .max(CSAM_HOLD_BATCH_MAX)
      .optional()
      .describe(
        'Several holds decided as one call and one rate-limit hit, each against its own text hash. Only `remove` and `dismiss`; at most 50. A batch records no report choice: one sent with `holds` is not recorded (and `dismiss` still refuses one).'
      ),
    decision: z.enum(CSAM_HOLD_DECISIONS),
    reportChoice: z
      .enum(CSAM_REPORT_CHOICES)
      .optional()
      .describe(
        'Sent with every decision but `dismiss`, and refused with it: the reportable category, or `none`. Left out on a confirm, the decision is recorded with no choice, as before the choice existed.'
      ),
    note: note.describe('Moderator-only note recorded on the hold.'),
  })
  .superRefine((input, ctx) => {
    if (input.decision === 'dismiss' && input.reportChoice !== undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['reportChoice'],
        message: 'A dismissal takes no `reportChoice`.',
      });
    if (input.decision === 'remove_ban_report' && input.reportChoice === 'none')
      ctx.addIssue({ code: 'custom', path: ['reportChoice'], message: REPORT_NEEDS_CATEGORY });
    if ((input.holdId === undefined) === (input.holds === undefined))
      ctx.addIssue({ code: 'custom', message: 'Give exactly one of `holdId` and `holds`.' });
    if (input.holdId !== undefined && input.textHash === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['textHash'],
        message: '`textHash` is required with `holdId`.',
      });
    if (input.holds && !(BATCH_DECISIONS as readonly string[]).includes(input.decision))
      ctx.addIssue({
        code: 'custom',
        path: ['decision'],
        message: 'A batch can only remove or dismiss.',
      });
    if (input.holds && input.textHash !== undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['textHash'],
        message: 'Each hold of a batch carries its own `textHash`.',
      });
  });

export type CsamHoldBatchResult =
  | {
      holdId: number;
      ok: true;
      status: 'Dismissed' | 'Confirmed';
      entityType: string;
      entityId: number;
      userId: number | null;
    }
  | { holdId: number; ok: false; stale: boolean; error: string };

/**
 * Decides each hold on its own, one after the other: a hold that is stale or refused never stops the rest.
 * Records no report choice: the choice is made per item, so a confirmed hold waits on "Report not filed"
 * until a moderator sets one.
 */
export async function decideCsamHoldBatch({
  holds,
  decision,
  note,
  actor,
  tracker,
  decide = decideCsamHold,
}: {
  holds: { holdId: number; textHash: string }[];
  decision: CsamHoldDecision;
  note?: string;
  actor: { id: number; ip?: string };
  tracker: Tracker;
  /** Overridable so the loop can be tested without the removal services behind a decision. */
  decide?: typeof decideCsamHold;
}): Promise<CsamHoldBatchResult[]> {
  const results: CsamHoldBatchResult[] = [];
  for (const hold of new Map(holds.map((h) => [h.holdId, h])).values()) {
    try {
      const decided = await decide({
        holdId: hold.holdId,
        textHash: hold.textHash,
        decision,
        note,
        actor,
        tracker,
        batched: true,
      });
      results.push({ holdId: hold.holdId, ok: true, ...decided });
    } catch (error) {
      // Only our own refusals carry text safe to show.
      const refusal = error instanceof TRPCError ? error : null;
      if (!refusal)
        // Code and name only: a Prisma message can echo the arguments, which here are the held text.
        logToAxiom({
          name: 'text-scan',
          type: 'error',
          message: 'csam hold batch decision failed',
          holdId: hold.holdId,
          errorName: error instanceof Error ? error.name : typeof error,
          errorCode: (error as { code?: unknown } | null | undefined)?.code,
        });
      results.push({
        holdId: hold.holdId,
        ok: false,
        stale: refusal?.message === STALE_HOLD_MESSAGE,
        error: refusal?.message ?? 'Could not apply the decision to this hold.',
      });
    }
  }
  return results;
}
