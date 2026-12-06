import {
  fallbackUserImageColumn,
  fallbackUserImageColumnOf,
} from '~/server/services/profile-picture-fallback.sql';
import { Prisma } from '@prisma/client';
import { ilikeContains } from '~/server/utils/ilike';
import { countedTopLevelCommentSql } from '~/server/services/comment-count.sql';
import { TRPCError } from '@trpc/server';
import { dbRead, dbWrite } from '~/server/db/client';
import {
  getReportListedHiddenImageIds,
  SIGNED_OUT_REPORT_LISTED,
} from '~/server/services/report-listed-visibility';
import { bustContestCollectionItemsCache } from '~/server/services/contest-collection-items.cache';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import {
  claimChallengeForCompletion,
  challengeClaimStillHeld,
  claimChallengeSettlement,
  claimChallengeVoidSettlement,
  completeChallengeIfClaimHeld,
  buildChallengeModerationText,
  closeChallengeCollection,
  COMPLETION_LIVENESS_MS,
  createChallengeWinners,
  distributePrizes,
  getChallengeById,
  getChallengeWinners,
  getExistingWinnersForRetry,
  readCompletionAttempt,
  releaseCompletionClaim,
  resolveEventContext,
} from '~/server/games/daily-challenge/challenge-helpers';
import {
  CloseRefusedError,
  closeRefusalCapped,
  countCloseRefusal,
  keepSendablePlacements,
} from '~/server/games/daily-challenge/challenge-sendable-field';
import { writeFinalRecap } from '~/server/games/daily-challenge/challenge-final-recap';
import { REVIEW_JOB_NAME } from '~/server/games/daily-challenge/challenge-ladder';
import { acquireJobLock } from '~/server/jobs/job-lock';
import { sysRedis } from '~/server/redis/client';
import { resolveChallengeCollectionOwnerId } from '~/server/games/daily-challenge/challenge-collection-owner';
import { capitalize } from '~/utils/string-helpers';
// Re-export getChallengeWinners so router can import from service (separation of concerns)
export { getChallengeWinners } from '~/server/games/daily-challenge/challenge-helpers';
import {
  distributeParticipationPrizes,
  refundBannedEntrantReviews,
} from '~/server/games/daily-challenge/challenge-rewards';
import { CHALLENGE_MODERATION_LABELS } from '~/server/games/daily-challenge/challenge-text-scan';
import { detachPostsFromCollection } from '~/server/services/collection-post-detach';
import {
  recordChallengeCreated,
  recordChallengeScanResult,
  recordChallengeReviewRequested,
  recordChallengeCompleted,
  recordChallengeDeleted,
  recordChallengePrizePaidBuzz,
  recordChallengeWinnerDuplicatePick,
  recordChallengeWinnerUnmatchedPick,
} from '~/server/prom/challenge.metrics';
import {
  ChallengeParticipation,
  ChallengeSort,
  challengeJudgingCategoriesSchema,
  parseChallengeMetadata,
  type ChallengeCoverImage,
  type ChallengeDetail,
  type ChallengeDetailForEdit,
  type ChallengeEventListItem,
  type ChallengeListItem,
  type ChallengeWithWinnersListItem,
  type ChallengeWinnerSummary,
  type GetCompletedChallengesWithWinnersInput,
  type GetInfiniteChallengesInput,
  type GetModeratorChallengesInput,
  type GetChallengeEventsInput,
  type GetMyChallengesInput,
  type ImageEligibilityResult,
  type MyChallengeItem,
  type UpcomingTheme,
  type UpsertChallengeInput,
  type UserChallengeUpsertInput,
  type UpsertChallengeEventInput,
  type UpdateChallengeConfigInput,
  type UpsertJudgeInput,
  type PlaygroundGenerateContentInput,
  type PlaygroundReviewImageInput,
  type PlaygroundPickWinnersInput,
  type PlaygroundRunLadderInput,
  type UserChallengeEntriesResult,
  type WinnerCooldownStatus,
} from '~/server/schema/challenge.schema';
import {
  ChallengeReviewCostType,
  ChallengeIngestionStatus,
  ChallengeSource,
  ChallengeStatus,
  CollectionItemStatus,
  CollectionMode,
  CollectionReadConfiguration,
  CollectionType,
  CollectionWriteConfiguration,
  ImageIngestionStatus,
  PoolTrigger,
  PrizeMode,
} from '~/shared/utils/prisma/enums';
import { enqueueImageIngestion } from '~/server/services/image.service';
import { getEligibleModels } from '~/server/services/eligible-models.service';
import { resolveCoverImageId } from '~/server/services/cover-image.service';
import {
  amIBlockedByUser,
  getCosmeticsForUsers,
  getProfilePicturesForUsers,
} from '~/server/services/user.service';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { assertNotParticipationBanned } from '~/server/services/participation-ban';
import { challengeScanGates } from '~/server/services/challenge-visibility.sql';
import { resolveJudgingCategories } from '~/server/services/challenge-category.service';
import {
  challengeJudgingEngineForCreate,
  getUserSelectableJudges,
} from '~/server/services/challenge-judge.service';
import {
  assertCanCreateUserChallenge,
  assertUserAccountInGoodStanding,
} from '~/server/services/challenge-eligibility.service';
import { submitTextModeration } from '~/server/services/text-moderation.service';
import { settleSkippedChallengeScan } from '~/server/services/text-scan/actions/challenge';
import { submitTextModerationOrScan } from '~/server/services/text-scan/route';
import { enrichMyChallengeCards } from '~/server/services/challenge-participation.util';
import {
  getEffectiveBrowsingLevel,
  isImageHiddenFromGreenViewer,
  winnerImageFields,
  winnerImageStateSql,
} from '~/server/games/daily-challenge/challenge-visibility';
import { isChallengeDetailHidden } from '~/server/games/daily-challenge/challenge-detail-visibility';
import {
  getIncompatibleEntryImageIds,
  INCOMPATIBLE_BASE_MODEL_REASON,
} from '~/server/games/daily-challenge/challenge-resource-compat';
import {
  getChallengeExcludedUserIds,
  challengeCreatorBlockSql,
} from '~/server/services/challenge-block.service';
import {
  buildWinnerPrizes,
  chargeInitialPrize,
  refundUserChallengeFunds,
  reportPoolFundingShortfall,
} from '~/server/games/daily-challenge/challenge-funding';
import {
  dedupeWinnersForPayout,
  reconcileWinnerToPersisted,
  resolveWinnerPicks,
} from '~/server/games/daily-challenge/challenge-winner-reconcile';
import {
  deriveDomainCurrency,
  isNonSfwForGreen,
  type ChallengeBuzzType,
} from '~/server/games/daily-challenge/challenge-currency';
import {
  CHALLENGE_MAX_DURATION_DAYS,
  CHALLENGE_MAX_DURATION_MS,
  CHALLENGE_MAX_START_LEAD_DAYS,
  CHALLENGE_MIN_DURATION_HOURS,
  CHALLENGE_MIN_DURATION_MS,
  CHALLENGE_MIN_START_LEAD_HOURS,
  getEntryPoolContribution,
  getMaxUserChallengeStartsAt,
  getMinUserChallengeStartsAt,
  getUserChallengeVisibleAt,
} from '~/shared/constants/challenge.constants';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { isRestrictedImage, RESTRICTED_IMAGE_REASON } from '~/shared/utils/restricted-image';
import type { CollectionMetadataSchema } from '~/server/schema/collection.schema';
import {
  getImageIdsThatMayLeaveSite,
  hasBlockMarker,
  imageNotRestrictedSql,
  imageNotRestrictedWhere,
  challengeCoverWhere,
} from '~/server/common/image-visibility';
import { imageSelect } from '~/server/selectors/image.selector';
import {
  deriveChallengeNsfwLevel,
  getChallengeConfig,
  setChallengeConfig,
  getJudgingConfig,
  refreshDefaultJudgeCache,
  type JudgingConfig,
  type ChallengePrompts,
  parseJudgeScore,
} from '~/server/games/daily-challenge/daily-challenge.utils';
import {
  generateArticle,
  generateResourceConcept,
  generateReview,
  generateThemeElements,
  generateWinners,
} from '~/server/games/daily-challenge/generative-content';
import { reviewTemplateSchema } from '~/server/games/daily-challenge/template-engine';
import {
  getJudgedEntries,
  getShowcaseImagesOfModel,
} from '~/server/jobs/daily-challenge-processing';
import { rejudgeEntries } from '~/server/services/challenge-judge-review.service';
import {
  buildJudgingEngineContext,
  resolveJudgingEngine,
} from '~/server/games/daily-challenge/challenge-engine-registry';
import {
  bestPerUserInRankOrder,
  JUDGING_ENGINES,
  recapField,
} from '~/server/games/daily-challenge/challenge-judging-engine';
import { runLadderDryRun } from '~/server/games/daily-challenge/challenge-ladder-playground';
import { collectionsSearchIndex } from '~/server/search-index';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { NotificationCategory } from '~/server/common/enums';
import { TransactionType } from '~/shared/constants/buzz.constants';
import {
  createBuzzTransaction,
  createBuzzTransactionMany,
  getTransactionByExternalId,
} from '~/server/services/buzz.service';
import { createNotification } from '~/server/services/notification.service';
import { createPrizes } from '~/server/services/prize.service';
import {
  notifyEntrantsOfCancellation,
  voidChallenge,
} from '~/server/games/daily-challenge/challenge-void';

export { voidChallenge };
import { sendChallengeResultsNotification } from '~/server/services/challenge-engagement.service';
import { withRetries } from '~/utils/errorHandling';
import { getEdgeUrl } from '~/client-utils/edge-url';
import type { AIModel } from '~/server/services/ai/openrouter';
import { createLogger } from '~/utils/logging';
import { isDefined } from '~/utils/type-guards';
import { assertMayLoosenImages } from '~/server/services/moderator-withheld.service';

/**
 * Get judging config efficiently using cached default judge when possible.
 * Falls back to DB query if the judge differs from default or there's a prompt override.
 */
async function getJudgingConfigForChallenge(
  judgeId: number,
  cachedDefaultJudge: JudgingConfig | null,
  judgingPromptOverride?: string | null
): Promise<JudgingConfig> {
  // If this is the default judge and no prompt override, use cached config
  if (cachedDefaultJudge && judgeId === cachedDefaultJudge.judgeId && !judgingPromptOverride) {
    return cachedDefaultJudge;
  }
  // Otherwise fetch from DB (different judge or has prompt override)
  return getJudgingConfig(judgeId, judgingPromptOverride);
}

// Helper to parse composite cursor (format: "status:sortValue:id")
function parseChallengeCursor(
  cursor: string | undefined,
  sort: ChallengeSort
): { status: ChallengeStatus; sortValue: string | number | Date; id: number } | null {
  if (!cursor) return null;
  // Split into at most 3 parts: status, sortValue (may contain colons for ISO dates), id
  const firstColon = cursor.indexOf(':');
  if (firstColon === -1) return null;
  const status = cursor.slice(0, firstColon) as ChallengeStatus;

  const rest = cursor.slice(firstColon + 1);
  const lastColon = rest.lastIndexOf(':');
  if (lastColon === -1) return null;
  const sortValueStr = rest.slice(0, lastColon);
  const idStr = rest.slice(lastColon + 1);

  const id = parseInt(idStr, 10);
  if (isNaN(id)) return null;

  switch (sort) {
    case ChallengeSort.EndingSoon:
    case ChallengeSort.Newest:
      return { status, sortValue: new Date(sortValueStr), id };
    case ChallengeSort.MostEntries:
    case ChallengeSort.HighestPrize:
      return { status, sortValue: parseInt(sortValueStr, 10), id };
    default:
      return { status, sortValue: sortValueStr, id };
  }
}

// Helper to build composite cursor (format: "status:sortValue:id")
function buildChallengeCursor(
  item: {
    id: number;
    status: ChallengeStatus;
    startsAt: Date;
    endsAt: Date;
    prizePool: number;
    entryCount: number;
  },
  sort: ChallengeSort
): string {
  switch (sort) {
    case ChallengeSort.EndingSoon:
      return `${item.status}:${item.endsAt.toISOString()}:${item.id}`;
    case ChallengeSort.MostEntries:
      return `${item.status}:${item.entryCount}:${item.id}`;
    case ChallengeSort.HighestPrize:
      return `${item.status}:${item.prizePool}:${item.id}`;
    case ChallengeSort.Newest:
    default:
      return `${item.status}:${item.startsAt.toISOString()}:${item.id}`;
  }
}

// Service functions
// Raw row shape returned by the shared challenge-card projection below. Mapped to ChallengeListItem
// by mapChallengeRowsToCards.
type ChallengeCardRow = {
  id: number;
  title: string;
  theme: string | null;
  invitation: string | null;
  coverImageId: number | null;
  startsAt: Date;
  endsAt: Date;
  status: ChallengeStatus;
  source: ChallengeSource;
  buzzType: string;
  prizePool: number;
  entryCount: bigint;
  commentCount: bigint;
  modelVersionIds: number[] | null;
  modelId: number | null;
  modelName: string | null;
  nsfwLevel: number;
  allowedNsfwLevel: number;
  collectionId: number | null;
  createdById: number;
  creatorUsername: string | null;
  creatorImage: string | null;
  creatorDeletedAt: Date | null;
  judgeId: number | null;
  judgeName: string | null;
  judgeBio: string | null;
  judgeUserId: number | null;
  judgeUsername: string | null;
  judgeImage: string | null;
  judgeDeletedAt: Date | null;
};

// SELECT + FROM/JOINs for a challenge card. Callers append their own WHERE/ORDER BY/LIMIT. Shared by
// the infinite feed and the daily row so both render identical ChallengeCard data.
const challengeCardQuery = Prisma.sql`
    SELECT
      c.id,
      c.title,
      c.theme,
      c.invitation,
      c."coverImageId",
      c."startsAt",
      c."endsAt",
      c.status,
      c.source,
      c."buzzType",
      c."prizePool",
      (SELECT COUNT(*) FROM "CollectionItem" WHERE "collectionId" = c."collectionId" AND status = 'ACCEPTED') as "entryCount",
      (SELECT COUNT(*)::int FROM "CommentV3" v WHERE ${countedTopLevelCommentSql(
        Prisma.raw('v'),
        'challenge'
      )} AND v."entityId" = c.id) as "commentCount",
      c."nsfwLevel",
      c."allowedNsfwLevel",
      c."modelVersionIds",
      (SELECT mv."modelId" FROM "ModelVersion" mv WHERE mv.id = c."modelVersionIds"[1] LIMIT 1) as "modelId",
      (SELECT m.name FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId" WHERE mv.id = c."modelVersionIds"[1] LIMIT 1) as "modelName",
      c."collectionId",
      c."createdById",
      u.username as "creatorUsername",
      ${Prisma.raw(fallbackUserImageColumn)} as "creatorImage",
      u."deletedAt" as "creatorDeletedAt",
      cj.id as "judgeId",
      cj.name as "judgeName",
      cj.bio as "judgeBio",
      cj."userId" as "judgeUserId",
      ju.username as "judgeUsername",
      ${Prisma.raw(fallbackUserImageColumnOf('ju'))} as "judgeImage",
      ju."deletedAt" as "judgeDeletedAt"
    FROM "Challenge" c
    JOIN "User" u ON u.id = c."createdById"
    LEFT JOIN "ChallengeJudge" cj ON cj.id = c."judgeId"
    LEFT JOIN "User" ju ON ju.id = cj."userId"`;

/** The challenge covers a card or list may show, as the challenge's own cover read does. */
async function getChallengeCoverImages(coverImageIds: number[], viewerId: number | undefined) {
  if (!coverImageIds.length) return [];
  const [images, listed] = await Promise.all([
    dbRead.image.findMany({
      where: {
        id: { in: coverImageIds },
        AND: [imageNotRestrictedWhere({ viewerId }), challengeCoverWhere()],
      },
      select: imageSelect,
    }),
    getReportListedHiddenImageIds(coverImageIds, SIGNED_OUT_REPORT_LISTED),
  ]);
  return images.filter((image) => !listed.has(image.id));
}

/** A cover the editor may not see: its id, so a save keeps it, and nothing that shows it. */
const withoutCoverSource = <T extends { url: string; hash: string | null }>(image: T): T => ({
  ...image,
  url: '',
  hash: null,
});

// The site a list is served to. Required wherever cover images go out, so a caller can't skip it.
type SiteViewer = { isGreen: boolean; viewerId?: number };

// A cover the site's rating ceiling allows for this viewer, else null. A blocked cover is withheld
// on every site.
function coverWithinSite<
  T extends { nsfwLevel: number; ingestion: ImageIngestionStatus; blockedFor: string | null }
>(cover: T | null | undefined, site: SiteViewer): T | null {
  if (!cover || hasBlockMarker(cover)) return null;
  return site.isGreen && isImageHiddenFromGreenViewer(cover.nsfwLevel, site.viewerId)
    ? null
    : cover;
}

// Hydrate card rows with profile pictures/cosmetics and cover images, then shape into
// ChallengeListItem. `createdBy` is always the real creator; the judge is a separate field. Which
// of the two is shown as the author is a client concern (see getChallengeDisplayUser).
async function mapChallengeRowsToCards(
  items: ChallengeCardRow[],
  site: SiteViewer
): Promise<ChallengeListItem[]> {
  const userIds = [
    ...new Set(
      items
        .flatMap((item) => [item.createdById, item.judgeUserId])
        .filter((id): id is number => id != null)
    ),
  ];
  const [profilePictures, cosmetics] = await Promise.all([
    getProfilePicturesForUsers(userIds),
    getCosmeticsForUsers(userIds),
  ]);

  const coverImageIds = items.map((item) => item.coverImageId).filter((id): id is number => !!id);
  const coverImages = await getChallengeCoverImages(coverImageIds, site.viewerId);

  return items.map((item) => {
    const coverImage = coverWithinSite(
      item.coverImageId ? coverImages.find((img) => img.id === item.coverImageId) : null,
      site
    );

    return {
      id: item.id,
      title: item.title,
      theme: item.theme,
      invitation: item.invitation,
      startsAt: item.startsAt,
      endsAt: item.endsAt,
      status: item.status,
      source: item.source,
      buzzType: item.buzzType === 'green' ? 'green' : 'yellow',
      createdById: item.createdById,
      prizePool: item.prizePool,
      nsfwLevel: item.nsfwLevel,
      allowedNsfwLevel: item.allowedNsfwLevel,
      collectionId: item.collectionId,
      entryCount: Number(item.entryCount),
      commentCount: Number(item.commentCount),
      coverImage: coverImage
        ? {
            id: coverImage.id,
            url: coverImage.url,
            nsfwLevel: coverImage.nsfwLevel,
            hash: coverImage.hash,
            width: coverImage.width,
            height: coverImage.height,
            type: coverImage.type,
          }
        : null,
      modelVersionIds: item.modelVersionIds ?? [],
      createdBy: {
        id: item.createdById,
        username: item.creatorUsername,
        image: item.creatorImage,
        profilePicture: profilePictures[item.createdById] ?? null,
        cosmetics: cosmetics[item.createdById] ?? null,
        deletedAt: item.creatorDeletedAt,
      },
      judge:
        item.judgeId != null && item.judgeUserId != null
          ? {
              id: item.judgeId,
              userId: item.judgeUserId,
              name: item.judgeName ?? '',
              bio: item.judgeBio,
              username: item.judgeUsername,
              image: item.judgeImage,
              deletedAt: item.judgeDeletedAt,
              profilePicture: profilePictures[item.judgeUserId] ?? null,
              cosmetics: cosmetics[item.judgeUserId] ?? null,
            }
          : null,
    };
  });
}

// Raw row shape for getMyChallenges: the shared card projection plus the viewer's own
// entry/placement fields from the `my` CTE, and whether the viewer created it.
type MyChallengeRow = ChallengeCardRow & {
  myPlace: number | null;
  myActivityAt: Date;
  isCreator: boolean;
};

/**
 * The viewer's own challenges: ones they entered (CollectionItem) and ones they created,
 * most-recent-activity first. One row per challenge.
 */
export async function getMyChallenges({
  userId,
  limit,
  isGreen,
}: GetMyChallengesInput & { userId: number; isGreen: boolean }): Promise<MyChallengeItem[]> {
  const myEntries = Prisma.sql`
    SELECT
      ci."collectionId" AS "collectionId",
      MAX(ci."createdAt") AS "myEnteredAt"
    FROM "CollectionItem" ci
    WHERE ci."addedById" = ${userId}
      AND ci.status IN (${CollectionItemStatus.ACCEPTED}::"CollectionItemStatus", ${CollectionItemStatus.REVIEW}::"CollectionItemStatus")
    GROUP BY ci."collectionId"`;

  // Domain + NSFW gating mirrors getInfiniteChallenges (deriveDomainCurrency / getEffectiveBrowsingLevel)
  // rather than a flat `nsfwLevel = 1` check — a yellow-domain user challenge must stay off the
  // green site, and the SFW cap must be bitwise-checked, not equality-checked. Both gates exempt
  // the viewer's own creations. The level check reads the challenge cover, which is what the card
  // renders.
  const domainCurrency = deriveDomainCurrency(isGreen);
  const effectiveBrowsingLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: true,
    requested: undefined,
  });

  const blockSql = challengeCreatorBlockSql(await getChallengeExcludedUserIds(userId));

  const rows = await dbRead.$queryRaw<MyChallengeRow[]>(Prisma.sql`
    WITH my AS (${myEntries})
    SELECT c.id, c.title, c.theme, c.invitation, c."coverImageId", c."startsAt", c."endsAt",
           c.status, c.source, c."buzzType", c."prizePool",
           (SELECT COUNT(*) FROM "CollectionItem" WHERE "collectionId" = c."collectionId" AND status = 'ACCEPTED') AS "entryCount",
           (SELECT COUNT(*)::int FROM "CommentV3" v WHERE ${countedTopLevelCommentSql(
             Prisma.raw('v'),
             'challenge'
           )} AND v."entityId" = c.id) AS "commentCount",
           c."nsfwLevel", c."allowedNsfwLevel", c."modelVersionIds",
           NULL::int AS "modelId", NULL::text AS "modelName",
           c."collectionId", c."createdById",
           u.username AS "creatorUsername", ${Prisma.raw(
             fallbackUserImageColumn
           )} AS "creatorImage", u."deletedAt" AS "creatorDeletedAt",
           cj."userId" AS "judgeUserId", ju.username AS "judgeUsername", ${Prisma.raw(
             fallbackUserImageColumnOf('ju')
           )} AS "judgeImage", ju."deletedAt" AS "judgeDeletedAt",
           cw."place" AS "myPlace",
           (c."createdById" = ${userId} AND c.source = ${
    ChallengeSource.User
  }::"ChallengeSource") AS "isCreator",
           COALESCE(my."myEnteredAt", c."createdAt") AS "myActivityAt"
    FROM "Challenge" c
    LEFT JOIN my ON my."collectionId" = c."collectionId"
    JOIN "User" u ON u.id = c."createdById"
    LEFT JOIN "ChallengeJudge" cj ON cj.id = c."judgeId"
    LEFT JOIN "User" ju ON ju.id = cj."userId"
    LEFT JOIN "ChallengeWinner" cw ON cw."challengeId" = c.id AND cw."userId" = ${userId}
    WHERE (my."collectionId" IS NOT NULL
           OR (c."createdById" = ${userId} AND c.source = ${
    ChallengeSource.User
  }::"ChallengeSource"))
      AND c.status IN (${ChallengeStatus.Scheduled}::"ChallengeStatus", ${
    ChallengeStatus.Active
  }::"ChallengeStatus", ${ChallengeStatus.Completing}::"ChallengeStatus", ${
    ChallengeStatus.Completed
  }::"ChallengeStatus")
      AND (c.source <> ${
        ChallengeSource.User
      }::"ChallengeSource" OR c."buzzType" = ${domainCurrency} OR c."createdById" = ${userId})
      ${blockSql ? Prisma.sql`AND ${blockSql}` : Prisma.empty}
      ${
        effectiveBrowsingLevel > 0
          ? Prisma.sql`AND (c."createdById" = ${userId} OR ((c."nsfwLevel" & ${effectiveBrowsingLevel}) <> 0 AND EXISTS (SELECT 1 FROM "Image" i WHERE i.id = c."coverImageId" AND (i."nsfwLevel" & ${effectiveBrowsingLevel}) <> 0)))`
          : Prisma.empty
      }
    ORDER BY COALESCE(my."myEnteredAt", c."createdAt") DESC
    LIMIT ${limit}`);

  if (!rows.length) return [];

  const baseCards = await mapChallengeRowsToCards(rows, { isGreen, viewerId: userId });

  return enrichMyChallengeCards(
    baseCards,
    rows.map((r) => ({
      id: r.id,
      myPlace: r.myPlace,
      myActivityAt: r.myActivityAt,
      isCreator: r.isCreator,
    }))
  );
}

/**
 * Active + next few upcoming System (auto-generated daily) challenges for the horizontal "Daily
 * Challenges" row. Returns at most `limit` cards, active first then soonest-upcoming. System
 * challenges are always Scanned, so no scan gate is needed — only the visibility gate applies.
 */
export async function getDailyChallenges(
  site: SiteViewer,
  limit = 4
): Promise<ChallengeListItem[]> {
  const items = await dbRead.$queryRaw<ChallengeCardRow[]>`
    ${challengeCardQuery}
    WHERE c.source = ${ChallengeSource.System}::"ChallengeSource"
      AND c."visibleAt" <= now()
      AND c.status IN ('Active'::"ChallengeStatus", 'Scheduled'::"ChallengeStatus")
    ORDER BY CASE c.status WHEN 'Active' THEN 0 ELSE 1 END ASC, c."startsAt" ASC
    LIMIT ${limit}
  `;
  return mapChallengeRowsToCards(items, site);
}

// Who may see challenge `c` in a public list: the feed and event listings share these, so one
// can't drift from the other.
export async function challengeVisibilityConditions({
  isGreen,
  viewerId,
  canAccessUserChallenges,
  browsingLevel,
  ownRowsExempt = true,
}: {
  isGreen: boolean;
  viewerId: number | undefined;
  canAccessUserChallenges: boolean;
  browsingLevel?: number;
  /**
   * The creator exemptions below (visibility window, scans, currency, level) apply only while
   * true; false holds the viewer's own challenges to every gate (a narrowed search).
   */
  ownRowsExempt?: boolean;
}): Promise<Prisma.Sql[]> {
  const conditions: Prisma.Sql[] = [];
  const own = ownRowsExempt ? viewerId : undefined;

  // Only show challenges past their visibility window — except to an exempt creator, so a creator
  // can see (and manage) a not-yet-visible challenge they made. Mirrors the scan gates below.
  conditions.push(
    own
      ? Prisma.sql`(c."visibleAt" <= now() OR c."createdById" = ${own})`
      : Prisma.sql`c."visibleAt" <= now()`
  );

  conditions.push(...challengeScanGates(own));

  // Domain-currency gate: green user challenges surface only on the green site, yellow only
  // off-green. Scoped to user challenges — System/mod/event (prize-only, no entry fee) are
  // universal and show on both domains, mirroring the scan/POI gates.
  const domainCurrency = deriveDomainCurrency(isGreen);
  conditions.push(
    own
      ? Prisma.sql`(c.source <> 'User'::"ChallengeSource" OR c."buzzType" = ${domainCurrency} OR c."createdById" = ${own})`
      : Prisma.sql`(c.source <> 'User'::"ChallengeSource" OR c."buzzType" = ${domainCurrency})`
  );

  // Block/hide gate: drop user challenges whose creator the viewer has blocked/hidden (or who
  // blocked the viewer) — parity with comment/review feeds. System/mod challenges are exempt.
  const blockSql = challengeCreatorBlockSql(await getChallengeExcludedUserIds(viewerId));
  if (blockSql) conditions.push(blockSql);

  // User-created challenges stay behind the `userChallenges` flag. Enforced here rather than only
  // in the feed UI so a hand-rolled `source: ['User']` request can't list them either.
  if (!canAccessUserChallenges)
    conditions.push(Prisma.sql`c.source <> ${ChallengeSource.User}::"ChallengeSource"`);

  // Content level filter — the challenge's own rating (`nsfwLevel`, the highest level its
  // `allowedNsfwLevel` permits) must intersect the viewer's effective browsing level. The REAL
  // cover level is required to intersect too, so a challenge that under-declares its rating can't
  // leak an NSFW cover into an SFW feed. On green the level is capped server-side (see
  // getEffectiveBrowsingLevel) so a client can't bypass it by omitting `browsingLevel`. A challenge
  // with no cover is already excluded by the IS NOT NULL gate above.
  const effectiveBrowsingLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: viewerId != null,
    requested: browsingLevel,
  });
  if (effectiveBrowsingLevel > 0) {
    const levelSql = Prisma.sql`((c."nsfwLevel" & ${effectiveBrowsingLevel}) <> 0 AND EXISTS (SELECT 1 FROM "Image" i WHERE i.id = c."coverImageId" AND (i."nsfwLevel" & ${effectiveBrowsingLevel}) <> 0))`;
    conditions.push(own ? Prisma.sql`(c."createdById" = ${own} OR ${levelSql})` : levelSql);
  }

  return conditions;
}

export async function getInfiniteChallenges(
  input: GetInfiniteChallengesInput & {
    currentUserId?: number;
    isGreen: boolean;
    canAccessUserChallenges?: boolean;
    /** Server-only: only these challenges, e.g. the semantic search's candidates. */
    ids?: number[];
    /** Server-only: see challengeVisibilityConditions. */
    ownRowsExempt?: boolean;
  }
) {
  const {
    ids,
    query,
    status,
    source,
    sort,
    userId,
    modelVersionId,
    participation,
    includeEnded,
    excludeEventChallenges,
    challengeEventId,
    browsingLevel,
    limit,
    cursor,
    currentUserId,
    isGreen,
    canAccessUserChallenges = false,
    ownRowsExempt,
  } = input;

  // Build WHERE conditions using parameterized queries (SQL injection safe)
  const conditions: Prisma.Sql[] = [];

  conditions.push(
    ...(await challengeVisibilityConditions({
      isGreen,
      viewerId: currentUserId,
      canAccessUserChallenges,
      browsingLevel,
      ownRowsExempt,
    }))
  );

  if (ids) {
    if (!ids.length) return { items: [], nextCursor: undefined };
    conditions.push(Prisma.sql`c.id IN (${Prisma.join(ids)})`);
  }

  // Status filter (parameterized)
  if (status && status.length > 0) {
    const statusValues = status.map((s) => Prisma.sql`${s}::"ChallengeStatus"`);
    conditions.push(Prisma.sql`c.status IN (${Prisma.join(statusValues)})`);
  } else if (!includeEnded) {
    conditions.push(
      Prisma.sql`c.status NOT IN ('Completing'::"ChallengeStatus", 'Completed'::"ChallengeStatus", 'Cancelled'::"ChallengeStatus")`
    );
  }

  // Source filter (parameterized)
  if (source && source.length > 0) {
    const sourceValues = source.map((s) => Prisma.sql`${s}::"ChallengeSource"`);
    conditions.push(Prisma.sql`c.source IN (${Prisma.join(sourceValues)})`);
  }

  // Text search (parameterized - safe from SQL injection)
  if (query) {
    const searchPattern = ilikeContains(query);
    conditions.push(Prisma.sql`(c.title ILIKE ${searchPattern} OR c.theme ILIKE ${searchPattern})`);
  }

  // Creator filter (parameterized)
  if (userId) {
    conditions.push(Prisma.sql`c."createdById" = ${userId}`);
  }

  // Model version filter - check if version is in the modelVersionIds array
  if (modelVersionId) {
    conditions.push(Prisma.sql`${modelVersionId} = ANY(c."modelVersionIds")`);
  }

  // Exclude challenges that belong to an event (shown in featured section instead)
  if (excludeEventChallenges) {
    conditions.push(Prisma.sql`c."eventId" IS NULL`);
  }

  // Scope to a single event's challenges (e.g. an event's own challenges page)
  if (challengeEventId) {
    conditions.push(Prisma.sql`c."eventId" = ${challengeEventId}`);
  }

  // User participation filter (requires logged-in user)
  if (participation && currentUserId) {
    switch (participation) {
      case ChallengeParticipation.Entered:
        conditions.push(
          Prisma.sql`EXISTS (
            SELECT 1 FROM "CollectionItem" ci
            WHERE ci."collectionId" = c."collectionId"
              AND ci.status IN (${CollectionItemStatus.ACCEPTED}::"CollectionItemStatus", ${CollectionItemStatus.REVIEW}::"CollectionItemStatus")
              AND ci."addedById" = ${currentUserId}
          )`
        );
        break;
      case ChallengeParticipation.NotEntered:
        conditions.push(
          Prisma.sql`NOT EXISTS (
            SELECT 1 FROM "CollectionItem" ci
            WHERE ci."collectionId" = c."collectionId"
              AND ci.status IN (${CollectionItemStatus.ACCEPTED}::"CollectionItemStatus", ${CollectionItemStatus.REVIEW}::"CollectionItemStatus")
              AND ci."addedById" = ${currentUserId}
          )`
        );
        break;
      case ChallengeParticipation.Won:
        conditions.push(
          Prisma.sql`EXISTS (
            SELECT 1 FROM "ChallengeWinner" cw
            WHERE cw."challengeId" = c.id
              AND cw."userId" = ${currentUserId}
          )`
        );
        break;
      case ChallengeParticipation.Created:
        conditions.push(Prisma.sql`c."createdById" = ${currentUserId}`);
        break;
      case ChallengeParticipation.Tracking:
        conditions.push(
          Prisma.sql`EXISTS (
            SELECT 1 FROM "ChallengeEngagement" ce
            WHERE ce."challengeId" = c.id
              AND ce.type = 'Notify'
              AND ce."userId" = ${currentUserId}
          )`
        );
        break;
    }
  }

  // Composite cursor for stable keyset pagination across all sort types
  // The primary sort dimension is status priority (Active=0 < Scheduled=1 < others=2),
  // so cursor conditions must account for status group transitions.
  const parsedCursor = parseChallengeCursor(cursor, sort);
  if (parsedCursor) {
    const { status: cursorStatus, sortValue, id } = parsedCursor;

    // Status priority CASE fragments for keyset comparison
    const statusPriority = Prisma.sql`CASE c.status WHEN 'Active' THEN 0 WHEN 'Scheduled' THEN 1 ELSE 2 END`;
    const cursorStatusPriority = Prisma.sql`CASE ${cursorStatus}::"ChallengeStatus" WHEN 'Active' THEN 0 WHEN 'Scheduled' THEN 1 ELSE 2 END`;

    let sortKeysetCondition: Prisma.Sql;
    switch (sort) {
      case ChallengeSort.EndingSoon:
        sortKeysetCondition = Prisma.sql`(c."endsAt" > ${sortValue as Date} OR (c."endsAt" = ${
          sortValue as Date
        } AND c.id < ${id}))`;
        break;
      case ChallengeSort.MostEntries:
        sortKeysetCondition = Prisma.sql`(
          (SELECT COUNT(*) FROM "CollectionItem" WHERE "collectionId" = c."collectionId" AND status = 'ACCEPTED') < ${
            sortValue as number
          }
          OR (
            (SELECT COUNT(*) FROM "CollectionItem" WHERE "collectionId" = c."collectionId" AND status = 'ACCEPTED') = ${
              sortValue as number
            }
            AND c.id < ${id}
          )
        )`;
        break;
      case ChallengeSort.HighestPrize:
        sortKeysetCondition = Prisma.sql`(c."prizePool" < ${
          sortValue as number
        } OR (c."prizePool" = ${sortValue as number} AND c.id < ${id}))`;
        break;
      case ChallengeSort.Newest:
      default:
        // Scheduled challenges sort soonest-first (ASC), others sort newest-first (DESC)
        if (cursorStatus === 'Scheduled') {
          sortKeysetCondition = Prisma.sql`(c."startsAt" > ${
            sortValue as Date
          } OR (c."startsAt" = ${sortValue as Date} AND c.id < ${id}))`;
        } else {
          sortKeysetCondition = Prisma.sql`(c."startsAt" < ${
            sortValue as Date
          } OR (c."startsAt" = ${sortValue as Date} AND c.id < ${id}))`;
        }
        break;
    }

    // Combined keyset: status priority changed OR (same status group AND existing sort logic)
    conditions.push(
      Prisma.sql`(
        ${statusPriority} > ${cursorStatusPriority}
        OR (
          c.status = ${cursorStatus}::"ChallengeStatus"
          AND ${sortKeysetCondition}
        )
      )`
    );
  }

  const whereClause =
    conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;

  // Build ORDER BY (safe - not user input)
  // Primary sort: status priority (Active before Scheduled before others)
  const statusOrderPrefix = Prisma.sql`CASE c.status WHEN 'Active' THEN 0 WHEN 'Scheduled' THEN 1 ELSE 2 END ASC`;
  let orderByClause: Prisma.Sql;
  switch (sort) {
    case ChallengeSort.EndingSoon:
      orderByClause = Prisma.sql`${statusOrderPrefix}, c."endsAt" ASC, c.id DESC`;
      break;
    case ChallengeSort.MostEntries:
      orderByClause = Prisma.sql`${statusOrderPrefix}, "entryCount" DESC, c.id DESC`;
      break;
    case ChallengeSort.HighestPrize:
      orderByClause = Prisma.sql`${statusOrderPrefix}, c."prizePool" DESC, c.id DESC`;
      break;
    case ChallengeSort.Newest:
    default:
      // Scheduled challenges sort soonest-first (ASC), others sort newest-first (DESC)
      orderByClause = Prisma.sql`${statusOrderPrefix},
        CASE WHEN c.status = 'Scheduled'
          THEN EXTRACT(EPOCH FROM c."startsAt")
          ELSE -EXTRACT(EPOCH FROM c."startsAt")
        END ASC,
        c.id DESC`;
      break;
  }

  // Entry count now comes from CollectionItem via the challenge's collection
  const items = await dbRead.$queryRaw<ChallengeCardRow[]>`
    ${challengeCardQuery}
    ${whereClause}
    ORDER BY ${orderByClause}
    LIMIT ${limit + 1}
  `;

  // Check if there are more results and build composite cursor
  let nextCursor: string | undefined;
  if (items.length > limit) {
    const nextItem = items.pop();
    if (nextItem) {
      nextCursor = buildChallengeCursor(
        { ...nextItem, entryCount: Number(nextItem.entryCount) },
        sort
      );
    }
  }

  const challenges = await mapChallengeRowsToCards(items, {
    isGreen,
    viewerId: currentUserId,
  });

  return {
    items: challenges,
    nextCursor,
  };
}

/**
 * Shared helper that fetches and assembles all challenge detail data.
 * Used by both the public getChallengeDetail and moderator getChallengeForEdit.
 */
async function buildChallengeDetail(
  challenge: NonNullable<Awaited<ReturnType<typeof getChallengeById>>>,
  green?: { isGreen?: boolean; viewerId?: number },
  {
    forEdit = false,
    seesReportListed = false,
  }: { forEdit?: boolean; seesReportListed?: boolean } = {}
) {
  const id = challenge.id;

  // createdById is nullable (creator account deleted, FK ON DELETE SET NULL); fall back to the
  // system user (-1) so lookups don't degrade to WHERE id = NULL and drop the creator identity.
  const createdById = challenge.createdById ?? -1;

  // Get entry count from the challenge's collection (only accepted entries)
  let entryCount = 0;
  if (challenge.collectionId) {
    const [countResult] = await dbRead.$queryRaw<[{ count: bigint }]>`
      SELECT COUNT(*) as count
      FROM "CollectionItem"
      WHERE "collectionId" = ${challenge.collectionId}
        AND status = 'ACCEPTED'
    `;
    entryCount = Number(countResult.count);
  }

  // Get creator info with profile picture and cosmetics
  const [creator] = await dbRead.$queryRaw<
    [{ id: number; username: string | null; image: string | null; deletedAt: Date | null }]
  >`
    SELECT u.id, u.username, ${Prisma.raw(fallbackUserImageColumn)} AS image, u."deletedAt"
    FROM "User" u
    WHERE u.id = ${createdById}
  `;

  // Fetch profile picture and cosmetics for creator
  const [profilePictures, cosmetics] = await Promise.all([
    getProfilePicturesForUsers([createdById]),
    getCosmeticsForUsers([createdById]),
  ]);

  const models = await getEligibleModels(challenge.modelVersionIds);

  // Fetch cover image
  const [listedCover, readCover] = await Promise.all([
    !seesReportListed && challenge.coverImageId
      ? getReportListedHiddenImageIds([challenge.coverImageId], SIGNED_OUT_REPORT_LISTED)
      : new Set<number>(),
    challenge.coverImageId
      ? dbRead.image.findFirst({
          where: {
            id: challenge.coverImageId,
            // The edit form must round-trip the cover it keeps, or a save would drop it.
            ...(forEdit
              ? {}
              : {
                  AND: [
                    imageNotRestrictedWhere({ viewerId: green?.viewerId }),
                    challengeCoverWhere(),
                  ],
                }),
          },
          select: imageSelect,
        })
      : null,
  ]);
  const coverListed = listedCover.size > 0;
  const fetchedCover = forEdit || !coverListed ? readCover : null;
  const shownCover = coverWithinSite(fetchedCover, {
    isGreen: green?.isGreen ?? false,
    viewerId: green?.viewerId,
  });
  // A listed cover keeps its id for the edit form but loses its source.
  const coverImage = shownCover && coverListed ? withoutCoverSource(shownCover) : shownCover;

  // Get winners if challenge is completed
  let winners: ChallengeDetail['winners'] = [];
  if (challenge.status === ChallengeStatus.Completed) {
    const rawWinners = await getChallengeWinners(id, green);
    // Enrich winners with profile pictures and cosmetics
    const winnerUserIds = rawWinners.map((w) => w.userId);
    const [winnerProfilePics, winnerCosmetics] =
      winnerUserIds.length > 0
        ? await Promise.all([
            getProfilePicturesForUsers(winnerUserIds),
            getCosmeticsForUsers(winnerUserIds),
          ])
        : [{}, {}];
    winners = rawWinners.map((w) => ({
      ...w,
      profilePicture: winnerProfilePics[w.userId] ?? null,
      cosmetics: winnerCosmetics[w.userId] ?? null,
    }));
  }

  // Get judge info if challenge has a judge assigned. The judge carries the User fields so it can
  // render as an author avatar; which of createdBy/judge is shown is a client concern
  // (getChallengeDisplayUser).
  let judge: ChallengeDetail['judge'] = null;
  if (challenge.judgeId) {
    const [judgeRow] = await dbRead.$queryRaw<
      [
        | {
            id: number;
            userId: number;
            name: string;
            bio: string | null;
            username: string | null;
            image: string | null;
            deletedAt: Date | null;
          }
        | undefined
      ]
    >`
      SELECT cj.id, cj."userId", cj.name, cj.bio, u.username, ${Prisma.raw(
        fallbackUserImageColumn
      )} AS image, u."deletedAt"
      FROM "ChallengeJudge" cj
      JOIN "User" u ON u.id = cj."userId"
      WHERE cj.id = ${challenge.judgeId}
    `;
    if (judgeRow) {
      const [judgeProfilePics, judgeCosmetics] = await Promise.all([
        getProfilePicturesForUsers([judgeRow.userId]),
        getCosmeticsForUsers([judgeRow.userId]),
      ]);
      judge = {
        ...judgeRow,
        profilePicture: judgeProfilePics[judgeRow.userId] ?? null,
        cosmetics: judgeCosmetics[judgeRow.userId] ?? null,
      };
    }
  }

  // Extract structured fields from metadata
  const metadata = parseChallengeMetadata(challenge.metadata);
  const completionSummary = metadata.completionSummary ?? null;
  const themeElements = metadata.themeElements ?? null;

  // Get challenge config for judgedTagId
  const challengeConfig = await getChallengeConfig();

  const parsed = challengeJudgingCategoriesSchema.safeParse(challenge.judgingCategories);

  return {
    id: challenge.id,
    title: challenge.title,
    description: challenge.description,
    theme: challenge.theme,
    invitation: challenge.invitation,
    coverImage: coverImage
      ? {
          id: coverImage.id,
          url: coverImage.url,
          nsfwLevel: coverImage.nsfwLevel,
          hash: coverImage.hash,
          width: coverImage.width,
          height: coverImage.height,
          type: coverImage.type,
          ...(forEdit && { restricted: isRestrictedImage(coverImage) }),
        }
      : null,
    startsAt: challenge.startsAt,
    endsAt: challenge.endsAt,
    visibleAt: challenge.visibleAt,
    status: challenge.status,
    source: challenge.source,
    buzzType: challenge.buzzType,
    eventId: challenge.eventId,
    nsfwLevel: challenge.nsfwLevel,
    allowedNsfwLevel: challenge.allowedNsfwLevel,
    modelVersionIds: challenge.modelVersionIds,
    models,
    collectionId: challenge.collectionId,
    maxEntriesPerUser: challenge.maxEntriesPerUser,
    entryFee: challenge.entryFee,
    prizes: challenge.prizes,
    entryPrize: challenge.entryPrize,
    entryPrizeRequirement: challenge.entryPrizeRequirement,
    prizePool: challenge.prizePool,
    prizeMode: challenge.prizeMode,
    basePrizePool: challenge.basePrizePool,
    buzzPerAction: challenge.buzzPerAction,
    poolTrigger: challenge.poolTrigger,
    maxPrizePool: challenge.maxPrizePool,
    prizeDistribution: challenge.prizeDistribution,
    reviewCostType: challenge.reviewCostType,
    reviewCost: challenge.reviewCost,
    entryCount,
    createdById,
    createdBy: {
      ...creator,
      profilePicture: profilePictures[createdById] ?? null,
      cosmetics: cosmetics[createdById] ?? null,
    },
    judge,
    winners,
    completionSummary,
    judgedTagId: challengeConfig.judgedTagId ?? null,
    // Public by design: the upsert form promises entrants the rubric is shown publicly.
    judgingCategories: parsed.success ? parsed.data : null,
    // Internal fields used only by getChallengeForEdit
    _internal: {
      judgingPrompt: challenge.judgingPrompt,
      reviewPercentage: challenge.reviewPercentage,
      operationBudget: challenge.operationBudget,
      themeElements,
      entryFee: challenge.entryFee,
      maxParticipants: challenge.maxParticipants,
    },
  };
}

/**
 * Public challenge detail — strips sensitive fields that could give users
 * an unfair advantage (judging prompt, theme elements, etc.).
 */
export async function getChallengeDetail(
  id: number,
  viewerId?: number,
  isGreen?: boolean,
  isModerator?: boolean,
  canAccessUserChallenges = false
): Promise<ChallengeDetail | null> {
  const challenge = await getChallengeById(id);
  if (!challenge) return null;

  const checksUserGates = challenge.source === ChallengeSource.User && canAccessUserChallenges;
  const [blockedByCreator, cover] = await Promise.all([
    checksUserGates && viewerId != null && !isModerator
      ? amIBlockedByUser({ userId: viewerId, targetUserId: challenge.createdById ?? undefined })
      : false,
    checksUserGates && challenge.coverImageId
      ? dbRead.image.findUnique({
          where: { id: challenge.coverImageId },
          select: { poi: true, ingestion: true, nsfwLevel: true },
        })
      : null,
  ]);
  if (
    isChallengeDetailHidden(
      challenge,
      { id: viewerId, isModerator, isGreen, canAccessUserChallenges, blockedByCreator },
      cover,
      new Date()
    )
  )
    return null;

  const { _internal, ...detail } = await buildChallengeDetail(challenge, { isGreen, viewerId });
  return detail;
}

/**
 * Moderator-only challenge detail — returns all fields including sensitive
 * ones needed for the edit form (judging prompt, theme elements, etc.).
 * Bypasses visibility checks.
 */
export async function getChallengeForEdit(
  id: number,
  { seesReportListed = false }: { seesReportListed?: boolean } = {}
): Promise<ChallengeDetailForEdit | null> {
  const challenge = await getChallengeById(id);
  if (!challenge) return null;

  const { _internal, ...detail } = await buildChallengeDetail(challenge, undefined, {
    forEdit: true,
    seesReportListed,
  });
  return { ...detail, ..._internal };
}

export async function getUpcomingThemes(count: number): Promise<UpcomingTheme[]> {
  const items = await dbRead.$queryRaw<
    Array<{
      startsAt: Date;
      theme: string | null;
      modelName: string | null;
      modelCreator: string | null;
    }>
  >`
    SELECT
      c."startsAt",
      c.theme,
      (SELECT m.name FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId" WHERE mv.id = c."modelVersionIds"[1]) as "modelName",
      (SELECT u.username FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId" JOIN "User" u ON u.id = m."userId" WHERE mv.id = c."modelVersionIds"[1]) as "modelCreator"
    FROM "Challenge" c
    WHERE c."visibleAt" <= NOW()
    AND c.status IN (
      ${ChallengeStatus.Scheduled}::"ChallengeStatus",
      ${ChallengeStatus.Active}::"ChallengeStatus"
    )
    AND c."startsAt" > NOW()
    ORDER BY c."startsAt" ASC
    LIMIT ${count}
  `;

  return items.map((item) => ({
    date: item.startsAt.toISOString().split('T')[0],
    theme: item.theme || 'Mystery Theme',
    modelName: item.modelName || 'Any Model',
    modelCreator: item.modelCreator || null,
  }));
}

export async function getModeratorChallenges(input: GetModeratorChallengesInput) {
  const { query, status, source, limit, cursor } = input;

  // Build WHERE conditions using parameterized queries (SQL injection safe)
  const conditions: Prisma.Sql[] = [];

  if (status && status.length > 0) {
    const statusValues = status.map((s) => Prisma.sql`${s}::"ChallengeStatus"`);
    conditions.push(Prisma.sql`c.status IN (${Prisma.join(statusValues)})`);
  }

  if (source && source.length > 0) {
    const sourceValues = source.map((s) => Prisma.sql`${s}::"ChallengeSource"`);
    conditions.push(Prisma.sql`c.source IN (${Prisma.join(sourceValues)})`);
  }

  if (query) {
    const searchPattern = `%${query}%`;
    conditions.push(Prisma.sql`(c.title ILIKE ${searchPattern} OR c.theme ILIKE ${searchPattern})`);
  }

  // The "startsAt:id" cursor points to the first challenge on the next page. It must match the
  // ORDER BY below (startsAt DESC, id DESC); filtering on id alone skips or repeats rows.
  if (cursor) {
    const lastColon = cursor.lastIndexOf(':');
    if (lastColon !== -1) {
      const startsAt = new Date(cursor.slice(0, lastColon));
      const id = parseInt(cursor.slice(lastColon + 1), 10);
      if (!isNaN(id) && !isNaN(startsAt.getTime())) {
        conditions.push(
          Prisma.sql`(c."startsAt" < ${startsAt} OR (c."startsAt" = ${startsAt} AND c.id <= ${id}))`
        );
      }
    }
  }

  const whereClause =
    conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;

  // Entry count now from CollectionItem
  const items = await dbRead.$queryRaw<
    Array<{
      id: number;
      title: string;
      theme: string | null;
      startsAt: Date;
      endsAt: Date;
      visibleAt: Date;
      status: ChallengeStatus;
      source: ChallengeSource;
      prizePool: number;
      entryCount: bigint;
      reviewCostType: ChallengeReviewCostType;
      reviewCost: number;
      collectionId: number;
      createdById: number;
      creatorUsername: string | null;
    }>
  >`
    SELECT
      c.id,
      c.title,
      c.theme,
      c."startsAt",
      c."endsAt",
      c."visibleAt",
      c.status,
      c.source,
      c."prizePool",
      c."reviewCostType",
      c."reviewCost",
      (SELECT COUNT(*) FROM "CollectionItem" WHERE "collectionId" = c."collectionId" AND status = 'ACCEPTED') as "entryCount",
      c."collectionId",
      c."createdById",
      u.username as "creatorUsername"
    FROM "Challenge" c
    JOIN "User" u ON u.id = c."createdById"
    ${whereClause}
    ORDER BY c."startsAt" DESC, c.id DESC
    LIMIT ${limit + 1}
  `;

  let nextCursor: string | undefined;
  if (items.length > limit) {
    const nextItem = items.pop();
    if (nextItem) nextCursor = `${nextItem.startsAt.toISOString()}:${nextItem.id}`;
  }

  return {
    items: items.map((item) => ({
      ...item,
      entryCount: Number(item.entryCount),
    })),
    nextCursor,
  };
}

// An edit derives nsfwLevel from allowedNsfwLevel; a moderator's resolved rating outranks it.
function pinModeratorNsfwLevel(tx: Prisma.TransactionClient, id: number) {
  return tx.$executeRaw`
    UPDATE "Challenge" SET "nsfwLevel" = "moderatorNsfwLevel"
    WHERE id = ${id}
      AND "moderatorNsfwLevel" IS NOT NULL
      AND "nsfwLevel" IS DISTINCT FROM "moderatorNsfwLevel"
  `;
}

export async function upsertChallenge({
  userId,
  ...input
}: UpsertChallengeInput & { userId: number }) {
  const {
    id,
    coverImage,
    judgeId,
    eventId,
    themeElements: inputThemeElements,
    judgingCategories: judgingCategoriesInput,
    ...data
  } = input;

  // Derive label + criteria from the ChallengeCategory library (throws on unknown keys) so only
  // server-derived text is persisted / reaches the judge prompt.
  const judgingCategories = judgingCategoriesInput?.length
    ? await resolveJudgingCategories(judgingCategoriesInput)
    : null;

  // Defense-in-depth: validate endsAt > startsAt (also validated by Zod schema)
  if (data.endsAt <= data.startsAt) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'End date must be after start date',
    });
  }

  if (!id) await assertNotParticipationBanned(userId);

  // Resolved before the cover image below: only the create path (no id) needs this, and a
  // misconfigured judge must not leave an orphaned cover Image behind.
  const collectionOwnerId = id ? undefined : await resolveChallengeCollectionOwnerId(judgeId);

  const existingChallenge = id
    ? await dbRead.challenge.findUnique({
        where: { id },
        select: {
          collectionId: true,
          metadata: true,
          status: true,
          startsAt: true,
          modelVersionIds: true,
          allowedNsfwLevel: true,
          source: true,
          maxEntriesPerUser: true,
          entryPrizeRequirement: true,
          prizeMode: true,
          basePrizePool: true,
          buzzPerAction: true,
          poolTrigger: true,
          maxPrizePool: true,
          prizeDistribution: true,
          judgingCategories: true,
          coverImageId: true,
        },
      })
    : null;

  // Handle cover image - reuse the supplied id, else reuse/verify-then-create (like Article
  // does). No ownership check here: this is the moderator path, as before.
  const coverImageId = await resolveCoverImageId({
    coverImage,
    userId,
    currentCoverId: existingChallenge?.coverImageId,
  });

  // Helper: resolve judging config and generate theme elements.
  async function tryGenerateThemeElements(
    theme: string,
    resourceConcept?: string
  ): Promise<string[] | undefined> {
    const challengeConfig = await getChallengeConfig();
    const resolvedJudgeId = judgeId ?? challengeConfig.defaultJudgeId;
    if (!resolvedJudgeId) return undefined;

    const judgingConfig = await getJudgingConfig(resolvedJudgeId);
    const elements = await generateThemeElements({ theme, resourceConcept, config: judgingConfig });

    return elements.length ? elements : undefined;
  }

  if (id) {
    // Update existing challenge
    const challenge = existingChallenge;
    if (!challenge) throw throwNotFoundError('Challenge not found');

    // Block edits to terminal/completing challenges
    if (
      challenge.status === ChallengeStatus.Completing ||
      challenge.status === ChallengeStatus.Completed ||
      challenge.status === ChallengeStatus.Cancelled
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `Cannot edit a ${challenge.status.toLowerCase()} challenge.`,
      });
    }

    // For Active challenges: restore locked fields from DB (silently override attempted changes)
    if (challenge.status === ChallengeStatus.Active) {
      data.status = challenge.status;
      data.startsAt = challenge.startsAt;
      data.modelVersionIds = challenge.modelVersionIds;
      data.allowedNsfwLevel = challenge.allowedNsfwLevel;
      data.source = challenge.source as typeof data.source;
      data.maxEntriesPerUser = challenge.maxEntriesPerUser;
      data.entryPrizeRequirement = challenge.entryPrizeRequirement;
      data.prizeMode = challenge.prizeMode as typeof data.prizeMode;
      data.basePrizePool = challenge.basePrizePool;
      data.buzzPerAction = challenge.buzzPerAction;
      data.poolTrigger = challenge.poolTrigger as typeof data.poolTrigger;
      data.maxPrizePool = challenge.maxPrizePool;
      data.prizeDistribution = challenge.prizeDistribution as typeof data.prizeDistribution;

      // Validate endsAt > now() for Active challenges (can't set end date to the past)
      if (data.endsAt <= new Date()) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'End date must be in the future for an active challenge.',
        });
      }
    }

    // Judging categories lock once the challenge starts — entries are already judged against
    // them. Locked for every post-Scheduled status (not just Active): rewriting them on a
    // Completing/Completed/Cancelled challenge would make re-review rescore already-judged
    // entries under a different rubric.
    const effectiveJudgingCategories =
      challenge.status !== ChallengeStatus.Scheduled
        ? (challenge.judgingCategories as Prisma.InputJsonValue) ?? Prisma.JsonNull
        : judgingCategories
        ? (judgingCategories as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull;

    // Resolve theme elements: use provided ones, keep existing, or auto-generate
    const existingMetadata = parseChallengeMetadata(challenge.metadata);
    const existingThemeElements = existingMetadata.themeElements;
    let themeElements: string[] | undefined;
    if (inputThemeElements?.length) {
      // Explicitly provided by the form — use as-is
      themeElements = inputThemeElements;
    } else if (data.theme && !existingThemeElements?.length) {
      // No existing elements and none provided — auto-generate
      themeElements = await tryGenerateThemeElements(data.theme, existingMetadata.resourceConcept);
    }

    // Use transaction to update both challenge and collection metadata atomically
    const updatedChallenge = await dbWrite.$transaction(async (tx) => {
      // Conditional on the status we VALIDATED, for the same reason as the Scheduled-only edit
      // path below: the findUnique above ran on the read replica, and `tryGenerateThemeElements`
      // can spend seconds in an LLM call before we get here. `claimChallengeForCompletion` may
      // have flipped the challenge to Completing in that window. An unconditional update would
      // then write `data.status` (pinned back to the pre-read Active) and the stale metadata
      // snapshot over the fresh claim — un-claiming a challenge mid-completion and dropping the
      // completingClaimedAt stamp the stuck-challenge reset keys off.
      const { count } = await tx.challenge.updateMany({
        where: { id, status: challenge.status },
        data: {
          ...data,
          nsfwLevel: deriveChallengeNsfwLevel(data.allowedNsfwLevel ?? 1),
          coverImageId,
          judgeId: judgeId ?? null,
          eventId: eventId ?? null,
          modelVersionIds: data.modelVersionIds ?? [],
          prizes: data.prizes,
          entryPrize: data.entryPrize ? data.entryPrize : Prisma.JsonNull,
          prizeDistribution: data.prizeDistribution
            ? (data.prizeDistribution as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
          judgingCategories: effectiveJudgingCategories,
          // KNOWN, MEASURED, AND DELIBERATELY NOT FIXED: this is a stale full-column replace.
          // `existingMetadata` comes from the REPLICA read above, so a SAME-status write committing
          // between that read and this one is dropped. The status predicate on this updateMany does
          // not cover that; only a jsonb `||` merge would.
          //
          // It is not worth the second raw-SQL write inside this transaction, because both the
          // probability and the consequence are near zero:
          //   - The concurrent writers of this column are the review job (`reviewedAt` and
          //     `pendingReview`, every 10 minutes) and a moderator re-judge (`pendingReview`). To
          //     lose a write, a save of that specific challenge must straddle one of those
          //     instantaneous UPDATEs. On the common path (the edit form
          //     pre-fills themeElements, so no LLM call runs) the window is replica lag plus the
          //     request — sub-second. The auto-generate branch's multi-second LLM window is wider
          //     but only fires when a theme is set and no elements are stored.
          //   - Losing `reviewedAt` costs a WIDER SCAN, not re-judging. Losing a `pendingReview`
          //     key a re-judge wrote is worse: that entry's tag and comment are already gone, so
          //     it is left unscored. 🔴 An earlier version of this note
          //     claimed it "re-judges the whole backlog at LLM cost" — that is WRONG. The same
          //     WHERE clause carries `notYetReviewedByJudge` (a NOT EXISTS on the judge's comment
          //     for that image), which excludes every already-scored entry regardless of the
          //     watermark. The watermark is a scan optimisation, not the dedupe.
          //   - The other fields are self-protecting: `reconciliation.paidUserIds` cannot cause a
          //     double-pay (participation prizes use a deterministic
          //     `challenge-entry-prize-{cid}-{uid}` id and the ledger dedupes), and
          //     `completingClaimedAt` is the DIFFERENT-status case the predicate above already
          //     closes.
          // Revisit only with evidence of an actual loss. See server/prom/challenge.metrics.ts.
          ...(themeElements && {
            metadata: { ...existingMetadata, themeElements },
          }),
        },
      });
      if (count === 0) {
        // Rare by construction, so log it — otherwise there is no way to tell whether this guard
        // has ever fired, or to distinguish a genuine race from replica lag (below).
        logToAxiom({
          type: 'warning',
          name: 'challenge-upsert-status-precondition-failed',
          challengeId: id,
          message: `upsertChallenge aborted: challenge ${id} was no longer '${challenge.status}' at write time`,
          readStatus: challenge.status,
        });
        // Deliberately NOT "reload and try again": `challenge.status` came from the read REPLICA,
        // so this also fires when a transition already committed on the primary and has not
        // replicated yet — a reload re-reads the same lagging replica and cannot clear it. It also
        // fires when the row was deleted outright, where "status changed" is the wrong diagnosis.
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'This challenge changed while you were saving (it may have started, been completed, or been cancelled). Re-open it in a moment to see its current state.',
        });
      }
      await pinModeratorNsfwLevel(tx, id);
      const updated = await tx.challenge.findUniqueOrThrow({ where: { id } });

      // Sync collection metadata if challenge has a collection
      if (challenge.collectionId) {
        // Get current collection metadata to merge with updates
        const collection = await tx.collection.findUnique({
          where: { id: challenge.collectionId },
          select: { metadata: true },
        });

        const currentMetadata = {
          ...(collection?.metadata as CollectionMetadataSchema),
          submissionStartDate: data.startsAt,
          submissionEndDate: data.endsAt,
          maxItemsPerUser: data.maxEntriesPerUser,
          forcedBrowsingLevel: data.allowedNsfwLevel,
        };

        await tx.collection.update({
          where: { id: challenge.collectionId },
          data: { metadata: currentMetadata },
        });
      }

      return updated;
    });

    return updatedChallenge;
  } else {
    // Auto-activate if startsAt is in the past or now
    const status = data.startsAt <= new Date() ? ChallengeStatus.Active : data.status;

    // Resolve theme elements: use provided ones or auto-generate
    const newThemeElements = inputThemeElements?.length
      ? inputThemeElements
      : data.theme
      ? await tryGenerateThemeElements(data.theme)
      : undefined;

    // Copied from the judge, not referenced: editing a judge must not re-point a live challenge.
    const judgingEngine = await challengeJudgingEngineForCreate(judgeId);

    // Create new challenge with a Contest Collection for entries
    const challenge = await dbWrite.$transaction(async (tx) => {
      // First create the collection with proper Contest Mode settings
      const collection = await tx.collection.create({
        data: {
          name: `Challenge: ${data.title}`,
          description: data.description || `Entries for challenge: ${data.title}`,
          // Guaranteed set: this branch only runs when id is falsy (see resolution above).
          userId: collectionOwnerId!,
          mode: CollectionMode.Contest,
          write: CollectionWriteConfiguration.Review,
          read: CollectionReadConfiguration.Public,
          type: CollectionType.Image,
          imageId: coverImageId,
          metadata: {
            maxItemsPerUser: data.maxEntriesPerUser ?? 20,
            submissionStartDate: data.startsAt,
            submissionEndDate: data.endsAt,
            forcedBrowsingLevel: data.allowedNsfwLevel ?? 1,
            disableFollowOnSubmission: true,
            disableTagRequired: true,
          },
        },
      });

      // Then create the challenge linked to the collection
      return await tx.challenge.create({
        data: {
          ...data,
          status,
          nsfwLevel: deriveChallengeNsfwLevel(data.allowedNsfwLevel ?? 1),
          coverImageId,
          judgeId: judgeId ?? null,
          eventId: eventId ?? null,
          collectionId: collection.id,
          createdById: userId,
          modelVersionIds: data.modelVersionIds ?? [],
          allowedNsfwLevel: data.allowedNsfwLevel ?? 1,
          entryPrizeRequirement: data.entryPrizeRequirement ?? 10,
          prizes: data.prizes,
          entryPrize: data.entryPrize ? data.entryPrize : Prisma.JsonNull,
          prizeDistribution: data.prizeDistribution
            ? (data.prizeDistribution as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
          judgingCategories: judgingCategories
            ? (judgingCategories as unknown as Prisma.InputJsonValue)
            : Prisma.JsonNull,
          ...judgingEngine,
          ...(newThemeElements && { metadata: { themeElements: newThemeElements } }),
        },
      });
    });

    return challenge;
  }
}

// Create/update a PUBLIC (user-created) challenge. Restricted, safe path — forces
// source=User, scan gating (Pending), category-based judging (no free-form prompt),
// entry-fee funding (Dynamic pool). Entry-fee charging + initial-prize escrow are live
// via challenge-funding.ts.
export async function upsertUserChallenge({
  userId,
  buzzType,
  isModerator,
  ...input
}: UserChallengeUpsertInput & {
  userId: number;
  buzzType: ChallengeBuzzType;
  isModerator?: boolean;
}) {
  const {
    id,
    coverImage,
    judgeId,
    themeElements,
    entryFee,
    initialPrizeBuzz,
    prizeDistribution,
    judgingCategories,
    maxParticipants,
    ...rest
  } = input;

  if (rest.endsAt <= rest.startsAt) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'End date must be after start date' });
  }

  // Duration bounds are intrinsic to the payload (also validated by the Zod schema), so they
  // apply on create and edit alike.
  const durationMs = rest.endsAt.getTime() - rest.startsAt.getTime();
  if (durationMs < CHALLENGE_MIN_DURATION_MS) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Challenge must run for at least ${CHALLENGE_MIN_DURATION_HOURS} hours.`,
    });
  }
  if (durationMs > CHALLENGE_MAX_DURATION_MS) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Challenge cannot run longer than ${CHALLENGE_MAX_DURATION_DAYS} days.`,
    });
  }

  // Start must be at least CHALLENGE_MIN_START_LEAD_HOURS out (no "starts right now") and at
  // most CHALLENGE_MAX_START_LEAD_DAYS out (no far-future squatting). On create these always
  // apply; on edit they're only re-checked when the start date actually moves (guarded below,
  // against the stored startsAt), so an unrelated edit near start time isn't blocked.
  const minStartsAt = getMinUserChallengeStartsAt();
  const maxStartsAt = getMaxUserChallengeStartsAt();
  if (!id && rest.startsAt < minStartsAt) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Challenge must start at least ${CHALLENGE_MIN_START_LEAD_HOURS} hours from now.`,
    });
  }
  if (!id && rest.startsAt > maxStartsAt) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Challenge cannot start more than ${CHALLENGE_MAX_START_LEAD_DAYS} days from now.`,
    });
  }

  // Judge must be an existing, active judge — users can only pick, not create or reprompt one.
  // Read/write parity: validate against exactly the set the user picker offered (getActiveJudges),
  // including the whitelist fallback — never a separate query that could drift from the form.
  if (judgeId != null) {
    const selectableJudges = await getUserSelectableJudges();
    if (!selectableJudges.some((j) => j.id === judgeId))
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Selected judge is not available.' });
  }

  const allowedNsfwLevel = rest.allowedNsfwLevel ?? sfwBrowsingLevelsFlag;
  // buzzType is derived from the caller's current domain, but it's immutable once stored — on
  // create it's what will be stored, so gate here; on edit the STORED buzzType is what matters
  // (gated below, against `existing.buzzType`, after it's loaded).
  if (!id && isNonSfwForGreen(buzzType, allowedNsfwLevel))
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Green challenges must be Safe-For-Work.',
    });
  const themeEls = themeElements?.length ? themeElements : undefined;

  // Before the cover image below, so a refused write leaves no orphan Image behind.
  await throwOnBlockedUserContent(
    [rest.title, rest.description, rest.theme, rest.invitation, ...(themeEls ?? [])],
    { isModerator, surface: 'challenge' }
  );

  // Derive label + criteria from the ChallengeCategory library (throws on unknown keys) so only
  // server-derived text is persisted / reaches the judge prompt.
  const resolvedJudgingCategories = await resolveJudgingCategories(judgingCategories);

  // Create — gate on eligibility (score + standing + tier concurrent cap) before creating any
  // resources, so an ineligible caller can't leave an orphan cover Image behind. Edit — only
  // re-check account standing (banned/deleted/muted/active-strike), NOT the score/cap/daily-limit
  // create gates, so a since-muted/struck/banned creator can't keep editing a Scheduled challenge
  // while a transient dip in the (known-flaky) creator score doesn't lock out an otherwise-good
  // creator from editing their own challenge.
  if (!id) await assertCanCreateUserChallenge(userId);
  else await assertUserAccountInGoodStanding(userId);

  // Resolved before the cover image below, for the same reason as the eligibility check above:
  // a misconfigured judge must not leave an orphaned cover Image behind.
  const collectionOwnerId = id ? undefined : await resolveChallengeCollectionOwnerId(judgeId);

  const existingUserChallenge = id
    ? await dbRead.challenge.findUnique({
        where: { id },
        select: {
          createdById: true,
          source: true,
          status: true,
          collectionId: true,
          basePrizePool: true,
          metadata: true,
          buzzType: true,
          startsAt: true,
          title: true,
          description: true,
          theme: true,
          invitation: true,
          coverImageId: true,
        },
      })
    : null;

  // Cover image: reuse an existing Image or create one from the upload (like the mod path).
  // A reused id must belong to the caller — otherwise anyone could surface another user's
  // (possibly unpublished/blocked) image on a public challenge card, and the challenge scan
  // only covers text.
  const coverImageId = await resolveCoverImageId({
    coverImage,
    userId,
    currentCoverId: existingUserChallenge?.coverImageId,
    assertOwnership: async (imageId) => {
      // Regular users must own the reused image. Moderators skip the ownership check entirely
      // (trusted role — typically re-saving the creator's existing cover during a mod edit).
      const ownedImage = await dbRead.image.findFirst({
        where: isModerator ? { id: imageId } : { id: imageId, userId },
        select: { id: true },
      });
      if (!ownedImage)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cover image not found.' });
    },
  });

  // Fields shared by create + update. Entry-fee funded pools are modeled with the existing
  // Dynamic prize machinery: pool grows by `buzzPerAction` (net of the house cut) per entry.
  const commonData = {
    title: rest.title,
    description: rest.description ?? null,
    theme: rest.theme,
    invitation: rest.invitation ?? null,
    coverImageId,
    allowedNsfwLevel,
    nsfwLevel: deriveChallengeNsfwLevel(allowedNsfwLevel),
    modelVersionIds: rest.modelVersionIds ?? [],
    maxEntriesPerUser: rest.maxEntriesPerUser,
    maxParticipants: maxParticipants ?? null,
    startsAt: rest.startsAt,
    endsAt: rest.endsAt,
    judgeId,
    judgingPrompt: null,
    judgingCategories: resolvedJudgingCategories as unknown as Prisma.InputJsonValue,
    entryFee,
    prizeMode: PrizeMode.Dynamic,
    poolTrigger: PoolTrigger.Entry,
    buzzPerAction: getEntryPoolContribution(entryFee),
    basePrizePool: initialPrizeBuzz,
    // Seed the displayed pool with the escrowed initial prize so an Upcoming challenge
    // shows its prize before the dynamic-pool recompute job runs (it only runs once Active).
    prizePool: initialPrizeBuzz,
    prizeDistribution: prizeDistribution as unknown as Prisma.InputJsonValue,
  };

  if (id) {
    const existing = existingUserChallenge;
    if (!existing) throw throwNotFoundError('Challenge not found');
    if (existing.source !== ChallengeSource.User)
      throw new TRPCError({ code: 'FORBIDDEN', message: 'This challenge cannot be edited here.' });
    if (existing.createdById !== userId && !isModerator)
      throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only edit your own challenges.' });
    // Text/config locks once live: only Scheduled challenges with no entries yet are editable.
    if (existing.status !== ChallengeStatus.Scheduled)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'A published challenge can no longer be edited.',
      });
    if (existing.collectionId) {
      const entryCount = await dbRead.collectionItem.count({
        where: { collectionId: existing.collectionId },
      });
      if (entryCount > 0)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'This challenge already has entries and can no longer be edited.',
        });
    }
    // buzzType is editable while Scheduled, but not once an initial prize is escrowed — it was
    // charged in the old currency, so switching would strand those funds. Reject that case.
    const existingBuzzType: ChallengeBuzzType = existing.buzzType === 'green' ? 'green' : 'yellow';
    if (buzzType !== existingBuzzType && existing.basePrizePool > 0)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Remove the initial prize before changing the challenge currency.',
      });
    if (isNonSfwForGreen(buzzType, allowedNsfwLevel))
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Green challenges must be Safe-For-Work.',
      });

    const startChanged = rest.startsAt.getTime() !== existing.startsAt.getTime();
    if (startChanged && rest.startsAt < minStartsAt)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Challenge must start at least ${CHALLENGE_MIN_START_LEAD_HOURS} hours from now.`,
      });
    if (startChanged && rest.startsAt > maxStartsAt)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Challenge cannot start more than ${CHALLENGE_MAX_START_LEAD_DAYS} days from now.`,
      });

    // Only reset the scan verdict when the moderated text actually changed. Resetting on every
    // edit deadlocks: the re-scan submit dedups on contentHash against the already-Succeeded
    // EntityModeration row, so no webhook ever flips ingestion back to Scanned and the challenge
    // sits hidden until the activation job voids it.
    const moderatedTextChanged =
      // themeElements lives in metadata (no Challenge column), so it rides along only for the
      // moderation-text comparison — never in the commonData row write.
      buildChallengeModerationText({ ...commonData, themeElements: themeEls ?? null }) !==
      buildChallengeModerationText({
        ...existing,
        themeElements: parseChallengeMetadata(existing.metadata).themeElements,
      });

    // Write themeElements on every edit — including clears. A dropped clear would make the
    // reset scan resubmit byte-identical text, hit the contentHash dedup, and strand the
    // challenge at Pending until the activation job voids it (the #3160 deadlock).
    const nextMetadata = { ...parseChallengeMetadata(existing.metadata) };
    if (themeEls) nextMetadata.themeElements = themeEls;
    else delete nextMetadata.themeElements;

    const updated = await dbWrite.$transaction(async (tx) => {
      // Conditional on status IN THE WRITE: the Scheduled/entry-count checks above ran on the
      // read replica, so the hourly activation job (or a racing entry charge) could have flipped
      // this challenge Active in between — an unconditional update would then rewrite prizePool
      // over real collected contributions and hide a live challenge behind the scan gate.
      const { count } = await tx.challenge.updateMany({
        where: { id, status: ChallengeStatus.Scheduled },
        data: {
          ...commonData,
          buzzType,
          // The initial prize is escrowed once at creation; never let an edit rewrite the
          // (already-charged) pool from client input — that would pay out unfunded Buzz.
          // Edits are limited to Scheduled + no entries, so the pool equals the base here.
          basePrizePool: existing.basePrizePool,
          prizePool: existing.basePrizePool,
          ...(moderatedTextChanged && {
            ingestion: ChallengeIngestionStatus.Pending,
            scannedAt: null,
          }),
          // Recompute the visibility window from the (possibly updated) start date.
          visibleAt: getUserChallengeVisibleAt(rest.startsAt),
          metadata: nextMetadata,
        },
      });
      if (count === 0)
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'A published challenge can no longer be edited.',
        });
      await pinModeratorNsfwLevel(tx, id);
      const saved = await tx.challenge.findUniqueOrThrow({ where: { id } });

      if (existing.collectionId) {
        const collection = await tx.collection.findUnique({
          where: { id: existing.collectionId },
          select: { metadata: true },
        });
        await tx.collection.update({
          where: { id: existing.collectionId },
          data: {
            metadata: {
              ...(collection?.metadata as CollectionMetadataSchema),
              submissionStartDate: rest.startsAt,
              submissionEndDate: rest.endsAt,
              maxItemsPerUser: rest.maxEntriesPerUser,
              forcedBrowsingLevel: allowedNsfwLevel,
            },
          },
        });
      }

      return saved;
    });

    // Re-scan only text changes (fail-soft; the scan gate hides it until Scanned).
    if (moderatedTextChanged) await scanUserChallenge(id);
    return updated;
  }

  // Copied from the judge, not referenced: editing a judge must not re-point a live challenge.
  const judgingEngine = await challengeJudgingEngineForCreate(judgeId);

  const created = await dbWrite.$transaction(async (tx) => {
    const collection = await tx.collection.create({
      data: {
        name: `Challenge: ${rest.title}`,
        description: rest.description || `Entries for challenge: ${rest.title}`,
        // Guaranteed set: this branch only runs when id is falsy (see resolution above).
        userId: collectionOwnerId!,
        mode: CollectionMode.Contest,
        write: CollectionWriteConfiguration.Review,
        read: CollectionReadConfiguration.Public,
        type: CollectionType.Image,
        imageId: coverImageId,
        metadata: {
          maxItemsPerUser: rest.maxEntriesPerUser,
          submissionStartDate: rest.startsAt,
          submissionEndDate: rest.endsAt,
          forcedBrowsingLevel: allowedNsfwLevel,
          disableFollowOnSubmission: true,
          disableTagRequired: true,
        },
      },
    });

    const created = await tx.challenge.create({
      data: {
        ...commonData,
        collectionId: collection.id,
        createdById: userId,
        source: ChallengeSource.User,
        buzzType,
        status: ChallengeStatus.Scheduled,
        ingestion: ChallengeIngestionStatus.Pending,
        // Visible from 1 week before start (and only once scanned — the ingestion gate is separate).
        visibleAt: getUserChallengeVisibleAt(rest.startsAt),
        ...judgingEngine,
        ...(themeEls && { metadata: { themeElements: themeEls } }),
      },
    });

    // Creator auto-tracks their own challenge so they get ending-soon/results notifications
    // without opting in; same txn so a failed write rolls the challenge back.
    await tx.challengeEngagement.create({
      data: { type: 'Notify', challengeId: created.id, userId },
    });

    return created;
  });

  // Escrow the creator's initial prize (if any). On failure, roll back the unfunded
  // challenge + its auto-created collection so we never leave a partially funded challenge.
  if (initialPrizeBuzz > 0) {
    try {
      await chargeInitialPrize({
        challengeId: created.id,
        userId,
        amount: initialPrizeBuzz,
        fromAccountType: buzzType,
      });
    } catch (e) {
      // Prize charge failed — remove the unfunded challenge + its auto-created collection. If the
      // cleanup itself fails we'd strand an unfunded challenge, so log loudly instead of swallowing.
      await dbWrite.challenge.delete({ where: { id: created.id } }).catch((cleanupError) => {
        logToAxiom({
          type: 'error',
          name: 'user-challenge-rollback-failed',
          message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          stack: cleanupError instanceof Error ? cleanupError.stack : undefined,
          challengeId: created.id,
          userId,
        });
      });
      if (created.collectionId)
        await dbWrite.collection
          .delete({ where: { id: created.collectionId } })
          .catch((cleanupError) => {
            logToAxiom({
              type: 'error',
              name: 'user-challenge-collection-rollback-failed',
              message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
              stack: cleanupError instanceof Error ? cleanupError.stack : undefined,
              challengeId: created.id,
              collectionId: created.collectionId,
              userId,
            });
          });
      throw e;
    }
  }

  // Moderation scan (fail-soft) — flips Pending → Scanned/Blocked; hidden until Scanned.
  await scanUserChallenge(created.id);

  // Funnel telemetry (create path only — edits return above). This function only ever creates
  // source=User challenges (ChallengeSource.User is written into commonData above).
  recordChallengeCreated({ source: ChallengeSource.User, buzzType });

  return created;
}

// Submits a user challenge's author-supplied text (title/theme/description/invitation) to the
// async text-moderation pipeline (`EntityModeration` + XGuard). The result callback resolves
// ingestion via `challengeModerationAdapter`: `blocked` → Blocked (hidden), `nsfw` → Scanned with
// nsfwLevel floored to R, clean → Scanned. Idempotent — unchanged content dedups on contentHash.
// The scan gate keeps the challenge hidden until it reaches Scanned.
export async function scanUserChallenge(challengeId: number): Promise<void> {
  const challenge = await dbRead.challenge.findUnique({
    where: { id: challengeId },
    select: {
      title: true,
      description: true,
      theme: true,
      invitation: true,
      metadata: true,
      source: true,
    },
  });
  if (!challenge) return;

  try {
    await submitTextModerationOrScan({
      entityType: 'Challenge',
      entityId: challengeId,
      onActiveSkip: (reason) => settleSkippedChallengeScan(challengeId, reason),
      xguard: () =>
        submitTextModeration({
          entityType: 'Challenge',
          entityId: challengeId,
          content: buildChallengeModerationText({
            ...challenge,
            themeElements: parseChallengeMetadata(challenge.metadata).themeElements,
          }),
          labels: [...CHALLENGE_MODERATION_LABELS],
          priority: 'low',
        }),
    });
  } catch (e) {
    // Submit failure already persists a Failed EntityModeration row (the retry cron re-submits);
    // log but don't rethrow so create/edit isn't blocked on a moderation-gateway hiccup. Counted as
    // a scan 'error' — a distinct SUBMIT-time failure vs the adapter's terminal applyFailure error.
    recordChallengeScanResult({ source: challenge.source, result: 'error' });
    logToAxiom({
      type: 'error',
      name: 'user-challenge-scan-failed',
      message: e instanceof Error ? e.message : String(e),
      stack: e instanceof Error ? e.stack : undefined,
      challengeId,
    });
  }
}

// Moderator-initiated rescan of a challenge's own content: the moderated text and the cover image.
// `forceRescan` bypasses the contentHash dedup so an unchanged challenge still produces a fresh
// orchestrator workflow (the dedup is what stranded challenges at Pending in #3160).
//
// Deliberately does NOT reset `ingestion`/`scannedAt`: the adapter writes the terminal state when
// the webhook lands, so a live Active challenge stays visible instead of dropping behind the scan
// gate for the duration of the scan.
export async function rescanChallenge({
  id,
  moderatorId,
  csamReview,
}: {
  id: number;
  moderatorId: number;
  csamReview: boolean;
}): Promise<void> {
  // Primary, not the replica: a mod who edits then immediately rescans would otherwise submit the
  // pre-edit text and cache a verdict against content that no longer exists.
  const challenge = await dbWrite.challenge.findUnique({
    where: { id },
    select: {
      title: true,
      description: true,
      theme: true,
      invitation: true,
      metadata: true,
      coverImageId: true,
      createdById: true,
    },
  });
  if (!challenge) throw new TRPCError({ code: 'NOT_FOUND', message: 'Challenge not found' });

  let coverRequeued = false;
  if (challenge.coverImageId) {
    await assertMayLoosenImages([challenge.coverImageId], { csamReview });
    const cover = await dbRead.image.findUnique({
      where: { id: challenge.coverImageId },
      select: { id: true, url: true, type: true, ingestion: true },
    });
    // Already Pending means a scan is in flight — re-enqueueing would just duplicate it.
    if (cover && cover.ingestion !== ImageIngestionStatus.Pending) {
      enqueueImageIngestion({
        images: [cover],
        name: 'challenge-rescan-cover',
        userId: challenge.createdById ?? undefined,
        lowPriority: true,
      });
      coverRequeued = true;
    }
  }

  const workflow = await submitTextModerationOrScan({
    entityType: 'Challenge',
    entityId: id,
    force: true,
    xguard: () =>
      submitTextModeration({
        entityType: 'Challenge',
        entityId: id,
        content: buildChallengeModerationText({
          ...challenge,
          themeElements: parseChallengeMetadata(challenge.metadata).themeElements,
        }),
        labels: [...CHALLENGE_MODERATION_LABELS],
        priority: 'low',
        forceRescan: true,
      }),
  });

  logToAxiom({
    type: 'info',
    name: 'challenge-rescan',
    challengeId: id,
    moderatorId,
    coverRequeued,
    workflowId: workflow?.id ?? null,
  });

  // A submit failure resolves to `undefined` rather than throwing (it persists a Failed
  // EntityModeration row for the retry cron instead), so without this the moderator gets a
  // "rescan queued" confirmation for a scan that was never submitted.
  if (!workflow?.id)
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to queue the content rescan. It will be retried automatically.',
    });
}

/**
 * Moderator re-judge: undoes the judge's work on every judged entry and owes each a new review.
 * Only while the challenge is Active and open: a completed one has paid out.
 */
export async function rejudgeChallenge({
  id,
  moderatorId,
}: {
  id: number;
  moderatorId: number;
}): Promise<{ entries: number }> {
  const challenge = await dbWrite.challenge.findUnique({
    where: { id },
    select: { status: true, endsAt: true, collectionId: true, judgeId: true },
  });
  if (!challenge) throw new TRPCError({ code: 'NOT_FOUND', message: 'Challenge not found' });
  if (challenge.status !== ChallengeStatus.Active || challenge.endsAt <= new Date())
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Only an active challenge can be re-judged',
    });
  if (!challenge.collectionId)
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Challenge has no entries collection' });

  const config = await getChallengeConfig();
  const judgeId = challenge.judgeId ?? config.defaultJudgeId;
  if (!judgeId) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Challenge has no judge' });
  const { userId: judgeUserId } = await getJudgingConfigForChallenge(judgeId, config.defaultJudge);

  // The review job's lock, so no tick reads the list or writes a review in the middle of the reset.
  const lock = await acquireJobLock(REVIEW_JOB_NAME, REJUDGE_LOCK_SECONDS, sysRedis, {
    failOpen: false,
  });
  if (!lock)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'The review job is running. Try again in a few minutes.',
    });
  let reset: Awaited<ReturnType<typeof rejudgeEntries>>;
  try {
    reset = await rejudgeEntries({
      challengeId: id,
      collectionId: challenge.collectionId,
      judgeUserId,
      judgedTagId: config.judgedTagId,
    });
  } finally {
    await lock.release();
  }

  logToAxiom({
    type: 'info',
    name: 'challenge-rejudge',
    challengeId: id,
    moderatorId,
    ...reset,
  });
  return { entries: reset.entries };
}

const REJUDGE_LOCK_SECONDS = 2 * 60;

export async function updateChallengeStatus(id: number, status: ChallengeStatus) {
  const challenge = await dbWrite.challenge.update({
    where: { id },
    data: { status },
  });
  return challenge;
}

export async function deleteChallenge(id: number, { force = false }: { force?: boolean } = {}) {
  // Read on the primary, not the read replica: replica lag let a delete see a stale `Scheduled`
  // status for a challenge the activation job had just flipped to `Active`, then refund + delete a
  // now-live challenge out from under its entrants.
  const challenge = await dbWrite.challenge.findUnique({
    where: { id },
    select: { id: true, status: true, collectionId: true, source: true },
  });

  if (!challenge) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Challenge not found',
    });
  }

  // Block deletion of active challenges
  if (challenge.status === ChallengeStatus.Active) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Cannot delete an active challenge. Cancel it first.',
    });
  }

  // `ChallengeWinner` is ON DELETE CASCADE, so deleting a challenge that has paid out erases who
  // won while the Buzz stays spent in the ledger and the winners keep their cosmetics — a badge
  // with no surviving explanation. `Completing` is mid-payout, which is worse. Neither is voidable
  // (`voidChallenge` takes Active/Scheduled/Cancelled only), so this cannot be a hard block without
  // stranding moderators on a challenge that has to come down; `force` is the deliberate override
  // and no UI passes it.
  if (
    !force &&
    (challenge.status === ChallengeStatus.Completed ||
      challenge.status === ChallengeStatus.Completing)
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'This challenge has already awarded prizes. Deleting it would erase its winner records.',
    });
  }

  // Refund BEFORE deleting: refundUserChallengeFunds reads the Challenge row, so once the row is
  // gone nothing can return the creator's escrowed prize or collected entry fees. Only Scheduled or
  // already-Cancelled User challenges are refunded — a Completing/Completed pool was (or is being)
  // paid out to winners, so refunding it would double-spend from account 0.
  if (
    challenge.source === ChallengeSource.User &&
    (challenge.status === ChallengeStatus.Scheduled ||
      challenge.status === ChallengeStatus.Cancelled)
  ) {
    // If still Scheduled, atomically claim it (Scheduled -> Cancelled) first so a delete racing the
    // activation job can't refund + delete a now-live challenge: if activation won, the claim is
    // lost and we abort. An already-Cancelled challenge (voided, or a delete retried after its
    // refund threw mid-way) re-claims from Cancelled and re-refunds, so a failed refund self-heals
    // on retry rather than stranding the funds.
    const claim = await claimChallengeVoidSettlement(id, { from: [challenge.status] });
    if (claim === 'paid-out') {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'This challenge already paid out its winners, so it cannot be deleted. Contact an admin.',
      });
    }
    if (claim === 'lost') {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'This challenge is no longer in a deletable state.',
      });
    }
    await refundUserChallengeFunds(id, 'delete');
  }

  const collectionId = challenge.collectionId;

  // Outside the transaction on purpose — see detachPostsFromCollection.
  if (collectionId) await detachPostsFromCollection(collectionId);

  // Keep challenge + collection deletion in one transaction so a failed collection delete
  // cannot leave an orphaned contest collection after the challenge row is removed.
  await dbWrite.$transaction(async (tx) => {
    // Delete challenge first (cascades to ChallengeWinner)
    await tx.challenge.delete({ where: { id } });

    if (collectionId) {
      await tx.collection.delete({ where: { id: collectionId } });
    }
  });

  if (collectionId) {
    await collectionsSearchIndex.queueUpdate([
      { id: collectionId, action: SearchIndexUpdateQueueAction.Delete },
    ]);
  }

  return { success: true };
}

// User-scoped delete: a creator may delete their own challenge while it is still Scheduled (with no
// entries), or after a moderator has voided it (Cancelled). A Cancelled challenge is already dead and
// its funds refunded, so — like the moderator delete path — it may be removed regardless of entries;
// the entry-count block only guards Scheduled challenges, where deleting would erase submissions on a
// still-live challenge. Delegates to deleteChallenge, which refunds a Scheduled or Cancelled User
// challenge (idempotently) before removing challenge + collection.
export async function deleteUserChallenge({ id, userId }: { id: number; userId: number }) {
  const existing = await dbRead.challenge.findUnique({
    where: { id },
    select: { source: true, createdById: true, status: true, collectionId: true },
  });
  if (!existing) throw throwNotFoundError('Challenge not found');
  if (existing.source !== ChallengeSource.User)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'This challenge cannot be deleted here.' });
  if (existing.createdById !== userId)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only delete your own challenges.' });
  if (
    existing.status !== ChallengeStatus.Scheduled &&
    existing.status !== ChallengeStatus.Cancelled
  )
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'This challenge can no longer be deleted.',
    });
  if (existing.status === ChallengeStatus.Scheduled && existing.collectionId) {
    const entryCount = await dbRead.collectionItem.count({
      where: { collectionId: existing.collectionId },
    });
    if (entryCount > 0)
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'This challenge already has entries and can no longer be deleted.',
      });
  }
  // deleteChallenge re-reads status and only refunds/deletes a Scheduled or Cancelled row, so a race
  // with the activation job fails safe (blocks Active) rather than double-refunding.
  const result = await deleteChallenge(id);
  recordChallengeDeleted({ source: existing.source });
  return result;
}

// User-safe fetch for the edit form. getChallengeForEdit is moderator-only; this guards ownership
// first, then returns the same shape. User challenges have judgingPrompt = null, so nothing
// moderator-sensitive is exposed. Moderators bypass ownership (they manage user challenges through
// this same form); non-User challenges stay on the moderator edit page regardless.
//
// Unfiltered by status on purpose: the form goes read-only past Scheduled and upsertUserChallenge
// re-checks status on write, so gating the read here just 404s a live or finished challenge for the
// people who need to inspect it.
export async function getUserChallengeForEdit({
  id,
  userId,
  isModerator,
}: {
  id: number;
  userId: number;
  isModerator?: boolean;
}) {
  const existing = await dbRead.challenge.findUnique({
    where: { id },
    select: { source: true, createdById: true },
  });
  if (!existing) throw throwNotFoundError('Challenge not found');
  if (existing.source !== ChallengeSource.User)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'This challenge cannot be edited here.' });
  if (existing.createdById !== userId && !isModerator)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only edit your own challenges.' });
  return getChallengeForEdit(id);
}

export async function getUserEntryCount(challengeId: number, userId: number) {
  // Get the challenge's collection
  const challenge = await dbRead.challenge.findUnique({
    where: { id: challengeId },
    select: { collectionId: true },
  });

  if (!challenge?.collectionId) {
    return { count: 0 };
  }

  // Count user's entries in the collection
  const count = await dbRead.collectionItem.count({
    where: {
      collectionId: challenge.collectionId,
      addedById: userId,
    },
  });

  return { count };
}

// =============================================================================
// Paid Review
// =============================================================================

/**
 * Pay Buzz to guarantee entries get reviewed by the AI judge.
 * Tags entries with reviewMeTagId so the next job run picks them up.
 */
export async function requestReview(
  challengeId: number,
  imageIds: number[] | undefined,
  userId: number,
  canAccessUserChallenges = false
) {
  await assertNotParticipationBanned(userId);

  // 1. Get challenge with reviewCostType + reviewCost
  const challenge = await getChallengeById(challengeId);
  if (!challenge) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Challenge not found' });
  }
  // Paid review is shared with daily challenges, so the flag is checked per challenge rather than
  // on the procedure — otherwise this would spend Buzz judging a challenge the caller can't see.
  if (challenge.source === ChallengeSource.User && !canAccessUserChallenges) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Challenge not found' });
  }
  if (challenge.status !== ChallengeStatus.Active) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Challenge is not active',
    });
  }
  const isFlat = challenge.reviewCostType === ChallengeReviewCostType.Flat;
  if (challenge.reviewCostType === ChallengeReviewCostType.None || challenge.reviewCost <= 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Paid review is not available for this challenge',
    });
  }
  if (!challenge.collectionId) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Challenge has no collection',
    });
  }

  // 2. Find eligible entries (not already queued/judged)
  const config = await getChallengeConfig();
  const eligibleEntries = await dbRead.$queryRaw<{ imageId: number }[]>`
    SELECT ci."imageId"
    FROM "CollectionItem" ci
    JOIN "Image" i ON i.id = ci."imageId"
    WHERE ci."collectionId" = ${challenge.collectionId}
      AND ci.status IN ('ACCEPTED', 'REVIEW')
      AND (ci."tagId" IS NULL OR ci."tagId" NOT IN (${config.reviewMeTagId}, ${config.judgedTagId}))
      AND i."userId" = ${userId}
      AND ${imageNotRestrictedSql()}
      ${
        imageIds?.length
          ? Prisma.sql`AND ci."imageId" = ANY(ARRAY[${Prisma.join(imageIds)}])`
          : Prisma.empty
      }
  `;

  if (!isFlat && imageIds?.length && eligibleEntries.length !== imageIds.length) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Some entries are not eligible for review (already judged, queued, or not yours)',
    });
  }

  // 3. Charge buzz
  const eligibleImageIds = eligibleEntries.map((e) => e.imageId);
  let totalCost: number;

  if (isFlat) {
    // Flat rate: single transaction for all entries (covers future entries too)
    totalCost = challenge.reviewCost;
    await createBuzzTransaction({
      fromAccountId: userId,
      toAccountId: 0,
      type: TransactionType.Purchase,
      amount: totalCost,
      description: `Challenge review: all entries (flat rate)`,
      externalTransactionId: `challenge-review-flat-${challengeId}-${userId}`,
    });
  } else {
    if (eligibleEntries.length === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No eligible entries to review',
      });
    }
    // Per-entry: individual transactions for refund tracking
    totalCost = challenge.reviewCost * eligibleEntries.length;
    await createBuzzTransactionMany(
      eligibleEntries.map((e) => ({
        fromAccountId: userId,
        toAccountId: 0,
        type: TransactionType.Purchase,
        amount: challenge.reviewCost,
        description: `Challenge review: entry ${e.imageId}`,
        externalTransactionId: `challenge-review-${challengeId}-${e.imageId}`,
      }))
    );
  }

  // 4. Tag eligible entries with reviewMeTagId and store note for tracking
  if (eligibleImageIds.length > 0) {
    const notePrefix = isFlat ? 'challenge-review-flat' : 'challenge-review';
    await dbWrite.$executeRaw`
      UPDATE "CollectionItem"
      SET "tagId" = ${config.reviewMeTagId},
          "note" = ${notePrefix} || '-' || ${String(challengeId)} || '-' || "imageId"
      WHERE "collectionId" = ${challenge.collectionId}
        AND "imageId" = ANY(ARRAY[${Prisma.join(eligibleImageIds)}])
    `;
    await bustContestCollectionItemsCache(eligibleImageIds);
  }

  recordChallengeReviewRequested({ source: challenge.source });
  return { queued: eligibleEntries.length, totalCost };
}

/**
 * Get user's entries that haven't been judged or queued for review yet.
 */
export async function getUserUnjudgedEntries(
  challengeId: number,
  userId: number
): Promise<UserChallengeEntriesResult> {
  const challenge = await dbRead.challenge.findUnique({
    where: { id: challengeId },
    select: { collectionId: true, reviewCostType: true, reviewCost: true },
  });

  if (!challenge?.collectionId) return { entries: [], hasFlatRatePurchase: false };

  const config = await getChallengeConfig();
  const entries = await dbRead.$queryRaw<{ imageId: number; url: string; tagId: number | null }[]>`
    SELECT ci."imageId", i.url, ci."tagId"
    FROM "CollectionItem" ci
    JOIN "Image" i ON i.id = ci."imageId"
    WHERE ci."collectionId" = ${challenge.collectionId}
      AND ci.status IN ('ACCEPTED', 'REVIEW')
      AND i."userId" = ${userId}
    ORDER BY ci."createdAt" DESC
  `;

  // Check if user has already purchased flat rate review
  let hasFlatRatePurchase = false;
  if (challenge.reviewCostType === ChallengeReviewCostType.Flat) {
    const txId = `challenge-review-flat-${challengeId}-${userId}`;
    const tx = await getTransactionByExternalId(txId);
    hasFlatRatePurchase = !!tx;
  }

  return {
    entries: entries.map((e) => ({
      ...e,
      reviewStatus:
        e.tagId === config.judgedTagId
          ? ('reviewed' as const)
          : e.tagId === config.reviewMeTagId
          ? ('queued' as const)
          : ('pending' as const),
    })),
    hasFlatRatePurchase,
  };
}

const log = createLogger('challenge-service', 'blue');

/**
 * End an active challenge early and pick winners.
 * This closes the collection and runs the full winner-picking flow.
 */
/**
 * `queued` is REQUIRED, not optional. Optional would let a future return site omit it and have the
 * caller render the inline message for a queued challenge — "0 winner(s) selected" for a challenge
 * whose judging has not run — which is the bug challengeEndedMessage exists to prevent.
 */
type EndChallengeResult = { success: true; winnersCount: number; queued: boolean };

// A settlement this run cannot record belongs to another process (the completion job took the
// challenge over, or already settled it).
const settlementConflict = () =>
  new TRPCError({
    code: 'CONFLICT',
    message: 'This challenge is already being completed by another process.',
  });

export async function endChallengeAndPickWinners(challengeId: number): Promise<EndChallengeResult> {
  // Get the challenge
  const challenge = await getChallengeById(challengeId);
  if (!challenge) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Challenge not found' });
  }

  // A claim older than the liveness floor belongs to a run that died (or a challenge waiting out
  // its completion backoff): clicking End again retries it now. This is the lever after an outage
  // or a fix deploy; a younger claim may still be running, so it keeps the message below.
  let status = challenge.status;
  if (status === ChallengeStatus.Completing) {
    const stamp = parseChallengeMetadata(challenge.metadata).completingClaimedAt;
    const stale = !!stamp && Date.now() - Date.parse(stamp) >= COMPLETION_LIVENESS_MS;
    if (stale && (await releaseCompletionClaim(challengeId, stamp))) {
      log('Released a stale completion claim for a moderator retry:', challengeId);
      status = ChallengeStatus.Active;
    }
  }

  // Validate status
  if (status !== ChallengeStatus.Active) {
    // Completing is the ordinary second click, not a mistake: the moderator ended the challenge,
    // the completion job took it, and they clicked again. Saying "must be Active" reads as a
    // failure they need to do something about, when the truth is that it is already running.
    const message =
      status === ChallengeStatus.Completing
        ? 'This challenge is already being completed — winners will be posted when it finishes.'
        : `Cannot end challenge with status "${String(status)}". Challenge must be Active.`;
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
  }

  // A comparison engine's close-time stage is minutes of LLM round-trips. That does not belong in
  // a tRPC mutation the moderator's browser is holding open, so it is handed to the completion
  // cron instead: ending the challenge NOW makes `getEndedActiveChallenges` pick it up on the next
  // tick and complete it through `pickWinnersForChallenge`, which is the same engine-aware path.
  // Resolved BEFORE the claim on purpose — the cron only sees Active challenges, and claiming here
  // would move it to Completing where nothing would ever pick it up.
  const engineForChallenge = await resolveJudgingEngine(challenge.judgingEngine);
  if (engineForChallenge.key !== JUDGING_ENGINES.LegacyAbsolute) {
    // Close submissions HERE, not when the completion job gets round to it. A moderator ending a
    // challenge early is usually trying to stop something, and entries landing between the click
    // and the next tick would still be reviewed and still become eligible.
    await closeChallengeCollection(challenge);
    // Only an early end moves the deadline. On a challenge that already ended (a retry) it would
    // restart the owed-review grace and shift the reconciliation window.
    if (challenge.endsAt > new Date()) {
      await dbWrite.challenge.update({ where: { id: challengeId }, data: { endsAt: new Date() } });
    }
    log(
      'Challenge ended and collection closed; winners queued for the completion job:',
      challengeId
    );
    return { success: true, winnersCount: 0, queued: true };
  }

  // A refund recorded by a completion run that then failed is finished by the next run; winners
  // picked here would be listed on a refunded challenge and never paid. A close refused up to the
  // cap is the completion job's to refund the same way, and is never ranked or paid.
  // primary: this check guards the winner writes below.
  const recorded = await dbWrite.challenge.findUnique({
    where: { id: challengeId },
    select: { metadata: true },
  });
  if (
    parseChallengeMetadata(recorded?.metadata).settlement === 'refund' ||
    closeRefusalCapped(recorded?.metadata)
  )
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'This challenge is being refunded and will complete with no winners; it cannot be ended with winners.',
    });

  // Atomic claim to prevent concurrent processing
  const claimed = await claimChallengeForCompletion(challengeId);
  if (!claimed) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Challenge is already being completed by another process.',
    });
  }

  // Get challenge config for judging
  const config = await getChallengeConfig();
  const judgeId = challenge.judgeId ?? config.defaultJudgeId;
  if (!judgeId)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'No judge assigned and no defaultJudgeId configured',
    });
  // Use cached default judge if applicable, otherwise fetch from DB
  const judgingConfig = await getJudgingConfigForChallenge(
    judgeId,
    config.defaultJudge,
    challenge.judgingPrompt
  );

  log('Ending challenge and picking winners:', challengeId);

  try {
    // Close the collection
    await closeChallengeCollection(challenge);
    log('Collection closed');

    // Entry fees charged since the last periodic review recompute grew prizePool but not the
    // stored per-place breakdown; with the collection closed the pool is final, so recompute
    // before winners are mapped/paid or the last window's fees stay stranded in account 0.
    if (challenge.source === ChallengeSource.User) {
      const fresh = await dbWrite.challenge.findUnique({
        where: { id: challengeId },
        select: { prizePool: true, prizeDistribution: true },
      });
      const distribution = Array.isArray(fresh?.prizeDistribution)
        ? (fresh.prizeDistribution as number[])
        : null;
      if (fresh && distribution?.length) {
        const finalPrizes = distributePrizes(fresh.prizePool, distribution);
        await dbWrite.challenge.update({
          where: { id: challengeId },
          data: { prizes: finalPrizes as unknown as Prisma.InputJsonValue },
        });
        challenge.prizes = finalPrizes;
        log('Final prize breakdown recomputed from collected pool:', {
          prizePool: fresh.prizePool,
          prizes: finalPrizes,
        });
      }

      await reportPoolFundingShortfall({ challengeId, collectionId: challenge.collectionId });
    }

    // Check if winners already exist from a previous (failed) run.
    // If so, skip LLM generation entirely to avoid non-deterministic re-picks.
    const existingWinners = await getExistingWinnersForRetry(challengeId);

    let winningEntries: Array<{
      userId: number;
      imageId: number | null;
      position: number;
      prize: number;
      reason: string | null;
    }>;
    let process: string | undefined;
    let outcome: string | undefined;

    // Before any early return: a challenge left with no judged entries still owes these.
    if (challenge.collectionId) {
      const refundedReviews = await refundBannedEntrantReviews({
        challengeId,
        collectionId: challenge.collectionId,
        reviewMeTagId: config.reviewMeTagId,
      });
      log('Paid reviews refunded to banned entrants:', refundedReviews.length);
    }

    if (existingWinners.length > 0) {
      log('Reusing existing winners from previous run (retry-safe):', existingWinners.length);
      winningEntries = existingWinners.map((w) => ({
        userId: w.userId,
        imageId: w.imageId,
        position: w.place,
        prize: w.buzzAwarded,
        reason: w.reason,
      }));
    } else {
      // Get judged entries
      if (!challenge.collectionId) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Challenge has no collection for entries.',
        });
      }

      // Resolve event context for cooldown scoping (eventId comes from getChallengeById)
      const eventContext = await resolveEventContext(challenge.eventId);

      // Rank by stored judgingCategories when present (any source); otherwise the fixed
      // theme/wittiness/humor/aesthetic rubric. Parse defensively — a malformed value falls back
      // to the fixed schema.
      const userJudgingCategories = challengeJudgingCategoriesSchema.safeParse(
        challenge.judgingCategories
      );
      const userCategories = userJudgingCategories.success ? userJudgingCategories.data : undefined;

      // Legacy only — anything else was queued above, before the claim.
      const judgingEngine = engineForChallenge;
      // Every entry, even for legacy: it judges only the top cut below, but a place the sendable
      // filter empties is refilled from further down, and from a user's next entry when their best
      // is withheld.
      const judgedField = await getJudgedEntries(
        challenge.collectionId,
        config,
        eventContext,
        challenge.source,
        userCategories,
        { limit: Infinity, perUserBest: false }
      );
      // Engines that do not dedupe after ranking take one entry per user, the best by score.
      const judgedEntries =
        judgingEngine.ranksFullField && judgingEngine.dedupesAfterRanking
          ? judgedField
          : bestPerUserInRankOrder(judgedField);
      if (!judgedEntries.length) {
        if (!(await claimChallengeSettlement({ challengeId, claimedAt: claimed, kind: 'refund' })))
          throw settlementConflict();
        // Zero-winner completion of a paid user challenge strands its entry fees + initial prize in
        // account 0 (no payout runs below). Reverse the actual charges (mint-safe + idempotent —
        // keyed off real charges) BEFORE marking Completed. No-op for daily/mod/system.
        if (challenge.source === ChallengeSource.User) {
          const { refundedEntries } = await refundUserChallengeFunds(challengeId, 'completion');
          log(`Refunded ${refundedEntries} entry fees (no winners)`);
          if (refundedEntries > 0) {
            await notifyEntrantsOfCancellation(challenge);
          }
        }
        if (!(await completeChallengeIfClaimHeld({ challengeId, claimedAt: claimed })))
          throw settlementConflict();
        log('No judged entries, challenge marked as completed without winners');
        recordChallengeCompleted({ source: challenge.source });
        return { success: true, winnersCount: 0, queued: false };
      }

      const challengeMetadata = parseChallengeMetadata(challenge.metadata);
      const engineContext = buildJudgingEngineContext({
        challengeId,
        collectionId: challenge.collectionId,
        theme: challenge.theme ?? '',
        themeElements: challengeMetadata.themeElements,
        resourceConcept: challengeMetadata.resourceConcept,
        categories: userCategories,
      });
      // Counted toward the cap the completion job settles, and ended now so that job takes it once
      // recovery returns it to Active, rather than at its scheduled end with submissions closed.
      const refuseEnd = async (error: unknown, message: string): Promise<never> => {
        if (!(error instanceof CloseRefusedError)) throw error;
        await countCloseRefusal(challengeId);
        if (challenge.endsAt > new Date())
          await dbWrite.challenge.update({
            where: { id: challengeId },
            data: { endsAt: new Date() },
          });
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
      };
      let ranked: typeof judgedEntries;
      try {
        ranked = await judgingEngine.rankField(engineContext, judgedEntries);
      } catch (error) {
        return await refuseEnd(
          error,
          'No winner may be picked: withheld entries would decide the ranking. The completion job will close this challenge.'
        );
      }
      // One entry per user, chosen by the RANKING rather than by the absolute score it replaces.
      // See the same step in daily-challenge-processing.ts; a no-op for legacy.
      const rankedField = judgingEngine.dedupesAfterRanking
        ? bestPerUserInRankOrder(ranked)
        : ranked;
      // What the sendable filter refills from, in rank order with every entry of each user, so a user
      // whose best entry is withheld is tried with their next.
      const refillField = judgingEngine.dedupesAfterRanking ? ranked : judgedField;
      const rankedEntries = rankedField.slice(0, config.finalReviewAmount);
      const engineWinners = await judgingEngine.selectWinners(
        engineContext,
        rankedField,
        challenge.prizes.length
      );

      const recapEntries = recapField(rankedField, config.finalReviewAmount, judgingEngine);
      // The judge picks only when the engine did not. Its own prose is never published: the
      // recap is written after the final sendable filter, below.
      let picks: Awaited<ReturnType<typeof generateWinners>>['winners'] = [];
      if (!engineWinners) {
        log('Sending entries for final judgment');
        // The judge never sees a withheld entry: its picks' reasons are stored and shown.
        const sendable = await getImageIdsThatMayLeaveSite(
          dbWrite,
          recapEntries.map((entry) => entry.imageId)
        );
        const pickPool = recapEntries.filter((entry) => sendable.has(entry.imageId));
        // Nothing to judge: the final filter below fills the places from the ranking, or refuses.
        if (pickPool.length) {
          const generated = await generateWinners({
            theme: challenge.theme || 'Creative Challenge',
            entries: pickPool.map((entry) => ({
              creator: entry.username,
              creatorId: entry.userId,
              summary: entry.summary,
              score: entry.score,
            })),
            config: judgingConfig,
          });
          picks = generated.winners;
        }
      }

      if (engineWinners) {
        // The engine picked from the ranked field, so every place already resolves to a real
        // entrant — nothing to look up, nothing that can go unresolved.
        winningEntries = engineWinners.map((winner, i) => ({
          userId: winner.userId,
          imageId: winner.imageId,
          position: i + 1,
          prize: challenge.prizes[i]?.buzz ?? 0,
          reason: winner.reason,
        }));
      } else {
        // Resolve the LLM's picks to entries by numeric creatorId only, numbering the survivors
        // 1..n — see `resolveWinnerPicks`. Prize is keyed to the RESOLVED position, not to the
        // pick's index in the judge's array. (Parity with the cron path.)
        const { winners: resolvedWinners, unmatched: unmatchedPicks } = resolveWinnerPicks(
          picks,
          rankedEntries
        );
        winningEntries = resolvedWinners.map((winner) => ({
          ...winner,
          prize: challenge.prizes[winner.position - 1]?.buzz ?? 0,
        }));

        if (unmatchedPicks.length) {
          logToAxiom({
            type: 'warning',
            name: 'challenge-winner-unmatched-pick',
            message: `Winner pick named a creatorId matching no judged entry; that placement was not awarded: challenge=${challengeId}`,
            challengeId,
            unmatchedIndexes: unmatchedPicks.map((pick) => pick.index),
            unmatchedCreatorIds: unmatchedPicks.map((pick) => String(pick.creatorId)),
            // Resolved, not awarded — the dedupe below can still drop one. (Parity with the cron
            // path.)
            resolvedPlaces: winningEntries.length,
            pickedPlaces: picks.length,
          });
          recordChallengeWinnerUnmatchedPick({
            source: challenge.source,
            count: unmatchedPicks.length,
          });
        }
      }

      // Nothing above stops the LLM naming the same creator in two slots — "exactly 3 different
      // winners" is prompt text, and `find()` happily matches the same entry twice — which would put
      // one creator on two places. That creator has at most one `ChallengeWinner` row to be paid
      // for, so the extra placement is a duplicate, not a second prize. Dropped HERE, before the
      // create loop, rather than at the payout: it keeps the duplicate from conflicting against the
      // row its own twin just inserted, which would otherwise fire the place-divergence warning and
      // counter for an anomaly that is not a re-pick at all. (Parity with the cron path.)
      const { winners: dedupedWinners, dropped: droppedWinners } =
        dedupeWinnersForPayout(winningEntries);
      if (droppedWinners.length) {
        winningEntries = dedupedWinners;
        logToAxiom({
          type: 'warning',
          name: 'challenge-winner-duplicate-pick',
          message: `Winner pick named the same creator in more than one place; the extra placements were dropped before payout: challenge=${challengeId}`,
          challengeId,
          payload: {
            droppedUserIds: droppedWinners.map((entry) => entry.userId),
            droppedPlaces: droppedWinners.map((entry) => entry.position),
          },
        });
        recordChallengeWinnerDuplicatePick({
          source: challenge.source,
          count: droppedWinners.length,
          origin: 'caller',
        });
      }

      // The same fresh read as the completion job: an entry withheld since review is never placed
      // or paid, and its place goes to the next sendable entrant. A refusal is counted toward the
      // cap the completion job settles; any other error, a failed read included, pays nothing.
      let sendablePlacements;
      try {
        sendablePlacements = await keepSendablePlacements({
          engine: 'placements',
          challengeId,
          placements: winningEntries,
          ranked: refillField,
          fillWhenEmpty: challenge.prizes.length,
        });
      } catch (error) {
        return await refuseEnd(
          error,
          'No winner may be placed: every pick was withheld after review. The completion job will close this challenge.'
        );
      }
      winningEntries = sendablePlacements.map((entry) => ({
        ...entry,
        prize: challenge.prizes[entry.position - 1]?.buzz ?? 0,
      }));
      // The published recap, about exactly these placements, from sendable entries only.
      ({ process, outcome } = await writeFinalRecap({
        challengeId,
        theme: challenge.theme || 'Creative Challenge',
        config: judgingConfig,
        final: winningEntries,
        entries: [
          ...recapEntries,
          ...refillField.filter(
            (entry) =>
              winningEntries.some((winner) => winner.imageId === entry.imageId) &&
              !recapEntries.includes(entry)
          ),
        ],
      }));

      // Early exit only: createChallengeWinners, which locks the row on this claim, is the guard
      // that keeps a revoked run (whose replacement may have refunded) from writing winner rows.
      if (!(await challengeClaimStillHeld(challengeId, claimed))) throw settlementConflict();

      // Create ChallengeWinner records, then pay the placement that is PERSISTED rather than the
      // one just picked. A user already recorded as a winner of this challenge cannot get a second
      // row — (challengeId, userId) is unique, so the insert conflicts and the stored row keeps its
      // original place. Paying the freshly-picked place would key the payout to a different
      // externalTransactionId than the one already settled at the stored place and mint a second
      // prize. (Parity with the cron completion path.)
      // All rows in one write (#3842): no partial podium for a retry to pay as complete.
      const created = await createChallengeWinners({
        challengeId,
        claimedAt: claimed,
        winners: winningEntries.map((entry) => ({
          userId: entry.userId,
          imageId: entry.imageId!, // always non-null on fresh winner path
          place: entry.position,
          buzzAwarded: entry.prize,
          pointsAwarded: challenge.prizes[entry.position - 1]?.points ?? 0,
          reason: entry.reason ?? undefined,
        })),
      });
      if (!created.written) {
        if (created.reason === 'claim-lost') throw settlementConflict();
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Another completion run already recorded winners for this challenge.',
        });
      }
      winningEntries = winningEntries.map((entry, i) =>
        reconcileWinnerToPersisted(entry, created.persisted[i])
      );
      log('ChallengeWinner records created');
    }

    // Send prizes to winners in the challenge's stored currency (green vs yellow). Routed through
    // the same builder as the cron completion path — hardcoding 'yellow' here minted yellow and
    // stranded the collected green pool for green challenges. Deterministic externalTransactionId
    // (challenge-winner-prize-{cid}-{uid}-place-{n}) keeps retries idempotent.
    // Built OUTSIDE the retry closure — see the matching note on the cron path. The builder emits
    // the duplicate-pick counter on its drop branch, and `withRetries` re-invokes up to 4 times.
    if (!(await claimChallengeSettlement({ challengeId, claimedAt: claimed, kind: 'payout' })))
      throw settlementConflict();
    const winnerPrizes = buildWinnerPrizes({
      challengeId,
      title: challenge.title,
      winners: winningEntries,
    });
    const awardedPrizes = await withRetries(() => createPrizes(winnerPrizes));
    log('Prizes awarded');

    // Send entry participation prizes to all eligible users
    // Hoisted so it's still in scope for sendChallengeResultsNotification's excludeUserIds below,
    // even though it's only populated inside the conditional (participation prizes are optional).
    const participationUserIds: number[] = [];
    if (challenge.entryPrize && challenge.collectionId) {
      const paid = await distributeParticipationPrizes({
        challengeId,
        collectionId: challenge.collectionId,
        title: challenge.title,
        entryPrize: challenge.entryPrize,
        entryPrizeRequirement: challenge.entryPrizeRequirement,
        excludeUserIds: winningEntries.map((e) => e.userId),
        notificationKey: `challenge-participation:${challengeId}:final`,
      });
      participationUserIds.push(...paid);
      log('Entry participation prizes sent:', paid.length);
    }

    // Partial-winner residual: unfilled prize buzz stays in account 0 by design (spec decision).
    // Emitted for every source — see the matching note on the cron path.
    {
      const totalPrizeBuzz = challenge.prizes.reduce((sum, p) => sum + (p.buzz ?? 0), 0);
      const distributedPrizeBuzz = winningEntries.reduce((sum, e) => sum + e.prize, 0);
      const residualBuzz = totalPrizeBuzz - distributedPrizeBuzz;
      if (residualBuzz > 0) {
        logToAxiom({
          type: 'info',
          name: 'challenge-partial-winner-residual',
          message: 'Challenge completed with fewer winners than prize places; buzz not paid out',
          challengeId,
          source: challenge.source,
          residualBuzz,
          winnersCount: winningEntries.length,
          prizePlaces: challenge.prizes.length,
        });
      }
    }

    // Set Completed status + store summary (AFTER all prizes distributed)
    const existingMetadata = parseChallengeMetadata(challenge.metadata);
    const completed = await completeChallengeIfClaimHeld({
      challengeId,
      claimedAt: claimed,
      metadata: {
        ...existingMetadata,
        settlement: 'payout',
        completionSummary: {
          judgingProcess: process,
          outcome: outcome,
          completedAt: new Date().toISOString(),
        },
      } as unknown as Prisma.InputJsonValue,
    });
    if (!completed) throw settlementConflict();
    log('Challenge status updated to Completed');

    // Economy + funnel telemetry, emitted TOGETHER immediately after the Completed write.
    //
    // Why not at the payout call above (where the prize emit used to live): everything between the
    // payout and this write is awaited and throwable (entry-prize `createBuzzTransactionMany`,
    // `createNotification`, `logToAxiom`) and the catch below re-throws, leaving the challenge in
    // `Completing`. `resetStuckCompletingChallenges` then flips it back to `Active`, the scheduled
    // job claims it, takes the `existingWinners` branch and re-issues the same (already-settled,
    // deterministic-id) payout before writing Completed and emitting. An emit at the payout site
    // would count that Buzz once here and again there — one payout, two increments.
    //
    // Why the completed emit moved up here too (it used to sit after the winner-notification loop):
    // a throw in that loop suppressed the completed emit while the prize emit had already fired, so
    // the two counters silently diverged on this path. The challenge IS completed once this write
    // lands — the notification loop is explicitly the non-critical tail — so anchoring both emits to
    // the same successful write is the placement that makes them consistent by construction, and it
    // matches the scheduled-job path. Observable consequence, deliberately accepted:
    // `challenge_completed_total` now also counts a completion whose winner notifications threw.
    // That completion is real and permanent (status is already Completed, so the time-based
    // Completing reset can never retry it and the count would otherwise be lost forever), and both
    // helpers are never-throw no-ops for business logic, so nothing outside telemetry changes.
    //
    // Prize amount is winner Buzz AWARDED, not paid: each winner claims theirs later, in the
    // currency they pick, so `buzzType` here is the pool's. Entry-participation prizes are a
    // separate blue-Buzz reward, not counted.
    recordChallengeCompleted({ source: challenge.source });
    recordChallengePrizePaidBuzz({
      source: challenge.source,
      buzzType: challenge.buzzType,
      amount: winningEntries.reduce((sum, e) => sum + (e.prize ?? 0), 0),
    });

    // Notify winners (non-critical, last)
    for (const entry of winningEntries) {
      await createNotification({
        type: 'challenge-winner',
        category: NotificationCategory.System,
        key: `challenge-winner:${challengeId}:${entry.position}`,
        userId: entry.userId,
        details: {
          challengeId,
          challengeName: challenge.title,
          position: entry.position,
          prize: entry.prize,
          prizeId: awardedPrizes.find((prize) => prize.userId === entry.userId)?.id,
        },
      });
    }

    await sendChallengeResultsNotification({
      challengeId,
      challengeTitle: challenge.title,
      excludeUserIds: [
        ...new Set([...winningEntries.map((e) => e.userId), ...participationUserIds]),
      ],
    });
    log('Winners notified');

    return { success: true, winnersCount: winningEntries.length, queued: false };
  } catch (error) {
    // On failure, challenge stays in 'Completing' for recovery to handle
    log('Error during manual winner picking, challenge stays in Completing for recovery:', error);
    const err = error as Error;
    logToAxiom({
      type: 'error',
      name: 'challenge-completion',
      message: err.message,
      stack: err.stack,
      challengeId,
      attempt: await readCompletionAttempt(challengeId),
      payload: { origin: 'moderator' },
    });
    throw error;
  }
}

/**
 * Get active ChallengeJudge records for the moderator dropdown.
 */
export type ActiveJudge = {
  id: number;
  userId: number | null;
  name: string;
  bio: string | null;
  reviewPrompt: string | null;
};

// Active judges for the challenge form dropdowns. Moderators get every active judge plus the
// sensitive fields (userId and reviewPrompt — the full judging rubric). Everyone else gets only the
// publicly selectable, SFW judges with display fields; userId/reviewPrompt are never fetched and come
// back null. Gate on the REAL ctx.user.isModerator — never a client-supplied flag — since reviewPrompt
// leaking would let entrants game the judge.
export async function getActiveJudges({
  isModerator,
}: {
  isModerator: boolean;
}): Promise<ActiveJudge[]> {
  if (isModerator) {
    return dbRead.challengeJudge.findMany({
      where: { active: true },
      orderBy: { name: 'asc' },
      select: { id: true, userId: true, name: true, bio: true, reviewPrompt: true },
    });
  }

  const rows = await getUserSelectableJudges();
  return rows.map((r) => ({ ...r, userId: null, reviewPrompt: null }));
}

/**
 * Check whether images are eligible for a challenge entry.
 * Validates NSFW level, model version usage (via ImageResourceNew), and recency.
 */
export async function checkImageEligibility(
  challengeId: number,
  imageIds: number[]
): Promise<ImageEligibilityResult[]> {
  const challenge = await dbRead.challenge.findUnique({
    where: { id: challengeId },
    select: {
      allowedNsfwLevel: true,
      modelVersionIds: true,
      startsAt: true,
    },
  });

  if (!challenge) throw throwNotFoundError(`No challenge with id ${challengeId}`);

  // Route to writer while DataPacket replica is missing ImageResourceNew backfill.
  const useWrite = await isFlipt(FLIPT_FEATURE_FLAGS.IMAGE_RESOURCE_USE_WRITE);
  const db = useWrite ? dbWrite : dbRead;
  // Get image details + their resources in one query
  const images = await db.$queryRawUnsafe<
    Array<{
      id: number;
      nsfwLevel: number;
      modelRestricted: boolean;
      createdAt: Date;
      modelVersionIds: number[] | null;
      modelVersionIdsManual: number[] | null;
    }>
  >(
    `
    SELECT
      i.id,
      i."nsfwLevel",
      i."modelRestricted",
      i."createdAt",
      array_agg(DISTINCT ir."modelVersionId") FILTER (WHERE ir."modelVersionId" IS NOT NULL AND ir.detected IS TRUE) AS "modelVersionIds",
      array_agg(DISTINCT ir."modelVersionId") FILTER (WHERE ir."modelVersionId" IS NOT NULL AND ir.detected IS NOT TRUE) AS "modelVersionIdsManual"
    FROM "Image" i
    LEFT JOIN "ImageResourceNew" ir ON ir."imageId" = i.id
    WHERE i.id = ANY($1::int[])
    GROUP BY i.id
    `,
    imageIds
  );

  const imageMap = new Map(images.map((img) => [img.id, img]));
  const incompatible = await getIncompatibleEntryImageIds(imageIds, challenge.modelVersionIds, db);

  return imageIds.map((imageId) => {
    const image = imageMap.get(imageId);
    if (!image) return { imageId, eligible: false, reasons: ['Image not found'] };

    const reasons: string[] = [];

    // Check NSFW level
    if (image.nsfwLevel !== 0 && (image.nsfwLevel & challenge.allowedNsfwLevel) === 0) {
      reasons.push('NSFW restricted');
    }

    if (isRestrictedImage(image)) reasons.push(capitalize(RESTRICTED_IMAGE_REASON));

    // Check recency
    if (new Date(image.createdAt) < new Date(challenge.startsAt)) {
      reasons.push('Created before challenge');
    }

    // Check model version requirement. Only auto-detected resources count — a `detected: false` row
    // is asserted by the uploader (post model-version link, or the hand-credit mutation), so it
    // cannot certify the requirement. The two failures are told apart because they mean different
    // things to the entrant: "wrong model" is their mistake, "not detected" means the image carries
    // no generation metadata naming the model, which is what an off-site upload looks like.
    if (challenge.modelVersionIds.length > 0) {
      const detectedIds = image.modelVersionIds ?? [];
      const hasEligibleModel = detectedIds.some((vid) => challenge.modelVersionIds.includes(vid));
      if (!hasEligibleModel) {
        const manualIds = image.modelVersionIdsManual ?? [];
        const claimsEligibleModel = manualIds.some((vid) =>
          challenge.modelVersionIds.includes(vid)
        );
        reasons.push(claimsEligibleModel ? 'Model not detected' : 'Wrong model');
      } else if (incompatible.has(imageId)) {
        reasons.push(INCOMPATIBLE_BASE_MODEL_REASON);
      }
    }

    return { imageId, eligible: reasons.length === 0, reasons };
  });
}

/**
 * Get system challenge configuration with resolved judge info.
 */
export async function getChallengeSystemConfig() {
  const config = await getChallengeConfig();

  let defaultJudge: { id: number; name: string; bio: string | null } | null = null;
  if (config.defaultJudgeId) {
    const judge = await dbRead.challengeJudge.findUnique({
      where: { id: config.defaultJudgeId },
      select: { id: true, name: true, bio: true },
    });
    if (judge) defaultJudge = judge;
  }

  return { defaultJudgeId: config.defaultJudgeId, defaultJudge };
}

/**
 * Update system challenge configuration (e.g., default judge).
 */
export async function updateChallengeSystemConfig(input: UpdateChallengeConfigInput) {
  if (input.defaultJudgeId !== null) {
    const judge = await dbRead.challengeJudge.findUnique({
      where: { id: input.defaultJudgeId },
      select: { id: true, active: true },
    });
    if (!judge) throw new TRPCError({ code: 'NOT_FOUND', message: 'Judge not found' });
    if (!judge.active)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Cannot set an inactive judge as default',
      });
  }

  await setChallengeConfig({ defaultJudgeId: input.defaultJudgeId });
  return getChallengeSystemConfig();
}

// --- Challenge Events ---

// Batch-map event coverImageIds to the ChallengeCoverImage shape (mirrors the challenge-cover
// mapping in mapChallengeRowsToCards above so both produce identical shapes).
async function getEventCoverImages(
  coverImageIds: (number | null)[],
  site: SiteViewer,
  {
    forEdit = false,
    seesReportListed = false,
  }: { forEdit?: boolean; seesReportListed?: boolean } = {}
) {
  const ids = coverImageIds.filter(isDefined);
  if (ids.length === 0) return new Map<number, ChallengeCoverImage>();
  const [images, listed] = forEdit
    ? await Promise.all([
        dbRead.image.findMany({ where: { id: { in: ids } }, select: imageSelect }),
        seesReportListed
          ? new Set<number>()
          : getReportListedHiddenImageIds(ids, SIGNED_OUT_REPORT_LISTED),
      ])
    : [await getChallengeCoverImages(ids, site.viewerId), new Set<number>()];
  const map = new Map<number, ChallengeCoverImage>();
  for (const found of images) {
    if (!coverWithinSite(found, site)) continue;
    // As on the challenge edit form: the id round-trips, the source does not.
    const img = listed.has(found.id) ? withoutCoverSource(found) : found;
    map.set(img.id, {
      id: img.id,
      url: img.url,
      nsfwLevel: img.nsfwLevel,
      hash: img.hash,
      width: img.width,
      height: img.height,
      type: img.type,
      ...(forEdit && { restricted: isRestrictedImage(img) }),
    });
  }
  return map;
}

async function visibleChallengeIds(
  ids: number[],
  site: SiteViewer,
  canAccessUserChallenges: boolean
): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const conditions = await challengeVisibilityConditions({
    isGreen: site.isGreen,
    viewerId: site.viewerId,
    canAccessUserChallenges,
  });
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT c.id FROM "Challenge" c
    WHERE c.id IN (${Prisma.join(ids)}) AND ${Prisma.join(conditions, ' AND ')}
  `;
  return new Set(rows.map((r) => r.id));
}

/**
 * Get active challenge events with their challenges.
 * Returns events where active=true and endDate >= now, ordered by startDate.
 */
export async function getActiveEvents(
  site: SiteViewer,
  canAccessUserChallenges: boolean
): Promise<ChallengeEventListItem[]> {
  const events = await dbRead.challengeEvent.findMany({
    where: {
      active: true,
      endDate: { gte: new Date() },
    },
    orderBy: { startDate: 'asc' },
    select: {
      id: true,
      title: true,
      description: true,
      titleColor: true,
      startDate: true,
      endDate: true,
      coverImageId: true,
      challenges: {
        where: { status: { not: ChallengeStatus.Cancelled } },
        orderBy: { startsAt: 'asc' },
        select: {
          id: true,
          title: true,
          theme: true,
          invitation: true,
          coverImageId: true,
          startsAt: true,
          endsAt: true,
          status: true,
          source: true,
          buzzType: true,
          nsfwLevel: true,
          allowedNsfwLevel: true,
          prizePool: true,
          modelVersionIds: true,
          collectionId: true,
          createdById: true,
          judgeId: true,
        },
      },
    },
  });

  const visibleIds = await visibleChallengeIds(
    events.flatMap((e) => e.challenges.map((c) => c.id)),
    site,
    canAccessUserChallenges
  );
  for (const event of events)
    event.challenges = event.challenges.filter((c) => visibleIds.has(c.id));

  const eventCoverMap = await getEventCoverImages(
    events.map((e) => e.coverImageId),
    site
  );

  // Batch-enrich all challenges across all events
  const allChallenges = events.flatMap((e) => e.challenges);
  if (allChallenges.length === 0) {
    return events.map(({ coverImageId, ...e }) => ({
      ...e,
      coverImage: coverImageId ? eventCoverMap.get(coverImageId) ?? null : null,
      challenges: [],
    }));
  }

  // Get judge user IDs for challenges that have judges
  const judgeIds = [...new Set(allChallenges.map((c) => c.judgeId).filter(isDefined))];
  const judgeMap = new Map<number, { userId: number; name: string; bio: string | null }>();
  if (judgeIds.length > 0) {
    const judges = await dbRead.challengeJudge.findMany({
      where: { id: { in: judgeIds } },
      select: { id: true, userId: true, name: true, bio: true },
    });
    for (const j of judges) judgeMap.set(j.id, { userId: j.userId, name: j.name, bio: j.bio });
  }

  // Hydrate both the real creator and the judge for every challenge; the client decides which to
  // show as the author (getChallengeDisplayUser).
  const displayUserIds = [
    ...new Set(
      allChallenges.flatMap((c) => {
        const judgeUserId = c.judgeId ? judgeMap.get(c.judgeId)?.userId : null;
        return [c.createdById ?? -1, judgeUserId];
      })
    ),
  ].filter(isDefined);

  // Batch-fetch users, profile pictures, cosmetics, cover images, entry counts
  const [users, profilePictures, cosmetics] = await Promise.all([
    dbRead.user
      .findMany({
        where: { id: { in: displayUserIds } },
        select: { id: true, username: true, image: true, deletedAt: true },
      })
      .then((u) => new Map(u.map((x) => [x.id, x]))),
    getProfilePicturesForUsers(displayUserIds),
    getCosmeticsForUsers(displayUserIds),
  ]);

  const coverImageIds = allChallenges.map((c) => c.coverImageId).filter(isDefined);
  const coverImages = new Map(
    (await getChallengeCoverImages(coverImageIds, site.viewerId)).map((img) => [img.id, img])
  );

  // Get entry counts for all challenges
  const collectionIds = allChallenges.map((c) => c.collectionId).filter(isDefined);
  const entryCounts = new Map<number, number>();
  if (collectionIds.length > 0) {
    const counts = await dbRead.$queryRaw<
      Array<{ collectionId: number; count: bigint }>
    >`SELECT "collectionId", COUNT(*) as count FROM "CollectionItem" WHERE "collectionId" IN (${Prisma.join(
      collectionIds
    )}) AND status = 'ACCEPTED' GROUP BY "collectionId"`;
    for (const row of counts) entryCounts.set(row.collectionId, Number(row.count));
  }

  // Get comment counts for all challenges
  const allChallengeIds = allChallenges.map((c) => c.id);
  const commentCounts = new Map<number, number>();
  if (allChallengeIds.length > 0) {
    const counts = await dbRead.$queryRaw<
      Array<{ challengeId: number; commentCount: number }>
    >`SELECT "entityId" AS "challengeId", COUNT(*)::int AS "commentCount"
       FROM "CommentV3" v
       WHERE ${countedTopLevelCommentSql(
         Prisma.raw('v'),
         'challenge'
       )} AND "entityId" IN (${Prisma.join(allChallengeIds)})
       GROUP BY "entityId"`;
    for (const row of counts) commentCounts.set(row.challengeId, row.commentCount);
  }

  return events.map((event) => ({
    id: event.id,
    title: event.title,
    description: event.description,
    titleColor: event.titleColor,
    startDate: event.startDate,
    endDate: event.endDate,
    coverImage: event.coverImageId ? eventCoverMap.get(event.coverImageId) ?? null : null,
    challenges: event.challenges.map((c) => {
      // createdById can be null (creator account deleted); fall back to the system user (-1).
      const creatorId = c.createdById ?? -1;
      const creator = users.get(creatorId);
      const judgeInfo = c.judgeId ? judgeMap.get(c.judgeId) : null;
      const judgeUser = judgeInfo ? users.get(judgeInfo.userId) : null;
      const coverImage = coverWithinSite(
        c.coverImageId ? coverImages.get(c.coverImageId) : null,
        site
      );

      return {
        id: c.id,
        title: c.title,
        theme: c.theme,
        invitation: c.invitation,
        startsAt: c.startsAt,
        endsAt: c.endsAt,
        status: c.status,
        source: c.source,
        buzzType: c.buzzType === 'green' ? ('green' as const) : ('yellow' as const),
        createdById: creatorId,
        nsfwLevel: c.nsfwLevel,
        allowedNsfwLevel: c.allowedNsfwLevel,
        prizePool: c.prizePool,
        collectionId: c.collectionId,
        entryCount: c.collectionId ? entryCounts.get(c.collectionId) ?? 0 : 0,
        commentCount: commentCounts.get(c.id) ?? 0,
        coverImage: coverImage
          ? {
              id: coverImage.id,
              url: coverImage.url,
              nsfwLevel: coverImage.nsfwLevel,
              hash: coverImage.hash,
              width: coverImage.width,
              height: coverImage.height,
              type: coverImage.type,
            }
          : null,
        modelVersionIds: c.modelVersionIds ?? [],
        createdBy: {
          id: creatorId,
          username: creator?.username ?? null,
          image: creator?.image ?? null,
          profilePicture: profilePictures[creatorId] ?? null,
          cosmetics: cosmetics[creatorId] ?? null,
          deletedAt: creator?.deletedAt ?? null,
        },
        judge:
          judgeInfo && judgeUser
            ? {
                id: c.judgeId as number,
                userId: judgeInfo.userId,
                name: judgeInfo.name,
                bio: judgeInfo.bio,
                username: judgeUser.username,
                image: judgeUser.image,
                deletedAt: judgeUser.deletedAt,
                profilePicture: profilePictures[judgeInfo.userId] ?? null,
                cosmetics: cosmetics[judgeInfo.userId] ?? null,
              }
            : null,
      };
    }),
  }));
}

/**
 * Get a single challenge event by id, with its cover image and currently-visible challenge count.
 * The `challenges` array is always empty — the grid loads separately via an infinite query.
 */
export async function getChallengeEventById(
  id: number,
  site: SiteViewer,
  canAccessUserChallenges: boolean
): Promise<ChallengeEventListItem & { challengeCount: number; active: boolean }> {
  const event = await dbRead.challengeEvent.findUnique({
    where: { id },
    select: {
      id: true,
      title: true,
      description: true,
      titleColor: true,
      startDate: true,
      endDate: true,
      coverImageId: true,
      active: true,
    },
  });
  if (!event) throw throwNotFoundError('Challenge event not found');

  const conditions = await challengeVisibilityConditions({
    isGreen: site.isGreen,
    viewerId: site.viewerId,
    canAccessUserChallenges,
  });
  const [{ count }] = await dbRead.$queryRaw<[{ count: bigint }]>`
    SELECT COUNT(*) AS count FROM "Challenge" c
    WHERE c."eventId" = ${id}
      AND c.status <> ${ChallengeStatus.Cancelled}::"ChallengeStatus"
      AND ${Prisma.join(conditions, ' AND ')}
  `;
  const coverMap = await getEventCoverImages([event.coverImageId], site);
  return {
    id: event.id,
    title: event.title,
    description: event.description,
    titleColor: event.titleColor,
    startDate: event.startDate,
    endDate: event.endDate,
    coverImage: event.coverImageId ? coverMap.get(event.coverImageId) ?? null : null,
    challenges: [],
    challengeCount: Number(count),
    active: event.active,
  };
}

/**
 * Get all challenge events (for moderator management).
 */
export async function getChallengeEvents(
  input: GetChallengeEventsInput,
  { seesReportListed = false }: { seesReportListed?: boolean } = {}
) {
  const where = input.activeOnly ? { active: true, endDate: { gte: new Date() } } : {};
  const events = await dbRead.challengeEvent.findMany({
    where,
    orderBy: { startDate: 'desc' },
    select: {
      id: true,
      title: true,
      description: true,
      titleColor: true,
      startDate: true,
      endDate: true,
      active: true,
      winnerCooldownDays: true,
      createdAt: true,
      coverImageId: true,
      _count: { select: { challenges: true } },
    },
  });

  // Moderator management view, which, like the challenge edit view, is not site-gated and must
  // round-trip the cover it keeps, or a save would drop it.
  const coverMap = await getEventCoverImages(
    events.map((e) => e.coverImageId),
    { isGreen: false },
    { forEdit: true, seesReportListed }
  );
  return events.map(({ coverImageId, ...e }) => ({
    ...e,
    coverImage: coverImageId ? coverMap.get(coverImageId) ?? null : null,
  }));
}

/**
 * Create or update a challenge event.
 */
export async function upsertChallengeEvent({
  userId,
  ...input
}: UpsertChallengeEventInput & { userId: number }) {
  const { id, coverImage, ...data } = input;

  if (data.endDate <= data.startDate) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'End date must be after start date',
    });
  }

  let coverImageId: number | null | undefined;
  if (coverImage === null) coverImageId = null;
  else if (coverImage) {
    coverImageId = await resolveCoverImageId({
      coverImage,
      userId,
      currentCoverId: id
        ? (
            await dbRead.challengeEvent.findFirst({ where: { id }, select: { coverImageId: true } })
          )?.coverImageId
        : undefined,
    });
  }

  return dbWrite.$transaction(async (tx) => {
    if (id) {
      return tx.challengeEvent.update({
        where: { id },
        data: { ...data, ...(coverImageId !== undefined ? { coverImageId } : {}) },
      });
    }

    return tx.challengeEvent.create({
      data: {
        ...data,
        coverImageId: coverImageId ?? null,
        createdById: userId,
      },
    });
  });
}

/**
 * Delete a challenge event.
 * The FK on Challenge.eventId is defined with onDelete: SetNull,
 * so linked challenges are automatically unlinked by the DB.
 */
export async function deleteChallengeEvent(id: number) {
  await dbWrite.challengeEvent.delete({ where: { id } });
  return { success: true };
}

// --- Judge Playground ---

/**
 * Get a single judge by ID with all prompt fields.
 */
export async function getJudgeById(id: number) {
  const judge = await dbRead.challengeJudge.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      name: true,
      bio: true,
      active: true,
      sourceCollectionId: true,
      systemPrompt: true,
      collectionPrompt: true,
      contentPrompt: true,
      reviewPrompt: true,
      reviewTemplate: true,
      winnerSelectionPrompt: true,
      userSelectable: true,
      judgingEngine: true,
    },
  });
  if (!judge) throw new TRPCError({ code: 'NOT_FOUND', message: 'Judge not found' });
  return judge;
}

/**
 * Create or update a ChallengeJudge.
 * If the saved judge is the current default, refresh the cached config in Redis.
 */
export async function upsertJudge(input: UpsertJudgeInput & { userId: number }) {
  const { id, userId, ...data } = input;

  // Validate reviewTemplate JSON if provided
  if (data.reviewTemplate) {
    try {
      const parsed = JSON.parse(data.reviewTemplate);
      reviewTemplateSchema.parse(parsed);
    } catch (e) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Invalid review template: ${e instanceof Error ? e.message : 'Invalid JSON'}`,
      });
    }
  }

  const judge = await dbWrite.challengeJudge.upsert({
    where: { id: id ?? -1 },
    create: {
      userId,
      name: data.name,
      bio: data.bio ?? null,
      sourceCollectionId: data.sourceCollectionId ?? null,
      systemPrompt: data.systemPrompt ?? null,
      collectionPrompt: data.collectionPrompt ?? null,
      contentPrompt: data.contentPrompt ?? null,
      reviewPrompt: data.reviewPrompt ?? null,
      reviewTemplate: data.reviewTemplate ?? null,
      winnerSelectionPrompt: data.winnerSelectionPrompt ?? null,
      active: data.active ?? true,
      userSelectable: data.userSelectable ?? false,
      ...(data.judgingEngine !== undefined && { judgingEngine: data.judgingEngine }),
    },
    update: {
      ...(data.name !== undefined && { name: data.name }),
      ...(data.bio !== undefined && { bio: data.bio }),
      ...(data.sourceCollectionId !== undefined && {
        sourceCollectionId: data.sourceCollectionId,
      }),
      ...(data.systemPrompt !== undefined && { systemPrompt: data.systemPrompt }),
      ...(data.collectionPrompt !== undefined && { collectionPrompt: data.collectionPrompt }),
      ...(data.contentPrompt !== undefined && { contentPrompt: data.contentPrompt }),
      ...(data.reviewPrompt !== undefined && { reviewPrompt: data.reviewPrompt }),
      ...(data.reviewTemplate !== undefined && { reviewTemplate: data.reviewTemplate }),
      ...(data.winnerSelectionPrompt !== undefined && {
        winnerSelectionPrompt: data.winnerSelectionPrompt,
      }),
      ...(data.active !== undefined && { active: data.active }),
      ...(data.userSelectable !== undefined && { userSelectable: data.userSelectable }),
      ...(data.judgingEngine !== undefined && { judgingEngine: data.judgingEngine }),
    },
  });

  // Refresh Redis cache if this judge is the current default
  const config = await getChallengeConfig();
  if (config.defaultJudgeId === judge.id) {
    await refreshDefaultJudgeCache();
  }

  return judge;
}

/**
 * Apply prompt overrides to a JudgingConfig, returning a new config.
 */
function applyPromptOverrides(
  config: JudgingConfig,
  overrides?: Partial<ChallengePrompts>
): JudgingConfig {
  if (!overrides) return config;
  return {
    ...config,
    prompts: {
      ...config.prompts,
      ...(overrides.systemMessage !== undefined && { systemMessage: overrides.systemMessage }),
      ...(overrides.collection !== undefined && { collection: overrides.collection }),
      ...(overrides.content !== undefined && { content: overrides.content }),
      ...(overrides.review !== undefined && { review: overrides.review }),
      ...(overrides.winner !== undefined && { winner: overrides.winner }),
    },
  };
}

/** Showcase images the playground samples for the concept step. Matches the job's sample size. */
const PLAYGROUND_CONCEPT_IMAGE_COUNT = 4;

/**
 * Playground: Generate challenge content for a model version.
 */
export async function playgroundGenerateContent(input: PlaygroundGenerateContentInput) {
  // Get judge config
  const config = await getChallengeConfig();
  const judgeId = input.judgeId ?? config.defaultJudgeId ?? 1;
  let judgingConfig = await getJudgingConfig(judgeId);

  // Apply prompt overrides
  judgingConfig = applyPromptOverrides(judgingConfig, input.promptOverrides);

  // Get model version info
  const modelVersion = await dbRead.modelVersion.findUnique({
    where: { id: input.modelVersionId },
    select: {
      id: true,
      trainedWords: true,
      model: {
        select: {
          id: true,
          name: true,
          description: true,
          user: { select: { username: true } },
        },
      },
    },
  });
  if (!modelVersion) throw new TRPCError({ code: 'NOT_FOUND', message: 'Model version not found' });

  const showcaseImages = await getShowcaseImagesOfModel(
    modelVersion.model.id,
    PLAYGROUND_CONCEPT_IMAGE_COUNT
  );

  const resource = {
    modelId: modelVersion.model.id,
    title: modelVersion.model.name,
    creator: modelVersion.model.user.username ?? 'Unknown',
    description: modelVersion.model.description,
    trainedWords: modelVersion.trainedWords,
  };

  // Mirrors the job: the playground is where these prompts get tuned, so it has to show the same
  // inputs the real pipeline gives the model.
  const resourceConcept = await generateResourceConcept({
    resource,
    images: showcaseImages,
    config: judgingConfig,
    model: (input.aiModel || undefined) as AIModel | undefined,
  });

  const result = await generateArticle({
    resource,
    resourceConcept,
    image: showcaseImages[0],
    challengeDate: new Date(),
    prizes: config.prizes,
    entryPrizeRequirement: config.entryPrizeRequirement,
    entryPrize: config.entryPrize,
    allowedNsfwLevel: 1,
    config: judgingConfig,
    model: (input.aiModel || undefined) as AIModel | undefined,
  });

  return result;
}

/**
 * Playground: Review an image with a judge.
 */
export async function playgroundReviewImage(
  input: PlaygroundReviewImageInput & { csamReview: boolean }
) {
  const config = await getChallengeConfig();
  const judgeId = input.judgeId ?? config.defaultJudgeId ?? 1;
  let judgingConfig = await getJudgingConfig(judgeId);

  judgingConfig = applyPromptOverrides(judgingConfig, input.promptOverrides);

  // Apply reviewTemplate override from playground draft
  if (input.reviewTemplate != null) {
    judgingConfig = { ...judgingConfig, reviewTemplate: input.reviewTemplate || null };
  }

  // Resolve imageId to an image URL
  const image = await dbRead.image.findUnique({
    where: { id: input.imageId },
    select: { url: true, user: { select: { username: true } } },
  });
  if (!image) throw new TRPCError({ code: 'NOT_FOUND', message: 'Image not found' });
  await assertMayLoosenImages([input.imageId], { csamReview: input.csamReview });

  const imageUrl = getEdgeUrl(image.url, { width: 1200, name: 'image', optimized: true });

  const categories = input.judgingCategories?.length
    ? (await resolveJudgingCategories(input.judgingCategories)).map((c) => ({
        key: c.key,
        name: c.label,
        criteria: c.criteria,
      }))
    : undefined;

  const result = await generateReview({
    theme: input.theme,
    themeElements: input.themeElements,
    creator: input.creator ?? image.user?.username ?? 'Unknown',
    imageUrl,
    config: judgingConfig,
    categories,
    nsfw: input.nsfw,
    model: (input.aiModel || undefined) as AIModel | undefined,
  });

  return result;
}

/**
 * Playground: Pick winners from a challenge's judged entries.
 */
/**
 * Dry-run a challenge's real field through the pairwise ladder without touching its state.
 *
 * Reads what the challenge already has (judged entries, rubric, theme) and returns the ranking the
 * engine WOULD produce. Nothing is persisted: no standings, no comparison rows, no winners, no
 * operationSpent — so this can be pointed at a live challenge, or one that finished months ago,
 * without changing its outcome.
 */
export async function playgroundRunLadder(input: PlaygroundRunLadderInput) {
  const challengeConfig = await getChallengeConfig();
  const challenge = await getChallengeById(input.challengeId);
  if (!challenge) throw new TRPCError({ code: 'NOT_FOUND', message: 'Challenge not found' });
  if (!challenge.collectionId)
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Challenge has no collection' });

  const parsed = challengeJudgingCategoriesSchema.safeParse(challenge.judgingCategories);
  const userCategories = parsed.success ? parsed.data : undefined;

  // The whole eligible field, not the absolute-score cut — the point is to see what the ladder
  // does with everything, which is exactly what the cut would hide.
  const entries = await getJudgedEntries(
    challenge.collectionId,
    challengeConfig,
    undefined,
    challenge.source,
    userCategories,
    { limit: Infinity }
  );
  if (entries.length < 2)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Need at least 2 judged entries, found ${entries.length}`,
    });

  const challengeMetadata = parseChallengeMetadata(challenge.metadata);
  const ctx = buildJudgingEngineContext({
    challengeId: challenge.id,
    collectionId: challenge.collectionId,
    theme: challenge.theme ?? '',
    themeElements: challengeMetadata.themeElements,
    resourceConcept: challengeMetadata.resourceConcept,
    categories: userCategories,
  });

  return runLadderDryRun({
    challengeId: challenge.id,
    entries: entries.map((e) => ({ imageId: e.imageId, userId: e.userId, username: e.username })),
    theme: ctx.theme,
    themeElements: ctx.themeElements,
    resourceConcept: ctx.resourceConcept,
    categories: ctx.categories,
    criteriaByKey: ctx.criteriaByKey,
    topK: input.topK,
    includePodium: input.includePodium,
  });
}

export async function playgroundPickWinners(input: PlaygroundPickWinnersInput) {
  const challengeConfig = await getChallengeConfig();
  const judgeId = input.judgeId ?? challengeConfig.defaultJudgeId ?? 1;
  let judgingConfig = await getJudgingConfig(judgeId);

  judgingConfig = applyPromptOverrides(judgingConfig, input.promptOverrides);

  const challenge = await getChallengeById(input.challengeId);
  if (!challenge) throw new TRPCError({ code: 'NOT_FOUND', message: 'Challenge not found' });
  if (!challenge.collectionId)
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Challenge has no collection' });

  // Rank by stored judgingCategories when present (any source); otherwise the fixed rubric. Parse
  // defensively — a malformed value falls back to the fixed schema.
  const userJudgingCategories = challengeJudgingCategoriesSchema.safeParse(
    challenge.judgingCategories
  );
  const userCategories = userJudgingCategories.success ? userJudgingCategories.data : undefined;

  const entries = await getJudgedEntries(
    challenge.collectionId,
    challengeConfig,
    undefined,
    challenge.source,
    userCategories
  );
  if (entries.length < 3)
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Need at least 3 judged entries, found ${entries.length}`,
    });

  const result = await generateWinners({
    entries: entries.map((e) => ({
      creatorId: e.userId,
      creator: e.username,
      summary: e.summary,
      score: e.score,
    })),
    theme: challenge.theme ?? 'Unknown',
    config: judgingConfig,
    model: (input.aiModel || undefined) as AIModel | undefined,
  });

  return result;
}

// ─── Previous Winners Page ───────────────────────────────────────────────────

/**
 * A challenge's winners, only when the viewer may see the challenge in a public list
 * (challengeVisibilityConditions); otherwise the same empty list as an unknown id. Moderators keep
 * the detail page's exemptions (getChallengeDetail): every gate but the userChallenges flag.
 */
export async function getVisibleChallengeWinners({
  challengeId,
  isGreen,
  viewerId,
  isModerator = false,
  canAccessUserChallenges = false,
  browsingLevel,
}: {
  challengeId: number;
  isGreen: boolean;
  viewerId?: number;
  isModerator?: boolean;
  canAccessUserChallenges?: boolean;
  browsingLevel?: number;
}) {
  const conditions: Prisma.Sql[] = [Prisma.sql`c.id = ${challengeId}`];
  if (isModerator) {
    if (!canAccessUserChallenges)
      conditions.push(Prisma.sql`c.source <> ${ChallengeSource.User}::"ChallengeSource"`);
  } else {
    // Cancelled stays hidden from all but its creator, as on the detail page.
    conditions.push(
      viewerId
        ? Prisma.sql`(c.status <> ${ChallengeStatus.Cancelled}::"ChallengeStatus" OR c."createdById" = ${viewerId})`
        : Prisma.sql`c.status <> ${ChallengeStatus.Cancelled}::"ChallengeStatus"`
    );
    conditions.push(
      ...(await challengeVisibilityConditions({
        isGreen,
        viewerId,
        canAccessUserChallenges,
        browsingLevel,
      }))
    );
  }
  const visible = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT c.id FROM "Challenge" c WHERE ${Prisma.join(conditions, ' AND ')}
  `;
  if (!visible.length) return [];
  return getChallengeWinners(challengeId, { isGreen, viewerId });
}

export async function getCompletedChallengesWithWinners(
  input: GetCompletedChallengesWithWinnersInput & {
    isGreen: boolean;
    currentUserId?: number;
    canAccessUserChallenges?: boolean;
    /** Server-only: as on challengeVisibilityConditions (scans, currency, level here). */
    ownRowsExempt?: boolean;
  }
) {
  const {
    cursor,
    limit,
    eventId,
    browsingLevel,
    query,
    source,
    isGreen,
    currentUserId,
    canAccessUserChallenges = false,
    ownRowsExempt = true,
  } = input;
  const own = ownRowsExempt ? currentUserId : undefined;

  // Phase 1: Query completed challenges with cursor pagination
  const conditions: Prisma.Sql[] = [
    Prisma.sql`c."visibleAt" <= now()`,
    Prisma.sql`c.status = 'Completed'::"ChallengeStatus"`,
    Prisma.sql`EXISTS (SELECT 1 FROM "ChallengeWinner" cw WHERE cw."challengeId" = c.id)`,
    ...challengeScanGates(own),
  ];

  // User challenges stay behind the `userChallenges` flag, as on the feed and the detail page.
  if (!canAccessUserChallenges)
    conditions.push(Prisma.sql`c.source <> ${ChallengeSource.User}::"ChallengeSource"`);

  if (eventId) {
    conditions.push(Prisma.sql`c."eventId" = ${eventId}`);
  }

  if (source?.length) {
    conditions.push(
      Prisma.sql`c.source IN (${Prisma.join(
        source.map((s) => Prisma.sql`${s}::"ChallengeSource"`)
      )})`
    );
  }

  // Domain-currency gate — parity with the feed: a user challenge only appears on its own domain
  // (green on green, yellow off-green). System/mod/event challenges are universal. An exempt
  // creator sees their own.
  const domainCurrency = deriveDomainCurrency(isGreen);
  conditions.push(
    own
      ? Prisma.sql`(c.source <> 'User'::"ChallengeSource" OR c."buzzType" = ${domainCurrency} OR c."createdById" = ${own})`
      : Prisma.sql`(c.source <> 'User'::"ChallengeSource" OR c."buzzType" = ${domainCurrency})`
  );

  // Block/hide gate — parity with the feed. System/mod challenges exempt.
  const blockSql = challengeCreatorBlockSql(await getChallengeExcludedUserIds(currentUserId));
  if (blockSql) conditions.push(blockSql);

  // Content level filter — parity with the feed: the challenge's own rating and its REAL cover
  // level must both intersect the viewer's effective (green-capped) browsing level.
  const effectiveBrowsingLevel = getEffectiveBrowsingLevel({
    isGreen,
    isLoggedIn: currentUserId != null,
    requested: browsingLevel,
  });
  if (effectiveBrowsingLevel > 0) {
    const levelSql = Prisma.sql`((c."nsfwLevel" & ${effectiveBrowsingLevel}) <> 0 AND EXISTS (SELECT 1 FROM "Image" i WHERE i.id = c."coverImageId" AND (i."nsfwLevel" & ${effectiveBrowsingLevel}) <> 0))`;
    conditions.push(own ? Prisma.sql`(c."createdById" = ${own} OR ${levelSql})` : levelSql);
  }

  if (query) {
    const searchPattern = ilikeContains(String(query));
    conditions.push(Prisma.sql`(c.title ILIKE ${searchPattern} OR c.theme ILIKE ${searchPattern})`);
  }

  // The "endsAt:id" cursor points to the first challenge on the next page.
  if (cursor) {
    const lastColon = cursor.lastIndexOf(':');
    if (lastColon !== -1) {
      const endsAtStr = cursor.slice(0, lastColon);
      const idStr = cursor.slice(lastColon + 1);
      const id = parseInt(idStr, 10);
      const endsAt = new Date(endsAtStr);
      if (!isNaN(id) && !isNaN(endsAt.getTime())) {
        conditions.push(
          Prisma.sql`(c."endsAt" < ${endsAt} OR (c."endsAt" = ${endsAt} AND c.id <= ${id}))`
        );
      }
    }
  }

  const whereClause = Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;

  const items = await dbRead.$queryRaw<
    Array<{
      id: number;
      title: string;
      theme: string | null;
      invitation: string | null;
      coverImageId: number | null;
      startsAt: Date;
      endsAt: Date;
      status: ChallengeStatus;
      source: ChallengeSource;
      buzzType: string;
      prizePool: number;
      entryCount: bigint;
      commentCount: bigint;
      nsfwLevel: number;
      allowedNsfwLevel: number;
      modelVersionIds: number[] | null;
      collectionId: number | null;
      createdById: number;
      creatorUsername: string | null;
      creatorImage: string | null;
      creatorDeletedAt: Date | null;
      judgeId: number | null;
      judgeName: string | null;
      judgeBio: string | null;
      judgeUserId: number | null;
      judgeUsername: string | null;
      judgeImage: string | null;
      judgeDeletedAt: Date | null;
      metadata: Record<string, unknown> | null;
      judgingCategories: unknown;
    }>
  >`
    SELECT
      c.id,
      c.title,
      c.theme,
      c.invitation,
      c."coverImageId",
      c."startsAt",
      c."endsAt",
      c.status,
      c.source,
      c."buzzType",
      c."prizePool",
      (SELECT COUNT(*) FROM "CollectionItem" WHERE "collectionId" = c."collectionId" AND status = 'ACCEPTED') as "entryCount",
      (SELECT COUNT(*)::int FROM "CommentV3" v WHERE ${countedTopLevelCommentSql(
        Prisma.raw('v'),
        'challenge'
      )} AND v."entityId" = c.id) as "commentCount",
      c."nsfwLevel",
      c."allowedNsfwLevel",
      c."modelVersionIds",
      c."collectionId",
      c."createdById",
      u.username as "creatorUsername",
      ${Prisma.raw(fallbackUserImageColumn)} as "creatorImage",
      u."deletedAt" as "creatorDeletedAt",
      cj.id as "judgeId",
      cj.name as "judgeName",
      cj.bio as "judgeBio",
      cj."userId" as "judgeUserId",
      ju.username as "judgeUsername",
      ${Prisma.raw(fallbackUserImageColumnOf('ju'))} as "judgeImage",
      ju."deletedAt" as "judgeDeletedAt",
      c.metadata,
      c."judgingCategories"
    FROM "Challenge" c
    JOIN "User" u ON u.id = c."createdById"
    LEFT JOIN "ChallengeJudge" cj ON cj.id = c."judgeId"
    LEFT JOIN "User" ju ON ju.id = cj."userId"
    ${whereClause}
    ORDER BY c."endsAt" DESC, c.id DESC
    LIMIT ${limit + 1}
  `;

  // Check for more results
  let nextCursor: string | undefined;
  if (items.length > limit) {
    const nextItem = items.pop();
    if (nextItem) {
      nextCursor = `${nextItem.endsAt.toISOString()}:${nextItem.id}`;
    }
  }

  if (items.length === 0) {
    return { items: [] as ChallengeWithWinnersListItem[], nextCursor };
  }

  // Phase 2: Batch-fetch all winners for returned challenge IDs
  const challengeIds = items.map((i) => i.id);
  const winnerRows = await dbRead.$queryRaw<
    Array<{
      challengeId: number;
      place: number;
      userId: number;
      username: string;
      imageId: number | null;
      imageUrl: string | null;
      imageNsfwLevel: number | null;
      imageHash: string | null;
      imageIngestion: ImageIngestionStatus | null;
      imageBlockedFor: string | null;
      imageReviewed: boolean | null;
      imageNotRestricted: boolean | null;
      buzzAwarded: number;
      reason: string | null;
      collectionItemNote: string | null;
    }>
  >`
    SELECT
      cw."challengeId",
      cw.place,
      cw."userId",
      u.username,
      cw."imageId",
      i.url as "imageUrl",
      i."nsfwLevel" as "imageNsfwLevel",
      i.hash as "imageHash",
      ${winnerImageStateSql},
      cw."buzzAwarded",
      cw.reason,
      ci.note as "collectionItemNote"
    FROM "ChallengeWinner" cw
    JOIN "User" u ON u.id = cw."userId"
    LEFT JOIN "Image" i ON i.id = cw."imageId"
    JOIN "Challenge" c ON c.id = cw."challengeId"
    LEFT JOIN "CollectionItem" ci ON ci."collectionId" = c."collectionId"
      AND ci."imageId" = cw."imageId"
    WHERE cw."challengeId" IN (${Prisma.join(challengeIds)})
    ORDER BY cw.place ASC
  `;

  // Batch enrich: profile pictures + cosmetics for creators, judges, and winners
  const winnerUserIds = [...new Set(winnerRows.map((w) => w.userId))];
  const authorUserIds = items.flatMap((i) => [i.createdById, i.judgeUserId]);
  const allUserIds = [
    ...new Set([...authorUserIds, ...winnerUserIds].filter((id): id is number => id != null)),
  ];
  const [profilePictures, cosmetics] = await Promise.all([
    getProfilePicturesForUsers(allUserIds),
    getCosmeticsForUsers(allUserIds),
  ]);

  // Group winners by challengeId. Defense-in-depth: on green, null out any winner thumbnail whose
  // real image level isn't SFW (a green challenge's entries are already SFW by the entry gate, so
  // this only bites on mislabeled data). The frontend WinnerPodiumCard also keys ImageGuard2 on
  // imageNsfwLevel.
  const winnersByChallengeId = new Map<number, ChallengeWinnerSummary[]>();
  for (const w of winnerRows) {
    const list = winnersByChallengeId.get(w.challengeId) ?? [];
    const image = winnerImageFields(w);
    const hideThumb = isGreen && isImageHiddenFromGreenViewer(image.imageNsfwLevel, currentUserId);
    list.push({
      place: w.place,
      userId: w.userId,
      username: w.username,
      ...image,
      imageUrl: hideThumb ? null : image.imageUrl,
      buzzAwarded: w.buzzAwarded,
      reason: w.reason,
      judgeScore: parseJudgeScore(w.collectionItemNote),
      profilePicture: profilePictures[w.userId] ?? null,
      cosmetics: cosmetics[w.userId] ?? null,
    });
    winnersByChallengeId.set(w.challengeId, list);
  }

  // Fetch cover images
  const coverImageIds = items.map((item) => item.coverImageId).filter((id): id is number => !!id);
  const coverImages = await getChallengeCoverImages(coverImageIds, currentUserId);

  // Transform results
  const coverImageMap = new Map(coverImages.map((img) => [img.id, img]));
  const challenges: ChallengeWithWinnersListItem[] = items.map((item) => {
    const coverImage = coverWithinSite(
      item.coverImageId ? coverImageMap.get(item.coverImageId) : null,
      { isGreen, viewerId: currentUserId }
    );
    const metadata = parseChallengeMetadata(item.metadata);
    const parsedCategories = challengeJudgingCategoriesSchema.safeParse(item.judgingCategories);

    return {
      id: item.id,
      judgingCategories: parsedCategories.success ? parsedCategories.data : null,
      title: item.title,
      theme: item.theme,
      invitation: item.invitation,
      startsAt: item.startsAt,
      endsAt: item.endsAt,
      status: item.status,
      source: item.source,
      buzzType: item.buzzType === 'green' ? 'green' : 'yellow',
      createdById: item.createdById,
      prizePool: item.prizePool,
      nsfwLevel: item.nsfwLevel,
      allowedNsfwLevel: item.allowedNsfwLevel,
      collectionId: item.collectionId,
      entryCount: Number(item.entryCount),
      commentCount: Number(item.commentCount),
      coverImage: coverImage
        ? {
            id: coverImage.id,
            url: coverImage.url,
            nsfwLevel: coverImage.nsfwLevel,
            hash: coverImage.hash,
            width: coverImage.width,
            height: coverImage.height,
            type: coverImage.type,
          }
        : null,
      modelVersionIds: item.modelVersionIds ?? [],
      createdBy: {
        id: item.createdById,
        username: item.creatorUsername,
        image: item.creatorImage,
        profilePicture: profilePictures[item.createdById] ?? null,
        cosmetics: cosmetics[item.createdById] ?? null,
        deletedAt: item.creatorDeletedAt,
      },
      judge:
        item.judgeId != null && item.judgeUserId != null
          ? {
              id: item.judgeId,
              userId: item.judgeUserId,
              name: item.judgeName ?? '',
              bio: item.judgeBio,
              username: item.judgeUsername,
              image: item.judgeImage,
              deletedAt: item.judgeDeletedAt,
              profilePicture: profilePictures[item.judgeUserId] ?? null,
              cosmetics: cosmetics[item.judgeUserId] ?? null,
            }
          : null,
      winners: winnersByChallengeId.get(item.id) ?? [],
      completionSummary: metadata.completionSummary ?? null,
    };
  });

  return { items: challenges, nextCursor };
}

// ─── Winner Cooldown Status ──────────────────────────────────────────────────

export async function getWinnerCooldownStatus(
  challengeId: number,
  userId: number
): Promise<WinnerCooldownStatus> {
  // 1. Look up challenge's eventId
  const [challenge] = await dbRead.$queryRaw<
    [{ eventId: number | null; source: ChallengeSource }] | []
  >`
    SELECT "eventId", "source" FROM "Challenge" WHERE id = ${challengeId}
  `;

  if (!challenge) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Challenge not found' });
  }

  // Winner picking never applies the cooldown to user-created challenges (see pickWinners), so
  // reporting one here would warn participants about a restriction that won't be enforced.
  if (challenge.source === ChallengeSource.User) {
    return {
      onCooldown: false,
      cooldownEndsAt: null,
      lastWinDate: null,
      lastWinChallengeId: null,
      cooldownDays: 0,
    };
  }

  // 2. Resolve event context
  const eventContext = await resolveEventContext(challenge.eventId);

  // 3. Get global config for default cooldown
  const config = await getChallengeConfig();

  // 4. Determine effective cooldown
  if (eventContext.winnerCooldownDays === 0) {
    // Event explicitly disables cooldown
    return {
      onCooldown: false,
      cooldownEndsAt: null,
      lastWinDate: null,
      lastWinChallengeId: null,
      cooldownDays: 0,
    };
  }

  const cooldownInterval =
    eventContext.winnerCooldownDays != null
      ? `${eventContext.winnerCooldownDays} day`
      : config.winnerCooldown;

  // Parse interval to days for the response
  const cooldownDays =
    eventContext.winnerCooldownDays != null
      ? eventContext.winnerCooldownDays
      : parseInt(config.winnerCooldown, 10) || 7;

  // 5. Query user's most recent win within scope
  const eventCondition =
    challenge.eventId != null
      ? Prisma.sql`AND ch."eventId" = ${challenge.eventId}`
      : Prisma.sql`AND ch."eventId" IS NULL`;

  // A user challenge never applies the cooldown to its own winners, so a win in one must not
  // consume the System/Mod cooldown either. Keep in sync with getJudgedEntries.
  const [lastWin] = await dbRead.$queryRaw<[{ createdAt: Date; challengeId: number }] | []>`
    SELECT cw."createdAt", cw."challengeId"
    FROM "ChallengeWinner" cw
    JOIN "Challenge" ch ON ch.id = cw."challengeId"
    WHERE cw."userId" = ${userId}
      AND ch.status = 'Completed'
      AND ch."source" <> 'User'
      AND cw."createdAt" > now() - ${cooldownInterval}::interval
      ${eventCondition}
    ORDER BY cw."createdAt" DESC
    LIMIT 1
  `;

  if (!lastWin) {
    return {
      onCooldown: false,
      cooldownEndsAt: null,
      lastWinDate: null,
      lastWinChallengeId: null,
      cooldownDays,
    };
  }

  // 6. Calculate cooldown end
  const cooldownEndsAt = new Date(lastWin.createdAt.getTime() + cooldownDays * 24 * 60 * 60 * 1000);

  return {
    onCooldown: cooldownEndsAt > new Date(),
    cooldownEndsAt,
    lastWinDate: lastWin.createdAt,
    lastWinChallengeId: lastWin.challengeId,
    cooldownDays,
  };
}
