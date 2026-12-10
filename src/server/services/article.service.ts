import { rateLimitMetaUntil, throwRateLimited } from '~/server/utils/rate-limit-error';
import { queueImageDeletes } from '@civitai/db-queries/content-deletion';
import { keptHiddenSqlText } from '@civitai/db-queries/pending-deletes';
import { ownerMediaAllowed, ownerVisibleBlockedFor } from '~/server/common/image-block-marker';
import { sanitizeHtml } from '~/utils/html-sanitize-helpers';
import { kyselyOver } from '~/server/db/prisma-kysely';
import {
  appendStoredMedia,
  keepWithheldMedia,
  restoreWithheldMedia,
  withheldMediaPlaceholders,
} from '~/server/utils/article-withheld-media';
import {
  WITHHELD_HREF_ATTRIBUTE,
  WITHHELD_MEDIA_TYPE,
} from '~/shared/constants/withheld-media.constants';
import type { EventViewer } from '~/server/events/event-access';
import { servableArticleImage } from '~/shared/utils/article-card-image';
import { isRestrictedImage } from '~/shared/utils/restricted-image';
import { Prisma } from '@prisma/client';
import { csamHeldImageSql } from '@civitai/shared/csam-held';
import { TRPCError } from '@trpc/server';
import type { ManipulateType } from 'dayjs';
import { truncate } from 'lodash-es';
import type { NsfwLevel } from '~/server/common/enums';
import { TEXT_MODERATION_RETRY_STATUSES } from '~/server/jobs/text-moderation-retry.constants';
import {
  hasBlockMarker,
  minorMatureHidden,
  noBlockMarkerWhere,
  withoutMinorFlag,
} from '~/server/common/image-visibility';
import { ImageConnectionType, NotificationCategory } from '~/server/common/enums';
import { ArticleSort, SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import type { ReportListedViewer } from '~/server/services/report-listed-visibility';
import {
  getReportListedHiddenImageIds,
  reportListedVisibleSql,
  SIGNED_OUT_REPORT_LISTED,
} from '~/server/services/report-listed-visibility';
import { getDbWithoutLag, preventReplicationLag } from '~/server/db/db-lag-helpers';
import {
  CSAM_HELD_REVIEW,
  isCsamHeldBodyImage,
  isServableBodyImage,
  siteLinkUuidsIn,
  readerArticleBody,
  removeBodyMedia,
  siteMediumKept,
} from '~/server/utils/article-body-media';
import { eventEngine } from '~/server/events';
import { userArticleCountCache, articleStatCache } from '~/server/redis/caches';
import { getServableProfilePictures } from '~/server/services/profile-picture.sql';
import { fallbackUserImageColumn } from '~/server/services/profile-picture-fallback.sql';
import { logToAxiom } from '~/server/logging/client';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { CacheTTL } from '~/server/common/constants';
import type {
  ArticleCursor,
  ArticleMetadata,
  GetInfiniteArticlesSchema,
  SetArticleOfficialInput,
  UpsertArticleInput,
} from '~/server/schema/article.schema';
import type { GetAllSchema, GetByIdInput } from '~/server/schema/base.schema';
import type { ImageMetaProps } from '~/server/schema/image.schema';
import type { ImageMetadata } from '~/server/schema/media.schema';
import { isNotTag, isTag } from '~/server/schema/tag.schema';
import { OFFICIAL_ARTICLE_TAG } from '~/shared/constants/article.constants';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { articlesSearchIndex } from '~/server/search-index';
import {
  articleContentImageSelect,
  articleDetailSelect,
} from '~/server/selectors/article.selector';
import { viewerReactionsSelect } from '~/server/selectors/reaction.selector';
import type {
  ContentDecorationCosmetic,
  EventDecorationCosmetic,
} from '~/server/selectors/cosmetic.selector';
import { connectionImageExists, imageSelect } from '~/server/selectors/image.selector';
import { blockedForNamesCsam } from '@civitai/shared/csam-blocked-for';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { userWithCosmeticsSelect } from '~/server/selectors/user.selector';
import {
  articleOwnImageIds,
  deriveArticleIngestionState,
  articleModerationText,
  articleTextScanFields,
  readIngestionErrorState,
  savedArticleMetadata,
  silentIngestionErrorState,
  textCheckSpentRetries,
  type ArticleIngestionErrorState,
} from '~/server/services/article-ingestion.helpers';
import { articleIngestionErrorReason } from '~/shared/utils/article-ingestion-error';
import { hashContent } from '~/server/services/entity-moderation.service';
import { textScanTextHash } from '~/server/services/text-scan/prompt';
import { lockAccessTokens, revokeActiveAccessTokens } from '~/server/services/access-token.service';
import { isSharedArticle, sharedArticleTextHash } from '~/server/services/article-share.helpers';
import { getArticleScheduleError } from '~/server/services/article-schedule.helpers';
import { articleReadableWhere, canViewArticle } from '~/server/services/article-read';
import { getUsersBlockingViewer } from '~/server/services/user-preferences.service';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { newTagNames } from '~/server/services/new-tag-names';
import {
  expandBlurbs,
  getReferencedBlurbIds,
  reconcileBlurbReferences,
} from '~/server/services/blurb-materialize.service';
import {
  getAvailableCollectionItemsFilterForUser,
  getUserCollectionPermissionsById,
} from '~/server/services/collection.service';
import {
  getCosmeticsForEntity,
  getEventDecorationsForEntity,
} from '~/server/services/cosmetic.service';
import { resolveCoverImageId } from '~/server/services/cover-image.service';
import { shopArtworkUrls } from '~/server/services/image-url-ownership';
import { enqueueImageIngestion, resolveIngestionError } from '~/server/services/image.service';
import {
  assertMayLoosenImages,
  withheldImageIds,
} from '~/server/services/moderator-withheld.service';
import {
  enqueueCollectionRebuild,
  getCollectionIdsForArticle,
} from '~/server/services/collection-media-index';
import { getCategoryTags, getSystemTags } from '~/server/services/system-cache';
import { isImageOwner } from '~/server/services/util.service';
import { getArticleImageHolds, getBodyUrlsWithRows } from '~/server/services/article-image-holds';
import { imageAllowedByItsModelSql } from '~/server/services/collection-cover-visibility';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { enforceLockedProperties } from '~/server/utils/locked-properties';
import { getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import type { CosmeticSource, CosmeticType } from '~/shared/utils/prisma/enums';
import {
  ArticleEngagementType,
  ArticleIngestionStatus,
  ArticleStatus,
  Availability,
  EntityModerationStatus,
  ImageIngestionStatus,
  MetricTimeframe,
  TagTarget,
} from '~/shared/utils/prisma/enums';
import { decreaseDate } from '~/utils/date-helpers';
import { removeTags } from '~/utils/string-helpers';
import { removeSpoilers } from '~/utils/html-sanitize-helpers';
import { isDefined } from '~/utils/type-guards';
import { assertOwnUploadUrls, getFilesByEntity } from './file.service';
import { articleContentJson } from '~/server/utils/article-content-json';
import { getContentMedia } from '~/server/services/article-content-cleanup.service';
import { isProbeableMediaKey } from '~/server/utils/created-image-media-probe';
import { findAbsentImages } from '~/server/services/article-absent-images';
import {
  assertContentLinkHoldWritable,
  classifyUnlinkedContentUrls,
  CONTENT_LINK_DEFERRAL_BACKSTOP_MS,
  contentLinkHoldCounter,
  type ContentLinkHold,
  getContentLinkHold,
  nextContentLinkHold,
  newHoldEditorId,
  probeContentUploads,
  sameContentLinkHold,
  writeContentLinkHold,
} from '~/server/services/article-content-link-hold';
import {
  ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE,
  ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE,
  assertClientImageUrlsUsable,
  assertClientKeysIssuedToCaller,
  COVER_IMAGE_UNAVAILABLE_MESSAGE,
  imageUrlUnavailableError,
  isUnfinishedUploadUrl,
  keyIssuers,
  MAX_KEYS,
  recordedKeys,
  serverCopySql,
  urlScheme,
} from '~/server/services/image-url-ownership';
import { assertNotDealFileImages } from '~/server/services/deal-file-image';
import { createNotification } from '~/server/services/notification.service';
import { updateArticleNsfwLevels } from '~/server/services/nsfwLevels.service';
import { submitTextModeration } from '~/server/services/text-moderation.service';
import {
  isPublicArticle,
  isShareableArticleStatus,
} from '~/server/services/text-scan/public-content';
import { submitTextModerationOrScan } from '~/server/services/text-scan/route';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import type { SkipReason } from '~/server/services/text-scan/actions/settle-skipped';
import {
  computeArticleDerivedNsfwLevel,
  maybeAutoResolveDisputeAfterScan,
  shouldRestampOverrideBasis,
} from '~/server/services/article-rating-review.helpers';

type ArticleRaw = {
  id: number;
  cover?: string | null;
  coverId?: number | null;
  /** The stored cover id; `coverId` is the card's image, null when its model withholds the cover. */
  storedCoverId?: number | null;
  title: string;
  publishedAt: Date | null;
  userNsfwLevel: number;
  nsfwLevel: number;
  availability: Availability;
  userId: number | null;
  status: ArticleStatus;
  isOfficial: boolean;
  tags: {
    tag: {
      id: number;
      name: string;
      isCategory: boolean;
    };
  }[];
  user: {
    id: number;
    username: string | null;
    deletedAt: Date | null;
    image: string | null;
    profilePictureId?: number | null;
  };
  userCosmetics: {
    data: Prisma.JsonValue;
    cosmetic: {
      data: Prisma.JsonValue;
      type: CosmeticType;
      id: number;
      name: string;
      source: CosmeticSource;
    };
  }[];
  cosmetic?: ContentDecorationCosmetic | null;
};

const getArticleStatsObject = async (data: { id: number }[]) => {
  try {
    return await articleStatCache.fetch(data.map((d) => d.id));
  } catch (e) {
    const error = e as Error;
    logToAxiom(
      {
        type: 'error',
        name: 'Failed to getArticleStats',
        message: error.message,
        stack: error.stack,
        cause: error.cause,
      },
      'article-stats'
    );
    return {};
  }
};

export type ArticleGetAllRecord = Awaited<ReturnType<typeof getArticles>>['items'][number];

export type ArticleGetAll = AsyncReturnType<typeof getArticles>['items'];
/**
 * The image a card shows for an article `a`: its cover, else its banner once servable. The article
 * page hides a banner that is not scanned or awaits review, so a card must not show one either.
 * Either is dropped when its model withholds it (taken down, or above a minor or SFW-only model's
 * gallery level), or hidden from this viewer by the report-listed rule; a withheld cover does not
 * fall back to the banner, as on the entity cover read.
 */
export const articleCardCoverIdSql = (viewer: ReportListedViewer) => Prisma.sql`CASE
  WHEN a."coverId" IS NOT NULL THEN
    CASE WHEN ${imageAllowedByItsModelSql(Prisma.sql`a."coverId"`)}
      AND ${reportListedVisibleSql(Prisma.sql`a."coverId"`, viewer)} THEN a."coverId" END
  ELSE (SELECT b.id FROM "Image" b
    WHERE b.id = a."bannerId" AND b.ingestion = 'Scanned' AND b."needsReview" IS NULL
      AND ${imageAllowedByItsModelSql(Prisma.sql`b.id`)}
      AND ${reportListedVisibleSql(Prisma.sql`b.id`, viewer)})
END`;

/**
 * `?tags=` on an article list. A category id matches the article's assigned category: the system
 * category when it has one, the author's pick only where it does not. Any other tag id matches the
 * author's tags. Ids are OR'd, so several ids widen the list.
 */
export function articleTagFilterSql(tagIds: number[], categoryIds: number[]) {
  const categories = tagIds.filter((id) => categoryIds.includes(id));
  const others = tagIds.filter((id) => !categoryIds.includes(id));
  const authorTagged = (ids: number[]) =>
    Prisma.sql`EXISTS (
      SELECT 1 FROM "TagsOnArticle" toa WHERE toa."articleId" = a.id AND toa."tagId" IN (${Prisma.join(
        ids
      )})
    )`;
  const parts: Prisma.Sql[] = [];
  if (categories.length)
    parts.push(Prisma.sql`(a."systemCategoryId" IN (${Prisma.join(categories)}) OR (
      a."systemCategoryId" IS NULL AND ${authorTagged(categories)}
    ))`);
  if (others.length) parts.push(authorTagged(others));
  return Prisma.sql`(${Prisma.join(parts, ' OR ')})`;
}

/** Hidden tags drop an article the author tagged with one, or whose system category is one. */
export function articleExcludedTagsSql(tagIds: number[]) {
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "TagsOnArticle" toa WHERE toa."articleId" = a.id AND toa."tagId" IN (${Prisma.join(
      tagIds
    )})
  ) AND (a."systemCategoryId" IS NULL OR a."systemCategoryId" NOT IN (${Prisma.join(tagIds)}))`;
}

export const getArticles = async ({
  limit,
  cursor,
  query,
  tags,
  period,
  periodMode,
  sort,
  sessionUser,
  excludedIds,
  excludedUserIds,
  excludedTagIds,
  userIds,
  favorites,
  hidden,
  username,
  includeDrafts,
  ids,
  collectionId,
  followed,
  pending,
  browsingLevel,
  include,
  forceHidePrivate,
  eventDecorationViewer,
  reportListedViewer = { seesReportListed: false },
  asModerator,
}: GetInfiniteArticlesSchema & {
  reportListedViewer?: Omit<ReportListedViewer, 'userId'>;
  sessionUser?: { id: number; isModerator?: boolean; username?: string };
  /** `actsAsModerator(ctx)`: a moderator on a scoped key gets no blocked cover. Required, so no
   * caller inherits a moderator view from `sessionUser` alone. */
  asModerator: boolean;
  include?: Array<'cosmetics'>;
  // Who sees event decorations before launch (see getEventDecorationsForEntity). Set only by
  // routes whose response is never cached for another viewer.
  eventDecorationViewer?: EventViewer;
  // When true, `availability = Private` articles are ALWAYS dropped, even when a
  // `username`/`collectionId`/etc. filter is set (which normally expands the result
  // set to include the caller's private articles). Used by the public REST surface
  // so an anonymous `?username=X` request can never surface a user's private
  // articles. Defaults to false → the website/tRPC path is unchanged.
  forceHidePrivate?: boolean;
}) => {
  const userId = sessionUser?.id;
  // The moderator view is the credential's (`asModerator`), not `sessionUser`'s.
  const isModerator = asModerator;
  const viewer = sessionUser && { id: sessionUser.id, isModerator };
  const includeCosmetics = !!include?.includes('cosmetics');
  try {
    const take = limit + 1;
    let isOwnerRequest = false;
    const hidePrivateArticles =
      forceHidePrivate ||
      (!ids && !username && !collectionId && !followed && !hidden && !favorites && !userIds);

    const AND: Prisma.Sql[] = [];
    let collectionJoin = Prisma.empty;

    if (sort === ArticleSort.RecentlyAdded && !collectionId) {
      throw throwBadRequestError('Recently Added sort requires a collectionId');
    }

    if (query) {
      AND.push(Prisma.sql`a."title" ILIKE ${'%' + query + '%'}`);
    }
    if (!!tags?.length) {
      const categoryIds = (await getCategoryTags('article')).map((c) => c.id);
      AND.push(articleTagFilterSql(tags, categoryIds));
    }

    if (!!userIds?.length) {
      AND.push(Prisma.sql`a."userId" IN (${Prisma.join(userIds, ',')})`);
    }
    if (!!ids?.length) {
      AND.push(Prisma.sql`a.id IN (${Prisma.join(ids, ',')})`);
    }

    if (browsingLevel) {
      if (pending && (isModerator || userId)) {
        if (isModerator) {
          AND.push(Prisma.sql`((a."nsfwLevel" & ${browsingLevel}) != 0 OR a."nsfwLevel" = 0)`);
        } else if (userId) {
          AND.push(
            Prisma.sql`((a."nsfwLevel" & ${browsingLevel}) != 0 OR (a."nsfwLevel" = 0 AND a."userId" = ${userId}))`
          );
        }
      } else {
        AND.push(Prisma.sql`(a."nsfwLevel" & ${browsingLevel}) != 0`);
      }
    }

    if (username) {
      const userFindArgs = { where: { username: username ?? '' }, select: { id: true } };
      const targetUser =
        (await dbRead.user.findUnique(userFindArgs)) ??
        (await dbWrite.user.findUnique(userFindArgs));

      if (!targetUser) throw throwNotFoundError('User not found');

      isOwnerRequest = !!userId && targetUser.id === userId;
      AND.push(Prisma.sql`u.id = ${targetUser.id}`);
    }

    if (collectionId) {
      const permissions = await getUserCollectionPermissionsById({
        userId: sessionUser?.id,
        id: collectionId,
      });

      if (!permissions.read) {
        return { items: [] };
      }

      const { rawAND: collectionItemModelsRawAND } = getAvailableCollectionItemsFilterForUser({
        permissions,
        userId: sessionUser?.id,
      });

      // A semi-join cannot expose ci."id" to the ORDER BY. Safe to widen: CollectionItem_article_idx
      // is unique on ("collectionId", "articleId"), so the join cannot multiply rows.
      // schema.full.prisma does not declare it — see containers/db/docker-init/02_all_dll.sql.
      if (sort === ArticleSort.RecentlyAdded) {
        collectionJoin = Prisma.sql`JOIN "CollectionItem" ci ON ci."articleId" = a."id"
          AND ci."collectionId" = ${collectionId}
          AND ${Prisma.join(collectionItemModelsRawAND, ' AND ')}`;
      } else {
        AND.push(
          Prisma.sql`EXISTS (
        SELECT 1 FROM "CollectionItem" ci
        WHERE ci."articleId" = a."id"
        AND ci."collectionId" = ${collectionId}
        AND ${Prisma.join(collectionItemModelsRawAND, ' AND ')})`
        );
      }
    }

    if (!isOwnerRequest) {
      if (!isModerator) {
        AND.push(Prisma.sql`a."status" = ${ArticleStatus.Published}::"ArticleStatus"`);
        if (userId) {
          AND.push(
            Prisma.sql`(a."ingestion" = 'Scanned'::"ArticleIngestionStatus" OR a."userId" = ${userId})`
          );
        } else {
          AND.push(Prisma.sql`a."ingestion" = 'Scanned'::"ArticleIngestionStatus"`);
        }
      }
      if (!!excludedUserIds?.length) {
        AND.push(Prisma.sql`a."userId" != ALL(${excludedUserIds}::int[])`);
      }
      if (!!excludedIds?.length) {
        AND.push(Prisma.sql`a.id NOT IN (${Prisma.join(excludedIds, ',')})`);
      }
      if (!!excludedTagIds?.length) AND.push(articleExcludedTagsSql(excludedTagIds));
    }

    if (sessionUser) {
      if (favorites) {
        AND.push(
          Prisma.sql`EXISTS (
            SELECT 1 FROM "ArticleEngagement" ae WHERE ae."articleId" = a.id AND ae."userId" = ${sessionUser?.id} AND ae."type" = ${ArticleEngagementType.Favorite}::"ArticleEngagementType"
          )`
        );
      } else if (hidden) {
        AND.push(
          Prisma.sql`EXISTS (
            SELECT 1 FROM "ArticleEngagement" ae WHERE ae."articleId" = a.id AND ae."userId" = ${sessionUser?.id} AND ae."type" = ${ArticleEngagementType.Hide}::"ArticleEngagementType"
          )`
        );
      }
    }

    // Filter only followed users
    if (!!sessionUser && followed) {
      const followedUsers = await dbRead.user.findUnique({
        where: { id: sessionUser.id },
        select: {
          engagingUsers: {
            select: { targetUser: { select: { id: true } } },
            where: { type: 'Follow' },
          },
        },
      });
      const followedUsersIds =
        followedUsers?.engagingUsers?.map(({ targetUser }) => targetUser.id) ?? [];

      AND.push(Prisma.sql`a."userId" IN (${Prisma.join(followedUsersIds, ',')})`);
    }

    const publishedAtFilter: Prisma.Sql | undefined =
      isModerator && includeDrafts
        ? undefined
        : period !== MetricTimeframe.AllTime && periodMode !== 'stats'
        ? Prisma.sql`a."publishedAt" >= ${decreaseDate(
            new Date(),
            1,
            period.toLowerCase() as ManipulateType
          )}`
        : Prisma.sql`a."publishedAt" IS NOT NULL AND a.status = 'Published'::"ArticleStatus"`;

    if (publishedAtFilter) {
      AND.push(publishedAtFilter);
    }

    // --- Sort & keyset-pagination setup ---
    //
    // `sortExpr` resolves to a non-NULL numeric value: rank columns come from a
    // LEFT JOIN on "ArticleRank" and are NULL for articles with no ranking
    // in the current period (the common case for recently-ingested articles),
    // so we coalesce to INT_MAX so they sort last under ASC instead of
    // terminating the cursor (`nextCursor` used to become `undefined` the
    // moment a page's last row had a NULL rank → feed stopped after page 1).
    //
    // Pagination is a keyset on (sortExpr, a.id DESC). `a.id` is the
    // tiebreaker so pages are deterministic even when many articles share
    // the same sort value (e.g. the INT_MAX sentinel).
    const NULL_RANK_SENTINEL = 2147483647; // max int32 — sorts after any real rank under ASC
    const liveCounts = {
      collectedCount: `am."collectedCount"`,
      commentCount: `am."commentCount"`,
      reactionCount: `am."heartCount" + am."likeCount" + am."dislikeCount" + am."laughCount" + am."cryCount"`,
    };
    // Period rank columns are never filled (only AllTime metrics are kept), so shorter periods sort by live AllTime counts; 'stats' mode ranks by all-time counts.
    const useLiveCounts = period !== MetricTimeframe.AllTime;
    const metricSort = (col: keyof typeof liveCounts): [string, 'ASC' | 'DESC'] =>
      useLiveCounts
        ? [`COALESCE(${liveCounts[col]}, 0)`, 'DESC']
        : [`COALESCE(rank."${col}${period}Rank", ${NULL_RANK_SENTINEL})`, 'ASC'];

    let sortExpr: string;
    let sortDir: 'ASC' | 'DESC';
    let joinMetric = false;
    switch (sort) {
      case ArticleSort.MostBookmarks:
      case ArticleSort.MostCollected:
        [sortExpr, sortDir] = metricSort('collectedCount');
        joinMetric = useLiveCounts;
        break;
      case ArticleSort.MostComments:
        [sortExpr, sortDir] = metricSort('commentCount');
        joinMetric = useLiveCounts;
        break;
      case ArticleSort.MostReactions:
        [sortExpr, sortDir] = metricSort('reactionCount');
        joinMetric = useLiveCounts;
        break;
      case ArticleSort.RecentlyUpdated:
        sortExpr = `extract(epoch from a."updatedAt")`;
        sortDir = 'DESC';
        break;
      case ArticleSort.RecentlyAdded:
        sortExpr = `ci."id"`;
        sortDir = 'DESC';
        break;
      case ArticleSort.Newest:
      default:
        sortExpr = `extract(epoch from a."publishedAt")`;
        sortDir = 'DESC';
        break;
    }

    const sortExprSql = Prisma.raw(sortExpr);
    const orderBy = Prisma.sql`${sortExprSql} ${Prisma.raw(sortDir)}, a.id DESC`;

    if (cursor) {
      // Keyset predicate: include the cursor row itself — it's the lookahead
      // row from the previous page, intended to anchor this page. Tiebreaker
      // is always id DESC, so on a sortExpr tie we accept ids <= cursor.id
      // (rows with id > cursor.id were already returned on the previous page).
      const primaryOp = Prisma.raw(sortDir === 'DESC' ? '<' : '>');
      AND.push(Prisma.sql`(
        ${sortExprSql} ${primaryOp} ${cursor.v}
        OR (${sortExprSql} = ${cursor.v} AND a.id <= ${cursor.id})
      )`);
    }

    const queryFrom = Prisma.sql`
      FROM "Article" a
      LEFT JOIN "User" u ON a."userId" = u.id
      LEFT JOIN "ArticleRank" rank ON rank."articleId" = a.id
      ${
        joinMetric
          ? Prisma.sql`LEFT JOIN "ArticleMetric" am ON am."articleId" = a.id AND am.timeframe = 'AllTime'::"MetricTimeframe"`
          : Prisma.empty
      }
      ${collectionJoin}
      WHERE ${Prisma.join(AND, ' AND ')}
    `;
    const articles = await dbRead.$queryRaw<(ArticleRaw & { cursorV: number })[]>`
      SELECT
        a.id,
        a.cover,
        a."coverId" AS "storedCoverId",
        ${articleCardCoverIdSql({ userId, ...reportListedViewer })} AS "coverId",
        a.title,
        a."publishedAt",
        a."nsfwLevel",
        a."userNsfwLevel",
        a."userId",
        a."createdAt",
        a."updatedAt",
        a."unlisted",
        a."availability",
        a."userId",
        a.status,
        a."isOfficial",
        (
          SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object('tag', jsonb_build_object(
                  'id', t.id,
                  'name', t.name,
                  'isCategory', t."isCategory"
                ))
            ), '[]'::jsonb
          ) FROM "TagsOnArticle" at
            JOIN "Tag" t ON t.id = at."tagId"
            WHERE at."articleId" = a."id"
            AND "tagId" IS NOT NULL
        ) as "tags",
        jsonb_build_object(
          'id', u."id",
          'username', u."username",
          'deletedAt', u."deletedAt",
          'image', ${Prisma.raw(fallbackUserImageColumn)},
          'profilePictureId', u."profilePictureId"
        ) as "user",
        (
          SELECT
            jsonb_agg(
              jsonb_build_object(
                'data', uc.data,
                'cosmetic', jsonb_build_object(
                  'id', c.id,
                  'data', c.data,
                  'type', c.type,
                  'source', c.source,
                  'name', c.name,
                  'leaderboardId', c."leaderboardId",
                  'leaderboardPosition', c."leaderboardPosition"
                )
              )
            )
          FROM "UserCosmetic" uc
          JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
              AND "equippedAt" IS NOT NULL
          WHERE uc."userId" = a."userId" AND uc."equippedToId" IS NULL
          GROUP BY uc."userId"
        ) as "userCosmetics",
        ${sortExprSql} as "cursorV"
      ${queryFrom}
      ORDER BY ${orderBy}
      LIMIT ${take}
    `;

    let nextCursor: ArticleCursor | undefined;
    if (articles.length > limit) {
      const nextItem = articles.pop();
      if (nextItem) nextCursor = { v: Number(nextItem.cursorV), id: nextItem.id };
    }

    const profilePictures = await getServableProfilePictures(
      dbRead,
      articles.map((a) => a.user.profilePictureId).filter(isDefined)
    );

    const coverIds = articles.map((x) => x.coverId).filter(isDefined);
    const minorHiddenCoverIds = new Set<number>();
    const coverImages = (
      coverIds.length
        ? await dbRead.image.findMany({
            where: { id: { in: coverIds } },
            select: { ...imageSelect, minor: true },
          })
        : []
    )
      .filter((image) => {
        const hidden = minorMatureHidden(image, userId, isModerator);
        if (hidden) minorHiddenCoverIds.add(image.id);
        return !hidden;
      })
      .map(withoutMinorFlag);

    const articleCategories = await getCategoryTags('article');
    const [cosmetics, eventDecorations] = includeCosmetics
      ? await Promise.all([
          getCosmeticsForEntity({ ids: articles.map((x) => x.id), entity: 'Article' }),
          getEventDecorationsForEntity({
            ids: articles.map((x) => x.id),
            entity: 'Article',
            viewer: eventDecorationViewer,
          }),
        ])
      : [{}, {}];

    // Fetch article stats separately
    const articleStats = await getArticleStatsObject(articles);

    const items = articles
      .filter((a) => {
        // This take prio over mod status just so mods can see the same as users.
        if (hidePrivateArticles && a.availability === Availability.Private) return false;
        // Whatever filter is set, a private article is only listed for its owner and staff.
        return canViewArticle(a, viewer);
      })
      .map(({ tags, user, userCosmetics, cursorV, storedCoverId, ...article }) => {
        const { profilePictureId, ...u } = user;
        const profilePicture = profilePictures.find((p) => p.id === profilePictureId) ?? null;
        const cover = coverImages.find((x) => x.id === article.coverId);
        const viewable = isArticleImageViewable(cover, articleImageViewer(viewer, article.userId))
          ? cover
          : undefined;
        // Nor does its author get a cover whose block refuses them the media (`ownerMediaAllowed`).
        const coverImage =
          viewable && !asModerator && !ownerMediaAllowed(viewable) ? undefined : viewable;
        const match = articleStats[article.id];

        return {
          ...article,
          // The legacy `cover` is the stored cover's key: it goes when that cover is withheld.
          ...(((storedCoverId != null && storedCoverId !== article.coverId) ||
            (article.coverId != null && minorHiddenCoverIds.has(article.coverId)) ||
            (!!viewable && !coverImage) ||
            (!!cover && !coverImage)) && {
            cover: null,
          }),
          tags: tags.map(({ tag }) => ({
            ...tag,
            isCategory: articleCategories.some((c) => c.id === tag.id),
          })),
          stats: match
            ? {
                favoriteCount: match.favoriteCount ?? 0,
                collectedCount: match.collectedCount ?? 0,
                commentCount: match.commentCount ?? 0,
                likeCount: match.likeCount ?? 0,
                dislikeCount: match.dislikeCount ?? 0,
                heartCount: match.heartCount ?? 0,
                laughCount: match.laughCount ?? 0,
                cryCount: match.cryCount ?? 0,
                viewCount: match.viewCount ?? 0,
                tippedAmountCount: match.tippedAmountCount ?? 0,
              }
            : undefined,
          user: {
            ...u,
            profilePicture,
            cosmetics: userCosmetics,
          },
          // A moderator keeps the block reason: the feed hides a card by its cover's `blockedFor`. Anyone
          // else keeps only a reason the owner can act on (`ownerVisibleBlockedFor`).
          coverImage: coverImage
            ? imageForViewer(
                {
                  ...coverImage,
                  // Lift the cover image nsfwLevel to the article's aggregate so card-level NSFW filtering (ImageGuard blur, browsingLevel mask) reflects content images or userNsfwLevel that may have raised the rating above the cover's own level.
                  nsfwLevel: Math.max(article.nsfwLevel ?? 0, coverImage.nsfwLevel ?? 0),
                  meta: coverImage.meta as ImageMetaProps,
                  metadata: coverImage.metadata as ImageMetadata,
                  tags: coverImage?.tags.flatMap((x) => x.tag.id),
                },
                asModerator === true
              )
            : undefined,
          cosmetic: cosmetics[article.id] ?? null,
          eventDecoration: eventDecorations[article.id] ?? null,
        };
      });

    return {
      nextCursor,
      items: items as Array<
        Omit<(typeof items)[number], 'cosmetic' | 'eventDecoration'> & {
          cosmetic?: ContentDecorationCosmetic | null;
          eventDecoration?: EventDecorationCosmetic | null;
        }
      >,
    };
  } catch (error) {
    throw throwDbError(error);
  }
};

type CivitaiNewsItemRaw = {
  id: number;
  collection: string;
  coverId?: number;
  title: string;
  content: string;
  publishedAt: Date;
  userId: number;
  featured: boolean;
  summary?: string;
};
export type CivitaiNewsItem = AsyncReturnType<typeof getCivitaiNews>['articles'][number];
export const getCivitaiNews = async () => {
  const articlesRaw = await dbRead.$queryRaw<CivitaiNewsItemRaw[]>`
    SELECT
      c.name as "collection",
      a.id,
      ${articleCardCoverIdSql({ seesReportListed: false })} AS "coverId",
      title,
      content,
      "publishedAt",
      a."userId",
      COALESCE(a.metadata->>'featured' = 'true', false) AS featured,
      a.metadata->>'summary' AS summary
    FROM "Article" a
    JOIN "CollectionItem" ci ON ci."articleId" = a.id
    JOIN "Collection" c ON c.id = ci."collectionId"
    WHERE c.name IN ('Newsroom', 'Updates') AND c."userId" = -1 AND a."createdAt" > now() - '1 year'::interval
      AND a."publishedAt" IS NOT NULL AND a.status = 'Published'::"ArticleStatus"
      AND a."ingestion" = 'Scanned'::"ArticleIngestionStatus"
      AND a.availability != 'Private'
      AND (a."nsfwLevel" & ${publicBrowsingLevelsFlag}) != 0
    ORDER BY a."createdAt" DESC
    LIMIT 10
  `;
  const userIds = new Set(articlesRaw.map((x) => x.userId));
  const users = await dbRead.user.findMany({
    where: { id: { in: [...userIds] } },
    select: userWithCosmeticsSelect,
  });

  const coverIds = articlesRaw.map((x) => x.coverId).filter(isDefined);
  const coverImages = (
    coverIds.length
      ? await dbRead.image.findMany({
          where: { id: { in: coverIds } },
          select: { ...imageSelect, minor: true },
        })
      : []
  )
    .filter((image) => !minorMatureHidden(image))
    .map(withoutMinorFlag);

  const articles = articlesRaw.map((article) => {
    const user = users.find((x) => x.id === article.userId);
    const cover = coverImages.find((x) => x.id === article.coverId);
    // A public page with no viewer: no owner exception.
    const coverImage = isArticleImageViewable(cover, 'other') ? cover : undefined;
    return {
      ...article,
      user: user ?? null,
      summary:
        article.summary ?? truncate(removeTags(removeSpoilers(article.content)), { length: 200 }),
      coverImage: coverImage
        ? imageForViewer({ ...coverImage, tags: coverImage?.tags.flatMap((x) => x.tag.id) }, false)
        : undefined,
      type: article.collection === 'Newsroom' ? 'news' : 'updates',
    };
  });

  const pressMentions = await dbRead.pressMention.findMany({
    orderBy: { publishedAt: 'desc' },
    where: { publishedAt: { lte: new Date() } },
  });

  return { articles, pressMentions };
};

/**
 * Ingestion state of an article that is published for everyone, or null if it is not published at
 * all. Callers apply their own policy to it — the two that exist disagree, deliberately.
 *
 * `getArticleById` additionally requires `ingestion = Scanned` for non-owners, so a published
 * article throws NOT_FOUND to the public until its images finish scanning. An edit to a live
 * article re-enters that window (upsert sets `Rescan`), so it is not publish-only.
 *
 * SSR asks "could this ever render?" and holds its 200 for anything that might still resolve,
 * because a 404 on an indexed URL is not a state to enter transiently. The viewer-facing
 * procedure asks the narrower "is it resolving right now?" — `Error` may recover on a retry but
 * has no bounded wait to promise a reader, and `Blocked` never resolves.
 */
export const getPublishedArticleIngestion = async (
  id: number
): Promise<ArticleIngestionStatus | null> => {
  const db = await getDbWithoutLag('article', id);
  const article = await db.article.findFirst({
    where: { id, publishedAt: { not: null }, status: ArticleStatus.Published },
    select: { ingestion: true },
  });

  return article?.ingestion ?? null;
};

/** Is the article inside the transient scan window that hides it from non-owners? */
export const isArticleProcessing = async ({ id }: GetByIdInput) => {
  const ingestion = await getPublishedArticleIngestion(id);
  return (
    ingestion === ArticleIngestionStatus.Pending || ingestion === ArticleIngestionStatus.Rescan
  );
};

export type ArticleGetById = AsyncReturnType<typeof getArticleById>;

/**
 * Whether a cover or banner its model withholds is hidden from this non-moderator viewer: only the
 * article's owner who uploaded it may see it. Read and save share this so a save keeps exactly what
 * the edit form could not show.
 */
function modelHidesArticleImage(
  image: { id: number; userId: number },
  withheld: Set<number>,
  viewerId: number | undefined,
  articleUserId: number
) {
  return withheld.has(image.id) && !(viewerId === articleUserId && image.userId === articleUserId);
}

export const getArticleById = async ({
  id,
  userId,
  isModerator,
  reportListedViewer = { seesReportListed: false },
  edit = false,
}: GetByIdInput & {
  edit?: boolean;
  userId?: number;
  isModerator?: boolean;
  reportListedViewer?: Omit<ReportListedViewer, 'userId'>;
}) => {
  try {
    const db = await getDbWithoutLag('article', id);
    const article = await db.article.findFirst({
      where: { id, ...articleReadableWhere({ id: userId, isModerator }) },
      // Include `moderatorNsfwLevel` here (not in the shared select) so the
      // edit form can render the override banner / picker. The public article
      // read payload is served by `getArticles`, not this function, so the
      // field doesn't flow into external webhook / search-index payloads.
      select: {
        ...articleDetailSelect,
        coverImage: { select: { ...imageSelect, minor: true } },
        // Page-only: kept out of the shared select so the webhook and search payloads are unchanged.
        bannerImage: { select: { ...imageSelect, minor: true } },
        moderatorNsfwLevel: true,
        scheduledAt: true,
        reactions: viewerReactionsSelect(userId),
      },
    });

    if (!article || !canViewArticle(article, { id: userId, isModerator }))
      throw throwNotFoundError(`No article with id ${id}`);
    const blockedBy = await getUsersBlockingViewer({ id: userId, isModerator });
    if (blockedBy.has(article.userId)) throw throwNotFoundError(`No article with id ${id}`);

    // Fetch connected images with ingestion status, and what the body needs to guard each by level.
    const imageConnections = await dbRead.imageConnection.findMany({
      where: { entityId: id, entityType: ImageConnectionType.Article, ...connectionImageExists },
      include: {
        image: { select: { ...articleContentImageSelect, blockedFor: true, minor: true } },
      },
    });

    const articleCategories = await getCategoryTags('article');
    const attachments: Awaited<ReturnType<typeof getFilesByEntity>> = await getFilesByEntity({
      id,
      type: 'Article',
    });

    // On the article's own page and edit form a moderator gets its restricted cover and banner, as its
    // owner does; card and feed covers still withhold them from moderators.
    const viewer = isModerator ? 'owner' : articleImageViewer({ id: userId }, article.userId);
    // A cover or banner its model withholds is shown only to moderators, and to the article's
    // owner when they uploaded it. Any image listed on a CsamReport follows `reportListedViewer`.
    // The edit form learns of a cover or banner it may not see from the `...Withheld` flags, and a
    // save that leaves it out keeps it (upsertArticle).
    const ownImageIds = [article.coverImage?.id, article.bannerImage?.id].filter(isDefined);
    const bodyImages = imageConnections.map((conn) => conn.image);
    const { withheldByModel, listedHidden } = await getArticleImageHolds({
      coverIds: ownImageIds,
      bodyIds: bodyImages.map((image) => image.id),
      viewer: { userId, ...reportListedViewer },
      skipModel: isModerator,
    });
    const hiddenByModel = (image: { id: number; userId: number } | null) =>
      !!image &&
      (listedHidden.has(image.id) ||
        modelHidesArticleImage(image, withheldByModel, userId, article.userId));
    // A cover or banner whose block refuses its owner the media (`ownerMediaAllowed`) is withheld
    // from them as one its model holds is; the block notice is `getArticleScanStatus`'s.
    const ownerRefused = (image: Parameters<typeof ownerMediaAllowed>[0] | null) =>
      !!image && !isModerator && !ownerMediaAllowed(image);
    const coverHidden = hiddenByModel(article.coverImage) || ownerRefused(article.coverImage);
    const bannerHidden = hiddenByModel(article.bannerImage) || ownerRefused(article.bannerImage);
    const coverWithheld = coverHidden || minorMatureHidden(article.coverImage, userId, isModerator);
    const coverImage = viewableArticleImage(
      coverWithheld ? null : article.coverImage,
      viewer,
      !!isModerator
    );
    const bannerImage = viewableArticleImage(
      bannerHidden || minorMatureHidden(article.bannerImage, userId, isModerator)
        ? null
        : article.bannerImage,
      viewer,
      !!isModerator
    );
    // For the owner's edit form only: anyone else learns nothing about an image they cannot see.
    const isOwner = userId !== undefined && userId === article.userId;
    const coverImageWithheld = isOwner && coverHidden;
    const bannerImageWithheld = isOwner && bannerHidden;

    // Report-listed media, and media nobody but its owner and moderators may get, leave the body;
    // csam-held media, and media whose block refuses its owner (`ownerMediaAllowed`), leave it for
    // the owner too.
    const keptImages = bodyImages.filter(
      (image) =>
        !listedHidden.has(image.id) &&
        (isModerator ||
          (userId === article.userId
            ? !withheldFromAuthor(image)
            : isServableBodyImage(image) && image.userId === article.userId))
    );
    // On the edit form a listed body image, and one withheld from its author, is placeholdered, not
    // dropped, so a save keeps it; it stays withheld so the strip below catches any other spelling
    // of it.
    const placeholderedUrls = bodyImages
      .filter(
        (image) =>
          listedHidden.has(image.id) || (isOwner && !isModerator && withheldFromAuthor(image))
      )
      .map((image) => image.url);
    const placeholdered = edit && (isOwner || !!isModerator) ? placeholderedUrls : [];
    const withheld = bodyImages
      .filter((image) => !keptImages.includes(image))
      .map((image) => image.url);
    const contentImages = keptImages.map((image) => {
      const { blockedFor: _blockedFor, ...viewed } = imageForViewer(image, !!isModerator);
      return withoutMinorFlag(viewed);
    });
    let moderatorContentImages: { id: number; url: string | null; ingestion: string }[] | undefined;
    if (isModerator) {
      const reportListed = await getReportListedHiddenImageIds(
        bodyImages.map((image) => image.id),
        SIGNED_OUT_REPORT_LISTED
      );
      moderatorContentImages = bodyImages
        // Without the csamReports grant a report-listed image is not shown at all, id included.
        .filter((image) => reportListedViewer.seesReportListed || !reportListed.has(image.id))
        .map((image) => {
          const csamMarked =
            isCsamHeldBodyImage(image) ||
            blockedForNamesCsam(image.blockedFor) ||
            reportListed.has(image.id);
          return { id: image.id, url: csamMarked ? null : image.url, ingestion: image.ingestion };
        });
    }
    const nonOwner = !isModerator && userId !== article.userId;
    const rowUrls =
      nonOwner && article.content
        ? await getBodyUrlsWithRows(
            [article.content],
            bodyImages.map((image) => image.url),
            dbRead
          )
        : undefined;
    const body =
      placeholdered.length && article.content
        ? withheldMediaPlaceholders(article.content, new Set(placeholdered))
        : article.content;
    const content = !body
      ? body
      : nonOwner
      ? readerArticleBody(body, bodyImages, listedHidden, {
          rowUrls,
          ownerId: article.userId,
        }).content
      : removeBodyMedia(body, {
          withheld,
          // The owner's edit form keeps site media the article has no link to, so a save keeps an
          // upload not yet linked.
          keepSiteMedia:
            edit && isOwner ? undefined : new Set(bodyImages.map((image) => image.url)),
        });
    // `content` is always sanitized HTML — the editor only ever emits `editor.getHTML()`.
    // Never parse it as JSON: sanitize-html passes a JSON body through untouched, so that
    // branch let any author store a doc with node types the renderer has no schema entry for
    // (blank page for every reader) or malformed JSON (500 → NotFound for everyone, owner
    // included). `generateJSON` is total over arbitrary text.
    let contentJson: MixedObject | undefined;
    if (content) {
      contentJson = articleContentJson(content);
    }

    return {
      ...article,
      // The legacy `cover` is the same image's key.
      ...((coverWithheld || (!!article.coverImage && !coverImage)) && {
        cover: null,
      }),
      nsfwLevel: article.nsfwLevel as NsfwLevel,
      attachments,
      tags: article.tags.map(({ tag }) => ({
        ...tag,
        isCategory: articleCategories.some((c) => c.id === tag.id),
      })),
      coverImage,
      bannerImage,
      coverImageWithheld,
      bannerImageWithheld,
      content,
      contentJson,
      contentImages,
      moderatorContentImages,
      metadata: (article.metadata as ArticleMetadata) ?? null,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

type ArticleImageRow = Prisma.ImageGetPayload<{ select: typeof imageSelect }>;

type ArticleImageViewer = 'owner' | 'moderator' | 'other';

const articleImageViewer = (
  viewer: { id?: number; isModerator?: boolean } | undefined,
  articleUserId: number | null
): ArticleImageViewer =>
  viewer?.id === articleUserId ? 'owner' : viewer?.isModerator ? 'moderator' : 'other';

/** On cards and feeds a moderator gets no exception for a restricted image; anyone else per `servableArticleImage`. */
function isArticleImageViewable<
  T extends Pick<
    ArticleImageRow,
    'ingestion' | 'needsReview' | 'nsfwLevel' | 'modelRestricted' | 'blockedFor'
  >
>(image: T | null | undefined, viewer: ArticleImageViewer): image is T {
  if (!image) return false;
  if (viewer === 'owner') return true;
  if (viewer === 'moderator') return !isRestrictedImage(image);
  return servableArticleImage(image) !== null;
}

function viewableArticleImage(
  image: (ArticleImageRow & { minor?: boolean | null }) | null | undefined,
  viewer: ArticleImageViewer,
  /** The article page's review badges (cover and banner) moderate from the raw state. */
  asModerator: boolean
) {
  if (!isArticleImageViewable(image, viewer)) return undefined;
  const { minor, ...row } = image;
  return imageForViewer(
    {
      ...row,
      nsfwLevel: image.nsfwLevel as NsfwLevel,
      meta: image.meta as ImageMetaProps,
      metadata: image.metadata as ImageMetadata,
      tags: image.tags.flatMap((x) => x.tag.id),
    },
    asModerator
  );
}

const ARTICLE_VIOLATION_STATUS_LOCKED_MESSAGE =
  'This article was unpublished for violating Terms of Service and its status cannot be changed. Please contact support if you believe this was in error.';

/**
 * A save answers with the body only as the caller sent it, and with none when it sent none: the
 * stored body can hold images the saver may not see.
 */
function articleSaveAnswer<T extends { content: string | null }>(
  saved: T,
  sentContent: string | undefined
): Omit<T, 'content'> & { content?: string } {
  const { content: _stored, ...rest } = saved;
  return sentContent === undefined ? rest : { ...rest, content: sentContent };
}

export const upsertArticle = async ({
  id,
  userId,
  tags: inputTags,
  attachments,
  coverImage,
  bannerImage,
  isModerator,
  scanContent,
  scheduledAt,
  reportListedViewer = { seesReportListed: false },
  editForm = false,
  ...data
}: UpsertArticleInput & {
  userId: number;
  isModerator?: boolean;
  reportListedViewer?: Omit<ReportListedViewer, 'userId'>;
  metadata?: ArticleMetadata;
  scanContent?: boolean;
}) => {
  // Set only while the guarded draft write below is in flight, so its P2025 is told apart.
  let writingNeverPublishedDraft = false;
  let writingWithoutViolationStatus = false;
  try {
    const officialTag = await getOfficialArticleTag();
    const tags = withoutOfficialArticleTag(inputTags, officialTag);
    await throwOnBlockedUserContent(
      [data.title, data.content, ...(await newTagNames(tags?.map((tag) => tag.name)))],
      { isModerator, surface: 'article', entityType: 'Article', entityId: id, userId }
    );

    // For updates, fetch article early so we can enforce its stored locks and check cover
    // image ownership and NSFW level
    let article: {
      id: number;
      title: string;
      cover: string | null;
      coverId: number | null;
      bannerId: number | null;
      userId: number;
      publishedAt: Date | null;
      status: string;
      nsfwLevel: number;
      userNsfwLevel: number;
      moderatorNsfwLevel: number | null;
      lockedProperties: string[];
      metadata: Prisma.JsonValue;
      content: string | null;
      scheduledAt: Date | null;
    } | null = null;
    if (id) {
      article = await dbWrite.article.findUnique({
        where: { id },
        select: {
          id: true,
          title: true,
          cover: true,
          coverId: true,
          bannerId: true,
          userId: true,
          publishedAt: true,
          status: true,
          nsfwLevel: true,
          userNsfwLevel: true,
          moderatorNsfwLevel: true,
          lockedProperties: true,
          metadata: true,
          content: true,
          scheduledAt: true,
        },
      });
      if (!article) throw throwNotFoundError();
      const isOwner = article.userId === userId || isModerator;
      if (!isOwner) throw throwAuthorizationError('You cannot perform this action');
    }

    const sentContent = data.content;
    if (data.content === undefined) {
      if (!article?.content) throw throwBadRequestError('An article needs a body');
      data.content = article.content;
    }
    // A listed body image the saver may not see, and one withheld from the author saving their own
    // article (`withheldFromAuthor`), goes back in: in place for an edit-form placeholder, which only
    // the edit form may delete, else at the end of the body.
    const sent = data.content;
    if (
      sent.includes(WITHHELD_MEDIA_TYPE) ||
      sent.includes(WITHHELD_HREF_ATTRIBUTE) ||
      (article?.content && sent !== article.content)
    ) {
      const connected = article ? await connectedArticleImages(article.id) : [];
      const hidden = await getReportListedHiddenImageIds(
        connected.map((c) => c.image.id),
        { userId, ...reportListedViewer },
        dbWrite
      );
      const authorSaves = !isModerator && article?.userId === userId;
      const hiddenUrls = new Set(
        connected
          .filter((c) => hidden.has(c.image.id) || (authorSaves && withheldFromAuthor(c.image)))
          .map((c) => c.image.url)
      );
      const restored = restoreWithheldMedia(sent, article?.content, hiddenUrls);
      const withheldKept = editForm
        ? restored
        : keepWithheldMedia(restored, article?.content, hiddenUrls);
      // Anyone but the owner was not shown the site media the article has no link to
      // (`getArticleById`), so their save puts back what that same rule withholds.
      let kept = withheldKept;
      if (article?.content && article.userId !== userId) {
        const shown = siteMediumKept(new Set(connected.map((c) => c.image.url)));
        kept = appendStoredMedia(withheldKept, article.content, (src, tag) => !shown(tag, src));
      }
      // What was put back skipped the input sanitizer, so the whole body goes through it again.
      // The same options as `articleContentSchema`, so a re-sanitize keeps what the input allowed.
      data.content =
        kept === sent ? sent : sanitizeHtml(kept, { allowBlurbs: true, allowTables: true });
    }

    if (data.content) {
      await assertArticleContentUrlsUsable({
        articleId: article?.id,
        content: data.content,
        storedContent: article?.content,
        userId,
        ownerId: article?.userId ?? userId,
      });
    }

    enforceLockedProperties({
      data,
      storedLockedProperties: article?.lockedProperties,
      isModerator,
    });

    // Scheduling stays a plain Draft (publishedAt NULL). Publishing now, or an explicit null, clears
    // the schedule.
    const scheduling = !!scheduledAt;
    let scheduledAtWrite: Date | null | undefined;
    if (scheduledAt) {
      const scheduleError = getArticleScheduleError(article, scheduledAt, new Date());
      if (scheduleError) throw throwBadRequestError(scheduleError);
      data.status = ArticleStatus.Draft;
      scheduledAtWrite = scheduledAt;
    } else if (
      scheduledAt === null ||
      data.status === ArticleStatus.Published ||
      data.status === ArticleStatus.Processing
    ) {
      scheduledAtWrite = null;
    }
    if (!isModerator) {
      // moderatorNsfwLevel is a mod-only field. Silently strip it from
      // non-moderator payloads rather than throwing: the form never exposes
      // this control to owners, so a client sending it indicates either a
      // stale client or an attempt to forge the override — either way, drop.
      delete data.moderatorNsfwLevel;
    }

    // Re-expanded from the owner's rows rather than trusted from the client, and before
    // the write so what is stored is what the blurb actually says. Keyed on the OWNER,
    // not the actor: a moderator saving someone else's article resolves none of their
    // blurbs and would strip every span.
    const restrictToBlurbIds =
      article && article.userId !== userId
        ? () => getReferencedBlurbIds({ entityType: 'Article', entityId: article.id })
        : undefined;
    const expansion = await expandBlurbs({
      userId: article?.userId ?? userId,
      html: data.content,
      restrictToBlurbIds,
    });
    data.content = expansion.html;
    const body = expansion.html;

    // The guard at the top of this function saw the CLIENT's html. Blurb bodies were
    // spliced in above, so the string about to be written is one it never checked.
    await throwOnBlockedUserContent(data.content, {
      isModerator,
      surface: 'article',
      entityType: 'Article',
      entityId: article?.id ?? id,
      userId: article?.userId ?? userId,
    });
    await assertNoShopArtworkInContent(data.content, article?.content);

    // TODO make coverImage required here and in db
    // create image entity to be attached to article
    // Stays `undefined` when there is no cover — Prisma reads that as "don't write this
    // column". (It was previously seeded from `coverImage?.id`, which is dead: the only branch
    // in which that could be non-undefined is the one that immediately overwrites it.)
    // undefined leaves the column alone, null clears it.
    let coverId: number | null | undefined = coverImage === null ? null : undefined;
    if (coverImage) {
      // `id` present -> the ownership rule below runs, unchanged. `id` absent -> reuse an
      // existing row for this url, else verify the object is still in the uploads bucket
      // before minting a row (a stale client draft can replay a key whose object is gone).
      coverId = await resolveCoverImageId({
        coverImage,
        userId,
        currentCoverId: article?.coverId,
        assertOwnership: async (imageId) => {
          // Skip ownership check when the cover image hasn't changed (e.g. mod-uploaded covers)
          const isExistingCover = article != null && imageId === article.coverId;
          if (!isExistingCover) {
            const isImgOwner = await isImageOwner({ userId, isModerator, imageId });
            if (!isImgOwner) {
              throw throwAuthorizationError('Invalid cover image');
            }
          }
        },
      });
    }

    // undefined leaves the column alone, null clears it.
    let bannerId: number | null | undefined = bannerImage === null ? null : undefined;
    if (bannerImage) {
      bannerId = await resolveCoverImageId({
        coverImage: bannerImage,
        userId,
        currentCoverId: article?.bannerId,
        assertOwnership: async (imageId) => {
          if (article != null && imageId === article.bannerId) return;
          const isImgOwner = await isImageOwner({ userId, isModerator, imageId });
          if (!isImgOwner) throw throwAuthorizationError('Invalid banner image');
        },
      });
    }

    // A save that leaves out a cover or banner its model, the report-listed rule or its block
    // (`ownerMediaAllowed`) hides from this editor keeps it: the edit form never had it to send back
    // (getArticleById).
    if (article) {
      const stored = [
        coverId === null ? article.coverId : null,
        bannerId === null ? article.bannerId : null,
      ].filter(isDefined);
      if (stored.length) {
        const { withheldByModel: withheld, listedHidden } = await getArticleImageHolds({
          coverIds: stored,
          viewer: { userId, ...reportListedViewer },
          skipModel: isModerator,
          db: dbWrite,
        });
        const owners = withheld.size
          ? await dbWrite.image.findMany({
              where: { id: { in: [...withheld] } },
              select: { id: true, userId: true },
            })
          : [];
        const hiddenIds = new Set([
          ...listedHidden,
          ...owners
            .filter((image) => modelHidesArticleImage(image, withheld, userId, article.userId))
            .map((image) => image.id),
        ]);
        if (!isModerator)
          // primary: it decides what this save keeps, beside the holds read above.
          for (const image of await dbWrite.image.findMany({
            where: { id: { in: stored } },
            select: { id: true, ingestion: true, blockedFor: true },
          }))
            if (!ownerMediaAllowed(image)) hiddenIds.add(image.id);
        if (coverId === null && article.coverId && hiddenIds.has(article.coverId))
          coverId = undefined;
        if (bannerId === null && article.bannerId && hiddenIds.has(article.bannerId))
          bannerId = undefined;
      }
    }

    if (!id) {
      // Set publishedAt based on status
      // - Published: Set to now (appears at top of feed)
      // - Processing: Don't set yet (will be set when scan completes)
      // - Draft/Other: Don't set
      let publishedAt: Date | null | undefined = undefined;
      if (data.status === ArticleStatus.Published) {
        publishedAt = new Date();
      } else if (data.status === ArticleStatus.Processing) {
        publishedAt = null;
      }

      const result = await dbWrite.$transaction(async (tx) => {
        const article = await tx.article.create({
          data: {
            ...data,
            content: body,
            publishedAt,
            scheduledAt: scheduledAtWrite,
            coverId,
            bannerId,
            userId,
            tags: tags
              ? {
                  create: tags.map((tag) => {
                    const name = tag.name.toLowerCase().trim();
                    return {
                      tag: {
                        connectOrCreate: {
                          where: { name },
                          create: { name, target: [TagTarget.Article] },
                        },
                      },
                    };
                  }),
                }
              : undefined,
          },
        });
        if (article.isOfficial && officialTag)
          await writeOfficialArticleTag({
            articleId: article.id,
            tagId: officialTag.id,
            isOfficial: true,
            db: tx,
          });

        if (attachments) {
          assertOwnUploadUrls(
            attachments.map((x) => x.url),
            userId,
            'Article'
          );
          await tx.file.createMany({
            data: attachments.map((attachment) => ({
              ...attachment,
              entityId: article.id,
              entityType: 'Article',
            })),
          });
        }

        if (expansion.evaluated)
          await reconcileBlurbReferences({
            entityType: 'Article',
            entityId: article.id,
            uses: expansion.uses,
            tx,
          });

        return article;
      });

      // Count-cache refresh hits Redis — run after commit, off the txn budget.
      await userArticleCountCache.refresh(result.userId);

      await preventReplicationLag('article', result.id);
      await preventReplicationLag('userArticles', userId);

      // Link content images for new article (creates Image entities and ImageConnections)
      if (result.content && scanContent) {
        const addedUrls = addedContentUrls(result.content);
        try {
          await linkArticleContentImages({
            articleId: result.id,
            content: result.content,
            userId,
            ownerId: result.userId,
            addedUrls,
            coverId: result.coverId,
            bannerId: result.bannerId,
          });

          // Mark scan as requested after successfully linking images
          await dbWrite.article.update({
            where: { id: result.id },
            data: { scanRequestedAt: new Date(), ingestion: ArticleIngestionStatus.Pending },
          });
        } catch (e) {
          // Non-blocking: continue even if image linking fails, but log the error
          const error = e as Error;
          await keepOffPublicAfterLinkFailure({
            articleId: result.id,
            content: result.content,
            userId,
            ownerId: result.userId,
            addedUrls,
            ingestion: ArticleIngestionStatus.Pending,
          });
          logToAxiom({
            type: 'error',
            name: 'article-image-linking',
            message: error.message,
            cause: error.cause,
            stack: error.stack,
            articleId: result.id,
          });
        }
      }

      // Submit for text moderation (non-blocking, fire-and-forget)
      if (result.content && isPublicArticle(result)) {
        const textForModeration = articleModerationText(data.title, result.content);
        submitTextModerationOrScan({
          entityType: 'Article',
          entityId: result.id,
          xguard: () =>
            submitTextModeration({
              entityType: 'Article',
              entityId: result.id,
              content: textForModeration,
              labels: ['nsfw'],
              recordForReview: true,
              rearmRetries: true,
            }),
        }).catch((e) => {
          logToAxiom({
            type: 'error',
            name: 'article-text-moderation',
            message: (e as Error).message,
            articleId: result.id,
          });
        });
      }

      return articleSaveAnswer(result, sentContent);
    }

    // article is guaranteed non-null here since the `if (id)` block above fetches it
    if (!article) throw throwNotFoundError();

    // userNsfwLevel is the user's preference and is preserved verbatim. The
    // effective article.nsfwLevel is derived by updateArticleNsfwLevels as
    // GREATEST(userNsfwLevel, cover, content images, moderation floor), so
    // writing a lower userNsfwLevel cannot leak content past filters — the
    // higher signals keep nsfwLevel raised. When those signals later drop
    // (images removed, moderation unactioned), nsfwLevel falls back to the
    // user's original choice instead of being permanently anchored by a
    // prior clamp.

    if (
      !isModerator &&
      article.status === ArticleStatus.UnpublishedViolation &&
      data.status &&
      data.status !== article.status
    ) {
      throw throwBadRequestError(ARTICLE_VIOLATION_STATUS_LOCKED_MESSAGE);
    }

    // SECURITY: Validate image scan status before allowing publish
    // Prevent publishing articles with blocked or failed images
    // Note: Pending images are allowed - article will remain in Processing status until scan completes
    // Scheduling is a publish decided now, so it is refused on the same images.
    if (!isModerator && (data.status === ArticleStatus.Published || scheduling) && scanContent) {
      const scanStatus = await getArticleScanStatus({ id });
      const hasProblematicImages = scanStatus.blocked > 0 || scanStatus.error > 0;

      if (hasProblematicImages) {
        const errorParts: string[] = [];
        if (scanStatus.blocked > 0) {
          errorParts.push(`${scanStatus.blocked} image(s) blocked (policy violation)`);
        }
        if (scanStatus.error > 0) {
          errorParts.push(`${scanStatus.error} image(s) failed to scan`);
        }

        throw throwBadRequestError(
          `Cannot publish article: ${errorParts.join(', ')}. Please remove or replace these images.`
        );
      }
    }

    // moderatorNsfwLevel is the mod override layer that takes precedence over
    // the GREATEST derivation (see updateArticleNsfwLevels). We still need to
    // know when the override changed so the locked-properties set below can
    // pin/unpin userNsfwLevel accordingly — the recompute itself happens
    // unconditionally via updateArticleImageScanStatus post-commit.
    const moderatorOverrideChanged =
      !!isModerator &&
      data.moderatorNsfwLevel !== undefined &&
      data.moderatorNsfwLevel !== article.moderatorNsfwLevel;

    // When a mod sets an override, lock the user's picker so a subsequent
    // owner save can't quietly drift userNsfwLevel underneath it. When the
    // mod clears the override (sets back to null) we unlock the picker and
    // the article returns to auto-derivation on the next recompute. Lock/unlock
    // fires only when the override VALUE changes; the basis snapshot below has
    // its own (broader) trigger.
    let moderatorNsfwLevelBasis: number | null | undefined = undefined;
    if (moderatorOverrideChanged) {
      const lockedSet = new Set<string>(data.lockedProperties ?? article.lockedProperties ?? []);
      if (data.moderatorNsfwLevel != null) lockedSet.add('userNsfwLevel');
      else lockedSet.delete('userNsfwLevel');
      data.lockedProperties = Array.from(lockedSet);
    }
    // (Re)snapshot `moderatorNsfwLevelBasis` — the content-derived level at
    // override time — so the auto-approve gate (#6) can later distinguish a
    // genuine content drop from an override deliberately set above the images
    // (which must not be auto-cleared by an owner dispute). Re-stamp on every
    // moderator assertion of a non-null override (even an unchanged re-affirm),
    // clear it when the override is cleared, and leave it untouched when the
    // field is omitted. NOTE: derived is computed against the CURRENTLY-COMMITTED
    // content — if this same save also changes images, those rescan post-commit,
    // so the basis reflects pre-save content (safe: gate #3 blocks auto-approve
    // until the rescan settles). See shouldRestampOverrideBasis for why
    // aggressive re-stamping is safe.
    if (!!isModerator && data.moderatorNsfwLevel === null) {
      moderatorNsfwLevelBasis = null;
    } else if (
      shouldRestampOverrideBasis({
        isModerator: !!isModerator,
        payloadOverride: data.moderatorNsfwLevel,
        currentOverride: article.moderatorNsfwLevel,
      })
    ) {
      moderatorNsfwLevelBasis = (await computeArticleDerivedNsfwLevel(id as number)) ?? 0;
    }

    const republishing =
      (article.status === ArticleStatus.Unpublished && data.status === ArticleStatus.Published) ||
      !!article.publishedAt;

    const prevMetadata = article.metadata as ArticleMetadata | null;

    // Set publishedAt based on status
    // - Published: Set to now for new articles, preserve for republishing
    // - Processing: Preserve existing publishedAt if article was already published (re-scan scenario)
    // - Unpublished: Preserve publishedAt so republish keeps original date
    // - Draft: Preserve publishedAt — once an article has gone public,
    //   demoting it back to Draft must not erase the original publish date.
    //   Otherwise the next republish satisfies `republishing = !!article.publishedAt === false`
    //   and gets a fresh `new Date()`, surfacing old content at the top of
    //   the Newest feed. Only legitimately never-published rows keep
    //   publishedAt = null (it was already null on read; `article.publishedAt`
    //   passes that through unchanged).
    let publishedAt: Date | null | undefined = undefined;
    if (data.status === ArticleStatus.Published) {
      publishedAt = republishing ? article.publishedAt : new Date();
    } else if (data.status === ArticleStatus.Processing) {
      // Preserve original publishedAt if article was already published (re-scanning scenario)
      // Otherwise set to null for new articles
      publishedAt = article.publishedAt || null;
    } else if (data.status === ArticleStatus.Unpublished) {
      // Preserve publishedAt when unpublishing so republish keeps original date
      publishedAt = article.publishedAt;
    } else if (data.status === ArticleStatus.Draft) {
      publishedAt = article.publishedAt;
    }

    // Guarded: the job may have taken this draft live since the read, and an unguarded write would
    // revert it to Draft and re-fire the go-live side effects on the next publish.
    writingNeverPublishedDraft = article.status === ArticleStatus.Draft && !article.publishedAt;
    // A removal landing between the read and this write must not be overwritten by the owner.
    writingWithoutViolationStatus =
      !writingNeverPublishedDraft &&
      !isModerator &&
      article.status !== ArticleStatus.UnpublishedViolation;
    const updateWhere: Prisma.ArticleWhereUniqueInput = writingNeverPublishedDraft
      ? { id, status: ArticleStatus.Draft, publishedAt: null }
      : writingWithoutViolationStatus
      ? { id, status: { not: ArticleStatus.UnpublishedViolation } }
      : { id };
    let sharedTextChanged = false;
    const result = await dbWrite.$transaction(async (tx) => {
      // A shared draft leaves Scanned in the same write that changes its text. Under the lock, so
      // neither a link being created nor a concurrent save can slip between the read and the write.
      await lockAccessTokens(tx, id as number);
      const stored = await tx.article.findUnique({
        where: { id: id as number },
        select: { title: true, content: true, metadata: true, ingestion: true },
      });
      const storedMetadata = (stored?.metadata as ArticleMetadata | null) ?? prevMetadata;
      const textChanged =
        (data.title !== undefined && data.title !== stored?.title) ||
        (data.content !== undefined && data.content !== stored?.content);
      const sharedSave =
        textChanged &&
        (await isSharedArticle(
          id as number,
          (data.status as ArticleStatus | undefined) ?? (article.status as ArticleStatus),
          tx
        ));
      if (sharedSave) await resetSharedArticleTextCheck(tx, id as number);
      sharedTextChanged = sharedSave;
      // A live or scheduled article leaves Scanned with its new text too, so no failure before the
      // recompute can leave that text counted on an older verdict.
      const publicSave =
        textChanged &&
        isPublicArticle({
          status: ((data.status as ArticleStatus | undefined) ?? article.status) as ArticleStatus,
          scheduledAt: scheduledAtWrite === undefined ? article.scheduledAt : scheduledAtWrite,
        });
      const updated = await tx.article.update({
        where: updateWhere,
        data: {
          ...data,
          ...(sharedSave || publicSave ? { ingestion: ArticleIngestionStatus.Rescan } : {}),
          ...(moderatorNsfwLevelBasis !== undefined ? { moderatorNsfwLevelBasis } : {}),
          // The locked read: a block may have written its own keys since the first read.
          metadata: savedArticleMetadata({
            stored: storedMetadata,
            sent: data.metadata,
            ingestion: stored?.ingestion,
            now: Date.now(),
          }),
          publishedAt,
          scheduledAt: scheduledAtWrite,
          coverId,
          bannerId,
          tags: tags
            ? {
                deleteMany: {
                  tagId: {
                    notIn: tags.filter(isTag).map((x) => x.id),
                  },
                },
                connectOrCreate: tags.filter(isTag).map((tag) => ({
                  where: { tagId_articleId: { tagId: tag.id, articleId: id as number } },
                  create: { tagId: tag.id },
                })),
                create: tags.filter(isNotTag).map((tag) => {
                  const name = tag.name.toLowerCase().trim();
                  return {
                    tag: {
                      connectOrCreate: {
                        where: { name },
                        create: { name, target: [TagTarget.Article] },
                      },
                    },
                  };
                }),
              }
            : undefined,
        },
      });
      if (!updated) return null;
      // A link made for the draft must not reopen it after a later unpublish.
      if (data.status && !isShareableArticleStatus(data.status as ArticleStatus))
        await revokeActiveAccessTokens('Article', updated.id, tx);
      // A tag rewrite above drops the official row like any other; the column restores it.
      if (officialTag && (tags || data.isOfficial !== undefined))
        await writeOfficialArticleTag({
          articleId: updated.id,
          tagId: officialTag.id,
          isOfficial: updated.isOfficial,
          db: tx,
        });

      if (attachments) {
        // Delete any attachments that were removed.
        await tx.file.deleteMany({
          where: {
            entityId: id,
            entityType: 'Article',
            id: { notIn: attachments.map((x) => x.id).filter(isDefined) },
          },
        });

        // Create any new attachments.
        assertOwnUploadUrls(
          attachments.filter((x) => !x.id).map((x) => x.url),
          userId,
          'Article'
        );
        await tx.file.createMany({
          data: attachments
            .filter((x) => !x.id)
            .map((attachment) => ({
              ...attachment,
              entityId: updated.id,
              entityType: 'Article',
            })),
        });
      }

      if (expansion.evaluated)
        await reconcileBlurbReferences({
          entityType: 'Article',
          entityId: updated.id,
          uses: expansion.uses,
          tx,
        });

      return updated;
    });
    writingNeverPublishedDraft = false;
    writingWithoutViolationStatus = false;

    if (!result) throw throwNotFoundError(`No article with id ${id}`);

    // Count-cache refresh hits Redis — run after commit, off the txn budget.
    await userArticleCountCache.refresh(result.userId);

    // The save has committed: a failed cleanup is logged, and must not skip the content change below.
    try {
      // A replaced or cleared cover or banner goes once nothing else uses it.
      const replaced = [
        coverId !== undefined && article.coverId !== coverId ? article.coverId : null,
        bannerId !== undefined && article.bannerId !== bannerId ? article.bannerId : null,
      ].filter(isDefined);
      await queueArticleImageDeletes(dbWrite, replaced, { ownerId: result.userId });
    } catch (error) {
      handleLogError(error as Error, 'article-replaced-image-cleanup', { articleId: id });
    }

    await applyArticleContentChange({
      id,
      userId,
      content: data.content,
      scanContent: !!scanContent,
      context: {
        ownerId: result.userId,
        title: data.title ?? article.title ?? '',
        previousContent: article.content,
        sharedTextChanged,
        coverId: result.coverId,
        bannerId: result.bannerId,
        publication: { status: result.status, scheduledAt: result.scheduledAt },
      },
    });

    // If it was published, process it.
    if (result.publishedAt && result.publishedAt <= new Date()) {
      await eventEngine.processEngagement({
        userId: result.userId,
        type: 'published',
        entityType: 'article',
        entityId: result.id,
      });
    }

    // Tell non-mod owners when a moderator override is currently in force so
    // the client can surface a rescan-warning popover (plan §7b). The
    // override field stays out of the response for mod callers — they have
    // their own controls in the edit UI.
    const hasModeratorOverride =
      !isModerator && article != null && article.moderatorNsfwLevel != null;

    return { ...articleSaveAnswer(result, sentContent), hasModeratorOverride };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (
      writingNeverPublishedDraft &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2025'
    )
      throw throwBadRequestError(
        'This article was published while you were editing it. Reload it and save again.'
      );
    if (
      writingWithoutViolationStatus &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2025'
    )
      throw throwBadRequestError(ARTICLE_VIOLATION_STATUS_LOCKED_MESSAGE);
    throw throwDbError(error);
  }
};

type ArticleContentChangeContext = {
  ownerId: number;
  title: string | null;
  previousContent: string | null;
  /** The write voided a shared draft's verdict, so a fresh check must follow. */
  sharedTextChanged?: boolean;
  coverId: number | null;
  bannerId: number | null;
  publication: { status: ArticleStatus; scheduledAt: Date | null };
};

/**
 * The one path for "an article's body changed": the column write plus the follow-up
 * work that change implies. `upsertArticle` calls it, and so does the blurb fan-out —
 * which is what stops the two drifting.
 *
 * Deliberately narrow. The full upsert is form-shaped, so a caller holding only new
 * HTML cannot use it without clearing title, tags, attachments and cover.
 */
export async function applyArticleContentChange({
  id,
  userId,
  content,
  scanContent = true,
  context,
  expectedContent,
}: {
  id: number;
  userId: number;
  content: string;
  scanContent?: boolean;
  /**
   * Compare-and-set: the body this caller READ before splicing. The fan-out does load → splice →
   * save with nothing held across it, so a creator saving in that window had their edit silently
   * reverted by the replay — no error, and the save it clobbered had already returned success.
   * Supplied, a mismatch writes nothing and returns false; the reference stays pending and the
   * next pass re-reads. Omitted, the write is unconditional as before.
   */
  expectedContent?: string;
  /**
   * A caller that has ALREADY written this body passes its pre-write snapshot here. Delete
   * it from such a call site and the re-read below runs after that caller's own commit, so
   * `previousContent` is the new content, `hasContentChanged` is false, and article images
   * silently stop being linked and ingested on every save.
   */
  context?: ArticleContentChangeContext;
}) {
  await throwOnBlockedUserContent(content, {
    surface: 'article',
    entityType: 'Article',
    entityId: id,
    userId,
  });

  let resolved = context;
  if (!resolved) {
    const stored = await dbWrite.article.findUnique({
      where: { id },
      select: {
        userId: true,
        title: true,
        content: true,
        coverId: true,
        bannerId: true,
        status: true,
        scheduledAt: true,
      },
    });
    if (!stored) throw throwNotFoundError(`No article with id ${id}`);
    resolved = {
      ownerId: stored.userId,
      title: stored.title,
      previousContent: stored.content,
      coverId: stored.coverId,
      bannerId: stored.bannerId,
      publication: { status: stored.status, scheduledAt: stored.scheduledAt },
    };
  }
  const { ownerId, title, previousContent, coverId, bannerId, publication } = resolved;
  let sharedTextChanged = !!resolved.sharedTextChanged;

  // A caller holding the pre-write snapshot has already written this body itself. Replaying
  // it would reinstate the older body over a save that committed in between.
  if (!context) {
    // Raw SQL because Prisma's @updatedAt fires on every client-side update(), and a blurb
    // re-materialization is not a user edit: it must not reorder the "Recently Updated"
    // feed or reopen the rating-dispute re-edit window keyed on `updatedAt > resolvedAt`.
    // Under the share-token lock, so a link created meanwhile cannot miss this body: a shared
    // draft, or a live or scheduled article, leaves Scanned in the same statement that changes its text.
    const affected = await dbWrite.$transaction(async (tx) => {
      await lockAccessTokens(tx, id);
      const shared = await isSharedArticle(id, publication.status, tx);
      const locked =
        shared || isPublicArticle(publication)
          ? await tx.article.findUnique({ where: { id }, select: { content: true } })
          : null;
      const changed = !!locked && locked.content !== content;
      const resetting = shared && changed;
      const written = await tx.$executeRaw`UPDATE "Article" SET content = ${content}${
        changed
          ? Prisma.sql`, ingestion = 'Rescan'::"ArticleIngestionStatus", ${keepErrorEpisodeSql(
              Date.now()
            )}`
          : Prisma.empty
      } WHERE id = ${id}${
        expectedContent === undefined ? Prisma.empty : Prisma.sql` AND content = ${expectedContent}`
      }`;
      // Only a write that landed voids the verdict, or no check would follow the reset.
      if (resetting && written) {
        await resetSharedArticleTextCheck(tx, id);
        sharedTextChanged = true;
      }
      return written;
    });
    if (expectedContent !== undefined && !affected) return false;
  }

  await preventReplicationLag('article', id);
  await preventReplicationLag('userArticles', ownerId);

  // Interactive saves only. A fan-out rewrite replaces blurb-span interiors, and
  // BLURB_INTERIOR_ALLOWED_TAGS admits no `img` or `edge-media`, so the body's image set is
  // unchanged by construction — while the `article.update` below would re-stamp the `updatedAt`
  // the raw write above exists to keep off it.
  if (context && content) {
    const hasContentChanged = previousContent !== content;

    if (hasContentChanged) {
      const addedUrls = addedContentUrls(content, previousContent);
      try {
        await linkArticleContentImages({
          articleId: id,
          content,
          userId,
          ownerId,
          addedUrls,
          coverId,
          bannerId,
          cleanupOnly: !scanContent,
        });

        if (scanContent) {
          // Content changed and images need re-scanning — use Rescan to distinguish a
          // rescan of existing content from an initial pending scan.
          await dbWrite.article.update({
            where: { id },
            data: { scanRequestedAt: new Date(), ingestion: ArticleIngestionStatus.Rescan },
          });
        }
      } catch (e) {
        // Non-blocking: continue even if image linking fails, but log the error
        const error = e as Error;
        if (scanContent)
          await keepOffPublicAfterLinkFailure({
            articleId: id,
            content,
            userId,
            ownerId,
            addedUrls,
            ingestion: ArticleIngestionStatus.Rescan,
          });
        logToAxiom({
          type: 'error',
          name: 'article-image-linking',
          message: error.message,
          cause: error.cause,
          stack: error.stack,
          articleId: id,
        });
      }
    }
  }

  // Submit for text moderation. `submitTextModeration` →
  // `createXGuardModerationRequest` handles contentHash dedup internally,
  // so a save that doesn't change `title` or `content` is a no-op
  // orchestrator-wise. If the article's text was emptied out entirely,
  // drop any stale EntityModeration row — otherwise the retry cron would
  // keep re-submitting and `recomputeArticleIngestion` could still read
  // the old blocked/error state. A draft waits for the save that makes it public: the
  // author may still edit it.
  {
    const currentTitle = title ?? '';
    const hasText = articleHasText(currentTitle, content);
    const shared = await isSharedArticle(id, publication.status);

    if (!hasText) {
      await dbWrite.entityModeration.deleteMany({
        where: { entityType: 'Article', entityId: id },
      });
    } else if (shared) {
      // Link holders see the text as soon as it passes, so a check that cannot be shown to have
      // started withdraws the links.
      const checked =
        !sharedTextChanged ||
        (await submitSharedArticleText(id).catch((e) => {
          handleLogError(e as Error, 'article-share-check', { articleId: id });
          return false;
        }));
      if (!checked) await revokeActiveAccessTokens('Article', id);
    } else if (isPublicArticle(publication)) {
      const textForModeration = articleModerationText(currentTitle, content);

      // Awaited, published edits included: the submit records the pending scan for this text,
      // so the recompute below cannot count a verdict for older text.
      let skipped: SkipReason | undefined;
      const submitted = submitTextModerationOrScan({
        entityType: 'Article',
        entityId: id,
        xguard: () =>
          submitTextModeration({
            entityType: 'Article',
            entityId: id,
            content: textForModeration,
            labels: ['nsfw'],
            recordForReview: true,
            rearmRetries: true,
          }),
        onActiveSkip: async (reason) => {
          skipped = reason;
        },
      }).catch((e) => {
        logToAxiom({
          type: 'error',
          name: 'article-text-moderation',
          message: (e as Error).message,
          articleId: id,
        });
        return null;
      });
      // The orchestrator client sets no timeout, so a hung submit would hold the save open.
      const workflow = await withTimeoutFallback(submitted, ARTICLE_TEXT_SUBMIT_TIMEOUT_MS, null);
      if (!(await articleTextSubmitRecorded(id, textForModeration, workflow, skipped)))
        await holdArticleTextVerdict(id);
    }
  }

  // Lock ingestion state, recompute nsfwLevel from current cover/content
  // signals, and queue the search-index update. Running the full
  // `updateArticleImageScanStatus` (rather than bare `recomputeArticleIngestion`)
  // guarantees that any edit or publish/republish re-derives
  // `Article.nsfwLevel` from ground truth — otherwise a cover whose scan
  // finished between save and republish would leak at its stale
  // author-declared level. Dispatches the search-index update internally.
  await updateArticleImageScanStatus([id]).catch((e) =>
    handleLogError(e, 'article-update-recompute', { articleId: id })
  );

  return true;
}

const ARTICLE_TEXT_SUBMIT_TIMEOUT_MS = 10_000;

/**
 * Whether the row now holds this text's scan or its verdict. Neither path throws on every miss: the
 * XGuard submit logs a failed row write, and an active scan can skip without writing.
 */
async function articleTextSubmitRecorded(
  articleId: number,
  submittedText: string,
  workflow: { id?: string | null } | null | undefined,
  skipped: SkipReason | undefined
) {
  // A save that wrote later text may have recorded first, leaving this save's scan on the row for
  // text the article no longer has.
  const stored = await dbWrite.article.findUnique({
    where: { id: articleId },
    select: { title: true, content: true },
  });
  if (!stored || articleModerationText(stored.title ?? '', stored.content) !== submittedText)
    return false;
  // The row already has this text's verdict, or its scan in flight.
  if (skipped === 'unchanged' || skipped === 'in-flight') return true;
  if (!workflow?.id) return false;
  const row = await dbWrite.entityModeration.findUnique({
    where: { entityType_entityId: { entityType: 'Article', entityId: articleId } },
    select: { workflowId: true },
  });
  return row?.workflowId === workflow.id;
}

/**
 * A submit that recorded nothing leaves the verdict for the previous text in place.
 * Pending keeps that verdict from counting for this text until the retry cron's stuck-Pending sweep
 * resubmits; the stored verdict fields stay, as a fresh submit leaves them (`markTextScanPending`).
 */
async function holdArticleTextVerdict(articleId: number) {
  await dbWrite.entityModeration.updateMany({
    where: { entityType: 'Article', entityId: articleId },
    data: {
      status: EntityModerationStatus.Pending,
      workflowId: null,
      contentHash: null,
      retryCount: 0,
    },
  });
}

export const deleteArticleById = async ({
  id,
  userId,
  isModerator,
}: GetByIdInput & { userId: number; isModerator?: boolean }) => {
  try {
    const article = await dbWrite.article.findUnique({
      where: { id },
      select: { userId: true },
    });
    if (!article) throw throwNotFoundError(`No article with id ${id}`);

    const isOwner = article.userId === userId || isModerator;
    if (!isOwner) throw throwAuthorizationError(`You cannot perform this action`);

    // Collect content image IDs BEFORE the transaction deletes connections
    const contentImageConnections = await dbWrite.imageConnection.findMany({
      where: { entityId: id, entityType: ImageConnectionType.Article },
      select: { imageId: true },
    });

    // Before the transaction: `CollectionItem.articleId` cascades from `Article`.
    const collectionsToRebuild = await getCollectionIdsForArticle({ articleId: id });

    const deleted = await dbWrite.$transaction(async (tx) => {
      const shown = await tx.article.findUnique({
        where: { id },
        select: { coverId: true, bannerId: true },
      });
      // The cover and banner go through the same checks as the content images: either can be
      // someone else's upload, or still shown elsewhere.
      const imageIds = [
        ...new Set([
          ...(shown ? articleOwnImageIds(shown) : []),
          ...contentImageConnections.map((conn) => conn.imageId),
        ]),
      ];
      // Locked before anything is deleted: two articles deleted together would each still see the
      // other's uncommitted connections and both skip a shared image. Images before the article,
      // the order an image delete takes them (its banner foreign key sets the article's column).
      if (imageIds.length)
        await tx.$queryRaw`
          SELECT id FROM "Image" WHERE id = ANY(${imageIds}::int[]) ORDER BY id FOR NO KEY UPDATE
        `;

      const deleted = await tx.article.delete({
        where: { id },
        select: { coverId: true, bannerId: true },
      });
      await tx.file.deleteMany({ where: { entityId: id, entityType: 'Article' } });
      await tx.imageConnection.deleteMany({
        where: { entityId: id, entityType: ImageConnectionType.Article },
      });

      // A cover or banner saved since the read is checked too, though it was not locked.
      await queueArticleImageDeletes(tx, [...imageIds, ...articleOwnImageIds(deleted)], {
        ownerId: article.userId,
        // A moderator deleting their own article deletes it as its owner.
        moderatorDelete: !!isModerator && article.userId !== userId,
      });
      return deleted;
    });

    // Immediately after the commit: the steps below can reject, and the article row is
    // already gone, so the pre-delete snapshot is the only record left.
    await enqueueCollectionRebuild({ ...collectionsToRebuild, source: 'article-delete' });

    await articlesSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Delete }], {
      reason: 'delete',
    });

    return deleted;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const getDraftArticlesByUserId = async ({
  userId,
  page,
  limit,
}: GetAllSchema & { userId: number }) => {
  try {
    const { take, skip } = getPagination(limit, page);
    const where: Prisma.ArticleFindManyArgs['where'] = {
      userId,
      status: { in: [ArticleStatus.Draft, ArticleStatus.Unpublished] },
    };

    const db = await getDbWithoutLag('userArticles', userId);
    const articles = await db.article.findMany({
      take,
      skip,
      where,
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        title: true,
        createdAt: true,
        updatedAt: true,
        status: true,
        scheduledAt: true,
        tags: {
          where: { tag: { isCategory: true } },
          select: { tag: { select: { id: true, name: true } } },
        },
      },
    });
    const count = await db.article.count({ where });

    const items = articles.map(({ tags, ...article }) => ({
      ...article,
      category: tags[0]?.tag,
    }));

    return getPagingData({ items, count }, take, page);
  } catch (error) {
    throw throwDbError(error);
  }
};

export async function unpublishArticleById({
  id,
  reason,
  customMessage,
  metadata,
  userId,
  isModerator,
}: {
  id: number;
  reason?: string;
  customMessage?: string;
  metadata?: ArticleMetadata;
  userId: number;
  isModerator?: boolean;
}) {
  const { updated, ownerId } = await dbWrite.$transaction(
    async (tx) => {
      // Read under a row lock, so a block that commits first is seen here and one that comes later
      // waits for this write and lands on top of it.
      const [article] = await tx.$queryRaw<
        { userId: number; publishedAt: Date | null; status: ArticleStatus }[]
      >`SELECT "userId", "publishedAt", status FROM "Article" WHERE id = ${id} FOR UPDATE`;

      if (!article) throw throwNotFoundError(`No article with id ${id}`);

      // Permission check (defensive, already checked in middleware)
      const isOwner = article.userId === userId || isModerator;
      if (!isOwner) throw throwAuthorizationError('You cannot perform this action');

      if (!article.publishedAt || article.status !== ArticleStatus.Published) {
        throw throwBadRequestError('Article is not published');
      }

      const unpublishedAt = new Date().toISOString();

      // Build updated metadata
      const updatedMetadata: ArticleMetadata = {
        ...metadata,
        ...(reason
          ? {
              unpublishedReason: reason,
              customMessage,
            }
          : {}),
        unpublishedAt,
        unpublishedBy: userId,
      };
      // Only a Published article gets here, so a restore must publish it, whatever an earlier
      // block recorded.
      delete updatedMetadata.statusBeforeViolation;

      // An old share link must not reopen what a moderator took down.
      if (isModerator) await revokeActiveAccessTokens('Article', id, tx);

      const updated = await tx.article.update({
        where: { id },
        data: {
          status: reason ? ArticleStatus.UnpublishedViolation : ArticleStatus.Unpublished,
          metadata: updatedMetadata,
        },
      });
      return { updated, ownerId: article.userId };
    },
    { timeout: 30000, maxWait: 10000 }
  );

  // Update search index (remove from public search)
  await articlesSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Delete }], {
    reason: 'edit',
  });

  // Bust user content cache
  await userArticleCountCache.refresh(ownerId);
  await preventReplicationLag('article', id);
  await preventReplicationLag('userArticles', ownerId);

  return updated;
}

// NOTE(moderator-migration): restoreArticleById removed — article restore is now a moderator-app action
// (apps/moderator, Kysely; see article-moderation.ts). See docs/moderator-app/context-menu-mod-actions.md.

// --- Article Image Scanning Functions ---

/**
 * Content whose images failed to link is shown with none of them scanned. Its urls with no row are
 * deferred, so the recompute keeps the article off public and the settle job links them later; the
 * article leaves public now. Raw SQL: this is not an edit.
 */
export async function keepOffPublicAfterLinkFailure({
  articleId,
  content,
  userId,
  ownerId,
  addedUrls,
  ingestion,
  now = new Date(),
}: {
  articleId: number;
  content: string;
  userId: number;
  ownerId: number;
  addedUrls: ReadonlySet<string>;
  ingestion: ArticleIngestionStatus;
  now?: Date;
}) {
  try {
    const unlinked = await contentUrlsWithoutRows(content);
    if (unlinked.length) {
      // Repeated failures keep what is refused and when the deferral started, so the backstop fires.
      const previous = await getContentLinkHold(dbWrite, articleId);
      const wasRefused = new Set(previous?.refused ?? []);
      const refused = unlinked.filter((url) => wasRefused.has(url));
      const deferred = unlinked.filter((url) => !wasRefused.has(url));
      await writeContentLinkHold(dbWrite, {
        articleId,
        content,
        hold: nextContentLinkHold(
          previous,
          {
            deferred,
            refused,
            editorId: newHoldEditorId({ held: unlinked, addedUrls, userId, ownerId }),
          },
          now
        ),
      });
    }
  } catch (error) {
    handleLogError(error as Error, 'article-image-linking-hold', { articleId });
  }
  await dbWrite.$executeRaw`
    UPDATE "Article" SET ingestion = ${ingestion}::"ArticleIngestionStatus" WHERE id = ${articleId}
  `.catch((error) => handleLogError(error, 'article-image-linking-hold', { articleId }));
}

/** The content image urls of `content` with no `Image` row. */
async function contentUrlsWithoutRows(content: string) {
  const urls = [...new Set(getContentMedia(content).map((media) => media.url))];
  if (!urls.length) return [];
  const existing = await dbWrite.image.findMany({
    where: { url: { in: urls } },
    select: { url: true },
  });
  const existingUrls = new Set(existing.map((image) => image.url));
  return urls.filter((url) => !existingUrls.has(url));
}

/** The content media urls of `content` that `storedContent` does not already hold. */
export function addedContentUrls(content: string, storedContent?: string | null) {
  const stored = new Set(storedContent ? getContentMedia(storedContent).map((m) => m.url) : []);
  return new Set(
    getContentMedia(content)
      .map((m) => m.url)
      .filter((url) => !stored.has(url))
  );
}

/**
 * The content urls `linkArticleContentImages` would create rows for, checked against the article's
 * owner. A url this save adds must pass the client image url checks; one already in the stored
 * content is refused when its row is not the owner's, or its upload key was issued to someone other
 * than the owner and the editor its hold settles against.
 */
export async function assertArticleContentUrlsUsable({
  articleId,
  content,
  storedContent,
  userId,
  ownerId,
}: {
  articleId?: number;
  content: string;
  storedContent?: string | null;
  userId: number;
  ownerId: number;
}) {
  const missing = await contentUrlsWithoutRows(content);
  // A url this save adds may name an existing row; linking skips a copy already stored.
  const addedUrls = addedContentUrls(content, storedContent);
  const added = [...addedUrls];
  // A link adds no row, so one to a site image with none (and not uploaded by this save) is refused.
  const media = new Set(getContentMedia(content).map((m) => m.url.toLowerCase()));
  const storedLinks = new Set(storedContent ? siteLinkUuidsIn(storedContent) : []);
  const addedLinks = siteLinkUuidsIn(content).filter(
    (uuid) => !storedLinks.has(uuid) && !media.has(uuid)
  );
  if (addedLinks.length) {
    // primary: guards the save, as the media check below.
    const rows = await dbWrite.image.findMany({
      // Both cases, as keys are stored; `lower(url)` would skip the url index.
      where: { url: { in: [...addedLinks, ...addedLinks.map((uuid) => uuid.toUpperCase())] } },
      select: { url: true },
    });
    const rowed = new Set(rows.map((row) => row.url.toLowerCase()));
    if (addedLinks.some((uuid) => !rowed.has(uuid)))
      throw imageUrlUnavailableError(ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE);
  }
  if (added.length) {
    // primary: guards the save, and a copy recorded moments ago must already refuse.
    const rows = await dbWrite.image.findMany({
      where: { url: { in: added } },
      select: { id: true, url: true, userId: true },
    });
    await assertNotDealFileImages(
      rows.map((row) => row.id),
      'used here'
    );
    const ownUrls = new Set(rows.filter((row) => row.userId === ownerId).map((row) => row.url));
    if (rows.some((row) => !ownUrls.has(row.url)))
      throw imageUrlUnavailableError(ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE);
  }
  try {
    // Linking may hold any of these rather than link it, so the hold must be readable first.
    if (missing.length) await assertContentLinkHoldWritable();
    for (const urls of urlChunks(missing.filter((url) => addedUrls.has(url)))) {
      await assertClientImageUrlsUsable({ urls, userId: ownerId, site: 'article-content' });
      await assertClientKeysIssuedToCaller({
        urls,
        userId: ownerId,
        alsoIssuedTo: userId,
        site: 'article-content',
      });
    }
    const storedMissing = missing.filter((url) => !addedUrls.has(url));
    // The saver's own keys count only among the urls the save adds; a stored one is proved
    // against whoever the article's hold settles against.
    const heldEditorId =
      storedMissing.length && articleId
        ? (await getContentLinkHold(dbWrite, articleId))?.editorId
        : undefined;
    for (const urls of urlChunks(storedMissing)) {
      await assertClientImageUrlsUsable({
        urls,
        userId: ownerId,
        shopArtwork: false,
        site: 'article-content',
      });
      const { issuedToOthers } = await keyIssuers({
        urls,
        userId: ownerId,
        alsoIssuedTo: heldEditorId,
      });
      if (issuedToOthers.length) throw imageUrlUnavailableError();
    }
  } catch (error) {
    if (error instanceof TRPCError && error.message === COVER_IMAGE_UNAVAILABLE_MESSAGE)
      throw imageUrlUnavailableError(ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE);
    throw error;
  }
}

/** Each check takes a bounded number of keys; an article can hold more images than that. */
const CONTENT_URLS_PER_CHECK = 16;
function urlChunks(urls: string[]) {
  const chunks: string[][] = [];
  for (let i = 0; i < urls.length; i += CONTENT_URLS_PER_CHECK) {
    chunks.push(urls.slice(i, i + CONTENT_URLS_PER_CHECK));
  }
  return chunks;
}

/**
 * For content already saved: `assertClientImageUrlsUsable` on the urls with no row, and the keys
 * among them that were issued to another user or have no issue record, reported, not refused.
 */
export async function checkSavedArticleContentUrls({
  content,
  ownerId,
}: {
  content: string;
  ownerId: number;
}) {
  const result = {
    issuedToOthers: [] as string[],
    unrecorded: [] as string[],
    lookupFailed: false,
  };
  for (const urls of urlChunks(await contentUrlsWithoutRows(content))) {
    await assertClientImageUrlsUsable({
      urls,
      userId: ownerId,
      shopArtwork: false,
      site: 'article-rescan',
    });
    const issuers = await keyIssuers({ urls, userId: ownerId });
    result.issuedToOthers.push(...issuers.issuedToOthers);
    result.unrecorded.push(...issuers.unrecorded);
    result.lookupFailed ||= issuers.recordReadFailed || issuers.requestLogReadFailed;
  }
  return result;
}

/**
 * Content images become `Image` rows, and deleting one removes its object, so an article may not
 * embed a key that shop artwork uses. Checked before the write: linking runs after it, and must
 * create and scan a row for every image the content holds. Only images new to this save count, so
 * an article that already holds one can still be edited.
 */
async function assertNoShopArtworkInContent(
  content: string | null | undefined,
  storedContent: string | null | undefined
) {
  if (!content) return;
  const added = [...addedContentUrls(content, storedContent)];
  if (!added.length) return;
  const shopUrls = await shopArtworkUrls(added);
  if (shopUrls.size) throw imageUrlUnavailableError(ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE);
}

function connectedArticleImages(articleId: number) {
  // primary: a replica read can lag the body this save overwrites.
  return dbWrite.imageConnection.findMany({
    where: {
      entityId: articleId,
      entityType: ImageConnectionType.Article,
      ...connectionImageExists,
    },
    select: {
      image: {
        select: { id: true, url: true, needsReview: true, ingestion: true, blockedFor: true },
      },
    },
  });
}

/**
 * A body image withheld from the article's own author beyond the report-listed rule: held for csam
 * review, or under a block that refuses its owner the media (`ownerMediaAllowed`). getArticleById
 * strips it (a placeholder on the edit form) and upsertArticle puts it back.
 */
function withheldFromAuthor(
  image: { needsReview: string | null } & Parameters<typeof ownerMediaAllowed>[0]
) {
  return isCsamHeldBodyImage(image) || !ownerMediaAllowed(image);
}

/** `queueImageDeletes`, except that an image listed on a report is never queued for cleanup. */
async function queueArticleImageDeletes(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  imageIds: number[],
  options: Parameters<typeof queueImageDeletes>[2]
) {
  const listed = await getReportListedHiddenImageIds(imageIds, SIGNED_OUT_REPORT_LISTED, db);
  await queueImageDeletes(
    kyselyOver(db),
    imageIds.filter((imageId) => !listed.has(imageId)),
    options
  );
}

/**
 * The images linked to an article but not in `keepImageIds`. A csam-held image (`csamHeldImageSql`,
 * or flagged `CSAM_HELD_REVIEW` as the editor withholds it) is never one: its owner's save never
 * carries it, and only a moderator may drop its link.
 */
export async function orphanedArticleImageIds(
  db: Pick<Prisma.TransactionClient, 'imageConnection' | '$queryRaw'>,
  articleId: number,
  keepImageIds: number[]
) {
  const linked = (
    await db.imageConnection.findMany({
      where: {
        entityType: ImageConnectionType.Article,
        entityId: articleId,
        imageId: { notIn: keepImageIds },
      },
      select: { imageId: true },
    })
  ).map((conn) => conn.imageId);
  // A deleted image (no foreign key in production) has no row here, so its connection is pruned.
  const heldIds = new Set(await csamHeldImageIds(db, linked));
  return linked.filter((imageId) => !heldIds.has(imageId));
}

async function csamHeldImageIds(db: Pick<Prisma.TransactionClient, '$queryRaw'>, ids: number[]) {
  if (!ids.length) return [];
  const held = await db.$queryRaw<{ id: number }[]>`
    SELECT i.id FROM "Image" i
    WHERE i.id IN (${Prisma.join(ids)})
      AND (${Prisma.raw(csamHeldImageSql('i'))} OR i."needsReview" = ${CSAM_HELD_REVIEW})
  `;
  return held.map((row) => row.id);
}

/**
 * Link article content images to article entity
 * Creates Image entities and ImageConnections for all embedded images
 *
 * Uses batch queries to prevent N+1 performance issues
 *
 * @param articleId - Article ID to link images to
 * @param content - Article HTML content
 * @param userId - User ID for image ownership
 * @param ownerId - The article's author: only their own images, used nowhere else, are returned
 *   as orphans to delete.
 * @param addedUrls - The urls the save that wrote `content` added: these are proved against the owner
 *   and `userId`, every other url against the owner and the editor the hold settles against.
 */
export async function linkArticleContentImages({
  articleId,
  content,
  userId,
  ownerId,
  addedUrls,
  coverId,
  bannerId,
  cleanupOnly,
  now = new Date(),
  relinks = 0,
}: {
  articleId: number;
  content: string;
  userId: number;
  ownerId: number;
  addedUrls: ReadonlySet<string>;
  coverId?: number | null;
  bannerId?: number | null;
  cleanupOnly?: boolean;
  now?: Date;
  /** How many times this call has re-run over content a later save wrote. */
  relinks?: number;
}): Promise<void> {
  const contentImages = getContentMedia(content);

  // A url whose key's issuer is unknown or someone else gets no row and holds the article; once
  // unrecorded keys are refused on save, one with no record at all gets no row and no hold.
  let hold: ContentLinkHold | null = null;
  let previousHold: ContentLinkHold | null = null;
  const unrecordedUrls: string[] = [];
  if (!cleanupOnly) {
    previousHold = await getContentLinkHold(dbWrite, articleId);
    const unlinked = await contentUrlsWithoutRows(content);
    if (unlinked.length) {
      // A deferral for a missing upload never ends in a refusal. A deferred bare key is probed
      // whatever its issue record says and stays deferred until it is proved present, or, past the
      // backstop, proved absent: then it is classified afresh.
      // A deferred url with no answer this run (store unreadable, past the cap) stays deferred.
      const wasRefused = new Set(previousHold?.refused ?? []);
      const wasDeferred = new Set(previousHold?.deferred ?? []);
      const candidates = unlinked.filter(
        (url) => !wasRefused.has(url) && !isUnfinishedUploadUrl(url) && isProbeableMediaKey(url)
      );
      const deferredCandidates = candidates.filter((url) => wasDeferred.has(url));
      const heldEditorId = previousHold?.editorId ?? ownerId;
      const byEditor = (urls: string[]) =>
        [
          [urls.filter((url) => addedUrls.has(url)), userId],
          [urls.filter((url) => !addedUrls.has(url)), heldEditorId],
        ] as const;
      const looked = [
        ...deferredCandidates,
        ...candidates.filter((url) => !wasDeferred.has(url)),
      ].slice(0, MAX_KEYS);
      // A new key is probed only when the current upload path issued it to the owner or editor;
      // any other key, and any past one lookup's worth, is not probed but classified as usual.
      const recorded = new Set<string>();
      for (const [urls, editorId] of byEditor(looked)) {
        if (!urls.length) continue;
        const found = await recordedKeys(urls, { issuedTo: [ownerId, editorId], now });
        for (const url of found.recorded) recorded.add(url);
      }
      const probeable = [
        ...deferredCandidates,
        ...candidates.filter((url) => !wasDeferred.has(url) && recorded.has(url)),
      ];
      const { absent, present } = await probeContentUploads(probeable);
      // Past the backstop a still-absent url is no longer deferred; it is classified afresh.
      const pastBackstop =
        !!previousHold?.deferredSince &&
        now.getTime() - previousHold.deferredSince.getTime() >= CONTENT_LINK_DEFERRAL_BACKSTOP_MS;
      const released = new Set(
        pastBackstop ? [...absent].filter((url) => wasDeferred.has(url)) : []
      );
      const stillDeferred = probeable.filter(
        (url) =>
          !released.has(url) && (absent.has(url) || (wasDeferred.has(url) && !present.has(url)))
      );
      const unsettled = new Set(stillDeferred);
      const toClassify = unlinked.filter((url) => !unsettled.has(url));
      const refused: string[] = [];
      const deferred: string[] = [];
      for (const [urls, editorId] of byEditor(toClassify)) {
        if (!urls.length) continue;
        const classified = await classifyUnlinkedContentUrls({
          urls,
          ownerId,
          editorId,
          wasRefused,
          now,
        });
        refused.push(...classified.refused);
        deferred.push(...classified.deferred);
        unrecordedUrls.push(...classified.unrecorded);
      }
      const held = [...refused, ...deferred, ...stillDeferred];
      hold = nextContentLinkHold(
        previousHold,
        {
          refused,
          deferred: [...deferred, ...stillDeferred],
          editorId: newHoldEditorId({ held, addedUrls, userId, ownerId }),
        },
        now
      );
    }
  }
  const getsNoRow = new Set([
    ...(hold?.deferred ?? []),
    ...(hold?.refused ?? []),
    ...unrecordedUrls,
  ]);
  const holdChanged = !cleanupOnly && !sameContentLinkHold(previousHold, hold);

  const { imagesToIngest, holdWritten } = await dbWrite.$transaction(async (tx) => {
    const imageUrls = contentImages.map((img) => img.url);

    // Track content image IDs for orphan detection
    let contentImageIds: number[] = [];
    let imagesToIngest: { id: number; url: string; ingestion?: ImageIngestionStatus }[] = [];

    if (!cleanupOnly) {
      // Batch query: Get all existing images in one query
      const rowsByUrl = await tx.image.findMany({
        where: { OR: [{ url: { in: imageUrls } }, { sourceKey: { in: imageUrls } }] },
        select: { id: true, url: true, ingestion: true, userId: true, sourceKey: true },
      });
      // Only the owner's rows link; a url whose rows are all someone else's gets neither a link
      // nor a new row. Nor does an upload key a copy was made from: its row serves the copy.
      const existingImages = rowsByUrl
        .filter((img) => img.userId === ownerId)
        .map(({ userId: _userId, sourceKey: _sourceKey, ...img }) => img);
      const urlsWithRows = new Set(
        rowsByUrl.flatMap((img) => (img.sourceKey ? [img.url, img.sourceKey] : [img.url]))
      );

      const existingUrlMap = new Map(existingImages.map((img) => [img.url, img]));
      // Still content, so never an orphan, but no connection: it serves its deal or review only.
      const copyIds = existingImages.length
        ? new Set(
            (
              await tx.$queryRaw<{ id: number }[]>`
                SELECT i.id FROM "Image" i
                WHERE i.id IN (${Prisma.join(existingImages.map((img) => img.id))})
                  AND ${serverCopySql('i')}
              `
            ).map((row) => row.id)
          )
        : new Set<number>();
      if (copyIds.size)
        logToAxiom({
          type: 'info',
          name: 'article-content-copy-skipped',
          message: 'skipped linking a server copy in article content',
          payload: { articleId, count: copyIds.size },
        });

      // Batch create: Missing images (upsert with unique constraint handles races)
      const missingMedia = contentImages.filter(
        (media) =>
          !urlsWithRows.has(media.url) &&
          !getsNoRow.has(media.url) &&
          !isUnfinishedUploadUrl(media.url)
      );
      const newlyCreatedImages: { id: number; url: string }[] = [];

      if (missingMedia.length > 0) {
        const newImages = await tx.image.createManyAndReturn({
          data: missingMedia.map((media) => ({
            url: media.url,
            // The author's, whoever saved: only the author's rows link to the article.
            userId: ownerId,
            type: media.type,
            name: media.alt,
            ingestion: ImageIngestionStatus.Pending,
            scanRequestedAt: new Date(),
          })),
          select: { id: true, url: true },
          skipDuplicates: true,
        });

        newImages.forEach((img) => {
          existingUrlMap.set(img.url, { ...img, ingestion: ImageIngestionStatus.Pending });
          newlyCreatedImages.push(img);
        });
      }

      // Batch upsert: ImageConnections
      for (const url of imageUrls) {
        const image = existingUrlMap.get(url);
        if (!image || copyIds.has(image.id)) continue;

        await tx.imageConnection.upsert({
          where: {
            imageId_entityType_entityId: {
              imageId: image.id,
              entityType: ImageConnectionType.Article,
              entityId: articleId,
            },
          },
          create: {
            imageId: image.id,
            entityType: ImageConnectionType.Article,
            entityId: articleId,
          },
          update: {},
        });
      }

      // Every row of a body url, not one per url: `Image.url` is not unique.
      contentImageIds = [...existingImages, ...newlyCreatedImages].map((img) => img.id);

      // Queue images for ingestion
      const pendingExistingImages = existingImages.filter(
        (img) => img.ingestion === ImageIngestionStatus.Pending && !copyIds.has(img.id)
      );
      imagesToIngest = [...newlyCreatedImages, ...pendingExistingImages];
    } else {
      // In cleanupOnly mode, we still need to know which images are in the current content
      // so we can detect orphans. Query by URL to get their IDs.
      const existingImages = await tx.image.findMany({
        where: { url: { in: imageUrls }, userId: ownerId },
        select: { id: true },
      });
      contentImageIds = existingImages.map((img) => img.id);
    }

    // --- Orphan detection (always runs) ---

    const excludeImageIds = [
      ...contentImageIds,
      ...articleOwnImageIds({ coverId: coverId ?? null, bannerId: bannerId ?? null }),
    ];

    const orphanedIds = await orphanedArticleImageIds(tx, articleId, excludeImageIds);

    // Delete the orphaned connections
    if (orphanedIds.length > 0) {
      await tx.imageConnection.deleteMany({
        where: {
          entityType: ImageConnectionType.Article,
          entityId: articleId,
          imageId: { in: orphanedIds },
        },
      });
    }

    await queueArticleImageDeletes(tx, orphanedIds, { ownerId });

    // In the same transaction as the rows, so a failed write leaves held urls without rows.
    const holdWritten =
      holdChanged && (await writeContentLinkHold(tx, { articleId, content, hold }));

    return { imagesToIngest, holdWritten };
  });

  // The article's content changed under this run, so its hold was not stored: link what it holds now,
  // whoever wrote it, or a url in it could be left with neither a row nor a hold.
  if (holdChanged && !holdWritten && relinks < 2) {
    const current = await dbWrite.article.findUnique({
      where: { id: articleId },
      select: { content: true },
    });
    if (current && (current.content ?? '') !== content)
      return linkArticleContentImages({
        articleId,
        content: current.content ?? '',
        userId,
        ownerId,
        addedUrls: new Set(),
        coverId,
        bannerId,
        now,
        relinks: relinks + 1,
      });
  }

  if (holdWritten) {
    if (hold?.deferred.length) contentLinkHoldCounter.inc({ outcome: 'deferred' });
    if (hold?.refused.length) contentLinkHoldCounter.inc({ outcome: 'refused' });
    if (!hold) contentLinkHoldCounter.inc({ outcome: 'settled' });
    await recomputeArticleIngestion(articleId);
  }

  if (imagesToIngest.length > 0) {
    // TODO.articleImageScan: remove the lowPriority flag
    enqueueImageIngestion({
      images: imagesToIngest,
      name: 'article-image-ingest',
      userId,
      lowPriority: true,
    });
  }
}

/**
 * Get article image scan status for real-time progress tracking
 *
 * @param articleId - Article ID to get scan status for
 * @returns Object with scan progress counts, completion status, and detailed image lists
 */
export type ArticleTextModerationStatus = {
  // True when the article is public and has text to moderate (title or HTML-stripped content).
  // When false, the text pipeline is a no-op and textDone is implicitly true.
  required: boolean;
  // null when no EntityModeration row exists yet (either not required or
  // the submit call is still in flight and hasn't written a Pending row).
  status: EntityModerationStatus | null;
  blocked: boolean | null;
  retryCount: number;
  updatedAt: Date | null;
};

// `scanJobs.error` is stamped by `markImageScanError` (image-scan-pipeline, scan
// verdicts) and `markImageScanSubmitFailure` (image.service, submit rejections). Both
// carry the classifier's verdict (transient | permanent | unknown) plus the human reason,
// letting the scan-status UI render a class-aware cause.
function extractScanFailure(scanJobs: Prisma.JsonValue): {
  failureClass: string | null;
  reason: string | null;
} {
  const error =
    scanJobs && typeof scanJobs === 'object' && !Array.isArray(scanJobs)
      ? (scanJobs as Record<string, unknown>).error
      : null;
  if (!error || typeof error !== 'object') return { failureClass: null, reason: null };
  const { failureClass, reason } = error as { failureClass?: unknown; reason?: unknown };
  return {
    failureClass: typeof failureClass === 'string' ? failureClass : null,
    reason: typeof reason === 'string' ? reason : null,
  };
}

/**
 * `viewerIsModerator`: a moderator on a session or a full-access key. Anyone else, the author
 * included, gets no url for an image whose block refuses its owner the media (`ownerMediaAllowed`).
 */
export async function getArticleScanStatus({
  id,
  viewerIsModerator = false,
}: GetByIdInput & { viewerIsModerator?: boolean }): Promise<{
  total: number;
  scanned: number;
  blocked: number;
  error: number;
  pending: number;
  allComplete: boolean;
  images: {
    blocked: Array<{
      id: number;
      url: string | null;
      ingestion: ImageIngestionStatus;
      blockedFor: string | null;
      nsfwLevelLocked: boolean;
    }>;
    error: Array<{
      id: number;
      url: string | null;
      ingestion: ImageIngestionStatus;
      nsfwLevelLocked: boolean;
      failureClass: string | null;
      reason: string | null;
    }>;
    pending: Array<{ id: number; url: string | null; ingestion: ImageIngestionStatus }>;
  };
  textModeration: ArticleTextModerationStatus;
  /** Why the scan could not finish, in the owner's words; null when nothing failed. */
  errorReason: string | null;
}> {
  const [connections, article, moderation] = await Promise.all([
    dbRead.imageConnection.findMany({
      where: {
        entityId: id,
        entityType: ImageConnectionType.Article,
        ...connectionImageExists,
      },
      include: {
        image: {
          select: {
            id: true,
            url: true,
            ingestion: true,
            blockedFor: true,
            nsfwLevelLocked: true,
            scanJobs: true,
          },
        },
      },
    }),
    dbRead.article.findUnique({
      where: { id },
      select: {
        title: true,
        content: true,
        coverId: true,
        bannerId: true,
        status: true,
        scheduledAt: true,
      },
    }),
    dbRead.entityModeration.findUnique({
      where: { entityType_entityId: { entityType: 'Article', entityId: id } },
      select: { status: true, blocked: true, retryCount: true, updatedAt: true },
    }),
  ]);
  const shared = !!article && (await isSharedArticle(id, article.status));

  // Cover and banner live on `Article`, not in `ImageConnection`, so a cover- or banner-only
  // problem (no content images) would otherwise render nothing. Fold them into the
  // scannable set, deduped against any connection that also references them.
  const ownImageIds = article ? articleOwnImageIds(article) : [];
  const ownImages = ownImageIds.length
    ? await dbRead.image.findMany({
        where: { id: { in: ownImageIds } },
        select: {
          id: true,
          url: true,
          ingestion: true,
          blockedFor: true,
          nsfwLevelLocked: true,
          scanJobs: true,
        },
      })
    : [];

  const images = connections.map((c) => c.image);
  for (const own of ownImages) if (!images.some((image) => image.id === own.id)) images.push(own);
  // A scan error keeps the block reason, so the error list is held to the same rule.
  const mediaUrl = (image: (typeof images)[number]) =>
    viewerIsModerator || ownerMediaAllowed(image) ? image.url : null;

  const total = images.length;
  const scannedImages = images.filter((i) => i.ingestion === ImageIngestionStatus.Scanned);
  const blockedImages = images.filter((i) => i.ingestion === ImageIngestionStatus.Blocked);
  const errorImages = images.filter(
    (i) =>
      i.ingestion === ImageIngestionStatus.Error || i.ingestion === ImageIngestionStatus.NotFound
  );
  const absentImages = errorImages.filter(isAbsentImage);
  // Rescan is a re-queued (in-flight) image — treat it as non-terminal alongside
  // Pending so `allComplete` is false and the client keeps polling until it settles.
  const pendingImages = images.filter(
    (i) =>
      i.ingestion === ImageIngestionStatus.Pending || i.ingestion === ImageIngestionStatus.Rescan
  );

  // A draft's text is not scanned until the save that makes it public, so no verdict is coming.
  // A blocked verdict still counts: it is what moved the article to UnpublishedViolation.
  const textBlocked =
    moderation?.status === EntityModerationStatus.Succeeded && !!moderation.blocked;
  const required =
    !!article &&
    (isPublicArticle(article, shared) || textBlocked) &&
    articleHasText(article.title, article.content);
  const textTerminalStatuses = new Set<EntityModerationStatus>([
    EntityModerationStatus.Succeeded,
    ...TEXT_MODERATION_RETRY_STATUSES,
  ]);
  const textDone = !required || (!!moderation && textTerminalStatuses.has(moderation.status));

  return {
    total,
    scanned: scannedImages.length,
    blocked: blockedImages.length,
    error: errorImages.length,
    pending: pendingImages.length,
    allComplete: pendingImages.length === 0 && textDone,
    images: {
      blocked: blockedImages.map((i) => ({
        id: i.id,
        url: mediaUrl(i),
        ingestion: i.ingestion,
        blockedFor: viewerIsModerator ? i.blockedFor : ownerVisibleBlockedFor(i.blockedFor),
        nsfwLevelLocked: i.nsfwLevelLocked,
      })),
      error: errorImages.map((i) => {
        const { failureClass, reason } = extractScanFailure(i.scanJobs);
        return {
          id: i.id,
          url: mediaUrl(i),
          ingestion: i.ingestion,
          nsfwLevelLocked: i.nsfwLevelLocked,
          failureClass,
          reason,
        };
      }),
      pending: pendingImages.map((i) => ({
        id: i.id,
        url: mediaUrl(i),
        ingestion: i.ingestion,
      })),
    },
    textModeration: {
      required,
      status: moderation?.status ?? null,
      blocked: moderation?.blocked ?? null,
      retryCount: moderation?.retryCount ?? 0,
      updatedAt: moderation?.updatedAt ?? null,
    },
    errorReason: articleIngestionErrorReason({
      errorImages: errorImages.length - absentImages.length,
      missingImages: absentImages.length,
      // The same rule as the owner's notification: a check still being retried has not failed yet.
      textError: required && textCheckSpentRetries(moderation),
    }),
  };
}

/**
 * Update article scan status after images complete scanning.
 *
 * Recomputes the article's nsfwLevel once all images reach a terminal state,
 * then delegates all status/ingestion transitions (Processing→Published,
 * Pending/Rescan→Scanned/Blocked/Error) and author notifications to
 * `recomputeArticleIngestion`, which is the single source of truth for
 * article scan state.
 */
export async function updateArticleImageScanStatus(articleIds: number[]): Promise<void> {
  for (const articleId of articleIds) {
    // One atomic transaction: advisory lock → NSFW level update → ingestion
    // recompute. Closes the drift window where a crash between the NSFW
    // update and the recompute would leave the Article row with updated
    // nsfwLevel but stale ingestion.
    //
    // NSFW recompute runs unconditionally: the SQL in `updateArticleNsfwLevels`
    // already filters to Scanned/Blocked cover + Scanned content, so it is
    // safe on partial state. Gating this on "all content images terminal"
    // historically let R/X/XXX covers leak into the SFW feed whenever any
    // content image was still Pending — the cover had already resolved but
    // the article's nsfwLevel stayed pinned to userNsfwLevel until the last
    // content image finished.
    const result = await dbWrite.$transaction(
      async (tx) => {
        return rerateArticleInTx(tx, articleId);
      },
      { timeout: 30000, maxWait: 10000 }
    );

    await dispatchArticleIngestionPostCommit(result);
  }
}

/** An article's rating, then its ingestion, under its lock: the work of one scan update. */
async function rerateArticleInTx(
  tx: Prisma.TransactionClient,
  articleId: number,
  opts: { allowUnblock?: boolean } = {}
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${articleId})`;
  // Before the row lock below, in the order every share-link writer takes them.
  await lockAccessTokens(tx, articleId);
  await updateArticleNsfwLevels([articleId], tx);
  return recomputeArticleIngestionInTx(tx, articleId, opts);
}

type ArticleRatingState = { nsfwLevel: number; ingestion: ArticleIngestionStatus };

/**
 * Re-rates an article after one of its images was deleted or blocked outside the editor (the
 * `UpdateArticleImages` queue): rating and ingestion as `updateArticleImageScanStatus` sets them,
 * except that an article at Blocked stays there and an image a kept delete hid counts as deleted.
 * Throws a lock timeout (`isPrismaLockTimeout`) when the article is locked. Undefined when the
 * article no longer exists.
 */
export async function rerateArticleForImageChange(
  articleId: number
): Promise<{ before: ArticleRatingState; after: ArticleRatingState } | undefined> {
  const result = await dbWrite.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      // The locks rerateArticleInTx takes, in its order, before the row lock of the read.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${articleId})`;
      await lockAccessTokens(tx, articleId);
      const read = async () =>
        (
          await tx.$queryRaw<ArticleRatingState[]>`
            SELECT "nsfwLevel", ingestion FROM "Article" WHERE id = ${articleId} FOR UPDATE`
        )[0];
      const before = await read();
      if (!before) return undefined;
      const postCommit = await rerateArticleInTx(tx, articleId, { allowUnblock: false });
      return { before, after: (await read()) ?? before, postCommit };
    },
    { timeout: 30000, maxWait: 10000 }
  );
  if (!result) return undefined;
  await dispatchArticleIngestionPostCommit(result.postCommit);
  return { before: result.before, after: result.after };
}

/**
 * Drops an article's connections to images no longer in its body, cover or banner, then recomputes
 * its rating and ingestion, as a save would have. For connections a save left behind: it neither
 * queues the pruned images for deletion nor touches the body.
 */
export async function pruneArticleOrphanConnectionsInTx(
  tx: Prisma.TransactionClient,
  articleId: number
): Promise<
  | {
      pruned: number[];
      before: ArticleRatingState;
      after: ArticleRatingState;
      /** Connections it keeps to csam-held images. */
      csamHeld: number;
      postCommit?: RecomputeIngestionResult;
    }
  | undefined
> {
  // The order every share-link writer takes them in, then the row, so a save waits for this.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${articleId})`;
  await lockAccessTokens(tx, articleId);
  const read = async () =>
    (
      await tx.$queryRaw<
        (ArticleRatingState & {
          content: string | null;
          userId: number;
          coverId: number | null;
          bannerId: number | null;
        })[]
      >`SELECT content, "userId", "coverId", "bannerId", "nsfwLevel", ingestion
        FROM "Article" WHERE id = ${articleId} FOR UPDATE`
    )[0];
  const article = await read();
  if (!article) return undefined;
  const urls = getContentMedia(article.content ?? '').map((media) => media.url);
  const inBody = await tx.image.findMany({
    where: { url: { in: urls }, userId: article.userId },
    select: { id: true },
  });
  const pruned = await orphanedArticleImageIds(tx, articleId, [
    ...inBody.map((image) => image.id),
    ...articleOwnImageIds(article),
  ]);
  const before = { nsfwLevel: article.nsfwLevel, ingestion: article.ingestion };
  if (!pruned.length) return { pruned, before, after: before, csamHeld: 0 };

  await tx.imageConnection.deleteMany({
    where: {
      entityType: ImageConnectionType.Article,
      entityId: articleId,
      imageId: { in: pruned },
    },
  });
  await updateArticleNsfwLevels([articleId], tx);
  const postCommit = await recomputeArticleIngestionInTx(tx, articleId);
  const after = (await read()) ?? article;
  const kept = await tx.imageConnection.findMany({
    where: { entityType: ImageConnectionType.Article, entityId: articleId },
    select: { imageId: true },
  });
  return {
    pruned,
    before,
    after: { nsfwLevel: after.nsfwLevel, ingestion: after.ingestion },
    csamHeld: (
      await csamHeldImageIds(
        tx,
        kept.map((conn) => conn.imageId)
      )
    ).length,
    postCommit,
  };
}

/**
 * `pruneArticleOrphanConnectionsInTx` in its own transaction. `dryRun` rolls it back, so its
 * `after` is what a real run would leave; only the rating's (idempotent) search-index queue entry
 * survives the rollback.
 */
export async function pruneArticleOrphanConnections(
  articleId: number,
  { dryRun }: { dryRun: boolean }
) {
  const rollback = Symbol('dry run');
  let outcome: Awaited<ReturnType<typeof pruneArticleOrphanConnectionsInTx>>;
  try {
    await dbWrite.$transaction(
      async (tx) => {
        outcome = await pruneArticleOrphanConnectionsInTx(tx, articleId);
        if (dryRun) throw rollback;
      },
      { timeout: 30000, maxWait: 10000 }
    );
  } catch (e) {
    if (e !== rollback) throw e;
  }
  if (!outcome) return undefined;
  const { postCommit, ...result } = outcome;
  if (!dryRun && postCommit) await dispatchArticleIngestionPostCommit(postCommit);
  return result;
}

/** The backfill's totals, split by whether pruning takes each article out of Blocked. */
export function summarizeArticleOrphanPrune(
  articles: {
    pruned: number[];
    before: ArticleRatingState;
    after: ArticleRatingState;
    csamHeld: number;
  }[]
) {
  const tally = (group: typeof articles) => ({
    articles: group.length,
    connections: group.reduce((sum, a) => sum + a.pruned.length, 0),
  });
  const leaves = (a: (typeof articles)[number]) =>
    a.before.ingestion === ArticleIngestionStatus.Blocked &&
    a.after.ingestion !== ArticleIngestionStatus.Blocked;
  return {
    ...tally(articles),
    leavesBlocked: tally(articles.filter(leaves)),
    // Expected 0: a csam-held connection is never pruned, so its article stays Blocked.
    leavesBlockedWithCsamHeld: articles.filter((a) => leaves(a) && a.csamHeld > 0).length,
    otherwise: tally(articles.filter((a) => !leaves(a))),
    ratingLowered: articles.filter((a) => a.after.nsfwLevel < a.before.nsfwLevel).length,
    ingestionChanged: articles.filter((a) => a.after.ingestion !== a.before.ingestion).length,
  };
}

/**
 * Written in the same transaction as a shared draft's new text: the earlier verdict stops
 * counting, and its in-flight check can no longer land (callbacks match on `workflowId`).
 */
export async function resetSharedArticleTextCheck(tx: Prisma.TransactionClient, id: number) {
  await tx.entityModeration.updateMany({
    where: { entityType: 'Article', entityId: id },
    data: { status: EntityModerationStatus.Pending, workflowId: null },
  });
  await tx.articleShareCheck.upsert({
    where: { articleId: id },
    create: { articleId: id, generation: 1 },
    update: { generation: { increment: 1 }, workflowId: null, textHash: null },
  });
}

const SHARED_CHECK_ATTEMPTS = 3;

/**
 * A shared draft passes the same content checks as a published article before it can be viewed.
 * Sends the stored text for a fresh check and records that check as the one the shared read
 * requires, but only if no write changed the text meanwhile: every such write bumps the check's
 * generation under the share lock, and the record is made under the same lock. A changed text is
 * checked again. False when no check can be shown to have started; throws when the submit does.
 */
export async function submitSharedArticleText(id: number): Promise<boolean> {
  const snapshot = (tx: Prisma.TransactionClient) =>
    Promise.all([
      tx.article.findUnique({ where: { id }, select: { title: true, content: true } }),
      tx.articleShareCheck.findUnique({ where: { articleId: id }, select: { generation: true } }),
    ]);
  const underLock = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    dbWrite.$transaction(async (tx) => {
      await lockAccessTokens(tx, id);
      return fn(tx);
    });

  for (let attempt = 0; attempt < SHARED_CHECK_ATTEMPTS; attempt++) {
    const [text, check] = await underLock(snapshot);
    if (!text) return false;
    if (!articleHasText(text.title, text.content)) return true;
    const generation = check?.generation ?? 0;

    const startedAt = new Date();
    const workflow = await submitTextModerationOrScan({
      entityType: 'Article',
      entityId: id,
      force: true,
      xguard: () =>
        submitTextModeration({
          entityType: 'Article',
          entityId: id,
          content: articleModerationText(text.title, text.content),
          labels: ['nsfw'],
          recordForReview: true,
          forceRescan: true,
          rearmRetries: true,
        }),
    });
    const workflowId = workflow?.id;
    const row = await dbWrite.entityModeration.findUnique({
      where: { entityType_entityId: { entityType: 'Article', entityId: id } },
      select: { updatedAt: true },
    });
    if (!workflowId || !row || row.updatedAt < startedAt) return false;

    const recorded = await underLock(async (tx) => {
      const [now, nowCheck] = await snapshot(tx);
      const unchanged =
        (nowCheck?.generation ?? 0) === generation &&
        now?.title === text.title &&
        now?.content === text.content;
      if (!unchanged) return false;
      await tx.articleShareCheck.upsert({
        where: { articleId: id },
        create: { articleId: id, generation, workflowId, textHash: sharedArticleTextHash(text) },
        update: { workflowId, textHash: sharedArticleTextHash(text) },
      });
      return true;
    });
    if (recorded) return true;
  }
  return false;
}

/**
 * Does this article have any text worth sending to the text-moderation pipeline?
 * Shared between the submit-text-moderation gate and the recomputeArticleIngestion
 * empty-content branch so the two can't drift: anything that wouldn't be submitted
 * must also be treated as "textDone" by the state machine, otherwise the article
 * gets trapped in Pending waiting for a moderation callback that will never come.
 */
export function articleHasText(title: string | null, content: string | null): boolean {
  const titleText = title?.trim() ?? '';
  const contentText = removeTags(content ?? '').trim();
  return titleText.length > 0 || contentText.length > 0;
}

/** Text verdicts older than this may not store a hash of the text they judged. */
export const ARTICLE_TEXT_VERDICT_HASHED_SINCE = new Date('2026-11-11T00:00:00Z');

/**
 * Whether a stored text verdict covers this title and content. A text-scan verdict carries the
 * scanned text's `textHash` in its result; an XGuard verdict carries `contentHash`.
 */
export function articleTextVerdictMatch(
  row: { contentHash: string | null; result: Prisma.JsonValue | null; updatedAt: Date },
  article: { title: string | null; content: string | null }
): 'current' | 'other' | 'legacy' | 'partial' {
  const result = row.result as {
    version?: unknown;
    textHash?: unknown;
    meta?: { inputCut?: unknown };
  } | null;
  // It did not judge all of the text; a resubmit would judge the same part.
  const cut = result?.version != null && result.meta?.inputCut === true;
  const stored =
    result?.version != null
      ? typeof result.textHash === 'string'
        ? result.textHash
        : null
      : row.contentHash;
  if (!stored) {
    if (row.updatedAt >= ARTICLE_TEXT_VERDICT_HASHED_SINCE) return 'other';
    return cut ? 'partial' : 'legacy';
  }
  const current =
    result?.version != null
      ? textScanTextHash({
          fields: articleTextScanFields(article.title, article.content),
          declared: {},
        })
      : hashContent(articleModerationText(article.title, article.content));
  if (stored !== current) return 'other';
  return cut ? 'partial' : 'current';
}

/**
 * Recompute Article.ingestion from ground truth (Image.ingestion + EntityModeration)
 * and drive associated status transitions.
 *
 * Single source of truth for article scan state. Call it after:
 * - Image scan webhooks (via updateArticleImageScanStatus)
 * - Text moderation webhooks (success or failure)
 * - Article upsert (to lock in Pending state)
 * - Backfill / reconcile per article
 *
 * Transitions handled:
 * - ingestion -> Scanned: sets contentScannedAt; if status == Processing, flips
 *   status to Published and sends the "article published" notification.
 * - ingestion -> Blocked/Error (all images terminal) while status == Processing:
 *   sends the "images blocked/failed" notification so the author can fix and
 *   resubmit. Status is left at Processing so the author can edit.
 * - ingestion -> Error while status is Published or Processing: starts an episode in
 *   `metadata.ingestionError` (see `ArticleIngestionErrorState`); `ingestionErrorNotification`
 *   tells a Published owner once per episode. The episode ends at Scanned or Blocked.
 */
export type RecomputeIngestionResult = {
  articleId: number;
  publishedNotificationUserId: number | null;
  problemsNotification: { userId: number; blockedImages: number; errorImages: number } | null;
  ingestionErrorNotification?: {
    userId: number;
    title: string;
    reason: string;
    imageProblem: boolean;
    enteredAt: number;
  } | null;
};

const recomputeImageSelect = {
  id: true,
  url: true,
  ingestion: true,
  nsfwLevel: true,
  blockedFor: true,
  needsReview: true,
  tosViolation: true,
  minor: true,
  poi: true,
} as const;

/** Its upload is absent: the scan found no file, or its `blob:` url was never uploaded. */
const isAbsentImage = (image: { ingestion: ImageIngestionStatus; url: string }) =>
  image.ingestion === ImageIngestionStatus.NotFound ||
  (image.ingestion === ImageIngestionStatus.Error && urlScheme(image.url) === 'blob');

const carriesImageHold = (image: {
  ingestion: ImageIngestionStatus;
  nsfwLevel: number;
  blockedFor: string | null;
  needsReview: string | null;
  tosViolation: boolean;
  minor: boolean;
  poi: boolean;
}) =>
  image.needsReview != null ||
  hasBlockMarker(image) ||
  image.tosViolation ||
  image.minor ||
  image.poi;

/**
 * In-transaction half of the ingestion state machine. Takes the advisory lock,
 * reads ground truth (image connections + EntityModeration + article fields),
 * derives the next ingestion state, and writes the Article row. Returns hints
 * for post-commit dispatch (search index queue + notifications) — those MUST be
 * run after commit via `dispatchArticleIngestionPostCommit`, otherwise Redis
 * queue / notification failures would roll back the state write.
 *
 * Exposed as a primitive so callers that need to combine ingestion recompute
 * with other writes (text-moderation webhook, updateArticleImageScanStatus) can
 * run everything under a single advisory-locked transaction. The advisory lock
 * is re-entrant within the same session, so taking it again here if the caller
 * already did is safe.
 */
export async function recomputeArticleIngestionInTx(
  tx: Prisma.TransactionClient,
  articleId: number,
  {
    allowUnblock = true,
  }: {
    /** false: an article at Blocked stays there, whatever its images and text now say. */
    allowUnblock?: boolean;
  } = {}
): Promise<RecomputeIngestionResult> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${articleId})`;
  // Held to commit, so a share link cannot be made between the go-live revoke below and the flip.
  await lockAccessTokens(tx, articleId);

  // --- Image side (content images + cover) ---
  //
  // Cover lives on `Article.coverId` and is *not* duplicated into
  // `ImageConnection`, so we have to read it separately and fold it into the
  // terminal-state counts. Without this, an article with zero content images
  // and a still-Pending cover would compute `imageDone=true` and flip to
  // `ingestion=Scanned`, publishing the article while its cover rating is
  // still unknown. A cover whose scan later resolves to R/X/XXX (or Blocked)
  // would then need the webhook-driven forward path to propagate — and any
  // missed or disabled webhook becomes a silent leak.
  //
  // Counting the cover here means:
  //   - cover still Pending → imageDone=false → ingestion=Pending → search
  //     index drops the article until the cover resolves.
  //   - cover Scanned/Blocked → contributes to imageDone; Blocked also
  //     escalates to `imageBlocked` so the article transitions to
  //     ingestion=Blocked (hidden from feed) instead of silently leaking.
  //   - cover changed on edit (new Pending image) → ingestion falls back to
  //     Pending automatically on the next recompute, no special-case save
  //     logic required.
  const connections = await tx.imageConnection.findMany({
    where: {
      entityId: articleId,
      entityType: ImageConnectionType.Article,
      ...connectionImageExists,
    },
    include: { image: { select: recomputeImageSelect } },
  });

  const current = await tx.article.findUniqueOrThrow({
    where: { id: articleId },
    select: {
      ingestion: true,
      status: true,
      publishedAt: true,
      userId: true,
      title: true,
      content: true,
      coverId: true,
      bannerId: true,
      moderatorNsfwLevel: true,
      metadata: true,
    },
  });
  const hold = await getContentLinkHold(tx, articleId);

  // The banner is gated exactly like the cover.
  const ownImageIds = articleOwnImageIds(current);
  const ownImages = ownImageIds.length
    ? await tx.image.findMany({
        where: { id: { in: ownImageIds } },
        select: recomputeImageSelect,
      })
    : [];

  const allImages = [...connections.map((c) => c.image), ...ownImages];
  const keptHidden = allImages.length
    ? new Set(
        (
          await tx.$queryRaw<{ id: number }[]>`SELECT i.id FROM "Image" i
              WHERE i.id IN (${Prisma.join(allImages.map((image) => image.id))})
                AND ${Prisma.raw(keptHiddenSqlText('i'))}`
        ).map((row) => row.id)
      )
    : new Set<number>();
  const images = allImages.filter((image) => !keptHidden.has(image.id));
  const imageStates: ImageIngestionStatus[] = images.map((image) => image.ingestion);

  // A missing image is left out for readers (only Scanned images are served), so it hides the
  // article only while it carries a hold a moderator has to clear.
  const isMissing = (image: (typeof images)[number]) =>
    isAbsentImage(image) && !carriesImageHold(image);

  const totalImages = imageStates.length;
  const scannedImages = imageStates.filter((s) => s === ImageIngestionStatus.Scanned).length;
  const blockedImages = imageStates.filter((s) => s === ImageIngestionStatus.Blocked).length;
  const missingImages = images.filter(isMissing).length;
  const errorImages = images.filter(
    (image) =>
      !isMissing(image) &&
      (image.ingestion === ImageIngestionStatus.Error ||
        image.ingestion === ImageIngestionStatus.NotFound)
  ).length;

  // A refused content url counts as a blocked image; a deferred one is applied below.
  const imageBlocked = blockedImages > 0 || !!hold?.refused.length;
  const imageError = errorImages > 0;
  const imageDone =
    totalImages === 0 ||
    scannedImages + blockedImages + errorImages + missingImages === totalImages;

  // --- Text moderation side ---
  const textModeration = await tx.entityModeration.findUnique({
    where: { entityType_entityId: { entityType: 'Article', entityId: articleId } },
    select: {
      status: true,
      blocked: true,
      contentHash: true,
      result: true,
      updatedAt: true,
      retryCount: true,
    },
  });

  // Articles with no text to scan (empty/null title AND content) can never
  // receive a moderation callback, so we must treat them as textDone here.
  // Also guards blocked/error on any stale EntityModeration row whose
  // content has since been emptied.
  const hasText = articleHasText(current.title, current.content);
  const textErrorStatuses: string[] = TEXT_MODERATION_RETRY_STATUSES;
  const textSucceeded = hasText && textModeration?.status === EntityModerationStatus.Succeeded;
  // Only on the way into Scanned: an article already there keeps what it has, so rows from before
  // verdicts carried a hash do not take it down on its next recompute.
  const verdictMatch =
    textSucceeded && textModeration && current.ingestion !== ArticleIngestionStatus.Scanned
      ? articleTextVerdictMatch(textModeration, current)
      : 'current';
  if (verdictMatch === 'legacy') logToAxiom({ type: 'info', name: 'article-verdict-unverifiable' });
  // A verdict for other text neither clears nor blocks it. One for part of this text blocks on a
  // hit in the part it judged, but cannot clear the rest.
  const verdictForThisText = verdictMatch === 'current' || verdictMatch === 'legacy';
  const textBlocked =
    textSucceeded &&
    (verdictForThisText || verdictMatch === 'partial') &&
    textModeration?.blocked === true;
  if (verdictMatch === 'partial' && !textBlocked)
    logToAxiom({ type: 'warning', name: 'article-verdict-input-cut', articleId });
  const textError =
    hasText && !!textModeration && textErrorStatuses.includes(textModeration.status);
  const textDone = !hasText || (textSucceeded && verdictForThisText);

  // --- Derive ingestion state (precedence documented on deriveArticleIngestionState) ---
  const hasModeratorOverride = current.moderatorNsfwLevel != null;

  const derived = deriveArticleIngestionState({
    imageBlocked,
    imageError,
    imageDone,
    textBlocked,
    textError,
    textDone,
    hasModeratorOverride,
  });
  const errorEpisode = readIngestionErrorState(current.metadata);
  const inErrorEpisode = current.ingestion === ArticleIngestionStatus.Error || !!errorEpisode;
  const inputHeld = images.some(
    (image) =>
      image.needsReview != null ||
      hasBlockMarker(image) ||
      (isAbsentImage(image) && !isMissing(image))
  );
  // A deferred url keeps the article off public, a moderator's rating included: it covers the
  // images it was given, not a url still waiting to be proved. An Error episode ends only past
  // unheld images: the retry job republishes unwatched, so it must not publish past one a
  // moderator has yet to clear.
  const computed =
    hold?.deferred.length && derived === ArticleIngestionStatus.Scanned
      ? ArticleIngestionStatus.Pending
      : inErrorEpisode && inputHeld && derived === ArticleIngestionStatus.Scanned
      ? ArticleIngestionStatus.Error
      : derived;
  const next =
    !allowUnblock && current.ingestion === ArticleIngestionStatus.Blocked
      ? ArticleIngestionStatus.Blocked
      : computed;

  const flipToPublished =
    next === ArticleIngestionStatus.Scanned && current.status === ArticleStatus.Processing;

  const setScannedAt =
    next === ArticleIngestionStatus.Scanned && current.ingestion !== ArticleIngestionStatus.Scanned;
  const flipPublishedAt = flipToPublished ? current.publishedAt ?? new Date() : null;

  // Raw SQL because Prisma's @updatedAt on Article.updatedAt fires on every
  // client-side update(), which would bump "Recently Updated" feed position
  // every time a scan webhook or the reconcile cron touches the row. Writing
  // only the scan-state columns via $executeRaw bypasses that.
  const setFragments: Prisma.Sql[] = [Prisma.sql`ingestion = ${next}::"ArticleIngestionStatus"`];
  if (setScannedAt) {
    setFragments.push(Prisma.sql`"contentScannedAt" = ${new Date()}`);
  }
  const startErrorEpisode =
    (current.status === ArticleStatus.Published || current.status === ArticleStatus.Processing) &&
    next === ArticleIngestionStatus.Error &&
    !inErrorEpisode;
  // At Error from before episodes were recorded: a silent one keeps the hold past this recompute.
  const recordSilentEpisode =
    !errorEpisode &&
    current.ingestion === ArticleIngestionStatus.Error &&
    next !== ArticleIngestionStatus.Scanned &&
    next !== ArticleIngestionStatus.Blocked;
  const episode: ArticleIngestionErrorState | null = startErrorEpisode
    ? { enteredAt: Date.now(), rounds: 0 }
    : recordSilentEpisode
    ? silentIngestionErrorState(Date.now())
    : errorEpisode;
  // A text check the retry job is still retrying is not yet a failure worth telling the owner of.
  const textSpent = hasText && textCheckSpentRetries(textModeration);
  const reason = articleIngestionErrorReason({
    errorImages,
    missingImages,
    textError: textSpent,
  });
  // Only a Published owner is told, once per episode, and never of a block or hold: the message says
  // only that a scan could not finish.
  const notifyErrorEpisode =
    !!episode &&
    !episode.silent &&
    !episode.notifiedAt &&
    next === ArticleIngestionStatus.Error &&
    current.status === ArticleStatus.Published &&
    !inputHeld &&
    !hold?.deferred.length &&
    !hold?.refused.length &&
    !!reason;
  const episodeWrite =
    episode && notifyErrorEpisode
      ? { ...episode, notifiedAt: Date.now() }
      : startErrorEpisode || recordSilentEpisode
      ? episode
      : null;
  if (episodeWrite) {
    setFragments.push(
      Prisma.sql`metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{ingestionError}', ${JSON.stringify(
        episodeWrite
      )}::jsonb)`
    );
  } else if (
    errorEpisode &&
    (next === ArticleIngestionStatus.Scanned || next === ArticleIngestionStatus.Blocked)
  ) {
    setFragments.push(Prisma.sql`metadata = metadata - 'ingestionError'`);
  }
  if (flipToPublished) {
    setFragments.push(Prisma.sql`status = ${ArticleStatus.Published}::"ArticleStatus"`);
    setFragments.push(Prisma.sql`"publishedAt" = ${flipPublishedAt}`);
    // A link made for the draft must not reopen it after a later unpublish.
    await revokeActiveAccessTokens('Article', articleId, tx);
  }
  await tx.$executeRaw`
    UPDATE "Article"
    SET ${Prisma.join(setFragments, ', ')}
    WHERE id = ${articleId}
  `;

  // Populate post-commit hints. Each notification dedupes by its key (the Error one also by
  // `episode.notifiedAt`), so repeated recomputes are safe.
  let publishedNotificationUserId: number | null = null;
  let problemsNotification: { userId: number; blockedImages: number; errorImages: number } | null =
    null;

  if (flipToPublished) {
    publishedNotificationUserId = current.userId;
  } else if (
    current.status === ArticleStatus.Processing &&
    imageDone &&
    (next === ArticleIngestionStatus.Blocked || next === ArticleIngestionStatus.Error) &&
    (blockedImages > 0 || errorImages > 0)
  ) {
    // Fire once all images are terminal and at least one is problematic.
    // No ingestion-transition guard: if an early image blocks, ingestion
    // moves to Blocked before the remaining Pending images finish; by the
    // time they do, ingestion is unchanged and a transition check would
    // miss the notification.
    problemsNotification = {
      userId: current.userId,
      blockedImages,
      errorImages,
    };
  }

  const ingestionErrorNotification =
    episode && notifyErrorEpisode && reason
      ? {
          userId: current.userId,
          title: current.title,
          reason,
          imageProblem: errorImages > 0,
          enteredAt: episode.enteredAt,
        }
      : null;

  return {
    articleId,
    publishedNotificationUserId,
    problemsNotification,
    ingestionErrorNotification,
  };
}

/**
 * Post-commit side effects for `recomputeArticleIngestionInTx`. Must run after
 * the transaction commits so that:
 *   - the search-index indexer reads committed state when it dequeues the id,
 *   - notification failures don't roll back the ingestion state write.
 *
 * Search index queue and notifications dedupe on their own, so calling this
 * twice for the same result is safe.
 */
export async function dispatchArticleIngestionPostCommit(
  result: RecomputeIngestionResult
): Promise<void> {
  const {
    articleId,
    publishedNotificationUserId,
    problemsNotification,
    ingestionErrorNotification,
  } = result;

  // Sync search index — the index filters on ingestion = 'Scanned', so any
  // ingestion state change must be reflected (add when Scanned, remove otherwise).
  await articlesSearchIndex.queueUpdate(
    [{ id: articleId, action: SearchIndexUpdateQueueAction.Update }],
    { reason: 'ingestion' }
  );

  if (publishedNotificationUserId !== null) {
    await createNotification({
      userId: publishedNotificationUserId,
      category: NotificationCategory.System,
      type: 'system-message',
      key: `article-published-${articleId}`,
      details: {
        message: `Your article has been published successfully!`,
        url: `/articles/${articleId}`,
      },
    }).catch((e) => handleLogError(e, 'article-ingestion-published-notification', { articleId }));
  }

  if (problemsNotification) {
    const { userId, blockedImages, errorImages } = problemsNotification;
    await createNotification({
      userId,
      category: NotificationCategory.System,
      type: 'system-message',
      key: `article-images-blocked-${articleId}`,
      details: {
        message: `Your article cannot be published: ${
          blockedImages > 0
            ? `${blockedImages} image(s) blocked (policy violation)`
            : `${errorImages} image(s) failed to scan`
        }. Please remove or replace these images and resubmit.`,
        url: `/articles/${articleId}/edit`,
      },
    }).catch((e) => handleLogError(e, 'article-ingestion-problems-notification', { articleId }));
  }

  if (ingestionErrorNotification) {
    const { userId, title, reason, imageProblem, enteredAt } = ingestionErrorNotification;
    await createNotification({
      userId,
      category: NotificationCategory.System,
      type: 'system-message',
      // One per Error episode: retry rounds do not start a new one.
      key: `article-ingestion-error-${articleId}-${enteredAt}`,
      details: {
        message: `Your article "${title}" is hidden from the public because its safety scan could not finish: ${reason}. We will retry automatically over the next few days. ${
          imageProblem
            ? 'To fix it now, edit the article and replace or remove the affected images.'
            : 'If it is still hidden after a few days, contact support.'
        }`,
        url: imageProblem ? `/articles/${articleId}/edit` : `/articles/${articleId}`,
      },
    }).catch((e) => handleLogError(e, 'article-ingestion-error-notification', { articleId }));
  }

  // Owner re-disputed during a Rescan (gate blocked on `ingestion != Scanned`)
  // and the scan has now settled — re-evaluate the auto-approve gate. The
  // helper is fully self-contained and never throws.
  await maybeAutoResolveDisputeAfterScan(articleId);
}

export async function recomputeArticleIngestion(articleId: number): Promise<void> {
  const result = await dbWrite.$transaction(
    async (tx) => recomputeArticleIngestionInTx(tx, articleId),
    {
      timeout: 30000,
      maxWait: 10000,
    }
  );
  await dispatchArticleIngestionPostCommit(result);
}

/**
 * Moderator override for a single article image stuck at Error/Blocked. Reuses
 * `resolveIngestionError` to set the level + lock + `ingestion=Scanned`, then
 * recomputes the article so it leaves Error/Blocked and re-queues the search
 * index. Works for Blocked images too — un-blocking a policy-blocked image is an
 * intentional moderator decision, and the resulting lock keeps a later article
 * rescan from ever re-queuing the image (`rescanArticle` skips locked images).
 */
export async function resolveArticleImageScan({
  articleId,
  imageId,
  nsfwLevel,
  userId,
  csamReview,
}: {
  articleId: number;
  imageId: number;
  nsfwLevel: NsfwLevel;
  userId: number;
  csamReview: boolean;
}): Promise<void> {
  // Guard against a mistyped/cross-article imageId silently overriding an
  // unrelated image: the image must be this article's cover or one of its
  // content-image connections.
  const [article, connection] = await Promise.all([
    dbRead.article.findUnique({
      where: { id: articleId },
      select: { coverId: true, bannerId: true },
    }),
    dbRead.imageConnection.findFirst({
      where: { entityId: articleId, entityType: ImageConnectionType.Article, imageId },
      select: { imageId: true },
    }),
  ]);
  if (!article) throw throwNotFoundError(`No article with id ${articleId}`);
  if (!articleOwnImageIds(article).includes(imageId) && !connection)
    throw throwBadRequestError(`Image ${imageId} does not belong to article ${articleId}`);

  await resolveIngestionError({ id: imageId, nsfwLevel, userId, csamReview });
  await recomputeArticleIngestion(articleId);
  await articlesSearchIndex.queueUpdate(
    [{ id: articleId, action: SearchIndexUpdateQueueAction.Update }],
    { reason: 'image-scan' }
  );
}

const RESCAN_LIMIT = 3;
const RESCAN_WINDOW_SECONDS = CacheTTL.day; // 24 hours
/** When the oldest of `attempts` (epoch ms) leaves the window and frees a rescan. */
const rescanFreesAt = (attempts: number[]) => Math.min(...attempts) + RESCAN_WINDOW_SECONDS * 1000;

const rescanImageSelect = {
  id: true,
  url: true,
  type: true,
  userId: true,
  ingestion: true,
  nsfwLevel: true,
  nsfwLevelLocked: true,
  blockedFor: true,
  needsReview: true,
} as const;

/**
 * Whether an article rescan may re-queue this image. Skipped: one still in flight; a locked
 * rating, which is a moderator's override; a blocked image, since a clean scan result would lift
 * the block, which only a moderator decides; an image awaiting review, whose flag a clean scan
 * result could clear; and an image someone other than the article's author owns, which the author
 * has no say over.
 */
function canRescanArticleImage(
  image: {
    userId: number;
    ingestion: ImageIngestionStatus;
    nsfwLevel: number;
    nsfwLevelLocked: boolean;
    blockedFor: string | null;
    needsReview: string | null;
  },
  articleUserId: number
) {
  return (
    image.userId === articleUserId &&
    image.ingestion !== ImageIngestionStatus.Pending &&
    !image.nsfwLevelLocked &&
    image.needsReview === null &&
    !hasBlockMarker(image)
  );
}

/**
 * `canRescanArticleImage` as the Rescan write's filter, so a block or review flag that lands after
 * the row was read is not overwritten: the scan result would then clear it. Change the two together.
 */
const rescanArticleImageWhere = (articleUserId: number): Prisma.ImageWhereInput => ({
  userId: articleUserId,
  nsfwLevelLocked: false,
  needsReview: null,
  AND: [{ ingestion: { not: ImageIngestionStatus.Pending } }, noBlockMarkerWhere()],
});

/** Flips the images still eligible on the primary to Rescan; returns the ids it flipped. */
async function markArticleImagesForRescan(imageIds: number[], articleUserId: number) {
  if (!imageIds.length) return new Set<number>();
  const flipped = await dbWrite.image.updateManyAndReturn({
    where: { id: { in: imageIds }, ...rescanArticleImageWhere(articleUserId) },
    data: { ingestion: ImageIngestionStatus.Rescan },
    select: { id: true },
  });
  return new Set(flipped.map(({ id }) => id));
}

/**
 * `metadata` for a write that moves an article off Error without a recompute: one at Error keeps
 * its episode, or gets a silent one when it has none, so the review hold still applies when the
 * article settles.
 */
export const keepErrorEpisodeSql = (now: number) => Prisma.sql`metadata = CASE
  WHEN ingestion = ${ArticleIngestionStatus.Error}::"ArticleIngestionStatus"
    AND metadata->'ingestionError' IS NULL
  THEN jsonb_set(COALESCE(metadata, '{}'::jsonb), '{ingestionError}', ${JSON.stringify(
    silentIngestionErrorState(now)
  )}::jsonb)
  ELSE metadata
END`;

export async function markArticleForRescan(
  db: Pick<Prisma.TransactionClient, '$executeRaw'>,
  id: number
) {
  await db.$executeRaw`
    UPDATE "Article"
    SET ingestion = ${ArticleIngestionStatus.Rescan}::"ArticleIngestionStatus",
        "scanRequestedAt" = ${new Date()},
        "contentScannedAt" = NULL,
        ${keepErrorEpisodeSql(Date.now())}
    WHERE id = ${id}
  `;
}

/** Content, cover and banner images, read from the primary: a block that landed seconds ago must not read as unblocked. */
async function articleRescanCandidates(article: {
  id: number;
  coverId: number | null;
  bannerId: number | null;
}) {
  const connections = await dbWrite.imageConnection.findMany({
    where: {
      entityId: article.id,
      entityType: ImageConnectionType.Article,
      ...connectionImageExists,
    },
    include: { image: { select: rescanImageSelect } },
  });
  // Cover and banner live on `Article`, not in `ImageConnection`.
  const ownImageIds = articleOwnImageIds(article);
  const ownImages = ownImageIds.length
    ? await dbWrite.image.findMany({
        where: { id: { in: ownImageIds } },
        select: rescanImageSelect,
      })
    : [];
  const candidates = connections.map((conn) => conn.image);
  for (const own of ownImages)
    if (!candidates.some((image) => image.id === own.id)) candidates.push(own);
  return candidates;
}

type RescanImage = Prisma.ImageGetPayload<{ select: typeof rescanImageSelect }>;

/** Re-queues, at low priority, the images `canRescanArticleImage` allows; returns those it sent. */
async function rearmArticleImages(images: RescanImage[], articleUserId: number, name: string) {
  const flipped = await markArticleImagesForRescan(
    images.filter((image) => canRescanArticleImage(image, articleUserId)).map((image) => image.id),
    articleUserId
  );
  const sent = images.filter((image) => flipped.has(image.id));
  enqueueImageIngestion({ images: sent, name, userId: articleUserId, lowPriority: true });
  return sent;
}

/**
 * One retry round for an article at ingestion Error: re-queues its Error images, and its NotFound
 * ones when `includeNotFound`. Sends nothing, and says `deferred`, when the eligible images exceed
 * `budget`, unless `budget` is the whole tick's (`fullBudget`), which then takes the first ones.
 * An Error image whose file is confirmed gone (`findAbsentImages`) is set NotFound instead, since a
 * scan of it can only fail again; `gone` counts them, and the caller recomputes the article.
 */
export async function retryArticleErrorImages({
  article,
  includeNotFound,
  budget,
  fullBudget,
  absentImages = findAbsentImages,
}: {
  article: { id: number; userId: number; coverId: number | null; bannerId: number | null };
  includeNotFound: boolean;
  budget: number;
  fullBudget: boolean;
  absentImages?: (images: { id: number; url: string }[]) => Promise<Set<number>>;
}): Promise<{ sent: number; deferred: boolean; gone: number }> {
  const failed = (await articleRescanCandidates(article)).filter(
    (image) =>
      (image.ingestion === ImageIngestionStatus.Error ||
        (includeNotFound && image.ingestion === ImageIngestionStatus.NotFound)) &&
      canRescanArticleImage(image, article.userId)
  );
  if (failed.length > budget && !fullBudget) return { sent: 0, deferred: true, gone: 0 };
  const batch = failed.slice(0, budget);
  const absent = await absentImages(
    batch.filter((image) => image.ingestion === ImageIngestionStatus.Error)
  );
  const gone = await markArticleImagesNotFound([...absent], article.userId);
  const sent = await rearmArticleImages(
    batch.filter((image) => !absent.has(image.id)),
    article.userId,
    'article-ingestion-error-retry'
  );
  return { sent: sent.length, deferred: false, gone: gone.size };
}

/** Sets NotFound on the images still at Error and still eligible (`rescanArticleImageWhere`); returns the ids it set. */
async function markArticleImagesNotFound(imageIds: number[], articleUserId: number) {
  if (!imageIds.length) return new Set<number>();
  const set = await dbWrite.image.updateManyAndReturn({
    where: {
      id: { in: imageIds },
      ...rescanArticleImageWhere(articleUserId),
      ingestion: ImageIngestionStatus.Error,
    },
    data: { ingestion: ImageIngestionStatus.NotFound },
    select: { id: true },
  });
  return new Set(set.map(({ id }) => id));
}

/**
 * Rescan an article: re-queue its content images (see `canRescanArticleImage`) and re-submit
 * text moderation.
 *
 * Resets ingestion to Rescan, clears contentScannedAt, and lets the normal
 * webhook flow (image scan + text moderation) drive the article back to a
 * terminal ingestion state via recomputeArticleIngestion.
 */
export async function rescanArticle({
  id,
  isModerator,
  csamReview = false,
}: GetByIdInput & { isModerator?: boolean; csamReview?: boolean }): Promise<void> {
  // --- Rate limit (owners only, mods bypass) ---
  const cacheKey = `${REDIS_KEYS.ARTICLE.RESCAN}:${id}` as const;
  if (!isModerator) {
    const attempts = (await redis.packed.get<number[]>(cacheKey)) ?? [];
    const cutoff = Date.now() - RESCAN_WINDOW_SECONDS * 1000;
    const recentAttempts = attempts.filter((t) => t > cutoff);

    if (recentAttempts.length >= RESCAN_LIMIT)
      throwRateLimited(
        rateLimitMetaUntil(rescanFreesAt(recentAttempts)),
        `This article can only be rescanned ${RESCAN_LIMIT} times per day. Please try again later.`
      );
  }

  // --- Fetch article ---
  const db = await getDbWithoutLag('article', id);
  const article = await db.article.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      content: true,
      title: true,
      coverId: true,
      bannerId: true,
      status: true,
      scheduledAt: true,
    },
  });
  if (!article) throw throwNotFoundError(`No article with id ${id}`);
  if (article.content)
    await assertArticleContentUrlsUsable({
      articleId: id,
      content: article.content,
      storedContent: article.content,
      userId: article.userId,
      ownerId: article.userId,
    });

  // --- Reset ingestion state ---
  // Raw SQL to avoid bumping Article.updatedAt — a rescan is not a user-edit
  // and shouldn't reorder the "Recently Updated" feed.
  await markArticleForRescan(dbWrite, id);
  await preventReplicationLag('article', id);
  await preventReplicationLag('userArticles', article.userId);

  // Remove from search index immediately — article should not be searchable while rescanning.
  await articlesSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }], {
    reason: 'edit',
  });

  // --- Re-link content images (picks up new images, queues Pending ones) ---
  if (article.content) {
    await linkArticleContentImages({
      articleId: id,
      content: article.content,
      userId: article.userId,
      ownerId: article.userId,
      addedUrls: new Set(),
      coverId: article.coverId,
      bannerId: article.bannerId,
    });
  }

  // --- Re-queue already-processed images for rescan ---
  let candidates = await articleRescanCandidates(article);
  // A rescan, the owner's included, skips what is withheld from its caller.
  const withheld = await withheldImageIds(
    candidates.map((image) => image.id),
    { csamReview }
  );
  candidates = candidates.filter((image) => !withheld.has(image.id));
  // Mark re-queued images non-terminal so the article reads as in-progress
  // (allComplete=false) and the status poll keeps running until they resolve.
  await rearmArticleImages(candidates, article.userId, 'article-rescan-image');

  // --- Force a fresh text moderation scan ---
  // `forceRescan: true` bypasses the contentHash dedup in
  // `createXGuardModerationRequest` so a moderator-initiated rescan
  // produces a new orchestrator workflow even when the article's text
  // is unchanged.
  if (
    article.content &&
    (isPublicArticle(article) || (await isSharedArticle(id, article.status)))
  ) {
    const textForModeration = articleModerationText(article.title, article.content);

    await submitTextModerationOrScan({
      entityType: 'Article',
      entityId: id,
      force: true,
      xguard: () =>
        submitTextModeration({
          entityType: 'Article',
          entityId: id,
          content: textForModeration,
          labels: ['nsfw'],
          recordForReview: true,
          forceRescan: true,
          rearmRetries: true,
        }),
    }).catch((e) => {
      logToAxiom({
        type: 'error',
        name: 'article-rescan-text-moderation',
        message: (e as Error).message,
        articleId: id,
      });
    });
  }

  // --- Record rate limit attempt ---
  const attempts = (await redis.packed.get<number[]>(cacheKey)) ?? [];
  attempts.push(Date.now());
  const cutoff = Date.now() - RESCAN_WINDOW_SECONDS * 1000;
  await redis.packed.set(
    cacheKey,
    attempts.filter((t) => t > cutoff)
  );
  await redis.expire(cacheKey, RESCAN_WINDOW_SECONDS);

  // --- Lock ingestion state ---
  // Covers articles with no content and no images, where no webhook will fire
  // to advance state back to Scanned.
  await recomputeArticleIngestion(id).catch((e) =>
    handleLogError(e, 'article-rescan-recompute', { articleId: id })
  );

  // --- Log for observability ---
  logToAxiom({
    type: 'info',
    name: 'article-rescan',
    articleId: id,
    imageCount: candidates.length,
    isModerator,
  });
}

/**
 * Retry scanning a single article image (owner or moderator). Re-queuing an
 * image runs it back through `ingestImage`, which re-fetches the blob — so a
 * transient `NotFound` (or `Error`) cover/content image can recover without
 * re-uploading. The scan webhook (`fanOutArticleImageUpdates`) recomputes the
 * article on completion for both cover and connection images, so no manual
 * recompute is needed here.
 */
export async function rescanArticleImage({
  articleId,
  imageId,
  userId,
  isModerator,
  csamReview = false,
}: {
  articleId: number;
  imageId: number;
  userId: number;
  isModerator?: boolean;
  csamReview?: boolean;
}): Promise<void> {
  const db = await getDbWithoutLag('article', articleId);
  const article = await db.article.findUnique({
    where: { id: articleId },
    select: { userId: true, coverId: true, bannerId: true },
  });
  if (!article) throw throwNotFoundError(`No article with id ${articleId}`);
  if (article.userId !== userId && !isModerator)
    throw throwAuthorizationError('You cannot perform this action');

  // Image must belong to the article: its cover, its banner or a content-image connection.
  const belongs =
    articleOwnImageIds(article).includes(imageId) ||
    !!(await dbRead.imageConnection.findFirst({
      where: { entityId: articleId, entityType: ImageConnectionType.Article, imageId },
      select: { imageId: true },
    }));
  if (!belongs)
    throw throwBadRequestError(`Image ${imageId} does not belong to article ${articleId}`);
  if (isModerator) await assertMayLoosenImages([imageId], { csamReview });

  // --- Rate limit (owners only, mods bypass) ---
  const cacheKey = `${REDIS_KEYS.ARTICLE.RESCAN}:image:${imageId}` as const;
  if (!isModerator) {
    const attempts = (await redis.packed.get<number[]>(cacheKey)) ?? [];
    const cutoff = Date.now() - RESCAN_WINDOW_SECONDS * 1000;
    const recentAttempts = attempts.filter((t) => t > cutoff);
    if (recentAttempts.length >= RESCAN_LIMIT)
      throwRateLimited(
        rateLimitMetaUntil(rescanFreesAt(recentAttempts)),
        `This image can only be rescanned ${RESCAN_LIMIT} times per day. Please try again later.`
      );
  }

  const image = await dbWrite.image.findUnique({
    where: { id: imageId },
    select: rescanImageSelect,
  });
  if (!image) throw throwNotFoundError(`No image with id ${imageId}`);

  // An image already scanning needs nothing; any other refusal is the caller's to hear, and costs
  // no attempt.
  const refused = () =>
    throwBadRequestError(
      'This image cannot be rescanned from the article. Remove it from the article if it is not needed.'
    );
  // The owner is refused a withheld image exactly as any other image the article cannot rescan.
  const withheldFromOwner =
    !isModerator && (await withheldImageIds([imageId], { csamReview })).has(imageId);
  if (!canRescanArticleImage(image, article.userId) || withheldFromOwner) {
    if (image.ingestion === ImageIngestionStatus.Pending) return;
    throw refused();
  }

  // Flip to Rescan so the image is no longer terminal: getArticleScanStatus
  // then reports the article as in-progress (allComplete=false), which resumes
  // the 15s status poll so the eventual result loads without a manual refresh.
  const flipped = await markArticleImagesForRescan([image.id], article.userId);
  if (!flipped.has(image.id)) throw refused();
  enqueueImageIngestion({
    images: [image],
    name: 'article-rescan-image',
    userId: article.userId,
    lowPriority: true,
  });

  const attempts = (await redis.packed.get<number[]>(cacheKey)) ?? [];
  attempts.push(Date.now());
  const cutoff = Date.now() - RESCAN_WINDOW_SECONDS * 1000;
  await redis.packed.set(
    cacheKey,
    attempts.filter((t) => t > cutoff)
  );
  await redis.expire(cacheKey, RESCAN_WINDOW_SECONDS);

  logToAxiom({
    type: 'info',
    name: 'article-rescan-image',
    articleId,
    imageId,
    isModerator,
  });
}

/** The seeded `civitai official` tag, or undefined until the row exists. */
export const getOfficialArticleTag = async () => {
  const systemTags = await getSystemTags();
  return systemTags.find((tag) => tag.name === OFFICIAL_ARTICLE_TAG.name);
};

// Article tags attach by NAME through `connectOrCreate`, so any client can send this string;
// drop it for every caller.
const withoutOfficialArticleTag = (
  tags: UpsertArticleInput['tags'],
  officialTag: { id: number } | undefined
) =>
  tags?.filter(
    (tag) =>
      tag.name.toLowerCase().trim() !== OFFICIAL_ARTICLE_TAG.name &&
      (!officialTag || tag.id !== officialTag.id)
  ) ?? undefined;

// `tagId` is resolved by the caller before its transaction opens: the lookup is a Redis read.
// Not `tag.service.addTags`/`disableTags`: neither takes a transaction client, and `disableTags`
// has no article branch.
const writeOfficialArticleTag = async ({
  articleId,
  tagId,
  isOfficial,
  db,
}: {
  articleId: number;
  tagId: number;
  isOfficial: boolean;
  db: Pick<Prisma.TransactionClient, 'tagsOnArticle'>;
}) => {
  if (isOfficial)
    await db.tagsOnArticle.createMany({ data: [{ articleId, tagId }], skipDuplicates: true });
  else await db.tagsOnArticle.deleteMany({ where: { articleId, tagId } });
};

/**
 * Mark an article as published by Civitai, or take that mark off.
 *
 * Mirrors `setModelOfficial` (model.service.ts), down to the moderator check: this is a
 * provenance claim, so the authority has to be a permission the user cannot give themselves.
 * Unlike the model, the `civitai official` tag is derived from the column, never the other
 * way round (see `withoutOfficialArticleTag`).
 *
 * 🔴 The `isModerator` argument is passed by the caller, so it is only as true as the
 * caller. The router mounts this on `moderatorProcedure`; keep it there. Do not add a
 * second caller that computes this flag from anything a request body carries.
 */
export const setArticleOfficial = async ({
  id,
  isOfficial,
  isModerator,
}: SetArticleOfficialInput & { isModerator: boolean }) => {
  if (!isModerator) throw throwAuthorizationError();

  const article = await dbRead.article.findUnique({ where: { id }, select: { id: true } });
  if (!article) throw throwNotFoundError(`No article with id ${id}`);

  const officialTag = await getOfficialArticleTag();
  const updated = await dbWrite.$transaction(async (tx) => {
    const row = await tx.article.update({
      where: { id },
      data: { isOfficial },
      select: { id: true, isOfficial: true },
    });
    if (officialTag)
      await writeOfficialArticleTag({ articleId: id, tagId: officialTag.id, isOfficial, db: tx });
    return row;
  });

  // The index document spreads `articleDetailSelect`, which now carries `isOfficial`, so
  // a stale document would keep serving the old provenance to search.
  await articlesSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }], {
    reason: 'edit',
  });

  return updated;
};
