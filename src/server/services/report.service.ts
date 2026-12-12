import { credentialViews } from '~/server/auth/full-user-credential';
import { Prisma } from '@prisma/client';
import { notWithheldTargetSql } from '@civitai/shared/retracted-media-tier';
import { randomUUID } from 'crypto';
import { lowerFirst } from 'lodash-es';
import { MERGE_PERMISSION_REPORT_REASON } from '@civitai/shared/merge-permission';
import { NO_REPORT_REWARD_KEY, reportersWithoutReward } from '@civitai/shared/report-reward';
import {
  appealLiftedBlockedForSql,
  appealLiftedIngestionSql,
  liftedMetadataSql,
  appealLiftedNeedsReviewSql,
  reviewKeyAfterSql,
  csamBlockedSql,
  appealLiftedNsfwLevelSql,
  appealLiftedNsfwLevelLockedSql,
  liftKeptBlockedSql,
  liftAppliedRuleBlockSql,
  liftableByUnblockSql,
} from '~/server/common/image-visibility';
import {
  APPEAL_KEPT_FOR_REVIEW_ACTIVITY,
  APPEAL_REOPENED_RULE_BLOCKED_ACTIVITY,
  RULE_HOLD_REVIEW,
  appealApprovalRestoredNothing,
  appealKeptForReviewIntro,
} from '@civitai/shared/rule-hold-review';
import dayjs from '~/shared/utils/dayjs';
import {
  NotificationCategory,
  NsfwLevel,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';

import { dbRead, dbWrite } from '~/server/db/client';
import { getVisibleSongIds } from '~/server/services/image-visibility.service';
import { readSong } from '~/server/services/song-read.service';
import { reviewPublic } from '~/server/services/creator-service-deal-review-publish';
import { reportAcceptedReward } from '~/server/rewards';
import type { GetByIdInput } from '~/server/schema/base.schema';
import { constants } from '~/server/common/constants';
import { TransactionType, type BuzzSpendType } from '~/shared/constants/buzz.constants';
import {
  MINOR_VIOLATION,
  type CreateEntityAppealInput,
  type CreateReportInput,
  type ResolveAppealInput,
} from '~/server/schema/report.schema';
import { withAdditionalReport } from '~/server/services/report-details';
import { ReportEntity } from '~/shared/utils/report-helpers';
import {
  createBuzzTransaction,
  createMultiAccountBuzzTransaction,
  refundMultiAccountTransaction,
  refundTransaction,
} from '~/server/services/buzz.service';
import {
  bulkRemoveBlockedImages,
  queueImageSearchIndexUpdate,
  dropBlockedImageDeleteQueue,
  rerateLiftedImages,
  restartBlockedImageDeleteClock,
} from '~/server/services/image.service';
import {
  queueComicsForPanelImage,
  updateArticleNsfwLevels,
} from '~/server/services/nsfwLevels.service';
import { trackModActivity } from '~/server/services/moderator.service';
import {
  getWritableModel3DById,
  getWritableModel3DReviewById,
} from '~/server/services/model3d.service';
import { createNotification } from '~/server/services/notification.service';
import { notifyImageAutoBlocked } from '~/server/services/image-rule-block-notice';
import { bustCachesForPosts } from '~/server/services/post.service';
import { moderationActionEmail } from '~/server/email/templates';
import { logToAxiom } from '~/server/logging/client';
import { addTagVotes } from '~/server/services/tag.service';
import {
  handleLogError,
  isPrismaUniqueViolation,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import { getBaseUrl, getColorBaseUrl } from '~/server/utils/url-helpers';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { isRatingWithinCap } from '~/shared/utils/rating-cap';
import {
  AppealStatus,
  BuzzAccountType,
  EntityType,
  ImageEngagementType,
  ReportReason,
  ReportStatus,
} from '~/shared/utils/prisma/enums';
import type { Report } from '~/shared/utils/prisma/models';
import { withRetries } from '~/utils/errorHandling';
import { isSafeToRetry } from '@civitai/buzz';
import { TRPCError } from '@trpc/server';
import {
  APPEAL_ALREADY_PENDING,
  getAppealRefusal,
  IMAGE_NOT_APPEALABLE,
  isAppealableImage,
  OrphanedAppealReason,
  type OrphanedAppealOutcome,
} from '~/shared/utils/appeal';
import { clickhouse } from '~/server/clickhouse/client';
import { getModeratedTags } from '~/server/services/system-cache';
import {
  LOCK_REVIEW_KIND,
  type LockReviewContext,
  lockReviewRulingMessage,
  type RequestableLock,
} from '@civitai/shared/lock-review';

export const getReportById = <TSelect extends Prisma.ReportSelect>({
  id,
  select,
}: GetByIdInput & { select: TSelect }) => {
  return dbRead.report.findUnique({ where: { id }, select });
};

/**
 * The `details.placementId` predicate, for reasons that carry one.
 *
 * Returned as a spreadable fragment rather than branching inside the query, so a
 * reason without a placement produces no predicate at all and the generic dedupe
 * behaves exactly as it did.
 */
const reportedPlacementFilter = ({
  reason,
  details,
}: {
  reason: ReportReason;
  details?: MixedObject;
}) => {
  // No predicate applies to any other reason. This early-out is the honest kind.
  if (reason !== ReportReason.StickerPlacement) return {};

  const placementId = (details as { placementId?: number } | undefined)?.placementId;

  // Refuses rather than degrading. Returning `{}` here would silently fold every
  // sticker report on an image back into the first one — the exact defect this
  // predicate exists to fix, wearing the fix's clothes. The number is guaranteed
  // by `z.coerce.number()` in the report schema, which lives in another file and
  // is connected to this one by nothing: loosen it, add a second reason carrying
  // a placementId, or reach this from outside the router, and a silent fold is
  // what a moderator acts on. A 500 is the better failure.
  if (typeof placementId !== 'number' || !Number.isFinite(placementId))
    throw throwBadRequestError('report: a sticker placement report must name a placement');

  // A note is reported separately from the sticker it hangs off, and the
  // discrimination has to run in BOTH directions. Matching on the placement
  // alone for one of them is not a weaker filter, it is a fold: report the note
  // on placement 5, then report the artwork on placement 5, and the second
  // report is appended to the first as "also reported by" — its reason text
  // discarded, and a moderator shown a complaint about a note while the
  // complaint about the artwork is invisible.
  //
  // The cost is that reports filed before this field existed carry no `target`
  // key, and `equals: 'sticker'` does not match a missing one, so a new sticker
  // report will not dedupe against that history. That is a duplicate in the
  // queue, on a fixed and shrinking set of rows — strictly better than dropping
  // a complaint, which is what the asymmetric version did.
  const target =
    (details as { target?: string } | undefined)?.target === 'comment' ? 'comment' : 'sticker';

  return {
    AND: [
      { details: { path: ['placementId'], equals: placementId } },
      { details: { path: ['target'], equals: target } },
    ],
  };
};

/**
 * Game reports are all filed against one game, and most of Game Frame's reasons share
 * `TOSViolation`. Without the violation in the match, a "Child abuse and exploitation" report folds
 * into an earlier "Hate or harassment" one, and the queue shows the moderator the hate label.
 *
 * A game report is also about a subject: the game itself (`game`) or one player's picture in it
 * (`image:<key>`). Matching on it keeps a report about a picture from folding into one about the
 * game or about another picture, where its picture would be dropped with the rest of its details.
 * Reports filed before subjects existed carry none, so a new game report won't fold into them: a
 * duplicate in the queue, never a lost picture.
 */
const reportedGameFrameFilter = ({
  reportType,
  reason,
  details,
}: {
  reportType: ReportEntity;
  reason: ReportReason;
  details?: MixedObject;
}): Prisma.ReportWhereInput[] => {
  if (reportType !== ReportEntity.GameFrameGame) return [];
  const { subject, violation } = (details ?? {}) as { subject?: unknown; violation?: unknown };
  if (typeof subject !== 'string' || !subject)
    throw throwBadRequestError('report: a game report must name its subject');
  const filters: Prisma.ReportWhereInput[] = [{ details: { path: ['subject'], equals: subject } }];
  if (reason !== ReportReason.TOSViolation) return filters;
  if (typeof violation !== 'string' || !violation)
    throw throwBadRequestError('report: a game TOS report must name its violation');
  return [...filters, { details: { path: ['violation'], equals: violation } }];
};

// A merge-permission report names the reporter's model the merge uses; folded into an earlier report
// on the same merge it would lose that, and the moderator would have no model to look up. Narrowed to
// the source model, so two reports about the same pairing still dedupe.
const reportedMergeSourceFilter = ({
  reportType,
  reason,
  details,
}: {
  reportType: ReportEntity;
  reason: ReportReason;
  details?: MixedObject;
}): Prisma.ReportWhereInput[] => {
  if (reportType !== ReportEntity.Model || reason !== ReportReason.AdminAttention) return [];
  const { reason: detailReason, sourceModelId } = (details ?? {}) as {
    reason?: unknown;
    sourceModelId?: unknown;
  };
  if (detailReason !== MERGE_PERMISSION_REPORT_REASON) return [];
  if (typeof sourceModelId !== 'number')
    throw throwBadRequestError('report: a merge-permission report must name the source model');
  return [
    { details: { path: ['reason'], equals: MERGE_PERMISSION_REPORT_REASON } },
    { details: { path: ['sourceModelId'], equals: sourceModelId } },
  ];
};

/** The existing report a new one on this entity would be folded into, if any. */
export const findReportToFoldInto = ({
  reportType,
  entityReportId,
  reason,
  details,
  pendingOnly,
  filedBySystem,
  tx,
}: {
  reportType: ReportEntity;
  entityReportId: number;
  reason: ReportReason;
  details?: MixedObject;
  /** Fold only into a report still waiting for a moderator. */
  pendingOnly?: boolean;
  /** Fold only into a report the system filed (true) or one a person filed (false). */
  filedBySystem?: boolean;
  tx?: Prisma.TransactionClient;
}) => {
  const db = tx ?? dbWrite;
  const entityIdField =
    reportType === ReportEntity.User
      ? 'userId'
      : reportType === ReportEntity.CommentV3
      ? 'commentId'
      : `${reportType}Id`;
  // A sticker report names one placement, and an image can carry several.
  // Deduping on (reason, image) alone folds a report about placement 2 into
  // an existing one about placement 1 and drops the new details, so a
  // moderator acting on it removes the wrong person's sticker and keeps
  // their Buzz. Narrowed to the placement so the same one still dedupes and
  // a different one does not. Every other reason is unaffected — the
  // predicate is only added when there is a placement to add it for.
  const placement = reportedPlacementFilter({ reason, details });
  const narrowing = [
    ...(('AND' in placement ? placement.AND : undefined) ?? []),
    ...reportedGameFrameFilter({ reportType, reason, details }),
    ...reportedMergeSourceFilter({ reportType, reason, details }),
  ];
  return db.report.findFirst({
    where: {
      reason,
      [reportType]: { [entityIdField]: entityReportId },
      ...(pendingOnly ? { status: ReportStatus.Pending } : {}),
      ...(filedBySystem === undefined
        ? {}
        : { userId: filedBySystem ? constants.system.user.id : { not: constants.system.user.id } }),
      ...(narrowing.length ? { AND: narrowing } : {}),
    },
    orderBy: { id: 'desc' },
  });
};

const validateReportCreation = async ({
  userId,
  reportType,
  entityReportId,
  reason,
  details,
  pendingOnly,
  whilePending,
  filedBySystem,
  tx,
}: {
  userId: number;
  reportType: ReportEntity;
  entityReportId: number;
  reason: ReportReason;
  details?: MixedObject;
  pendingOnly?: boolean;
  /** Fold only if the report is still Pending when written, else return null so a new one is filed. */
  whilePending?: boolean;
  filedBySystem?: boolean;
  tx?: Prisma.TransactionClient;
}): Promise<Report | null> => {
  const db = tx ?? dbWrite;
  const existingReport = await findReportToFoldInto({
    reportType,
    entityReportId,
    reason,
    details,
    pendingOnly,
    filedBySystem,
    tx,
  });

  if (!existingReport) return null;

  const { id, alsoReportedBy, previouslyReviewedCount } = existingReport;
  // if alsoReportedBy includes the userId, then do nothing
  if (alsoReportedBy.includes(userId)) return existingReport;

  // A person's report is filed afresh rather than folded into a report the system filed that a moderator
  // dismissed: a dismissal leaves previouslyReviewedCount at 0, so no fold would ever reopen it.
  if (
    userId !== constants.system.user.id &&
    existingReport.userId === constants.system.user.id &&
    existingReport.status === ReportStatus.Unactioned
  )
    return null;

  const mergedDetails = withAdditionalReport(existingReport.details, { userId, details });

  // if alsoReportedBy count is greater than previouslyReviewedCount * 2,
  // then set the status to pending and reset the previouslyReviewedCount
  const data: Prisma.ReportUpdateInput = {
    ...(previouslyReviewedCount > 0 && alsoReportedBy.length >= previouslyReviewedCount * 2
      ? { status: ReportStatus.Pending, previouslyReviewedCount: 0 }
      : {}),
    alsoReportedBy: [...alsoReportedBy, userId],
    ...(mergedDetails ? { details: mergedDetails } : {}),
  };
  if (!whilePending) return db.report.update({ where: { id }, data });

  const { count } = await db.report.updateMany({
    where: { id, status: ReportStatus.Pending },
    data: data as Prisma.ReportUpdateManyMutationInput,
  });
  return count ? db.report.findUnique({ where: { id } }) : null;
};

const reportTypeNameMap: Record<ReportEntity, string> = {
  [ReportEntity.User]: 'user',
  [ReportEntity.Model]: 'model',
  [ReportEntity.CommentV3]: 'comment',
  [ReportEntity.Image]: 'image',
  [ReportEntity.ResourceReview]: 'review',
  [ReportEntity.Article]: 'article',
  [ReportEntity.Post]: 'post',
  [ReportEntity.Collection]: 'collection',
  [ReportEntity.Challenge]: 'challenge',
  [ReportEntity.Bounty]: 'bounty',
  [ReportEntity.BountyEntry]: 'bountyEntry',
  [ReportEntity.Chat]: 'chat',
  [ReportEntity.ComicProject]: 'comicProject',
  [ReportEntity.Model3D]: 'model3d',
  [ReportEntity.Model3DReview]: 'model3dReview',
  [ReportEntity.Announcement]: 'announcement',
  [ReportEntity.Crucible]: 'crucible',
  [ReportEntity.GameFrameGame]: 'gameFrameGame',
  [ReportEntity.Storyline]: 'storyline',
  [ReportEntity.ServiceOffering]: 'serviceOffering',
  [ReportEntity.PostText]: 'postText',
  [ReportEntity.ServiceDealReview]: 'serviceDealReview',
};

const reportTypeConnectionMap = {
  [ReportEntity.User]: 'userId',
  [ReportEntity.Model]: 'modelId',
  [ReportEntity.CommentV3]: 'commentId',
  [ReportEntity.Image]: 'imageId',
  [ReportEntity.ResourceReview]: 'resourceReviewId',
  [ReportEntity.Article]: 'articleId',
  [ReportEntity.Post]: 'postId',
  [ReportEntity.Collection]: 'collectionId',
  [ReportEntity.Challenge]: 'challengeId',
  [ReportEntity.Bounty]: 'bountyId',
  [ReportEntity.BountyEntry]: 'bountyEntryId',
  [ReportEntity.Chat]: 'chatId',
  [ReportEntity.ComicProject]: 'comicProjectId',
  [ReportEntity.Model3D]: 'model3dId',
  [ReportEntity.Model3DReview]: 'model3dReviewId',
  [ReportEntity.Announcement]: 'announcementId',
  [ReportEntity.Crucible]: 'crucibleId',
  [ReportEntity.GameFrameGame]: 'gameFrameGameId',
  [ReportEntity.Storyline]: 'storylineId',
  [ReportEntity.ServiceOffering]: 'serviceOfferingId',
  [ReportEntity.PostText]: 'postTextId',
  [ReportEntity.ServiceDealReview]: 'serviceDealReviewId',
} as const;

const statusOverrides: Partial<Record<ReportReason, ReportStatus>> = {
  [ReportReason.NSFW]: ReportStatus.Actioned,
};

type CreateReportProps = CreateReportInput & {
  userId: number;
  isModerator?: boolean;
  /**
   * The reporter may not vote on tags yet (see `requiresEmailVerification`), so an NSFW report
   * records no tag votes or rating request and waits for a moderator.
   */
  emailVerificationRequired?: boolean;
  /**
   * Fold and create on the caller's transaction instead of opening one. The Game Frame endpoint
   * needs its idempotency receipt committed atomically with the report, or a resend after a crash
   * re-appends the reporter to `alsoReportedBy` and pays them twice.
   */
  tx?: Prisma.TransactionClient;
  /** Fold only into a report still waiting for a moderator, never one already closed. */
  foldIntoPendingOnly?: boolean;
};
/**
 * Song reports carry a time within the stored length (any time when there is none: refusing would
 * leave the song unreportable). The song rules apply only to a reporter who can open the song; any
 * other image gets the image answer, so a refusal never tells a hidden song from a hidden image. For
 * user-filed reports only: scanners and Knights file timeless image reports that must keep landing on
 * a song.
 */
export async function assertSongReportTime(
  input: CreateReportInput,
  viewer: {
    user: { id: number; isModerator?: boolean | null };
    features?: { music?: boolean };
  } & Parameters<typeof credentialViews>[0]
) {
  const details: { timestampSec?: number; violation?: string } = input.details ?? {};
  const visible =
    input.type === ReportEntity.Image && input.reason !== ReportReason.StickerPlacement
      ? await getVisibleSongIds({
          ids: [input.id],
          viewer: {
            user: viewer.user,
            features: { music: !!viewer.features?.music },
            ownerView: credentialViews(viewer).asOwner,
          },
        })
      : null;
  // getVisibleSongIds is the reporter-can-open rule; the read itself adds none on top.
  const song = visible?.has(input.id)
    ? await readSong(input.id, { visibility: 'unchecked' })
    : null;
  if (!song) {
    if (details.timestampSec !== undefined)
      throw throwBadRequestError('Only a report on a song can carry a time.');
    return;
  }
  if (details.timestampSec === undefined)
    throw throwBadRequestError('Say when in the song this happens.');
  if (song.durationSec !== null && details.timestampSec > song.durationSec)
    throw throwBadRequestError('That time is past the end of the song.');
  if (input.reason === ReportReason.TOSViolation && details.violation === MINOR_VIOLATION)
    throw throwBadRequestError('A song cannot be reported as a depiction of a minor.');
}

/**
 * A sticker report names the placement it is about, and the placement has to be
 * on the thing being reported.
 *
 * Without this the id is whatever the client sent: a moderator opening the
 * report would act on a placement from some other image, which removes an
 * innocent person's sticker and takes their Buzz with it. The picker only ever
 * offers placements on this image, so anything else is either a stale form or a
 * hand-made request — and a listing that offers the right options is not a
 * mutation that refuses the wrong ones.
 */
async function assertReportedPlacementIsOnEntity({
  type,
  entityId,
  details,
}: {
  type: ReportEntity;
  entityId: number;
  details?: MixedObject;
}) {
  const placementId = (details as MixedObject | undefined)?.placementId;
  if (placementId == null) return;

  if (type !== ReportEntity.Image)
    throw throwBadRequestError(
      'report: a sticker placement can only be reported through its image'
    );

  const placement = await dbRead.placement.findFirst({
    where: { id: Number(placementId), surface: 'sticker', targetType: 'image', targetId: entityId },
    select: { id: true },
  });

  if (!placement)
    throw throwBadRequestError('report: that sticker is not on the image being reported');
}

/** A buyer review as its reporter sees it: `shown` is whether it is public now. */
async function readReportedServiceDealReview(reviewId: number) {
  // primary: a moderator may have hidden it, or its buyer edited it, a moment ago.
  const [review] = await dbWrite.$queryRaw<
    {
      offeringId: number;
      dealId: number;
      buyerId: number;
      sellerId: number;
      comment: string | null;
      sellerReply: string | null;
      shown: boolean;
    }[]
  >`
    SELECT r."offeringId", r."dealId", r."buyerId", r."sellerId", r."comment", r."sellerReply",
      (r."publishedAt" IS NOT NULL AND ${reviewPublic}) AS "shown"
    FROM "ServiceDealReview" r JOIN "ServiceDeal" d ON d."id" = r."dealId"
    WHERE r."id" = ${reviewId}::int`;
  return review;
}

async function isFeaturePageComment(db: Prisma.TransactionClient, commentId: number) {
  // primary: the fold below is decided by it. Compared as text: the label may not exist yet.
  const [row] = await db.$queryRaw<{ fp: boolean }[]>`
    SELECT "entityType"::text = 'featurePage' AS fp FROM "CommentV3" WHERE id = ${commentId}`;
  return !!row?.fp;
}

export const createReport = async ({
  userId,
  id,
  isModerator,
  emailVerificationRequired,
  type,
  tx: callerTx,
  foldIntoPendingOnly,
  ...data
}: CreateReportProps) => {
  // Add report type to details for notifications
  if (!data.details) data.details = {};
  (data.details as MixedObject).reportType = reportTypeNameMap[type];

  // User-only on purpose: reporting your own content is how a creator contests a
  // rating, so this must not widen to other entity types.
  if (type === ReportEntity.User && id === userId)
    throw throwBadRequestError(
      'You cannot report your own profile. To reach a moderator about your own account, use the Support Portal at /support-portal.'
    );

  // Read once, here, because the GUARD below needs it and a guard that runs after the dedupe
  // short-circuit is not a guard — a second report on a sitewide announcement would fold into
  // the first and return success. The snapshot it also feeds is stamped further down; see there.
  const reportedAnnouncement =
    type === ReportEntity.Announcement
      ? await dbRead.announcement.findUnique({
          where: { id },
          select: { title: true, content: true, userId: true, metadata: true },
        })
      : null;

  if (type === ReportEntity.Announcement) {
    if (!reportedAnnouncement) throw throwBadRequestError('That announcement no longer exists.');
    // A null author IS the definition of a sitewide, Civitai-written announcement (see the
    // `Announcement.userId` docstring). Reporting Civitai's own announcement to Civitai's
    // moderators has no destination, and the UI offers no kebab on those rows — this is what
    // makes that a rule rather than an appearance.
    if (reportedAnnouncement.userId === null)
      throw throwBadRequestError(
        'Civitai announcements cannot be reported. To reach a moderator about one, use the Support Portal at /support-portal.'
      );
  }

  // Anyone may report a storyline, flag or not, so an id that is not one is a 404 here rather than
  // a failed connect on the join row below.
  if (
    type === ReportEntity.Storyline &&
    !(await dbRead.storyline.findUnique({ where: { id }, select: { id: true } }))
  )
    throw throwNotFoundError('That storyline no longer exists.');
  if (type === ReportEntity.Model3D) await getWritableModel3DById(id, { userId, isModerator });
  if (type === ReportEntity.Model3DReview)
    await getWritableModel3DReviewById(id, { userId, isModerator });
  if (
    type === ReportEntity.ServiceOffering &&
    !(await dbRead.serviceOffering.findUnique({ where: { id }, select: { id: true } }))
  )
    throw throwNotFoundError('That service no longer exists.');
  const reportedReview =
    type === ReportEntity.ServiceDealReview ? await readReportedServiceDealReview(id) : null;
  if (type === ReportEntity.ServiceDealReview) {
    if (!reportedReview?.shown) throw throwNotFoundError('That review is not shown.');
    if (reportedReview.buyerId === userId || reportedReview.sellerId === userId)
      throw throwBadRequestError('You cannot report a review of your own deal.');
  }
  // Read here for the author guard; the words it also yields are stamped below the dedupe, as the
  // announcement's are.
  const readReportedText = () =>
    // primary: the author guard, and the text may have been written a moment ago.
    dbWrite.postText.findUnique({
      where: { id },
      select: {
        postId: true,
        userId: true,
        index: true,
        content: true,
        post: { select: { userId: true } },
      },
    });
  const reportedText = type === ReportEntity.PostText ? await readReportedText() : null;
  if (type === ReportEntity.PostText) {
    if (!reportedText) throw throwNotFoundError('That text no longer exists.');
    if (reportedText.userId === userId || reportedText.post.userId === userId)
      throw throwBadRequestError('You cannot report your own text.');
  }
  await assertReportedPlacementIsOnEntity({ type, entityId: id, details: data.details });
  // A Feature Pages comment's delete, edit and refusal read its open reports under lock, so a
  // report on one is open or it is a new row, whoever files it.
  const reportsFeaturePageComment =
    type === ReportEntity.CommentV3 && (await isFeaturePageComment(callerTx ?? dbWrite, id));

  // An image's or a model's mature-content report casts tag votes, unless its reporter may not vote
  // on tags yet. Without them nothing automated acts on it, so, like a crucible's, game's,
  // storyline's or service's, it goes to a moderator like any other reason: deduped, and left Pending.
  // It joins only a report still waiting for one, never an earlier report that was already actioned.
  const castsNoTagVotes =
    !!emailVerificationRequired &&
    data.reason === ReportReason.NSFW &&
    (type === ReportEntity.Image || type === ReportEntity.Model);
  // Filed Actioned, a post's mature-content report only flags the post; a chapter's must reach the
  // queue, where a moderator sees the storyline around it.
  const reportsStorylineChapter =
    type === ReportEntity.Post &&
    data.reason === ReportReason.NSFW &&
    !!(await dbWrite.storylineChapter.findUnique({ where: { postId: id }, select: { id: true } }));
  const awaitsModerator =
    reportsStorylineChapter ||
    type === ReportEntity.Crucible ||
    type === ReportEntity.GameFrameGame ||
    type === ReportEntity.Storyline ||
    type === ReportEntity.ServiceOffering ||
    type === ReportEntity.PostText ||
    type === ReportEntity.ServiceDealReview ||
    castsNoTagVotes;
  // Decides who is paid when the report is actioned, so it is the server's, whatever the client sent.
  // Stamped before the dedupe so a folded-in reporter's `additionalReports` entry carries it too.
  const details = data.details as MixedObject;
  if (castsNoTagVotes) details[NO_REPORT_REWARD_KEY] = true;
  else delete details[NO_REPORT_REWARD_KEY];
  // The server's snapshot of a reported text (stamped below); never one the reporter sent.
  delete details.postText;
  delete details.serviceDealReview;
  const validReport =
    (data.reason !== ReportReason.NSFW || awaitsModerator) && data.reason !== ReportReason.Automated
      ? await validateReportCreation({
          userId,
          reportType: type,
          entityReportId: id,
          reason: data.reason,
          details,
          // Post NSFW reports were filed Actioned: folding into one would never reach the queue. A
          // text can be edited after a ruling, so a later report on it is filed afresh, with the words
          // it is about now.
          pendingOnly:
            castsNoTagVotes ||
            reportsStorylineChapter ||
            type === ReportEntity.PostText ||
            type === ReportEntity.ServiceDealReview ||
            reportsFeaturePageComment ||
            foldIntoPendingOnly,
          whilePending: reportsFeaturePageComment,
          // The scan's report on a Feature Pages comment is what a moderator's dismissal lifts its
          // hide by, and a person's report holds that lift: neither is folded into the other.
          filedBySystem: reportsFeaturePageComment
            ? userId === constants.system.user.id
            : undefined,
          tx: callerTx,
        })
      : null;
  if (validReport) return validReport;

  // 🔴 Stamped HERE, below the dedupe short-circuit, not at the read above: `withAdditionalReport`
  // keeps every key but `reportType`, so a snapshot stamped earlier appends a second copy of the
  // unbounded content to the existing row for a duplicate reporter who wrote nothing.
  //
  // 🔴 From the row, never from `details` — the reporter controls that object, and a snapshot a
  // reporter can author is a snapshot a reporter can forge. The join row cascades on announcement
  // delete, which is instant and self-serve, so without this the fastest way to erase a spam
  // report is to delete the announcement it was about.
  if (reportedAnnouncement) {
    const actions = (reportedAnnouncement.metadata as { actions?: { link?: string }[] } | null)
      ?.actions;
    (data.details as MixedObject).announcement = {
      title: reportedAnnouncement.title,
      content: reportedAnnouncement.content,
      link: actions?.[0]?.link ?? null,
      userId: reportedAnnouncement.userId,
    };
  }

  // The words as reported, from the row and never from `details` (the reporter's to write): the
  // author can still edit or delete the text, and the moderator and a CSAM hold need what was reported.
  if (reportedText)
    (data.details as MixedObject).postText = {
      content: reportedText.content,
      index: reportedText.index,
      postId: reportedText.postId,
    };
  // As a text's: the buyer can still edit the comment, and the seller their reply.
  if (reportedReview)
    (data.details as MixedObject).serviceDealReview = {
      dealId: reportedReview.dealId,
      comment: reportedReview.comment,
      sellerReply: reportedReview.sellerReply,
    };

  let recomputeArticleNsfwLevelId: number | null = null;

  const writeReport = async (tx: Prisma.TransactionClient) => {
    // A deleted comment's placeholder keeps its row, so the link below would take it; its old
    // reports were dropped with it. Held `FOR SHARE` until commit, so a delete waits for this report
    // and drops its link too.
    if (type === ReportEntity.CommentV3) {
      const [comment] = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "CommentV3" WHERE id = ${id} AND "deletedAt" IS NULL FOR SHARE
      `;
      if (!comment) throw throwNotFoundError('That comment no longer exists.');
    }

    // create the report
    const createdReport = await tx.report.create({
      data: {
        ...data,
        userId,
        status: (!awaitsModerator && statusOverrides[data.reason]) || ReportStatus.Pending,
        [type]: {
          create: {
            [reportTypeConnectionMap[type]]: id,
            ...(reportedText ? { postId: reportedText.postId } : {}),
            ...(reportedReview ? { serviceOfferingId: reportedReview.offeringId } : {}),
          },
        },
      },
    });

    // handle NSFW

    if (data.reason === ReportReason.NSFW) {
      switch (type) {
        case ReportEntity.Model:
        case ReportEntity.Image:
          //.creates an ImageRatingRequest if the tags included in the report have a higher nsfwLevel than the current image nsfwLevel
          async function createImageRatingRequest() {
            const tagNames = 'tags' in data.details ? data.details.tags : undefined;
            if (!!tagNames?.length) {
              const image = await dbWrite.image.findFirst({
                where: { id },
                select: { nsfwLevel: true, nsfwLevelLocked: true },
              });
              if (image) {
                const moderated = await getModeratedTags();
                const ratings = moderated
                  .filter((x) => tagNames.includes(x.name))
                  .map((x) => x.nsfwLevel);
                const maxRating = Math.max(...ratings);
                if (maxRating > image.nsfwLevel) {
                  await Promise.all([
                    dbWrite.imageRatingRequest.upsert({
                      where: { imageId_userId: { imageId: id, userId: userId } },
                      create: {
                        nsfwLevel: maxRating,
                        imageId: id,
                        userId: userId,
                        weight: 3,
                      },
                      update: { nsfwLevel: maxRating, status: 'Pending' },
                    }),
                    dbWrite.image.update({ where: { id }, data: { nsfwLevelLocked: false } }),
                  ]);
                }
              }
            }
          }

          if (!castsNoTagVotes) {
            await Promise.all([
              type === ReportEntity.Image && createImageRatingRequest(),
              addTagVotes({
                userId,
                type: type,
                id,
                tags: data.details.tags ?? [],
                isModerator,
                vote: 1,
              }),
            ]);
          }

          break;
        case ReportEntity.Article:
          // Defer the nsfwLevel recompute until after the tx commits so the
          // moderation_floor subquery in updateArticleNsfwLevels can observe
          // the Actioned NSFW report we just created. The recompute queues
          // its own search-index update if the level actually changed.
          recomputeArticleNsfwLevelId = id;
          break;
        case ReportEntity.Post:
          await tx.post.update({ where: { id }, data: { nsfw: true } });
          break;
        case ReportEntity.Model3D:
          // TODO(workstream-Q): wire Model3D tag-vote pipeline once Model3D
          // rating-request infra exists. For now we just flip the nsfw flag
          // mirror of Post.
          await tx.model3D.update({ where: { id }, data: { nsfw: true } });
          break;
      }
    }

    // handle TOS violations
    if (data.reason === ReportReason.TOSViolation)
      switch (type) {
        case ReportEntity.Image:
          // Best-effort hide of the reported image. This isn't a toggle, but the
          // reporter may already have the image hidden → P2002 on the
          // (userId, imageId) PK. The desired end-state (image hidden) already
          // holds, so swallow it instead of 500ing the whole report mutation.
          await dbWrite.imageEngagement
            .create({
              data: {
                imageId: id,
                userId,
                type: ImageEngagementType.Hide,
              },
            })
            .catch((error) => {
              if (!isPrismaUniqueViolation(error)) throw error;
            });
          break;
      }

    return createdReport;
  };
  const createdReport = callerTx
    ? await writeReport(callerTx)
    : await dbWrite.$transaction(writeReport);

  // Runs after the tx commits so the subquery in updateArticleNsfwLevels
  // picks up the newly-Actioned NSFW report we just inserted.
  if (recomputeArticleNsfwLevelId !== null) {
    await updateArticleNsfwLevels([recomputeArticleNsfwLevelId]);
  }

  return createdReport;
};

export const getReportByIds = <TSelect extends Prisma.ReportSelect>({
  ids,
  select,
}: {
  ids: number[];
  select: TSelect;
}) => {
  return dbRead.report.findMany({ where: { id: { in: ids } }, select });
};

/** On a CSAM path, the reported account and an image's owner are not rewarded for its reports. */
export function csamReportRewardExclusions(
  reportedUserId: number | undefined,
  imageReports: { reportId: number; image: { userId: number } }[]
) {
  const owners = new Map(imageReports.map((report) => [report.reportId, report.image.userId]));
  return (reportId: number) =>
    [reportedUserId, owners.get(reportId)].filter((id): id is number => id !== undefined);
}

export async function bulkSetReportStatus({
  ids,
  status,
  userId,
  ip,
  noRewardFor = () => [],
  paysNoReporter = () => false,
  rewardRemovedReporters = true,
  fromStatus,
}: {
  ids: number[];
  status: ReportStatus;
  userId: number;
  ip?: string;
  /** Reporters of a report who get no reward for it; the report is still actioned. */
  noRewardFor?: (reportId: number) => readonly number[];
  /** Reports actioned with no reporter rewarded. */
  paysNoReporter?: (reportId: number) => boolean;
  rewardRemovedReporters?: boolean;
  /** Moves only the reports in this status; any other is left as it is. */
  fromStatus?: ReportStatus;
}) {
  if (!ids.length) return [];

  // Banned or deleted reporters, read before the status moves: a failure here leaves every report
  // where it was, rather than actioned with nobody paid. On the primary: a ban from moments ago may
  // not have reached a replica.
  const removedIds =
    status === ReportStatus.Actioned && !rewardRemovedReporters
      ? await removedReporterIds(ids)
      : new Set<number>();

  // Only a set holding a report on a Feature Pages comment reads the mirror table, so every other
  // set runs as before, whatever this environment has of that table.
  const touchesFeaturePages =
    status === ReportStatus.Unactioned &&
    (
      await dbWrite.$queryRaw<{ found: number }[]>`
        SELECT 1 AS found FROM "CommentV3Report" cr JOIN "CommentV3" c ON c.id = cr."commentId"
        WHERE cr."reportId" = ANY(${ids}::int[]) AND c."entityType"::text = 'featurePage'
        LIMIT 1`
    ).length > 0;

  // One guarded statement on the primary, as the moderator app's `setReportStatus` writes it: a
  // report another path has already moved to `status` matches nothing, so it is not rewritten and
  // its reporters are not paid a second time. Who is paid comes from the rows this changed.
  const reports = await dbWrite.$queryRaw<
    { id: number; userId: number; alsoReportedBy: number[]; details: Prisma.JsonValue }[]
  >`
    UPDATE "Report"
    SET
      status = ${status}::"ReportStatus",
      "statusSetAt" = ${new Date()},
      "statusSetBy" = ${userId},
      "previouslyReviewedCount" = ${
        status === ReportStatus.Actioned
          ? Prisma.sql`coalesce(array_length("alsoReportedBy", 1), 0) + 1`
          : Prisma.sql`"previouslyReviewedCount"`
      }
    WHERE id = ANY(${ids}::int[]) AND status != ${status}::"ReportStatus"
      ${fromStatus ? Prisma.sql`AND status = ${fromStatus}::"ReportStatus"` : Prisma.empty}
      ${
        // A batch lifts no scan hide: the scan's report on its hide waits for its own dismissal.
        touchesFeaturePages
          ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "FeaturePageCommentMirror" m
              WHERE m."scanHideReportId" = "Report".id)`
          : Prisma.empty
      }
    RETURNING id, "userId", "alsoReportedBy", details
  `;

  // Track mod activity in the background
  trackModReports({ ids, userId: userId });

  // If we're actioning reports, we need to reward the users who reported them
  if (status === ReportStatus.Actioned) {
    const prepReports = reports.map((report) => {
      if (paysNoReporter(report.id)) return { id: report.id, userIds: [] };
      const excluded = [...noRewardFor(report.id), ...reportersWithoutReward(report)];
      return {
        id: report.id,
        userIds: [report.userId, ...report.alsoReportedBy].filter(
          (id) => !removedIds.has(id) && !excluded.includes(id)
        ),
      };
    });

    await Promise.allSettled(
      prepReports.flatMap((report) =>
        report.userIds.map((userId) =>
          reportAcceptedReward.apply({ userId, reportId: report.id }, { ip })
        )
      )
    );
  }
  return reports.map((r) => r.id);
}

/** The banned or deleted reporters of these reports, filers and co-reporters. */
async function removedReporterIds(reportIds: number[]) {
  const reports = await dbWrite.$queryRaw<{ userId: number; alsoReportedBy: number[] }[]>`
    SELECT "userId", "alsoReportedBy" FROM "Report" WHERE id = ANY(${reportIds}::int[])
  `;
  const reporterIds = [...new Set(reports.flatMap((r) => [r.userId, ...r.alsoReportedBy]))];
  if (!reporterIds.length) return new Set<number>();
  const removed = await dbWrite.user.findMany({
    where: {
      id: { in: reporterIds },
      OR: [{ bannedAt: { not: null } }, { deletedAt: { not: null } }],
    },
    select: { id: true },
  });
  return new Set(removed.map((user) => user.id));
}

// #region [helpers]
function trackModReports({ ids, userId }: { ids: number[]; userId: number }) {
  Promise.all(
    ids.map((id) =>
      trackModActivity(userId, {
        entityType: 'report',
        entityId: id,
        activity: 'review',
      })
    )
  );
}

// #endregion

export function getRecentAppealsByUserId({ userId }: { userId: number }) {
  return dbRead.appeal.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 10,
  });
}

export function getLatestAppeal({
  entityType,
  entityId,
  userId,
}: {
  entityType: EntityType;
  entityId: number;
  userId: number;
}) {
  return dbRead.appeal.findFirst({
    // In-app appeals only: a site-form appeal on the same entity is a different request.
    where: { entityType, entityId, userId, category: null },
    orderBy: { id: 'desc' },
    select: { id: true, status: true, resolvedAt: true },
  });
}

export async function reopenAppeal({
  id,
  message,
  context,
}: {
  id: number;
  message: string;
  /** null clears the stored context; omitted leaves it. */
  context?: LockReviewContext | null;
}) {
  try {
    return await dbWrite.appeal.update({
      // Image appeals go through `createEntityAppeal`, whose row lock refuses an image carrying the
      // moderator-only review flag. A reopen has no such check, so it must never reach an image.
      where: { id, entityType: { not: EntityType.Image }, category: null },
      data: {
        status: AppealStatus.Pending,
        appealMessage: message,
        // Restamp: the moderator queue sorts on createdAt, so the old stamp would rank a stale row first.
        createdAt: new Date(),
        resolvedAt: null,
        resolvedBy: null,
        resolvedMessage: null,
        // This row is returned to the appellant, so the previous ruling's moderator-only fields go.
        resolvedReason: null,
        internalNotes: null,
        ...(context !== undefined && { context: context ?? Prisma.DbNull }),
      },
    });
  } catch (error) {
    // Another of the owner's rows went Pending meanwhile: one may be pending at a time.
    if (isPrismaUniqueViolation(error))
      throw throwBadRequestError('Your request is already under review.');
    throw error;
  }
}

const lockReviewWhere = {
  context: { path: ['kind'], equals: LOCK_REVIEW_KIND },
} satisfies Prisma.AppealWhereInput;

export function getAppealCount({
  userId,
  status,
  startDate,
}: {
  userId: number;
  status: AppealStatus[];
  startDate?: Date;
}) {
  return dbRead.appeal.count({
    where: {
      userId,
      status: { in: status },
      createdAt: { gte: startDate },
      // Site-form appeals carry no fee and never count toward one.
      category: null,
      // Waiting on review because the content was removed first is not the user's doing.
      NOT: { status: AppealStatus.Pending, entityRemovedAt: { not: null } },
      // A request to unlock a setting is not a dispute of a removal.
      AND: [{ OR: [{ context: { equals: Prisma.AnyNull } }, { NOT: lockReviewWhere }] }],
    },
  });
}

function getAppealById({ id, select }: GetByIdInput & { select?: Prisma.AppealSelect }) {
  return dbRead.appeal.findUnique({ where: { id }, select });
}

export async function getAppealDetails({
  id,
  userId,
  isModerator,
}: GetByIdInput & { userId: number; isModerator?: boolean }) {
  const appeal = await getAppealById({
    id,
    select: {
      id: true,
      userId: true,
      entityType: true,
      entityId: true,
      status: true,
      appealMessage: true,
      createdAt: true,
      updatedAt: true,
      resolvedAt: true,
      resolvedMessage: true,
      resolvedBy: isModerator,
      internalNotes: isModerator,
    },
  });
  // Not found for someone else's appeal too, so ids can't be probed.
  if (!appeal || (!isModerator && appeal.userId !== userId))
    throw throwNotFoundError('Appeal not found');

  // Get details based on entityType
  let entityDetails: MixedObject | null = null;
  switch (appeal.entityType) {
    case EntityType.Image:
      entityDetails = await dbRead.image.findUnique({
        where: { id: appeal.entityId },
        // An appealed image is a removed or blocked one: its media goes to moderators only.
        select: { id: true, url: !!isModerator, userId: true },
      });
      break;
    case EntityType.Model:
      entityDetails = await dbRead.model.findUnique({
        where: { id: appeal.entityId },
        select: { id: true, name: true, userId: true },
      });
      break;
    case EntityType.Bounty:
      entityDetails = await dbRead.bounty.findUnique({
        where: { id: appeal.entityId },
        select: { id: true, name: true, userId: true },
      });
      break;
    default:
      // Do nothing
      break;
  }

  return { ...appeal, entityDetails };
}

/** The fee for an appeal past the free ones, and for a minor-flag review request past the free ones. */
export const APPEAL_FEE = 100;

const APPEAL_FEE_DECLINED = 'There was an error creating the appeal transaction.';

/** Every appeal fee's external id starts with this, so a refund by prefix can tell it apart. */
export const isAppealPrefix = (prefix: string) => prefix.startsWith('appeal-');

/**
 * Charges the appeal fee once for a client key, then records it once, under the key's lock: the
 * keyed charge path (`chargeByPrefix`, then `recordKeyedCharge`). A retry with the same key reuses
 * the charge and, once recorded, returns the first record. A record that fails refunds the charge
 * (up to `refundAttempts` times, every leg under the prefix) and throws `recordFailed(error)`.
 */
export async function chargeAndRecordAppealFee<T>({
  prefix,
  userId,
  buzzType,
  description,
  declinedMessage = APPEAL_FEE_DECLINED,
  findRecorded,
  record,
  recordFailed,
  refundAttempts,
}: {
  prefix: string;
  userId: number;
  buzzType: BuzzSpendType;
  /** The charge's description; the refund's is "Refund " plus it, lowercased first letter. */
  description: string;
  /** What the user is told when the ledger declines the charge. */
  declinedMessage?: string;
  findRecorded: (tx: Prisma.TransactionClient) => Promise<T | null | undefined>;
  record: (tx: Prisma.TransactionClient) => Promise<T>;
  recordFailed?: (error: unknown) => unknown;
  refundAttempts?: number;
}): Promise<T> {
  // Imported here, not at the top: this module is in the image.service import cycle, and a static
  // import pulls these into it.
  const { chargeByPrefix, prefixWasRefunded } = await import('~/server/services/buzz-keyed-charge');
  const { CHARGE_LOCKED_READ, CHARGE_LOCKED_REFUND, recordKeyedCharge } = await import(
    '~/server/services/buzz-charge-lock'
  );
  const { refundAllLegsByPrefix } = await import('~/server/services/buzz-prefix-refund');
  const feeContext = { userId, amount: APPEAL_FEE };
  await chargeByPrefix(prefix, feeContext, {
    reusable: true,
    expected: {
      amount: APPEAL_FEE,
      fromAccountId: userId,
      fromAccountTypes: [buzzType],
      toAccountId: 0,
      type: TransactionType.Appeal,
    },
    charge: () =>
      createMultiAccountBuzzTransaction({
        amount: APPEAL_FEE,
        fromAccountId: userId,
        toAccountId: 0,
        type: TransactionType.Appeal,
        fromAccountTypes: [buzzType],
        description,
        externalTransactionIdPrefix: prefix,
      }),
    declined: () => new TRPCError({ code: 'BAD_REQUEST', message: declinedMessage }),
  });
  return recordKeyedCharge(prefix, feeContext, {
    findRecorded,
    isRefunded: () => prefixWasRefunded(prefix, feeContext, CHARGE_LOCKED_READ),
    record,
    refund: async () => {
      const { refundedLegs, alreadyRefundedLegs } = await refundAllLegsByPrefix(
        { externalTransactionIdPrefix: prefix, description: `Refund ${lowerFirst(description)}` },
        { refund: CHARGE_LOCKED_REFUND, read: CHARGE_LOCKED_READ }
      );
      // The charge just succeeded, so a prefix listing no legs is a lagging ledger, not a settled fee.
      if (refundedLegs + alreadyRefundedLegs === 0)
        throw new Error(`No appeal fee charge is listed under ${prefix}`);
    },
    recordFailed,
    refundAttempts,
  });
}

/**
 * Refunds a recorded appeal-prefixed fee once. Under the fee's key lock, and only the legs the
 * ledger shows with no refund yet, so two callers (or a retry after a crash between the refund and
 * the caller's own marker) never refund a leg twice, and a prefix with one leg already refunded
 * still gets the rest back. `refunded: false` means every leg already was. A prefix listing no
 * legs throws: a lagging read must not mark a charged fee as settled.
 */
export async function refundAppealFeeOnce({
  prefix,
  userId,
  description,
}: {
  prefix: string;
  userId: number;
  description: string;
}): Promise<{ refunded: boolean }> {
  const { getPrefixRefundState, refundAllLegsByPrefix } = await import(
    '~/server/services/buzz-prefix-refund'
  );
  const { CHARGE_LOCKED_READ, CHARGE_LOCKED_REFUND, withChargeKeyLock } = await import(
    '~/server/services/buzz-charge-lock'
  );
  const feeContext = { userId, amount: APPEAL_FEE };
  return withChargeKeyLock(prefix, feeContext, async () => {
    const { reversed, missing } = await getPrefixRefundState(prefix, CHARGE_LOCKED_READ);
    if (!reversed.length && !missing.length)
      throw new Error(`No appeal fee charge is listed under ${prefix}`);
    if (!missing.length) return { refunded: false };
    const { refundedLegs } = await refundAllLegsByPrefix(
      { externalTransactionIdPrefix: prefix, description },
      { refund: CHARGE_LOCKED_REFUND, read: CHARGE_LOCKED_READ }
    );
    return { refunded: refundedLegs > 0 };
  });
}

// The failure path refunds by this prefix, so two submits in the same millisecond must not share it.
const getAppealPrefix = (userId: number) =>
  `appeal-${userId}-${new Date().getTime()}-${randomUUID().slice(0, 8)}`;

/**
 * The appeal fee's external id prefix for one appeal. With the client's key (a uuid, minted once per
 * appeal and resent on its retries) it is the same on every retry, so the ledger holds one charge
 * for it. The user comes first, then the appealed entity, so a key can only ever name this user's
 * fee for this entity. `appeal-k-` keeps it apart from the keyless form (`appeal-<userId>-…`), which
 * a prefix lookup or refund could otherwise match. Still `appeal-`, so `refundAppealFee` refunds it
 * by prefix.
 */
export function appealFeeTransactionPrefix(
  userId: number,
  entityType: EntityType,
  entityId: number,
  idempotencyKey: string | undefined
) {
  return idempotencyKey
    ? `appeal-k-${userId}-${entityType}-${entityId}-${idempotencyKey}`
    : getAppealPrefix(userId);
}

export async function createEntityAppeal({
  entityId,
  entityType,
  message,
  userId,
  buzzType,
  skipFee,
  context,
  idempotencyKey,
}: Omit<CreateEntityAppealInput, 'locks'> & {
  userId: number;
  buzzType: BuzzSpendType;
  skipFee?: boolean;
  context?: LockReviewContext;
}) {
  let buzzTransactionId: string | null = null;

  const writeAppeal = async (tx: Prisma.TransactionClient, feeTransactionId: string | null) => {
    switch (entityType) {
      case EntityType.Image: {
        // The handler refuses any flagged image off a replica read. This re-checks the
        // moderator-only flag and a CSAM block under the row lock, so one set in between is never
        // overwritten.
        const updated = await tx.$executeRaw`
          UPDATE "Image" SET "needsReview" = 'appeal', "updatedAt" = now()
          WHERE id = ${entityId} AND "needsReview" IS DISTINCT FROM 'csam'
            AND (${csamBlockedSql()}) IS NOT TRUE
        `;
        if (!updated) throw throwBadRequestError(IMAGE_NOT_APPEALABLE);
        break;
      }
      default:
        // Do nothing
        break;
    }

    return tx.appeal.create({
      data: {
        entityId,
        entityType,
        appealMessage: message,
        userId,
        buzzTransactionId: feeTransactionId,
        context,
      },
    });
  };

  if (!skipFee) {
    // check if user has more than 3 pending or rejected appeal in the last 30 days
    const appealsCount = await getAppealCount({
      userId,
      startDate: dayjs().subtract(30, 'days').toDate(),
      status: [AppealStatus.Pending, AppealStatus.Rejected],
    });

    if (appealsCount >= 3) {
      const charge = (prefix: string) =>
        createMultiAccountBuzzTransaction({
          amount: APPEAL_FEE,
          fromAccountId: userId,
          toAccountId: 0,
          type: TransactionType.Appeal,
          fromAccountTypes: [buzzType],
          description: `Appeal fee for ${entityType} ${entityId}`,
          externalTransactionIdPrefix: prefix,
        });

      if (idempotencyKey !== undefined) {
        // Charged once per appeal across the user's retries, then recorded once under the key's
        // lock. Imported here, not at the top: this module is in the image.service import cycle.
        const { ROUTINE_REFUSAL_REFUND_ATTEMPTS } = await import(
          '~/server/services/buzz-charge-lock'
        );
        const prefix = appealFeeTransactionPrefix(userId, entityType, entityId, idempotencyKey);
        return chargeAndRecordAppealFee({
          prefix,
          userId,
          buzzType,
          description: `Appeal fee for ${entityType} ${entityId}`,
          findRecorded: (tx) =>
            tx.appeal.findFirst({ where: { userId, buzzTransactionId: prefix } }),
          record: (tx) => writeAppeal(tx, prefix),
          // Lost the race on the one-Pending-appeal-per-entity index to a concurrent submit.
          recordFailed: (error) =>
            isPrismaUniqueViolation(error)
              ? new TRPCError({ code: 'BAD_REQUEST', message: APPEAL_ALREADY_PENDING })
              : error,
          // Already pending and IMAGE_NOT_APPEALABLE are routine, and a retry is then refused by the
          // handler before it reaches the charge, so the refund is retried here. Worst case: the
          // record transaction (45s) plus three refund transactions (31s each) and the pauses, ~140s.
          refundAttempts: ROUTINE_REFUSAL_REFUND_ATTEMPTS,
        });
      }

      const prefix = appealFeeTransactionPrefix(userId, entityType, entityId, undefined);
      const data = await withRetries(() => charge(prefix));

      if (data.transactionCount === 0) {
        throw new Error('There was an error creating the appeal transaction.');
      }

      buzzTransactionId = prefix;
    }
  }

  try {
    const appeal = await dbWrite.$transaction((tx) => writeAppeal(tx, buzzTransactionId));

    return appeal;
  } catch (error) {
    if (buzzTransactionId) {
      const prefix = buzzTransactionId;
      try {
        // Retries only when the request provably never landed: retrying a timed-out refund can
        // refund twice, and the log below covers the case where it did not land.
        await refundMultiAccountTransaction(
          {
            externalTransactionIdPrefix: prefix,
            description: `Refund appeal fee for ${entityType} ${entityId}`,
          },
          { shouldRetry: isSafeToRetry }
        );
      } catch (refundError) {
        // No appeal row was written, so nothing else records that this user is owed the fee.
        logToAxiom({
          type: 'error',
          name: 'create-entity-appeal',
          message: 'Failed to refund appeal fee',
          userId,
          entityType,
          entityId,
          buzzTransactionId: prefix,
          error: (refundError as Error).message,
        });
      }
    }
    // Lost the race on the one-Pending-appeal-per-entity index to a concurrent submit.
    if (isPrismaUniqueViolation(error)) throw throwBadRequestError(APPEAL_ALREADY_PENDING);
    throw error;
  }
}

// Display label + (when the entity is publicly reachable) a link for an
// appealed item, surfaced in the resolution email. Entity types with no public
// URL fall back to a label-only reference.
export function appealEntityLink(
  entityType: EntityType,
  entityId: number,
  color?: ColorDomain
): { url?: string; label: string } {
  const base = getBaseUrl(color);
  switch (entityType) {
    case EntityType.Image:
      return { url: `${base}/images/${entityId}`, label: `Image #${entityId}` };
    case EntityType.Model:
      return { url: `${base}/models/${entityId}`, label: `Model #${entityId}` };
    case EntityType.Bounty:
      return { url: `${base}/bounties/${entityId}`, label: `Bounty #${entityId}` };
    case EntityType.Storyline:
      return { url: `${base}/storylines/${entityId}`, label: `Storyline #${entityId}` };
    default:
      return { label: `${entityType} #${entityId}` };
  }
}

/**
 * Resolves each appealed item's email-link domain: `.red` unless civitai.com serves its rating.
 * `.red` serves every level, so a missing row or failed read must also land there, not on the request host.
 */
async function appealLinkColors(
  appeals: { entityType: EntityType; entityId: number }[]
): Promise<(appeal: { entityType: EntityType; entityId: number }) => ColorDomain | undefined> {
  const rated = [EntityType.Image, EntityType.Model, EntityType.Bounty] as const;
  const comServable = new Set<string>();
  await Promise.all(
    rated.map(async (entityType) => {
      const ids = [
        ...new Set(appeals.filter((a) => a.entityType === entityType).map((a) => a.entityId)),
      ];
      if (!ids.length) return;
      const where = { id: { in: ids } };
      const select = { id: true, nsfwLevel: true } as const;
      const read: Promise<{ id: number; nsfwLevel: number; nsfw?: boolean }[]> =
        entityType === EntityType.Image
          ? dbRead.image.findMany({ where, select })
          : entityType === EntityType.Model
          ? dbRead.model.findMany({ where, select })
          : // A creator's mature mark sends a bounty off .com whatever its images are rated.
            dbRead.bounty.findMany({ where, select: { ...select, nsfw: true } });
      const rows = await read.catch(() => []);
      for (const row of rows)
        if (!row.nsfw && isRatingWithinCap(row.nsfwLevel, sfwBrowsingLevelsFlag))
          comServable.add(`${entityType}:${row.id}`);
    })
  );
  return ({ entityType, entityId }) =>
    !(rated as readonly EntityType[]).includes(entityType) ||
    comServable.has(`${entityType}:${entityId}`)
      ? undefined
      : 'red';
}

type AppealFeeRef = {
  id: number;
  entityType: EntityType;
  entityId: number;
  buzzTransactionId: string;
};

async function refundAppealFee(appeal: AppealFeeRef) {
  if (isAppealPrefix(appeal.buzzTransactionId)) {
    // A timed-out refund may still land, so only a request that never reached Buzz is retried.
    await refundMultiAccountTransaction(
      {
        externalTransactionIdPrefix: appeal.buzzTransactionId,
        description: `Refund appeal fee for ${appeal.entityType} ${appeal.entityId}`,
      },
      { shouldRetry: isSafeToRetry }
    );
  } else {
    await refundTransaction(
      appeal.buzzTransactionId,
      `Refunded appeal ${appeal.id} for ${appeal.entityType} ${appeal.entityId}`
    );
  }
}

type ClaimedOrphan = Omit<AppealFeeRef, 'buzzTransactionId'> & {
  userId: number;
  buzzTransactionId: string | null;
};

type OrphanCandidate = ClaimedOrphan & {
  createdAt: Date;
  userDeleted: boolean;
  // Set only for a soft-deleted model: whether the appellant deleted it. Otherwise ClickHouse decides.
  modelDeletedByAppellant?: boolean | null;
};

/**
 * Appeals whose appellant deleted the entity after filing. `null` when ClickHouse cannot answer,
 * so the caller routes everything for review rather than closing an appeal it cannot classify.
 */
async function getOwnerDeletedAppealIds(candidates: OrphanCandidate[]) {
  if (!candidates.length) return new Set<number>();
  if (!clickhouse) return null;

  const idsOf = (type: EntityType) => [
    ...new Set(candidates.filter((a) => a.entityType === type).map((a) => a.entityId)),
  ];
  const imageIds = idsOf(EntityType.Image);
  const modelIds = idsOf(EntityType.Model);
  type DeleteEvent = { entityId: number | string; userId: number | string; t: number | string };

  try {
    const [imageDeletes, modelDeletes] = await Promise.all([
      imageIds.length
        ? clickhouse.$query<DeleteEvent>`
            SELECT imageId AS entityId, userId, toUnixTimestamp(time) AS t
            FROM images WHERE type = 'Delete' AND imageId IN (${imageIds})
          `
        : [],
      modelIds.length
        ? clickhouse.$query<DeleteEvent>`
            SELECT modelId AS entityId, userId, toUnixTimestamp(time) AS t
            FROM modelEvents WHERE type IN ('Delete', 'PermanentDelete') AND modelId IN (${modelIds})
          `
        : [],
    ]);
    const deletes = [
      ...imageDeletes.map((e) => ({ ...e, entityType: EntityType.Image })),
      ...modelDeletes.map((e) => ({ ...e, entityType: EntityType.Model })),
    ];

    return new Set(
      candidates
        .filter((a) =>
          deletes.some(
            (e) =>
              e.entityType === a.entityType &&
              Number(e.entityId) === a.entityId &&
              Number(e.userId) === a.userId &&
              Number(e.t) >= Math.floor(a.createdAt.getTime() / 1000)
          )
        )
        .map((a) => a.id)
    );
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'void-orphaned-appeals',
      message: 'Owner-delete lookup failed; routing orphans for review',
      error: (e as Error).message,
    });
    return null;
  }
}

// Keep in step with `appealExcluded` in the moderator app's removed-appeals.service.ts.
export async function getAppealExcludedIds({
  imageIds,
  userIds,
}: {
  imageIds: number[];
  userIds: number[];
}) {
  const [images, users] = await Promise.all([
    imageIds.length
      ? dbWrite.$queryRaw<{ id: number }[]>`
          SELECT c.id FROM unnest(${imageIds}::int[]) AS c(id)
          WHERE c.id::text IN (
            SELECT CASE jsonb_typeof(e) WHEN 'object' THEN e->>'id' ELSE e#>>'{}' END
            FROM "CsamReport" cr, jsonb_array_elements(cr.images) e
          )
        `
      : [],
    dbWrite.$queryRaw<{ id: number }[]>`
      SELECT c.id FROM unnest(${userIds}::int[]) AS c(id)
      WHERE EXISTS (SELECT 1 FROM "CsamReport" cr WHERE cr."userId" = c.id)
        OR EXISTS (
          SELECT 1 FROM "UserReport" ur JOIN "Report" r ON r.id = ur."reportId"
          WHERE ur."userId" = c.id AND r.reason = 'CSAM'
        )
        OR EXISTS (SELECT 1 FROM "Image" o WHERE o."userId" = c.id AND ${csamBlockedSql('o')})
    `,
  ]);
  return { images: new Set(images.map((r) => r.id)), users: new Set(users.map((r) => r.id)) };
}

/**
 * The images whose appealable-looking block is refused anyway: the appeal flow excludes the image or
 * its owner. The endpoint, the owner's image page and the
 * removed-images list all read this. The owner query runs even with no images.
 */
export async function getAppealRefusedImageIds({
  imageIds,
  userId,
}: {
  imageIds: number[];
  userId: number;
}) {
  const excluded = await getAppealExcludedIds({ imageIds, userIds: [userId] });
  if (excluded.users.has(userId)) return new Set(imageIds);
  return new Set(imageIds.filter((id) => excluded.images.has(id)));
}

export async function isImageAppealRefused({
  imageId,
  userId,
}: {
  imageId: number;
  userId: number;
}) {
  return (await getAppealRefusedImageIds({ imageIds: [imageId], userId })).has(imageId);
}

/**
 * Whether the owner's page shows the appeal prompt. An image with a pending or decided appeal shows
 * it; the prompt then says the appeal is under review or the decision stands, as the endpoint's
 * refusal does. Anyone else's image reads as no.
 */
export async function canAppealOwnImage({ imageId, userId }: { imageId: number; userId: number }) {
  const [image] = await dbWrite.$queryRaw<
    { blockedFor: string | null; needsReview: string | null }[]
  >`
    SELECT "blockedFor", "needsReview" FROM "Image" WHERE id = ${imageId} AND "userId" = ${userId}
  `;
  if (!image || !isAppealableImage(image)) return false;
  const latest = await getLatestAppeal({ entityType: EntityType.Image, entityId: imageId, userId });
  if (getAppealRefusal(EntityType.Image, latest)) return true;
  return !(await isImageAppealRefused({ imageId, userId }));
}

// Re-checks Pending and the stamp so a moderator who resolved the appeal since the pick wins.
function closeOrphans(ids: number[], reason: string | null) {
  if (!ids.length) return Promise.resolve([] as ClaimedOrphan[]);
  return dbWrite.$queryRaw<ClaimedOrphan[]>`
    UPDATE "Appeal"
    SET status = 'Void'::"AppealStatus", "resolvedReason" = ${reason},
      "resolvedAt" = now(), "updatedAt" = now()
    WHERE id = ANY(${ids})
      AND status = 'Pending'::"AppealStatus" AND "entityRemovedAt" IS NULL
    RETURNING id, "userId", "entityType", "entityId", "buzzTransactionId"
  `;
}

/** How long an appeal routed for review waits for a moderator before it is closed and refunded. */
export const ROUTED_APPEAL_REVIEW_DAYS = 30;

function closeUnreviewedAppeals(limit: number) {
  return dbWrite.$queryRaw<ClaimedOrphan[]>`
    UPDATE "Appeal"
    SET status = 'Void'::"AppealStatus", "resolvedReason" = ${
      OrphanedAppealReason.RemovedBeforeReview
    },
      "resolvedAt" = now(), "updatedAt" = now()
    WHERE id IN (
      SELECT id FROM "Appeal"
      WHERE status = 'Pending'::"AppealStatus"
        -- Only images are routed for review; another type routed later needs its own decision here.
        AND "entityType" = 'Image'::"EntityType"
        AND "entityRemovedAt" <= now() - make_interval(days => ${Prisma.raw(
          String(ROUTED_APPEAL_REVIEW_DAYS)
        )})
      LIMIT ${limit}
    ) AND status = 'Pending'::"AppealStatus"
    RETURNING id, "userId", "entityType", "entityId", "buzzTransactionId"
  `;
}

/**
 * A Pending appeal on an image dismissed from the CSAM review queue: the review flag stays on, so no
 * appeals queue lists it. Closed `ROUTED_APPEAL_REVIEW_DAYS` after it was filed, as an unreviewed one;
 * one `closedSilently` gets no refund and no notice, and one whose owner is deleted no notice.
 */
function closeDismissedReviewAppeals(limit: number) {
  const appellantHoldsCsamBlock = Prisma.sql`EXISTS (
    SELECT 1 FROM "Image" o WHERE o."userId" = "Appeal"."userId" AND ${csamBlockedSql('o')}
  )`;
  return dbWrite.$queryRaw<(ClaimedOrphan & { closedSilently: boolean; ownerDeleted: boolean })[]>`
    UPDATE "Appeal"
    SET status = 'Void'::"AppealStatus", "resolvedReason" = ${
      OrphanedAppealReason.RemovedBeforeReview
    },
      "resolvedAt" = now(), "updatedAt" = now()
    WHERE id IN (
      SELECT a.id FROM "Appeal" a
      JOIN "Image" i ON i.id = a."entityId"
      WHERE a.status = 'Pending'::"AppealStatus"
        AND a."entityType" = 'Image'::"EntityType"
        AND a."createdAt" <= now() - make_interval(days => ${Prisma.raw(
          String(ROUTED_APPEAL_REVIEW_DAYS)
        )})
        AND i."needsReview" = 'csam'
        AND EXISTS (
          SELECT 1 FROM "CsamQueueSetAside" s WHERE s."imageId" = i.id AND s.outcome = 'Dismissed'
        )
      LIMIT ${limit}
    ) AND status = 'Pending'::"AppealStatus"
    RETURNING id, "userId", "entityType", "entityId", "buzzTransactionId",
      (
        ${appellantHoldsCsamBlock}
        OR EXISTS (
          SELECT 1 FROM "UserReport" ur JOIN "Report" r ON r.id = ur."reportId"
          WHERE ur."userId" = "Appeal"."userId" AND r.reason = 'CSAM'
        )
      ) AS "closedSilently",
      EXISTS (
        SELECT 1 FROM "User" u WHERE u.id = "Appeal"."userId" AND u."deletedAt" IS NOT NULL
      ) AS "ownerDeleted"
  `;
}

/** ModActivity row for a notice not sent. Ids only. */
export const DEFERRED_NOTICE_WITHHELD_ACTIVITY = 'deferredNoticeWithheld';

/** Users whose notice is not sent. Read on the primary; a failed read returns all of them. */
async function usersWithNoticeWithheld(userIds: number[]): Promise<Set<number>> {
  if (!userIds.length) return new Set();
  try {
    const rows = await dbWrite.$queryRaw<{ userId: number }[]>`
      SELECT "userId" FROM "CsamReport" WHERE "userId" = ANY(${userIds}::int[])
      UNION
      SELECT u.id FROM "CsamReport" c, unnest(${userIds}::int[]) AS u(id)
      WHERE c.details ->> 'secondaryUserId' = u.id::text
    `;
    return new Set(rows.map((r) => r.userId));
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'deferred-notice-withheld-check',
      message: (e as Error).message,
    });
    return new Set(userIds);
  }
}

function routeOrphansForReview(ids: number[]) {
  if (!ids.length) return Promise.resolve([] as ClaimedOrphan[]);
  return dbWrite.$queryRaw<ClaimedOrphan[]>`
    UPDATE "Appeal"
    SET "entityRemovedAt" = now(), "updatedAt" = now()
    WHERE id = ANY(${ids})
      AND status = 'Pending'::"AppealStatus" AND "entityRemovedAt" IS NULL
    RETURNING id, "userId", "entityType", "entityId", "buzzTransactionId"
  `;
}

async function refundOrphan(appeal: ClaimedOrphan) {
  const { buzzTransactionId } = appeal;
  if (!buzzTransactionId) return { refunded: false, failed: false };
  try {
    await refundAppealFee({ ...appeal, buzzTransactionId });
    return { refunded: true, failed: false };
  } catch (e) {
    // The appeal is already Void and will not be swept again: this is the only record that the
    // user is still owed the fee.
    logToAxiom({
      type: 'error',
      name: 'void-orphaned-appeals',
      message: 'Failed to refund appeal fee',
      appealId: appeal.id,
      userId: appeal.userId,
      buzzTransactionId,
      error: (e as Error).message,
    });
    return { refunded: false, failed: true };
  }
}

export function notifyOrphanedAppeal(
  appeal: Pick<ClaimedOrphan, 'id' | 'userId' | 'entityType' | 'entityId'>,
  outcome: OrphanedAppealOutcome,
  refunded = false
) {
  return createNotification({
    userId: appeal.userId,
    type: 'entity-appeal-content-removed',
    category: NotificationCategory.Moderation,
    // The worker drops a repeated key, so the outcome is part of it: a closing notice after
    // "under-review" would never arrive.
    key: `entity-appeal-content-removed:${appeal.id}:${outcome}`,
    details: { entityType: appeal.entityType, entityId: appeal.entityId, outcome, refunded },
  });
}

/**
 * Closes the deleter's pending appeals on entities they just deleted, as the sweep does for an
 * owner delete it can see. Best-effort: the delete already happened, so failures are logged, not thrown.
 */
export async function closeAppealsDeletedByOwner({
  entityType,
  entityIds,
  ownerId,
}: {
  entityType: EntityType;
  entityIds: number[];
  ownerId: number;
}) {
  if (!entityIds.length) return;
  const logFailure = (e: unknown, extra: Record<string, unknown>) =>
    logToAxiom({
      type: 'error',
      name: 'close-appeals-deleted-by-owner',
      message: 'Failed to close appeals on deleted content',
      entityType,
      entityIds,
      ownerId,
      ...extra,
      error: (e as Error).message,
    });

  let closed: ClaimedOrphan[];
  try {
    // An appeal the sweep routed between the delete and now is still closed: the owner deleted it.
    closed = await dbWrite.$queryRaw<ClaimedOrphan[]>`
      UPDATE "Appeal"
      SET status = 'Void'::"AppealStatus", "resolvedReason" = ${OrphanedAppealReason.DeletedByOwner},
        "resolvedAt" = now(), "updatedAt" = now()
      WHERE "entityType" = ${entityType}::"EntityType" AND "entityId" = ANY(${entityIds})
        AND "userId" = ${ownerId} AND status = 'Pending'::"AppealStatus"
      RETURNING id, "userId", "entityType", "entityId", "buzzTransactionId"
    `;
  } catch (e) {
    logFailure(e, {});
    return;
  }
  if (!closed.length) return;

  // Claimed and Void now, so never swept again: the refunds must not wait on anything that can fail.
  const refunded = new Map<number, boolean>();
  for (const appeal of closed) refunded.set(appeal.id, (await refundOrphan(appeal)).refunded);
  for (const appeal of closed)
    await notifyOrphanedAppeal(appeal, 'closed-owner-deleted', refunded.get(appeal.id));
}

/**
 * Closes and refunds a deleted model's pending appeals without a notice: the owner is already told
 * about the removal. A flag dispute, a lock review or an unpublish appeal (site form) has nothing left to
 * rule on once the model is gone. Best-effort: the delete already happened, so failures are logged, not thrown. The sweep
 * stays the safety net.
 */
export async function closeAppealsOnDeletedModel({ modelId }: { modelId: number }) {
  try {
    const pending = await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT a.id FROM "Appeal" a
      WHERE a."entityType" = 'Model'::"EntityType" AND a."entityId" = ${modelId}
        AND a.status = 'Pending'::"AppealStatus" AND a."entityRemovedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "Model" m WHERE m.id = a."entityId" AND m."deletedAt" IS NULL)
    `;
    const closed = await closeOrphans(
      pending.map((a) => a.id),
      null
    );
    for (const appeal of closed) await refundOrphan(appeal);
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'close-appeals-on-deleted-model',
      message: 'Failed to close appeals on deleted model',
      modelId,
      error: (e as Error).message,
    });
  }
}

/**
 * Sorts appeals whose entity has been deleted; the moderator queue is driven from the entity row,
 * so it never shows them. An owner who deleted their own content gets the appeal closed and
 * refunded, and is told. Any other deleted model closes quietly; a removed image stays Pending,
 * stamped `entityRemovedAt`, for review, and its owner is told; one still unreviewed
 * `ROUTED_APPEAL_REVIEW_DAYS` later is closed, refunded and told. Two cases close quietly, with no
 * notice: a deleted account's appeals, and a deleted model's appeal its owner did not delete. An
 * image dismissed from the CSAM review queue is closed the same way, counted from the filing.
 */
export async function voidOrphanedAppeals({ limit = 1000 }: { limit?: number } = {}) {
  const candidates = await dbWrite.$queryRaw<OrphanCandidate[]>`
    SELECT a.id, a."userId", a."entityType", a."entityId", a."buzzTransactionId", a."createdAt",
      (u."deletedAt" IS NOT NULL) AS "userDeleted",
      (SELECT m."deletedBy" = a."userId" FROM "Model" m
        WHERE m.id = a."entityId" AND m."deletedAt" IS NOT NULL
          AND a."entityType" = 'Model') AS "modelDeletedByAppellant"
    FROM "Appeal" a
    JOIN "User" u ON u.id = a."userId"
    WHERE a.status = 'Pending'::"AppealStatus"
      AND a."entityRemovedAt" IS NULL
      AND (
        (a."entityType" = 'Image' AND NOT EXISTS (SELECT 1 FROM "Image" i WHERE i.id = a."entityId"))
        OR (a."entityType" = 'Model' AND NOT EXISTS (SELECT 1 FROM "Model" m WHERE m.id = a."entityId" AND m."deletedAt" IS NULL))
      )
    LIMIT ${limit}
  `;

  // A deleted account's appeals close without a notice; so, below, does a deleted model's appeal
  // whose owner did not delete it.
  const isQuiet = (a: OrphanCandidate) => a.userDeleted;
  const quiet = candidates.filter(isQuiet);
  const rest = candidates.filter((a) => !isQuiet(a));
  // A soft-deleted model records its deleter, so only images and hard-deleted models need ClickHouse.
  const clickhouseIds =
    (await getOwnerDeletedAppealIds(rest.filter((a) => a.modelDeletedByAppellant == null))) ??
    new Set<number>();
  const ownerDeletedIds = new Set([
    ...clickhouseIds,
    ...rest.filter((a) => a.modelDeletedByAppellant === true).map((a) => a.id),
  ]);

  // A deleted model leaves nothing to rule on, whether its appeal disputes a flag or a lock. Only
  // images, where the removal itself can be what is appealed, are routed for review.
  const notOwnerDeleted = rest.filter((a) => !ownerDeletedIds.has(a.id));
  const closeQuietIds = [
    ...quiet.map((a) => a.id),
    ...notOwnerDeleted.filter((a) => a.entityType === EntityType.Model).map((a) => a.id),
  ];

  const closedQuietly = await closeOrphans(closeQuietIds, null);
  const closedOwnerDeleted = await closeOrphans(
    rest.filter((a) => ownerDeletedIds.has(a.id)).map((a) => a.id),
    OrphanedAppealReason.DeletedByOwner
  );
  const routed = await routeOrphansForReview(
    notOwnerDeleted.filter((a) => a.entityType !== EntityType.Model).map((a) => a.id)
  );

  let refunded = 0;
  let refundFailed = 0;
  const refund = async (appeal: ClaimedOrphan) => {
    const result = await refundOrphan(appeal);
    if (result.refunded) refunded++;
    if (result.failed) refundFailed++;
    return result.refunded;
  };

  for (const appeal of closedQuietly) await refund(appeal);
  for (const appeal of closedOwnerDeleted) {
    const wasRefunded = await refund(appeal);
    await notifyOrphanedAppeal(appeal, 'closed-owner-deleted', wasRefunded);
  }
  for (const appeal of routed) await notifyOrphanedAppeal(appeal, 'under-review');

  const closedUnreviewed = await closeUnreviewedAppeals(limit);
  for (const appeal of closedUnreviewed) {
    const wasRefunded = await refund(appeal);
    await notifyOrphanedAppeal(appeal, 'closed-unreviewed', wasRefunded);
  }

  const closedDismissed = await closeDismissedReviewAppeals(limit);
  // Every refund before anything that can throw: these are Void already, so nothing retries them.
  const refundedDismissed = new Map<number, boolean>();
  for (const appeal of closedDismissed)
    if (!appeal.closedSilently) refundedDismissed.set(appeal.id, await refund(appeal));
  const told = closedDismissed.filter((a) => !a.closedSilently && !a.ownerDeleted);
  const withheld = await usersWithNoticeWithheld([...new Set(told.map((a) => a.userId))]);
  for (const appeal of told) {
    if (!withheld.has(appeal.userId)) {
      await notifyOrphanedAppeal(appeal, 'closed-unreviewed', refundedDismissed.get(appeal.id));
      continue;
    }
    await dbWrite.$executeRaw`
      INSERT INTO "ModActivity" ("userId", "entityType", "entityId", activity)
      VALUES (NULL, 'image', ${appeal.entityId}, ${DEFERRED_NOTICE_WITHHELD_ACTIVITY})
      ON CONFLICT DO NOTHING
    `.catch(() =>
      logToAxiom({
        type: 'error',
        name: 'deferred-effect-failed',
        imageId: appeal.entityId,
      })
    );
    logToAxiom({
      type: 'warning',
      name: 'deferred-notice-withheld',
      imageId: appeal.entityId,
    });
  }

  return {
    closedQuietly: closedQuietly.length,
    closedOwnerDeleted: closedOwnerDeleted.length,
    routedForReview: routed.length,
    closedUnreviewed: closedUnreviewed.length,
    closedDismissedReview: closedDismissed.length,
    refunded,
    refundFailed,
  };
}

export async function resolveEntityAppeal({
  ids,
  entityType,
  status,
  internalNotes,
  resolvedMessage,
  resolvedReason,
  refundBuzz,
  userId,
  modelAppealKind,
  csamReview = false,
}: ResolveAppealInput & {
  userId?: number;
  /** 'flag' leaves a model's pending lock review, which is ruled on by its own path, open. */
  modelAppealKind?: 'flag';
  /** The resolving moderator's CSAM grant: without it, an approval lifts no withheld image. */
  csamReview?: boolean;
}) {
  // An approval of an image removed for CSAM or under the review flag is refused whole, and every
  // appeal stays Pending. One that turns so after this read is reopened by `settleResolvedAppeals`.
  if (entityType === EntityType.Image && status === AppealStatus.Approved && ids.length) {
    const held = await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT id FROM "Image" WHERE id = ANY(${ids}::int[])
        AND (${csamBlockedSql()} OR "needsReview" = 'csam')
    `;
    if (held.length)
      throw throwBadRequestError(
        `Image ${held
          .map((h) => h.id)
          .join(', ')} is removed, and approving its appeal cannot put it back`
      );
  }

  // One statement claims the appeals: a concurrent resolution that already closed one gets nothing
  // back for it, so only one of them refunds.
  const appeals = await dbWrite.appeal.updateManyAndReturn({
    where: {
      entityId: { in: ids },
      status: AppealStatus.Pending,
      entityType,
      entityRemovedAt: null,
      category: null,
      // A JSON path NOT alone also drops the rows whose context is NULL, which every flag appeal's is.
      ...(modelAppealKind === 'flag' && {
        OR: [{ context: { equals: Prisma.AnyNull } }, { NOT: lockReviewWhere }],
      }),
    },
    data: {
      status,
      resolvedBy: userId,
      resolvedMessage,
      resolvedReason,
      internalNotes,
      resolvedAt: new Date(),
    },
    select: {
      id: true,
      entityId: true,
      entityType: true,
      resolvedAt: true,
      buzzTransactionId: true,
      status: true,
      userId: true,
      createdAt: true,
    },
  });
  if (appeals.length === 0) return [];

  await settleResolvedAppeals(appeals, {
    status,
    resolvedMessage,
    refundBuzz,
    csamReview,
    actorUserId: userId,
  });
  return appeals;
}

export type ResolvedAppeal = {
  id: number;
  entityId: number;
  entityType: EntityType;
  resolvedAt: Date | null;
  buzzTransactionId: string | null;
  status: AppealStatus;
  userId: number;
  createdAt: Date;
};

/** What follows a ruling on appeals already closed: the entity's own change, any refund, and the
 *  owner's notification and email. For a caller that closes the row itself, under its own lock. */
export async function settleResolvedAppeals(
  appeals: ResolvedAppeal[],
  {
    status,
    resolvedMessage,
    refundBuzz,
    lockReview,
    csamReview = false,
    actorUserId,
  }: Pick<ResolveAppealInput, 'status' | 'resolvedMessage' | 'refundBuzz'> & {
    /** Set for a model's lock review: the owner's words come from `lockReviewRulingMessage`, not
     *  `resolvedMessage`. */
    lockReview?: { unlocked: RequestableLock[]; reason?: string | null; cooldown?: boolean };
    /** As `resolveEntityAppeal` takes it. */
    csamReview?: boolean;
    /** The moderator resolving them, logged when an approval keeps an image for review. */
    actorUserId?: number;
  }
) {
  const approved = status === AppealStatus.Approved;
  // An approval never lifts a withheld image, whichever caller settles it.
  const notWithheld = Prisma.raw(notWithheldTargetSql({ csamReview }));

  // Batch-fetch recipients once to avoid N+1 lookups inside the loop.
  const recipientIds = [...new Set(appeals.map((a) => a.userId))];
  const recipients = await dbRead.user.findMany({
    where: { id: { in: recipientIds } },
    select: { id: true, email: true, username: true },
  });
  const recipientMap = new Map(recipients.map((u) => [u.id, u]));

  const reopenedIds = new Set<number>();
  // Approved appeals whose image the lift kept under a rule's review: the appellant is told so.
  const keptForReviewIds = new Set<number>();
  for (const appeal of appeals) {
    let reopened = false;
    let appliedRuleBlock = false;
    let ruleId: string | null = null;
    switch (appeal.entityType) {
      case EntityType.Image: {
        let written = false;
        try {
          // An approval never restores a row removed for CSAM or under the review flag, and a
          // rejection leaves that flag on. On a row an account deletion blocked, an approval settles
          // the appeal but not a review the deletion recorded, which comes back.
          type Written = {
            postId: number | null;
            pHash: bigint | null;
            needsReview?: string | null;
            keptBlocked?: boolean;
            ruleBlocked?: boolean;
            ruleReason?: string | null;
            ruleId?: string | null;
            userId?: number;
            type?: string;
          };
          const [updated] = approved
            ? await dbWrite.$queryRaw<Written[]>`
                UPDATE "Image"
                SET "needsReview" = ${reviewKeyAfterSql('human', appealLiftedNeedsReviewSql)},
                    "blockedFor" = ${appealLiftedBlockedForSql},
                    "nsfwLevel" = ${appealLiftedNsfwLevelSql},
                    "nsfwLevelLocked" = ${appealLiftedNsfwLevelLockedSql},
                    ingestion = ${appealLiftedIngestionSql},
                    "metadata" = ${liftedMetadataSql}
                WHERE id = ${appeal.entityId}
                  AND ${liftableByUnblockSql}
                  AND ${notWithheld}
                RETURNING "postId", "pHash", "needsReview", ${liftKeptBlockedSql} AS "keptBlocked",
                  ${liftAppliedRuleBlockSql} AS "ruleBlocked", "metadata"->>'ruleReason' AS "ruleReason",
                  "metadata"->>'ruleId' AS "ruleId", "userId", type::text AS type
              `
            : await dbWrite.$queryRaw<Written[]>`
                UPDATE "Image"
                SET "needsReview" = CASE WHEN "needsReview" = 'csam' THEN "needsReview" END
                WHERE id = ${appeal.entityId}
                RETURNING "postId", "pHash"
              `;
          written = true;
          appliedRuleBlock = !!updated?.ruleBlocked;
          ruleId = updated?.ruleId ?? null;
          if (approved)
            reopened = appealApprovalRestoredNothing({
              lifted: !!updated,
              ruleBlocked: appliedRuleBlock,
            });
          if (!updated) break;

          const restored = approved && !updated.keptBlocked;
          if (approved && !restored) await restartBlockedImageDeleteClock([appeal.entityId]);
          if (updated.ruleBlocked && updated.userId != null)
            await notifyImageAutoBlocked({
              imageId: appeal.entityId,
              userId: updated.userId,
              reason: updated.ruleReason,
              logName: 'appeal-approve',
              type: updated.type,
            });
          if (restored && updated.needsReview === RULE_HOLD_REVIEW) {
            keptForReviewIds.add(appeal.id);
            // Best-effort: the log must not stop the rest of the lift.
            if (actorUserId)
              await trackModActivity(actorUserId, {
                entityType: 'image',
                entityId: appeal.entityId,
                activity: APPEAL_KEPT_FOR_REVIEW_ACTIVITY,
              }).catch((e: Error) =>
                logToAxiom({
                  type: 'error',
                  name: 'appeal-kept-for-review-activity-failed',
                  imageId: appeal.entityId,
                  error: e.message,
                })
              );
          }
          if (restored) {
            await rerateLiftedImages([appeal.entityId]);
            await dropBlockedImageDeleteQueue([appeal.entityId]);
          }
          if (approved && !reopened) {
            // Even while the owner is deleted: an account restore never revisits the blocklist.
            // An approved appeal means the block was wrong — drop the pHash from the
            // blocked-hash set so re-uploads of the same image aren't auto-blocked (parity
            // with handleUnblockImages). A hash with a live CSAM entry stays blocked. A reopened
            // approval left the row under its rule Block, so its hash stays.
            if (updated.pHash != null)
              await bulkRemoveBlockedImages([updated.pHash], {
                step: 'appeal-approve',
                imageIds: [appeal.entityId],
              });
          }

          await queueImageSearchIndexUpdate({
            ids: [appeal.entityId],
            action: restored
              ? SearchIndexUpdateQueueAction.Update
              : SearchIndexUpdateQueueAction.Delete,
          });

          // Either direction (approve/deny) flips `needsReview`/`ingestion`, both of which
          // the comic search index gates on — re-queue the parent comic project.
          await queueComicsForPanelImage(appeal.entityId);

          if (updated.postId) await bustCachesForPosts(updated.postId);
        } catch (e) {
          // An approval whose image write failed restored nothing, so it is reopened like a refused one.
          if (approved && !written) reopened = appealApprovalRestoredNothing({ lifted: false });
          console.error(`Failed to update image ${appeal.entityId} for appeal ${appeal.id}: ${e}`);
        }
        break;
      }
      default:
        // Do nothing
        break;
    }
    if (reopened) {
      // Back to Pending, with no refund and no notice: nothing was approved. Skipped even when the
      // revert fails, which leaves it Approved and logged.
      reopenedIds.add(appeal.id);
      const failure = await dbWrite.appeal
        .updateMany({
          where: { id: appeal.id, status: AppealStatus.Approved },
          data: { status: AppealStatus.Pending, resolvedBy: null, resolvedAt: null },
        })
        .then(
          () => undefined,
          (e: Error) => e.message
        );
      logToAxiom({
        type: appliedRuleBlock ? 'info' : 'error',
        name: 'appeal-approval-not-restored',
        appealId: appeal.id,
        imageId: appeal.entityId,
        payload: appliedRuleBlock ? { ruleBlocked: true, ruleId } : {},
        ...(failure ? { revertFailed: failure } : {}),
      });
      // Best-effort: the appeal is already reopened.
      if (appliedRuleBlock && actorUserId)
        await trackModActivity(actorUserId, {
          entityType: 'image',
          entityId: appeal.entityId,
          activity: APPEAL_REOPENED_RULE_BLOCKED_ACTIVITY,
        }).catch((e: Error) =>
          logToAxiom({
            type: 'error',
            name: 'appeal-reopened-activity-failed',
            payload: { appealId: appeal.id, imageId: appeal.entityId },
            error: e.message,
          })
        );
      continue;
    }

    if ((approved || refundBuzz) && appeal.buzzTransactionId) {
      try {
        await refundAppealFee({ ...appeal, buzzTransactionId: appeal.buzzTransactionId });
      } catch (e) {
        // The appeal is already closed, so this is the only record that the fee is still owed.
        logToAxiom({
          type: 'error',
          name: 'resolve-entity-appeal',
          message: 'Failed to refund appeal fee',
          appealId: appeal.id,
          userId: appeal.userId,
          buzzTransactionId: appeal.buzzTransactionId,
          error: (e as Error).message,
        });
      }
    }
  }

  // Email each affected user once, listing every item they appealed in this
  // resolution (linked when the entity has a public URL). Deduped by user, so a
  // user who appealed several items at once gets a single email.
  const appealsByUser = new Map<number, typeof appeals>();
  for (const appeal of appeals) {
    if (reopenedIds.has(appeal.id)) continue;
    const list = appealsByUser.get(appeal.userId) ?? [];
    list.push(appeal);
    appealsByUser.set(appeal.userId, list);
  }

  const linkColor = appealsByUser.size ? await appealLinkColors(appeals) : () => undefined;
  for (const appeal of appeals) {
    if (reopenedIds.has(appeal.id)) continue;
    const color = linkColor(appeal);
    const url =
      color && getColorBaseUrl(color)
        ? appealEntityLink(appeal.entityType, appeal.entityId, color).url
        : undefined;
    await createNotification({
      userId: appeal.userId,
      type: 'entity-appeal-resolved',
      category: NotificationCategory.Moderation,
      // Per appeal and per filing: an entity can be appealed again after a re-block (new row), and a
      // reopened appeal reuses its row; the notification service reuses the row for a repeated key.
      key: `entity-appeal-resolved:${appeal.entityType}:${appeal.entityId}:${
        appeal.id
      }:${appeal.createdAt.getTime()}`,
      details: {
        entityType: appeal.entityType,
        entityId: appeal.entityId,
        status,
        resolvedMessage,
        ...(keptForReviewIds.has(appeal.id) && { keptForReview: true }),
        // Set only for an item civitai.com does not serve; the bell resolves a relative path on its own host.
        ...(url && { url }),
        ...(lockReview && {
          kind: LOCK_REVIEW_KIND,
          unlocked: lockReview.unlocked,
          reason: lockReview.reason ?? null,
          // No date to promise when the ruling started no cooldown.
          resolvedAt: lockReview.cooldown ? appeal.resolvedAt : null,
        }),
      },
    });
  }

  const keptIntro = (userAppeals: typeof appeals) => {
    const kept = userAppeals.filter((a) => keptForReviewIds.has(a.id)).length;
    return approved && kept ? appealKeptForReviewIntro(kept === userAppeals.length) : undefined;
  };
  for (const [recipientId, userAppeals] of appealsByUser) {
    const recipient = recipientMap.get(recipientId);
    if (!recipient?.email) continue;
    try {
      // Intentionally omit `resolvedMessage` from the email — moderator
      // free-text is shown only in-app (notification), never emailed,
      // to avoid exposing potentially explicit/targeted prose. The TOS link in
      // the email template provides the policy reference for rejected appeals.
      await moderationActionEmail.send({
        to: recipient.email,
        username: recipient.username ?? 'User',
        kind: lockReview
          ? approved
            ? 'lock-review-approved'
            : 'lock-review-rejected'
          : approved
          ? 'appeal-approved'
          : 'appeal-rejected',
        intro: lockReview
          ? lockReviewRulingMessage(approved, lockReview.unlocked, {
              reason: lockReview.reason,
              resolvedAt: lockReview.cooldown ? userAppeals[0].resolvedAt : null,
            })
          : keptIntro(userAppeals),
        items: userAppeals.map((a) => appealEntityLink(a.entityType, a.entityId, linkColor(a))),
      });
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'appeal-email-failed',
        message: (error as Error).message,
        error,
      });
    }
  }

  return appeals;
}
