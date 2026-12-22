import { modelFaceReader } from '~/server/utils/browsing-level';
import { collectionItemAddedByIdForViewer } from '~/server/utils/collection-item-adder';
import { generationDataGateActive } from '~/shared/utils/generation-data-access';
import { assertGenerationDataAccess } from '~/server/utils/generation-data-access';
import {
  SONGS_UNAVAILABLE_MESSAGE,
  songAllowsRemix,
} from '~/shared/form-graph/generation/audio/song-metadata';
import { tagLevelRecomputeSql } from '~/server/utils/tag-level-recompute-sql';
import { rerateSongOfRatedCover, rerateSongSafely } from '~/server/services/audio-scan/song-rating';
import { fallbackUserImageColumn } from '~/server/services/profile-picture-fallback.sql';
import {
  assertMayLoosenImages,
  assertMayLoosenImagesAs,
  loosensImageLevel,
  loosensImageLevelSql,
} from '~/server/services/moderator-withheld.service';
import { reviewOfImageSql } from '~/server/services/creator-service-review-image-sql';
import { modelNotWithheldSql } from '~/server/utils/model-withheld';
import { ilikeContains } from '~/server/utils/ilike';
import {
  ownerViewerId,
  isSessionOrFullUserKey,
  ownerOrModeratorViewer,
  withModeratorRightsFor,
} from '~/server/auth/full-user-credential';
import { credentialLogFields, type RequestCredential } from '~/server/auth/request-credential';
import { Prisma } from '@prisma/client';
import { moderatorWithheldSql, notWithheldTargetSql } from '@civitai/shared/retracted-media-tier';
import { heldGalleryImageSql } from '~/server/utils/held-gallery-level.sql';
import { decreaseDate } from '~/utils/date-helpers';
import {
  BlocklistStoreError,
  blocklistCall,
  canCheckBlockedImageHash,
  getIsImageBlocked,
} from '~/server/services/blocked-image-hash';
import { pendingViewerImageSql } from '~/server/services/collection-review.sql';
import type { EventViewer } from '~/server/events/event-access';
import { TRPCError } from '@trpc/server';
import {
  assertMediaPresentForPublish,
  MediaPresence,
  type MediaProbeAnswer,
  summarizeProbeError,
} from '@civitai/shared';
import { ingestionResolveRefusal } from '@civitai/shared/image-ingestion';
import { mirrorBlockedHashesSql, NEWEST_BLOCKLIST_ROW_SQL } from '@civitai/shared/held-media';
import { randomUUID } from 'crypto';
import { chunk, countBy, isEqual, uniq, uniqBy } from 'lodash-es';
import {
  MINOR_CLEARED_ACTIVITY,
  MINOR_KEPT_ACTIVITY,
  MINOR_PLAIN_ACCEPT_CLEARS_AT,
  MINOR_QUEUE_REVIEW_DETAILS,
  MINOR_REVIEW_QUEUE,
  ownerSelfFlagUnruledSql,
  unansweredMinorReviewRequestSql,
} from '@civitai/shared/minor-review-activity';
import {
  filterViewableModelVersions,
  modelVersionVisibilitySelect,
} from '~/server/services/model-version-visibility.service';
import {
  clearReviewFlagsOnBlock,
  keepPendingAppealFlags,
} from '~/server/services/image-appeal-flag';
import type { SessionUser } from '~/types/session';
import { env } from '~/env/server';
import {
  isTrustedOrchestratorUrl,
  logHostOf,
} from '~/server/services/orchestrator/trusted-blob-url';
import type { VotableTagModel } from '~/libs/tags';
import { clickhouse } from '~/server/clickhouse/client';
import { clickhouseMetrics } from '~/server/clickhouse/metrics-client';
import { toClickhouseInt64 } from '~/server/clickhouse/int64';
import {
  feedRequestCapture,
  type CapturableSearchInput,
} from '~/server/services/feed-request-capture.service';
import {
  CURSOR_UNPARSED,
  DEEP_OFFSET,
  feedPageLimit,
  unsupportedSortMessage,
} from '~/server/services/feed-shadow.service';
import { resolveJumpTo } from '~/shared/utils/jump-to-month';
import { imageForViewer, ownerVisibleBlockedFor } from '~/shared/utils/image-blocked';
import {
  countUnservedAnswer,
  feedHydrateQuery,
  feedPrimaryAvailable,
  fetchFeedPrimary,
  hydrateWithReadRescue,
  serveFromFeed,
  topUpFeedPage,
  type FeedPrimaryRoute,
} from '~/server/services/feed-primary.service';
import { isFeedCursor } from '~/server/common/feed-cursor';
import { CacheTTL } from '~/server/common/constants';
import {
  FOLLOWED_TREE_TOP_UP_CALLS,
  feedFollowList,
  followedFeedTreeExclusion,
  followsOfficial,
} from '~/server/events/tree-farm/followed-feed';
import {
  hasBlockMarker,
  hasBlockMarkerSql,
  imageNotRestrictedSql,
  imageRestrictedSql,
  imageHasMetaSql,
  imageReviewedSql,
  ownerTabImageSql,
  isMinorMatureImage,
  keepPermanentScanFailureSql,
  notHeldForReviewSql,
  notHeldForReviewWhere,
  pendingLevelImageSql,
  pendingOthersImageConditions,
  servableLevelWhere,
  KNIGHTS_VOTE_NSFW_LEVEL_REASON,
  minorMatureImageVisibleSql,
  liftedBlockedForSql,
  liftedIngestionSql,
  liftedNeedsReviewSql,
  reviewKeyAfterSql,
  liftedNsfwLevelSql,
  liftedNsfwLevelLockedSql,
  liftKeptBlockedSql,
  liftAppliedRuleBlockSql,
  csamBlockedSql,
  liftableByUnblock,
  liftableByUnblockSql,
  CSAM_REVIEW_FLAG,
  unblockedMetadataSql,
  scanKeepsRowSql,
  blockedMediaListConditions,
  RESCAN_OF_SCANNED_KEY,
  RESTORED_SCAN_DROPPED_KEYS,
  rescanOfScannedSql,
  ownerCsamMarkedColumnSql,
  type ScanFailureKind,
  type ScanFailureReason,
} from '~/server/common/image-visibility';
import {
  BLOCKED_IMAGE_DELETE_QUEUE,
  LIFT_KEPT_ACTIVITY,
  ratingRecordedUnderGrace,
} from '@civitai/shared/account-deletion-grace';
import {
  PRIOR_INGESTION_KEY,
  PRIOR_NSFW_LEVEL_KEY,
  PRIOR_NSFW_LOCKED_KEY,
} from '~/server/utils/image-removal-mode';
import {
  assertImageVisibleToViewer,
  canSeeSongs,
  entityImageVisibilityConditions,
  getVisibleSongIds,
  songsHiddenSql,
  imageBlockedForConditions,
  reportListedImageSql,
  withoutHiddenSongs,
  reviewedGalleryImageConditions,
  imageVisibilityConditions,
  isReviewImageBlockedForViewer,
} from '~/server/services/image-visibility.service';
import {
  actsAsModerator,
  type MediaViewer,
  viewerCanSeeImageMedia,
  viewerCanSeeSourceMedia,
  withoutMediaReferences,
} from '~/server/utils/image-media-visibility';
import {
  BlockedReason,
  ImageSort,
  NewOrderDamnedReason,
  NotificationCategory,
  NsfwLevel,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import { ownTabOrderBy } from '~/server/services/image-own-tab-order';
import { getImageGenerationProcess } from '~/server/common/model-helpers';
import { dbRead, dbWrite } from '~/server/db/client';
import { evictHomeBlocksForImages } from '~/server/services/home-block-cache.service';
import {
  getDbWithoutLag,
  getDbWithoutLagBatch,
  preventReplicationLag,
} from '~/server/db/db-lag-helpers';
import { datapacketDbRead } from '~/server/db/datapacketDb';
import { pgDbRead, pgDbWrite } from '~/server/db/pgDb';
import {
  dailyChallengeConfig,
  parseJudgeScore,
  type JudgeScore,
} from '~/server/games/daily-challenge/daily-challenge.utils';
import { poolCounters } from '~/server/games/new-order/utils';
import { isV1KnightsLive } from '~/server/games/new-order/v1-gate';
import { logToAxiom, safeError } from '~/server/logging/client';
import { LIFT_RULE_BLOCKED_ACTIVITY } from '@civitai/shared/rule-hold-review';
import { flagImagesForCsamReview } from '~/server/services/csam-image-review';
import { csamHeldImageSql } from '@civitai/shared/csam-held';
import { withSpan } from '~/server/utils/otel-helpers';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import { isStatementTimeout } from '~/server/utils/statement-timeout';
import {
  classifyMetricHash,
  createMetricRefresher,
  imageMetricsSwrEnabled,
  resolveMetricsStaleWhileRevalidate,
  type MetricRefresher,
} from '~/server/services/image-metrics-swr';
import { readsDedicatedImageMetricsClickhouse } from '~/server/services/image-metrics-clickhouse';
import {
  countCacheOnlyImageMetricsRead,
  imageMetricsAnonGuardEnabled,
  imageMetricsBreakerOpen,
  imageMetricsGuardEnabled,
  runGuardedImageMetricsRead,
  withGuardedReadAbortSignal,
  type ImageMetricsReadMode,
} from '~/server/services/image-metrics-guard';
import { postMetrics } from '~/server/metrics';
import {
  imageScanSubmittedCounter,
  leakingContentCounter,
  registerCounter,
  registerCounterWithLabels,
} from '~/server/prom/client';
import { getNewCreatorUserIds } from '~/server/services/new-creators.service';
import { imageOnSiteSql, isImageMetaOnSite } from '~/server/utils/image-onsite';
import { stripImageForInfiniteWire } from '~/server/utils/image-infinite-wire';
import { deriveUnmatchedResources } from '~/server/utils/unmatched-resources';
import { pickClientImageColumns } from '~/server/utils/image-columns';
import { getEntityOwnerId } from '~/server/services/entity-owner.service';
import {
  getBaseModelFromResources,
  getUserFollows,
  imageMetaCache,
  imageMetadataCache,
  imageResourcesCache,
  imageTagsCache,
  tagCache,
  tagIdsForImagesCache,
  refreshThumbnailCache,
  thumbnailCache,
  userImageVideoCountCaches,
} from '~/server/redis/caches';
import { redis, REDIS_KEYS, REDIS_SYS_KEYS, sysRedis } from '~/server/redis/client';
import { bustAllOfficialPinRecords } from '~/server/services/official-pin-bust';
import { bustCacheTag, createCachedObject, queryCacheRaw } from '~/server/utils/cache-helpers';
import {
  bustVersionShowcasesForImages,
  bustVersionShowcasesForPosts,
  getCarouselShowcaseIds,
} from '~/server/services/version-showcase.service';
import {
  carouselSource,
  showcaseSiteForDomain,
} from '~/shared/constants/version-showcase.constants';
import { createLruCache } from '~/server/utils/lru-cache';
import {
  fetchSharedContestCollectionItems,
  getContestRejections,
  queryContestCollectionItems,
  type ContestCollectionItem,
  type SharedContestCollectionItem,
} from '~/server/services/contest-collection-items.cache';
import { canReadCollectionItems } from '~/server/services/collection-item-access';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type { CollectionMetadataSchema } from '~/server/schema/collection.schema';
import type {
  AddOrRemoveImageTechniquesOutput,
  AddOrRemoveImageToolsOutput,
  GetEntitiesCoverImage,
  GetImageInput,
  GetInfiniteImagesOutput,
  GetMyImagesInput,
  ImageEntityType,
  ImageMetaProps,
  ImageModerationBlockSchema,
  ImageModerationUnblockSchema,
  ImageReferenceInput,
  ImageSchema,
  IngestImageInput,
  QueuedImageInput,
  RemoveImageResourceSchema,
  ReportCsamImagesInput,
  SetVideoThumbnailInput,
  ToggleImageFlagInput,
  UpdateImageAcceptableMinorInput,
  UpdateImageNsfwLevelOutput,
  UpdateImageTechniqueOutput,
  UpdateImageToolsOutput,
} from '~/server/schema/image.schema';
import { imageMetaOutput, ingestImageSchema } from '~/server/schema/image.schema';
import type { ImageMetadata, VideoMetadata } from '~/server/schema/media.schema';
import { imagesMetricsSearchIndex } from '~/server/search-index';
import { queueSongSearchForImages } from '~/server/search-index/songs-search-queue';
import {
  queueDocumentsForBlockedImages,
  queueDocumentsForImageMinorChanges,
} from '~/server/services/image-models-reindex.service';
import type {
  ContentDecorationCosmetic,
  EventDecorationCosmetic,
} from '~/server/selectors/cosmetic.selector';
import type { ImageResourceHelperModel } from '~/server/selectors/image.selector';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';
import { withServedModelNames } from '~/shared/utils/model-sfw-face';
import {
  entryDraftImageWhere,
  imageSelect,
  publishedImageWhere,
  publishedOrEntryDraftImageWhere,
} from '~/server/selectors/image.selector';
import type { ImageV2Model, ImageV2Stats } from '~/server/selectors/imagev2.selector';
import { imageTagCompositeSelect } from '~/server/selectors/tag.selector';
import {
  getCollectionRandomSeed,
  getUserCollectionPermissionsById,
  getUserCollectionPermissionsByIds,
} from '~/server/services/collection.service';
import {
  enqueueCollectionRebuild,
  getCollectionIdsForImages,
} from '~/server/services/collection-media-index';
import { enforceBlockedBrowsingTags } from '~/server/services/blocked-browsing-tags.service';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import {
  getCosmeticsForEntity,
  getEventDecorationsForEntity,
} from '~/server/services/cosmetic.service';
import { addImageToQueue } from '~/server/services/games/new-order.service';
import { upsertImageFlag } from '~/server/services/image-flag.service';
import {
  deleteImagTagsForReviewByImageIds,
  getImagTagsForReviewByImageIds,
} from '~/server/services/image-review.service';
import type { ImageModActivity } from '~/server/services/moderator.service';
import { trackModActivity } from '~/server/services/moderator.service';
import { createNotification } from '~/server/services/notification.service';
import { notifyMinorReviewsAnswered } from '~/server/services/minor-review-notice';
import { notifyImageAutoBlocked } from '~/server/services/image-rule-block-notice';
import {
  queueComicsForPanelImages,
  updateModel3DNsfwLevelForThumbnailImage,
} from '~/server/services/nsfwLevels.service';
import {
  clearAccountDeletionImageMarkers,
  type MarkerClearClient,
} from '~/server/services/account-deletion-image-markers';
import { bustCachesForPosts, updatePostNsfwLevel } from '~/server/services/post.service';
import { invalidateImageVisibilityCaches } from '~/server/services/image-visibility-invalidation.service';
import { bulkSetReportStatus, resolveEntityAppeal } from '~/server/services/report.service';
import {
  disableMinorTagsAfterRuling,
  upsertTagsOnImageNew,
} from '~/server/services/tagsOnImageNew.service';
import {
  getBasicDataForUsers,
  getCosmeticsForUsers,
  getProfilePictureUserIds,
  getProfilePicturesForUsers,
  refreshProfilePicturesForImages,
  refreshProfilePicturesForUsers,
} from '~/server/services/user.service';
import { bustFetchThroughCache, fetchThroughCache } from '~/server/utils/cache-helpers';
import { Limiter, limitConcurrency, sleep } from '~/server/utils/concurrency-helpers';
import pLimit, { type LimitFunction } from 'p-limit';
import {
  HELD_BACK,
  IMAGE_CACHER_WAIT_MS,
  type ImageCacherOutcome,
  inRetractionSlot,
  MAX_IN_FLIGHT_RETRACTIONS,
  newRetractionGate,
  retractionCounts,
  retractedBlobUrls,
  type RetractionGate,
  retractionShortfall,
} from '~/server/services/image-cacher-retraction';
import { purgeRetractedEdge } from '~/server/services/retracted-edge-purge';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwInternalServerError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import type { RuleDefinition } from '~/server/utils/mod-rules';
import { getCursor, getRowCursor } from '~/server/utils/pagination-helpers';
import {
  allBrowsingLevelsFlag,
  nsfwBrowsingLevelsFlag,
  browsingLevels as selectableBrowsingLevels,
  onlySelectableLevels,
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import {
  stripBlockProvenanceMetadata,
  type BlockProvenanceMetadataKey,
} from '~/shared/utils/block-provenance-metadata';
import {
  withStoredObjectReading,
  type StoredObjectReading,
} from '~/server/services/blocks/stored-object-integrity';
import {
  FEEDBACK_CAPTURE_METADATA_KEY,
  FEEDBACK_CAPTURE_OWNER_ID,
  isFeedbackCaptureOwner,
  type FeedbackCaptureMetadata,
} from '@civitai/shared/feedback-capture';
import type {
  DomainColor,
  ModelType,
  ReviewReactions,
  CollectionItemStatus,
} from '~/shared/utils/prisma/enums';
import {
  Availability,
  BlockImageReason,
  CosmeticEntity,
  AppealStatus,
  EntityType,
  ImageIngestionStatus,
  JobQueueType,
  MediaType,
  NewOrderRankType,
  ReportReason,
  ReportStatus,
} from '~/shared/utils/prisma/enums';
import {
  classifyImageScanFailure,
  ImageScanFailureClass,
  rescanInFlightSql,
  rescanRetriesSpentSql,
} from '~/server/services/image-scan-failure';
import { withRetries } from '~/utils/errorHandling';
import { purgeObjectVersions } from '@civitai/storage/s3-purge-versions';
import { getMetadata } from '~/utils/metadata';
import { removeEmpty } from '~/utils/object-helpers';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import {
  serverUploadImage,
  getB2ImageS3Client,
  getImageUploadBackend,
  headObject,
} from '~/utils/s3-utils';
import { resolveMediaLocation } from '~/server/services/storage-resolver';
import { isDefined, isNumber } from '~/utils/type-guards';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '../flipt/client';
import { queryWithTimeout } from '~/server/db/db-helpers';
import { getImageGenerationFields, listImageReactionsMany } from '@civitai/db-queries/image';
import {
  coversOfDeletedSongs,
  deleteImageRows,
  readSongCovers,
  moderatorDecides,
  moderatorPurge,
  queueImageStorageDelete as queueStorageDelete,
  queuePostNsfwLevelUpdates,
  type DeleteActor,
  type LiftedKeptHides,
  type DeletedImage as DeletedImageWithFiles,
  type DeletedImageRow,
  dealFileImageSql,
} from '@civitai/db-queries/content-deletion';
import {
  imagesPendingDeletion as readImagesPendingDeletion,
  keptHidePrior,
  keptHideStands,
  notModeratorAsk,
} from '@civitai/db-queries/pending-deletes';
import { childSafetyImageFinding } from '@civitai/db-queries/child-safety-case';
import { openReportStatusesSql } from '~/server/services/held-review.service';
import { expressionBuilder, sql, type RawBuilder } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { readWithoutJit, servableImageContent } from '@civitai/db/knights';
import { KNIGHTS_NSFW_LEVEL_QUESTION, NO_CONSENSUS_RERATE_REASON } from '@civitai/shared/new-order';
import { assertNotDealFileImages } from '~/server/services/deal-file-image';
import { kyselyOver } from '~/server/db/prisma-kysely';
import {
  dropBlockedImageDeleteQueue as dropBlockedImageDeleteQueueOn,
  restartBlockedImageDeleteClock as restartBlockedImageDeleteClockOn,
} from '@civitai/db-queries/blocked-image-queue';
import { fromPrismaSql, isPgInt4 } from '~/server/db/prisma-sql-kysely';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { revertRestrictedReviewLifts } from '~/server/services/knights/restricted-review';
import {
  queueOwnerRatingForKnights,
  readKnightsSourcesConfig,
} from '~/server/services/knights/sources';
import { readUserIdByUsernameViaKysely } from '~/server/services/hot-reads-6.reads';
import { hotReads13On, int4Only, runHotRead13 } from '~/server/services/hot-reads-13.reads';
import { restrictedPostWhere } from '~/server/services/post-detail-access';
import { MetricService } from '../../../event-engine-common/services/metrics';
import { cacheKeys } from '../../../event-engine-common/utils/cache-keys';
import type { ImageMetrics } from '../../../event-engine-common/types/metric-types';
import type {
  IClickhouseClient,
  IRedisClient,
} from '../../../event-engine-common/types/package-stubs';
import {
  createImageIngestionRequest,
  imageIngestionLogName,
} from '~/server/services/orchestrator/orchestrator.service';
import {
  ImageIngestionUrlBlockedError,
  isAllowedImageScanUrl,
} from '~/server/utils/image-scan-url';
import { limitCreateTimeProbes, probeImageDimensions } from '~/server/services/image-dimensions';
import { probeVideoDimensions } from '~/server/services/video-dimensions';
import { getGenerationDisplayKeys } from '~/server/services/orchestrator/legacy-metadata-mapper';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { deleteWorkflow } from '~/server/services/orchestrator/workflows';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import {
  sanitizeProvenance,
  storedSourceImageIds,
} from '~/server/services/orchestrator/remix-provenance';
import { stripNul } from '~/server/utils/jsonb-object';
import { probeCreatedImageMedia } from '~/server/utils/created-image-media-probe';
import {
  assertBareUploadKeys,
  assertClientImageUrlsUsable,
  assertClientKeysIssuedToCaller,
  shopArtworkUrls,
} from '~/server/services/image-url-ownership';

// Lazy, but not a cycle cut: the cycle guards count dynamic imports (docs/dev/import-cycles.md).
const model3dService = () => import('~/server/services/model3d.service');

// no user should have to see images on the site that haven't been scanned or are queued for removal

/**
 * How much of an image's cached variants the invalidation may remove.
 *
 * - `all` — every cached variant. For a DELETE, where the image must stop serving entirely.
 * - `hidden-meta-orphans` — only the variants produced BEFORE a `hideMeta` flip.
 *
 * The second scope exists because a `hideMeta` false→true flip re-keys the image: the cache key
 * includes the hideMeta flag, so after the flip every request derives a fresh, metadata-stripped
 * variant under a NEW key and the pre-flip ones become orphans. The image is still LIVE, so
 * removing the whole set would evict variants the page is currently serving; removing only the
 * orphans clears the metadata-bearing copies without touching anything in use.
 */
export type PurgeResizeCacheScope = 'all' | 'hidden-meta-orphans';

/**
 * 🔴 Ask the image-cache service to also delete this image's PUBLIC derived copies (resized and
 * converted variants, and the public copy of the original) and purge them from the CDN, so a
 * redirect cached before the takedown lands on nothing. Off unless a caller says otherwise, and
 * only a moderation takedown may say so.
 *
 * Scope: the service names each public copy from the image's own storage key (`Image.url`) plus the
 * transform parameters, so a retraction reaches only this url's copies. Rows that share the url share
 * them. It does not reach another upload of the same bytes, and it never touches the private upload
 * the copies are derived from, so lifting the deny lets them re-derive on the next request. The
 * `image-blob-retraction-requested` log line below records each request.
 */
export type PurgeResizeCacheRetraction = { retractPublicBlobs?: boolean };

export async function purgeResizeCache({
  url,
  scope = 'all',
  retractPublicBlobs = false,
  waitForInvalidationMs,
  retractionGate,
  onRetractionSent,
}: {
  url: string;
  scope?: PurgeResizeCacheScope;
  /** Wait up to this long for the service to answer, for a caller that must purge the CDN after it.
   *  Running out of time is expected for a slow purge and logged as info. Still never throws.
   *  A retraction always waits, `IMAGE_CACHER_WAIT_MS` unless this says otherwise. */
  waitForInvalidationMs?: number;
  /** A retraction is not sent, and is `busy`, once this gate is set; a 429 or a timeout sets it. */
  retractionGate?: RetractionGate;
  /** Called just before a retraction is actually sent; not called when it is held back. */
  onRetractionSent?: () => Promise<void>;
} & PurgeResizeCacheRetraction): Promise<ImageCacherOutcome> {
  // Invalidate the resized/converted variants for this image. Cache
  // invalidation only — a stale variant is self-healing (re-derived on next
  // request) and must never fail the caller's mutation.
  //
  // NOTE: this used to also do a direct S3 listObjects+deleteManyObjects against
  // env.S3_IMAGE_CACHE_BUCKET ("civitai-media-cache") via the legacy image S3 client.
  // That path was DEAD in prod and has been removed: the cache bucket now lives
  // on Backblaze B2 (us-west-004) and is owned by the image-cacher service,
  // while that client pointed at the DigitalOcean-Spaces object-read proxy
  // (S3_IMAGE_UPLOAD_ENDPOINT). That proxy does not implement ListObjectsV2 — a
  // path-style list request returns a plain-text "404 page not found", which the
  // AWS SDK's XML error deserializer chokes on (`char '4' is not expected.:1:1`).
  // So the listObjects call ALWAYS threw before deleting anything (fire ~9/min,
  // fail-soft since #2600) — pure noise + a wasted round-trip on every image
  // delete / hideMeta toggle. Invalidation is fully handled by the image-cacher
  // /admin/invalidate call below (L2 Redis SCAN+DEL by prefix + Cloudflare tag
  // purge), which is the modern owner of the civitai-media-cache bucket.

  // Best-effort: tell image-cacher to invalidate its caches for this UUID.
  // If this fails (network, image-cacher down, etc.) we accept up to 4d of
  // stale L2 entries — no worse than today's behavior. Never block or throw
  // the delete flow.
  if (env.IMAGE_CACHER_URL && url) {
    // `keep=hm` asks the service to retain the post-flip (hideMeta) variants. Omitted entirely for
    // the `all` scope so this call is byte-identical to the one that has always been sent.
    // Exhaustive on purpose. A ternary here fails OPEN: any value that is not the exact literal
    // degrades to the WIDEST blast radius, so adding a third scope later would silently mean
    // "delete everything" instead of failing to compile. The counterpart service rejects an
    // unrecognised value outright; this is the client-side half of the same stance.
    const keepParam = ((): string => {
      switch (scope) {
        case 'all':
          return '';
        case 'hidden-meta-orphans':
          return '&keep=hm';
        default: {
          const unreachable: never = scope;
          throw new Error(`unhandled purgeResizeCache scope: ${String(unreachable)}`);
        }
      }
    })();

    // Retraction is only coherent for a FULL purge. A narrower scope means the image is still
    // live — only the pre-flip variants are being cleared — so retracting its public copies there
    // would take down an image nobody asked to remove.
    // The combination degrades to NO retraction rather than to the wider blast radius, and says
    // so, because it can only mean a caller is confused about what it is asking for.
    const retract = retractPublicBlobs === true && scope === 'all';
    if (retractPublicBlobs === true && scope !== 'all') {
      logToAxiom({
        type: 'warning',
        name: 'image-blob-retraction-refused',
        message: 'blob retraction was requested with a partial scope; not retracting',
        imageKey: url,
        scope,
      });
    }
    // The exact literal the service gates on; it fails closed on anything else.
    const retractParam = retract ? '&retractPublicBlobs=true' : '';

    const query = `imageKey=${encodeURIComponent(url)}${keepParam}${retractParam}`;

    // Sent whenever the secret is configured, rather than only on a retracting call, so THIS
    // caller does not have to be redeployed in step with a change on the service side.
    //
    // 🔴 That is a statement about this caller, not about the endpoint's contract, and it does not
    // generalise: `apps/moderator/src/lib/server/image-deletion.ts` open-codes its own POST to the
    // same endpoint with no header, no response check and no retraction parameter, so it
    // invalidates variants only and is unaffected by any of this. What the service does with a
    // missing header is not observable from this repo — the `!res.ok` branch below is what makes a
    // rejection visible here, and it is the only thing that would.
    const headers: Record<string, string> = {};
    if (env.IMAGE_CACHER_ADMIN_SECRET) {
      headers['X-Admin-Secret'] = env.IMAGE_CACHER_ADMIN_SECRET;
    }
    // Read from a retraction's answer; purged after the slot is freed.
    let blobUrls: string[] = [];

    // 🔴 A retraction waits for the answer. The service does not stop a retraction when the caller
    // aborts, so abandoning it at 2 s only frees this caller's concurrency slot while the work goes
    // on: a bulk delete then has an unbounded number of retractions running on the service.
    const waitMs = waitForInvalidationMs ?? (retract ? IMAGE_CACHER_WAIT_MS : undefined);

    const send = (): Promise<ImageCacherOutcome> =>
      fetch(`${env.IMAGE_CACHER_URL}/admin/invalidate?${query}`, {
        method: 'POST',
        headers,
        // Never follow a redirect while carrying the shared secret. `fetch` strips Authorization and
        // Cookie on a cross-origin hop but forwards CUSTOM headers verbatim, so a 30x from this
        // endpoint would hand X-Admin-Secret to wherever it pointed. It only ever answers
        // 202/400/401/429, so a redirect here is already anomalous — fail instead of chasing it.
        redirect: 'error',
        // Invalidation must not slow down the delete flow.
        signal: AbortSignal.timeout(waitMs ?? 2000),
      })
        .then(async (res): Promise<ImageCacherOutcome> => {
          // The service is at its retraction limit and did nothing. Not retried here: retrying at
          // once multiplies the load it is shedding, so the caller decides when to come back.
          if (res.status === 429) {
            if (retractionGate) retractionGate.busy = true;
            logToAxiom({
              type: 'warning',
              name: 'image-cacher-invalidate',
              message: 'image-cacher invalidate answered 429 (busy); not done',
              imageKey: url,
              scope,
              status: res.status,
              payload: { retract, retryAfter: res.headers.get('retry-after') ?? undefined },
            });
            return 'busy';
          }
          // Read once: a retraction's counts, on a 503 partial failure as on a 2xx, and its deleted blobs.
          const body: unknown = retract ? await res.json().catch(() => null) : null;
          const counts = retract ? retractionCounts(body) : null;
          // Whatever the outcome: a resend's answer cannot name blobs this one already deleted.
          if (retract) blobUrls = retractedBlobUrls(body);
          // 🔴 `fetch` DOES NOT REJECT ON A NON-2xx. Without this branch a 401 (missing/most likely
          // stale shared secret), a 409 refusal or a 503 partial failure all land in the success
          // path and vanish — so invalidation could stop working COMPLETELY and produce not one log
          // line. That is the failure mode this check exists for: whatever the service decides to do
          // with a rejected call, this branch is the only place it becomes visible on this side, and
          // the first symptom of a stale shared secret would otherwise be stale images with no
          // signal anywhere.
          if (!res.ok) {
            logToAxiom({
              type: 'warning',
              name: 'image-cacher-invalidate',
              message: 'image-cacher invalidate returned a non-success status',
              imageKey: url,
              scope,
              status: res.status,
              payload: { counts },
            });
            return 'unconfirmed';
          }
          // A 2xx retraction that may have left copies behind is not confirmed, so the caller's
          // retry sends it again (`retractionShortfall`).
          if (retract && retractionShortfall(counts)) {
            logToAxiom({
              type: 'error',
              name: 'image-cacher-retraction-shortfall',
              message: 'image-cacher retraction answered with a shortfall; not confirmed',
              imageKey: url,
              payload: { counts },
            });
            return 'unconfirmed';
          }
          return 'confirmed';
        })
        .catch((err): ImageCacherOutcome => {
          const timedOut = (err as Error | undefined)?.name === 'TimeoutError';
          const expectedTimeout = waitMs !== undefined && timedOut;
          logToAxiom({
            type: expectedTimeout ? 'info' : 'warning',
            name: 'image-cacher-invalidate',
            message: expectedTimeout
              ? 'image-cacher invalidate still running at the wait deadline'
              : 'image-cacher invalidate failed',
            imageKey: url,
            scope,
            error: safeError(err),
          });
          // A slow service sheds load the same way a refusing one does.
          if (retract && timedOut) {
            if (retractionGate) retractionGate.busy = true;
            return 'busy';
          }
          return 'unconfirmed';
        });
    const invalidation = retract
      ? inRetractionSlot(async () => {
          await onRetractionSent?.();
          return send();
        }, retractionGate).then((outcome) => (outcome === HELD_BACK ? 'busy' : outcome))
      : send();
    if (waitMs !== undefined) {
      const outcome = await invalidation;
      await purgeRetractedEdge(url, blobUrls, 'image-delete');
      return outcome;
    }
  }
  return 'unconfirmed';
}

type DeleteImageFromS3Args = {
  id: number;
  url: string;
  /** Delete every version of the object and verify none remain. */
  allVersions?: boolean;
  /** Keep an object that shop artwork still uses (a plain owner delete; see `plainOwnerDeleteSql`). */
  keepShopArtwork?: boolean;
  purgeOnFailure?: boolean;
  abortSignal?: AbortSignal;
  retractionGate?: RetractionGate;
} & PurgeResizeCacheRetraction;

/**
 * The images among `ids` with a report still Pending or Processing, on the image or on its post.
 * Read before the delete: `ImageReport` and `PostReport` cascade with what they report.
 */
export async function imagesWithOpenReports(
  ids: number[],
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = dbWrite
): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const rows = await db.$queryRaw<{ imageId: number }[]>`
    SELECT ir."imageId" FROM "ImageReport" ir
    JOIN "Report" r ON r.id = ir."reportId"
    WHERE ir."imageId" = ANY(${ids}::int[]) AND r.status IN ('Pending', 'Processing')
    UNION
    SELECT i.id FROM "Image" i
    JOIN "PostReport" pr ON pr."postId" = i."postId"
    JOIN "Report" r ON r.id = pr."reportId"
    WHERE i.id = ANY(${ids}::int[]) AND r.status IN ('Pending', 'Processing')
  `;
  return new Set(rows.map((row) => row.imageId));
}

export async function deleteImageFromS3(
  args: DeleteImageFromS3Args
): Promise<StorageDeleteOutcome> {
  return (await deleteImageFromStorage(args)).storage;
}

/** `purge` is absent when no invalidation was sent (the object is shared, or not ours). */
async function deleteImageFromStorage({
  id,
  url,
  allVersions = false,
  // Off unless a moderation flow says otherwise. See `PurgeResizeCacheRetraction` for what it
  // destroys and for the collateral that is knowingly accepted along with it.
  retractPublicBlobs = false,
  // The retry job turns this off: the first failure already purged, and an outage would otherwise
  // re-purge every queued key on every run.
  purgeOnFailure = true,
  // The shared B2 client sets no request timeout, and it also serves uploads, so a caller that
  // needs a bound supplies its own.
  abortSignal,
  retractionGate,
  keepShopArtwork = false,
}: DeleteImageFromS3Args): Promise<{
  storage: StorageDeleteOutcome;
  purge?: ImageCacherOutcome;
}> {
  if (!env.DATABASE_IS_PROD) return { storage: 'skipped' };
  // Legacy avatar rows hold a full external URL where every other row holds a bucket key.
  // Handing one to deleteObject as a Key can only fail, and it is not ours to delete anyway.
  if (!url || url.startsWith('http')) {
    // Skipping is safe because no row stores a url for a bucket we own — a property of the data,
    // not of this code. A first-party url arriving here means that changed, and the skip would
    // then be dropping a real delete instead of declining someone else's.
    if (/^https?:\/\/[^/]*\bcivitai\.com/i.test(url))
      logToAxiom({
        type: 'warning',
        name: 'delete-image-from-s3-skipped-first-party-url',
        message: 'Image.url holds a first-party url, not a bucket key; nothing was deleted',
        imageId: id,
        url,
      });
    return { storage: 'skipped' };
  }

  let outcome: StorageDeleteOutcome = 'deleted';
  try {
    // Every caller runs this after deleting the row, so a row with this url that still exists,
    // this image's own included, is one the delete skipped (a child-safety case keeps it) or another
    // image sharing the object. Either way the object stays.
    const imageWithSameUrl = await dbWrite.image.findFirst({
      select: { id: true },
      where: { url },
    });

    if (!!imageWithSameUrl) return { storage: 'skipped' };
    if (keepShopArtwork && (await shopArtworkUrls([url])).size) return { storage: 'skipped' };

    // B2 is the only backend an image can be on, so the registry is consulted for observability
    // rather than to choose a destination — a miss means "unregistered", never "somewhere else".
    // This used to branch to a second backend on a miss, and that branch could not succeed, so
    // every miss left the object behind a row that was already deleted.
    //
    // The `.catch` is belt and braces with the `await` fix inside resolveMediaLocation: no failure
    // of the lookup may stop the delete, and inlining the guard keeps that true even if the
    // resolver later grows a throwing path again.
    //
    // The reason is sanitised INSIDE that `.catch`, under its own try, so no rejection value can
    // throw from the log payload below inside the OUTER try and skip the B2 delete.
    let resolverError: MixedObject | undefined;
    const location = await resolveMediaLocation(url).catch((error: unknown) => {
      try {
        resolverError = safeError(error);
      } catch {
        resolverError = { message: 'resolver rejected with a value that could not be serialised' };
      }
      return null;
    });
    if (!location) {
      // Not a failure — the delete proceeds against B2 below. But an unregistered image is a
      // registry gap (or a storage-resolver outage), and silently treating it as B2 is exactly
      // what made the gap invisible. Rate of this line is the health signal, so it carries the
      // reason too: routing a rejection here instead of to the catch below would otherwise discard
      // the only record of WHY the resolver failed.
      logToAxiom({
        type: 'warning',
        name: 'delete-image-from-s3-unresolved-location',
        message: 'storage-resolver returned no location; deleting from B2 anyway',
        imageId: id,
        url,
        ...(resolverError !== undefined && { error: resolverError }),
      });
    }

    const b2Client = getB2ImageS3Client();
    const bucket = env.S3_IMAGE_B2_BUCKET ?? 'civitai-media-uploads';
    if (allVersions) {
      const { versionsDeleted, remaining } = await withRetries(() =>
        purgeObjectVersions({ client: b2Client, bucket, key: url, abortSignal })
      );
      if (remaining > 0)
        throw new Error(`${remaining} object version(s) remain after deleting ${versionsDeleted}`);
    } else {
      await withRetries(() =>
        b2Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: url }), { abortSignal })
      );
    }
  } catch (error) {
    // The DB row is already gone, so this key is the only route back to a publicly reachable
    // object (CDN urls are unsigned). `image-storage-deletes` works the queue.
    outcome = 'failed';
    logToAxiom({
      type: 'error',
      name: 'delete-image-from-s3-failed',
      message: 'S3 delete failed; the object may still be public',
      imageId: id,
      url,
      error: safeError(error),
      payload: { allVersions },
    });
    await queueImageStorageDelete({ id, url, allVersions });
  }

  // The attribution trail for a retraction (see `PurgeResizeCacheRetraction`). Emitted just before
  // the request rather than after, so a request that is made but never confirmed still leaves a
  // record, and not at all for one held back unsent.
  const onRetractionSent = async () => {
    logToAxiom({
      type: 'warning',
      name: 'image-blob-retraction-requested',
      message: 'moderation requested retraction of the public copies of this image',
      imageId: id,
      url,
    });
  };

  // Outside the try: a failed object delete is exactly when invalidation matters, because the
  // bytes are still in the bucket and a live cache entry keeps serving content whose row is
  // already gone. The `otherImagesWithSameUrl` return above still skips this — that url belongs
  // to an image that is still live, so its bytes are not ours to retract either.
  if (outcome === 'deleted' || purgeOnFailure)
    return {
      storage: outcome,
      purge: await purgeResizeCache({
        url: url,
        retractPublicBlobs,
        retractionGate,
        onRetractionSent,
      }),
    };
  return { storage: outcome };
}

export type StorageDeleteOutcome = 'deleted' | 'skipped' | 'failed';

export async function queueImageStorageDelete({
  id,
  url,
  allVersions = false,
}: {
  id: number;
  url: string;
  allVersions?: boolean;
}) {
  try {
    await queueStorageDelete(kyselyOver(dbWrite), { id, url, allVersions });
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'queue-image-storage-delete-retry-failed',
      message: 'failed storage delete was not queued for retry; the object may still be public',
      imageId: id,
      url,
      error: safeError(error),
    });
  }
}

async function getImageTagsForImages(
  imageIds: number[]
): Promise<(VotableTagModel & { imageId: number })[]> {
  const tagsByImage = await imageTagsCache.fetch(imageIds);

  return imageIds.flatMap(
    (imageId) =>
      tagsByImage[imageId]?.tags.map(({ tagId, tagName, tagType, tagNsfwLevel, ...tag }) => ({
        ...tag,
        imageId,
        id: tagId,
        type: tagType,
        nsfwLevel: tagNsfwLevel as NsfwLevel,
        name: tagName,
      })) ?? []
  );
}

/**
 * Associates already-fetched tags to their images in O(N + M).
 *
 * `getImageTagsForImages` returns the tags for EVERY image in the batch, so a
 * per-image `tags.filter(x => x.imageId === i.id)` rescans the whole array once
 * per image — O(N x M), and M grows with N. CPU profiles of the production API
 * showed that construct dominating multi-second event-loop stalls.
 *
 * 🔴 The empty case must stay `[]`, NOT `undefined`. `.filter()` returned `[]`
 * for an image with no tags and `Map.get()` returns `undefined`; those are
 * different values in the API response, and images with no tags are common.
 * That is what the `?? []` is for — do not "simplify" it away.
 */
export function attachTagsToImages<TImage extends { id: number }, TTag extends { imageId: number }>(
  images: TImage[],
  tags: TTag[] | undefined
): (TImage & { tags: TTag[] })[] {
  const tagsByImageId = tags?.reduce((acc, tag) => {
    const arr = acc.get(tag.imageId);
    if (arr) arr.push(tag);
    else acc.set(tag.imageId, [tag]);
    return acc;
  }, new Map<number, TTag[]>());

  return images.map((i) => ({ ...i, tags: tagsByImageId?.get(i.id) ?? [] }));
}

type KeptImage = { imageId: number; userId: number; postId: number | null };

/**
 * After `liftKeptHides`: each image is unblocked again and each post unstamped, so what the hide
 * busted is stale the other way. A failure is logged: the lift has committed.
 */
export async function refreshLiftedKeptHides({ images, postIds }: LiftedKeptHides) {
  if (!images.length && !postIds.length) return;
  const ids = images.map((x) => x.id);
  const posts = uniq([...postIds, ...images.map((x) => x.postId).filter(isDefined)]);
  const results = await Promise.allSettled([
    ...(ids.length
      ? [
          queueImageSearchIndexUpdate({ ids, action: SearchIndexUpdateQueueAction.Update }),
          imageMetaCache.refresh(ids),
          imageMetadataCache.refresh(ids),
          refreshImageLevelCaches(ids),
          userImageVideoCountCaches.bust(uniq(images.map((x) => x.userId))),
        ]
      : []),
    ...(posts.length
      ? [
          queuePostNsfwLevelUpdates(kyselyOver(dbWrite), posts),
          bustCachesForPosts(posts),
          postMetrics.queueUpdate(posts),
        ]
      : []),
  ]);
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [safeError(r.reason)] : []));
  if (errors.length)
    logToAxiom({
      type: 'error',
      name: 'lift-kept-hide-refresh-failed',
      message: 'a lifted image or post may still be cached as hidden',
      imageIds: ids,
      payload: { postIds },
      errors,
    });
}

/** A hidden image is now blocked, so the caches a delete busts are stale too. */
async function bustKeptImages(kept: KeptImage[], updatePosts: boolean) {
  const ids = kept.map((x) => x.imageId);
  const postIds = updatePosts ? uniq(kept.map((x) => x.postId).filter(isDefined)) : [];
  await Promise.all([
    imageMetaCache.refresh(ids),
    imageMetadataCache.refresh(ids),
    userImageVideoCountCaches.bust(uniq(kept.map((x) => x.userId))),
    ...(postIds.length
      ? [
          queuePostNsfwLevelUpdates(kyselyOver(dbWrite), postIds),
          bustCachesForPosts(postIds),
          postMetrics.queueUpdate(postIds),
        ]
      : []),
  ]);
}

/**
 * Queue an image that has been REPLACED (not deleted) for destruction later, instead of
 * destroying it inline.
 *
 * A replacement is not a deletion: nobody asked for the old picture to stop existing, they
 * asked for a new one to start being used. Destroying the old row + stored object at that
 * moment turns every reference still holding its url into a 404 — and several such caches
 * are legitimate and long-lived (the image CDN's redirect is `max-age=86400`, the
 * account-switcher roster in localStorage is durable by design, feeds and embeds hold
 * rendered urls). A stale-but-present avatar is invisible to a user; a deleted one is a
 * broken image. Deferring the reap makes the whole class self-correcting rather than
 * permanently broken until every cache is individually fixed.
 *
 * The queue row is the clock: `remove-replaced-images` measures the retention window from
 * its `createdAt`, exactly as `remove-blocked-images` does for `BlockedImageDelete`.
 *
 * `DO UPDATE` rather than `DO NOTHING` (which is what `enqueueJobs` uses) is load-bearing.
 * A user can re-select a previously-replaced image, so the same id can be queued twice; on
 * conflict the row must RESTART its window, not inherit the first replacement's clock, or
 * the second replacement gets no retention at all.
 *
 * Errors are swallowed and logged. The one caller runs inside
 * the `Promise.all` that decides whether a profile save reports success, and a save that has
 * already committed must not surface as "error updating your profile" because a cleanup
 * enqueue failed. The failure direction is also the safe one: the image stays fetchable and
 * is not reaped, so the worst case is one leaked object with a log line naming it — never a
 * broken avatar.
 */
export async function queueReplacedImageDeletion(ids: number[]) {
  // Deduped and chunked like `enqueueJobs`, whose statement shape this otherwise copies. The
  // dedupe is not hygiene: `DO UPDATE` cannot touch the same row twice in one statement, so a
  // repeated id in a single call would fail the whole insert.
  const batches = chunk(uniq(ids), 500);
  for (const batch of batches) {
    try {
      await dbWrite.$executeRaw`
        INSERT INTO "JobQueue" ("entityId", "entityType", "type")
        VALUES ${Prisma.join(
          batch.map(
            (entityId) =>
              Prisma.sql`(${entityId}::integer, ${EntityType.Image}::"EntityType", ${JobQueueType.ReplacedImageDelete}::"JobQueueType")`
          )
        )}
        ON CONFLICT ("entityType", "entityId", "type")
        DO UPDATE SET "createdAt" = NOW()
      `;
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'queue-replaced-image-deletion-failed',
        message: 'replaced image was not queued for deletion; it will not be reaped',
        imageIds: batch,
        error: safeError(error),
      });
    }
  }
}

/** Of `ids`, the images whose owner may be told their delete waits on a review. */
export async function imagesPendingDeletion(ids: number[]) {
  // Primary: read straight after the delete that queued it.
  return readImagesPendingDeletion(kyselyOver(dbWrite), ids);
}

type ImageDeleteOptions = {
  actor: DeleteActor;
  /** Extra condition on the DELETE itself; ids it (or a member actor's ownership limit) excludes
   *  are skipped and not returned. Skips the owner's delete hold, so an owner's own delete must
   *  never pass it, except to undo images created in the same request. */
  onlyWhere?: Prisma.Sql | RawBuilder<boolean>;
  /** A moderator or moderation job ordered it: the stored file goes with every version (see
   *  `moderatorPurge`) and each url's CDN takedown is queued. Every other delete is by key alone.
   *  Defaults to whether the actor is a moderator. */
  moderatorDelete?: boolean;
  /** Recount and bust the posts the images were in. Off when those posts are going too. */
  updatePosts?: boolean;
  /** The stored files stay: a retry reuses their upload keys, or the rows only pointed at files
   *  stored for something else. */
  keepStoredFiles?: boolean;
  /** False: a row its child-safety case keeps is not queued, for a caller with its own retry queue. */
  queueKept?: boolean;
  /** Runs in the delete's own transaction with the rows it deleted, so a write that records the
   *  delete commits with it or not at all. Not called when nothing was deleted. */
  onDeleted?: (db: ReturnType<typeof kyselyOver>, deleted: { id: number }[]) => Promise<void>;
};

/**
 * An owner deleting their own scanned image that carries no block, is not held for review and has no
 * open report. Only then may a delete leave behind an object that shop artwork still uses: a block,
 * takedown or moderator delete always removes it, since a non-persisted CDN deny lapses and the
 * bytes would be served again. Scanned and unreported, so a delete cannot outrun a verdict. Read
 * against the deleted row (`gone` in `deleteImageRows`).
 *
 * An image its owner's earlier delete kept for a child-safety case was blocked by that delete, not by
 * a verdict: it is read as the delete recorded it, while that block still stands and the case found
 * nothing.
 */
const plainOwnerDeleteSql = (deletedById: number, reported: number[]) => {
  const plain = (state: RawBuilder<unknown> | null) =>
    state
      ? sql<boolean>`(${keptHidePrior(state, 'ingestion')} = ${ImageIngestionStatus.Scanned}
          AND ${keptHidePrior(state, 'needsReview')} IS NULL
          AND ${keptHidePrior(state, 'blockedFor')} IS NULL
          AND ${keptHidePrior(state, 'nsfwLevel')} <> ${String(NsfwLevel.Blocked)})`
      : sql<boolean>`(ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
          AND "needsReview" IS NULL
          AND NOT ${fromPrismaSql<boolean>(hasBlockMarkerSql('gone'))})`;
  return sql<boolean>`(
    "userId" = ${deletedById}
    AND NOT (id = ANY(${reported}::int[]))
    AND (${plain(null)} OR EXISTS (
      SELECT 1 FROM "JobQueue" own_q
      WHERE own_q.type = 'PendingDelete' AND own_q."entityType" = 'Image' AND own_q."entityId" = gone.id
        AND own_q.data->'ownerId' = to_jsonb(${deletedById}::int)
        AND ${notModeratorAsk(sql.ref('own_q.data'))}
        AND ${keptHideStands('gone', sql.ref('own_q.data'))}
        AND ${plain(sql.ref('own_q.data'))}
        AND (${childSafetyImageFinding('gone')}) IS FALSE
    ))
  )`;
};

/**
 * 🔴 A NAMED options object. What `retractPublicBlobs` turns on deletes an image's public copies, so
 * it must be impossible to reach by getting an argument position wrong. Default is off, stated
 * explicitly at every layer rather than left to `undefined` being falsy.
 *
 * The only image delete in this app. Each batch is one statement that deletes the rows and queues
 * their stored files and post recounts, so it needs no transaction; then, before returning,
 * everything that could still hand a client a deleted image is invalidated.
 */
export async function deleteImages(...args: Parameters<typeof deleteImagesWithOutcome>) {
  return (await deleteImagesWithOutcome(...args)).deleted;
}

/**
 * A delete that may hide an image no moderator decided on runs two statements (`deleteImageRows`),
 * so they share a transaction.
 */
const withDeleteTransaction = <T>(
  needed: boolean,
  run: (db: ReturnType<typeof kyselyOver>) => Promise<T>
) =>
  needed
    ? dbWrite.$transaction((tx) => run(kyselyOver(tx)), { maxWait: 10_000, timeout: 120_000 })
    : run(kyselyOver(dbWrite));

type ImageDeleteWithOutcomeOptions = PurgeResizeCacheRetraction &
  ImageDeleteOptions & {
    /** Once set (by a 429 or a timeout here or earlier in the caller's run), no retraction is
     *  sent; those rows come back `busy` so the caller can queue them. */
    retractionGate?: RetractionGate;
  };

/**
 * The system deletes that may remove a deal file's scan copy, besides any moderator delete: the deal
 * pipeline's own and an account deletion's drain (`ACCOUNT_DELETION_DRAIN`), whose deal holds on
 * its own. Any other actor, an unknown system one included, leaves such an image.
 */
const DEAL_FILE_IMAGE_DELETERS = new Set([
  'creator-service-deal-unpack',
  'creator-service-deal-file',
  'creator-service-deal-review',
  // ACCOUNT_DELETION_DRAIN, spelled out: its module imports this one. A test pins the two together.
  'remove-deleted-user-images',
]);

/** In the DELETE's own WHERE, so an entry written after a check still keeps its image. */
const notDealFileImage = sql<boolean>`NOT ${dealFileImageSql(sql.ref('Image.id'))}`;

/**
 * `deleteImages`, with the images it left for their child-safety case. A deleted song's cover is
 * deleted after it, with the same options, so a hold on the cover keeps it as it would any image.
 */
export async function deleteImagesWithOutcome(
  ids: number[],
  options: ImageDeleteWithOutcomeOptions
): Promise<{ deleted: DeletedImage[]; kept: number[] }> {
  const retractionGate = options.retractionGate ?? newRetractionGate();
  const coverIds: number[] = [];
  const outcome = await deleteListedImages(ids, { ...options, retractionGate }, coverIds);
  if (!coverIds.length) return outcome;
  const covers = await deleteListedImages(coverIds, { ...options, retractionGate }, []);
  return {
    deleted: [...outcome.deleted, ...covers.deleted],
    kept: [...outcome.kept, ...covers.kept],
  };
}

/** Deletes `ids`, adding to `coverIds` the covers of the songs it deleted. */
async function deleteListedImages(
  ids: number[],
  {
    actor,
    onlyWhere,
    moderatorDelete = 'id' in actor && !!actor.isModerator,
    updatePosts = true,
    keepStoredFiles = false,
    queueKept,
    onDeleted,
    retractPublicBlobs = false,
    retractionGate = newRetractionGate(),
  }: ImageDeleteWithOutcomeOptions,
  coverIds: number[]
): Promise<{ deleted: DeletedImage[]; kept: number[] }> {
  const deletedById = 'id' in actor ? actor.id : undefined;
  const keepsDealFileImages =
    !moderatorDelete && !('system' in actor && DEAL_FILE_IMAGE_DELETERS.has(actor.system));
  if (keepsDealFileImages && deletedById !== undefined)
    await assertNotDealFileImages(uniq(ids), 'deleted', {
      // A non-moderator deletes only their own rows, so only those may answer "delivery file".
      ownerId: 'isModerator' in actor && actor.isModerator ? undefined : deletedById,
    });
  // This call's own rows run no wider than the shared limit, so they never wait out their slot
  // behind each other; only other senders in the process can hold them back.
  const ownLimit = pLimit(MAX_IN_FLIGHT_RETRACTIONS);
  const deletesScanWorkflows = await isFlipt(FLIPT_FEATURE_FLAGS.IMAGE_DELETE_SCAN_WORKFLOW);
  const keptForCase: number[] = [];
  const deleted = await Limiter({ batchSize: 100 }).process(uniq(ids), async (ids) => {
    // Read before the DELETE, which cascades `CollectionItem` and the report links and nulls
    // `User.profilePictureId`. Neither read throws.
    // The song's delete cascades its `Track` row, the only link to its cover.
    const [covers, collections, profilePictureUserIds, reported, scanWorkflows] = await Promise.all(
      [
        readSongCovers(kyselyOver(dbWrite), ids),
        getCollectionIdsForImages({ imageIds: ids, source: 'image-delete' }),
        getProfilePictureUserIds(ids).catch(() => [] as number[]),
        // Only an owner delete can keep an object. A failed read counts as reported, so it purges.
        deletedById === undefined
          ? new Set<number>()
          : imagesWithOpenReports(ids).catch(() => new Set(ids)),
        deletesScanWorkflows ? readScanWorkflowIds(ids) : new Map<number, string>(),
      ]
    );

    const asked =
      !onlyWhere || 'toOperationNode' in onlyWhere ? onlyWhere : fromPrismaSql<boolean>(onlyWhere);
    const callerWhere = !keepsDealFileImages
      ? asked
      : asked
      ? sql<boolean>`(${asked}) AND ${notDealFileImage}`
      : notDealFileImage;
    const {
      deleted: rows,
      kept: caseKept,
      hidden,
      gone,
    } = await withDeleteTransaction(
      !!onDeleted ||
        !moderatorDecides({
          replay: moderatorDelete ? { moderatorDelete: true } : undefined,
          queueKept,
        }),
      async (db) => {
        const outcome = await deleteImageRows(db, {
          ids,
          actor,
          where: callerWhere,
          queueKept,
          replay: {
            ...(moderatorDelete && { moderatorDelete: true }),
            ...(keepStoredFiles && { keepStoredFiles: true }),
          },
          files: keepStoredFiles
            ? undefined
            : {
                allVersions: moderatorDelete ? moderatorPurge : undefined,
                keepShopArtwork:
                  deletedById === undefined
                    ? undefined
                    : plainOwnerDeleteSql(deletedById, [...reported]),
              },
          recountPosts: updatePosts,
          cdnTakedown: moderatorDelete,
        });
        if (onDeleted && outcome.deleted.length) await onDeleted(db, outcome.deleted);
        return outcome;
      }
    );

    keptForCase.push(...caseKept);
    coverIds.push(...coversOfDeletedSongs(covers, rows, ids));
    const kept = hidden.map(({ id, userId, postId }) => ({ imageId: id, userId, postId }));
    await invalidateDeletedImages({
      rows,
      kept,
      gone,
      updatePosts,
      collections,
      profilePictureUserIds,
    });
    // Not awaited, so the retraction below and the return never wait on the orchestrator.
    void deleteScanWorkflows(rows, scanWorkflows);

    if (!retractPublicBlobs) return rows;
    return await retractFromStorage(rows, { retractPublicBlobs, retractionGate, ownLimit });
  });
  return { deleted, kept: keptForCase };
}

const SCAN_WORKFLOW_DELETE_TIMEOUT_MS = 10_000;
// Module scope, not per batch: `Limiter` runs several batches at once.
const scanWorkflowDeleteLimit = pLimit(5);

/** Each image's ingestion scan workflow, read before the DELETE takes the row. */
async function readScanWorkflowIds(ids: number[]): Promise<Map<number, string>> {
  try {
    // primary: read just before the same rows are deleted on the primary.
    const rows = await kyselyOver(dbWrite)
      .selectFrom('Image')
      .select(['id', sql<string | null>`"scanJobs"->>'workflowId'`.as('workflowId')])
      .where('id', 'in', ids)
      .execute();
    return new Map(rows.flatMap((row) => (row.workflowId ? [[row.id, row.workflowId]] : [])));
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'image-scan-workflow-delete',
      message: 'could not read scan workflow ids',
      imageIds: ids,
      error: safeError(error),
    });
    return new Map();
  }
}

/**
 * Deletes the scan workflows of the rows the DELETE took, with the site's credential that created
 * them. The rows are already committed as gone, so a failure is logged and never thrown.
 */
async function deleteScanWorkflows(rows: DeletedImageRow[], workflowIds: Map<number, string>) {
  await Promise.all(
    rows.flatMap(({ id }) => {
      const workflowId = workflowIds.get(id);
      if (!workflowId) return [];
      // Before any await, so it is logged as soon as the delete has committed. A scheduled line
      // with no outcome line is a delete that was lost (e.g. to a restart).
      logToAxiom({
        type: 'info',
        name: 'image-scan-workflow-delete',
        imageId: id,
        workflowId,
        outcome: 'scheduled',
      });
      return scanWorkflowDeleteLimit(async () => {
        try {
          await deleteWorkflow({
            workflowId,
            client: internalOrchestratorClient,
            throwOnError: true,
            signal: fetchTimeoutSignal(SCAN_WORKFLOW_DELETE_TIMEOUT_MS),
          });
          logToAxiom({
            type: 'info',
            name: 'image-scan-workflow-delete',
            imageId: id,
            workflowId,
            outcome: 'deleted',
          });
        } catch (error) {
          logToAxiom({
            type: 'error',
            name: 'image-scan-workflow-delete',
            imageId: id,
            workflowId,
            outcome: 'failed',
            error: safeError(error),
          });
        }
      });
    })
  );
}

/**
 * Everything that could still hand a client a deleted image, so it runs before the delete returns.
 * The rows are gone by now, so a failure is logged, not thrown.
 */
async function invalidateDeletedImages({
  rows,
  kept,
  gone,
  updatePosts,
  collections,
  profilePictureUserIds,
}: {
  rows: DeletedImageRow[];
  kept: KeptImage[];
  gone: number[];
  updatePosts: boolean;
  collections: Awaited<ReturnType<typeof getCollectionIdsForImages>>;
  profilePictureUserIds: number[];
}) {
  const deletedIds = rows.map((row) => row.id);
  const postIds = updatePosts ? uniq(rows.map((row) => row.postId).filter(isDefined)) : [];
  // A custom video thumbnail is cached under its video, which only the deleted row named.
  const thumbnailParentIds = uniq(rows.map((row) => row.parentId).filter(isDefined));
  const results = await Promise.allSettled([
    queueImageSearchIndexUpdate({
      // A row left in place by a condition or ownership stays in search; a hidden or already-gone
      // row leaves it.
      ids: [...deletedIds, ...kept.map((x) => x.imageId), ...gone],
      action: SearchIndexUpdateQueueAction.Delete,
    }),
    imageMetaCache.refresh(deletedIds),
    imageMetadataCache.refresh(deletedIds),
    bustVersionShowcasesForImages(deletedIds),
    userImageVideoCountCaches.bust(uniq(rows.map((row) => row.userId))),
    bustCachesForPosts(postIds),
    postMetrics.queueUpdate(postIds),
    enqueueCollectionRebuild({ ...collections, source: 'image-delete' }),
    evictHomeBlocksForImages({ collectionIds: collections.collectionIds }),
    ...(thumbnailParentIds.length ? [thumbnailCache.refresh(thumbnailParentIds)] : []),
    refreshProfilePicturesForUsers(profilePictureUserIds),
    ...(kept.length ? [bustKeptImages(kept, updatePosts)] : []),
    // A blocked image drops out of what shows it, as after a moderator's block (`handleBlockImages`).
    ...(kept.length
      ? [
          queueComicsForPanelImages(kept.map((x) => x.imageId)),
          queueDocumentsForBlockedImages(kept.map((x) => x.imageId)),
          evictHomeBlocksForImages({ imageIds: kept.map((x) => x.imageId) }),
        ]
      : []),
  ]);
  const errors = results.flatMap((result) =>
    result.status === 'rejected' ? [safeError(result.reason)] : []
  );
  if (errors.length)
    logToAxiom({
      type: 'error',
      name: 'delete-image-cleanup-failed',
      message: 'a deleted image may still be cached or indexed',
      imageIds: deletedIds,
      errors,
    });
}

type DeletedImage = DeletedImageRow & {
  /** A retracting delete's outcome; absent when nothing was asked (another row still uses the url). */
  retraction?: ImageCacherOutcome;
};

/** Bounds a retracting delete's object delete, so a stuck one cannot hold its chunk open. */
export const RETRACTING_STORAGE_DELETE_TIMEOUT_MS = 30_000;

/** A retracting delete runs in a moderation job that needs each outcome, so it deletes now. */
async function retractFromStorage(
  rows: DeletedImageWithFiles[],
  {
    retractPublicBlobs,
    retractionGate,
    ownLimit,
  }: Required<PurgeResizeCacheRetraction> & {
    retractionGate: RetractionGate;
    ownLimit: LimitFunction;
  }
): Promise<DeletedImage[]> {
  const done: number[] = [];
  const retracted = await Promise.all(
    rows.map(({ allVersions, ...row }) =>
      ownLimit(async (): Promise<DeletedImage> => {
        const { storage, purge } = await deleteImageFromStorage({
          id: row.id,
          url: row.url,
          allVersions,
          retractPublicBlobs,
          retractionGate,
          // A failed object delete is queued for its own retry, and the purge still runs.
          abortSignal: AbortSignal.timeout(RETRACTING_STORAGE_DELETE_TIMEOUT_MS),
        });
        if (storage !== 'failed') done.push(row.id);
        return { ...row, retraction: purge };
      })
    )
  );
  // The DELETE queued these too; done here, they would only take the job's turn from others.
  if (done.length)
    await dbWrite.$executeRaw`
      DELETE FROM "JobQueue"
      WHERE type = ${JobQueueType.ImageStorageDelete}::"JobQueueType"
        AND "entityType" = ${EntityType.Image}::"EntityType"
        AND "entityId" = ANY(${done}::integer[])
    `.catch(() => undefined);
  return retracted;
}

function nonCsamBlockReason(reason: string) {
  const mapped = getReviewTypeToBlockedReason(reason);
  return mapped === BlockImageReason.CSAM ? BlockImageReason.TOS : mapped;
}

function getReviewTypeToBlockedReason(reason: string) {
  switch (reason) {
    case 'csam':
      return BlockImageReason.CSAM;
    case 'newUser':
      return BlockImageReason.Ownership;
    case 'minor':
    case 'poi':
    case 'reported':
    case 'blocked':
    case 'tag':
    case 'appeal':
    case 'modRule':
    default:
      return BlockImageReason.TOS;
  }
}

/** Mark remix-source images as mod-reviewed so the audit job won't re-flag them. */
async function markRemixSourceReviewed(images: { id: number; needsReview: string | null }[]) {
  const remixSourceIds = images
    .filter((img) => img.needsReview === 'remixSource')
    .map((img) => img.id);
  if (remixSourceIds.length === 0) return;

  await dbWrite.$executeRaw`
    UPDATE "Image"
    SET "metadata" = "metadata" || '{"remixSourceReviewed": true}'::jsonb
    WHERE id IN (${Prisma.join(remixSourceIds)})
  `;
}

export async function handleUnblockImages({
  ids: imageIds,
  moderatorId,
  minorRulingModeratorId = moderatorId,
  removeMinorFlag,
  csamReview,
}: ImageModerationUnblockSchema) {
  // Re-checked by the UPDATE itself, so a mark that lands after the caller's own check still holds.
  const notWithheld = Prisma.raw(notWithheldTargetSql({ csamReview }));
  const found = await dbRead.image.findMany({
    where: { id: { in: imageIds } },
    select: {
      id: true,
      userId: true,
      pHash: true,
      postId: true,
      nsfwLevel: true,
      blockedFor: true,
      needsReview: true,
      type: true,
    },
  });
  // A CSAM block or a CSAM review flag is lifted only through the moderator CSAM review. Re-read on
  // the primary, since the replica can lag either: the follow-ups below act on every image left here.
  // The UPDATE also re-checks both per row.
  const csamIds = found.length
    ? new Set(
        (
          await dbWrite.$queryRaw<{ id: number }[]>`
            SELECT id FROM "Image"
            WHERE id IN (${Prisma.join(found.map((image) => image.id))})
              AND (${csamBlockedSql()} OR "needsReview" = ${CSAM_REVIEW_FLAG})
          `
        ).map((row) => row.id)
      )
    : new Set<number>();
  const images = found.filter((image) => liftableByUnblock(image) && !csamIds.has(image.id));
  const kept: number[] = [];
  const ruleBlockedSet = new Set<number>();
  const restoredAll: number[] = [];
  const liftedAll: typeof images = [];
  // A chunk that rejects is recorded, not thrown, so every chunk settles before the blocklist removal
  // reads what they lifted: a committed lift must leave the blocklist even when a follow-up rejects,
  // and a hash a later chunk's rule Block keeps must stay on. The first rejection is rethrown after.
  let failure: { error: unknown } | undefined;
  await Limiter().process(images, async (images) => {
    try {
      const ids = images.map((x) => x.id);
      const grouped = images.reduce<Record<string, number[]>>((acc, image) => {
        if (!image.needsReview) image.needsReview = 'null';
        if (!acc[image.needsReview]) acc[image.needsReview] = [];
        acc[image.needsReview].push(image.id);
        return acc;
      }, {});

      const imageTagsForReview = await getImagTagsForReviewByImageIds(ids);
      const settled = await Promise.allSettled(
        Object.entries(grouped).map(([needsReview, groupedIds]) => {
          // A restore out of the minor queue is a ruling on the flag, which the owner minor cooldown
          // and a model lift read: logged, like Mod Studio's accept, as `review` (restored rows only)
          // and as clearMinor or minorQueueAccept by what it did to the flag. In the statement that
          // writes the flag, stamped after the row lock, so it orders against an owner's flag.
          const logsMinorRuling = !!minorRulingModeratorId && needsReview === MINOR_REVIEW_QUEUE;
          return dbWrite.$queryRaw<
            {
              id: number;
              keptBlocked: boolean;
              ruleBlocked: boolean;
              ruleReason: string | null;
              ownReviewId: number | null;
              minor: boolean;
              wasMinor: boolean;
              answersRequest: boolean;
              nsfwLevel: number;
            }[]
          >`
          WITH written AS (
          UPDATE "Image" SET
            "needsReview" = ${reviewKeyAfterSql('human', liftedNeedsReviewSql)},
            "blockedFor" = ${liftedBlockedForSql},
            "nsfwLevel" = ${liftedNsfwLevelSql},
            "nsfwLevelLocked" = ${liftedNsfwLevelLockedSql},
            "metadata" = ${unblockedMetadataSql},
            ${needsReview === 'poi' ? Prisma.sql`"poi" = false,` : Prisma.sql``}
            ${
              needsReview === 'minor'
                ? removeMinorFlag
                  ? Prisma.sql`"minor" = FALSE,`
                  : Prisma.sql`"minor" = CASE WHEN "nsfwLevel" >= ${MINOR_PLAIN_ACCEPT_CLEARS_AT} THEN FALSE ELSE TRUE END,`
                : Prisma.sql``
            }
            "ingestion" = ${liftedIngestionSql}
          WHERE id IN (${Prisma.join(groupedIds)})
            AND ${liftableByUnblockSql}
            AND ${notWithheld}
            ${
              needsReview === 'minor' && !removeMinorFlag
                ? Prisma.sql`AND NOT ${Prisma.raw(ownerSelfFlagUnruledSql('"Image"'))}`
                : Prisma.sql``
            }
          RETURNING id, ${liftKeptBlockedSql} AS "keptBlocked",
            ${liftAppliedRuleBlockSql} AS "ruleBlocked", "metadata"->>'ruleReason' AS "ruleReason",
            minor, "nsfwLevel",
            -- A subquery in RETURNING reads the statement's snapshot: the value before this update,
            -- unless a write that committed while it waited on the row lock changed it.
            (SELECT pre.minor FROM "Image" pre WHERE pre.id = "Image".id) AS "wasMinor",
            -- Same snapshot: read before the ruling below is logged, which then answers the request.
            ${
              logsMinorRuling
                ? Prisma.raw(unansweredMinorReviewRequestSql('"Image".id'))
                : Prisma.sql`false`
            } AS "answersRequest"
          )${
            logsMinorRuling
              ? Prisma.sql`, reviewed AS (
            INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details, "createdAt")
            SELECT ${minorRulingModeratorId}, 'image', 'review', id,
              ${JSON.stringify(MINOR_QUEUE_REVIEW_DETAILS)}::jsonb, clock_timestamp()
            FROM written WHERE NOT "keptBlocked"
            ON CONFLICT DO NOTHING
            RETURNING id, "entityId"
          ), dequeued AS (
            -- A review row licenses retracting a later block that inherits this queue row's clock,
            -- so the row goes with it: not left to the follow-up below, which can fail on its own.
            DELETE FROM "JobQueue"
            WHERE type = ${BLOCKED_IMAGE_DELETE_QUEUE.type}::"JobQueueType"
              AND "entityType" = ${BLOCKED_IMAGE_DELETE_QUEUE.entityType}::"EntityType"
              AND "entityId" IN (SELECT "entityId" FROM reviewed)
          ), ruled AS (
            INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details, "createdAt")
            SELECT ${minorRulingModeratorId}, 'image',
              CASE WHEN "wasMinor" AND NOT minor THEN ${MINOR_CLEARED_ACTIVITY}::text
                ELSE ${MINOR_KEPT_ACTIVITY}::text END,
              id, jsonb_build_object('minor', minor), clock_timestamp()
            FROM written
            ON CONFLICT DO NOTHING
          )
          SELECT w.*, r.id AS "ownReviewId" FROM written w LEFT JOIN reviewed r ON r."entityId" = w.id;`
              : Prisma.sql`
          SELECT *, NULL::int AS "ownReviewId" FROM written;`
          }
        `;
        })
      );
      // A group's UPDATE that committed is recorded before a sibling group's rejection is rethrown.
      const written = settled.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : []
      );
      const rejected = settled.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );

      // Every follow-up acts on the rows the UPDATE wrote, from its RETURNING: a row it skipped (a CSAM
      // block or review flag racing in) keeps its deferred effects, review tags and blocklist entry.
      const rows = written.flat();
      const keptIds = new Set(rows.filter((row) => row.keptBlocked).map((row) => row.id));
      const restoredIds = rows.filter((row) => !row.keptBlocked).map((row) => row.id);
      const writtenIds = new Set(rows.map((row) => row.id));
      const ruleBlocked = rows.filter((row) => row.ruleBlocked);
      for (const row of ruleBlocked) ruleBlockedSet.add(row.id);
      const lifted = images.filter((image) => writtenIds.has(image.id));
      const liftedIds = lifted.map((image) => image.id);
      liftedAll.push(...lifted);
      // The groups that committed get their follow-ups even when a sibling group's UPDATE rejected:
      // their rows are lifted either way, and a retry reaches them only while they still match the
      // lift. The rejection is rethrown once they have run.
      try {
        const postIds = uniq(lifted.map(({ postId }) => postId).filter(isDefined));
        await Promise.all([
          // Never rejects, and sits in this batch so a sibling follow-up's failure cannot skip it: a
          // retry no longer sees the request as open.
          notifyMinorReviewsAnswered(
            rows.flatMap((row) => {
              const image = lifted.find(({ id }) => id === row.id);
              const cleared = row.wasMinor && !row.minor;
              return image && row.answersRequest && (cleared || row.minor)
                ? [
                    {
                      imageId: row.id,
                      ownerId: image.userId,
                      kept: !cleared,
                      nsfwLevel: row.nsfwLevel,
                    },
                  ]
                : [];
            })
          ),
          // Drops its blocks' deferred effects unfired.
          liftedIds.length &&
            dbWrite.$executeRaw`DELETE FROM "ImageDeferredBlockEffect" WHERE "imageId" = ANY(${liftedIds}::int[])`,
          upsertTagsOnImageNew(
            imageTagsForReview
              .filter(({ imageId }) => writtenIds.has(imageId))
              .map(({ imageId, tagId }) => ({
                imageId,
                tagId,
                disabled: true,
                needsReview: false,
              })),
            { withheld: { csamReview, then: 'skip' } }
          ),
          // This lift's own review row is not an earlier moderator review: the rescan still runs.
          rerateLiftedImages(restoredIds, rows.map((row) => row.ownReviewId).filter(isDefined)),
          dropBlockedImageDeleteQueue(restoredIds),
          restartBlockedImageDeleteClock([...keptIds]),
          queueImageSearchIndexUpdate({
            ids: restoredIds,
            action: SearchIndexUpdateQueueAction.Update,
          }),
          keptIds.size &&
            queueImageSearchIndexUpdate({
              ids: [...keptIds],
              action: SearchIndexUpdateQueueAction.Delete,
            }),
          // The unblock SQL above can rewrite "minor", which no trigger watches.
          queueDocumentsForImageMinorChanges({ minorImageIds: liftedIds }),
          deleteImagTagsForReviewByImageIds(liftedIds),
          // Comic projects are gated on `Image.needsReview`/`ingestion`/
          // `tosViolation`. Unblock flips those, but `processImageScanWorkflow`
          // (where the standard re-queue lives) isn't on this code path —
          // re-queue here so the search index re-evaluates visibility.
          queueComicsForPanelImages(liftedIds),
          ...ruleBlocked.map((row) => {
            const image = lifted.find(({ id }) => id === row.id);
            return (
              image &&
              notifyImageAutoBlocked({
                imageId: image.id,
                userId: image.userId,
                reason: row.ruleReason,
                logName: 'unblock-images',
                type: image.type,
              })
            );
          }),
        ]);
        // A plain accept that left the image unflagged is a ruling too.
        const fromMinorQueue = new Set(grouped[MINOR_REVIEW_QUEUE] ?? []);
        if (minorRulingModeratorId)
          await disableMinorTagsAfterRulingLogged({
            imageIds: rows
              .filter((row) => fromMinorQueue.has(row.id) && !row.minor)
              .map((row) => row.id),
            moderatorId: minorRulingModeratorId,
            kind: removeMinorFlag ? 'explicit' : 'implicit',
          });
        // Bust after the writes above land so a concurrent reader can't refill the cache from pre-update rows.
        if (postIds.length) await bustCachesForPosts(postIds);

        if (moderatorId) {
          // A kept row must not log 'review': that is a takedown activity, which licenses retraction.
          // A restore out of the minor queue was logged with its write, above.
          const fromMinor = new Set(grouped[MINOR_REVIEW_QUEUE] ?? []);
          const otherRestored = restoredIds.filter((id) => !fromMinor.has(id));
          if (otherRestored.length)
            await trackModActivity(moderatorId, {
              entityType: 'image',
              entityId: otherRestored,
              activity: 'review',
            });
          const ownerKeptIds = [...keptIds].filter(
            (id) => !ruleBlocked.some((row) => row.id === id)
          );
          if (ownerKeptIds.length)
            await trackModActivity(moderatorId, {
              entityType: 'image',
              entityId: ownerKeptIds,
              activity: LIFT_KEPT_ACTIVITY,
            });
          if (ruleBlocked.length)
            await trackModActivity(moderatorId, {
              entityType: 'image',
              entityId: ruleBlocked.map((row) => row.id),
              activity: LIFT_RULE_BLOCKED_ACTIVITY,
            });
        }
        kept.push(...keptIds);
        restoredAll.push(...restoredIds);
      } catch (error) {
        if (!rejected) throw error;
        logToAxiom({
          type: 'error',
          name: 'unblock-images',
          message: 'lift follow-ups failed after a sibling group rejected',
          error: safeError(error),
        });
      }
      if (rejected) throw rejected.reason;
    } catch (error) {
      failure ??= { error };
    }
  });
  {
    // A row the lift put under its rule Block stays blocked, so its pHash stays on the blocklist, even
    // when another lifted row shares it: the blocklist is per hash. Once, over every chunk.
    const keptHashes = new Set(
      liftedAll
        .filter(({ id }) => ruleBlockedSet.has(id))
        .map(({ pHash }) => pHash)
        .filter(isDefined)
    );
    const unblocklisted = liftedAll.filter(
      ({ id, pHash }) => pHash != null && !ruleBlockedSet.has(id) && !keptHashes.has(pHash)
    );
    try {
      await bulkRemoveBlockedImages(unblocklisted.map(({ pHash }) => pHash).filter(isDefined), {
        step: 'unblock',
        imageIds: unblocklisted.map(({ id }) => id),
        actorUserId: moderatorId,
      });
    } catch (error) {
      // After a chunk rejected, its error is the one rethrown; this one is logged, not lost.
      if (!failure) throw error;
      logToAxiom({
        type: 'error',
        name: 'unblock-images',
        message: 'blocklist removal failed after a lift chunk rejected',
        error: safeError(error),
      });
    }
  }
  // The appeals of the rows that committed settle even after a chunk rejected: those rows are lifted.
  // Each step has its own try, so an appeal throw does not skip the remix mark. The first error is
  // rethrown (a chunk rejection first); any later one is logged under the step that threw it.
  let stepError: { error: unknown } | undefined = failure;
  const runStep = async (message: string, step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      if (!stepError) {
        stepError = { error };
        return;
      }
      logToAxiom({ type: 'error', name: 'unblock-images', message, error: safeError(error) });
    }
  };
  // A row the lift put under its rule Block keeps its appeal pending: settling it would lift it again.
  const appealImageIds = liftedAll
    .filter((img) => img.needsReview === 'appeal' && !ruleBlockedSet.has(img.id))
    .map((img) => img.id);
  if (appealImageIds.length > 0) {
    await runStep('appeal resolution failed after an earlier unblock error', () =>
      resolveEntityAppeal({
        ids: appealImageIds,
        entityType: EntityType.Image,
        status: AppealStatus.Approved,
        userId: moderatorId,
        csamReview,
      })
    );
  }
  // Prevent remix-source audit job from re-flagging accepted images
  await runStep('remix-source review mark failed after an earlier unblock error', () =>
    markRemixSourceReviewed(liftedAll)
  );
  if (stepError) throw stepError.error;

  // Kept apart: a row kept blocked while its owner is deleted was not restored.
  const keptSet = new Set(kept);
  const restoredSet = new Set(restoredAll);
  return {
    restored: images.filter((img) => restoredSet.has(img.id)),
    kept: images.filter((img) => keptSet.has(img.id)),
  };
}

/**
 * Removed for CSAM, or under the moderator-only review flag and not dismissed from its queue. A block
 * of a held image sends no owner notice and actions no report: for one under review they wait in
 * `ImageDeferredBlockEffect` for the review to close.
 */
const heldImageSql = Prisma.raw(csamHeldImageSql('"Image"'));

/**
 * Returns the ids the block left held, and those under the moderator-only review flag, read on the
 * primary under the block's row locks: not as a replica last saw them. With `deferFor`, a held image
 * not removed for CSAM gets its deferred-effect row in the same transaction. With `moderatorId`, so
 * does the takedown's ModActivity row: the CDN access sync reads the block as a takedown only with
 * that row, and a run between the two would deny without ever retracting. The shared delete's
 * `hidden` step (`content-deletion.db.ts`) writes the same block columns; change both together.
 */
export async function writeModeratorBlock(
  ids: number[],
  deferFor?: { blockedBy?: number; violationType?: string; reportReason?: ReportReason },
  { moderatorId }: { moderatorId?: number } = {}
): Promise<{
  held: Set<number>;
  underReview: Set<number>;
  removedForCsam: Set<number>;
  /** "pHash" per id, read here rather than off a replica that may not have the scan's hash yet. */
  pHashes: Map<number, bigint | null>;
}> {
  if (!ids.length)
    return {
      held: new Set(),
      underReview: new Set(),
      removedForCsam: new Set(),
      pHashes: new Map(),
    };
  const written = await dbWrite.$transaction(async (tx) => {
    // Locks the rows and reads what they were before this block.
    const prior = await tx.$queryRaw<{ id: number; removed: boolean }[]>`
      SELECT id, ingestion = 'Blocked' AS removed FROM "Image" WHERE id = ANY(${ids}::int[]) FOR UPDATE
    `;
    const alreadyRemoved = prior.filter((r) => r.removed).map((r) => r.id);
    await tx.$executeRaw`
      UPDATE "Image" SET
        ingestion = 'Blocked',
        "nsfwLevel" = ${NsfwLevel.Blocked},
        "blockedFor" = CASE WHEN ${csamBlockedSql()} THEN "blockedFor" ELSE ${
      BlockedReason.Moderated
    } END,
        "updatedAt" = NOW(),
        "metadata" = CASE WHEN jsonb_typeof("metadata") = 'object' THEN "metadata" - 'ruleId' - 'ruleReason' ELSE "metadata" END
      WHERE id = ANY(${ids}::int[])
    `;
    if (moderatorId)
      await trackModActivity(
        moderatorId,
        { entityType: 'image', entityId: [...ids], activity: 'review' },
        tx
      );
    // A statement of its own, after the UPDATE took the row locks: one that waited on a dismissal
    // reads the set-aside row that dismissal committed.
    const rows = await tx.$queryRaw<
      {
        id: number;
        held: boolean;
        removedForCsam: boolean;
        underReview: boolean;
        pHash: bigint | null;
      }[]
    >`
      SELECT id, ${heldImageSql} AS held, ${csamBlockedSql()} AS "removedForCsam",
        "needsReview" = 'csam' AS "underReview", "pHash"
      FROM "Image" WHERE id = ANY(${ids}::int[])
    `;
    const deferIds = rows.filter((r) => r.held && !r.removedForCsam).map((r) => r.id);
    // A re-block of an image already removed defers its reports, not a notice.
    if (deferFor && deferIds.length)
      await tx.$executeRaw`
        INSERT INTO "ImageDeferredBlockEffect"
          ("imageId", "violationType", "notifyOwner", "reportReason", "blockedBy")
        SELECT id, ${
          deferFor.violationType ?? null
        }::text, NOT (id = ANY(${alreadyRemoved}::int[])),
          ${deferFor.reportReason ?? null}::text, ${deferFor.blockedBy ?? null}::int
        FROM unnest(${deferIds}::int[]) AS id
        ON CONFLICT ("imageId") DO UPDATE SET
          "notifyOwner" = "ImageDeferredBlockEffect"."notifyOwner" OR EXCLUDED."notifyOwner",
          "reportReason" = COALESCE("ImageDeferredBlockEffect"."reportReason", EXCLUDED."reportReason")
      `;
    const idsWhere = (key: 'held' | 'underReview' | 'removedForCsam') =>
      new Set(rows.filter((r) => r[key]).map((r) => r.id));
    return {
      held: idsWhere('held'),
      underReview: idsWhere('underReview'),
      removedForCsam: idsWhere('removedForCsam'),
      pHashes: new Map(rows.map((r) => [r.id, r.pHash])),
    };
  });
  await evictHomeBlocksForImages({ imageIds: ids });
  return written;
}

/** Logged when an owner notice goes out for an image under the moderator-only review flag. */
export function logNoticeUnderReview(images: { id: number; userId: number }[]) {
  for (const { id, userId } of images)
    logToAxiom({ type: 'warning', name: 'image-notice-under-review', imageId: id, userId });
}

/** The columns a CSAM block writes on an "Image" row. */
export const CSAM_IMAGE_BLOCK = {
  ingestion: 'Blocked',
  nsfwLevel: NsfwLevel.Blocked,
  blockedFor: BlockedReason.CSAM,
} as const;

/** A caller's transaction, as the CSAM block runs on it: its write of the block, and raw SQL. */
export type CsamBlockTransaction = MarkerClearClient & {
  /** Writes `CSAM_IMAGE_BLOCK` on exactly `ids`. */
  writeBlock(ids: number[]): Promise<unknown>;
};

/**
 * The CSAM block of listed images, on the caller's transaction: every filing path runs this one.
 * The account-deletion markers go with the block, since a grace breadcrumb left on would let an
 * account restore un-block it; a failure of either rolls the caller's transaction back.
 */
export async function blockImagesAsCsamInTransaction(ids: number[], tx: CsamBlockTransaction) {
  if (!ids.length) return;
  await tx.writeBlock(ids);
  await clearAccountDeletionImageMarkers({ ids }, tx);
}

type BlockStepRunner = (step: string, fn: () => Promise<unknown>) => Promise<unknown>;

/**
 * What an image block runs besides its row write, the one list every block path uses. `alongside`
 * may run while the write is in flight; `after` follows it, and queues the documents even when
 * `beforeDocuments` (the moderator block's blocklist write) throws.
 */
function imageBlockSteps(ids: number[], run: BlockStepRunner = (_step, fn) => fn()) {
  return {
    alongside: () =>
      Promise.all([
        run('search', () =>
          queueImageSearchIndexUpdate({ ids, action: SearchIndexUpdateQueueAction.Delete })
        ),
        // A block bypasses `processImageScanWorkflow`, so the parent comic project is queued here;
        // without it the comic stays indexed in its pre-block state.
        run('comics', () => queueComicsForPanelImages(ids)),
      ]),
    after: async ({
      postIds,
      markersCleared = false,
      beforeDocuments,
    }: {
      postIds: number[];
      /** The caller cleared the account-deletion markers of every one of `ids`, with the block. */
      markersCleared?: boolean;
      beforeDocuments?: () => Promise<void>;
    }) => {
      // A block outranks an account-deletion grace block: left on, a later account restore would
      // read the grace breadcrumbs and un-block it. After the write, not alongside it: both UPDATE
      // the same rows by id, and two concurrent row-lock acquisitions over one id set can deadlock.
      if (!markersCleared) await run('markers', () => clearAccountDeletionImageMarkers({ ids }));
      // After the write commits, so a concurrent reader can't refill with the pre-block state.
      if (postIds.length) await run('posts', () => bustCachesForPosts(postIds));
      // The resource picker's official pin caches its records for 60 s, images included: drop them
      // all (a handful), so a blocked image leaves the pin now rather than at the ttl.
      await run('official-pin', () => bustAllOfficialPinRecords());
      try {
        await beforeDocuments?.();
      } finally {
        await run('documents', () => queueDocumentsForBlockedImages(ids));
      }
    },
  };
}

/**
 * Runs the block steps after a CSAM block commits, plus the home-block eviction a moderator block's
 * write does itself. The caller clears the account-deletion markers with the block, where a failure
 * is the block's. Never throws: the block stands, so a failed step is logged.
 */
export async function afterCsamImageBlock(target: { imageIds: number[] } | { userId: number }) {
  const run: BlockStepRunner = async (step, fn) => {
    try {
      return await fn();
    } catch (error) {
      logToAxiom({
        name: 'csam-image-block',
        type: 'error',
        message: `after-block step failed: ${step}`,
        error: (error as Error)?.message,
        payload: { important: true },
      });
    }
  };
  let imageIds: number[];
  if ('userId' in target) {
    await run('home-blocks', () => evictHomeBlocksForImages({ userId: target.userId }));
    const owned = (await run('owned-ids', () =>
      // primary: the ids of the block that just committed.
      dbWrite.image.findMany({ where: { userId: target.userId }, select: { id: true } })
    )) as { id: number }[] | undefined;
    imageIds = owned?.map((image) => image.id) ?? [];
  } else {
    imageIds = target.imageIds;
    if (!imageIds.length) return;
    await run('home-blocks', () => evictHomeBlocksForImages({ imageIds }));
  }
  for (const ids of chunk(imageIds, 1000)) {
    const steps = imageBlockSteps(ids, run);
    await steps.alongside();
    const posts = (await run('post-ids', () =>
      // primary: the post ids of rows the block just wrote.
      dbWrite.image.findMany({
        where: { id: { in: ids }, postId: { not: null } },
        select: { postId: true },
      })
    )) as { postId: number | null }[] | undefined;
    await steps.after({
      postIds: uniq((posts ?? []).map((p) => p.postId).filter(isDefined)),
      markersCleared: true,
    });
  }
}

export async function handleBlockImages({
  ids: imageIds,
  userId,
  include,
  moderatorId,
}: ImageModerationBlockSchema) {
  if (!imageIds?.length && !userId) throw new Error('one of "ids" or "userId" is required');
  const images = await dbRead.image.findMany({
    where: { id: imageIds ? { in: imageIds } : undefined, userId },
    select: {
      id: true,
      userId: true,
      pHash: true,
      postId: true,
      nsfwLevel: true,
      blockedFor: true,
      needsReview: true,
    },
  });
  await Limiter({ batchSize: 100, limit: 10 }).process(images, async (images) => {
    const ids = images.map((x) => x.id);
    const postIds = uniq(images.map(({ postId }) => postId).filter(isDefined));
    const steps = imageBlockSteps(ids);

    let held = new Set<number>();
    let underReview = new Set<number>();
    let removedForCsam = new Set<number>();
    let pHashes = new Map<number, bigint | null>();
    await Promise.all([
      writeModeratorBlock(
        ids,
        include?.includes('user-notification') ? { blockedBy: moderatorId } : undefined,
        { moderatorId: imageIds?.length ? moderatorId : undefined }
      )
        .then((written) => {
          ({ held, underReview, removedForCsam, pHashes } = written);
        })
        .then(() => clearReviewFlagsOnBlock(ids))
        .then(() => keepPendingAppealFlags(ids)),
      steps.alongside(),
    ]);
    await steps.after({
      postIds,
      beforeDocuments: async () => {
        if (include?.includes('phash-block')) {
          logCsamBlocklistNoHash(
            ids.filter((id) => removedForCsam.has(id) && !pHashes.get(id)),
            'block'
          );
          await bulkAddBlockedImages({
            data: images
              .map(({ id, blockedFor }) => {
                const pHash = pHashes.get(id);
                if (!pHash) return null;
                return {
                  hash: pHash,
                  // A CSAM entry only for a confirmed CSAM block; the review flag alone writes TOS.
                  reason: removedForCsam.has(id)
                    ? BlockImageReason.CSAM
                    : nonCsamBlockReason(blockedFor ?? BlockedReason.Moderated),
                };
              })
              .filter(isDefined),
            context: {
              step: 'block',
              imageIds: images.map(({ id }) => id),
              actorUserId: moderatorId,
            },
          });
        }
      },
    });
    if (include?.includes('user-notification')) {
      const notified = images.filter(
        (img) => !held.has(img.id) && !isFeedbackCaptureOwner(img.userId)
      );
      logNoticeUnderReview(
        notified.filter((img) => underReview.has(img.id)).map(({ id, userId }) => ({ id, userId }))
      );
      await Promise.all(
        notified.map((img) =>
          createNotification({
            userId: img.userId,
            type: 'tos-violation',
            category: NotificationCategory.System,
            key: `tos-violation:image:${crypto.randomUUID()}`,
            details: {
              modelName: img.postId ? `post #${img.postId}` : 'a post',
              entity: 'image',
              url: `/images/${img.id ?? ''}`,
            },
          }).catch()
        )
      );
    }

    // A moderator's removal settles the images' open TOS reports, as the reports queue does. Held
    // images and those under the review flag keep theirs for the CSAM queue; an account-wide removal
    // moves none. Last, so a failure cannot fail a removal that has already notified the owners.
    if (moderatorId && !!imageIds?.length)
      await actionPendingTosReports(
        ids.filter((id) => !held.has(id) && !underReview.has(id)),
        moderatorId
      ).catch((e: unknown) =>
        logToAxiom({
          type: 'error',
          // Only the reads before the status UPDATE can throw: the rewards after it are allSettled and
          // the resolved-marker write catches its own error. So every report is still Pending.
          name: 'block-images-reports-not-settled',
          imageIds: ids,
          error: safeError(e),
        })
      );
  });

  if (moderatorId && userId) {
    await trackModActivity(moderatorId, {
      entityType: 'user',
      entityId: userId,
      activity: 'removeContent',
    });
  }

  // Blocking a whole account can be tens of thousands of ids; its own avatar is the one that matters.
  if (userId) await refreshProfilePicturesForUsers([userId]);
  else await refreshProfilePicturesForImages(images.map((x) => x.id));

  // Prevent remix-source audit job from re-flagging blocked images
  await markRemixSourceReviewed(images);

  return images;
}

// NOTE: the moderator `image.moderate` verdict (block/unblock from the review queue + inline badges) now
// lives in the moderator spoke app (apps/moderator); the main app delegates via callModAction. The
// handleBlockImages/handleUnblockImages primitives below remain only for the not-yet-migrated consumers
// that call them directly (the Knights-of-New-Order game, the /api/mod/{remove,restore}-images automation
// endpoints). Their `include: ['phash-block' | 'user-notification']` branches are dead until those callers
// migrate — do not add new callers.

export async function updateNsfwLevel(ids: number | number[]) {
  if (!Array.isArray(ids)) ids = [ids];
  ids = [...new Set(ids)]; // dedupe
  if (!ids.length) return;
  const recompute = tagLevelRecomputeSql(ids);
  if (recompute) await dbWrite.$executeRawUnsafe(recompute);
  await refreshImageLevelCaches(ids);
}

/** What reads an image's level outside the row: thumbnails, profile pictures, search documents. */
export async function refreshImageLevelCaches(ids: number[]) {
  if (!ids.length) return;
  await Promise.all([refreshThumbnailCache(ids), refreshProfilePicturesForImages(ids)]);
  await queueDocumentsForImageMinorChanges({ levelImageIds: ids });
}

/**
 * Rates images a lift just took off the Blocked level (the lift itself resets and unlocks them), then
 * sends a never-tagged one the recompute leaves unrated back to the scanner. The recompute skips a
 * locked row, so a moderator's rating since the lift stands. A song, which the recompute skips, is
 * re-rated from its own scans instead.
 */
export async function rerateLiftedImages(ids: number[], ownReviewIds: number[] = []) {
  ids = [...new Set(ids)];
  if (!ids.length) return;
  await updateNsfwLevel(ids);
  await rerateLiftedSongs(ids);
  await rescanUnratedImages(ids, ownReviewIds);
}

/** A song's failed re-rate only logs: the lift has committed. */
export async function rerateLiftedSongs(ids: number[]) {
  // primary: the lift just reset these rows
  const songs = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Image" WHERE id = ANY(${ids}::int[]) AND type = 'audio'`;
  for (const { id } of songs) await rerateSongSafely(id, 'lift');
}

/**
 * The recompute rates an image from its live tags, so one the scanner never tagged (blocked before
 * its scan landed) stays at level 0. Rather than leave it Scanned with no rating, send it back to
 * the scanner. An image with tags, live or disabled by a moderator, or with an earlier moderator
 * review, is left as it is: a rescan would re-audit it over the moderator's ruling. The caller's own
 * review row does not count: written after this runs, or named in `ownReviewIds` when the lift wrote
 * it with its UPDATE (a minor-queue restore). One out of rescan retries goes to
 * `Error` instead, where
 * the scan would leave it anyway, as `queueNeverScannedRescan` does.
 */
export async function rescanUnratedImages(ids: number[], ownReviewIds: number[] = []) {
  if (!ids.length) return;
  const outOfRetries = rescanRetriesSpentSql('i');
  const rows = await dbWrite.$queryRaw<{ id: number; ingestion: ImageIngestionStatus }[]>`
    UPDATE "Image" i
    SET ingestion = CASE WHEN ${outOfRetries}
      THEN ${ImageIngestionStatus.Error}::"ImageIngestionStatus"
      ELSE ${ImageIngestionStatus.Rescan}::"ImageIngestionStatus"
    END
    WHERE i.id = ANY(${ids}::int[])
      AND i.ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
      AND i."nsfwLevel" = 0
      AND i."blockedFor" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "TagsOnImageDetails" t WHERE t."imageId" = i.id)
      AND NOT EXISTS (
        SELECT 1 FROM "ModActivity" m
        -- A lift kept blocked, for a deleted owner or under its rule's Block, is a moderator review too.
        WHERE m."entityType" = 'image' AND m."entityId" = i.id
          AND m.activity = ANY(${[
            'review',
            LIFT_KEPT_ACTIVITY,
            LIFT_RULE_BLOCKED_ACTIVITY,
          ]}::text[])
          AND m.id <> ALL(${ownReviewIds}::int[])
      )
    RETURNING i.id, i.ingestion
  `;
  const queued = rows.filter((r) => r.ingestion === ImageIngestionStatus.Rescan).map((r) => r.id);
  if (!queued.length) return;
  await dbWrite.$executeRaw`
    INSERT INTO "JobQueue" (type, "entityType", "entityId")
    SELECT 'ImageScan'::"JobQueueType", 'Image'::"EntityType", id
    FROM unnest(${queued}::int[]) AS id
    ON CONFLICT DO NOTHING
  `;
}

export const dropBlockedImageDeleteQueue = (ids: number[]) =>
  dropBlockedImageDeleteQueueOn(kyselyOver(dbWrite), ids);

export const restartBlockedImageDeleteClock = (ids: number[]) =>
  restartBlockedImageDeleteClockOn(kyselyOver(dbWrite), ids);

export const updateImageReportStatusByReason = ({
  id,
  reason,
  status,
  actorId,
}: {
  id: number;
  reason: ReportReason;
  status: ReportStatus;
  actorId: number;
}) => {
  // Stamped only on a real change: `statusSetAt` drives the reporter notifications, so re-stamping a
  // report already in this status would notify its reporter again.
  return dbWrite.$queryRaw<{ id: number; userId: number }[]>`
    UPDATE "Report" r SET
      status = ${status}::"ReportStatus",
      "statusSetAt" = CASE WHEN r.status = ${status}::"ReportStatus" THEN r."statusSetAt" ELSE now() END,
      "statusSetBy" = CASE WHEN r.status = ${status}::"ReportStatus" THEN r."statusSetBy" ELSE ${actorId} END
    FROM "ImageReport" i
    WHERE i."reportId" = r.id
      AND i."imageId" = ${id}
      AND r.reason = ${reason}::"ReportReason"
      AND r.status IN ${openReportStatusesSql}
    RETURNING id, "userId"
  `;
};

/** Actions the Pending TOS reports on these images and pays their reporters, filer and co-reporters,
 *  through `bulkSetReportStatus`: a report another path has moved since is left as it is. A report on
 *  a banned owner's image closes unpaid, as the moderator app's report queue closes it: the ban
 *  removed the image, not a ruling on the report. */
export const actionPendingTosReports = async (ids: number[], actorId: number) => {
  if (!ids.length) return;
  // On the primary: a ban from moments ago may not have reached a replica.
  const reports = await dbWrite.$queryRaw<{ id: number; ownerBanned: boolean }[]>`
    SELECT r.id, bool_or(u."bannedAt" IS NOT NULL) AS "ownerBanned" FROM "Report" r
    JOIN "ImageReport" i ON i."reportId" = r.id
    JOIN "Image" img ON img.id = i."imageId"
    LEFT JOIN "User" u ON u.id = img."userId"
    WHERE i."imageId" = ANY(${ids}::int[])
      AND r.reason = ${ReportReason.TOSViolation}::"ReportReason"
      AND r.status = ${ReportStatus.Pending}::"ReportStatus"
    GROUP BY r.id
  `;
  const unpaid = new Set(reports.filter((r) => r.ownerBanned).map((r) => r.id));
  const moved = await bulkSetReportStatus({
    ids: reports.map((r) => r.id),
    status: ReportStatus.Actioned,
    userId: actorId,
    fromStatus: ReportStatus.Pending,
    rewardRemovedReporters: false,
    paysNoReporter: (reportId) => unpaid.has(reportId),
  });
  // The moderator app's resolved marker, so a lagging replica does not hand them back to its queue.
  if (moved.length)
    await redis
      .hSetMultiWithExpire(
        REDIS_KEYS.REPORT.RESOLVED_RECENT,
        moved.flatMap((id) => [String(id), '1']),
        REPORT_RESOLVED_MARKER_TTL_SECONDS
      )
      .catch((e: unknown) =>
        logToAxiom({ type: 'error', name: 'report-resolved-marker', error: safeError(e) })
      );
};

/** The moderator app's `RESOLVED_MARKER_TTL_SECONDS`. */
const REPORT_RESOLVED_MARKER_TTL_SECONDS = 300;

/** The image's open reports (`OPEN_REPORT_STATUSES`) for one reason. */
export const getOpenImageReportIds = async (id: number, reason: ReportReason) =>
  (await getOpenImageReportIdsByImage([id], reason)).get(id) ?? [];

/** `getOpenImageReportIds` for many images: image id to its open report ids, primary-read. */
export const getOpenImageReportIdsByImage = async (imageIds: number[], reason: ReportReason) => {
  const byImage = new Map<number, number[]>();
  for (const ids of chunk(uniq(imageIds), 1000)) {
    const rows = await dbWrite.$queryRaw<{ imageId: number; id: number }[]>`
      SELECT i."imageId", r.id FROM "Report" r
      JOIN "ImageReport" i ON i."reportId" = r.id
      WHERE i."imageId" = ANY(${ids}::int[])
        AND r.reason = ${reason}::"ReportReason"
        AND r.status IN ${openReportStatusesSql}
    `;
    for (const { imageId, id } of rows) byImage.set(imageId, [...(byImage.get(imageId) ?? []), id]);
  }
  return byImage;
};

export const getImageDetail = async ({
  id,
  userId,
  isModerator,
  ownerSeesHeld = false,
  music,
}: GetByIdInput & {
  userId?: number;
  isModerator?: boolean;
  ownerSeesHeld?: boolean;
  /** `assertImageVisibleToViewer`'s `music`. */
  music?: boolean;
}) => {
  // The resource and tag caches are keyed by image id alone, so the viewer check runs first.
  await assertImageVisibleToViewer({ id, userId, isModerator, ownerSeesHeld, music });
  const [resourcesData, tagsData] = await Promise.all([
    imageResourcesCache.fetch([id]),
    imageTagsCache.fetch([id]),
  ]);

  const resources = (resourcesData[id]?.resources ?? []).map((r) => ({
    id: r.modelVersionId, // Use modelVersionId as identifier (ImageResourceNew has no id column)
    modelVersion: { id: r.modelVersionId, name: r.versionName },
    detected: r.detected,
  }));

  const tags = (tagsData[id]?.tags ?? []).map((t) => ({
    automated: t.automated,
    tag: {
      id: t.tagId,
      name: t.tagName,
      isCategory: false, // ImageTag doesn't have isCategory, default to false
    },
  }));

  return { resources, tags };
};

export const getImageById = async ({ id }: GetByIdInput) => {
  return await dbRead.image.findUnique({
    where: { id },
  });
};

export const ingestImageById = async ({
  id,
  operatorInitiated,
}: GetByIdInput & { operatorInitiated?: boolean }) => {
  const images = await dbWrite.$queryRaw<IngestImageInput[]>`
    SELECT id, url, type, width, height, meta->>'prompt' as prompt
    FROM "Image"
    WHERE id = ${id}
  `;
  if (!images?.length) throw new TRPCError({ code: 'NOT_FOUND' });

  const results = await dbWrite.$queryRaw<{ imageId: number; tagId: number }[]>`
    SELECT "imageId", "tagId"
    FROM "TagsOnImageDetails"
    WHERE "imageId" = ${images[0].id} AND NOT "disabled";
  `;

  await upsertTagsOnImageNew(
    results.map(({ imageId, tagId }) => ({ imageId, tagId, disabled: false }))
  );

  return await ingestImage({ image: images[0], operatorInitiated });
};

function extractSubmitErrorMessage(error: unknown): string | null {
  if (!error) return null;
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object') {
    const { errors, title } = error as { errors?: { messages?: unknown }; title?: unknown };
    const messages = errors?.messages;
    if (Array.isArray(messages) && messages.length) return messages.join('; ');
    if (typeof title === 'string') return title;
  }
  return null;
}

// Permanent terminalizes on the first attempt, so only codes that describe this input
// belong here. A systemic code (401/403/404, or 413 when our own body is the thing that
// grew) would terminalize every image submitted during the outage.
const PERMANENT_SUBMIT_STATUSES = [400, 415, 422];

/**
 * 1 when a submit is going out for a row whose last scan went out and never called back: an Error
 * row with no recorded `error`, or a Rescan still in flight. That counts as a failed attempt, or
 * the retry ceiling never applies. Evaluated against the row as it was before the UPDATE that
 * embeds it. A failed non-429 submit adds it on top of its own attempt: two attempts lost, so 2.
 */
const lostScanAttemptSql = () => Prisma.sql`(CASE
  WHEN "ingestion" = 'Error'::"ImageIngestionStatus" AND NOT COALESCE("scanJobs" ? 'error', FALSE)
  THEN 1
  WHEN ${rescanInFlightSql('Image')} THEN 1
  ELSE 0
END)`;

async function markImageScanSubmitFailure({
  dbClient,
  imageId,
  status,
  error,
  retryAfter,
}: {
  dbClient: { $executeRaw: typeof dbWrite.$executeRaw };
  imageId: number;
  status?: number;
  error: unknown;
  /** Seconds from a 429's Retry-After. */
  retryAfter?: number;
}) {
  const reason = extractSubmitErrorMessage(error);
  // A 429 is the orchestrator asking us to wait, not a failed attempt: it must not spend the
  // retry ceilings, and the cron's cooldown starts after the wait it asked for.
  const rateLimited = status === 429;
  const failureClass = rateLimited
    ? ImageScanFailureClass.Transient
    : !!status && PERMANENT_SUBMIT_STATUSES.includes(status)
    ? ImageScanFailureClass.Permanent
    : classifyImageScanFailure({ reason, failureType: 'send-fail' });
  const isPermanent = failureClass === ImageScanFailureClass.Permanent;
  const scanRequestedAt = new Date(Date.now() + (rateLimited ? retryAfter ?? 0 : 0) * 1000);

  const errorJson = JSON.stringify({
    failureType: 'send-fail',
    responseStatus: status,
    reason: reason ?? undefined,
    failureClass,
    at: new Date().toISOString(),
  });

  const updated = await dbClient.$executeRaw`
    UPDATE "Image"
    SET
      -- Transient keeps its status; Error would demote a fresh upload to the hourly lane.
      "ingestion" = CASE
        WHEN NOT ${isPermanent}::boolean THEN "ingestion"
        WHEN ${rescanOfScannedSql()} THEN ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
        ELSE ${ImageIngestionStatus.Error}::"ImageIngestionStatus"
      END,
      "scanRequestedAt" = ${scanRequestedAt},
      "scanJobs" = (jsonb_set(
        jsonb_set(
          COALESCE("scanJobs", '{}'),
          '{retryCount}',
          to_jsonb(
            COALESCE(("scanJobs"->>'retryCount')::int, 0) + ${
              rateLimited ? 0 : 1
            } + ${lostScanAttemptSql()}
          )
        ),
        '{error}',
        -- A run of 429s keeps the moment it started, which bounds the cron's age-out exemption.
        ${errorJson}::jsonb || CASE WHEN ${rateLimited}::boolean THEN jsonb_build_object(
          'firstRateLimitedAt',
          COALESCE(
            CASE WHEN "scanJobs"->'error'->>'responseStatus' = '429'
              THEN "scanJobs"->'error'->'firstRateLimitedAt' END,
            to_jsonb(${new Date().toISOString()}::text)
          )
        ) ELSE '{}'::jsonb END
      ) || ${keepPermanentScanFailureSql()}) - 'rescanSent'
        - CASE WHEN NOT ${isPermanent}::boolean THEN ARRAY[]::text[]
          WHEN ${rescanOfScannedSql()} THEN ${RESTORED_SCAN_DROPPED_KEYS}::text[]
          ELSE ARRAY[${RESCAN_OF_SCANNED_KEY}::text] END
    WHERE id = ${imageId}
      -- Submit retries can outlive the callback, so a late failure must not clobber a verdict.
      AND "ingestion" = ANY(ARRAY['Pending','Rescan','Error']::"ImageIngestionStatus"[])
  `;
  // A permanent failure can put a rescan back to Scanned, which the index may have dropped while it
  // waited; an update for a row left at Error only re-reads it.
  if (isPermanent && updated)
    await queueImageSearchIndexUpdate({
      ids: [imageId],
      action: SearchIndexUpdateQueueAction.Update,
    });

  return failureClass;
}

export const ingestImage = async ({
  image,
  lowPriority,
  tx,
  userId,
  operatorInitiated,
}: {
  image: IngestImageInput;
  lowPriority?: boolean;
  /** A moderator's rescan, set by server code only; see createImageIngestionRequest. */
  operatorInitiated?: boolean;
  tx?: Prisma.TransactionClient;
  userId?: number;
}): Promise<boolean> => {
  const scanRequestedAt = new Date();
  const dbClient = tx ?? dbWrite;

  const parsedImage = ingestImageSchema.safeParse(image);
  if (!parsedImage.success) throw new Error('Failed to parse image data');

  const { url, id, type } = parsedImage.data;

  if (!isAllowedImageScanUrl(url)) {
    // Same guard createImageIngestionRequest applies (which would throw here); checking
    // first routes the rejection through the submit-failure machinery — status 400
    // classifies PERMANENT, so the row terminalizes to Error on this attempt (retry
    // ceiling 1) instead of churning orchestrator submits for media we will never fetch.
    const blocked = new ImageIngestionUrlBlockedError(url);
    const failureClass = await markImageScanSubmitFailure({
      dbClient,
      imageId: id,
      status: 400,
      error: blocked,
    });
    // `lane` is unknown here by construction: it comes from a Flipt read inside
    // `createImageIngestionRequest`, which this rejection returns before. Attributing it to
    // a concrete lane would make a per-lane rejection rate wrong, so it is reported as
    // `unknown` rather than guessed.
    imageScanSubmittedCounter.inc({ lane: 'unknown', result: 'rejected' });
    logToAxiom({
      name: imageIngestionLogName(false),
      type: 'error',
      reason: 'url-not-allowed',
      failureType: 'send-fail',
      failureClass,
      imageId: id,
      mediaType: type,
      url,
    });
    return false;
  }

  const callbackUrl =
    env.IMAGE_SCANNING_CALLBACK ??
    `${env.NEXTAUTH_URL}/api/webhooks/image-scan-result?token=${env.WEBHOOK_TOKEN}`;

  const {
    data: workflowResponse,
    error: submitError,
    status: submitStatus,
    retryAfter,
    useImageScanning,
  } = await createImageIngestionRequest({
    imageId: id,
    url,
    type,
    callbackUrl,
    priority: lowPriority ? 'low' : undefined,
    operatorInitiated,
  }).catch((error: unknown) => {
    // A song's submit also reads and writes the database. A throw must still stamp the attempt, or the
    // cron sees a song that was never sent and re-sends it every run without limit.
    if (type !== MediaType.audio) throw error;
    return {
      data: undefined,
      error,
      status: undefined,
      retryAfter: undefined,
      useImageScanning: false,
    };
  });
  const lane = useImageScanning ? 'imageScanning' : 'new';
  if (!workflowResponse) {
    imageScanSubmittedCounter.inc({ lane, result: 'failed' });
    const failureClass = await markImageScanSubmitFailure({
      dbClient,
      imageId: id,
      status: submitStatus,
      error: submitError,
      retryAfter,
    });
    // createImageIngestionRequest's own log carries neither mediaType nor failureClass.
    logToAxiom({
      name: imageIngestionLogName(useImageScanning),
      type: 'error',
      reason: 'no-workflow-response',
      failureType: 'send-fail',
      failureClass,
      responseStatus: submitStatus,
      error: safeError(submitError),
      imageId: id,
      mediaType: type,
    });
    return false;
  }
  const scanJobsJson = JSON.stringify({ workflowId: workflowResponse.id });
  await dbClient.$executeRaw`
      UPDATE "Image"
      SET
        "scanRequestedAt" = ${scanRequestedAt},
        -- The last failure moves to lastFailure, so the cron keeps this row's retry ceiling
        -- while the new scan is in flight; error itself is cleared, ending any 429 run.
        "scanJobs" = ${scanJobsJson}::jsonb || jsonb_strip_nulls(jsonb_build_object(
          'retryCount', CASE
            WHEN ${lostScanAttemptSql()} = 1
              THEN to_jsonb(COALESCE(("scanJobs"->>'retryCount')::int, 0) + 1)
            ELSE "scanJobs"->'retryCount'
          END,
          'lastFailure', COALESCE("scanJobs"->'error', "scanJobs"->'lastFailure'),
          -- The cron holds a Rescan while this scan runs; any other row drops the mark here.
          'rescanSent', CASE WHEN "ingestion" = 'Rescan'::"ImageIngestionStatus" THEN TRUE END,
          ${RESCAN_OF_SCANNED_KEY}::text, CASE WHEN "ingestion" = 'Rescan'::"ImageIngestionStatus"
            AND COALESCE(("scanJobs"->>${RESCAN_OF_SCANNED_KEY}::text)::boolean, FALSE) THEN TRUE END
        )) || ${keepPermanentScanFailureSql()}
      WHERE id = ${id}
    `;
  imageScanSubmittedCounter.inc({ lane, result: 'success' });
  return true;
};

export function enqueueImageIngestion({
  images,
  name,
  userId,
  lowPriority,
}: {
  images: QueuedImageInput[];
  name: string;
  userId?: number;
  lowPriority?: boolean;
}) {
  if (!images.length) return;

  logToAxiom({
    name: `${name}:enqueue`,
    type: 'info',
    userId,
    message: `Enqueuing ${images.length} images for ingestion`,
    imageIds: images.map((img) => img.id),
  });

  const tasks = images.map(
    (img) => () =>
      ingestImage({ image: img, lowPriority, userId }).catch((error) => {
        logToAxiom({
          name,
          type: 'error',
          userId,
          imageId: img.id,
          message: error instanceof Error ? error.message : String(error),
        });
      })
  );

  limitConcurrency(tasks, 5).catch(() => undefined);
}

// #region [new service methods]
// export function applyUserPreferencesSql(
//   AND: Prisma.Sql[],
//   {
//     excludedUserIds,
//     excludedImageIds,
//     excludedTagIds,
//     userId,
//     hidden,
//   }: UserPreferencesInput & { userId?: number; hidden?: boolean }
// ) {
//   // Exclude specific users
//   if (excludedUserIds?.length)
//     AND.push(Prisma.sql`i."userId" NOT IN (${Prisma.join(excludedUserIds)})`);
//
//   // Exclude specific images
//   if (excludedImageIds?.length) {
//     AND.push(
//       hidden
//         ? Prisma.sql`i."id" IN (${Prisma.join(excludedImageIds)})`
//         : Prisma.sql`i."id" NOT IN (${Prisma.join(excludedImageIds)})`
//     );
//   }
//
//   // Exclude specific tags
//   if (excludedTagIds?.length) {
//     const OR = [
//       Prisma.join(
//         [
//           Prisma.sql`i."ingestion" = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"`,
//           Prisma.sql`NOT EXISTS (
//           SELECT 1 FROM "TagsOnImageDetails" toi
//           WHERE toi."imageId" = i.id AND toi."tagId" IN (${Prisma.join([
//             ...new Set(excludedTagIds),
//           ])}) AND NOT toi.disabled
//         )`,
//         ],
//         ' AND '
//       ),
//     ];
//     if (userId) OR.push(Prisma.sql`i."userId" = ${userId}`);
//     AND.push(Prisma.sql`(${Prisma.join(OR, ' OR ')})`);
//   }
//
//   return AND;
// }

type GetAllImagesRaw = {
  id: number;
  name: string | null;
  url: string;
  nsfwLevel: NsfwLevel;
  width: number | null;
  height: number | null;
  hash: string | null;
  meta?: ImageMetaProps | null;
  hideMeta: boolean;
  hasMeta: boolean;
  onSite: boolean;
  createdAt: Date;
  sortAt: Date;
  mimeType: string | null;
  scannedAt: Date | null;
  ingestion: ImageIngestionStatus;
  blockedFor: BlockedReason | null;
  needsReview: string | null;
  userId: number;
  index: number | null;
  postId: number | null;
  postTitle: string | null;
  modelVersionId: number | null;
  // RAW Post.model3dId — visibility-checked into a nullable output field below
  // (the batched `getVisibleModel3DIds` gate) before reaching the client. Drives
  // the "Posted to 3D Model" chip on the feed-modal path without an ambient
  // `model3d.getByPostId` lookup.
  model3dId: number | null;
  imageId: number | null;
  publishedAt: Date | null;
  unpublishedAt?: Date | null;
  cursorId?: string;
  type: MediaType;
  metadata: ImageMetadata | VideoMetadata | null;
  baseModel?: string;
  availability: Availability;
  minor: boolean;
  acceptableMinor: boolean;
  // Mature and made with a base model that restricts mature images; true for the uploader too.
  restricted: boolean;
  poi?: boolean;
  remixOfId?: number | null;
  hasPositivePrompt?: boolean;
  collectionItemNote?: string | null;
  collectionItemStatus?: CollectionItemStatus | null;
  collectionItemAddedById?: number | null;
};

type GetAllImagesInput = GetInfiniteImagesOutput & {
  user?: SessionUser;
  // Who sees event decorations before launch (see getEventDecorationsForEntity). Set only by
  // routes whose response is never cached for another viewer.
  eventDecorationViewer?: EventViewer;
  // Request color, used to pick which "new & upcoming" board backs `newCreators`.
  domain?: DomainColor;
  // Server-only: not in the tRPC schema, so a client cannot set or lift it.
  newCreatorsMaxFollowers?: number;
  // Server-only: the caller takes a post's images in the requested sort (the gallery's post
  // completion), so the feed service may serve `postIds` for the website too.
  postIdsInRequestedSort?: boolean;
  // Server-only: a hub's held models do not hold this viewer (a moderator on a full credential).
  holdExempt?: boolean;
  // Server-only: the viewer a hub still shows their own taken-down models to (session or full key).
  galleryOwnerId?: number;
  // Server-only: whether the request reads with a moderator's view, and with the owner's view of
  // the user's own unpublished, private and held images. Both default to false, so a caller that
  // names neither reads as a plain viewer; pass `credentialViews(ctx)`.
  asModerator?: boolean;
  asOwner?: boolean;
  headers?: Record<string, string>; // TODO needed?
  dbTarget?: 'read' | 'write' | 'datapacket';
  signal?: AbortSignal;
  // Caller identity forwarded to Meili via X-Search-Actor for abuse/rate
  // correlation. Built upstream via buildSearchActor().
  actor?: string;
};
// Derived from `getAllImages`' return type, which applies `stripImageForInfiniteWire`
// to each item — so this shape is already narrowed to
// `Omit<..., IMAGE_INFINITE_DROPPED_FIELDS>`. Any consumer that reads a dropped field
// (client component or internal server caller) is a compile error. See
// `~/server/utils/image-infinite-wire.ts`.
export type ImagesInfiniteModel = AsyncReturnType<typeof getAllImages>['items'][0] & {
  /** Only in the Hat Turf feed of the viewer's own hats: when their hat on it was placed. */
  turfPlacedAt?: Date;
  /** Only on `image.getOwnScanFailures` items. */
  scanFailure?: ScanFailureKind;
  scanReason?: ScanFailureReason;
};

// Per-call ceiling for the image-feed raw query. The `civitai` postgres role
// has statement_timeout=0 (overriding the cluster's 300s), so a single slow
// run of this query (mean 4.2s / max 115.8s, dominant source of replica
// statement-timeout cancellations) can monopolize the replica's parallel-worker
// budget, back up pgbouncer-ro, and cascade into api-primary health-check
// failures. 20s is comfortably above p99 for healthy runs while bounding
// pathological cases. On timeout the caller returns an empty page (graceful)
// rather than surfacing a 500, with a structured axiom log for observability.
const IMAGE_FEED_STATEMENT_TIMEOUT_MS = 20_000;

// Increments when the image-feed query is server-side cancelled by the
// statement_timeout ceiling above. Labelled by dbTarget so we can see
// which pool the slow query landed on. Distinguished from pg_cancel_backend
// or client AbortSignal cancellations by checking the error message — those
// also use SQLSTATE 57014 but should propagate rather than fall back to empty.
const imageFeedStatementTimeoutCounter = registerCounterWithLabels({
  name: 'image_feed_statement_timeout_total',
  help: 'getAllImages raw query cancelled by server-side statement_timeout',
  labelNames: ['dbTarget'] as const,
});

// The feed service hydrates its pages by id, so an empty by-id page is a fallback to Meilisearch;
// the stage names the branch that emptied it.
const imagesByIdsEmptyCounter = registerCounterWithLabels({
  name: 'images_by_ids_empty_total',
  help: 'getAllImages pages requested by id that came back empty, by the branch that emptied them',
  labelNames: ['stage'] as const,
});
// A feed page DataPacket hydrated as empty, retried on the read replica (hydrateWithReadRescue).
const feedHydrateDatapacketRescueCounter = registerCounterWithLabels({
  name: 'feed_hydrate_datapacket_rescue_total',
  help: 'Feed pages DataPacket hydrated as empty, retried on the read replica, by outcome',
  labelNames: ['outcome'] as const,
});
const IDS_EMPTY_LOG_INTERVAL_MS = 10_000;
let idsEmptyLoggedAt = 0;
/** A feed scoped to a 3D model the viewer cannot reach by id (`canServeModel3DById`) is empty. */
async function model3dGalleryRefused(
  model3dId: number | undefined,
  viewer: { id?: number; isModerator: boolean }
) {
  if (!model3dId) return false;
  const { canServeModel3DById } = await model3dService();
  return !(await canServeModel3DById(model3dId, {
    userId: viewer.id,
    isModerator: viewer.isModerator,
  }));
}

function noteEmptyIdsPage(
  input: {
    ids?: number[];
    sort?: unknown;
    browsingLevel?: number;
    user?: { id?: number; isModerator?: boolean };
  },
  stage: string,
  details?: Record<string, unknown>
) {
  if (!input.ids?.length) return;
  imagesByIdsEmptyCounter.inc({ stage });
  const now = Date.now();
  if (now - idsEmptyLoggedAt < IDS_EMPTY_LOG_INTERVAL_MS) return;
  idsEmptyLoggedAt = now;
  logToAxiom(
    {
      type: 'warning',
      name: 'images-by-ids-empty',
      stage,
      ids: input.ids.length,
      firstIds: input.ids.slice(0, 5),
      sort: input.sort,
      browsingLevel: input.browsingLevel,
      viewerId: input.user?.id,
      isModerator: input.user?.isModerator,
      ...details,
    },
    'civitai-prod'
  );
}

// getImageMetricsObject soft-fallback rate: incremented whenever the ClickHouse
// image-metrics read exceeds CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS and we serve
// empty (TRANSIENT-zero) metrics. Makes the otherwise axiom-only fallback rate
// observable in Prometheus. No label dimension — the timeout has no natural one.
const imageMetricsClickhouseTimeoutCounter = registerCounter({
  name: 'image_metrics_clickhouse_timeout_total',
  help: 'getImageMetricsObject ClickHouse read exceeded the soft-fallback timeout (serves cached counts where warm, omits the id otherwise)',
});

const imageMetricsStaleCacheTimeoutCounter = registerCounter({
  name: 'image_metrics_stale_cache_timeout_total',
  help: 'getImageMetricsObject metric-cache fallback exceeded its own deadline (serves only the ids that landed in time)',
});

/**
 * Who may ask for unpublished content, and over whose work.
 *
 * A moderator may ask about anyone. Everyone else may ask only about themselves,
 * and only when the request is ALREADY scoped to them — the scoping is the
 * authorization, not a separate check that could drift from it. An unscoped
 * `notPublished` from a non-moderator would otherwise return every draft on the
 * site, so a missing `targetUserId` must refuse rather than default.
 *
 * `targetUserId` is the creator being browsed, NOT the viewer. Those are
 * different fields on every path here (`getAllImages` calls the viewer `userId`
 * and the creator `targetUserId`; the search builders call the creator `userId`
 * and the viewer `currentUserId`), and passing the wrong one turns this into a
 * check that always passes.
 */
function canRequestUnpublished({
  isModerator,
  currentUserId,
  targetUserId,
}: {
  isModerator?: boolean;
  currentUserId?: number | null;
  targetUserId?: number | null;
}) {
  if (isModerator) return true;
  return !!currentUserId && !!targetUserId && targetUserId === currentUserId;
}

/**
 * Resolve the `hideChallenges` flag into an `excludedTagIds` entry, in place.
 * Mirrors `enforceBlockedBrowsingTags`: the client sends intent, the server owns
 * the tag id, and every query path picks it up from `excludedTagIds` unchanged.
 * Reads the static config rather than `getChallengeConfig()` so the feed doesn't
 * take a sysRedis round-trip per request.
 */
function applyHideChallengesExclusion(input: {
  hideChallenges?: boolean;
  excludedTagIds?: number[];
}) {
  if (!input.hideChallenges) return;
  input.excludedTagIds = [
    ...new Set([...(input.excludedTagIds ?? []), dailyChallengeConfig.challengeTagId]),
  ];
}

/**
 * The viewer an image feed's tag exclusions and moderator exemptions are resolved for. A
 * narrow-scope key (`asModerator`/`asOwner` false) is neither a moderator nor the owner, so its
 * own feed keeps the exclusions too.
 */
export function feedViewer(input: {
  user?: { id?: number; username?: string | null; isModerator?: boolean };
  asModerator?: boolean;
  asOwner?: boolean;
}) {
  const owner = input.asOwner === true;
  return {
    id: owner ? input.user?.id : undefined,
    username: owner ? input.user?.username ?? undefined : undefined,
    isModerator: input.asModerator === true && !!input.user?.isModerator,
  };
}

/** Whether a feed row is the viewer's own: `ownerId` is `feedViewer`'s id, set only for an owner view. */
export function ownsFeedRow(rowUserId: number, ownerId: number | undefined) {
  return ownerId !== undefined && rowUserId === ownerId;
}

/** A feed item's thumbnail fields for its viewer. */
export function feedThumbnailFields(
  thumbnail:
    | { url: string; nsfwLevel: number; blockMarked?: boolean; ownerMediaAllowed?: boolean }
    | undefined,
  imageNsfwLevel: number,
  creatorId: number,
  viewer: { ownerId?: number; isModerator: boolean }
) {
  const ownersOwn = creatorId === viewer.ownerId && thumbnail?.ownerMediaAllowed === true;
  return {
    nsfwLevel: Math.max(thumbnail?.nsfwLevel ?? 0, imageNsfwLevel),
    thumbnailUrl:
      thumbnail && (thumbnail.blockMarked === false || ownersOwn || viewer.isModerator)
        ? thumbnail.url
        : undefined,
  };
}

const getAllImagesUncaptured = async (
  input: GetAllImagesInput & {
    userId?: number;
    /** Rethrow a statement timeout instead of answering it with an empty page. */
    throwOnStatementTimeout?: boolean;
    /** `false`: the per-image caches serve hits but don't write misses back. */
    cacheWriteBack?: boolean;
    /**
     * With `pending`: a collection whose REVIEW and REJECTED submissions the viewer reviews, so its
     * images not yet rated are shown to them too. Server-set only; checked against the viewer's
     * ownership or MANAGE permission in the query.
     */
    reviewCollectionId?: number;
    /**
     * The owner's own media tab (`isOwnMediaTabRead`): their held, `acceptableMinor`, unrated and
     * still-scanning images show. Server-set only, and lifts nothing without the owner's view.
     */
    ownerSeesHeld?: boolean;
  }
) => {
  // Fail loud rather than serve unfiltered. This path has no way to express a
  // hub — collection membership lives on the search index, not in a column here —
  // so a hubId arriving means the dispatcher routed wrongly. Returning results
  // would hand the caller the global feed labelled as their hub.
  if (input.hubId)
    throw throwInternalServerError(
      new Error('getAllImages cannot serve a hub; hub queries must use the index path')
    );

  // Ahead of every early empty return below: the point of throwing rather than falling back is
  // that the misuse is legible, and an empty page from one of those branches hides it.
  if (input.sort === ImageSort.RecentlyAdded && !input.collectionId) {
    throw throwBadRequestError('Recently Added sort requires a collectionId');
  }

  const blockedEnforcement = await enforceBlockedBrowsingTags(input, feedViewer(input));
  if (blockedEnforcement.emptyResult) {
    noteEmptyIdsPage(input, 'blocked-tags');
    return { nextCursor: undefined, items: [] };
  }
  applyHideChallengesExclusion(input);

  const {
    limit,
    cursor,
    skip,
    sort,
    postId,
    postIds,
    collectionId, // TODO - call this from separate method?
    modelId,
    modelVersionId,
    model3dId,
    imageId, // used in public API
    username,
    period,
    jumpTo,
    periodMode,
    tags,
    generation,
    reviewId,
    newCreators,
    newCreatorsMaxFollowers,
    domain,
    prioritizedUserIds,
    include,
    // hideAutoResources,
    // hideManualResources,
    reactions,
    includeBaseModel,
    types,
    hidden,
    followed,
    fromPlatform,
    requiringMeta,
    user,
    pending,
    publishedOnly,
    notPublished,
    scheduled,
    tools,
    techniques,
    baseModels,
    collectionTagId,
    excludedUserIds,
    excludedTagIds,
    disablePoi,
    disableMinor,
    poiOnly,
    minorOnly,
    pendingReviewOnly,
    cacheWriteBack,
    reviewCollectionId,
  } = input;
  let { browsingLevel, userId: targetUserId, ids } = input;
  let { dbTarget = 'read' } = input;

  // While the DataPacket replica is missing ImageResourceNew backfill, force
  // queries that join ImageResourceNew (modelId/modelVersionId/reviewId filter
  // or baseModels filter) to the writer. Flipt flag lets us flip off post-backfill.
  const joinsImageResourceNew = !!modelId || !!modelVersionId || !!reviewId || !!baseModels?.length;
  if (
    joinsImageResourceNew &&
    dbTarget !== 'write' &&
    (await isFlipt(FLIPT_FEATURE_FLAGS.IMAGE_RESOURCE_USE_WRITE))
  ) {
    dbTarget = 'write';
  }

  const imageDb =
    dbTarget === 'write' ? pgDbWrite : dbTarget === 'datapacket' ? datapacketDbRead : pgDbRead;
  const AND: Prisma.Sql[] = [Prisma.sql`i."postId" IS NOT NULL`];
  const WITH: Prisma.Sql[] = [];
  let orderBy: string;
  const cacheTags: string[] = [];
  // Default-deny: cache only enabled for safe, shareable paths (set explicitly below).
  // Personalized branches set isPersonalized = true. Final cacheTime is forced to 0
  // at the cache-wrapper site if isPersonalized — this makes the invariant
  // ordering-independent so a personalization branch above the modelId/modelVersionId
  // enable site (e.g. `hidden`) can't be silently re-enabled by a later branch.
  let cacheTime = 0;
  let isPersonalized = false;
  const userId = user?.id;
  const { isModerator, id: ownerId } = feedViewer({
    user,
    asModerator: input.asModerator,
    asOwner: input.asOwner,
  });
  if (await model3dGalleryRefused(model3dId, { id: ownerId, isModerator })) {
    noteEmptyIdsPage(input, 'model3d-not-served');
    return { nextCursor: undefined, items: [] };
  }
  // Moderators opting into the "pending review" collection filter get the same
  // unscanned-content visibility as the existing `pending` flag (nsfwLevel = 0 allowed).
  const effectivePending = pending || (isModerator && !!pendingReviewOnly);
  const includeCosmetics = include?.includes('cosmetics'); // TODO: This must be done similar to user cosmetics.

  // Exclude unselectable browsing levels. A mask of only those must not reach the public fallback below.
  const requestedLevel = browsingLevel;
  browsingLevel = onlySelectableLevels(browsingLevel);
  if (requestedLevel && !browsingLevel) {
    noteEmptyIdsPage(input, 'unselectable-level');
    return { items: [], nextCursor: undefined };
  }

  // `applyDomainFeature` only backfills an absent `browsingLevel` on capped
  // (green) domains, so on red/blue it can arrive undefined and reach the SQL as
  // NULL — `(nsfwLevel & NULL)` is NULL, silently dropping every row. Fail closed
  // to public rather than to nothing; widening here would serve levels the caller
  // never asked for.
  if (!browsingLevel) browsingLevel = publicBrowsingLevelsFlag;

  // Parse random cursor seed upfront (needed to determine if we need to fetch seed)
  let parsedRandomCursorSeed: number | undefined;
  if (sort === ImageSort.Random && cursor) {
    const cursorStr = String(cursor);
    const parts = cursorStr.split(':');
    if (parts.length === 3) {
      parsedRandomCursorSeed = Number(parts[0]);
    }
  }

  // Prefetch independent async data in parallel
  const needsCollectionSeed = collectionId && sort === ImageSort.Random && !parsedRandomCursorSeed;
  const [
    prefetchedHiddenImages,
    prefetchedTargetUser,
    prefetchedIsFlipt,
    prefetchedUserFollows,
    prefetchedNewCreators,
    prefetchedCollectionPermissions,
    prefetchedCollectionSeed,
    // A version whose creator curated its showcase (for this site, or else the other) serves that
    // list, in its order, whichever branch the flag below picks for everyone else.
    showcaseIds,
  ] = await Promise.all([
    hidden && userId
      ? dbRead.imageEngagement.findMany({
          where: { userId, type: 'Hide' },
          select: { imageId: true },
        })
      : undefined,
    username && !targetUserId
      ? dbRead.user
          .findUnique({ where: { username }, select: { id: true } })
          .then((u) => u ?? dbWrite.user.findUnique({ where: { username }, select: { id: true } }))
      : undefined,
    prioritizedUserIds?.length
      ? isFlipt('use-model-version-cache-for-images', modelVersionId?.toString(), {
          isModerator: isModerator.toString(),
          userId: userId?.toString() || 'anon',
        })
      : false,
    userId && followed ? getUserFollows(userId) : undefined,
    newCreators
      ? getNewCreatorUserIds({ entity: 'images', domain, maxFollowers: newCreatorsMaxFollowers })
      : undefined,
    collectionId
      ? getUserCollectionPermissionsById({ userId, isModerator, id: collectionId })
      : undefined,
    needsCollectionSeed ? getCollectionRandomSeed() : undefined,
    prioritizedUserIds?.length && modelVersionId
      ? getCarouselShowcaseIds({
          modelVersionId,
          site: showcaseSiteForDomain(domain),
          ownerImageIds: async () =>
            (
              await imagesForModelVersionsCache.fetch([modelVersionId])
            )[modelVersionId]?.images.map((image) => image.id) ?? [],
        })
      : null,
  ]);

  if (hidden) {
    if (!userId) throw throwAuthorizationError();
    const imageIds = prefetchedHiddenImages?.map((x) => x.imageId) ?? [];
    if (imageIds.length) {
      isPersonalized = true; // per-user hidden image set
      AND.push(Prisma.sql`i."id" IN (${Prisma.join(imageIds)})`);
    } else {
      noteEmptyIdsPage(input, 'hidden');
      return { items: [], nextCursor: undefined };
    }
  }

  if (username && !targetUserId) {
    if (!prefetchedTargetUser) throw throwNotFoundError('User not found');
    targetUserId = prefetchedTargetUser.id;
  }
  // A page only this viewer sees: an empty page after a timeout reads to them as "you have none", so
  // the timeout is an error instead. Mirrored by feed-go's Built.PersonalizedViewerID.
  const personalizedPage = !!userId && (!!reactions?.length || targetUserId === userId);

  // Hacked this to use the model version image cache instead
  const prioritizeUser = !!prioritizedUserIds?.length;
  const carousel = carouselSource({
    prioritizeUser,
    versionCacheFlag: !!prefetchedIsFlipt,
    showcaseIds,
  });
  const useModelVersionCache = carousel !== 'none' && carousel !== 'live';
  if (useModelVersionCache) {
    if (cursor) throw throwBadRequestError('Cannot use cursor with prioritizedUserIds');
    if (!modelVersionId)
      throw throwBadRequestError('modelVersionId is required when using prioritizedUserIds');
  }
  if (carousel === 'empty') {
    noteEmptyIdsPage(input, 'prioritized');
    return { items: [], nextCursor: undefined };
  }
  if (carousel === 'curated') ids = showcaseIds!;
  if (carousel === 'version-cache' && modelVersionId) {
    const cachedData = await imagesForModelVersionsCache.fetch([modelVersionId]);
    const versionData = cachedData[modelVersionId];
    if (!versionData || !versionData.images?.length) {
      noteEmptyIdsPage(input, 'prioritized');
      return { items: [], nextCursor: undefined };
    }

    ids = versionData.images.map((img) => img.id);
  }

  // [x]
  if (ids && ids.length > 0) {
    AND.push(Prisma.sql`i."id" = ANY(${ids}::int[])`);
  }
  // [x]
  if (types && types.length > 0) {
    AND.push(Prisma.sql`i.type = ANY(ARRAY[${Prisma.join(types)}]::"MediaType"[])`);
  }
  // The owner view, as the availability clause below: a narrow-scope key gets no owner carve-out,
  // and that clause already binds the same id, so a cached model gallery stays keyed as it was.
  const songsHidden = songsHiddenSql({ music: canSeeSongs(user, isModerator), ownerId });
  if (songsHidden) AND.push(songsHidden);

  // [x]
  if (include.includes('meta')) AND.push(imageHasMetaSql());

  // [x]
  if (fromPlatform) {
    AND.push(Prisma.sql`(i.meta IS NOT NULL AND i.meta ? 'civitaiResources')`);
  }
  // [x]
  if (
    notPublished &&
    canRequestUnpublished({ isModerator, currentUserId: ownerId, targetUserId })
  ) {
    AND.push(Prisma.sql`(p."publishedAt" IS NULL)`);
  } else if (!effectivePending) {
    // Strict published-only, with the owner carve-out gated on the `scheduled`
    // opt-in — the same rule the two Meili builders apply
    // FOR A NON-MODERATOR.
    //
    // Deliberately not claiming full parity, because there isn't any. A
    // moderator's `scheduled` request diverges: Meili emits `publishedAtUnix >
    // now` (scheduled content from every creator), while this path emits the
    // ordinary published feed plus that one moderator's own scheduled posts. So
    // a moderator on a collection or any other DB-pinned view sees a different
    // population than they would on the index. Pre-existing and out of scope
    // here; recorded so the next person checking parity does not read a
    // three-backend claim and stop looking.
    //
    // A fourth site is out of step too: `getImage` (~:6452) still carries the old
    // permissive `OR p."userId" = <viewer>` with no publish predicate.
    //
    // The carve-out used to be a bare `p."userId" = <viewer>` with no publish
    // predicate and no opt-in, so every signed-in caller got their own drafts,
    // bounty entry uploads and orphans mixed into EVERY feed whether or not they
    // asked. `p."publishedAt" > now()` is what makes it mean scheduled rather
    // than unpublished; drafts have a NULL publish time and are reached through
    // the Draft toggle instead (`notPublished`, handled above).
    //
    // Cache keying is NOT carried by this clause — measured, because the obvious
    // reading is that removing the bare owner match widened the key. It does not:
    // the availability carve-out a few lines below binds `userId` into the SQL
    // for every non-moderator, and `queryCacheRaw` hashes the whole statement
    // including its values. So the key stays per-user for the same viewers it
    // always was. A moderator's key does widen — they skip the availability
    // clause too — which shares one key across moderators rather than one each,
    // and cannot collide with a non-moderator's differently-shaped SQL.
    if (ownerId && !publishedOnly && scheduled) {
      AND.push(
        Prisma.sql`(p."publishedAt" < now() OR (p."userId" = ${ownerId} AND p."publishedAt" > now()))`
      );
    } else {
      AND.push(Prisma.sql`(p."publishedAt" < now())`);
    }
  }

  if (!isModerator) {
    AND.push(
      Prisma.sql`((p."availability" != ${Availability.Private} AND i."ingestion" != 'Blocked') OR p."userId" = ${ownerId})`
    );
    AND.push(...blockedMediaListConditions({ userId: ownerId }));
  }

  if (disablePoi) {
    AND.push(Prisma.sql`(i."poi" != TRUE OR p."userId" = ${ownerId})`);
  }
  if (disableMinor) {
    AND.push(
      ownerId
        ? Prisma.sql`(i."minor" != TRUE OR i."userId" = ${ownerId})`
        : Prisma.sql`(i."minor" != TRUE)`
    );
  }
  // Whatever the viewer's settings.
  AND.push(minorMatureImageVisibleSql({ userId: ownerId, isModerator }));
  if (excludedTagIds?.length) {
    const notExcluded = Prisma.sql`NOT EXISTS (
      SELECT 1 FROM "TagsOnImageDetails" toi
      WHERE toi."imageId" = i.id
        AND toi."tagId" IN (${Prisma.join([...new Set(excludedTagIds)])})
        AND toi."disabled" = FALSE
    )`;
    AND.push(ownerId ? Prisma.sql`(${notExcluded} OR i."userId" = ${ownerId})` : notExcluded);
  }

  if (isModerator) {
    if (poiOnly) {
      AND.push(Prisma.sql`(i."poi" = TRUE)`);
    }

    if (minorOnly) {
      AND.push(Prisma.sql`(i."minor" = TRUE)`);
    }
  }

  let from = 'FROM "Image" i';
  const joins: string[] = [];
  // Filter to specific model/review content
  if (!prioritizeUser && (modelId || modelVersionId || reviewId)) {
    from = `FROM "ImageResourceNew" irr`;
    joins.push(`JOIN "Image" i ON i.id = irr."imageId"`);
    if (reviewId) {
      joins.push(`JOIN "ResourceReview" re ON re."modelVersionId" = irr."modelVersionId"`);
      AND.push(Prisma.sql`re."id" = ${reviewId}`);
      // reviewId joins ResourceReview — out of scope for this PR's cache enable.
    } else if (modelVersionId) {
      AND.push(Prisma.sql`irr."modelVersionId" = ${modelVersionId}`);
      // 10 min — model galleries can tolerate brief staleness; bust hooks in
      // post.service.ts fire on image upload/update for the matching tag.
      cacheTime = CacheTTL.md;
      cacheTags.push(`images-modelVersion:${modelVersionId}`);
    } else if (modelId) {
      joins.push(`JOIN "ModelVersion" mv ON mv.id = irr."modelVersionId"`);
      AND.push(Prisma.sql`mv."modelId" = ${modelId}`);
      cacheTime = CacheTTL.md;
      cacheTags.push(`images-model:${modelId}`);
    }
  }

  // Model3D gallery: posts link to a Model3D via Post.model3dId (no
  // ModelVersion / ImageResourceNew chain involved), so this is just a
  // direct filter on the always-present Post join below. Mirrors the
  // collection / model gallery cache shape — Model3D image uploads are
  // captured by the same post.service bust hooks.
  if (model3dId) {
    AND.push(Prisma.sql`p."model3dId" = ${model3dId}`);
    cacheTime = CacheTTL.md;
    cacheTags.push(`images-model3d:${model3dId}`);
  }

  // [x] TODO remove
  if (targetUserId) {
    // WITH.push(
    //   Prisma.sql`collaboratingPosts AS (
    //     SELECT "entityId" id FROM "EntityCollaborator"
    //     WHERE "userId" = ${targetUserId}
    //       AND "entityType" = 'Post'
    //       AND "status" = 'Approved'
    //     )`
    // );

    AND.push(
      // TOOD: Due to performance reasons we cannot add this here yet. Will need to revise with other teams.
      // Prisma.sql`(i."userId" = ${targetUserId} OR i."postId" IN (SELECT id FROM collaboratingPosts))`
      Prisma.sql`i."userId" = ${targetUserId}`
    );
    // user-gallery path: out of scope for this PR; future work could enable
    // cache for targetUserId !== userId via an `images-user:${targetUserId}` tag.
    isPersonalized = true;
  }

  // Filter only followed users
  // [x]
  if (userId && followed && prefetchedUserFollows?.length) {
    isPersonalized = true; // per-user follow set
    AND.push(Prisma.sql`i."userId" IN (${Prisma.join(prefetchedUserFollows)})`);
    const withoutTrees = followedFeedTreeExclusion(prefetchedUserFollows, 'image');
    if (withoutTrees) AND.push(withoutTrees);
  }

  // Filter to creators on the "new & upcoming" board. Unlike `followed` this set is
  // global (per domain, not per viewer), so it deliberately does NOT set
  // isPersonalized — the feed stays cacheable, and the id list is part of the query
  // text the cache keys on.
  if (newCreators) {
    // An empty board (never populated, or a failed nightly run) must return nothing
    // rather than silently degrading to the unfiltered global feed.
    AND.push(
      prefetchedNewCreators?.length
        ? Prisma.sql`i."userId" IN (${Prisma.join(prefetchedNewCreators)})`
        : Prisma.sql`1 = 0`
    );
  }

  // Filter to specific tags
  if (tags?.length) {
    isPersonalized = true; // tag combinations are high-cardinality; skip cache for now
    AND.push(Prisma.sql`i.id IN (
      SELECT "imageId"
      FROM "TagsOnImageDetails"
      WHERE "tagId" IN (${Prisma.join(tags)}) AND "disabled" = FALSE
    )`);
  }

  // Filter to specific generation process
  // [x]
  if (generation?.length) {
    AND.push(Prisma.sql`i."generationProcess" IN (${Prisma.join(generation)})`);
  }

  // Filter to a specific post
  // [x]
  if (postId) AND.push(Prisma.sql`i."postId" = ${postId}`);
  // [x]
  if (!!postIds?.length) AND.push(Prisma.sql`i."postId" IN (${Prisma.join(postIds)})`);

  // Filter to a specific image
  if (imageId) {
    isPersonalized = true; // single-image lookups don't benefit from caching
    AND.push(Prisma.sql`i.id = ${imageId}`);
  }

  if (sort === ImageSort.Random && !collectionId) {
    throw throwBadRequestError('Random sort requires a collectionId');
  }

  if (collectionTagId && !collectionId) {
    throw throwBadRequestError('collectionTagId requires a collectionId');
  }

  // Filter to a specific collection and relevant status:
  // For random sort, parse seed from cursor (format: "seed:sortKey:id") for pagination continuity
  let collectionSeed: number | undefined;
  let parsedRandomCursor: { seed?: number; sortKey?: number; id?: number } | undefined;

  if (collectionId) {
    // Check if user has access to collection (prefetched)
    if (!prefetchedCollectionPermissions?.read) {
      noteEmptyIdsPage(input, 'collection');
      return { nextCursor: undefined, items: [] };
    }

    const displayOwnedItems = ownerId
      ? ` OR (ci."status" <> 'REJECTED' AND ci."addedById" = ${ownerId})`
      : '';

    // Moderators can opt into viewing ALL entries still under review for a collection
    // (owner-only clause intentionally dropped — mods see every REVIEW item, not just
    // their own). Everyone else: accepted items + the requester's own non-rejected items.
    const collectionStatusFilter =
      isModerator && pendingReviewOnly
        ? `ci."status" = 'REVIEW'`
        : `(ci."status" = 'ACCEPTED'${displayOwnedItems})`;

    // For random sort, use prefetched seed or parse from cursor
    if (sort === ImageSort.Random) {
      if (cursor) {
        const cursorStr = String(cursor);
        const parts = cursorStr.split(':');
        if (parts.length === 3) {
          parsedRandomCursor = {
            seed: Number(parts[0]),
            sortKey: Number(parts[1]),
            id: Number(parts[2]),
          };
          collectionSeed = parsedRandomCursor.seed;
        }
      }
      // Use prefetched seed if not in cursor
      if (!collectionSeed) {
        collectionSeed = prefetchedCollectionSeed;
      }
    }

    const useRandomCursor = parsedRandomCursor && sort === ImageSort.Random;
    const seedStr = collectionSeed?.toString() ?? '';

    // Use subquery to compute hash once, then filter/sort on computed value
    WITH.push(
      Prisma.sql`
        ct AS (
          SELECT "imageId", note, status, "addedById", "collectionItemId", "sortKey"
          FROM (
            SELECT
              ci."imageId",
              ci.note,
              ci.status,
              ci."addedById",
              ci.id as "collectionItemId",
              abs(mod(hashtext(concat(ci.id::text, '${Prisma.raw(
                seedStr
              )}')), 1000000000)) as "sortKey"
            FROM "CollectionItem" ci
            WHERE ci."collectionId" = ${collectionId}
              ${Prisma.raw(collectionTagId ? ` AND ci."tagId" = ${collectionTagId}` : ``)}
              AND ci."imageId" IS NOT NULL
              AND ${Prisma.raw(collectionStatusFilter)}
          ) sub
          ${Prisma.raw(
            useRandomCursor &&
              parsedRandomCursor?.sortKey !== undefined &&
              parsedRandomCursor?.id !== undefined
              ? `WHERE (
                  "sortKey" < ${parsedRandomCursor.sortKey}
                  OR (
                    "sortKey" = ${parsedRandomCursor.sortKey}
                    AND "imageId" < ${parsedRandomCursor.id}
                  )
                )`
              : ''
          )}
          ${Prisma.raw(sort === ImageSort.Random ? `ORDER BY "sortKey" DESC` : '')}
        )`
    );
  }

  if (excludedUserIds?.length) {
    AND.push(Prisma.sql`i."userId" != ALL(${excludedUserIds}::int[])`);
  }

  // The owner's media tab, read here in place of the feed so it shows their held images.
  const ownerTab = !!input.ownerSeesHeld && !!ownerId && !collectionId && !requiringMeta;
  const ownTabBySortAt =
    ownerTab &&
    targetUserId === ownerId &&
    (sort === ImageSort.Newest || sort === ImageSort.Oldest) &&
    !effectivePending &&
    !notPublished &&
    !postId &&
    !postIds?.length &&
    !modelId &&
    !modelVersionId &&
    !reviewId &&
    !prioritizeUser;

  const isGallery = modelId || modelVersionId || model3dId || reviewId || userId;
  if (ownTabBySortAt) {
    orderBy = ownTabOrderBy(sort);
  } else if (postId && !modelId) {
    // a post image query won't include modelId
    orderBy = `i."index"`;
  } else {
    // Sort by selected sort
    // if (sort === ImageSort.MostComments) {
    //   orderBy = `im."commentCount" DESC, im."reactionCount" DESC, im."imageId"`;
    //   if (!isGallery) AND.push(Prisma.sql`im."commentCount" > 0`);
    // } else if (sort === ImageSort.MostReactions) {
    //   orderBy = `im."reactionCount" DESC, im."heartCount" DESC, im."likeCount" DESC, im."imageId"`;
    //   if (!isGallery) AND.push(Prisma.sql`im."reactionCount" > 0`);
    // } else if (sort === ImageSort.MostCollected) {
    //   orderBy = `im."collectedCount" DESC, im."reactionCount" DESC, im."imageId"`;
    //   if (!isGallery) AND.push(Prisma.sql`im."collectedCount" > 0`);
    // }
    if (sort === ImageSort.Random) {
      isPersonalized = true; // random ordering should not be pinned by a cache
      orderBy = 'ct."sortKey" DESC, i."id" DESC';
    } else if (sort === ImageSort.RecentlyAdded) {
      orderBy = 'ct."collectionItemId" DESC';
    }
    // TODO this causes the app to spike
    // else if (sort === ImageSort.Oldest) {
    //   orderBy = 'i."sortAt" ASC';
    //   AND.push(Prisma.sql`i."sortAt" <= now()`);
    // } else {
    //   orderBy = 'i."sortAt" DESC';
    //   AND.push(Prisma.sql`i."sortAt" <= now()`);
    // }
    else if (sort === ImageSort.Oldest) orderBy = `i."id" ASC`;
    else {
      if (from.indexOf(`irr`) !== -1) {
        // Ensure to sort by irr.imageId when reading from imageResources to maximize index utilization
        orderBy = `irr."imageId" DESC`;
      } else {
        orderBy = `i."id" DESC`;
      }
    }
  }

  // if (hidden) {
  //   cacheTime = 0;
  //   AND.push(Prisma.sql`i."id" IN (${Prisma.join(excludedImageIds ?? [])})`);
  // }

  // Limit to images created since period start
  if (period && period !== 'AllTime' && periodMode !== 'stats') {
    const interval = period.toLowerCase();
    AND.push(
      Prisma.sql`i."createdAt" >= date_trunc('day', now()) - interval '1 ${Prisma.raw(interval)}'`
    );
  }

  // The month is resolved to the creator's edge image id through ("userId", "createdAt"): a
  // createdAt bound under ORDER BY id walks every newer row first (54s on an 866k gallery).
  const jump = resolveJumpTo({ jumpTo, sort, userId: targetUserId });
  if (ownTabBySortAt && jump)
    AND.push(
      jump.direction === 'before'
        ? Prisma.sql`i."sortAt" < ${new Date(jump.endMs)}`
        : Prisma.sql`i."sortAt" >= ${new Date(jump.startMs)}`
    );
  else if (jump?.direction === 'before')
    AND.push(Prisma.sql`i."id" <= (
      SELECT j.id FROM "Image" j
      WHERE j."userId" = ${targetUserId} AND j."createdAt" < ${new Date(jump.endMs)}
      ORDER BY j."createdAt" DESC LIMIT 1
    )`);
  else if (jump?.direction === 'after')
    AND.push(Prisma.sql`i."id" >= (
      SELECT j.id FROM "Image" j
      WHERE j."userId" = ${targetUserId} AND j."createdAt" >= ${new Date(jump.startMs)}
      ORDER BY j."createdAt" ASC LIMIT 1
    )`);

  // Handle cursor & skip conflict
  if (cursor && skip) throw new Error('Cannot use skip with cursor'); // [x]

  // Handle cursor prop - for random sort with collection, don't call getCursor since our cursor format is different
  let cursorClause: Prisma.Sql | undefined;
  let cursorProp: string | undefined;

  if (sort === ImageSort.Random && collectionSeed !== undefined) {
    // For random sort, generate compound cursor: seed:sortKey:id
    // Cursor handling is done in the CTE above, so we don't need cursorClause here
    cursorProp = `concat(${collectionSeed}::text, ':', ct."sortKey"::text, ':', i."id"::text)`;
    cursorClause = undefined;
  } else if (sort === ImageSort.Random) {
    cursorProp = 'i."id"';
    cursorClause = undefined;
  } else if (ownTabBySortAt) {
    const cursorResult = getRowCursor(orderBy, cursor);
    cursorClause = cursorResult.where;
    cursorProp = cursorResult.prop;
  } else {
    // For non-random sort, use the standard getCursor helper
    const cursorResult = getCursor(orderBy, cursor);
    cursorClause = cursorResult.where;
    cursorProp = cursorResult.prop;
  }
  if (cursorClause) AND.push(cursorClause);
  // A post's images can share an index. Appended after getCursor so the cursor stays `i."index"`.
  if (postId && !modelId) orderBy = `${orderBy}, i."id"`;
  if (carousel === 'curated')
    orderBy = `array_position(ARRAY[${showcaseIds!.join(',')}]::int[], i."id")`;

  if (prioritizeUser && !useModelVersionCache) {
    // [x]
    if (cursor) throw throwBadRequestError('Cannot use cursor with prioritizedUserIds');
    isPersonalized = true; // prioritizedUserIds reorders/filters per-caller
    if (modelVersionId) AND.push(Prisma.sql`p."modelVersionId" = ${modelVersionId}`);

    // If system user, show community images
    const prioritizseIsSystemUser = prioritizedUserIds.length === 1 && prioritizedUserIds[0] === -1;

    // Confirm system user has posts:
    // Existence check only — `select: { id }` keeps this from decoding the
    // whole Post row (three DateTimes plus the `metadata` Json) to answer a
    // boolean.
    const hasSystemPosts =
      prioritizseIsSystemUser && modelVersionId
        ? await dbRead.post.findFirst({
            where: { userId: -1, modelVersionId },
            select: { id: true },
          })
        : false;

    if (prioritizseIsSystemUser && !hasSystemPosts)
      orderBy = `IIF(i."userId" IN (${prioritizedUserIds.join(',')}), i.index, 1000),  ${orderBy}`;
    else {
      // For everyone else, only show their images.
      AND.push(Prisma.sql`i."userId" IN (${Prisma.join(prioritizedUserIds)})`);
      orderBy = `(i."postId"::bigint * 100) + COALESCE(i."index", 0), i."id"`; // Order by oldest post first
    }
  }

  if (userId && !!reactions?.length) {
    isPersonalized = true; // per-user reaction filter
    // An array, not an IN subquery: the planner badly overestimates one user's rows for a rare
    // reaction type and then walks an id index backwards to fill LIMIT. ARRAY() runs the subquery
    // first, so the plan always starts from the user's own reactions.
    AND.push(Prisma.sql`i.id = ANY(ARRAY(
      SELECT ir."imageId" FROM "ImageReaction" ir
      WHERE ir."userId" = ${userId} AND ir.reaction IN (${Prisma.join(reactions)})
    ))`);
  }

  if (!!tools?.length) {
    // Bring in images that contain the selected tools
    AND.push(Prisma.sql`EXISTS (
      SELECT 1
      FROM "ImageTool" it
      WHERE it."imageId" = i.id
      GROUP BY it."imageId"
      HAVING array_agg(it."toolId" ORDER BY it."toolId") @> ARRAY[${Prisma.join(tools)}]::integer[]
    )`);
  }
  if (!!techniques?.length) {
    AND.push(Prisma.sql`EXISTS (
      SELECT 1
      FROM "ImageTechnique" it
      WHERE it."imageId" = i.id AND it."techniqueId" IN (${Prisma.join(techniques)})
    )`);
  }

  if (baseModels?.length) {
    AND.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "ModelVersion" mv
      RIGHT JOIN "ImageResourceNew" ir ON ir."imageId" = i.id AND ir."modelVersionId" = mv.id
      WHERE mv."baseModel" IN (${Prisma.join(baseModels)})
    )`);
  }

  if (effectivePending && (isModerator || ownerId)) {
    isPersonalized = true; // pending view is moderator/owner-scoped
    if (isModerator) {
      AND.push(Prisma.sql`((i."nsfwLevel" & ${browsingLevel}) != 0 OR i."nsfwLevel" = 0)`);
    } else if (ownerId) {
      AND.push(pendingViewerImageSql({ userId: ownerId, browsingLevel, reviewCollectionId }));
    }
  } else if (ownerTab && ownerId) {
    isPersonalized = true; // the owner's own held images
    AND.push(ownerTabImageSql(ownerId, browsingLevel));
  } else {
    AND.push(Prisma.sql`i."needsReview" IS NULL`);
    if (!collectionId) AND.push(Prisma.sql`i."acceptableMinor" = FALSE`);
    // In a collection the image's owner and moderators still see it; a collection manager does not.
    else if (!isModerator) {
      // Not isPersonalized: the bound userId already keys the cached query per viewer.
      if (ownerId) {
        AND.push(Prisma.sql`(i."acceptableMinor" = FALSE OR i."userId" = ${ownerId})`);
      } else AND.push(Prisma.sql`i."acceptableMinor" = FALSE`);
    }
    // A metadata-blocked image reads Blocked for ingestion and level, which these gates drop. Its
    // rating is gone, so only red, which shows every level, lists it.
    if (!requiringMeta || domain !== 'red') {
      if (browsingLevel)
        AND.push(Prisma.sql`(i."nsfwLevel" & ${browsingLevel}) != 0 AND i."nsfwLevel" != 0`);
      AND.push(imageReviewedSql());
    }
  }
  if (requiringMeta) AND.push(Prisma.sql`i."blockedFor" = ${BlockedReason.AiNotVerified}`);

  // TODO: Adjust ImageMetric
  const queryFrom = Prisma.sql`
    ${Prisma.raw(from)}
    ${Prisma.raw(joins.join('\n'))}
    JOIN "Post" p ON p.id = i."postId"
    ${Prisma.raw(WITH.length && collectionId ? `JOIN ct ON ct."imageId" = i.id` : '')}
    WHERE ${Prisma.join(AND, ' AND ')}
      AND ${imageNotRestrictedSql({ viewerId: ownerId })}
  `;

  const queryWith = WITH.length > 0 ? Prisma.sql`WITH ${Prisma.join(WITH, ', ')}` : Prisma.sql``;
  const query = Prisma.sql`
    ${queryWith}
    SELECT
      i.id,
      i.name,
      i.url,
      i."nsfwLevel",
      i.width,
      i.height,
      i.hash,
      -- i.meta,
      i."hideMeta",
      (
        CASE
          WHEN i.meta IS NULL OR jsonb_typeof(i.meta) = 'null' OR i."hideMeta" THEN FALSE
          ELSE TRUE
        END
      ) AS "hasMeta",
      (
        CASE
          WHEN i.meta IS NOT NULL AND jsonb_typeof(i.meta) != 'null' AND NOT i."hideMeta"
            AND i.meta->>'prompt' IS NOT NULL
          THEN TRUE
          ELSE FALSE
        END
      ) AS "hasPositivePrompt",
      ${imageOnSiteSql()} as "onSite",
      i."meta"->'extra'->'remixOfId' as "remixOfId",
      i."createdAt",
      image_sort_at(p."publishedAt", i."scannedAt", i."createdAt", i."firstVisibleAt") as "sortAt",
      i."mimeType",
      i.type,
      i.metadata,
      i.ingestion,
      i."blockedFor",
      i."scannedAt",
      i."needsReview",
      i."userId",
      i."postId",
      p."title" "postTitle",
      i."index",
      p."publishedAt",
      p.metadata->>'unpublishedAt' "unpublishedAt",
      p."modelVersionId",
      p."model3dId",
      p."availability",
      i.minor,
      i.poi,
      i."acceptableMinor",
      ${imageRestrictedSql()} AS "restricted",
      ${Prisma.raw(cursorProp ? cursorProp : 'null')} "cursorId"
      ${Prisma.raw(
        collectionId
          ? ', ct.note as "collectionItemNote", ct.status as "collectionItemStatus", ct."addedById" as "collectionItemAddedById"'
          : ''
      )}
      ${queryFrom}
      ORDER BY ${Prisma.raw(orderBy)}
      ${Prisma.raw(skip ? `OFFSET ${skip}` : '')}
      LIMIT ${limit + 1}
  `;

  // Final invariant: any personalized branch above forces no-cache, regardless of
  // ordering relative to the modelId/modelVersionId enable site. This prevents a
  // future personalization branch added above the enable from being silently
  // re-cached.
  if (isPersonalized) cacheTime = 0;
  if (!env.IMAGE_QUERY_CACHING) cacheTime = 0;
  // queryCacheRaw wraps imageDb.query so the dual-DB routing (write/datapacket/read)
  // computed above is preserved while gaining Redis cache semantics.
  // bustCacheTag('images-model:X' / 'images-modelVersion:X') is already wired in
  // post.service.ts on image upload/update events.
  const cacheable = queryCacheRaw(
    async <Row>(q: Prisma.Sql) => {
      const { rows } = await queryWithTimeout(imageDb, IMAGE_FEED_STATEMENT_TIMEOUT_MS, q);
      return rows as Row[];
    },
    'getAllImages',
    // Bump whenever the SELECT gains a column: the query hash changes anyway, but the bump abandons
    // the old keyspace at once, so a warm cache never serves rows missing the new field.
    'v3'
  );
  let rawImages: GetAllImagesRaw[];
  try {
    rawImages = await withSpan('image:getAllImages:rawQuery', () =>
      cacheable<GetAllImagesRaw[]>(query, { ttl: cacheTime, tag: cacheTags })
    );
  } catch (e) {
    // SQLSTATE 57014 also covers user cancellation; the helper checks the timeout message.
    if (isStatementTimeout(e)) {
      // Feeds can accept an empty page after a timeout; detail endpoints need an error to retry.
      imageFeedStatementTimeoutCounter.inc({ dbTarget });
      logToAxiom({
        name: 'getInfiniteImages:statement_timeout',
        type: 'warning',
        message: `image feed query exceeded ${IMAGE_FEED_STATEMENT_TIMEOUT_MS}ms ceiling`,
        details: {
          timeoutMs: IMAGE_FEED_STATEMENT_TIMEOUT_MS,
          dbTarget,
          userId,
          limit,
          cursor: cursor ? String(cursor) : undefined,
          sort,
          period,
          modelId,
          modelVersionId,
          collectionId,
          postId,
          username,
          tagCount: tags?.length,
          baseModelCount: baseModels?.length,
        },
        payload: { ownerSeesHeld: input.ownerSeesHeld },
      });
      noteEmptyIdsPage(input, 'statement-timeout', { dbTarget });
      if (input.throwOnStatementTimeout || personalizedPage) throw e;
      return { items: [], nextCursor: undefined };
    }
    throw e;
  }
  if (!rawImages.length) noteEmptyIdsPage(input, 'no-rows', { dbTarget });
  // const rawImages = await dbRead.$queryRaw<GetAllImagesRaw[]>(query);

  const imageIds = rawImages.map((i) => i.id);
  const userIds = rawImages.map((i) => i.userId);
  const videoIds = rawImages.filter((x) => x.type === MediaType.video).map((x) => x.id);

  let nextCursor: string | undefined;
  if (rawImages.length > limit) {
    const nextItem = rawImages.pop();
    nextCursor = nextItem?.cursorId;
  }

  // Fetch all cache data in parallel
  const [
    userReactions,
    tagIdsVar,
    tagsVar,
    userVotes,
    userBasicData,
    userCosmetics,
    profilePictures,
    cosmetics,
    thumbnails,
    imageMetrics,
    imageMeta,
    imageResources,
    eventDecorations,
  ] = await withSpan('image:getAllImages:parallelFetch', () =>
    Promise.all([
      userId ? getUserReactionsForImages({ imageIds, userId }) : undefined,
      include?.includes('tagIds')
        ? tagIdsForImagesCache.fetch(imageIds, { writeBack: cacheWriteBack })
        : undefined,
      include?.includes('tags') ? getImageTagsForImages(imageIds) : undefined,
      include?.includes('tags') && userId
        ? dbRead.tagsOnImageVote.findMany({
            where: { imageId: { in: imageIds }, userId },
            select: { imageId: true, tagId: true, vote: true },
          })
        : undefined,
      getBasicDataForUsers(userIds),
      includeCosmetics ? getCosmeticsForUsers(userIds) : undefined,
      include?.includes('profilePictures') ? getProfilePicturesForUsers(userIds) : undefined,
      includeCosmetics ? getCosmeticsForEntity({ ids: imageIds, entity: 'Image' }) : undefined,
      getThumbnailsForImages(videoIds),
      getImageMetricsObject(rawImages),
      include?.includes('metaSelect') ? getMetaForImages(imageIds) : undefined,
      includeBaseModel
        ? imageResourcesCache.fetch(imageIds, { writeBack: cacheWriteBack })
        : undefined,
      // Not behind `include: ['cosmetics']`: every surface that shows the image (the model page
      // carousel asks for no includes) must show the hat it is scored for. Empty between events.
      getEventDecorationsForEntity({
        ids: imageIds,
        entity: 'Image',
        writeBack: cacheWriteBack,
        viewer: input.eventDecorationViewer,
      }),
    ])
  );

  // Visibility-check the RAW `model3dId`s carried on the feed rows before they
  // reach the client. `p."model3dId"` is unfiltered (it reflects the link, not
  // whether the viewer may SEE the linked Model3D), so a hidden Draft / deleted
  // model's id would otherwise leak as a clickable chip on the feed-modal path.
  // Most feed images aren't linked (model3dId null) so the common page skips the
  // query entirely; the linked few resolve in ONE batched query (no N+1),
  // under the rule the by-id 3D reads use.
  const rawModel3dIds = [
    ...new Set(rawImages.map((i) => i.model3dId).filter((id): id is number => id != null)),
  ];
  const visibleModel3DIds = rawModel3dIds.length
    ? await (
        await model3dService()
      ).getVisibleModel3DIds({ model3dIds: rawModel3dIds, userId: ownerId, isModerator })
    : undefined;

  const images = withSpan('image:getAllImages:transform', () => {
    // Merge user votes into tags
    if (tagsVar && userVotes) {
      const voteMap = new Map(userVotes.map((v) => [`${v.imageId}:${v.tagId}`, v.vote]));
      for (const tag of tagsVar) {
        const vote = voteMap.get(`${tag.imageId}:${tag.id}`);
        if (vote !== undefined) tag.vote = vote > 0 ? 1 : -1;
      }
    }

    // Pre-index tags by imageId to avoid O(n*m) filter inside map
    const tagsByImageId = tagsVar
      ? tagsVar.reduce((acc, tag) => {
          const arr = acc.get(tag.imageId);
          if (arr) arr.push(tag);
          else acc.set(tag.imageId, [tag]);
          return acc;
        }, new Map<number, typeof tagsVar>())
      : undefined;

    const now = new Date();
    const filtered = rawImages.filter((x) => {
      if (isModerator) return true;
      // if (x.needsReview && x.userId !== userId) return false;
      if (
        (!x.publishedAt || x.publishedAt > now || !!x.unpublishedAt) &&
        !ownsFeedRow(x.userId, ownerId)
      )
        return false;
      // if (x.ingestion !== 'Scanned' && x.userId !== userId) return false;
      return true;
    });
    if (rawImages.length && !filtered.length)
      noteEmptyIdsPage(input, 'filtered', { rows: rawImages.length });

    const result: Array<
      Omit<ImageV2Model, 'nsfwLevel' | 'metadata'> & {
        // meta: ImageMetaProps | null; // TODO - don't fetch meta
        meta?: ImageMetaProps | null; // deprecated. Only used in v1 api endpoint
        hideMeta: boolean; // TODO - remove references to this. Instead, use `hasMeta`
        hasMeta: boolean;
        tags?: VotableTagModel[] | undefined;
        tagIds?: number[];
        publishedAt?: Date | null;
        modelVersionId?: number | null;
        baseModel?: string | null; // TODO - remove
        availability?: Availability;
        nsfwLevel: NsfwLevel;
        cosmetic?: ContentDecorationCosmetic | null;
        eventDecoration?: EventDecorationCosmetic | null;
        metadata: ImageMetadata | VideoMetadata | null;
        onSite: boolean;
        modelVersionIds?: number[];
        modelVersionIdsManual?: number[];
        thumbnailUrl?: string;
        remixOfId?: number | null;
        hasPositivePrompt?: boolean;
        poi?: boolean;
        minor?: boolean;
        judgeScore?: JudgeScore | Record<string, number> | null;
        // Visibility-gated linked-Model3D id (or null) for the "Posted to 3D
        // Model" chip on the feed-modal path. See the model3dId override below.
        model3dId?: number | null;
        collectionItemStatus?: CollectionItemStatus | null;
        // Who put the item in the collection: for the owner and managers always, for anyone else
        // only on their own items (Remove). Only present on a collection-filtered feed.
        collectionItemAddedById?: number | null;
      }
    > = filtered.map(({ userId: creatorId, cursorId, unpublishedAt, collectionItemNote, ...i }) => {
      const judgeScore = parseJudgeScore(collectionItemNote ?? null);
      const match = imageMetrics[i.id];
      const thumbnail = thumbnails[i.id];
      const userData = userBasicData[creatorId];

      return {
        // A pending feed lists the owner's held images; they learn only that one is held.
        ...imageForViewer(i, isModerator),
        // The raw rows are cached across viewers, so the adder is gated here, per viewer.
        ...(collectionId
          ? {
              collectionItemAddedById: collectionItemAddedByIdForViewer({
                addedById: i.collectionItemAddedById,
                permissions: prefetchedCollectionPermissions,
                viewerId: userId,
              }),
            }
          : {}),
        // Override the RAW `p."model3dId"` (spread in from `i` above) with the
        // visibility-gated value: keep the id only when the viewer may see the
        // linked Model3D, else null. Drives the feed-modal chip from a prop —
        // no ambient `model3d.getByPostId`. (`null` here is the three-state
        // "resolved-absent" the chip needs to NOT fall back.)
        model3dId: i.model3dId != null && visibleModel3DIds?.has(i.model3dId) ? i.model3dId : null,
        meta: imageMeta?.[i.id] ?? null,
        ...feedThumbnailFields(thumbnail, i.nsfwLevel, creatorId, { ownerId, isModerator }),
        // `modelVersionIds` is auto-detected only and `modelVersionIdsManual` is uploader-asserted,
        // matching what the search-index path serves — consumers gate on the difference.
        modelVersionIds:
          imageResources?.[i.id]?.resources
            ?.filter((r) => r.detected)
            .map((r) => r.modelVersionId) ?? [],
        modelVersionIdsManual:
          imageResources?.[i.id]?.resources
            ?.filter((r) => !r.detected)
            .map((r) => r.modelVersionId) ?? [],
        publishedAt: i.publishedAt ? i.sortAt : undefined,
        baseModel: imageResources
          ? getBaseModelFromResources(imageResources[i.id]?.resources)
          : undefined,
        user: {
          id: creatorId,
          username: userData?.username ?? null,
          image: userData?.image ?? null,
          deletedAt: userData?.deletedAt ?? null,
          cosmetics: userCosmetics?.[creatorId] ?? [],
          profilePicture: profilePictures?.[creatorId] ?? null,
        },
        stats: toImageV2Stats(match),
        reactions:
          userReactions?.[i.id]?.map((r) => ({ userId: userId as number, reaction: r })) ?? [],
        tags: tagsByImageId?.get(i.id),
        tagIds: tagIdsVar?.[i.id]?.tags,
        cosmetic: cosmetics?.[i.id] ?? null,
        eventDecoration: eventDecorations?.[i.id] ?? null,
        judgeScore,
      };
    });

    // Put into cached order if prioritizing user (model version showcase)
    if (prioritizeUser && useModelVersionCache) {
      result.sort((a, b) => ids!.indexOf(a.id) - ids!.indexOf(b.id));
    }

    return result;
  });

  return {
    nextCursor,
    // Always-on wire trim: drop the grep-proven-unread fields no `image.getInfinite`
    // consumer reads. Narrows `ImagesInfiniteModel` (defined from this return type) to
    // `Omit<..., IMAGE_INFINITE_DROPPED_FIELDS>`, so tsc/`next build` flags any reader.
    // See `~/server/utils/image-infinite-wire.ts` for the traced consumer graph.
    items: images.map(stripImageForInfiniteWire),
  };
};

export const getAllImages = async (input: Parameters<typeof getAllImagesUncaptured>[0]) => {
  const started = Date.now();
  try {
    const result = await getAllImagesUncaptured(input);
    void feedRequestCapture().record(input, {
      source: 'getAllImages',
      elapsedMs: Date.now() - started,
      resultIds: result.items.map((i) => i.id),
      nextCursor: result.nextCursor,
    });
    return result;
  } catch (err) {
    void feedRequestCapture().record(input, {
      source: 'getAllImages',
      error: true,
      elapsedMs: Date.now() - started,
      resultIds: [],
    });
    throw err;
  }
};

// TODO split this into image-index.service because this file is a giant

/**
 * The viewer's own reactions for a set of images, grouped by image id.
 *
 * Three callers: the two feed paths above and below, which fold the result into their own
 * payloads, and `reaction.getMyImageReactions`, which exists because a home block's payload is
 * served from a shared anonymous cache and so cannot carry it.
 */
export const getUserReactionsForImages = async ({
  imageIds,
  userId,
}: {
  imageIds: number[];
  userId: number;
}) => {
  if (!imageIds.length) return {} as Record<number, ReviewReactions[]>;

  // A/B of the Prisma query engine's per-query CPU on this high-volume read: one flag evaluation per
  // call (never per row). Both paths read the replica and return the same `{ imageId, reaction }`
  // rows, pinned by src/server/db/__tests__/kysely-prisma-parity.test.ts.
  const useKysely = await isFlipt(FLIPT_FEATURE_FLAGS.KYSELY_IMAGE_REACTIONS);
  const rows: { imageId: number; reaction: ReviewReactions }[] = useKysely
    ? await listImageReactionsMany(kyselyRead, { imageIds, userId })
    : await dbRead.imageReaction.findMany({
        where: { imageId: { in: imageIds }, userId },
        select: { imageId: true, reaction: true },
      });

  return rows.reduce((acc, { imageId, reaction }) => {
    acc[imageId] ??= [] as ReviewReactions[];
    acc[imageId].push(reaction);
    return acc;
  }, {} as Record<number, ReviewReactions[]>);
};

const getMetaForImages = async (imageIds: number[]) => {
  if (imageIds.length === 0) return {};
  return imageMetaCache.fetch(imageIds);
};

const getThumbnailsForImages = async (imageIds: number[]) => {
  if (imageIds.length === 0) return {};
  return thumbnailCache.fetch(imageIds);
};

type GetAllImagesIndexResult = AsyncReturnType<typeof getAllImages>;
/** Names who answered: the feed service, or the Postgres query when there is none. */
type GetAllImagesIndexSourcedResult = GetAllImagesIndexResult & {
  source?: 'feed' | 'db';
  /** Set only when the feed refused Hot and the page is Most Reactions. */
  servedSort?: ImageSort;
};
export async function findUserIdByUsername(username: string) {
  const user =
    (await readUserIdByUsernameViaKysely(kyselyRead, username)) ??
    (await dbWrite.user.findUnique({ where: { username }, select: { id: true } }));
  return user?.id;
}

/**
 * The request preparation both feed callers share, applied to `input` in place: browsing-tag
 * enforcement, the hide-challenges exclusion, then the creator a `username` names. `userId` is
 * undefined for an unknown username; each caller decides what that means.
 */
async function prepareImageFeedRequest(
  input: Parameters<typeof enforceBlockedBrowsingTags>[0] & {
    hideChallenges?: boolean;
    userId?: number;
    username?: string;
  },
  viewer: Parameters<typeof enforceBlockedBrowsingTags>[1]
): Promise<{ blocked: true } | { blocked: false; userId: number | undefined }> {
  const { emptyResult } = await enforceBlockedBrowsingTags(input, viewer);
  if (emptyResult) return { blocked: true };
  applyHideChallengesExclusion(input);
  const userId =
    input.userId ?? (input.username ? await findUserIdByUsername(input.username) : undefined);
  return { blocked: false, userId };
}

/**
 * Asks the feed service for the page and loads its rows from Postgres. `hydrateInput` is the
 * image query the rows are loaded with; the feed's paging and period are dropped from it.
 */
async function serveImagesFromFeedService(
  searchInput: CapturableSearchInput & { domain?: DomainColor; newCreatorsMaxFollowers?: number },
  hydrateInput: Parameters<typeof getAllImagesUncaptured>[0],
  route: FeedPrimaryRoute
) {
  const started = Date.now();
  const { currentUserId } = searchInput;
  const [followedUserIds, newCreatorUserIds, hub] = await Promise.all([
    searchInput.followed && currentUserId
      ? getUserFollows(currentUserId).then((follows) => feedFollowList(follows))
      : undefined,
    searchInput.newCreators
      ? getNewCreatorUserIds({
          entity: 'images',
          domain: searchInput.domain,
          maxFollowers: searchInput.newCreatorsMaxFollowers,
        })
      : undefined,
    searchInput.hubId ? resolveHubForFeed(searchInput) : undefined,
  ]);
  const heldVersionLevels = hub?.hubSources?.heldVersionLevels;
  const feedInput = { ...searchInput, followedUserIds, newCreatorUserIds, ...hub };
  // The hydrate drops shipped trees from a CivitaiOfficial follower's Followed page, which the
  // feed picked with them in it, so the page is made up from the feed's next pages.
  const topUp = !!searchInput.followed && followsOfficial(followedUserIds);
  // A top-up call continues on the feed's cursor, which the request's offset must not override.
  const serve = (cursor: typeof searchInput.cursor, topUpCall = false) =>
    serveFromFeed(
      topUpCall ? { ...feedInput, cursor, offset: undefined } : { ...feedInput, cursor },
      {
        fetchFeed: fetchFeedPrimary,
        hydrate: async (ids) =>
          hydrateWithReadRescue(
            feedHydrateQuery(hydrateInput, ids),
            async (query) => (await getAllImagesUncaptured(query)).items,
            (outcome) => feedHydrateDatapacketRescueCounter.inc({ outcome })
          ),
        hold: heldVersionLevels?.length
          ? (rows) => holdHubPage(rows, heldVersionLevels, feedViewer(hydrateInput).id)
          : undefined,
        route,
        ...(topUp ? { topUp: true as const } : {}),
      }
    );
  const served = await withSpan('image:feedPrimary', () =>
    topUp
      ? topUpFeedPage(
          feedPageLimit(searchInput.limit),
          searchInput.cursor,
          (cursor) => serve(cursor, cursor !== searchInput.cursor),
          FOLLOWED_TREE_TOP_UP_CALLS,
          route
        )
      : serve(searchInput.cursor)
  );
  // A stale page (feed-primary-degrade) is not an answer the feed gave for this request.
  if (served.ok && !served.page.stale) {
    void feedRequestCapture().record(searchInput, {
      source: 'getImagesFromSearch',
      filterMode: 'feed',
      elapsedMs: Date.now() - started,
      resultIds: served.page.data.map((i) => i.id),
      nextCursor: served.page.nextCursor,
    });
  }
  return served;
}

// `breaker`: the feed-service circuit is open (feed-primary-degrade) and no last good page was
// held for the request, so the call was not made.
const isTransientFeedReason = (reason: string) =>
  ['timeout', 'error', 'hydrate:error', 'breaker'].includes(reason) ||
  /^status:5\d\d$/.test(reason);

/**
 * Filters the feed has no dimension for, dropped rather than refused. The remix filters were
 * decided against. The resource flags narrow a version's gallery to the
 * images posted to it or attributed by hand; the feed's mirror does not split those, so it serves
 * the version's whole gallery.
 */
const withoutUnservedFilters = <T extends object>(input: T): T => ({
  ...input,
  remixesOnly: undefined,
  nonRemixesOnly: undefined,
  hideAutoResources: undefined,
  hideManualResources: undefined,
});

/**
 * The answer to a request the feed service did not serve: a page whose every row was filtered out
 * at hydrate steps past on the feed's cursor, a transient failure is a retryable 503, a sort the
 * feed does not have and a cursor it cannot continue are a 400, and every other shape it cannot
 * express is an empty page.
 */
function answerWithoutFeed(
  served: { reason: string; nextCursor?: string },
  route: FeedPrimaryRoute
): GetAllImagesIndexResult {
  const { reason } = served;
  if (reason === 'hydrate:empty') return { items: [], nextCursor: served.nextCursor };
  if (isTransientFeedReason(reason)) {
    countUnservedAnswer('unavailable', reason, route);
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Image search is temporarily overloaded — please retry.',
    });
  }
  if (reason.startsWith('sort:')) {
    countUnservedAnswer('refused', reason, route);
    throw throwBadRequestError(unsupportedSortMessage(reason));
  }
  if (reason === DEEP_OFFSET) {
    countUnservedAnswer('refused', reason, route);
    throw throwBadRequestError('This feed cannot be paged this far; narrow the filters');
  }
  if (reason === CURSOR_UNPARSED) {
    countUnservedAnswer('refused', reason, route);
    throw throwBadRequestError('Malformed cursor; pass the nextCursor from the previous page');
  }
  countUnservedAnswer('empty', reason, route);
  return { items: [], nextCursor: undefined };
}

/**
 * The public REST images endpoint's image feed: the feed service picks the page, Postgres supplies
 * the rows.
 */
export async function getImagesFromFeedServiceForRest(
  searchInput: ImageSearchInput & { headers?: Record<string, string> },
  hydrateInput: Parameters<typeof getAllImagesUncaptured>[0]
): Promise<GetAllImagesIndexResult> {
  // Without a feed service (local development) the Postgres query answers, which has no hubs.
  if (!feedPrimaryAvailable()) {
    if (isFeedCursor(searchInput.cursor))
      throw throwBadRequestError('This cursor can no longer be continued; start again without it');
    if (searchInput.hubId) return { items: [], nextCursor: undefined };
    return getAllImages(hydrateInput);
  }
  if (searchInput.limit < 1) return { items: [], nextCursor: undefined };

  const input = withoutUnservedFilters(searchInput);
  // The hydrate's viewer and views: an own-scoped feed keeps its exclusions off only for the owner.
  const prepared = await prepareImageFeedRequest(input, feedViewer(hydrateInput));
  if (prepared.blocked) return { items: [], nextCursor: undefined };
  const { userId } = prepared;
  // An unknown username is an empty page, not a 404, as the search index answered it.
  if (input.username && userId === undefined) return { items: [], nextCursor: undefined };

  const served = await serveImagesFromFeedService(
    { ...input, userId },
    {
      ...hydrateInput,
      // Resolved already; without it getAllImages would look the username up again.
      userId,
      tags: input.tags,
      excludedTagIds: input.excludedTagIds,
    },
    'rest'
  );
  if (served.ok)
    return {
      // The search index reported createdAt as GREATEST(publishedAt, scannedAt, createdAt), which
      // getAllImages selects as sortAt; REST clients keep that meaning.
      items: served.page.data.map((image) => ({ ...image, createdAt: image.sortAt })),
      nextCursor: served.page.nextCursor,
    };
  // A `feed:` cursor is a scroll the feed started: one it cannot continue under these filters is
  // refused rather than answered as an empty end of the feed.
  if (
    isFeedCursor(searchInput.cursor) &&
    served.reason !== 'hydrate:empty' &&
    !isTransientFeedReason(served.reason)
  )
    throw throwBadRequestError('This cursor cannot be continued with these filters');
  return answerWithoutFeed(served, 'rest');
}

export const getAllImagesIndex = async (
  input: GetAllImagesInput
): Promise<GetAllImagesIndexSourcedResult> => {
  // const {
  //   user,
  //   limit,
  //   cursor,
  //   postIds,
  //   modelVersionId,
  //   period,
  //   include,
  //   types,
  //   fromPlatform,
  //   baseModels,
  //   tools,
  //   techniques,
  //   tags,
  //   notPublished,
  //   scheduled,
  //   withMeta: hasMeta,
  //   excludedUserIds,
  //   hideAutoResources
  //   hideManualResources
  //   hidden,
  //   followed,
  //   //
  //   prioritizedUserIds, // TODO fix
  //   modelId, // TODO fix
  //   reviewId, // TODO - remove, not in use...true?
  //   // username, // TODO - query by `userId` instead
  //   userId,
  //   collectionId, // TODO - call this from separate method?
  //   ids,
  //   skip,
  //   postId,
  //   periodMode,
  //   generation,
  //   includeBaseModel,
  //   pending,
  //   collectionTagId,
  //   headers,
  //   excludedTagIds,
  //   withTags,
  //   imageId, // TODO - remove, not in use
  //   // reactions, // we don't have reaction data
  // } = input;
  // const { sort, browsingLevel } = input;

  const { user } = input;
  const viewer = feedViewer(input);

  const prepared = await prepareImageFeedRequest(input, viewer);
  if (prepared.blocked) return { nextCursor: undefined, items: [] };
  if (await model3dGalleryRefused(input.model3dId, viewer))
    return { nextCursor: undefined, items: [] };
  const { userId } = prepared;
  if (input.username && userId === undefined) throw throwNotFoundError('User not found');

  // - cursor uses "offset|entryTimestamp" like "500|1724677401898"
  const cursorParsed = input.cursor?.toString().split('|');
  const offset = isNumber(cursorParsed?.[0]) ? Number(cursorParsed?.[0]) : 0;
  const entry = isNumber(cursorParsed?.[1]) ? Number(cursorParsed?.[1]) : undefined;

  const currentUserId = user?.id;

  const searchInput = {
    ...input,
    userId,
    currentUserId,
    isModerator: viewer.isModerator,
    offset,
    entry,
  };
  // The feed service picks and orders the page and Postgres supplies the rows. What it cannot
  // serve is answered here (answerWithoutFeed): there is no other index to fall back to.
  // Without a feed service (local development) the Postgres query answers, which has no hubs.
  if (!feedPrimaryAvailable()) {
    if (input.hubId) return { items: [], nextCursor: undefined };
    return { ...(await getAllImages({ ...input, userId })), source: 'db' };
  }
  const served = await serveImagesFromFeedService(
    withoutUnservedFilters(searchInput),
    input,
    'website'
  );
  if (served.ok)
    return {
      items: served.page.data,
      nextCursor: served.page.nextCursor,
      source: 'feed',
      ...(served.page.servedSort ? { servedSort: served.page.servedSort } : {}),
    };
  return { ...answerWithoutFeed(served, 'website'), source: 'feed' };
};

type ImageSearchInput = GetInfiniteImagesOutput & {
  domain?: DomainColor;
  newCreatorsMaxFollowers?: number;
  currentUserId?: number;
  isModerator?: boolean;
  asOwner?: boolean;
  holdExempt?: boolean;
  galleryOwnerId?: number;
  offset?: number;
  entry?: number;
  blockedFor?: string[];
  signal?: AbortSignal;
  actor?: string;
  // Unhandled
  //prioritizedUserIds?: number[];
  //userIds?: number | number[];
  //modelId?: number;
  //reviewId?: number;
};

/**
 * Strip the session user off a search input before it reaches a log sink.
 *
 * `getInfiniteImagesHandler` spreads the whole `ctx.user` into the search input
 * for business logic, so logging the input verbatim shipped `email`,
 * `emailVerified`, `username` and `createdAt` for every erroring search — 331k
 * records/day in production, each naming a real account.
 *
 * Nothing diagnostic is lost: of the session user, `getAllImagesIndex` forwards
 * exactly `currentUserId` (= `user?.id`) and `isModerator` into this function as
 * separate top-level keys, and both survive redaction untouched. (It also reads
 * `user?.username` for `enforceBlockedBrowsingTags`, but that is consumed in the
 * caller and never reaches this input — so the redacted payload still carries
 * every session-user field the search path actually had.)
 *
 * The user object is dropped WHOLE rather than having its known PII keys
 * deleted. A denylist fails open — the next field added to the session user
 * would silently start shipping to logs again, which is exactly how this
 * regressed. Do not "improve" this by re-adding `user` minus some keys.
 *
 * `user.id` is deliberately NOT remapped onto a `userId` key: `userId` is
 * already a *search filter* on this input (feed-by-creator), and overwriting it
 * would corrupt the logged query.
 */
export function redactSearchInputForLog<T extends Record<string, unknown>>(input: T) {
  const { user: _sessionUser, ...rest } = input as T & { user?: unknown };
  return removeEmpty(rest);
}

import {
  holdHubPage,
  hubBrowsingLevel,
  resolveHubSources,
} from '~/server/services/user-hub.service';
import {
  flagImagesOnRestrictedVersions,
  flagRestrictedImages,
  getRestrictedModelVersionIds,
} from '~/server/services/restricted-images.service';
import { HUB_COLLECTION_SOURCES_ENABLED } from '~/server/schema/user-hub.schema';

/**
 * A hub as the feed service is asked for it: its sources, and the browsing level under the hub's
 * own cap. `hubSources: null` serves an empty page: no such hub for this viewer, no source left,
 * or a cap that leaves the viewer nothing. Never an unfiltered feed, which would hand the viewer
 * the global feed labelled as their hub.
 */
async function resolveHubForFeed(searchInput: CapturableSearchInput) {
  const input = searchInput as ImageSearchInput;
  if (!input.hubId) return undefined;
  const sources = await resolveHubSources({
    hubId: input.hubId,
    // Only the owner's view opens the viewer's own private hubs; a scoped key sees Public ones.
    userId: input.asOwner === true ? input.currentUserId : undefined,
    isModerator: input.isModerator,
    holdExempt: input.holdExempt,
    galleryOwnerId: input.galleryOwnerId,
    excludedSources: input.hubExcludedSources,
  });
  const hasSource =
    !!sources &&
    (sources.userIds.length > 0 ||
      sources.modelVersionIds.length > 0 ||
      sources.tagGroups.length > 0 ||
      (HUB_COLLECTION_SOURCES_ENABLED && sources.collectionIds.length > 0));
  if (!sources || !hasSource) return { hubSources: null };
  const browsingLevel = hubBrowsingLevel(input.browsingLevel, sources);
  if (browsingLevel !== undefined && !browsingLevel) return { hubSources: null };
  return { hubSources: sources, browsingLevel };
}

// Lazily-built MetricService over the watcher-fed `metrics:*` cache, reused
// across calls (this is the hot feed path) rather than reconstructed per call.
//
// One instance per ClickHouse client: the shared one, and the dedicated entity-metrics one
// (`image-metrics-dedicated-clickhouse`). The choice is made on EVERY call, so a flag flip takes
// effect within the gate's refresh window without a restart, and each instance is built once.
// The two share only Redis (the `metrics:*` hashes and their populate locks), which is what keeps
// a flip from re-querying ids the other instance is already populating.
//
// A failed read on the dedicated client is NOT retried on the shared one: it degrades the way a
// failed shared read does (`getImageMetricsObjectDirect` serves the cache). A retry would put the
// whole read back on the shared ClickHouse exactly when the dedicated one is down, and spend the
// same latency budget twice; the kill switch is the flag.
let _imageMetricService: MetricService | null = null;
let _imageMetricServiceDedicated: MetricService | null = null;
const getImageMetricService = () => {
  if (readsDedicatedImageMetricsClickhouse(clickhouseMetrics !== undefined))
    return (_imageMetricServiceDedicated ??= new MetricService(
      withGuardedReadAbortSignal(clickhouseMetrics as IClickhouseClient, { sendsSettings: true }),
      redis as unknown as IRedisClient
    ));
  return (_imageMetricService ??= new MetricService(
    withGuardedReadAbortSignal(clickhouse as IClickhouseClient),
    redis as unknown as IRedisClient
  ));
};

type ImageMetricsObject = Record<
  number,
  {
    imageId: number;
    reactionLike: number | null;
    reactionHeart: number | null;
    reactionLaugh: number | null;
    reactionCry: number | null;
    comment: number | null;
    collection: number | null;
    buzz: number | null;
    /** Undefined when the source predates plays (a hash cached before `Play` was read). */
    play: number | null | undefined;
  }
>;

// Cache-only read of the `metrics:*` hashes, for the stale arm below.
//
// Staleness is bounded by the WATCHER, not by the cache TTL: the event-engine
// watcher hIncrIfExists-es these same keys as reactions arrive, and the failure
// this arm exists for is app-to-ClickHouse transport, which leaves that writer
// running. The TTL bounds eviction, and hot entries slide it.
//
// Never write back: a cached zero or unknown would outlive the outage by that
// TTL. An id with nothing cached stays ABSENT, which is what `statsUnknown`
// below reports to the client.
//
// Plain client on purpose - `redis.packed.hGetAll` hDels every field it fails to
// decode, and a multi-digit counter string does fail, so that read would gut the hash.
const STALE_METRIC_CACHE_TIMEOUT_MS = 500;

// A cached `metrics:Image:<id>` hash as an `ImageMetricsObject` entry. Shared by the stale arm
// below and the image-metrics-swr arm, so a hash reads the same on both.
//
// A `notFound` sentinel is a positive "ClickHouse had no rows", so it shapes to nulls like any
// cached value - the same zeros MetricService itself resolves that id to. Only an absent key is
// unknown. `_populatedAt` (the populate stamp) is not a metric and is not read.
//
// `|| null` here, not only in the shaper: it keeps NaN from ever leaving this helper, so changing
// the shaper's `||` to `??` cannot leak one downstream.
const shapeCachedMetricHash = (
  id: number,
  hash: Record<string, string>
): ImageMetricsObject[number] => {
  const count = (value: string | undefined) => Number.parseInt(value ?? '', 10) || null;
  return shapeImageMetrics(id, {
    Like: count(hash.Like),
    Heart: count(hash.Heart),
    Laugh: count(hash.Laugh),
    Cry: count(hash.Cry),
    commentCount: count(hash.commentCount),
    Collection: count(hash.Collection),
    tippedAmount: count(hash.tippedAmount),
    // The populate writes only metrics above zero, so a hash without `Play` is 0 plays.
    Play: count(hash.Play),
  });
};

// The image-metrics-swr arm's primary read: every hash, under `deadlineMs`, serving whatever
// landed. A key that rejects or misses the deadline is `undefined`, which the SWR arm classifies as
// `image_metrics_swr_ids_total{class="unanswered"}` (an absent key is `{}`, class "cold") and
// reads through the flag-OFF path with what is left of its budget. It does NOT touch
// `image_metrics_stale_cache_timeout_total`, which keeps meaning the fallback arm only.
const readImageMetricHashesForSwr = async (
  uniqueIds: number[],
  deadlineMs: number
): Promise<(Record<string, string> | undefined)[]> => {
  const metricRedis = redis as unknown as IRedisClient;
  const landed: (Record<string, string> | undefined)[] = new Array(uniqueIds.length);
  const reads = Promise.all(
    uniqueIds.map((id, index) =>
      metricRedis
        .hGetAll(cacheKeys.metric('Image', id))
        .then((hash) => {
          landed[index] = hash;
        })
        .catch(() => undefined)
    )
  );
  // `withTimeoutFallback` treats a non-positive deadline as NO deadline, hence the floor.
  await withTimeoutFallback<unknown>(reads, Math.max(1, deadlineMs), undefined);
  return landed;
};

let _imageMetricsRefresher: MetricRefresher | null = null;
const getImageMetricsRefresher = () =>
  (_imageMetricsRefresher ??= createMetricRefresher((ids) =>
    // MetricService's own stale-entry repopulate: takes the same per-id lock a cold miss does (so
    // one pod refreshes a hot key), stamps the entry, never throws, and resolves only once the
    // populate has finished - which is what lets the refresher cap how many run at once.
    // `fetch` cannot be used for this: it fires the same repopulate WITHOUT awaiting it.
    getImageMetricService()['refreshInBackground']('Image', ids)
  ));

// `remainingMs` is what is left of the flag-OFF read's ClickHouse budget. The cache read takes at
// most min(500ms, that budget), and the ids it cannot answer get only what remains of it, so the
// flag-ON worst case is the flag-OFF one (budget + the 500ms stale-cache deadline), not their sum.
const getImageMetricsObjectSwr = (
  ids: number[],
  remainingMs: () => number,
  guard: ImageMetricsGuard | undefined
): Promise<ImageMetricsObject> =>
  resolveMetricsStaleWhileRevalidate<ImageMetricsObject[number]>(ids, {
    readHashes: (uniqueIds) =>
      readImageMetricHashesForSwr(
        uniqueIds,
        Math.min(STALE_METRIC_CACHE_TIMEOUT_MS, remainingMs())
      ),
    shape: shapeCachedMetricHash,
    fetchCold: (coldIds) =>
      getImageMetricsObjectDirect(
        coldIds.map((id) => ({ id })),
        guardedColdReadMs(guard, remainingMs()),
        guard
      ),
    enqueueRefresh: (dueIds) => {
      if (guard && suppressesCacheWarming(guard)) return;
      getImageMetricsRefresher().enqueue(dueIds);
    },
  });

/**
 * The image page's metric read (`getImage`), for `image-metrics-ssr-guard`. `ssr`: the page's
 * server render. `anonymous`: no signed-in viewer, the only reader a crawler walking ids can be.
 */
export type ImageMetricsGuard = {
  mode: ImageMetricsReadMode;
  anonymous: boolean;
  /**
   * The page's own client read (`image.get` outside a server render), not the fill-in. Anonymous,
   * with `image-metrics-anon-guard` on, it is answered from the metrics cache alone.
   */
  pageClientRead?: boolean;
};

// A signed-out client walking image ids reads cold ids nobody reads twice; the browser fills in
// what the cache cannot answer through `image.getStats`, which keeps its own guarded read.
const servesFromCacheOnly = (guard: ImageMetricsGuard) =>
  guard.anonymous && !!guard.pageClientRead && imageMetricsAnonGuardEnabled();

const guardedColdReadMs = (guard: ImageMetricsGuard | undefined, remainingMs: number) =>
  guard?.mode === 'ssr'
    ? Math.min(env.CLICKHOUSE_IMAGE_METRICS_SSR_TIMEOUT_MS, remainingMs)
    : remainingMs;

// A crawler's sequential walk is all cold ids: warming the cache for it would spend ClickHouse on
// pages nobody reads twice, so its render neither queues refreshes nor lets a populate outlive it.
const suppressesCacheWarming = (guard: ImageMetricsGuard) =>
  (guard.mode === 'ssr' && guard.anonymous) || imageMetricsBreakerOpen(guard.mode);

// `image-metrics-anon-guard`'s read: the cached hashes the SWR arm would serve (fresh, stale or
// unstamped), and nothing else. A cold, unanswered or overstale id (past SWR_MAX_STALE_SECONDS: its
// refreshes are not landing) is left out, so it reads as stats unknown and the browser's fill-in
// reads it the guarded way, which also repopulates it. Queues no refresh and reads no ClickHouse.
// Reads through `readImageMetricHashesForSwr`, so the fallback arm's timeout counter and logs keep
// meaning the fallback arm only.
const getCacheOnlyImageMetricsObject = async (ids: number[]): Promise<ImageMetricsObject> => {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return {};
  const hashes = await readImageMetricHashesForSwr(uniqueIds, STALE_METRIC_CACHE_TIMEOUT_MS);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const result: ImageMetricsObject = {};
  uniqueIds.forEach((id, index) => {
    const hash = hashes[index];
    const swrClass = classifyMetricHash(hash, nowSeconds);
    if (hash && (swrClass === 'fresh' || swrClass === 'stale' || swrClass === 'unstamped'))
      result[id] = shapeCachedMetricHash(id, hash);
  });
  return result;
};

const getCachedImageMetricsObject = async (ids: number[]): Promise<ImageMetricsObject> => {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return {};

  const metricRedis = redis as unknown as IRedisClient;

  // The deadline below serves whatever ARRIVED: racing the aggregate would let one
  // slow shard discard the N-1 answers already in hand, and this arm only runs when
  // the tail is already bad.
  const landed: (Record<string, string> | undefined)[] = new Array(uniqueIds.length);
  // A metric-redis outage that REJECTS resolves in milliseconds, so the deadline
  // never fires and the timeout counter never sees it. Without this the loudest
  // half of an outage is the silent one.
  let rejected = 0;

  try {
    // Runs AFTER the outer timeout settled: without its own deadline this await is
    // bounded only by the redis client's multi-second backstops (cluster per-command
    // deadline 15s, socket idle 10s), reopening the SSR hazard the outer timeout closes.
    const reads = Promise.all(
      uniqueIds.map((id, index) =>
        metricRedis
          .hGetAll(cacheKeys.metric('Image', id))
          .then((hash) => {
            landed[index] = hash;
          })
          // Per id: one rejected key must not discard the other N-1 answers.
          .catch(() => {
            rejected += 1;
          })
      )
    );

    await withTimeoutFallback<unknown>(reads, STALE_METRIC_CACHE_TIMEOUT_MS, undefined, () => {
      imageMetricsStaleCacheTimeoutCounter.inc();
      logToAxiom(
        {
          type: 'warning',
          name: 'getCachedImageMetrics timeout',
          message: `Stale metric cache read exceeded ${STALE_METRIC_CACHE_TIMEOUT_MS}ms`,
          idCount: uniqueIds.length,
        },
        'clickhouse'
      );
    });

    if (rejected > 0) {
      logToAxiom(
        {
          type: 'warning',
          name: 'getCachedImageMetrics rejected',
          message: `Metric cache read rejected for ${rejected} of ${uniqueIds.length} ids`,
          idCount: uniqueIds.length,
        },
        'clickhouse'
      );
    }

    const result: ImageMetricsObject = {};
    uniqueIds.forEach((id, index) => {
      const hash = landed[index];
      if (!hash || Object.keys(hash).length === 0) return;
      result[id] = shapeCachedMetricHash(id, hash);
    });

    return result;
  } catch (e) {
    const error = e as Error;
    logToAxiom(
      {
        type: 'error',
        name: 'Failed to getCachedImageMetrics',
        message: error.message,
        stack: error.stack,
        cause: error.cause,
      },
      'clickhouse'
    );
    return {};
  }
};

// Both arms shape here: a second copy of this field list is how the stale arm
// silently serves null for a metric someone adds to the fresh arm only.
// `ImageMetrics` is generated, so a MIS-KEYED field in the stale arm's
// hand-written list is a compile error. An added metric is not - `Partial`
// makes every key optional, so the stale arm would serve null for it.
const shapeImageMetrics = (
  id: number,
  m: Partial<Record<keyof ImageMetrics, number | null>> | undefined
): ImageMetricsObject[number] => ({
  imageId: id,
  reactionLike: m?.Like || null,
  reactionHeart: m?.Heart || null,
  reactionLaugh: m?.Laugh || null,
  reactionCry: m?.Cry || null,
  comment: m?.commentCount || null,
  collection: m?.Collection || null,
  buzz: m?.tippedAmount || null,
  play: m && m.Play === undefined ? undefined : m?.Play || null,
});

/**
 * The one place an `ImageMetricsObject` entry becomes a feed `stats` block.
 *
 * Seven call sites derived this independently, all reading `match?.x ?? 0`, which
 * is why `statsUnknown` lives here: the absent-vs-zero decision has to be made the
 * same way at every one of them or a metrics outage reads as silence on some feeds
 * and as unknown on others.
 */
export function toImageV2Stats(match: ImageMetricsObject[number] | undefined): ImageV2Stats {
  return {
    likeCountAllTime: match?.reactionLike ?? 0,
    laughCountAllTime: match?.reactionLaugh ?? 0,
    heartCountAllTime: match?.reactionHeart ?? 0,
    cryCountAllTime: match?.reactionCry ?? 0,
    commentCountAllTime: match?.comment ?? 0,
    collectedCountAllTime: match?.collection ?? 0,
    tippedAmountCountAllTime: match?.buzz ?? 0,
    dislikeCountAllTime: 0,
    viewCountAllTime: 0,
    statsUnknown: !match,
  };
}

// Image metric counts are read from the watcher-fed `metrics:*` cache via
// MetricService (which now pulls from the FINAL `entityMetricDailyAgg_v2` view).
// The legacy in-app `entitymetric:*` read path (imageMetricsCache) was retired
// after the v2 + watcher cutover went 100% stable.
//
// With `image-metrics-swr` ON, ids whose hash is cached are answered from it and refreshed in the
// background (`~/server/services/image-metrics-swr`); only the rest take the read below.
export const getImageMetricsObject = async (
  data: { id: number }[],
  { guard: requestedGuard }: { guard?: ImageMetricsGuard } = {}
): Promise<ImageMetricsObject> => {
  const guard = requestedGuard && imageMetricsGuardEnabled() ? requestedGuard : undefined;
  if (guard && servesFromCacheOnly(guard)) {
    countCacheOnlyImageMetricsRead();
    return getCacheOnlyImageMetricsObject(data.map((d) => d.id));
  }
  if (imageMetricsSwrEnabled()) {
    // One budget for the whole call, the flag-OFF read's own: the SWR cache read and any
    // flag-OFF read after it (for the ids it could not answer, or all of them on a throw) share it.
    const deadline = Date.now() + env.CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS;
    const remainingMs = () => Math.max(0, deadline - Date.now());
    try {
      return await getImageMetricsObjectSwr(
        data.map((d) => d.id),
        remainingMs,
        guard
      );
    } catch (e) {
      // Not expected (every leg fails soft). The fallback gets only what is left of the budget, so
      // even this path costs no more than OFF's worst case.
      const error = e as Error;
      logToAxiom(
        { type: 'error', name: 'Failed to getImageMetrics swr', message: error.message },
        'clickhouse'
      );
      return getImageMetricsObjectDirect(data, guardedColdReadMs(guard, remainingMs()), guard);
    }
  }
  return getImageMetricsObjectDirect(
    data,
    guardedColdReadMs(guard, env.CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS),
    guard
  );
};

// The flag-OFF read, and the SWR arm's read for ids the cache cannot answer. `timeoutMs` bounds
// the MetricService read; the SWR arm passes what is left of its budget. With none left the
// MetricService read is skipped and the ids are answered from the cache, as on a timeout.
// Exported for its tests.
export const getImageMetricsObjectDirect = async (
  data: { id: number }[],
  timeoutMs: number = env.CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS,
  guard?: ImageMetricsGuard
): Promise<ImageMetricsObject> => {
  try {
    const ids = data.map((d) => d.id);

    // `withTimeoutFallback` reads a non-positive deadline as NO deadline, so an exhausted budget
    // must not reach it.
    if (!(timeoutMs > 0)) return await getCachedImageMetricsObject(ids);

    if (guard) return await getGuardedImageMetricsObject(ids, timeoutMs, guard);

    // The ClickHouse read has NO request-level timeout other than the client's own
    // `request_timeout` (300s), and a try/catch CANNOT catch a hang. Bound
    // it here so a saturated/cold-miss metric read fails SOFT to empty metrics
    // instead of parking for minutes and blowing the SSR deadline.
    // Narrow type flows from this call (`fetch('Image', …)` → Record<number,
    // ImageMetrics>); withTimeoutFallback infers T from it so the empty fallback
    // is typed identically (no widening to the full metric union).
    const fetchPromise = getImageMetricService().fetch('Image', ids);
    type ImageMetricMap = Awaited<typeof fetchPromise>;
    // The two failure exits have to produce the SAME shape, because callers now read
    // the absence of an id as "unresolved". The loop below writes an entry for every
    // requested id, so without this flag a timeout would hand back all-null entries
    // that are present -- i.e. indistinguishable from an image nobody reacted to,
    // which is the exact confusion this function's callers exist to avoid.
    let resolved = true;
    const metrics = await withTimeoutFallback(fetchPromise, timeoutMs, {} as ImageMetricMap, () => {
      resolved = false;
      imageMetricsClickhouseTimeoutCounter.inc();
      logToAxiom(
        {
          type: 'warning',
          name: 'getImageMetrics timeout',
          message: `ClickHouse image metrics read exceeded ${timeoutMs}ms`,
          idCount: ids.length,
          timeoutMs,
        },
        'clickhouse'
      );
    });
    // Both failure exits serve the cache: an id it answers for is KNOWN (stale by
    // at most the watcher's lag), and one it cannot stays absent, which
    // `toImageV2Stats` reports as `statsUnknown`.
    if (!resolved) return await getCachedImageMetricsObject(ids);
    const result: ImageMetricsObject = {};
    for (const id of ids) result[id] = shapeImageMetrics(id, metrics[id]);
    return result;
  } catch (e) {
    const error = e as Error;
    logToAxiom(
      {
        type: 'error',
        name: 'Failed to getImageMetrics',
        message: error.message,
        stack: error.stack,
        cause: error.cause,
      },
      'clickhouse'
    );
    return await getCachedImageMetricsObject(data.map((d) => d.id));
  }
};

// Every exit but success serves the cache, as the unguarded read does. Only a timeout at the long
// budget counts toward image_metrics_clickhouse_timeout_total: the short SSR budget times out by
// design, and its count is the guard's own.
const getGuardedImageMetricsObject = async (
  ids: number[],
  timeoutMs: number,
  guard: ImageMetricsGuard
): Promise<ImageMetricsObject> => {
  const read = await runGuardedImageMetricsRead(
    guard.mode,
    timeoutMs,
    () => getImageMetricService().fetch('Image', ids),
    // The client's fill-in is the read that warms the cache for a slow image: a lookup past its
    // budget still lands, so the next view has counts. A server render's is cancelled.
    { abortOnTimeout: guard.mode === 'ssr', cancelAfter: suppressesCacheWarming(guard) }
  );
  if (read.ok) {
    const result: ImageMetricsObject = {};
    for (const id of ids) result[id] = shapeImageMetrics(id, read.value[id]);
    return result;
  }
  if (read.outcome === 'timeout' && guard.mode === 'fill')
    imageMetricsClickhouseTimeoutCounter.inc();
  if (read.outcome === 'error') {
    const error = read.error as Error;
    logToAxiom(
      {
        type: 'error',
        name: 'Failed to getImageMetrics',
        message: error?.message,
        stack: error?.stack,
      },
      'clickhouse'
    );
  }
  return await getCachedImageMetricsObject(ids);
};

/** Play counts by song id, for the songs the viewer can open; an id the reader could not answer is left out. */
export async function getSongPlayCounts({
  ids,
  features,
  user,
  ownerView,
}: {
  ids: number[];
  features: { music?: boolean };
  user?: { id: number; isModerator?: boolean | null };
  ownerView: boolean;
}): Promise<Record<number, number>> {
  if (!ids.length) return {};
  const visible = await getVisibleSongIds({ ids, viewer: { features, user, ownerView } });
  if (!visible?.size) return {};
  const metrics = await getImageMetricsObject([...visible].map((id) => ({ id })));
  return Object.fromEntries(
    Object.values(metrics).flatMap((entry) =>
      entry.play === undefined ? [] : [[entry.imageId, entry.play ?? 0]]
    )
  );
}

export async function getTagNamesForImages(imageIds: number[]) {
  const tagIds = await tagIdsForImagesCache.fetch(imageIds);
  const tags = await tagCache.fetch(Object.values(tagIds).flatMap((x) => x.tags));
  const imageTags = Object.fromEntries(
    Object.entries(tagIds).map(([k, v]) => [k, v.tags.map((t) => tags[t]?.name).filter(isDefined)])
  ) as Record<number, string[]>;
  return imageTags;
}

export async function getResourceIdsForImages(imageIds: number[]) {
  // Route to writer while DataPacket replica is missing ImageResourceNew backfill.
  const useWrite = await isFlipt(FLIPT_FEATURE_FLAGS.IMAGE_RESOURCE_USE_WRITE);
  const db = useWrite ? dbWrite : dbRead;
  const imageResourcesArr = await db.$queryRaw<{ imageId: number; modelVersionId: number }[]>`
    SELECT "imageId", "modelVersionId"
    FROM "ImageResourceNew"
    WHERE "imageId" IN (${Prisma.join(imageIds)});
  `;
  const imageResources = imageResourcesArr.reduce((acc, { imageId, modelVersionId }) => {
    if (!acc[imageId]) acc[imageId] = [];
    acc[imageId].push(modelVersionId);
    return acc;
  }, {} as Record<number, number[]>);
  return imageResources;
}

/**
 * Narrow a pinned post's media down to what the pinned model version made.
 *
 * Media with no resource rows at all is kept: it can't be attributed either way, and
 * dropping it is what made pinned posts with videos vanish before 7518ca4f54.
 */
export async function filterPinnedImagesToVersion<T extends { id: number }>(
  images: T[],
  modelVersionId: number
) {
  if (!images.length) return images;

  const resources = await getResourceIdsForImages(images.map((x) => x.id));
  return images.filter((image) => {
    const imageResources = resources[image.id];
    return !imageResources?.length || imageResources.includes(modelVersionId);
  });
}

/** `getImage`'s statement: the image, its owner, post and review, and the viewer's reactions. */
export function getImageStatement({
  id,
  userId,
  isModerator,
  ownerSeesHeld,
  shownReviewImageLevels,
  music,
  ownerReviewedBlocks,
  seesReportListed,
}: {
  id: number;
  userId?: number;
  isModerator?: boolean;
  ownerSeesHeld: boolean;
  shownReviewImageLevels?: number;
  music?: boolean;
  ownerReviewedBlocks: boolean;
  seesReportListed?: boolean;
}): Prisma.Sql {
  const AND = [
    Prisma.sql`i.id = ${id}`,
    ...imageVisibilityConditions({
      userId,
      isModerator,
      ownerSeesHeld,
      shownReviewImageLevels,
      music,
      ownerKeepsBlockedRow: true,
      seesReportListed,
    }),
  ];

  return Prisma.sql`
    SELECT
      i.id,
      i.name,
      i.url,
      i.height,
      i.width,
      i.index,
      i.hash,
      -- i.meta,
      i."hideMeta",
      i."createdAt",
      i."mimeType",
      i."scannedAt",
      i."needsReview",
      i."postId",
      i.ingestion,
      i."blockedFor",
      i.type,
      i.metadata,
      COALESCE(rw."level", i."nsfwLevel") AS "nsfwLevel",
      rw."reviewId",
      rw."dealId",
      rw."sellerId",
      i.minor,
      i.poi,
      i."acceptableMinor",
      ${imageRestrictedSql()} AS "restricted",${
    ownerReviewedBlocks && userId
      ? Prisma.sql`
      ${ownerCsamMarkedColumnSql(userId)} AS "ownerCsamMarked",`
      : Prisma.empty
  }
      (
        CASE
          WHEN i.meta IS NULL OR jsonb_typeof(i.meta) = 'null' OR i."hideMeta" THEN FALSE
          ELSE TRUE
        END
      ) AS "hasMeta",
      (
        CASE
          WHEN i.meta IS NOT NULL AND jsonb_typeof(i.meta) != 'null' AND NOT i."hideMeta"
            AND i.meta->>'prompt' IS NOT NULL
          THEN TRUE
          ELSE FALSE
        END
      ) AS "hasPositivePrompt",
      ${imageOnSiteSql()} as "onSite",
      i."meta"->'extra'->'remixOfId' as "remixOfId",
      u.id as "userId",
      u.username,
      ${Prisma.raw(fallbackUserImageColumn)} as "userImage",
      u."deletedAt",
      u."profilePictureId",
      COALESCE(p."availability", 'Public') "availability",
      image_sort_at(p."publishedAt", i."scannedAt", i."createdAt", i."firstVisibleAt") "publishedAt",
      (
        SELECT jsonb_agg(reaction)
        FROM "ImageReaction"
        WHERE "imageId" = i.id
        AND "userId" = ${userId}
      ) reactions
    FROM "Image" i
    JOIN "User" u ON u.id = i."userId"
    LEFT JOIN "Post" p ON p.id = i."postId"
    LEFT JOIN LATERAL ${reviewOfImageSql} rw ON TRUE
    WHERE ${Prisma.join(AND, ' AND ')}
  `;
}

type GetImageRaw = GetAllImagesRaw & {
  reactions?: ReviewReactions[];
  /** `ownerCsamMarkedSql`, read only with `ownerReviewedBlocks`, for the viewer's own blocked image. */
  ownerCsamMarked?: boolean | null;
  reviewId: number | null;
  dealId: number | null;
  sellerId: number | null;
  postId?: number | null;
  // User fields from JOIN (not in GetAllImagesRaw since main query uses cache)
  username: string | null;
  userImage: string | null;
  deletedAt: Date | null;
};
export const getImage = async ({
  id,
  userId,
  isModerator,
  ownerSeesHeld = false,
  shownReviewImageLevels,
  music,
  ownerReviewedBlocks = false,
  seesReportListed,
  metricsGuard,
}: GetImageInput & {
  userId?: number;
  isModerator?: boolean;
  /** The image page's read: its stats read goes through `image-metrics-ssr-guard`. */
  metricsGuard?: ImageMetricsGuard;
  /** `imageVisibilityConditions`' `seesReportListed`. */
  seesReportListed?: boolean;
  /** `imageVisibilityConditions`' `ownerSeesHeld`: the image page's read, not a remix or other use. */
  ownerSeesHeld?: boolean;
  /** `imageVisibilityConditions`' `shownReviewImageLevels`: the image page's read only. */
  shownReviewImageLevels?: number;
  /** `imageVisibilityConditions`' `music`: the viewer's flag, for a read that should hide songs. */
  music?: boolean;
  /** Read `ownerCsamMarked` for `ownerMediaAllowed`'s `reviewedBlocks` (the `ownerBlockedMedia` flag). */
  ownerReviewedBlocks?: boolean;
}) => {
  const kyselyOn = hotReads13On();
  // An id past int4 names no image: not found, as Prisma answered, rather than a range error.
  if (kyselyOn && !isPgInt4(id)) throw throwNotFoundError(`No image with id ${id}`);
  const rawImages = await runHotRead13<GetImageRaw>(
    dbRead,
    getImageStatement({
      id,
      userId,
      isModerator,
      ownerSeesHeld,
      shownReviewImageLevels,
      music,
      ownerReviewedBlocks,
      seesReportListed,
    }),
    kyselyOn,
    'tag'
  );
  if (!rawImages.length) throw throwNotFoundError(`No image with id ${id}`);

  const [
    {
      userId: creatorId,
      username,
      userImage,
      deletedAt,
      reactions,
      reviewId,
      dealId,
      sellerId,
      ...rawImage
    },
  ] = rawImages;
  // A review image carries no generation data: it is the seller's work, uploaded by the buyer.
  const firstRawImage = reviewId
    ? { ...rawImage, hasMeta: false, hasPositivePrompt: false, remixOfId: null }
    : rawImage;
  const seller = sellerId
    ? await dbRead.user.findUnique({
        where: { id: sellerId },
        select: { id: true, username: true, image: true, bannedAt: true, deletedAt: true },
      })
    : null;
  if (
    sellerId &&
    (await isReviewImageBlockedForViewer({
      viewerId: userId,
      buyerId: creatorId,
      sellerId,
      isModerator,
    }))
  )
    throw throwNotFoundError(`No image with id ${id}`);
  const creditedSeller = seller && !seller.bannedAt && !seller.deletedAt ? seller : null;
  const userIds = creditedSeller ? [creatorId, creditedSeller.id] : [creatorId];

  const userCosmetics = await getCosmeticsForUsers(userIds);
  const profilePictures = await getProfilePicturesForUsers(userIds);

  const imageMetrics = await getImageMetricsObject([firstRawImage], { guard: metricsGuard });
  const match = imageMetrics[firstRawImage.id];
  const imageCosmetics = await getCosmeticsForEntity({
    ids: [firstRawImage.id],
    entity: 'Image',
  });

  // Durable replacement for the ambient `model3d.getByPostId` chip call: carry
  // the visibility-checked linked Model3D id on this payload (the image
  // viewers already fetch it) so the "Posted to 3D Model" chip renders from a
  // prop instead of firing a per-image tRPC query for every image (~36/s,
  // mostly null). Resolves the SAME visibility predicate the chip lookup used,
  // so a hidden draft/deleted Model3D yields null here too. Null when the post
  // isn't linked, isn't visible, or there's no postId at all.
  const model3dId = firstRawImage.postId
    ? await (
        await model3dService()
      ).getVisibleModel3DIdForPost({ postId: firstRawImage.postId, userId, isModerator })
    : null;

  const image = {
    ...firstRawImage,
    model3dId,
    cosmetic: imageCosmetics?.[firstRawImage.id] ?? null,
    user: {
      id: creatorId,
      username,
      image: userImage,
      deletedAt,
      cosmetics: userCosmetics?.[creatorId] ?? [],
      profilePicture: profilePictures?.[creatorId] ?? null,
    },
    stats: toImageV2Stats(match),
    reactions: userId ? reactions?.map((r) => ({ userId, reaction: r })) ?? [] : [],
    // The image's maker on a service review: the seller, credited although the buyer uploaded it.
    reviewWork:
      reviewId && dealId
        ? {
            reviewId,
            dealId,
            seller: creditedSeller
              ? {
                  id: creditedSeller.id,
                  username: creditedSeller.username,
                  image: creditedSeller.image,
                  deletedAt: null,
                  cosmetics: userCosmetics?.[creditedSeller.id] ?? [],
                  profilePicture: profilePictures?.[creditedSeller.id] ?? null,
                }
              : null,
          }
        : null,
  };

  return image;
};

/**
 * The resources on an image the viewer may open by id (`assertImageVisibleToViewer`), else
 * NOT_FOUND, and whether a signed-out viewer may open it too.
 *
 * `generationDataRequiresLogin`: the resources used are generation data, so while the flag is on a
 * signed-out viewer is refused (UNAUTHORIZED) before anything is read, and the answer depends on
 * whether the viewer is signed in (`variesBySignIn`), so it must not be shared between callers.
 */
export const getImageResources = async ({
  id,
  viewer,
  ownerView,
  ownerSeesHeld = false,
  features,
}: GetByIdInput & {
  viewer?: { id: number; isModerator?: boolean };
  /** `credentialViews(ctx).asOwner`: without it the viewer is no owner of the image. */
  ownerView: boolean;
  ownerSeesHeld?: boolean;
  features?: { generationDataRequiresLogin?: boolean } | null;
}) => {
  assertGenerationDataAccess({ user: viewer, features });
  const { visibleSignedOut } = await assertImageVisibleToViewer({
    id,
    userId: ownerViewerId(viewer?.id, ownerView),
    isModerator: viewer?.isModerator,
    withSignedOutVerdict: true,
    ownerSeesHeld,
  });
  const resources = await readImageResourcesForImage(id);

  return {
    resources,
    visibleSignedOut: !!visibleSignedOut,
    variesBySignIn: generationDataGateActive(features),
  };
};

/**
 * `getImageResources`' read: the image's published resources from `ImageResourceHelper`, on the
 * replica. Through `runHotRead13`, so `kysely-hot-reads-13` decides the executor.
 */
export async function readImageResourcesForImage(id: number) {
  const kyselyOn = hotReads13On();
  // An id past int4 names no image: no rows, as Prisma answered, rather than a range error.
  if (kyselyOn && !isPgInt4(id)) return [];
  return runHotRead13<ImageResourceHelperModel & { sfwName: string | null; modelNsfw: boolean }>(
    dbRead,
    imageResourcesForImageStatement(id),
    kyselyOn,
    'tag'
  );
}

/** `readImageResourcesForImage`'s statement. */
export const imageResourcesForImageStatement = (id: number) => Prisma.sql`
    SELECT
      irh."imageId",
      irh."reviewId",
      irh."reviewRating",
      irh."reviewDetails",
      irh."reviewCreatedAt",
      irh."name",
      irh."modelVersionId",
      irh."modelVersionName",
      irh."modelVersionCreatedAt",
      irh."modelId",
      irh."modelName",
      irh."modelThumbsUpCount",
      irh."modelThumbsDownCount",
      irh."modelDownloadCount",
      irh."modelCommentCount",
      irh."modelType",
      irh."modelVersionBaseModel",
      irh."detected",
      m."sfwName",
      m."nsfw" AS "modelNsfw"
    FROM
      "ImageResourceHelper" irh
    JOIN "Model" m ON m.id = irh."modelId" AND m."status" = 'Published'
    WHERE
      irh."imageId" = ${Prisma.sql`${id}`}
    AND irh."modelVersionId" IS NOT NULL
  `;

/**
 * The counts `getImage` puts in `stats`, for an image the viewer may open by id
 * (`assertImageVisibleToViewer`), else NOT_FOUND, and whether a signed-out viewer may open it too.
 * Read at the long budget: this is what the page asks for when its server render could not wait.
 */
export const getImageStats = async ({
  id,
  viewer,
  ownerView,
  ownerSeesHeld = false,
  features,
}: GetByIdInput & {
  viewer?: { id: number; isModerator?: boolean };
  /** `credentialViews(ctx).asOwner`: without it the viewer is no owner of the image. */
  ownerView: boolean;
  ownerSeesHeld?: boolean;
  /** The viewer's flags: `music` decides whether a song is visible to them. */
  features?: { music?: boolean };
}) => {
  // Off, the fill-in reads nothing: without the guard it would add unbounded ClickHouse reads
  // exactly when reads are already timing out. An unknown answer is drawn as no answer.
  if (!imageMetricsGuardEnabled())
    return { stats: toImageV2Stats(undefined), visibleSignedOut: false };
  const { visibleSignedOut } = await assertImageVisibleToViewer({
    id,
    userId: ownerViewerId(viewer?.id, ownerView),
    isModerator: viewer?.isModerator,
    withSignedOutVerdict: true,
    ownerSeesHeld,
    music: !!features?.music,
  });
  const metrics = await getImageMetricsObject([{ id }], {
    guard: { mode: 'fill', anonymous: !viewer },
  });
  return { stats: toImageV2Stats(metrics[id]), visibleSignedOut: !!visibleSignedOut };
};

export type ImagesForModelVersions = {
  id: number;
  userId: number;
  name: string;
  url: string;
  nsfwLevel: NsfwLevel;
  width: number;
  height: number;
  hash: string;
  modelVersionId: number;
  meta?: ImageMetaProps | null;
  type: MediaType;
  metadata: ImageMetadata | VideoMetadata | null;
  tags?: number[];
  availability: Availability;
  sizeKB?: number;
  onSite: boolean;
  hasMeta: boolean;
  remixOfId?: number | null;
  hasPositivePrompt?: boolean;
  poi?: boolean;
  minor?: boolean;
};

/**
 * `getImagesForModelVersion`'s statement. With `kyselyOn` (`kysely-hot-reads-13`) it is shaped for
 * the pg pools: caller ids past int4 are dropped (an int4 column matches none of them, so Prisma's
 * answer is unchanged; the pools would raise "out of range"), and the version id array is cast to
 * `int[]` (an untyped `ARRAY[$1, ...]` resolves to text[], and `integer = text` does not exist).
 * Null when no version id is left.
 */
export function imagesForModelVersionStatement({
  modelVersionIds: askedModelVersionIds,
  excludedTagIds: askedExcludedTagIds,
  excludedIds: askedExcludedIds,
  excludedUserIds,
  excludePoi,
  excludeMinor,
  imagesPerVersion = 1,
  include = [],
  user,
  pending,
  ownerSeesHeld = false,
  asModerator = false,
  browsingLevel,
  kyselyOn,
}: {
  modelVersionIds: number[];
  excludedTagIds?: number[];
  excludedIds?: number[];
  excludedUserIds?: number[];
  excludePoi?: boolean;
  excludeMinor?: boolean;
  imagesPerVersion?: number;
  include?: Array<'meta' | 'tags'>;
  user?: SessionUser;
  pending?: boolean;
  ownerSeesHeld?: boolean;
  asModerator?: boolean;
  browsingLevel?: number;
  kyselyOn: boolean;
}): Prisma.Sql | null {
  const modelVersionIds = kyselyOn ? int4Only(askedModelVersionIds) : askedModelVersionIds;
  if (!modelVersionIds.length) return null;
  // Dropping an excluded tag id keeps its clause (`nsfwLevel != 0` holds without it): a list left
  // empty becomes `IN (NULL)`, which matches no tag, as the dropped ids matched none.
  const excludedTagIds =
    kyselyOn && askedExcludedTagIds?.length
      ? ((ids) => (ids.length ? ids : [null]))(int4Only(askedExcludedTagIds))
      : askedExcludedTagIds;
  // `i.id NOT IN (...)` of ids no image has excludes nothing, so a list left empty drops the clause.
  const excludedIds = kyselyOn && askedExcludedIds ? int4Only(askedExcludedIds) : askedExcludedIds;
  const versionIdArray = kyselyOn
    ? Prisma.sql`ARRAY[${Prisma.join(modelVersionIds)}]::int[]`
    : Prisma.sql`ARRAY[${Prisma.join(modelVersionIds)}]`;

  const userId = user?.id;
  const isModerator = user?.isModerator ?? false;

  const imageWhere: Prisma.Sql[] = [
    Prisma.sql`p."publishedAt" IS NOT NULL`,
    Prisma.sql`i."tosViolation" = FALSE`,
  ];

  if (!!excludedTagIds?.length) {
    const excludedTagsOr: Prisma.Sql[] = [
      Prisma.join(
        [
          Prisma.sql`i."nsfwLevel" != 0`,
          Prisma.sql`NOT EXISTS (SELECT 1 FROM "TagsOnImageDetails" toi WHERE toi."imageId" = i.id AND toi."disabled" = FALSE AND toi."tagId" IN (${Prisma.join(
            excludedTagIds
          )}) )`,
        ],
        ' AND '
      ),
    ];
    if (userId) excludedTagsOr.push(Prisma.sql`i."userId" = ${userId}`);
    imageWhere.push(Prisma.sql`(${Prisma.join(excludedTagsOr, ' OR ')})`);
  }
  if (!!excludedIds?.length) {
    imageWhere.push(Prisma.sql`i.id NOT IN (${Prisma.join(excludedIds)})`);
  }
  if (!!excludedUserIds?.length) {
    imageWhere.push(Prisma.sql`i."userId" != ALL(${excludedUserIds}::int[])`);
  }
  if (excludePoi) imageWhere.push(Prisma.sql`i.poi IS NOT TRUE`);
  if (excludeMinor) imageWhere.push(Prisma.sql`i.minor IS NOT TRUE`);
  // With no user (the shared imagesForModelVersionsCache), this drops every blocked image.
  imageWhere.push(...blockedMediaListConditions({ userId, isModerator }));

  if (browsingLevel) browsingLevel = onlySelectableLevels(browsingLevel);
  if (pending && (isModerator || userId) && browsingLevel) {
    if (isModerator) {
      imageWhere.push(
        Prisma.sql`((i."nsfwLevel" & ${browsingLevel}) != 0 OR i."nsfwLevel" = 0)`,
        notHeldForReviewSql(ownerSeesHeld ? userId : undefined, {
          moderatorHoldsVisible: asModerator,
        })
      );
    } else if (userId) {
      imageWhere.push(
        ...pendingOthersImageConditions(userId, { ownerSeesHeld }),
        pendingLevelImageSql(userId, browsingLevel)
      );
    }
  } else {
    imageWhere.push(...reviewedGalleryImageConditions(browsingLevel || allBrowsingLevelsFlag));
  }
  imageWhere.push(minorMatureImageVisibleSql({ userId, isModerator }));
  // A read without a viewer fills the shared cache, which every viewer reads: it holds no song (the
  // model-version carousel never shows one; owners see theirs in the gallery).
  const songsHidden = songsHiddenSql({ music: !!user && canSeeSongs(user), ownerId: userId });
  if (songsHidden) imageWhere.push(songsHidden);

  const query = Prisma.sql`
     WITH targets AS (
      SELECT
        i.id,
        full_mv.id::int AS "modelVersionId"
      FROM unnest(${versionIdArray}) AS full_mv(id)
      CROSS JOIN LATERAL
      (
        SELECT
          i.id
        FROM "Image" i
        JOIN "Post" p ON p.id = i."postId"
        JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
        JOIN "Model" m ON m.id = mv."modelId"
        WHERE (p."userId" = m."userId" OR m."userId" = -1)
          AND p."modelVersionId" = full_mv.id
          AND ${Prisma.join(imageWhere, ' AND ')}
          AND ${imageNotRestrictedSql({ viewerId: userId })}
        ORDER BY i."postId", i.index, i.id
        LIMIT ${imagesPerVersion}
      ) i
    )
    SELECT
      i.id,
      i."userId",
      i.name,
      i.url,
      i."nsfwLevel",
      i.width,
      i.height,
      i.hash,
      i.type,
      i.metadata,
      i.minor,
      i.poi,
      t."modelVersionId",
      ${Prisma.raw(
        include.includes('meta') ? 'CASE WHEN i."hideMeta" THEN NULL ELSE i.meta END AS meta,' : ''
      )}
      p."availability",
      (
        CASE
          WHEN i.meta IS NULL OR jsonb_typeof(i.meta) = 'null' OR i."hideMeta" THEN FALSE
          ELSE TRUE
        END
      ) AS "hasMeta",
      (
        CASE
          WHEN i.meta IS NOT NULL AND jsonb_typeof(i.meta) != 'null' AND NOT i."hideMeta"
            AND i.meta->>'prompt' IS NOT NULL
          THEN TRUE
          ELSE FALSE
        END
      ) AS "hasPositivePrompt",
      ${imageOnSiteSql()} as "onSite",
      i."meta"->'extra'->'remixOfId' as "remixOfId"
    FROM targets t
    JOIN "Image" i ON i.id = t.id
    JOIN "Post" p ON p.id = i."postId"
    ORDER BY i."postId", i."index", i.id
  `;
  return query;
}

export const getImagesForModelVersion = async ({
  modelVersionIds,
  excludedTagIds,
  excludedIds,
  excludedUserIds,
  excludePoi,
  excludeMinor,
  imagesPerVersion = 1,
  include = [],
  user,
  pending,
  ownerSeesHeld = false,
  asModerator = false,
  browsingLevel,
  db,
}: {
  modelVersionIds: number | number[];
  excludedTagIds?: number[];
  excludedIds?: number[];
  excludedUserIds?: number[];
  excludePoi?: boolean;
  excludeMinor?: boolean;
  imagesPerVersion?: number;
  include?: Array<'meta' | 'tags'>;
  user?: SessionUser;
  pending?: boolean;
  /** `isSessionOrFullUserKey(ctx)`: a `pending` read shows the viewer their own held images. */
  ownerSeesHeld?: boolean;
  /** `actsAsModerator(ctx)`: a moderator's `pending` read keeps every hold but csam. */
  asModerator?: boolean;
  browsingLevel?: number;
  // Optional db override. Cache lookupFn passes dbWrite during refresh() so the
  // cache always repopulates from primary; default reads still use the lagged
  // replica.
  db?: typeof dbRead;
}) => {
  if (!Array.isArray(modelVersionIds)) modelVersionIds = [modelVersionIds];
  if (!modelVersionIds.length) return [] as ImagesForModelVersions[];

  const kyselyOn = hotReads13On();
  const query = imagesForModelVersionStatement({
    modelVersionIds,
    excludedTagIds,
    excludedIds,
    excludedUserIds,
    excludePoi,
    excludeMinor,
    imagesPerVersion,
    include,
    user,
    pending,
    ownerSeesHeld,
    asModerator,
    browsingLevel,
    kyselyOn,
  });
  if (!query) return [] as ImagesForModelVersions[];
  const images = await runHotRead13<ImagesForModelVersions>(db ?? dbRead, query, kyselyOn, 'sql');

  // const remainingModelVersionIds = modelVersionIds.filter(
  //   (x) => !images.some((i) => i.modelVersionId === x)
  // );

  // if (remainingModelVersionIds.length) {
  //   const communityImages = await dbRead.$queryRaw<ImagesForModelVersions[]>`
  //       -- Get Community posts tied to the specific modelVersion via the post.
  //       WITH targets AS (
  //         SELECT
  //           id,
  //           "modelVersionId",
  //           row_num
  //         FROM (
  //           SELECT
  //             i.id,
  //             p."modelVersionId",
  //             row_number() OVER (PARTITION BY p."modelVersionId" ORDER BY im."reactionCount" DESC) row_num
  //           FROM "Image" i
  //           JOIN "Post" p ON p.id = i."postId"
  //           JOIN "ImageMetric" im ON im."imageId" = i.id AND im.timeframe = 'AllTime'::"MetricTimeframe"
  //           WHERE p."modelVersionId" IN (${Prisma.join(remainingModelVersionIds)})
  //             AND ${Prisma.join(imageWhere, ' AND ')}
  //         ) ranked
  //         WHERE ranked.row_num <= 20
  //       )
  //       SELECT
  //         i.id,
  //         i."userId",
  //         i.name,
  //         i.url,
  //         i."nsfwLevel",
  //         i.width,
  //         i.height,
  //         i.hash,
  //         i.type,
  //         i.metadata,
  //         t."modelVersionId",
  //         p."availability"
  //         ${Prisma.raw(include.includes('meta') ? ', i.meta' : '')}
  //       FROM targets t
  //       JOIN "Image" i ON i.id = t.id
  //       JOIN "Post" p ON p.id = i."postId"
  //       ORDER BY t.row_num
  //     `;
  //   images = [...images, ...communityImages];
  // }

  if (include.includes('tags')) {
    const imageIds = images.map((i) => i.id);
    const tagIdsVar = await tagIdsForImagesCache.fetch(imageIds);
    for (const image of images) {
      image.tags = tagIdsVar?.[image.id]?.tags;
    }
  }

  return images;
};

type CachedImagesForModelVersions = {
  modelVersionId: number;
  images: ImagesForModelVersions[];
};
/** The images imagesForModelVersionsCache's appendFn keeps on every read, for every viewer. */
export const isShowcaseCacheImage = (i: { minor?: boolean | null; nsfwLevel: number }) =>
  !isMinorMatureImage(i) && onlySelectableLevels(i.nsfwLevel) !== 0;

// eslint-disable-next-line local-rules/no-module-scope-cache -- exported and used by many callers; making it lazy is out of scope here
export const imagesForModelVersionsCache = createCachedObject<CachedImagesForModelVersions>({
  key: REDIS_KEYS.CACHES.IMAGES_FOR_MODEL_VERSION,
  idKey: 'modelVersionId',
  ttl: CacheTTL.day,
  // The lookupFn filters on async-populated columns (i.nsfwLevel != 0,
  // i.needsReview IS NULL). A read between publish and ingestion-complete
  // returns zero rows. We still cache notFound to skip the requery cost on
  // versions that are genuinely empty, but cap the lifetime so a transient
  // empty doesn't pin the model out of feeds for the full 1-day TTL.
  notFoundTtl: CacheTTL.xs,
  // staleWhileRevalidate: false, // We might want to enable this later otherwise there will be a delay after a creator updates their showcase images...
  lookupFn: async (ids, fromWrite) => {
    // refresh() passes fromWrite=true. For plain fetch() misses, fall back to
    // the lag-aware helper so a cache miss right after image upload doesn't
    // poison the entry with `images: []` for a full TTL cycle.
    const db = fromWrite ? dbWrite : await getDbWithoutLagBatch('modelVersion', ids);
    // No `include: ['meta']`: these rows reach the Meilisearch model document and
    // the model.getAll wire, and GETALL_DROPPED_IMAGE_FIELDS does not drop meta.
    const images = await getImagesForModelVersion({
      modelVersionIds: ids,
      imagesPerVersion: 20,
      db,
    });

    const records: Record<number, CachedImagesForModelVersions> = {};
    for (const image of images) {
      if (!records[image.modelVersionId])
        records[image.modelVersionId] = { modelVersionId: image.modelVersionId, images: [] };
      records[image.modelVersionId].images.push(image);
    }

    return records;
  },
  appendFn: async (records, { bypassLocal }) => {
    for (const entry of records) entry.images = entry.images.filter(isShowcaseCacheImage);
    const imageIds = [...records].flatMap((x) => x.images.map((i) => i.id));
    // Passed on so the models search index, which fetches with bypassLocal, writes Redis-fresh tag
    // ids into its documents instead of ones this process's L1 may hold from before a tag edit.
    const tagIdsVar = await tagIdsForImagesCache.fetch(imageIds, { bypassLocal });
    for (const entry of records) {
      for (const image of entry.images) {
        image.tags = tagIdsVar?.[image.id]?.tags ?? [];
      }
    }
  },
});

/** The shared showcase cache, without the songs `viewer` may not see (signed out when undefined). */
export async function getImagesForModelVersionCache(
  modelVersionIds: number[],
  viewer: SessionUser | undefined
) {
  const cached = await imagesForModelVersionsCache.fetch(modelVersionIds);
  const images: typeof cached = {};
  for (const versionId of Object.keys(cached))
    images[versionId] = {
      ...cached[versionId],
      images: withoutHiddenSongs(cached[versionId].images, viewer),
    };
  // `images` is keyed by model version id, so this lookup treats version ids as image ids and the
  // entry-level `tags` it attaches belong to an unrelated image; no consumer reads them. Each
  // image's own `tags` come from the cache's appendFn and are unaffected.
  if (await isFlipt(FLIPT_FEATURE_FLAGS.MODEL_VERSION_IMAGES_SKIP_TAGS)) {
    const result: typeof images = {};
    for (const versionId of Object.keys(images)) result[versionId] = { ...images[versionId] };
    return result;
  }
  const tagsForImages = await tagIdsForImagesCache.fetch(Object.keys(images).map(Number));
  const result: typeof images = {};
  for (const imageId of Object.keys(images)) {
    const entry = { ...images[imageId], tags: tagsForImages[imageId]?.tags };
    result[imageId] = entry;
  }
  return result;
}

export async function deleteImagesForModelVersionCache(modelVersionId: number | number[]) {
  await imagesForModelVersionsCache.bust(modelVersionId);
}

// TODO cover only is not handled, but is passed in
export const getImagesForPosts = async ({
  postIds,
  // excludedIds,
  coverOnly = true,
  browsingLevel,
  user,
  pending,
  disablePoi,
  disableMinor,
  poiOnly,
  minorOnly,
}: {
  postIds: number | number[];
  // excludedIds?: number[];
  coverOnly?: boolean;
  browsingLevel?: number;
  user?: SessionUser;
  pending?: boolean;
  disablePoi?: boolean;
  disableMinor?: boolean;
  poiOnly?: boolean;
  minorOnly?: boolean;
}) => {
  const userId = user?.id;
  const isModerator = user?.isModerator ?? false;

  if (!Array.isArray(postIds)) postIds = [postIds];
  const imageWhere: Prisma.Sql[] = [Prisma.sql`i."postId" IN (${Prisma.join(postIds)})`];

  //   if (!!excludedIds?.length)
  //     imageWhere.push(Prisma.sql`i."id" NOT IN (${Prisma.join(excludedIds)})`);
  // }

  if (!isModerator) {
    imageWhere.push(
      userId
        ? Prisma.sql`(i."ingestion" != 'Blocked' OR i."userId" = ${userId})`
        : Prisma.sql`i."ingestion" != 'Blocked'`
    );
  }
  imageWhere.push(...blockedMediaListConditions({ userId, isModerator }));

  if (browsingLevel) browsingLevel = onlySelectableLevels(browsingLevel);
  if (pending && (isModerator || userId) && browsingLevel) {
    if (isModerator) {
      imageWhere.push(Prisma.sql`((i."nsfwLevel" & ${browsingLevel}) != 0 OR i."nsfwLevel" = 0)`);
    } else if (userId) {
      imageWhere.push(
        // `user` must come from a request that carries the owner's view: their held images show.
        ...pendingOthersImageConditions(userId, { ownerSeesHeld: true }),
        pendingLevelImageSql(userId, browsingLevel)
      );
    } else {
      imageWhere.push(Prisma.sql`i."needsReview" IS NULL`);
    }
  } else {
    imageWhere.push(Prisma.sql`i."needsReview" IS NULL AND i."acceptableMinor" = FALSE`);
    imageWhere.push(
      browsingLevel
        ? Prisma.sql`(i."nsfwLevel" & ${browsingLevel}) != 0`
        : Prisma.sql`i.ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"`
    );
    imageWhere.push(imageReviewedSql());
  }

  if (disablePoi) {
    imageWhere.push(Prisma.sql`(i."poi" = false OR i."poi" IS NULL OR i."userId" = ${userId})`);
  }

  if (disableMinor) {
    imageWhere.push(
      userId
        ? Prisma.sql`(i."minor" = false OR i."minor" IS NULL OR i."userId" = ${userId})`
        : Prisma.sql`(i."minor" = false OR i."minor" IS NULL)`
    );
  }
  imageWhere.push(minorMatureImageVisibleSql({ userId, isModerator }));
  const songsHidden = songsHiddenSql({ music: canSeeSongs(user), ownerId: userId });
  if (songsHidden) imageWhere.push(songsHidden);

  if (isModerator) {
    if (poiOnly) {
      imageWhere.push(Prisma.sql`i."poi" = true`);
    }
    if (minorOnly) {
      imageWhere.push(Prisma.sql`i."minor" = true`);
    }
  }

  const images = await dbRead.$queryRaw<
    {
      id: number;
      userId: number;
      name: string;
      url: string;
      nsfwLevel: NsfwLevel;
      width: number;
      height: number;
      hash: string;
      // postId groups images under their post server-side (post.service groups
      // on `x.postId === post.id`) AND is read on the response by
      // ImageContextMenu → ImageMenuItems (collection/view/edit/searchable menu
      // items on the browse post cards) — kept.
      postId: number;
      type: MediaType;
      metadata: ImageMetadata | VideoMetadata | null;
      onSite: boolean;
      remixOfId?: number | null;
      poi?: boolean;
      minor?: boolean;
    }[]
    // NOTE: getImagesForPosts is used ONLY by getPostsInfinite. The browse
    // cards render `images[0]` and the hidden-preferences filter reads
    // {id,userId,nsfwLevel,tagIds,poi,minor}; NO consumer reads createdAt,
    // hasMeta, or hasPositivePrompt — dropped here to cut per-image serialize
    // weight (this endpoint's payload is ~85% images at ~7 images/post, so the
    // per-image field COUNT — not the #3052 image CAP, which only trims the
    // rare >8-image gallery tail — is what drives bytes + superjson serializeMs).
  >`
    SELECT
      i.id,
      i."userId",
      i.name,
      i.url,
      i."nsfwLevel",
      i.width,
      i.height,
      i.hash,
      i.type,
      i.metadata,
      i."postId",
      ${imageOnSiteSql()} as "onSite",
      i.metadata->>'remixOfId' as "remixOfId",
      i.minor,
      i.poi
    FROM "Image" i
    WHERE ${Prisma.join(imageWhere, ' AND ')}
      AND ${imageNotRestrictedSql({ viewerId: userId })}
    ORDER BY i.index ASC, i.id
  `;
  const imageIds = images.map((i) => i.id);
  const tagIds = await tagIdsForImagesCache.fetch(imageIds);

  return images.map((i) => {
    return {
      ...i,
      tagIds: tagIds[i.id]?.tags,
    };
  });
};

export const removeImageResource = async ({
  imageId,
  modelVersionId,
  userId,
  isModerator,
  via,
}: RemoveImageResourceSchema & {
  userId: number;
  isModerator: boolean;
  via: 'post.removeResourceFromImage' | 'image.removeResource';
}) => {
  try {
    const image = await dbRead.image.findFirst({
      where: { id: imageId },
      select: { userId: true, postId: true },
    });
    if (!image) throw throwNotFoundError('Image not found.');

    const resource = await dbWrite.imageResourceNew.delete({
      where: { imageId_modelVersionId: { imageId, modelVersionId } },
    });
    // A resource row keeps no history: without this, a credit missing from a model's gallery
    // cannot be told apart from one that detection never wrote.
    void logToAxiom({
      type: 'info',
      name: 'image-resource-removed',
      imageId,
      modelVersionId,
      userId,
      isModerator,
      via,
      payload: { detected: resource.detected },
    });

    await queueImageSearchIndexUpdate({
      ids: [imageId],
      action: SearchIndexUpdateQueueAction.Update,
    });
    await imageResourcesCache.refresh(imageId);
    await bustCacheTag(`images-user:${image.userId}`);
    await bustCacheTag(`images-modelVersion:${modelVersionId}`);
    if (image.postId) {
      await preventReplicationLag('postImages', image.postId);
      await bustCachesForPosts(image.postId);
    }

    return resource;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

// export function applyModRulesSql(
//   AND: Prisma.Sql[],
//   { userId, publishedOnly = true }: { userId?: number; publishedOnly?: boolean }
// ) {
//   // Hide images that need review
//   const needsReviewOr = [Prisma.sql`i."needsReview" IS NULL`];
//   // Hide images that aren't published
//   const publishedOr = publishedOnly ? [Prisma.sql`p."publishedAt" < now()`] : [];
//
//   if (userId) {
//     const belongsToUser = Prisma.sql`i."userId" = ${userId}`;
//     needsReviewOr.push(belongsToUser);
//
//     if (publishedOnly) {
//       publishedOr.push(belongsToUser);
//     }
//   }
//
//   AND.push(Prisma.sql`(${Prisma.join(needsReviewOr, ' OR ')})`);
//
//   if (publishedOr.length > 0) {
//     AND.push(Prisma.sql`(${Prisma.join(publishedOr, ' OR ')})`);
//   }
// }

// export type GetIngestionResultsProps = AsyncReturnType<typeof getIngestionResults>;
export const getIngestionResults = async ({
  ids,
  user,
  credential,
}: {
  ids: number[];
  user: { id: number; isModerator?: boolean | null };
  credential: RequestCredential;
}) => {
  const userId = user.id;
  // The viewer's own images; any image only for a moderator on a session or a full-scope key.
  const viewer = withModeratorRightsFor(user, credential);
  const images = await dbRead.image.findMany({
    where: { id: { in: ids }, ...(viewer?.isModerator ? {} : { userId }) },
    select: {
      id: true,
      ingestion: true,
      blockedFor: true,
      tagComposites: {
        where: { OR: [{ score: { gt: 0 } }, { tagType: 'Moderation' }] },
        select: imageTagCompositeSelect,
        orderBy: { score: 'desc' },
      },
    },
  });

  const requestedCount = new Set(ids).size;
  if (images.length < requestedCount) {
    // Counts only: no ids and no user.
    const { tokenScope, apiKeyType, client } = credentialLogFields(credential);
    logToAxiom({
      name: 'ingestion-results-filtered',
      type: 'info',
      payload: {
        requestedCount,
        filteredCount: requestedCount - images.length,
        tokenScope,
        apiKeyType,
        client,
      },
    });
  }

  const dictionary = images.reduce<
    Record<
      number,
      { ingestion: ImageIngestionStatus; blockedFor?: string; tags?: VotableTagModel[] }
    >
  >((acc, value) => {
    const { id, ingestion, blockedFor, tagComposites } = value;
    const tags: VotableTagModel[] = tagComposites.map(
      ({ tagId, tagName, tagType, tagNsfwLevel, ...tag }) => ({
        ...tag,
        id: tagId,
        type: tagType,
        nsfwLevel: tagNsfwLevel as NsfwLevel,
        name: tagName,
      })
    );
    return {
      ...acc,
      [id]: {
        ingestion,
        blockedFor:
          (viewer?.isModerator ? blockedFor : ownerVisibleBlockedFor(blockedFor)) ?? undefined,
        tags: !!blockedFor ? undefined : tags,
      },
    };
  }, {});

  if (userId) {
    const userVotes = await dbRead.tagsOnImageVote.findMany({
      where: { imageId: { in: ids }, userId },
      select: { tagId: true, vote: true },
    });

    const voteByTagId = new Map(userVotes.map((v) => [v.tagId, v.vote]));
    for (const key in dictionary) {
      if (dictionary.hasOwnProperty(key)) {
        for (const tag of dictionary[key].tags ?? []) {
          const vote = voteByTagId.get(tag.id);
          if (vote !== undefined) tag.vote = vote > 0 ? 1 : -1;
        }
      }
    }
  }

  return dictionary;
};

type GetImageConnectionRaw = {
  id: number;
  name: string;
  url: string;
  nsfwLevel: NsfwLevel;
  width: number;
  height: number;
  hash: string;
  hideMeta: boolean;
  createdAt: Date;
  mimeType: string;
  scannedAt: Date;
  ingestion: ImageIngestionStatus;
  needsReview: string | null;
  userId: number;
  index: number;
  type: MediaType;
  metadata: ImageMetadata | VideoMetadata;
  entityId: number;
  hasMeta: boolean;
  hasPositivePrompt: boolean;
  poi?: boolean;
  minor?: boolean;
};

export const getImagesByEntity = async ({
  id,
  ids,
  type,
  imagesPerId = 4,
  include,
  userId,
  isModerator,
  ownerSeesHeld = false,
  seesReportListed,
  asModerator,
}: {
  id?: number;
  ids?: number[];
  type: ImageEntityType;
  imagesPerId?: number;
  include?: ['tags'];
  userId?: number;
  isModerator?: boolean;
  /** The request carries the owner's view (`credentialViews`): `userId`'s held and listed images show. */
  ownerSeesHeld?: boolean;
  seesReportListed: boolean;
  /** `actsAsModerator(ctx)`: only that viewer gets the raw review state and moderation metadata. */
  asModerator: boolean;
}) => {
  if (!id && (!ids || ids.length === 0)) {
    return [];
  }

  const AND = entityImageVisibilityConditions({
    userId,
    isModerator,
    seesReportListed,
    ownerSeesReportListed: ownerSeesHeld,
  });
  // `entityImageVisibilityConditions` already applies the moderator's hold rule.
  if (!asModerator) AND.push(notHeldForReviewSql(ownerSeesHeld ? userId : undefined));

  const images = await dbRead.$queryRaw<GetImageConnectionRaw[]>`
    WITH targets AS (
      SELECT
        id,
        "entityId"
      FROM (
        SELECT
          i.id,
          ic."entityId",
          row_number() OVER (PARTITION BY ic."entityId" ORDER BY i.index) row_num
        FROM "Image" i
        JOIN "ImageConnection" ic ON ic."imageId" = i.id
            AND ic."entityType" = ${type}
            AND ic."entityId" IN (${Prisma.join(ids ? ids : [id])})
        ${AND.length ? Prisma.sql`WHERE ${Prisma.join(AND, ' AND ')}` : Prisma.empty}
      ) ranked
      WHERE ranked.row_num <= ${imagesPerId}
    )
    SELECT
      i.id,
      i.name,
      i.url,
      i."nsfwLevel",
      i.width,
      i.height,
      i.hash,
      i."hideMeta",
      i."createdAt",
      i."mimeType",
      i.type,
      i.metadata,
      i.ingestion,
      i."scannedAt",
      i."needsReview",
      i."userId",
      i."index",
      i.poi,
      i.minor,
      (
        CASE
          WHEN i.meta IS NULL OR jsonb_typeof(i.meta) = 'null' OR i."hideMeta" THEN FALSE
          ELSE TRUE
        END
      ) AS "hasMeta",
      (
        CASE
          WHEN i.meta IS NOT NULL AND jsonb_typeof(i.meta) != 'null' AND NOT i."hideMeta"
            AND i.meta->>'prompt' IS NOT NULL
          THEN TRUE
          ELSE FALSE
        END
      ) AS "hasPositivePrompt",
      t."entityId"
    FROM targets t
    JOIN "Image" i ON i.id = t.id`;

  let tagsVar: (VotableTagModel & { imageId: number })[] | undefined = [];
  if (include && include.includes('tags')) {
    const imageIds = images.map((i) => i.id);
    tagsVar = await getImageTagsForImages(imageIds);
  }

  return attachTagsToImages(
    images.map((i) => imageForViewer(i, asModerator)),
    tagsVar
  );
};

/** Refuses unless `postId` belongs to `userId`. */
export type AssertPostOwnedBy = (args: { postId: number; userId: number }) => Promise<void>;

/**
 * An image may only be written into a post owned by the image's own user. The returned check
 * looks each (post, user) pair up once and reuses that answer for later calls, including calls
 * made while the first lookup is still in flight.
 *
 * Create one per request — a handler adding several images to one post shares it across them —
 * and never hold one beyond that request.
 */
export function createPostOwnerCheck(): AssertPostOwnedBy {
  const checks = new Map<string, Promise<void>>();
  return ({ postId, userId }) => {
    const key = `${postId}:${userId}`;
    let check = checks.get(key);
    if (!check) {
      check = getEntityOwnerId('Post', postId, dbWrite).then((ownerId) => {
        if (ownerId !== userId) throw throwAuthorizationError();
      });
      checks.set(key, check);
    }
    return check;
  };
}

export async function createImage({
  toolIds,
  techniqueIds,
  skipIngestion,
  verifiedSourceImageIds,
  blockProvenance,
  feedbackCapture,
  storedObjectReading,
  assertPostOwnedBy = createPostOwnerCheck(),
  clientUrl,
  allowAudio,
  hideMeta,
  ...image
}: ImageSchema & {
  userId: number;
  skipIngestion?: boolean;
  /** Created with Hide Prompt on, so no unhidden variant or cache entry ever exists to purge. */
  hideMeta?: boolean;
  /**
   * The caller has checked the owner may store a song (the `music` flag). Without it audio is
   * refused here, because `imageSchema` accepts `type: 'audio'` on every route that creates an image.
   */
  allowAudio?: boolean;
  /**
   * Derivation the caller proved (see remix-provenance.ts). Nothing else can put
   * `meta.extra.sourceImageIds` on a row — every other caller's claim is stripped
   * here, so a new image path can't grant itself provenance by accident.
   */
  verifiedSourceImageIds?: number[] | null;
  /**
   * The App Blocks app that produced this image, verified by the caller. The only way a
   * row gets a `BLOCK_PROVENANCE_METADATA_KEYS` entry: any copy in `metadata` is dropped.
   */
  blockProvenance?: { key: BlockProvenanceMetadataKey; appId: string } | null;
  /**
   * The feedback report this page capture belongs to, verified by the caller. The only way a row
   * gets `FEEDBACK_CAPTURE_METADATA_KEY`: any copy in `metadata` is dropped.
   */
  feedbackCapture?: FeedbackCaptureMetadata | null;
  /**
   * What a measuring persist path read off the stored object (its entity tag, and whether it is
   * animated). The only way a row gets `storedEtag` / `storedAnimated`: any copy in `metadata` is
   * dropped, because the listing attach gate trusts them.
   */
  storedObjectReading?: StoredObjectReading | null;
  /**
   * The request's post-owner check, from {@link createPostOwnerCheck}. A caller adding several
   * images to one post passes one so the post is looked up once; without it, each call checks.
   */
  assertPostOwnedBy?: AssertPostOwnedBy;
  /**
   * `url` came from the client: each upload key in it must have been issued to `userId`, or to
   * `alsoIssuedTo` when the client is acting on another user's behalf.
   */
  clientUrl?: true | { alsoIssuedTo: number };
}) {
  // Before any read, write, upload or ingest.
  if (clientUrl) assertBareUploadKeys([image.url]);
  if (blockProvenance && !blockProvenance.appId) {
    throw new Error('createImage: blockProvenance requires an appId');
  }
  if (image.type === MediaType.audio && !allowAudio)
    throw throwAuthorizationError(SONGS_UNAVAILABLE_MESSAGE);
  if (image.postId != null) await assertPostOwnedBy({ postId: image.postId, userId: image.userId });

  /**
   * 🔴 THE ROW MUST NOT OUTLIVE ITS MEDIA — so ask the store before writing it.
   *
   * `createImage` is the widest single funnel for `Image` rows — `addPostImage`, the
   * post-with-images handler, model-version and collection paths, comics, cover images,
   * thumbnails all arrive here — and the check belongs at that one funnel rather than at
   * each caller, because a predicate open-coded at N sites is wrong at N-1 of them. It
   * cannot live in the zod schema, because it needs IO.
   *
   * 🔴 IT IS NOT EVERY `Image` ROW, AND THIS COMMENT USED TO CLAIM IT WAS. Five write
   * paths reach the `Image` table without passing through here, so their rows appear in
   * neither the numerator nor the denominator of anything this emits:
   *   1. `article.service.ts` `linkArticleContentImages` (`tx.image.createManyAndReturn`)
   *   2. `createEntityImages`, below in this file (`dbClient.image.createMany`)
   *   3. `updateEntityImages`, below in this file (`dbClient.image.createMany`)
   *   4. `blocks/app-listing-assets.service.ts` (`dbWrite.image.create`)
   *   5. `jobs/daily-challenge-processing.ts` `duplicateImage` — a raw
   *      `INSERT INTO "Image" (…) SELECT … FROM "Image" i WHERE i.id = …` that re-owns an
   *      existing row's columns (`url` first among them) to another user, for the
   *      challenge cover.
   *
   * 🔴 THIS LIST ONCE MISSED (5) UNTIL A ROUND-2 AUDIT FOUND IT, so treat it as a claim that
   * has already been wrong once. The population it asserts over is: every
   * `.image.(create|createMany|createManyAndReturn|upsert)` call and every raw
   * `INSERT INTO "Image"` under `src/`, excluding test files. Re-derive it, do not trust
   * it — and note that (5) is the LOWER-risk shape of the two kinds here: its `url` is
   * copied from a row that already exists rather than freshly minted from a client
   * upload, so it can propagate an existing defective key but cannot create a new one.
   * (1)–(4) all take their `url` from their INPUT rather than from an existing `Image`
   * row, so those are where a brand-new orphan key can enter. That is a claim about the
   * SHAPE of each write, not a ranking — nothing here has measured a per-path rate.
   *
   * 🔴 The article path is the highest-risk of those, because it is fed by the exact hook
   * defect this change describes: the TipTap editor nodes (`TipTap/EdgeMediaNode.tsx`,
   * `libs/tiptap/extensions/CustomImage.tsx`) write the upload's key into article content
   * on a promise that RESOLVES even when the PUT was refused, and that content is then
   * materialised into rows by `linkArticleContentImages` — unprobed.
   *
   * 🔴 EXTENDING THE PROBE TO IT IS A SEPARATE CHANGE, and the reason is structural, not
   * scheduling: `linkArticleContentImages` does its `createManyAndReturn` INSIDE a
   * `dbWrite.$transaction` callback, and this repo has a lint rule
   * (`local-rules/no-io-in-transaction`) whose whole purpose is to keep network IO out of
   * that callback, because it burns the transaction's timeout budget. Adding a HEAD there
   * means restructuring the transaction first.
   *
   * So the honest scope of what follows is: every `Image` row written through
   * `createImage`. Both halves of this change are partial — the client half only reaches
   * sessions that have loaded the new bundle, this half only reaches this funnel — and
   * nothing here establishes which of the two leaves more rows uncovered.
   *
   * 🔴 OBSERVE-ONLY, BY CONSTRUCTION AND NOT BY A FLAG. The verdict is logged and then
   * dropped; nothing below branches on it. Rejecting here would be a new failure mode on
   * a working user-facing path, and the only honest way to size that is to let the
   * `absent` rate accumulate against a real denominator first. Enforcement is a separate
   * change gated on the measurement this emits — which is also why there is no env var to
   * flip: an unused enforcement branch is an untested one.
   *
   * 🔴 COST, AND THE LOOPS THAT MULTIPLY IT. One HEAD per call. Most callers are
   * single-image, but TWO `comics.router.ts` procedures call this once per input item:
   * `bulkCreatePanels` (`panels` capped at 20 by its zod schema) and `addReferenceImages`
   * (`images` capped at 10). Both loops are sequential, so they add up to 20 and up to 10
   * sequential probes respectively.
   *
   * 🔴 Size the DEGRADED case, not the healthy one — and it is now an ACTUAL NUMBER. An
   * earlier version of this comment ended "the absolute number is unbounded until
   * `getB2ImageS3Client` sets a `maxAttempts`", which was true and is the defect this
   * paragraph used to describe: an abort signal bounds each network ATTEMPT, and the SDK's
   * between-attempt sleep is not abort-aware, so a degraded store could add tens of seconds
   * to a 20-item import and blow the request budget — telemetry becoming a new failure mode
   * on a working path.
   *
   * That is closed, and NOT by changing `getB2ImageS3Client`: that factory is shared with
   * the live upload-completion endpoints, which want their retries. The probe was given its
   * own `maxAttempts: 1` client (`getImageUploadProbeBackend`), and
   * `probeCreatedImageMedia` additionally races itself against
   * `CREATED_IMAGE_MEDIA_PROBE_DEADLINE_MS` so the bound holds without trusting the SDK.
   * Worst case is therefore 3s per call: 60s added to a 20-item `bulkCreatePanels` and 30s
   * to a 10-item `addReferenceImages` — bounded, and only while the store is degraded.
   *
   * Both loops are already N sequential IO round-trips per item (a DB write plus an
   * ingestion call), so this remains a proportional addition to an existing sequential-IO
   * path. If those worst cases are judged too large, the lever is the deadline constant or
   * making these two routers probe concurrently — not removing the bound.
   */
  const mediaVerdict = await probeCreatedImageMedia(image.url);
  await assertClientImageUrlsUsable({
    urls: [image.url],
    userId: image.userId,
    site: 'image-create',
  });
  if (clientUrl) {
    await assertClientKeysIssuedToCaller({
      site: 'image-create',
      urls: [image.url],
      userId: image.userId,
      alsoIssuedTo: clientUrl === true ? undefined : clientUrl.alsoIssuedTo,
    });
  }

  /**
   * Logged on EVERY call, whatever the verdict, so the `absent` rate has a denominator:
   * one line per `createImage` call means the denominator is "image creations", which is
   * the population the historical 10-in-a-sample figure was measured against. A log
   * emitted only on the bad verdict counts a numerator against nothing.
   *
   * 🔴 THE POSITIVE CONTROL IS `present`, AND IT IS WHY THIS IS NOT A ONE-FIELD LOG. A
   * probe that can never answer emits zero `absent` verdicts, and "zero absent" is exactly
   * what a clean result looks like. `getImageUploadBackend()` throws without credentials
   * and a rotated key answers 403 — both land on `unknown`, both look clean. Do not read
   * the `absent` count until a NON-ZERO `present` count proves the probe reaches the store
   * at all, and `unknown` is a small share of `present + absent + unknown`.
   *
   * 🔴 BUT A NON-ZERO `present` IS NOT SUFFICIENT ON ITS OWN, AND AN EARLIER VERSION OF
   * THIS COMMENT SAID IT WAS. `present` proves the credential can read an object that
   * EXISTS; it does not prove that a key which does NOT exist comes back as a 404 rather
   * than a 403. `isNotFoundError` in `~/utils/s3-utils` accepts only `NotFound`,
   * `NoSuchKey` and a 404 status, so under a 403-on-missing credential every real defect
   * would land on `unknown` and `absent` would sit at zero — while the `present` control
   * above reads perfectly healthy.
   *
   * That specific hazard was MEASURED rather than reasoned about, on 2026-09-08, by
   * issuing HeadObject against the production image bucket with the production upload
   * credential: a key that does not exist answered `name=NotFound`,
   * `$metadata.httpStatusCode=404` (and a key that does exist returned its
   * `ContentLength`, as the positive control). So `absent` IS reachable and the counter is
   * not structurally pinned at zero.
   *
   * 🔴 That measurement is contingent on the credential it was taken with. A key rotation,
   * a permissions change, or a move to a different bucket can reintroduce the hazard
   * silently — the symptom is `absent` going to zero while `present` stays healthy. If you
   * see that shape, re-take the measurement before concluding the defect is gone.
   *
   * `url` is logged only for a PROBED verdict, where `isProbeableMediaKey` has already
   * accepted the value and it is therefore a 36-character uuid — not a filename and not
   * PII. It is the field that makes an `absent` verdict actionable: settling "real defect
   * or false verdict" means taking a key and HEADing the store by hand, and there is
   * nothing else to look up (`postId` is null on most non-post paths, and `userId` alone
   * selects thousands of rows). `not-applicable` is by definition the arbitrary
   * caller-supplied strings that FAILED that predicate, so those are omitted rather than
   * shipped to a log sink.
   *
   * There is deliberately no image id — the row does not exist yet, which is the whole
   * reason the check sits here.
   *
   * 🔴 NOT AWAITED, AND CONTAINED. Telemetry must never be able to change this call's
   * outcome, nor sit on a user-facing mutation's latency budget.
   *
   * 🔴 THIS LINE IS TEMPORARY, AND HERE IS WHAT ENDS IT. It is unsampled — one line per
   * `createImage` call — which is the only shape that gives the `absent` count a
   * denominator, and also the reason it must not live here indefinitely.
   *
   * CLOSING CONDITION: a merged PR that reads the `present` / `absent` / `unknown` counts
   * for `create-image-media-verify`, quotes those three numbers in its body, and then
   * either (a) adds the enforcement branch this measurement exists to size, or (b) deletes
   * this call outright because the rate does not justify one. Either way that PR removes
   * or samples down this `logToAxiom`.
   *
   * MECHANICAL CHECK THAT IT IS CLOSED: the string `create-image-media-verify` no longer
   * appears in this file. Until then, an unread counter is the failure mode — if you are
   * reading this and no such PR exists, the counts are already in the log; read them.
   */
  void logToAxiom({
    type: 'info',
    name: 'create-image-media-verify',
    message: 'createImage media existence probe',
    verdict: mediaVerdict,
    url: mediaVerdict === 'not-applicable' ? null : image.url,
    userId: image.userId,
    postId: image.postId ?? null,
  });

  // A file's embedded metadata can carry U+0000, and the row would then fail to write.
  image.meta = stripNul(image.meta);
  image.metadata = stripNul(image.metadata);
  const meta = sanitizeProvenance(
    image.meta as Record<string, unknown> | null | undefined,
    verifiedSourceImageIds
  );
  const metadata = withStoredObjectReading(
    stripBlockProvenanceMetadata(image.metadata),
    storedObjectReading
  );
  // A banned owner's new image is stored blocked, like the media the ban already blocked. It is still
  // scanned, so the row is rated if the block is ever lifted; the scan result keeps the block.
  const owner = await dbWrite.user.findUnique({
    where: { id: image.userId },
    select: { bannedAt: true },
  });
  const ownerBanned = !!owner?.bannedAt;
  const result = await dbWrite.image.create({
    data: {
      ...pickClientImageColumns(image),
      userId: image.userId,
      postId: image.postId,
      index: image.index,
      metadata: blockProvenance
        ? { ...metadata, [blockProvenance.key]: blockProvenance.appId }
        : feedbackCapture
        ? { ...metadata, [FEEDBACK_CAPTURE_METADATA_KEY]: feedbackCapture }
        : metadata,
      meta: (meta as Prisma.JsonObject) ?? Prisma.JsonNull,
      hideMeta: hideMeta || undefined,
      generationProcess: meta ? getImageGenerationProcess(meta as ImageMetaProps) : null,
      tools: !!toolIds?.length
        ? { createMany: { data: toolIds.map((toolId) => ({ toolId })) } }
        : undefined,
      techniques: !!techniqueIds?.length
        ? { createMany: { data: techniqueIds.map((techniqueId) => ({ techniqueId })) } }
        : undefined,
      ingestion: ownerBanned
        ? ImageIngestionStatus.Blocked
        : skipIngestion
        ? ImageIngestionStatus.PendingManualAssignment
        : undefined,
      blockedFor: ownerBanned ? BlockedReason.Moderated : undefined,
      nsfwLevel: ownerBanned ? NsfwLevel.Blocked : undefined,
    },
    select: { id: true },
  });

  // The upload page reads these in the browser; API and script uploads arrive without them, and
  // the grid then renders the video as a cropped square. Not awaited: an ffprobe round-trip
  // must not sit on the create request.
  if (image.type === MediaType.video && (!image.width || !image.height)) {
    void fillVideoDimensions({ id: result.id, url: image.url }).catch(() => null);
  }
  if (image.type === MediaType.image && (!image.width || !image.height)) {
    void limitCreateTimeProbes(() => fillImageDimensions({ id: result.id, url: image.url })).catch(
      (e) =>
        logToAxiom({
          type: 'error',
          name: 'image-dimensions-fill',
          message: (e as Error).message,
          imageId: result.id,
        })
    );
  }

  if (!skipIngestion) {
    await upsertImageFlag({ imageId: result.id, prompt: image.meta?.prompt });
    await ingestImage({
      image: {
        id: result.id,
        url: image.url,
        type: image.type,
        height: image.height,
        width: image.width,
        prompt: image?.meta?.prompt,
      },
      userId: image.userId,
    });
  }

  // No count refresh here: a new image is Pending and unpublished, so it cannot
  // satisfy the count predicate yet, and caching that zero pins it for the TTL.
  // The count is updated on the transitions that make an image countable —
  // publish and scan completion.

  return result;
}

/**
 * Probes a stored video and writes its width/height (and duration, unless one is recorded) onto
 * the row. Returns the dimensions written, or null when the probe had no answer or the row
 * already had dimensions.
 */
export async function fillVideoDimensions({ id, url }: { id: number; url: string }) {
  const dimensions = await probeVideoDimensions(url);
  if (!dimensions) return null;
  const written = await writeMissingDimensions({ id, ...dimensions });
  return written ? dimensions : null;
}

/**
 * Reads a stored image and writes its width/height onto a row missing them, plus blurhash and
 * MIME type where the row has none (existing ones are kept). Returns what was read, or null when
 * the url is not an upload key, the image could not be read, or the row already had dimensions.
 * `reindex: false` leaves the cache bust and search update to a batching caller.
 */
export async function fillImageDimensions({
  id,
  url,
  reindex = true,
}: {
  id: number;
  url: string;
  reindex?: boolean;
}) {
  const dimensions = await probeImageDimensions(url);
  if (!dimensions) return null;
  const written = await writeMissingDimensions({ id, ...dimensions, reindex });
  return written ? dimensions : null;
}

/**
 * The one write for a row still missing width/height. A null `hash`, `mimeType` or `duration`
 * leaves the row's value as it is, and a recorded duration is never replaced.
 */
async function writeMissingDimensions({
  id,
  width,
  height,
  hash = null,
  mimeType = null,
  duration = null,
  reindex = true,
}: {
  id: number;
  width: number;
  height: number;
  hash?: string | null;
  mimeType?: string | null;
  duration?: number | null;
  reindex?: boolean;
}) {
  const written = await dbWrite.$executeRaw`
    UPDATE "Image"
    SET
      width = ${width},
      height = ${height},
      hash = COALESCE(hash, ${hash}),
      "mimeType" = COALESCE("mimeType", ${mimeType}),
      metadata = COALESCE(metadata, '{}'::jsonb)
        || jsonb_build_object('width', ${width}::int, 'height', ${height}::int)
        || CASE
             WHEN metadata ? 'duration' OR ${duration}::float8 IS NULL THEN '{}'::jsonb
             ELSE jsonb_build_object('duration', ${duration}::float8)
           END
    WHERE id = ${id} AND (width IS NULL OR height IS NULL)
  `;
  if (written && reindex) {
    await imageMetadataCache.bust(id);
    await queueImageSearchIndexUpdate({ ids: [id], action: SearchIndexUpdateQueueAction.Update });
  }
  return written > 0;
}

const uncheckedUrls = (images: { url: string }[], checked: string[] = []) =>
  images.map((i) => i.url).filter((url) => !checked.includes(url));

/**
 * Checks the upload keys of the images an entity write will create, so the lookups run before
 * the caller opens its transaction. Pass the result to `createEntityImages` or
 * `updateEntityImages` as `keysCheckedFor`.
 */
export async function checkEntityImageKeys({
  images,
  userId,
}: {
  images?: ImageReferenceInput[] | null;
  userId: number;
}) {
  const urls = (images ?? []).filter((i) => !i.id).map((i) => i.url);
  await assertClientKeysIssuedToCaller({ urls, userId, site: 'entity-images' });
  return urls;
}

/** Entity writes insert rows without `createImage`, so they refuse songs themselves. */
function assertNoAudio(images: ImageReferenceInput[]) {
  if (images.some((i) => i.type === MediaType.audio))
    throw throwAuthorizationError(SONGS_UNAVAILABLE_MESSAGE);
}

export const createEntityImages = async ({
  tx,
  entityId,
  entityType,
  images,
  userId,
  keysCheckedFor,
}: {
  tx?: Prisma.TransactionClient;
  entityId?: number;
  entityType?: string;
  images: ImageReferenceInput[];
  userId: number;
  /** Urls already passed through `assertClientKeysIssuedToCaller` for `userId`. */
  keysCheckedFor?: string[];
}) => {
  const dbClient = tx ?? dbWrite;

  if (images.length === 0) {
    return [];
  }

  // Every entry is inserted (an `id` is dropped by pickClientImageColumns), so none may be a song.
  assertNoAudio(images);
  await assertClientImageUrlsUsable({
    urls: images.map((i) => i.url),
    userId,
    db: dbClient,
    site: 'entity-images',
  });
  await assertClientKeysIssuedToCaller({
    site: 'entity-images',
    urls: uncheckedUrls(images, keysCheckedFor),
    userId,
    db: dbClient,
  });
  await dbClient.image.createMany({
    data: images.map((image) => ({
      ...pickClientImageColumns(image),
      // Same strip as `createImage`: nothing that reaches an Image row keeps a
      // provenance claim it didn't prove. These rows have no post, so they can't
      // reach a remix gallery today — but the invariant is "no unproven claim on
      // any row", not "on the rows that currently matter".
      meta:
        (sanitizeProvenance(image?.meta as Record<string, unknown> | null | undefined) as
          | Prisma.JsonObject
          | undefined) ?? Prisma.JsonNull,
      metadata: stripBlockProvenanceMetadata(image.metadata),
      userId,
      resources: undefined,
    })),
  });

  const imageRecords = await dbClient.image.findMany({
    select: { id: true, url: true, type: true, width: true, height: true },
    where: {
      url: { in: images.map((i) => i.url) },
      ingestion: ImageIngestionStatus.Pending,
      userId,
    },
  });

  const shouldAddImageResources = !!entityType && ['Bounty', 'BountyEntry'].includes(entityType);
  const batches = chunk(imageRecords, 50);
  for (const batch of batches) {
    if (shouldAddImageResources) {
      const tasks = batch.map((image) => () => createImageResources({ imageId: image.id, tx }));
      await limitConcurrency(tasks, 10);
    }
  }

  if (entityType && entityId) {
    await dbClient.imageConnection.createMany({
      data: imageRecords.map((image) => ({
        imageId: image.id,
        entityId,
        entityType,
      })),
    });
  }

  return imageRecords;
};

type GetEntityImageRaw = {
  id: number;
  name: string;
  url: string;
  nsfwLevel: NsfwLevel;
  width: number;
  height: number;
  hash: string;
  hideMeta: boolean;
  hasMeta: boolean;
  hasPositivePrompt: boolean;
  createdAt: Date;
  mimeType: string;
  scannedAt: Date;
  needsReview: string | null;
  userId: number;
  index: number;
  postId: number | null;
  type: MediaType;
  metadata: MixedObject | null;
  entityId: number;
  entityType: string;
  poi?: boolean;
  minor?: boolean;
};

const isCosmeticEntity = (value: string): value is CosmeticEntity =>
  (Object.values(CosmeticEntity) as string[]).includes(value);

export type CoverImageViewer = { id?: number; isModerator?: boolean | null } | null | undefined;

export const getEntityCoverImage = async ({
  entities,
  include,
  viewer,
  eventDecorationViewer,
  seesReportListed = false,
  music = false,
}: GetEntitiesCoverImage & {
  include?: ['tags'];
  // Covers follow the parent entity's visibility for this viewer; undefined is signed out.
  viewer: CoverImageViewer;
  /** The viewer may see songs (`canSeeSongs`); otherwise no song but their own is a cover. */
  music?: boolean;
  // Bounty, entry and article covers follow the bounty search index's exclusions (their uploader
  // keeps theirs) unless this is set.
  seesReportListed?: boolean;
  // Who sees event decorations before launch (see getEventDecorationsForEntity). Pass one only
  // where the result is never cached for someone else.
  eventDecorationViewer?: EventViewer;
}) => {
  if (entities.length === 0) {
    return [];
  }

  const viewerId = viewer?.id ?? null;
  // Owner matches are gated on this rather than on viewerId, so a placeholder id can never make a
  // signed-out viewer the owner of a model held by a system account (userId -1).
  const signedIn = typeof viewer?.id === 'number' && viewer.id > 0;
  const isModerator = !!viewer?.isModerator;
  const imageVisible = Prisma.join(
    imageVisibilityConditions({
      userId: signedIn ? viewerId ?? undefined : undefined,
      isModerator,
      music,
      seesReportListed,
      ownerSeesReportListed: true,
    }),
    ' AND '
  );
  // The IMAGES branch has this through imageVisible; the others pick a cover among many images, so
  // they apply it before DISTINCT ON and fall back to the next image.
  const imageNotFlagged = Prisma.sql`(
    i."acceptableMinor" = FALSE OR (${signedIn}::boolean AND i."userId" = ${viewerId}) OR ${isModerator}::boolean
  ) AND ${minorMatureImageVisibleSql({
    userId: signedIn ? viewerId ?? undefined : undefined,
    isModerator,
  })} AND ${
    (!isModerator &&
      songsHiddenSql({ music, ownerId: signedIn ? viewerId ?? undefined : undefined })) ||
    Prisma.sql`TRUE`
  }`;

  // An unrated image is never a cover for anyone but moderators, owner included.
  const coverRated = Prisma.sql`(i."nsfwLevel" NOT IN (0, ${NsfwLevel.Blocked}) OR ${isModerator}::boolean)`;

  // A minor or SFW-only model's image above its gallery level is its owner's and moderators'
  // alone. Placed before DISTINCT ON, so a held first image falls back to the next one.
  const withinHeldGallery = heldGalleryImageSql({
    exempt: Prisma.sql`(${signedIn}::boolean AND m."userId" = ${viewerId}) OR ${isModerator}::boolean`,
  });

  // A report-listed image is its uploader's and `seesReportListed` viewers' alone: on the IMAGES
  // branch through imageVisible, and on every branch that can pick a bounty, entry or article cover.
  const reportListedVisible = reportListedImageSql({
    userId: signedIn ? viewerId ?? undefined : undefined,
    seesReportListed,
    ownerSeesReportListed: true,
  });
  // A blocked cover is moderators' alone, plus its owner's where `ownerMediaAllowedSql` allows the
  // media; a ToS-violating one is its owner's and moderators'.
  const coverNotBlocked = Prisma.join(
    [
      Prisma.sql`(i."tosViolation" IS NOT TRUE OR (${signedIn}::boolean AND i."userId" = ${viewerId}) OR ${isModerator}::boolean)`,
      ...imageBlockedForConditions({
        userId: signedIn ? viewerId ?? undefined : undefined,
        isModerator,
      }),
    ],
    ' AND '
  );

  // A mature image on a restricted base model is its uploader's alone.
  const baseModelAllowed = imageNotRestrictedSql({ viewerId: signedIn ? viewerId : null });

  const modelNotWithheld = modelNotWithheldSql({
    mode: Prisma.raw('m.mode'),
    ownerId: Prisma.raw('m."userId"'),
    signedIn,
    viewerId,
    isModerator,
  });

  // Returns 1 cover image for:
  // Models, Images, Bounties, BountyEntries, Article and Post.
  const imagesRaw = await dbRead.$queryRaw<GetEntityImageRaw[]>`
    WITH entities AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(entities)}::jsonb) AS v(
        "entityId" INTEGER,
        "entityType" VARCHAR
      )
    )
    SELECT
      i.id,
      i.name,
      i.url,
      i."nsfwLevel",
      i.width,
      i.height,
      i.hash,
      i."hideMeta",
      (
        CASE
          WHEN i.meta IS NULL OR jsonb_typeof(i.meta) = 'null' OR i."hideMeta" THEN FALSE
          ELSE TRUE
        END
      ) AS "hasMeta",
      (
        CASE
          WHEN i.meta IS NOT NULL AND jsonb_typeof(i.meta) != 'null' AND NOT i."hideMeta"
            AND i.meta->>'prompt' IS NOT NULL
          THEN TRUE
          ELSE FALSE
        END
      ) AS "hasPositivePrompt",
      i."createdAt",
      i."mimeType",
      i.type,
      i.metadata,
      i."scannedAt",
      i."needsReview",
      i."userId",
      i."index",
      i."postId",
      t."entityId",
      t."entityType",
      i."poi",
      i."minor"
    FROM (
      -- NOTE: Adding "order1/2/3" looks a bit hacky, but it avoids using partitions and makes it far more performant.
      -- It might may look weird, but it has 0 practical effect other than better performance.
       SELECT
         *
        FROM
        (
          -- MODEL
          SELECT DISTINCT ON (e."entityId")
            e."entityId",
            e."entityType",
            i.id as "imageId",
            mv.index "order1",
            p.id "order2",
            i.index "order3",
            0 "coverRank"
          FROM entities e
          JOIN "Model" m ON e."entityId" = m.id
          JOIN "ModelVersion" mv ON m.id = mv."modelId"
          JOIN "Post" p ON mv.id = p."modelVersionId" AND p."userId" = m."userId"
          JOIN "Image" i ON p.id = i."postId"
          WHERE e."entityType" = 'Model'
          AND ${modelNotWithheld}
          AND ${withinHeldGallery}
          -- The version and post rules sit before DISTINCT ON so a hidden first version or post
          -- falls back to the next visible one rather than leaving the model without a cover.
          AND (
            (
              m.status = 'Published' AND m.availability <> 'Private'
              AND mv.status = 'Published' AND mv.availability <> 'Private'
              AND (mv."publishedAt" IS NULL OR mv."publishedAt" <= now())
              AND p."publishedAt" < now() AND p.availability <> 'Private'
            )
            OR (${signedIn}::boolean AND m."userId" = ${viewerId}) OR ${isModerator}::boolean
          )
          AND i."ingestion" = 'Scanned'
          AND i."needsReview" IS NULL
          AND ${imageNotFlagged}
          AND ${coverRated}
          AND ${coverNotBlocked}
          AND ${baseModelAllowed}
          ORDER BY e."entityId", mv.index,  p.id, i.index, i.id
        ) t

        UNION

        -- MODEL VERSION
        SELECT * FROM (
          SELECT DISTINCT ON (e."entityId")
            e."entityId",
            e."entityType",
            i.id as "imageId",
            mv.index "order1",
            p.id "order2",
            i.index "order3",
            0 "coverRank"
          FROM entities e
          JOIN "ModelVersion" mv ON e."entityId" = mv."id"
          JOIN "Model" m ON m.id = mv."modelId"
          -- The owner's posts only, as getImagesForModelVersion picks a version's images.
          JOIN "Post" p ON mv.id = p."modelVersionId" AND (p."userId" = m."userId" OR m."userId" = -1)
          JOIN "Image" i ON p.id = i."postId"
          WHERE e."entityType" = 'ModelVersion'
          AND ${modelNotWithheld}
          AND ${withinHeldGallery}
          -- canViewModelVersionStatus plus the private-version rule; access grantees are not resolved here.
          AND (
            (
              m.status = 'Published' AND mv.status = 'Published'
              AND (mv."publishedAt" IS NULL OR mv."publishedAt" <= now())
              AND m.availability <> 'Private' AND mv.availability <> 'Private'
              AND p."publishedAt" < now() AND p.availability <> 'Private'
            )
            OR (${signedIn}::boolean AND m."userId" = ${viewerId}) OR ${isModerator}::boolean
          )
          AND i."ingestion" = 'Scanned'
          AND i."needsReview" IS NULL
          AND ${imageNotFlagged}
          AND ${coverRated}
          AND ${coverNotBlocked}
          AND ${baseModelAllowed}
          ORDER BY e."entityId", mv.index,  p.id, i.index, i.id
        ) t

        UNION
        -- IMAGES
        SELECT
            e."entityId",
            e."entityType",
            e."entityId" AS "imageId",
            0 "order1",
            0 "order2",
            0 "order3",
            0 "coverRank"
        FROM entities e
        JOIN "Image" i ON i.id = e."entityId"
        LEFT JOIN "Post" p ON p.id = i."postId"
        LEFT JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
        LEFT JOIN "Model" m ON m.id = mv."modelId"
        WHERE e."entityType" = 'Image'
          AND ${imageVisible}
          AND ${coverRated}
          AND ${coverNotBlocked}
          AND ${modelNotWithheld}
          AND ${withinHeldGallery}
          AND ${baseModelAllowed}

        UNION
        -- ARTICLES
        SELECT * FROM (
          SELECT DISTINCT ON (e."entityId")
              e."entityId",
              e."entityType",
              i.id AS "imageId",
              0 "order1",
	          0 "order2",
	          0 "order3",
	          0 "coverRank"
          FROM entities e
          JOIN "Article" a ON a.id = e."entityId"
          JOIN "Image" i ON i.id = COALESCE(a."coverId", a."bannerId")
          LEFT JOIN "Post" p ON p.id = i."postId"
          LEFT JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
          LEFT JOIN "Model" m ON m.id = mv."modelId"
          WHERE e."entityType" = 'Article'
              AND ${modelNotWithheld}
              AND ${withinHeldGallery}
              AND ${baseModelAllowed}
              AND ${coverNotBlocked}
              AND ${reportListedVisible}
          AND (
            (a.status = 'Published' AND a."publishedAt" IS NOT NULL AND a.ingestion = 'Scanned'
              AND a.availability != 'Private')
            OR (${signedIn}::boolean AND a."userId" = ${viewerId}) OR ${isModerator}::boolean
          )
              AND i."ingestion" = 'Scanned'
              AND i."needsReview" IS NULL
              AND ${imageNotFlagged}
              AND ${coverRated}
        ) t

        UNION
        -- POSTS
        SELECT * FROM  (
          SELECT DISTINCT ON(e."entityId")
              e."entityId",
              e."entityType",
              i.id AS "imageId",
              i."postId" "order1",
	          i.index "order2",
	          0 "order3",
	          0 "coverRank"
          FROM entities e
          JOIN "Post" p ON p.id = e."entityId"
          LEFT JOIN "ModelVersion" mv ON p."modelVersionId" = mv.id
          LEFT JOIN "Model" m ON m.id = mv."modelId"
          JOIN "Image" i ON i."postId" = p.id
          WHERE e."entityType" = 'Post'
            AND ${modelNotWithheld}
            AND ${withinHeldGallery}
            AND (
              (p."publishedAt" < now() AND p.availability <> 'Private')
              OR (${signedIn}::boolean AND p."userId" = ${viewerId}) OR ${isModerator}::boolean
            )
            AND i."ingestion" = 'Scanned'
            AND i."needsReview" IS NULL
            AND ${imageNotFlagged}
            AND ${coverRated}
            AND ${coverNotBlocked}
            AND ${baseModelAllowed}
          ORDER BY e."entityId", i."postId", i.index, i.id
        ) t

        UNION
        -- CONNECTIONS
        SELECT * FROM (
          -- There is one "ImageConnection" row per linked image, so this branch --
          -- alone among the six -- can emit many rows per entity (fan-out p50 1,
          -- p99 11, max 525). DISTINCT ON collapses it to the single row the JS
          -- join below would have consumed anyway, which is what keeps the size of
          -- this result set proportional to the number of entities requested.
          --
          -- The eligibility predicate belongs HERE rather than in the outer WHERE.
          -- DISTINCT ON picks its row before any later filter runs, so collapsing
          -- first and filtering afterwards could settle on an unscanned image and
          -- leave the entity with no cover at all, even though a sibling connection
          -- was eligible the whole time.
          --
          -- Both key columns are required. Every other branch pins a single
          -- "entityType", so "entityId" alone identifies a row there; this branch
          -- joins on the pair, so one id can legitimately recur across types.
          --
          -- "ImageConnection" carries no ordering column of its own -- no index, no
          -- timestamp -- so nothing on the link records which image the author meant
          -- to come first. The tiebreak is the image id, chosen for the properties
          -- that can actually be guaranteed: it is a primary key, so the order is
          -- total, never null, and leaves no residual tie for the planner to settle
          -- arbitrarily. It is deliberately NOT claimed to be a first-attached rule.
          -- "updateEntityImages" links already-existing images -- with arbitrary older
          -- ids -- ahead of the ones it creates in the same call, so attaching an older
          -- image on a later edit lowers the minimum and promotes that image to cover.
          -- What the tiebreak buys is a stable, deterministic choice, not a
          -- semantically-first one.
          SELECT DISTINCT ON (e."entityId", e."entityType")
              e."entityId",
              e."entityType",
              i.id AS "imageId",
              0 "order1",
              0 "order2",
              0 "order3",
              1 "coverRank"
          FROM entities e
          JOIN "ImageConnection" ic ON ic."entityId" = e."entityId" AND ic."entityType" = e."entityType"
          JOIN "Image" i ON i.id = ic."imageId"
          LEFT JOIN "BountyEntry" be ON e."entityType" = 'BountyEntry' AND be.id = e."entityId"
          LEFT JOIN "Bounty" b ON b.id = CASE e."entityType"
            WHEN 'Bounty' THEN e."entityId"
            WHEN 'BountyEntry' THEN be."bountyId"
          END
          LEFT JOIN "Article" a ON e."entityType" = 'Article' AND a.id = e."entityId"
          -- A linked image can sit on another model's post.
          LEFT JOIN "Post" p ON p.id = i."postId"
          LEFT JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
          LEFT JOIN "Model" m ON m.id = mv."modelId"
          WHERE i."ingestion" = 'Scanned'
            AND i."needsReview" IS NULL
            AND ${imageNotFlagged}
            AND ${coverRated}
            AND ${withinHeldGallery}
            AND ${baseModelAllowed}
            AND ${coverNotBlocked}
            -- An allowlist: a connection type without a visibility rule here serves no cover.
            AND e."entityType" IN ('Bounty', 'BountyEntry', 'Article')
            AND ${reportListedVisible}
            AND (
              ${isModerator}::boolean
              -- canViewBounty
              OR (
                e."entityType" IN ('Bounty', 'BountyEntry')
                AND (b.availability <> 'Private' OR (${signedIn}::boolean AND b."userId" = ${viewerId}))
              )
              -- An article's content images, under the same rule as the ARTICLES branch.
              OR (
                e."entityType" = 'Article'
                AND (
                  (a.status = 'Published' AND a."publishedAt" IS NOT NULL AND a.ingestion = 'Scanned'
                    AND a.availability != 'Private')
                  OR (${signedIn}::boolean AND a."userId" = ${viewerId})
                )
              )
            )
          ORDER BY e."entityId", e."entityType", i.id
        ) t
    ) t
    JOIN "Image" i ON i.id = t."imageId"
    WHERE i."ingestion" = 'Scanned' AND i."needsReview" IS NULL
    -- An Article draws a row from its own branch (the cover) and one from CONNECTIONS (a
    -- content image). A UNION has no order of its own, so without this the lower image id
    -- came first and a content image could replace the cover. The connection is a fallback.
    ORDER BY t."coverRank"`;

  // Index once instead of scanning `imagesRaw` per entity. `set` is guarded so the
  // first row for a key wins: rows arrive ordered by "coverRank", so an entity's own
  // cover beats a connected image.
  const imagesByEntity = new Map<string, GetEntityImageRaw>();
  for (const image of imagesRaw) {
    const key = `${image.entityId}:${image.entityType}`;
    if (!imagesByEntity.has(key)) imagesByEntity.set(key, image);
  }

  const images = entities
    .map((e) => imagesByEntity.get(`${e.entityId}:${e.entityType}`) ?? null)
    .filter(isDefined);

  let tagsVar: (VotableTagModel & { imageId: number })[] | undefined = [];
  if (include && include.includes('tags')) {
    const imageIds = images.map((i) => i.id);
    tagsVar = await getImageTagsForImages(imageIds);
  }

  const imageIds = images.map((i) => i.id);
  // The hat is the covered entity's own, as on that entity's feed card: a Model wears the
  // Model's hat, not whatever its cover image wears. An Image entity is its own cover.
  const decoratedIds = new Map<CosmeticEntity, number[]>();
  for (const { entityType, entityId } of images) {
    if (!isCosmeticEntity(entityType)) continue;
    decoratedIds.set(entityType, [...(decoratedIds.get(entityType) ?? []), entityId]);
  }
  const [cosmetics, eventDecorations] = await Promise.all([
    getCosmeticsForEntity({ ids: imageIds, entity: 'Image' }),
    Promise.all(
      [...decoratedIds].map(async ([entity, ids]) => ({
        entity,
        decorations: await getEventDecorationsForEntity({
          ids,
          entity,
          viewer: eventDecorationViewer,
        }),
      }))
    ),
  ]);
  const eventDecorationOf = (entityType: string, entityId: number) =>
    eventDecorations.find((x) => x.entity === entityType)?.decorations[entityId] ?? null;

  return attachTagsToImages(images, tagsVar).map((i) => ({
    ...imageForViewer(i, viewer?.isModerator === true),
    cosmetic: cosmetics[i.id],
    eventDecoration: eventDecorationOf(i.entityType, i.entityId),
  }));
};

export const updateEntityImages = async ({
  tx,
  entityId,
  entityType,
  images,
  userId,
  keysCheckedFor,
  shownImageIds,
  maxLinked,
}: {
  tx?: Prisma.TransactionClient;
  entityId: number;
  entityType: string;
  images: ImageReferenceInput[];
  userId: number;
  /** Urls already passed through `assertClientKeysIssuedToCaller` for `userId`. */
  keysCheckedFor?: string[];
  /**
   * The linked images the edit form was shown. Only these can be removed by leaving them out of
   * `images`: a capped read hides some links, and ratings can change between the read and the
   * save. Without it, an edit that leaves out any linked image (hidden ones included) is refused
   * and nothing is removed; `'all'` replaces the set, for a caller that read none.
   */
  shownImageIds?: number[] | 'all';
  /** The most images the entity may have linked after the save, hidden ones included. */
  maxLinked?: number;
}) => {
  const dbClient = tx ?? dbWrite;
  // An entry with an `id` is linked, not inserted.
  assertNoAudio(images.filter((i) => !i.id));
  const connections = await dbClient.imageConnection.findMany({
    select: { imageId: true },
    where: {
      entityId,
      entityType,
    },
  });

  const keptIds = new Set(images.map((i) => i.id).filter(isDefined));
  if (shownImageIds === undefined && connections.some((c) => !keptIds.has(c.imageId)))
    throw throwBadRequestError(
      'Reload the page and save again: this editor did not say which images it showed'
    );
  const shown = new Set(
    shownImageIds === 'all' ? connections.map((c) => c.imageId) : shownImageIds
  );
  const removedIds = connections
    .map((c) => c.imageId)
    .filter((id) => shown.has(id) && !keptIds.has(id));

  const newImages = images.filter((x) => !x.id);
  const newLinkedImages = images.filter(
    (x) => !!x.id && !connections.find((c) => c.imageId === x.id)
  );

  const linkIds = newLinkedImages.map((i) => i.id).filter(isDefined);
  if (linkIds.length > 0) {
    const owned = await dbClient.image.count({ where: { id: { in: linkIds }, userId } });
    if (owned !== new Set(linkIds).size) throw throwAuthorizationError();
    await assertNotDealFileImages(linkIds, 'used here');
  }

  // Counted before any write: links the form was not shown count too.
  const linkedAfter =
    connections.length - removedIds.length + new Set(linkIds).size + newImages.length;
  if (linkedAfter === 0) throw throwBadRequestError('At least one example image must be uploaded');
  // Only a save that grows the set is held to it: an entry already past it can still be edited.
  if (maxLinked !== undefined && linkedAfter > maxLinked && linkedAfter > connections.length)
    throw throwBadRequestError(`At most ${maxLinked} images can be linked`);

  if (removedIds.length > 0)
    await dbClient.imageConnection.deleteMany({
      where: { entityId, entityType, imageId: { in: removedIds } },
    });

  const links = [...linkIds];
  let imageRecords: {
    id: number;
    url: string;
    type: MediaType;
    width: number | null;
    height: number | null;
  }[] = [];

  if (newImages.length > 0) {
    await assertClientImageUrlsUsable({
      urls: newImages.map((i) => i.url),
      userId,
      db: dbClient,
      site: 'entity-images',
    });
    await assertClientKeysIssuedToCaller({
      site: 'entity-images',
      urls: uncheckedUrls(newImages, keysCheckedFor),
      userId,
      db: dbClient,
    });
    await dbClient.image.createMany({
      data: newImages.map((image) => ({
        ...pickClientImageColumns(image),
        meta:
          (sanitizeProvenance(image?.meta as Record<string, unknown> | null | undefined) as
            | Prisma.JsonObject
            | undefined) ?? Prisma.JsonNull,
        metadata: stripBlockProvenanceMetadata(image.metadata),
        userId,
        resources: undefined,
      })),
    });

    imageRecords = await dbClient.image.findMany({
      select: { id: true, url: true, type: true, width: true, height: true },
      where: {
        url: { in: newImages.map((i) => i.url) },
        ingestion: ImageIngestionStatus.Pending,
        userId,
      },
    });

    links.push(...imageRecords.map((i) => i.id));

    // Process the new images just in case:
    const shouldAddImageResources = !!entityType && ['Bounty', 'BountyEntry'].includes(entityType);
    const batches = chunk(imageRecords, 50);
    for (const batch of batches) {
      if (shouldAddImageResources) {
        await Promise.all(batch.map((image) => createImageResources({ imageId: image.id, tx })));
      }
    }
  }

  if (links.length > 0) {
    // Create any new files.
    await dbClient.imageConnection.createMany({
      data: links.filter(isDefined).map((id) => ({
        imageId: id,
        entityId,
        entityType,
      })),
    });
  }

  return imageRecords;
};

export async function get404Images() {
  const imagesRaw = await dbRead.$queryRaw<{ url: string; username: string }[]>`
    SELECT
      u.username,
      i.url
    FROM "CollectionItem" ci
    JOIN "Image" i ON i.id = ci."imageId"
    LEFT JOIN "Post" p ON p.id = i."postId"
    JOIN "User" u ON u.id = i."userId" AND username IS NOT NULL
      AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL
    JOIN "Collection" c ON c.id = ci."collectionId"
    WHERE c."userId" = -1
      AND c.name = '404 Contest'
      AND i."ingestion" = 'Scanned'
      AND (i."nsfwLevel" & ${sfwBrowsingLevelsFlag}) != 0
      AND ${Prisma.join(imageVisibilityConditions({}), ' AND ')}
      AND i."tosViolation" = FALSE
      AND ci.status = 'ACCEPTED';
  `;

  // The alt text names the entry, not its prompt: the answer is edge-cached for every caller, and
  // `generationDataRequiresLogin` withholds generation data from a signed-out viewer.
  const images = Object.values(imagesRaw).map(({ username, url }) => [
    username,
    url,
    `404 Contest entry by ${username}`,
  ]);

  return images;
}

type NameReference = {
  imageId: number;
  tagId: number;
  name: string;
};

// async function removeNameReference(imageIds: number[]) {
//   const tasks = chunk(imageIds, 500).map((imageIds) => async () => {
//     // Get images to de-reference
//     const [targets, prompts] = await Promise.all([
//       dbRead.$queryRaw<NameReference[]>`
//         SELECT
//           toi."imageId",
//           t.id as "tagId",
//           t.name
//         FROM "TagsOnImageNew" toi
//         JOIN "TagsOnTags" tot ON tot."toTagId" = toi."tagId"
//         JOIN "Tag" t ON t.id = tot."toTagId"
//         JOIN "Tag" f ON f.id = tot."fromTagId" AND f.name = 'real person'
//         WHERE toi."imageId" IN (${Prisma.join(imageIds)});
//       `,
//       // Update prompts
//       dbRead.$queryRaw<{ imageId: number; prompt: string }[]>`
//         SELECT
//           i.id as "imageId",
//           meta->>'prompt' as prompt
//         FROM "Image" i
//         WHERE id IN (${Prisma.join(imageIds)});
//       `,
//     ]);

//     // Update prompts
//     for (const x of prompts) {
//       const { name } = targets.find((target) => target.imageId === x.imageId) ?? {};
//       if (!name) continue;

//       x.prompt = promptWordReplace(x.prompt, name, 'person');
//     }

//     const promptsJson = JSON.stringify(prompts);
//     await dbWrite.$executeRaw`
//       WITH updates AS (
//         SELECT
//           CAST(t->>'imageId' as int) as id,
//           t->>'prompt' as prompt
//         FROM json_array_elements(${promptsJson}::json) t
//       )
//       UPDATE "Image" i
//         SET meta = jsonb_set(meta, '{prompt}', to_jsonb(t.prompt)),
//           "needsReview" = null,
//           poi = false,
//           ingestion = 'Scanned'::"ImageIngestionStatus",
//           "blockedFor" = null
//       FROM updates t
//       WHERE t.id = i.id;
//     `;

//     await upsertTagsOnImageNew(
//       targets.map(({ tagId, imageId }) => ({ tagId, imageId, disabled: true, needsReview: false }))
//     );
//   });

//   await limitConcurrency(tasks, 3);
// }

export async function reportCsamImages({
  imageIds,
  user,
  ip,
}: ReportCsamImagesInput & {
  user: SessionUser;
  ip?: string;
}) {
  if (!user.isModerator) throw throwAuthorizationError();
  // An appeal that starts after the flag is refused by createEntityAppeal; one already Pending stays
  // Pending, and no approval of it restores the image while the flag is on.
  await dbWrite.$transaction((tx) => flagImagesForCsamReview(tx, imageIds));
  // First: it never throws, and the picture refresh after it can.
  await evictHomeBlocksForImages({ imageIds });
  await refreshProfilePicturesForImages(imageIds);
  const images = await dbRead.image.findMany({
    where: { id: { in: imageIds } },
    select: { userId: true, reports: { select: { reportId: true } } },
  });
  // Every owner in the batch is being reported, so none is rewarded for any report in it. Every
  // report on these images moves, whatever its status, on purpose.
  const owners = [...new Set(images.map((image) => image.userId))];
  await bulkSetReportStatus({
    ids: images.flatMap((image) => image.reports.map((report) => report.reportId)),
    status: ReportStatus.Actioned,
    userId: user.id,
    ip,
    noRewardFor: () => owners,
    rewardRemovedReporters: false,
  });
}

async function afterImageNsfwLevelSet({
  id,
  postId,
  userId,
  status,
  activity,
  skipActivity = false,
  moderatorRated = false,
}: {
  id: number;
  postId: number | null;
  userId: number;
  status?: UpdateImageNsfwLevelOutput['status'];
  activity: ImageModActivity['activity'];
  /** The write logged its own activity row in the same statement (`writeKnightsLevel`). */
  skipActivity?: boolean;
  /** A moderator's own rating, not a Knights vote: a song follows its cover down as well as up. */
  moderatorRated?: boolean;
}) {
  // Ahead of the cache work: a caller that sees the level landed does not retry when that throws.
  if (status) {
    await dbWrite.imageRatingRequest.updateMany({
      where: { imageId: id, status: 'Pending' },
      data: { status },
    });
  }
  await Promise.all([
    imageMetadataCache.refresh(id),
    refreshThumbnailCache(id),
    refreshProfilePicturesForImages([id]),
    // The version showcase is cached for a day and filtered by level when it is built.
    postId ? bustCachesForPosts(postId) : undefined,
  ]);
  await queueDocumentsForImageMinorChanges({ levelImageIds: [id] });
  await updateModel3DNsfwLevelForThumbnailImage({ imageId: id, postId });
  // A song's own cover is a postless image, and its level counts toward the song's.
  if (postId == null) await rerateSongOfRatedCover(id, { lower: moderatorRated });
  if (!skipActivity)
    await trackModActivity(userId, { entityType: 'image', entityId: id, activity });
}

type KnightsLevelWrite =
  | { written: true; postId: number | null; lifted: boolean; rehidden: boolean }
  | {
      written: false;
      reason: 'missing' | 'blocked' | 'locked' | 'held';
      currentLevel: number | null;
    };

/** Thrown for a lift while the Knights sources are off or unreadable, never answered `held`: the Knights app retries it. */
const KNIGHTS_LIFT_PAUSED = 'Knights lifts are paused: the Knights sources are off or unreadable.';

/**
 * Every Knights consensus level write, refused in the statement itself (0 rows) for a block marker
 * (unless re-blocking), a song, a moderator's lock, or a loosening of a withheld image. The reason
 * lands with the lock, so no moderator rating can fall between them.
 *
 * A write that would unhide an image its base model's mature restriction hides (`isLift`) must also
 * come from `itemId`'s settled consensus on this image, on a Scanned image with no content hold (`servableImageContent`), with no
 * player blocking it for minors, while the Knights sources are on. The flag stays, so a later R+
 * rating hides the image again.
 *
 * The `setNsfwLevelKono` activity row, with what the write changed, is inserted by the same
 * statement, so every written level is logged and nothing else is (where ModActivity is append-only, as in production;
 * a database restored with the old unique index logs only an image's first).
 */
async function writeKnightsLevel({
  id,
  nsfwLevel,
  userId,
  itemId = null,
  reblock = false,
  recordGrace = false,
}: {
  id: number;
  nsfwLevel: number;
  userId: number;
  itemId?: number | null;
  reblock?: boolean;
  /** Record the level as a grace-marked row's grace rating (`ratingRecordedUnderGrace`): the legacy game only. */
  recordGrace?: boolean;
}): Promise<KnightsLevelWrite> {
  type Img = DB & { img: DB['Image'] };
  const eb = expressionBuilder<Img, 'img'>();
  const isLift = sql<boolean>`(img."modelRestricted"
    AND (img."nsfwLevel" & ${nsfwBrowsingLevelsFlag}::int) <> 0
    AND (${nsfwLevel}::int & ${nsfwBrowsingLevelsFlag}::int) = 0)`;
  // The inverse: a restricted image going back to R or above, which hides it again.
  const isRehide = sql<boolean>`(img."modelRestricted"
    AND (img."nsfwLevel" & ${nsfwBrowsingLevelsFlag}::int) = 0
    AND (${nsfwLevel}::int & ${nsfwBrowsingLevelsFlag}::int) <> 0)`;
  const othersPass = sql<boolean>`(
    (${reblock} OR NOT ${fromPrismaSql(hasBlockMarkerSql('img'))})
    AND img."type" <> 'audio'
    AND (NOT img."nsfwLevelLocked"
      OR COALESCE(img."metadata"->>'nsfwLevelReason', '') = ${KNIGHTS_VOTE_NSFW_LEVEL_REASON})
    AND NOT (
      ${sql.raw(loosensImageLevelSql(nsfwLevel, 'img."nsfwLevel"'))}
      AND ${sql.raw(moderatorWithheldSql('img', { csamReview: false }))}
    )
  )`;
  const liftAllowed = eb.and([
    eb('img.ingestion', '=', 'Scanned'),
    eb.exists(
      eb
        .selectFrom('Post as p')
        .select(sql.lit(1).as('one'))
        .whereRef('p.id', '=', 'img.postId')
        .where(servableImageContent)
    ),
    eb.exists(
      eb
        .selectFrom('KnightsQueueItem as q')
        .select(sql.lit(1).as('one'))
        .where(sql<boolean>`q.id = ${itemId}::int`)
        .whereRef('q.imageId', '=', 'img.id')
        .where('q.questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
        .where('q.status', '=', 'Resolved')
        .where('q.resolvedValue', '=', String(nsfwLevel))
        .where(sql<boolean>`q.reason IS DISTINCT FROM ${NO_CONSENSUS_RERATE_REASON}`)
    ),
    eb.not(
      eb.exists(
        eb
          .selectFrom('KnightsVote as v')
          .select(sql.lit(1).as('one'))
          .where(sql<boolean>`v."itemId" = ${itemId}::int`)
          .where('v.answer', '=', String(NsfwLevel.Blocked))
          .where('v.blockReason', 'in', [
            NewOrderDamnedReason.InappropriateMinors,
            NewOrderDamnedReason.RealisticMinors,
          ])
      )
    ),
  ]);

  // The switch is read only for a write that looks like a lift, outside the transaction below.
  // Primary: the level and flag decide whether this write needs the switch at all.
  const before = await kyselyWrite
    .selectFrom('Image as img')
    .select(isLift.as('lift'))
    .where('img.id', '=', id)
    .executeTakeFirst();
  // Without an item the lift is refused (`held`) whatever the switch says, so it is not read: the legacy game
  // escalates a refusal, while a throw would fail its deciding vote.
  const liftsEnabled = before?.lift && itemId !== null ? await knightsLiftsEnabled() : false;

  return readWithoutJit(kyselyWrite, async (trx) => {
    // Locked, so `from` and the lift test below are the row this write replaces.
    const current = await sql<{
      nsfwLevel: number;
      ingestion: string;
      blockedFor: string | null;
      lift: boolean;
      rehide: boolean;
      othersPass: boolean;
    }>`
      SELECT img."nsfwLevel", img."ingestion", img."blockedFor",
        ${isLift} AS "lift", ${isRehide} AS "rehide", ${othersPass} AS "othersPass"
      FROM "Image" img WHERE img.id = ${id}
      FOR UPDATE OF img
    `
      .execute(trx)
      .then((r) => r.rows[0]);
    if (!current) return { written: false, reason: 'missing', currentLevel: null };
    // The row became a lift since the read above: the switch was not read for it.
    if (current.lift && !before?.lift)
      throw new Error('The image changed during a Knights level write: retry it.');

    const tally = sql`(
      SELECT COALESCE(jsonb_object_agg(t.answer, t.n), '{}'::jsonb) FROM (
        SELECT v.answer, COUNT(*) AS n FROM "KnightsVote" v
        JOIN "KnightsQueueItem" q ON q.id = v."itemId" AND v.stage = q."minRank"
        WHERE v."itemId" = ${itemId}::int AND v.weight > 0
        GROUP BY v.answer
      ) t
    )`;
    const updated = await sql<{ postId: number | null }>`
      WITH upd AS (
        UPDATE "Image" img
        SET "nsfwLevel" = ${nsfwLevel},
            "nsfwLevelLocked" = TRUE,
            "metadata" = COALESCE(img."metadata", '{}'::jsonb)
              || jsonb_build_object('nsfwLevelReason', ${KNIGHTS_VOTE_NSFW_LEVEL_REASON}::text)
              -- ratingRecordedUnderGrace on the row as written
              || CASE WHEN ${recordGrace ? 1 : 0}::int = 0
                   OR img."metadata"->>${PRIOR_INGESTION_KEY}::text IS NULL THEN '{}'::jsonb
                 ELSE jsonb_build_object(${PRIOR_NSFW_LEVEL_KEY}::text, ${nsfwLevel}::int,
                   ${PRIOR_NSFW_LOCKED_KEY}::text, TRUE) END,
            "updatedAt" = NOW()
        WHERE img.id = ${id}
          AND ${othersPass}
          AND (NOT ${isLift} OR (${liftsEnabled} AND ${liftAllowed}))
        RETURNING img."postId"
      ), logged AS (
        INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", details)
        SELECT ${userId}, 'image', 'setNsfwLevelKono', ${id}, jsonb_build_object(
          'from', ${current.nsfwLevel}::int,
          'to', ${nsfwLevel}::int,
          'itemId', ${itemId}::int,
          'stage', (SELECT q."minRank" FROM "KnightsQueueItem" q WHERE q.id = ${itemId}::int),
          'tally', ${tally},
          'lifted', ${current.lift}::boolean
        )
        FROM upd
        ON CONFLICT DO NOTHING
      )
      SELECT "postId" FROM upd
    `
      .execute(trx)
      .then((r) => r.rows[0]);
    if (updated)
      return {
        written: true,
        postId: updated.postId,
        lifted: current.lift,
        rehidden: current.rehide,
      };
    return {
      written: false,
      // Only the lift test can refuse a row every other guard passes.
      reason: current.othersPass ? 'held' : hasBlockMarker(current) ? 'blocked' : 'locked',
      currentLevel: current.nsfwLevel,
    };
  });
}

async function knightsLiftsEnabled() {
  const config = await readKnightsSourcesConfig();
  if (config?.enabled !== true) throw new Error(KNIGHTS_LIFT_PAUSED);
  return true;
}

const BLOCKED_RATING_REFUSED = 'This image is blocked: lift the block before rating it.';
// The moderator app's wording for the same refusal (`SONG_RATING_REFUSALS.unreviewed`).
const SONG_UNREVIEWED_RATING_REFUSED =
  'This song has not been reviewed yet: its own scans decide it first, and are retried automatically. Rate it once they have.';

/** For a write to `"Image" i`: the row is not withheld from the caller, read in the write itself. */
const notWithheldRowSql = (withheldFor: { csamReview: boolean }) =>
  sql<boolean>`NOT ${sql.raw(moderatorWithheldSql('i', withheldFor))}`;

export async function updateImageNsfwLevel({
  id,
  nsfwLevel,
  userId,
  status,
  isModerator,
  activity,
  reason,
  csamReview = false,
  skipBlocked = false,
}: UpdateImageNsfwLevelOutput & {
  userId: number;
  isModerator?: boolean;
  activity?: ImageModActivity['activity'];
  /** The moderator's `csamReports` grant: without it, loosening a withheld image is refused. */
  csamReview?: boolean;
  /** A moderator's vote in the Knights game: a blocked image is skipped, as a consensus is, not refused. */
  skipBlocked?: boolean;
}) {
  if (!nsfwLevel) throw throwBadRequestError();
  if (isModerator) {
    // Primary: `nsfwLevel` is the level this write replaces, and the listing re-derive below
    // decides whether a rating may come down from it — a lagging replica would misreport it.
    const image = await dbWrite.image.findUnique({
      where: { id },
      select: {
        type: true,
        metadata: true,
        postId: true,
        nsfwLevel: true,
        ingestion: true,
        blockedFor: true,
        modelRestricted: true,
      },
    });
    if (!image) throw throwNotFoundError('Image not found');
    // A Knights consensus never rates a song; a moderator may once its own scans reviewed it (ingestion Scanned), as in the moderator app.
    if (image.type === MediaType.audio && activity === 'setNsfwLevelKono')
      throw throwBadRequestError(
        'A song is published only by its own scan, which is retried automatically; it cannot be rated here.'
      );
    if (image.type === MediaType.audio && image.ingestion !== ImageIngestionStatus.Scanned)
      throw throwBadRequestError(SONG_UNREVIEWED_RATING_REFUSED);
    // A Knights consensus is a vote, not a moderator's decision, and has no grant to check.
    const loosens =
      activity !== 'setNsfwLevelKono' && loosensImageLevel(image.nsfwLevel, nsfwLevel);
    if (loosens) await assertMayLoosenImages([id], { csamReview });

    const metadata = (image.metadata as ImageMetadata) ?? undefined;

    // A blocked image keeps its Blocked level until a lift; rating it Blocked again is allowed. The
    // write decides on the row itself; the read above only names the skip in the log.
    const reblock = nsfwLevel === NsfwLevel.Blocked;
    const kono = activity === 'setNsfwLevelKono';
    const skippedBlocked = () => {
      logToAxiom({
        type: 'info',
        name: 'rating-write-skipped-blocked',
        imageId: id,
        source: kono ? 'kono-consensus' : 'knights-moderator',
      });
      return image.nsfwLevel;
    };
    // Unhidden or hidden again by its base model's restriction: the documents showing it change.
    let restrictionFlipped =
      image.modelRestricted &&
      ((image.nsfwLevel & nsfwBrowsingLevelsFlag) === 0) !==
        ((nsfwLevel & nsfwBrowsingLevelsFlag) === 0);
    if (kono) {
      const written = await writeKnightsLevel({
        id,
        nsfwLevel,
        userId,
        reblock,
        recordGrace: true,
      });
      // Undefined for every refusal, a blocked image included: the caller then grades nothing.
      if (!written.written) {
        if (!reblock && hasBlockMarker(image)) skippedBlocked();
        return undefined;
      }
      restrictionFlipped = written.lifted || written.rehidden;
    } else {
      const nextMetadata = {
        ...metadata,
        nsfwLevelReason: reason ?? null,
        ...ratingRecordedUnderGrace(metadata, nsfwLevel),
      };
      // A non-loosening rating can still lower a row that moved since the read.
      const fence = loosens
        ? notWithheldRowSql({ csamReview })
        : sql<boolean>`NOT (${sql.raw(loosensImageLevelSql(nsfwLevel, 'i."nsfwLevel"'))}
            AND ${sql.raw(moderatorWithheldSql('i', { csamReview }))})`;
      // A blocked image keeps its level unless this rates it Blocked again.
      const noBlockMarker = reblock
        ? sql<boolean>`true`
        : sql<boolean>`NOT ${fromPrismaSql<boolean>(hasBlockMarkerSql('i'))}`;
      const {
        rows: [row],
      } = await sql<{ id: number }>`
        UPDATE "Image" i
        SET "nsfwLevel" = ${nsfwLevel}, "nsfwLevelLocked" = true,
          "metadata" = ${JSON.stringify(nextMetadata)}::jsonb, "updatedAt" = ${new Date()}
        WHERE i.id = ${id} AND ${noBlockMarker} AND ${fence}
          -- A rescan that started since the read leaves the song unreviewed.
          AND (i.type <> 'audio' OR i.ingestion = 'Scanned')
        RETURNING i.id
      `.execute(kyselyWrite);
      const written = !!row;
      if (!written) {
        // No row: withheld (the assert throws), blocked, or gone.
        const now = loosens
          ? undefined
          : await kyselyWrite
              .selectFrom('Image')
              .select(['nsfwLevel', 'ingestion', 'blockedFor'])
              .where('id', '=', id)
              .executeTakeFirst();
        const nowLowers =
          now && !(!reblock && hasBlockMarker(now)) && loosensImageLevel(now.nsfwLevel, nsfwLevel);
        if (loosens || nowLowers) await assertMayLoosenImages([id], { csamReview });
      }
      if (!written) {
        if (image.type === MediaType.audio && !hasBlockMarker(image))
          throw throwBadRequestError(SONG_UNREVIEWED_RATING_REFUSED);
        if (skipBlocked) return skippedBlocked();
        throw throwBadRequestError(BLOCKED_RATING_REFUSED);
      }
    }
    await afterImageNsfwLevelSet({
      id,
      postId: image.postId,
      userId,
      status,
      activity: activity ?? 'setNsfwLevel',
      skipActivity: kono,
      // A Blocked cover drops out of the song's inputs; the song keeps its level for that.
      moderatorRated: !kono && nsfwLevel !== NsfwLevel.Blocked,
    });
    if (restrictionFlipped) await queueDocumentsForBlockedImages([id]);
    // Knights consensus locks through this branch too, but it is a vote, not a moderator's
    // decision, so it does not move a store listing's rating. The new level still takes effect
    // in the store: listing media is gated per image on every render (`listing-media-audience`).
    if (activity !== 'setNsfwLevelKono') {
      const { reDeriveListingRatingsForModeratedImage } = await import(
        '~/server/services/blocks/app-listing-rating-rederive.service'
      );
      await reDeriveListingRatingsForModeratedImage({
        imageId: id,
        previousNsfwLevel: image.nsfwLevel,
        actorUserId: userId,
      });
    }
  } else {
    // Track potential content leaking
    // If the image is currently PG and the new level is R or higher, and the image isn't from the original user, increment the counter
    const current = await dbWrite.image.findFirst({
      where: { id },
      select: { nsfwLevel: true, userId: true, nsfwLevelLocked: true },
    });
    if (!current) return;
    if (
      current?.nsfwLevel === NsfwLevel.PG &&
      nsfwLevel >= NsfwLevel.R &&
      current?.userId !== userId
    ) {
      leakingContentCounter.inc();
    }

    if (!current.nsfwLevelLocked) {
      await dbWrite.imageRatingRequest.upsert({
        where: { imageId_userId: { imageId: id, userId: userId } },
        create: {
          nsfwLevel,
          imageId: id,
          userId: userId,
          weight: current.userId === userId ? 3 : 1,
        },
        update: { nsfwLevel, status: 'Pending' },
      });

      if (current.userId === userId) {
        if (await isV1KnightsLive()) {
          await addImageToQueue({
            imageIds: id,
            rankType: NewOrderRankType.Knight,
            priority: 1,
          });
        }
        await queueOwnerRatingForKnights(id);
      }
    }
  }

  return nsfwLevel;
}

/**
 * A moderator's rating of several images, all or nothing on what is withheld from them: every item
 * that loosens a rating is checked before the first write, so a refusal writes none of them.
 */
export async function setImagesNsfwLevel({
  items,
  userId,
  csamReview,
  status,
}: {
  items: { imageId: number; nsfwLevel: NsfwLevel }[];
  userId: number;
  csamReview: boolean;
  status?: UpdateImageNsfwLevelOutput['status'];
}) {
  // primary: the current level decides which items loosen a rating.
  const current = await dbWrite.image.findMany({
    where: { id: { in: items.map((item) => item.imageId) } },
    select: { id: true, nsfwLevel: true, ingestion: true, blockedFor: true },
  });
  const levels = new Map(current.map((image) => [image.id, image.nsfwLevel]));
  // All or nothing: a blocked item refuses the batch before any item is written. Each write still
  // checks its own row, for a block that lands in between.
  const marked = new Set(current.filter(hasBlockMarker).map((image) => image.id));
  const blocked = items
    .filter((item) => item.nsfwLevel !== NsfwLevel.Blocked && marked.has(item.imageId))
    .map((item) => item.imageId);
  if (blocked.length)
    throw throwBadRequestError(
      `Blocked images: lift the block before rating them. Nothing was changed: ${blocked.join(
        ', '
      )}.`
    );
  await assertMayLoosenImages(
    items
      .filter((item) => loosensImageLevel(levels.get(item.imageId) ?? 0, item.nsfwLevel))
      .map((item) => item.imageId),
    { csamReview }
  );
  const imageIds: number[] = [];
  for (const item of items) {
    try {
      await updateImageNsfwLevel({
        id: item.imageId,
        nsfwLevel: item.nsfwLevel,
        userId,
        isModerator: true,
        csamReview,
        ...(status && { status }),
      });
    } catch (error) {
      // A block that landed after the check above: say what this call already wrote.
      if (error instanceof TRPCError && error.message === BLOCKED_RATING_REFUSED)
        throw throwBadRequestError(
          `Image ${item.imageId} is blocked: lift the block before rating it. Already rated: ${
            imageIds.join(', ') || 'none'
          }.`
        );
      throw error;
    }
    imageIds.push(item.imageId);
  }
  return imageIds;
}

/** Undoes logged restricted-review lifts as one moderator's ratings (`revertRestrictedReviewLifts`). */
export function revertRestrictedReviewUnhides(
  input: Parameters<typeof revertRestrictedReviewLifts>[1],
  { actorId, csamReview }: { actorId: number; csamReview: boolean }
) {
  // primary: each level is compared with the logged one right before it is overwritten.
  return revertRestrictedReviewLifts(kyselyWrite, input, (id, nsfwLevel) =>
    updateImageNsfwLevel({
      id,
      nsfwLevel: nsfwLevel as NsfwLevel,
      userId: actorId,
      isModerator: true,
      csamReview,
    })
  );
}

export type KnightsNsfwLevelResult =
  | { applied: true }
  | {
      applied: false;
      reason: 'missing' | 'blocked' | 'locked' | 'held';
      currentLevel: number | null;
    };

/**
 * Writes a Knights consensus rating, but only onto an image nobody has taken out of the vote's
 * hands: it exists, carries no block marker, is unlocked or locked by an earlier Knights vote, and
 * is not withheld from a moderator without the grant when the vote would loosen it
 * (`loosensImageLevel`; a vote holds no grant). The conditions sit in the UPDATE itself, so a moderator ruling or block landing between a
 * read and the write cannot be overwritten. A withheld loosening answers `locked`, which the Knights
 * app routes to a moderator at the current level. A song is never rated here (only its own scan
 * rates it); the miss is reported `locked`, or `blocked` if it carries a block marker. A refused
 * lift of a restricted image (`writeKnightsLevel`) answers `held`.
 */
export async function setImageNsfwLevelFromKnights({
  id,
  nsfwLevel,
  userId,
  itemId,
}: {
  id: number;
  nsfwLevel: number;
  userId: number;
  /** The queue item whose consensus this is: a lift is written only from its own settled item. */
  itemId?: number;
}): Promise<KnightsNsfwLevelResult> {
  const written = await writeKnightsLevel({ id, nsfwLevel, userId, itemId });
  if (!written.written)
    return { applied: false, reason: written.reason, currentLevel: written.currentLevel };

  await afterImageNsfwLevelSet({
    id,
    postId: written.postId,
    userId,
    status: 'Actioned',
    activity: 'setNsfwLevelKono',
    skipActivity: true,
  });
  // Unhidden or hidden again: the model, collection and bounty documents showing it are rebuilt.
  if (written.lifted || written.rehidden) await queueDocumentsForBlockedImages([id]);
  return { applied: true };
}

/**
 * Applies an owner's own rating at once when it only RAISES the level: nobody over-rates their own
 * content to hide it, so upward-only needs no review first. Not locked, so Knights and moderators
 * still review the vote recorded alongside it and can change the level.
 *
 * Scanned images only: on an unscanned image the scan sets the level, and a lock-free raise would be
 * overwritten by it anyway.
 */
export async function raiseOwnImageNsfwLevel({
  id,
  nsfwLevel,
  userId,
}: {
  id: number;
  nsfwLevel: NsfwLevel;
  userId: number;
}) {
  if (!selectableBrowsingLevels.some((level) => level === nsfwLevel)) return false;

  const [raised] = await dbWrite.$queryRaw<{ postId: number | null }[]>`
    UPDATE "Image"
    SET "nsfwLevel" = ${nsfwLevel}
    WHERE id = ${id}
      AND "userId" = ${userId}
      AND NOT "nsfwLevelLocked"
      AND ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
      AND "nsfwLevel" < ${nsfwLevel}
    RETURNING "postId"
  `;
  if (!raised) return false;

  await Promise.all([refreshThumbnailCache(id), refreshProfilePicturesForImages([id])]);
  if (raised.postId) {
    await updatePostNsfwLevel(raised.postId);
    await bustVersionShowcasesForPosts([raised.postId]);
  }
  await queueDocumentsForImageMinorChanges({ levelImageIds: [id] });
  await updateModel3DNsfwLevelForThumbnailImage({ imageId: id, postId: raised.postId });
  await queueImageSearchIndexUpdate({ ids: [id], action: SearchIndexUpdateQueueAction.Update });
  if (raised.postId == null) await rerateSongOfRatedCover(id);
  return true;
}

// NOTE(moderator-migration): getImageRatingRequests + getDownleveledImages (the image-rating-review and
// downleveled-review queues) now live in the spoke app (apps/moderator). updateImageNsfwLevel STAYS — it
// backs user rating votes + the mod APIs (set-image-nsfw-level, retool) + new-order.
/**
 * Timeout budget for the media-existence probe below. A moderator is waiting on this click, and an
 * UNBOUNDED probe against a degraded store would turn a review action into a hung request — strictly
 * worse than the bug it guards. Per `headObject`'s contract this bounds each network ATTEMPT, not
 * wall clock: the SDK's retry sleep is not abort-aware, so worst case is this budget plus one
 * backoff. An abort is not a not-found shape, so it lands on `unknown` and the publish proceeds.
 */
const RESOLVE_INGESTION_MEDIA_PROBE_TIMEOUT_MS = 5_000;

/**
 * Ask the uploads bucket whether an image's object is actually there, as a three-valued answer.
 *
 * 🔴 THE BACKEND COMES FROM `getImageUploadBackend()`, NOT AN INLINE CLIENT + BUCKET LITERAL.
 * `Image.url` is the key the UPLOAD path minted, so the only store that can answer about it is the
 * one that path writes to. An open-coded `getB2ImageS3Client()` + `env.S3_IMAGE_B2_BUCKET ??
 * 'civitai-media-uploads'` pair agrees with that resolver only by coincidence today: change where
 * uploads land and the probe keeps asking the old bucket, which answers 404 for every key — and on
 * this path an `absent` is a PERMANENT publish refusal, so the whole queue would fail closed while
 * looking exactly like a real run of misses. Resolving through the same function the uploader uses
 * removes that class WITHIN THIS PROCESS. (The sibling probe at
 * `src/server/utils/stored-image-probe.ts` already resolves this way.)
 *
 * 🔴 SCOPE OF THAT CLAIM — IT IS ABOUT THIS RUNTIME ONLY, AND THE SPOKE IS NOT COVERED. Today this
 * is a pure no-op: `getImageUploadBackend()` (`src/utils/s3-utils.ts`) returns exactly the
 * `getB2ImageS3Client()` + `env.S3_IMAGE_B2_BUCKET ?? 'civitai-media-uploads'` pair it replaces.
 * Its whole value is that a future move of the upload store moves the probe with it, here.
 *
 * The moderator spoke's copy of this probe (`apps/moderator/src/lib/server/ingestion.service.ts`)
 * names a fixed backend — `getMediaProbeStorage().headObject({ backend: 'b2Image', key })` — and
 * that is NOT the same asymmetry it looks like, so it is written out rather than filed as a TODO.
 * `'b2Image'` is not a bucket literal; it is an alias in `@civitai/storage`'s wire enum
 * (`packages/civitai-storage/src/schema.ts`) that the `apps/storage` service resolves in ITS OWN
 * process (`apps/storage/src/lib/server/backends.ts`) from ITS OWN `S3_IMAGE_B2_*` env — a
 * different deployment and a different Secret from this app's. So the spoke already resolves
 * through an indirection; it just lands on a SECOND source of truth rather than this one. There is
 * no `getImageUploadBackend()` equivalent to route it through, and adding one is not a rename.
 *
 * The consequence, stated so nobody re-derives it as symmetry: moving the upload store needs THREE
 * coordinated changes, not one — this app's `S3_IMAGE_B2_*`, the storage service's `S3_IMAGE_B2_*`
 * (or a new alias in that enum plus every `backend: 'b2Image'` call site), and the Go
 * storage-resolver's `B2_MEDIA_BUCKET_NAME`, whose `media_locations` rows are already stamped
 * `backend='backblaze'`. This change removes one of the three from the list of things that can be
 * forgotten silently. It does not remove the other two.
 *
 * Calling it is deliberately INSIDE the caller's try (see `assertMediaPresentForPublish`), because
 * it builds the S3 client, which throws when credentials are absent — that must land on `unknown`,
 * not on a failed publish.
 */
async function probeImageMediaPresence(key: string): Promise<MediaProbeAnswer> {
  // 🔴 No key check here, deliberately. `assertMediaPresentForPublish` classifies the url and only
  // calls this with a value that already passed the SHARED `isProbeableMediaKey` — a copy of that
  // test in each probe is exactly how two runtimes come to disagree about the same row.
  const { s3, bucket } = await getImageUploadBackend();
  const head = await headObject(bucket, key, s3, {
    abortSignal: AbortSignal.timeout(RESOLVE_INGESTION_MEDIA_PROBE_TIMEOUT_MS),
  });
  if (head.status === 'present') return MediaPresence.Present;
  if (head.status === 'absent') return MediaPresence.Absent;
  return MediaPresence.Unknown;
}

// NOTE(moderator-migration): getIngestionErrorImages (the ingestion-error-review queue) now lives in
// the spoke app (apps/moderator, Kysely). resolveIngestionError STAYS — main's article-image-scan
// (resolveArticleImageScan) reuses it to pin an article image's nsfwLevel.
export async function resolveIngestionError({
  id,
  nsfwLevel,
  userId,
  csamReview,
}: {
  id: number;
  nsfwLevel: NsfwLevel;
  userId: number;
  /** The moderator's `csamReports` grant: without it, a withheld image is refused. */
  csamReview: boolean;
}) {
  await assertMayLoosenImages([id], { csamReview });
  const image = await dbRead.image.findUnique({
    where: { id },
    select: {
      ingestion: true,
      type: true,
      postId: true,
      userId: true,
      metadata: true,
      url: true,
      blockedFor: true,
      needsReview: true,
      scannedAt: true,
      createdAt: true,
      user: { select: { bannedAt: true, deletedAt: true } },
    },
  });
  if (!image) throw new Error('Image not found');
  // A song is published only by its own scan; the ingest cron retries it, so no rating here can.
  if (image.type === MediaType.audio)
    throw throwBadRequestError(
      'A song is published only by its own scan, which is retried automatically; it cannot be rated here.'
    );
  const refusal = ingestionResolveRefusal({
    blockedFor: image.blockedFor,
    needsReview: image.needsReview,
    ownerBannedAt: image.user.bannedAt,
    ownerDeletedAt: image.user.deletedAt,
  });
  if (refusal) throw throwBadRequestError(refusal);

  /**
   * 🔴 REFUSE TO PUBLISH AN IMAGE WHOSE MEDIA IS GONE.
   *
   * This function's whole effect is to make an image visible: `ingestion = 'Scanned'` plus a locked
   * nsfwLevel. It did that unconditionally, and the queue that feeds it selects only on
   * `ingestion = 'Error' AND nsfwLevel = 0` — so an image whose file can never be fetched was
   * presented to a moderator for a rating exactly like a scan that merely timed out, and publishing
   * it put a permanent 404 on the site. Measured over ~92,000 image creations in 24h: 10 such
   * images, all 10 confirmed absent from the store, 8 of them published by the queue that day.
   *
   * Only `absent` refuses; see `@civitai/shared/missing-media` for why an unconsultable store must
   * fail OPEN, and `@civitai/shared/media-key` for which urls are even askable. The same rule runs
   * in the moderator spoke, from the same module, so the two cannot drift.
   */
  await assertMediaPresentForPublish({
    url: image.url,
    probe: (key) => probeImageMediaPresence(key),
    raise: (message) => throwBadRequestError(message),
    // The mirror of onUnknown: a wrong bucket name 404s for EVERY key, so a fail-CLOSED
    // misconfiguration would refuse every publish and look exactly like a real run of misses.
    onRefused: (presence) =>
      logToAxiom({
        type: 'warning',
        name: 'resolveIngestionError:media-absent-refused',
        message: 'Refused to publish an image whose media cannot be served',
        imageId: id,
        presence,
      }),
    // Silent fail-open is how a guard lies for months: with credentials rotated, every publish
    // would take the `unknown` branch and this would be indistinguishable from a clean run.
    // 🔴 `reason` is what makes the count readable: `headObject` RESOLVES `{ status: 'unknown' }`
    // rather than throwing, so without it a store that answers 403 for every key and a client that
    // cannot be built at all emit the same line with an empty `error`.
    onUnknown: ({ reason, error }) =>
      logToAxiom({
        type: 'warning',
        name: 'resolveIngestionError:media-probe-unknown',
        message: 'Could not consult the uploads bucket; allowing the publish',
        imageId: id,
        reason,
        error: summarizeProbeError(error),
      }),
    /**
     * 🔴 The short-circuit needs a counter too, and for a sharper reason than the other two.
     * `isProbeableMediaKey` is a deliberate UNDER-approximation — it matches only the bare-uuid
     * shape our upload endpoints mint, and several write paths accept a caller-supplied string —
     * so it is KNOWN to decline real keys. Without this line that under-approximation is
     * unmeasurable: a run in which the predicate declines every row emits nothing at all and is
     * byte-identical to a run where the guard did its job.
     */
    onSkipped: () =>
      logToAxiom({
        type: 'warning',
        name: 'resolveIngestionError:media-probe-skipped',
        message: 'Image.url is not a probeable media key; no existence check ran',
        imageId: id,
      }),
  });

  // Matched on what was read, so a block or ban landing after the replica read is not lifted, nor
  // an image withheld after the check above.
  const resolved = await kyselyWrite
    .updateTable('Image as i')
    .set({
      nsfwLevel,
      nsfwLevelLocked: true,
      ingestion: ImageIngestionStatus.Scanned,
      blockedFor: null,
      // Not now(): resolving must not move the image in feeds. firstVisibleAt does that, once.
      scannedAt: image.scannedAt ?? image.createdAt,
      updatedAt: new Date(),
    })
    .where('i.id', '=', id)
    .where(sql<boolean>`i."blockedFor" IS NOT DISTINCT FROM ${image.blockedFor}`)
    .where(sql<boolean>`i."needsReview" IS NOT DISTINCT FROM ${image.needsReview}`)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('User as u')
          .select('u.id')
          .whereRef('u.id', '=', 'i.userId')
          .where('u.bannedAt', 'is', null)
          .where('u.deletedAt', 'is', null)
      )
    )
    .where(notWithheldRowSql({ csamReview }))
    .returning('i.id')
    .executeTakeFirst();
  if (!resolved) {
    await assertMayLoosenImages([id], { csamReview });
    throw throwBadRequestError('This image changed; reload and try again.');
  }
  // Merged in place, not from the replica row: that copy may predate metadata written since.
  await dbWrite.$executeRaw`
    UPDATE "Image"
    SET "metadata" = COALESCE("metadata", '{}'::jsonb)
      || jsonb_build_object('nsfwLevelReason', 'Moderator ingestion error review'::text)
    WHERE id = ${id}
  `;
  if (image.blockedFor != null) await dropBlockedImageDeleteQueue([id]);
  await imageMetadataCache.refresh(id);

  await tagIdsForImagesCache.refresh(id);

  if (image.postId) await updatePostNsfwLevel(image.postId);

  await queueImageSearchIndexUpdate({
    ids: [id],
    action: SearchIndexUpdateQueueAction.Update,
  });
  await queueDocumentsForImageMinorChanges({ levelImageIds: [id] });
  if (image.postId == null) await rerateSongOfRatedCover(id);

  await trackModActivity(userId, {
    entityType: 'image',
    entityId: id,
    activity: 'setNsfwLevel',
  });
}

// #region [image tools]
async function authorizeImagesAction({
  imageIds,
  user,
}: {
  imageIds: number[];
  user: SessionUser;
}) {
  if (!user.isModerator) {
    const images = await dbRead.image.findMany({
      where: { id: { in: imageIds }, userId: user.id },
      select: { id: true },
    });
    const validatedIds = images.map((x) => x.id);
    if (!imageIds.every((id) => validatedIds.includes(id))) throw throwAuthorizationError();
  }
}

/**
 * Sends the images still awaiting verification back to Pending for another scan, decided on each
 * row, and returns the rows it moved.
 */
export async function requeueUnverifiedImages(ids: number[]) {
  if (!ids.length) return [];
  return dbWrite.$queryRaw<QueuedImageInput[]>`
    UPDATE "Image" i SET ingestion = 'Pending'::"ImageIngestionStatus", "blockedFor" = NULL
    WHERE i.id IN (${Prisma.join(ids)})
      AND i."blockedFor" = ${BlockedReason.AiNotVerified}
      AND NOT ${scanKeepsRowSql('i')}
    RETURNING i.id, i.url, i.type, i.width, i.height, i.meta->>'prompt' AS prompt
  `;
}

export async function addImageTools({
  data,
  user,
}: {
  data: AddOrRemoveImageToolsOutput['data'];
  user: SessionUser;
}) {
  await authorizeImagesAction({ imageIds: data.map((x) => x.imageId), user });
  await dbWrite.imageTool.createMany({ data, skipDuplicates: true });
  const updated = await requeueUnverifiedImages(data.map((x) => x.imageId));

  enqueueImageIngestion({
    images: updated,
    name: 'add-image-tools',
    userId: user.id,
    lowPriority: true,
  });

  await queueImageSearchIndexUpdate({
    ids: data.map((x) => x.imageId),
    action: SearchIndexUpdateQueueAction.Update,
  });
}

export async function removeImageTools({
  data,
  user,
}: {
  data: AddOrRemoveImageToolsOutput['data'];
  user: SessionUser;
}) {
  await authorizeImagesAction({ imageIds: data.map((x) => x.imageId), user });
  const toolsByImage = data.reduce<Record<number, number[]>>((acc, { imageId, toolId }) => {
    if (!acc[imageId]) acc[imageId] = [];
    acc[imageId].push(toolId);
    return acc;
  }, {});

  await dbWrite.$transaction(
    Object.entries(toolsByImage).map(([imageId, toolIds]) =>
      dbWrite.imageTool.deleteMany({ where: { imageId: Number(imageId), toolId: { in: toolIds } } })
    )
  );

  await queueImageSearchIndexUpdate({
    ids: data.map((x) => x.imageId),
    action: SearchIndexUpdateQueueAction.Update,
  });
}

export async function updateImageTools({
  data,
  user,
}: {
  data: UpdateImageToolsOutput['data'];
  user: SessionUser;
}) {
  await authorizeImagesAction({ imageIds: data.map((x) => x.imageId), user });
  await throwOnBlockedUserContent(
    data.map((x) => x.notes),
    { isModerator: user.isModerator, surface: 'image-tool' }
  );
  await dbWrite.$transaction(
    data.map(({ imageId, toolId, notes }) =>
      dbWrite.imageTool.update({
        where: { imageId_toolId: { imageId, toolId } },
        data: { notes },
        select: { imageId: true },
      })
    )
  );
}

// #endregion

// #region [image techniques]
export async function addImageTechniques({
  data,
  user,
}: {
  data: AddOrRemoveImageTechniquesOutput['data'];
  user: SessionUser;
}) {
  await authorizeImagesAction({ imageIds: data.map((x) => x.imageId), user });
  await dbWrite.imageTechnique.createMany({ data, skipDuplicates: true });

  await queueImageSearchIndexUpdate({
    ids: data.map((x) => x.imageId),
    action: SearchIndexUpdateQueueAction.Update,
  });
}

export async function removeImageTechniques({
  data,
  user,
}: {
  data: AddOrRemoveImageTechniquesOutput['data'];
  user: SessionUser;
}) {
  await authorizeImagesAction({ imageIds: data.map((x) => x.imageId), user });
  const techniquesByImage = data.reduce<Record<number, number[]>>(
    (acc, { imageId, techniqueId }) => {
      if (!acc[imageId]) acc[imageId] = [];
      acc[imageId].push(techniqueId);
      return acc;
    },
    {}
  );

  await dbWrite.$transaction(
    Object.entries(techniquesByImage).map(([imageId, techniqueIds]) =>
      dbWrite.imageTechnique.deleteMany({
        where: { imageId: Number(imageId), techniqueId: { in: techniqueIds } },
      })
    )
  );

  await queueImageSearchIndexUpdate({
    ids: data.map((x) => x.imageId),
    action: SearchIndexUpdateQueueAction.Update,
  });
}

export async function updateImageTechniques({
  data,
  user,
}: {
  data: UpdateImageTechniqueOutput['data'];
  user: SessionUser;
}) {
  await authorizeImagesAction({ imageIds: data.map((x) => x.imageId), user });
  await throwOnBlockedUserContent(
    data.map((x) => x.notes),
    { isModerator: user.isModerator, surface: 'image-technique' }
  );
  await dbWrite.$transaction(
    data.map(({ imageId, techniqueId, notes }) =>
      dbWrite.imageTechnique.update({
        where: { imageId_techniqueId: { imageId, techniqueId } },
        data: { notes },
        select: { imageId: true },
      })
    )
  );
}

// #endregion

const strengthTypes: ModelType[] = ['TextualInversion', 'LORA', 'DoRA', 'LoCon'];

/**
 * Generation data for one image, for a viewer `assertImageVisibleToViewer` admits, without media
 * links when the viewer may not see the image's media.
 */
export async function getImageGenerationData({ id, viewer }: { id: number; viewer: MediaViewer }) {
  const visible = await assertImageVisibleToViewer({
    id,
    userId: ownerOrModeratorViewer(viewer)?.id,
    isModerator: actsAsModerator(viewer),
    music: canSeeSongs(viewer.user ?? undefined),
    ownerSeesHeld: isSessionOrFullUserKey(viewer),
  });
  const showMedia = await viewerCanSeeImageMedia(viewer, visible);

  const image = await getImageGenerationFields(kyselyRead, id);
  if (!image) throw throwNotFoundError();

  const tools = image.tools.map(({ notes, tool }) => ({ ...tool, notes }));
  const techniques = image.techniques.map(({ notes, technique }) => ({ ...technique, notes }));

  const cachedResources = (await imageResourcesCache.fetch([id]))[id]?.resources ?? [];
  // The cache is per image, so a model's served face is looked up here rather than stored in it.
  const { site, showSfwFace } = modelFaceReader(viewer);
  const servedNames = await getServedModelNames(
    cachedResources.map((r) => r.modelId),
    site,
    showSfwFace
  );
  const resources = withServedModelNames(cachedResources, servedNames).map((r) => ({
    imageId: r.imageId,
    modelVersionId: r.modelVersionId,
    strength: r.strength,
    modelId: r.modelId,
    modelName: r.modelName,
    modelType: r.modelType as ModelType,
    versionId: r.modelVersionId, // versionId is the same as modelVersionId
    versionName: r.versionName,
    baseModel: r.baseModel,
  }));

  const parsedMeta = imageMetaOutput.safeParse(image.meta);
  const data = parsedMeta.success ? parsedMeta.data : {};
  // Read before media references are withheld, which drops the graph.
  const isComfy = !!data.comfy;
  const {
    'Clip skip': legacyClipSkip,
    clipSkip = legacyClipSkip,
    external,
    ...rest
  } = showMedia &&
  (await viewerCanSeeSourceMedia(viewer, { id, userId: visible.userId }, image.meta))
    ? data
    : withoutMediaReferences(data);
  const meta =
    parsedMeta.success && !image.hideMeta ? removeEmpty({ ...rest, clipSkip }) : undefined;

  let onSite = false;
  let process: string | undefined | null = undefined;
  let hasControlNet = false;
  if (meta) {
    onSite = isImageMetaOnSite(meta);
    if ('engine' in meta) {
      process = meta.process ?? meta.type;
    }

    if (isComfy) {
      hasControlNet = !!meta.controlNets?.length;
    } else {
      hasControlNet = Object.keys(meta).some((x) => x.toLowerCase().startsWith('controlnet'));
    }

    if (!process) {
      if (isComfy) process = 'comfy';
      else if (image.generationProcess === 'txt2imgHiRes') process = 'txt2img + Hi-Res';
      else process = image.generationProcess;

      if (process && hasControlNet) process += ' + ControlNet';
    }
  }

  // On-site generations: let the generation graph decide which meta keys are
  // real generator inputs (drops computed/derived nodes + unrelated legacy
  // junk). Off-site/foreign metadata has no graph mapping, so leave undefined
  // and the client shows all keys.
  let displayKeys: string[] | undefined;
  if (onSite && meta) {
    const graphResources = resources.map((r) => ({
      id: r.modelVersionId,
      baseModel: r.baseModel,
      model: { type: r.modelType },
      strength: r.strength,
    }));
    displayKeys =
      getGenerationDisplayKeys(meta as Record<string, unknown>, graphResources) ?? undefined;
  }

  const songRefusesRemix =
    image.type === 'audio' &&
    !songAllowsRemix((await imageMetadataCache.fetch([id]))[id]?.metadata);

  return {
    type: image.type,
    onSite,
    process,
    meta,
    displayKeys,
    resources: resources.map((resource) => ({
      ...resource,
      strength:
        strengthTypes.includes(resource.modelType) && resource.strength
          ? resource.strength / 100
          : undefined,
    })),
    tools,
    techniques,
    external,
    canRemix: !image.hideMeta && !!meta?.prompt && !songRefusesRemix,
    remixOfId: meta?.extra?.remixOfId,
    remixOfIds: getRemixSourceIds(id, meta),
  };
}

/**
 * Every image this one was VERIFIED to have been derived from.
 *
 * `meta.extra.sourceImageIds` only. It is server-written by `sanitizeProvenance`
 * after the orchestrator workflow was checked, and nothing else can put it on a
 * row — a client-supplied value is stripped on the way in (see
 * remix-provenance.ts, and `remix-provenance.test.ts:224`, which demonstrates in
 * one assertion that an unverified `sourceImageIds` is stripped while
 * `remixOfId` survives untouched).
 *
 * ⚠️ The older `meta.extra.remixOfId` is deliberately NOT read here, and adding
 * it back is a product decision, not a bug fix. It is a client-declared claim
 * with no verification behind it, and Justin ruled on 2026-08-27 that public
 * attribution must not rest on it. This costs real coverage rather than only
 * legacy rows: measured on prod that day, 28 images carried the old field
 * against 39 with the new one over 8 hours, interleaved hour by hour with no
 * downward trend, and zero images carried both. So roughly half of all remixes
 * intentionally show no card. That is the accepted trade, not a gap to close.
 *
 * Validation goes through `storedSourceImageIds` rather than reading the field
 * directly. That is load-bearing: `sanitizeProvenance` writes `verified`
 * VERBATIM — the MAX_SOURCE_IMAGES cap lives in the three resolvers that produce
 * it, not in the sink — so nothing about a stored row bounds this list. An
 * earlier version of this comment claimed the writer capped it; it does not, and
 * the read path is where every other reader in this feature re-applies both the
 * cap and element validation.
 *
 * Exported for `__tests__/remix-of-provenance.test.ts`, which pins the exclusion
 * above by name so it cannot be quietly unioned back.
 */
export function getRemixSourceIds(
  imageId: number,
  meta: { extra?: { sourceImageIds?: number[] } } | null | undefined
) {
  // Self-reference is not a derivation, and it would render the image as its own
  // source. Dedupe as well, so a repeated id shows once.
  return [...new Set(storedSourceImageIds(meta) ?? [])].filter((sourceId) => sourceId !== imageId);
}

// Flag-OFF path. Nothing busts this per-pod LRU; writers bust only the shared cache.
const contestCollectionItemsCache = createLruCache({
  name: 'contest-collection-items',
  max: 100_000,
  ttl: 30 * 60 * 1000, // 30 minutes
  keyFn: (imageId: number) => `image:${imageId}`,
  fetchFn: (imageId: number) => queryContestCollectionItems([imageId]),
});

export const getImageContestCollectionDetails = async ({
  id,
  userId,
  isModerator,
  imageOwnerId,
}: { userId?: number; isModerator?: boolean; imageOwnerId?: number } & GetByIdInput) => {
  const useSharedCache = await isFlipt(FLIPT_FEATURE_FLAGS.CONTEST_COLLECTION_ITEMS_REDIS_CACHE);
  const cachedItems: (SharedContestCollectionItem | ContestCollectionItem)[] = useSharedCache
    ? await fetchSharedContestCollectionItems(id)
    : await contestCollectionItemsCache.fetch(id);

  // Fetch all permissions in one query instead of N queries
  const collectionIds = [...new Set(cachedItems.map((i) => i.collection.id))];
  const allPermissions = await getUserCollectionPermissionsByIds({
    ids: collectionIds,
    userId,
    isModerator,
  });
  const permissionsFor = (item: { collection: { id: number } }) =>
    allPermissions.find((p) => p.collectionId === item.collection.id);
  // Cached per image for every viewer, so the read rule is applied per viewer here. The image's
  // owner and an entry's submitter always see it.
  const isImageOwner = !!userId && userId === imageOwnerId;
  const items = cachedItems.filter((item) => {
    if (isImageOwner || (!!userId && userId === item.addedById)) return true;
    return canReadCollectionItems(permissionsFor(item));
  });

  // This endpoint is public. The reason — and above all the reviewer's free text about
  // someone else's entry — is only for the submitter, whoever manages the collection,
  // and site moderators investigating reports about reviewer behaviour.
  const canReadRejection = (item: SharedContestCollectionItem) =>
    (!!userId && userId === item.addedById) || !!permissionsFor(item)?.manage;

  // The shared value carries no rejection fields (see SharedContestCollectionItem), so with the
  // flag on they are read live, and only for the entries this viewer passes the gate on.
  const liveRejections = useSharedCache
    ? await getContestRejections(items.filter(canReadRejection).map((item) => item.id))
    : undefined;

  // `addedById` is destructured off rather than spread: it is only here to resolve the gate below,
  // and it names who submitted an entry, which this public endpoint has never returned.
  return items.map((item) => {
    const { addedById, ...i } = item;
    const permissions = permissionsFor(item);
    const readable = canReadRejection(item);
    const rejection = liveRejections
      ? liveRejections.get(item.id)
      : (item as ContestCollectionItem);

    return {
      ...i,
      scores: permissions?.manage
        ? i.scores
        : i.scores.filter((s) => !!userId && s.userId === userId),
      rejectionReason: readable ? rejection?.rejectionReason ?? null : null,
      rejectionDetail: readable ? rejection?.rejectionDetail ?? null : null,
      permissions,
      collection: {
        ...i.collection,
        metadata: (i.collection.metadata ?? {}) as CollectionMetadataSchema,
      },
    };
  });
};

// this method should hopefully not be a lasting addition
export type ModerationImageModel = AsyncReturnType<typeof getImagesByUserIdForModeration>[number];

/**
 * `userId`'s images, plus any of `captureImageIds` that are feedback page captures: a capture is owned
 * by the capture account, so a report on another subject can only name it explicitly.
 */
export async function getImagesByUserIdForModeration(
  userId: number,
  captureImageIds: number[] = []
) {
  const { tags, meta, ...select } = imageSelect;
  return await dbRead.image.findMany({
    where: captureImageIds.length
      ? {
          OR: [{ userId }, { userId: FEEDBACK_CAPTURE_OWNER_ID, id: { in: captureImageIds } }],
        }
      : { userId },
    select,
    orderBy: { id: 'desc' },
  });
}

/** Who and what a blocklist write is for, so a write left undone can be traced and counted. */
export type BlocklistWriteContext = { step: string; imageIds?: number[]; actorUserId?: number };

/**
 * Hashes among these with a live CSAM entry. The table keeps the newest row per hash when it
 * merges, so a later row of any other reason would replace that entry. Only the newest row per
 * hash (argMax on created_at, merged or not) decides, so a CSAM row that a newer row has replaced
 * or disabled does not count as live. created_at is whole seconds; on a tie the live CSAM row wins,
 * so a tie can over-block but never drops a live CSAM entry. The filter runs on that row, outside
 * the aggregate; this needs no FINAL and no query setting.
 * The moderator app has the same guard (apps/moderator image-moderation-effects.ts); change both.
 */
async function csamBlockedHashes(hashes: bigint[]): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const client = blocklistClient();
  const rows = await blocklistCall(
    () =>
      client.$query<{ hash: string }>`
    SELECT toString(hash) AS hash
    FROM (
      SELECT hash, ${NEWEST_BLOCKLIST_ROW_SQL} AS newest
      FROM "blocked_images"
      WHERE hash IN (${hashes.map(toClickhouseInt64).join(',')})
      GROUP BY hash
    )
    WHERE tupleElement(newest, 1) = 'CSAM' AND tupleElement(newest, 2) = false
  `
  );
  return new Set(rows.map((row) => row.hash));
}

/** Blocklist writes throw without a client rather than pass as a no-op. */
function blocklistClient() {
  if (!clickhouse) throw new Error('blocked_images: no ClickHouse client');
  return clickhouse;
}

export { BlocklistStoreError };

/** The CSAM-entry check failed, so the blocklist was left unchanged for these hashes. Logged to be counted. */
function logBlocklistCheckFailed(
  name: 'blocklist-insert-skipped' | 'blocklist-disable-refused',
  rows: { hash: bigint | string; reason: string }[],
  context: BlocklistWriteContext | undefined,
  error: unknown
) {
  logToAxiom({
    type: 'error',
    name,
    message: 'blocked_images left unchanged: the CSAM-entry check failed',
    payload: {
      step: context?.step,
      imageIds: context?.imageIds,
      actorUserId: context?.actorUserId,
      hashCount: rows.length,
      reasons: rows.map(({ reason }) => reason),
      error: safeError(error),
    },
  });
}

/** The blocklist entries were written but their Postgres copy failed. Its message holds no hash. */
export class HeldMediaCopyError extends Error {
  readonly store = 'held-media-copy';
  /** Only the driver error's class and code: its message can quote the statement. */
  constructor(failure: unknown) {
    super('the held-media copy of the blocklist entries failed', {
      cause: {
        name: (failure as Error)?.name,
        code: (failure as { code?: unknown })?.code,
      },
    });
  }
}

/** It runs inside a moderator's request, so every attempt and wait fits in this. */
const COPY_BUDGET_MS = 1_500;
const COPY_ATTEMPTS = 3;
const COPY_BACKOFF_MS = [100, 300];
/** An attempt with less time than this left would only time out. */
const COPY_MIN_ATTEMPT_MS = 50;

/**
 * The Postgres copy of the CSAM entries, which review routing reads. Retried within COPY_BUDGET_MS,
 * then throws HeldMediaCopyError, so a block whose copy failed reports failure. An abandoned attempt
 * may still land, which is harmless: the upsert is idempotent. Twin: apps/moderator
 * image-moderation-effects.ts addImagesToBlocklist.
 */
export async function mirrorCsamEntries(hashes: bigint[], context?: BlocklistWriteContext) {
  const sql = mirrorBlockedHashesSql(hashes);
  if (!sql) return;
  const deadline = Date.now() + COPY_BUDGET_MS;
  let lastError: unknown = new Error('no attempt fit the budget');
  let attempts = 0;
  while (attempts < COPY_ATTEMPTS && Date.now() < deadline) {
    if (attempts > 0) {
      await sleep(Math.min(COPY_BACKOFF_MS[attempts - 1], deadline - Date.now()));
      if (deadline - Date.now() < COPY_MIN_ATTEMPT_MS) break;
    }
    attempts++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        dbWrite.$executeRawUnsafe(sql),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('copy attempt timed out')),
            Math.max(deadline - Date.now(), 0)
          );
        }),
      ]);
      return;
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  // The driver's message can quote the statement, so only its class and code are logged.
  logToAxiom({
    type: 'error',
    name: 'held-media-copy-failed',
    message: 'the held-media copy of the blocklist entries failed',
    payload: {
      step: context?.step,
      imageIds: context?.imageIds,
      actorUserId: context?.actorUserId,
      hashCount: hashes.length,
      attempts,
      errorName: (lastError as Error)?.name,
      errorCode: (lastError as { code?: unknown })?.code,
    },
  });
  throw new HeldMediaCopyError(lastError);
}

/** A CSAM removal with no hash to write: logged, as the block itself succeeds. Ids only. */
export function logCsamBlocklistNoHash(imageIds: number[], step: string) {
  for (const imageId of imageIds)
    logToAxiom({
      type: 'warning',
      name: 'csam-blocklist-no-hash',
      message: 'a CSAM removal had no hash to write to the blocklist',
      payload: { imageId, step },
    });
}

/**
 * A CSAM entry is inserted synchronously: the client's async default acknowledges before the
 * buffer flushes, so a row lost at flush time would never surface as an error.
 */
const CSAM_INSERT_SETTINGS = { async_insert: 0 } as const;

export function addBlockedImage({
  hash,
  reason,
  context,
}: {
  hash: bigint;
  reason: BlockImageReason;
  context?: BlocklistWriteContext;
}) {
  return bulkAddBlockedImages({ data: [{ hash, reason }], context });
}

/**
 * A hash with a live CSAM entry keeps it: other reasons are not written over it. CSAM rows are
 * written first and never wait on that check; they throw on any failure. If the check fails, the
 * other rows are left unwritten and logged.
 */
export async function bulkAddBlockedImages({
  data,
  context,
}: {
  data: { hash: bigint; reason: BlockImageReason }[];
  context?: BlocklistWriteContext;
}) {
  if (data.length === 0) return;
  const write = async (rows: typeof data, sync = false) => {
    if (!rows.length) return;
    const client = blocklistClient();
    await blocklistCall(() =>
      client.insert({
        table: 'blocked_images',
        values: rows.map(({ hash, reason }) => ({
          hash: toClickhouseInt64(hash),
          reason: reason.toString(),
        })),
        format: 'JSONEachRow',
        ...(sync && { clickhouse_settings: CSAM_INSERT_SETTINGS }),
      })
    );
  };

  const csamRows = data.filter(({ reason }) => reason === BlockImageReason.CSAM);
  await write(csamRows, true);
  let othersError: unknown;
  try {
    const inBatch = new Set(csamRows.map(({ hash }) => hash.toString()));
    const others = data.filter(
      ({ hash, reason }) => reason !== BlockImageReason.CSAM && !inBatch.has(hash.toString())
    );
    if (!others.length) return;
    let csam: Set<string>;
    try {
      csam = await csamBlockedHashes(others.map(({ hash }) => hash));
    } catch (error) {
      logBlocklistCheckFailed('blocklist-insert-skipped', others, context, error);
      return;
    }
    await write(others.filter(({ hash }) => !csam.has(hash.toString())));
  } catch (error) {
    othersError = error;
  } finally {
    // Last, so a failed copy still leaves the other rows written. When both fail, the blocklist
    // error is the one thrown; the copy failure is already logged.
    try {
      await mirrorCsamEntries(
        csamRows.map(({ hash }) => hash),
        context
      );
    } catch (copyError) {
      if (othersError === undefined) throw copyError;
    }
  }
  if (othersError !== undefined) throw othersError;
}

/**
 * Disables the live entries of these hashes, except a hash with a live CSAM entry. If that check
 * fails, nothing is disabled (the entries stay) and the refusal is logged.
 */
export async function bulkRemoveBlockedImages(hashes: bigint[], context?: BlocklistWriteContext) {
  if (hashes.length === 0) return;
  let blocked: { hash: string; reason: string }[];
  let csam: Set<string>;
  try {
    const client = blocklistClient();
    [blocked, csam] = await Promise.all([
      blocklistCall(
        () => client.$query<{ hash: string; reason: string }>`
          SELECT toString(hash) AS hash, reason
          FROM "blocked_images"
          WHERE hash IN (${hashes.map(toClickhouseInt64).join(',')}) AND disabled = false
        `
      ),
      csamBlockedHashes(hashes),
    ]);
  } catch (error) {
    logBlocklistCheckFailed(
      'blocklist-disable-refused',
      hashes.map((hash) => ({ hash, reason: 'unknown' })),
      context,
      error
    );
    return;
  }

  if (csam.size)
    logToAxiom({
      type: 'info',
      name: 'blocklist-disable-kept-csam',
      message: 'an unblock left hashes with a live CSAM entry in place',
      payload: { step: context?.step, imageIds: context?.imageIds, hashCount: csam.size },
    });
  const values = blocked
    .filter(({ hash }) => !csam.has(hash))
    .map(({ hash, reason }) => ({
      hash: toClickhouseInt64(hash),
      reason,
      disabled: true,
    }));
  if (!values.length) return;

  const client = blocklistClient();
  await blocklistCall(() =>
    client.insert({ table: 'blocked_images', values, format: 'JSONEachRow' })
  );
}

// export async function bulkRemoveBlockedImages({
//   ids,
//   hashes,
// }: {
//   hashes?: bigint[] | number[];
//   ids?: number[];
// }) {
//   if (ids) {
//     const images = await dbWrite.image.findMany({
//       where: { id: { in: ids } },
//       select: { pHash: true },
//     });

//     hashes = images.map((i) => i.pHash as bigint).filter(isDefined);
//   }

//   if (!hashes?.length) return;

//   return dbWrite.blockedImage.deleteMany({ where: { hash: { in: hashes } } });
// }

// NOTE(moderator-migration): getImagesPendingIngestion (the images/to-ingest queue) now lives in the
// spoke app (apps/moderator, Kysely).

export async function queueImageSearchIndexUpdate({
  ids,
  action,
}: {
  ids: number[];
  action: SearchIndexUpdateQueueAction;
}) {
  await Promise.all([
    imagesMetricsSearchIndex.queueUpdate(ids.map((id) => ({ id, action }))),
    // A miss is caught by the hourly songs refresh, or the nightly cleanup for a deleted song.
    queueSongSearchForImages(ids, action).catch((error: Error) =>
      logToAxiom({ name: 'songs-search-queue', type: 'error', message: error.message })
    ),
  ]);

  if (action === SearchIndexUpdateQueueAction.Delete) {
    await refreshThumbnailCache(ids);
    // Remove the image from the knights of new order pool counters
    if (await isV1KnightsLive()) {
      await Promise.all([
        ...poolCounters.Knight.a.map((queue) => queue.reset({ id: ids })),
        ...poolCounters.Knight.b.map((queue) => queue.reset({ id: ids })),
        ...poolCounters.Templar.a.map((queue) => queue.reset({ id: ids })),
        ...poolCounters.Templar.b.map((queue) => queue.reset({ id: ids })),
      ]);
    }
  }
}

/**
 * The title and detail of an image's post, or null. A Private or ToS-removed post answers null to
 * anyone but its owner and moderators (`restrictedPostWhere`, the rule `getPostDetail` applies).
 */
export async function getPostDetailByImageId({
  imageId,
  viewer,
}: {
  imageId: number;
  viewer: { id: number; isModerator?: boolean } | undefined;
}) {
  const image = await dbRead.image.findUnique({
    where: { id: imageId },
    select: { postId: true },
  });
  if (!image || !image.postId) return null;

  const post = await dbRead.post.findFirst({
    where: { id: image.postId, ...restrictedPostWhere(viewer) },
    select: { title: true, detail: true },
  });
  if (!post) return null;

  return post;
}

export async function setVideoThumbnail({
  imageId,
  frame,
  customThumbnail,
  userId,
  isModerator,
  postId,
}: SetVideoThumbnailInput & { userId: number; isModerator?: boolean }) {
  const db = await getDbWithoutLag('postImages', postId);
  const image = await db.image.findUnique({
    where: { id: imageId, userId: !isModerator ? userId : undefined },
    select: { id: true, type: true, metadata: true, userId: true },
  });
  if (!image)
    throw throwAuthorizationError("You don't have permission to set the thumbnail for this video.");
  if (image.type !== MediaType.video) throw throwBadRequestError('This is not a video.');

  let thumbnailId: number | undefined;
  if (customThumbnail) {
    const thumbnail = await createImage({
      ...pickClientImageColumns(customThumbnail),
      userId: image.userId,
      metadata: { parentId: image.id },
      clientUrl: { alsoIssuedTo: userId },
    });
    thumbnailId = thumbnail.id;
  }

  const videoMetadata = image.metadata as VideoMetadata;
  const updated = await dbWrite.image.update({
    where: { id: imageId },
    data: { metadata: { ...videoMetadata, thumbnailFrame: frame, thumbnailId } },
  });

  // Clear up the thumbnail cache
  await Promise.all([
    preventReplicationLag('postImages', postId),
    thumbnailCache.refresh(imageId),
    imageMetadataCache.refresh(imageId),
    queueImageSearchIndexUpdate({
      ids: [imageId],
      action: SearchIndexUpdateQueueAction.Update,
    }),
  ]);

  return updated;
}

export async function updateImageAcceptableMinor({
  id,
  acceptableMinor,
  csamReview,
  isModerator,
}: UpdateImageAcceptableMinorInput & { csamReview: boolean; isModerator: boolean }) {
  if (acceptableMinor) await assertMayLoosenImagesAs([id], { isModerator, csamReview });
  // primary: whether this write changes the flag decides whether shared caches are purged.
  const before = await dbWrite.image.findUnique({
    where: { id },
    select: { acceptableMinor: true },
  });
  const image = acceptableMinor
    ? await kyselyWrite
        .updateTable('Image as i')
        .set({ acceptableMinor, updatedAt: new Date() })
        .where('i.id', '=', id)
        .where(notWithheldRowSql(isModerator ? { csamReview } : { csamReview: false }))
        .returning(['i.id', 'i.acceptableMinor'])
        .executeTakeFirst()
    : await dbWrite.image.update({
        where: { id },
        data: { acceptableMinor },
        select: { id: true, acceptableMinor: true },
      });
  if (!image) {
    // Withheld after the check above, so the write left it as it was; or the image is gone.
    await assertMayLoosenImagesAs([id], { isModerator, csamReview });
    throw throwNotFoundError();
  }

  // Remove it from search index if minor is true
  await queueImageSearchIndexUpdate({
    ids: [id],
    action: acceptableMinor
      ? SearchIndexUpdateQueueAction.Delete
      : SearchIndexUpdateQueueAction.Update,
  });
  if (before?.acceptableMinor !== acceptableMinor) {
    await invalidateImageVisibilityCaches(id, { bustGalleries: bustImageGalleryCaches });
  }

  return image;
}

/** The post and model-version galleries an image appears in. */
async function bustImageGalleryCaches(imageId: number) {
  const image = await dbRead.image.findUnique({
    where: { id: imageId },
    select: { postId: true, post: { select: { modelVersionId: true } } },
  });
  const modelVersionId = image?.post?.modelVersionId;
  await Promise.all([
    image?.postId ? bustCachesForPosts(image.postId) : undefined,
    modelVersionId ? deleteImagesForModelVersionCache(modelVersionId) : undefined,
  ]);
}

export async function getImageResourcesFromImageId({
  imageId,
  tx,
}: {
  imageId: number;
  tx?: Prisma.TransactionClient;
}) {
  const dbClient = tx ?? dbWrite;
  const computed = await dbClient.$queryRaw<
    {
      id: number;
      modelversionid: number | null;
      name: string | null;
      hash: string | null;
      strength: number | null;
      detected: boolean;
    }[]
  >`SELECT * FROM get_image_resources(${imageId}::int)`;
  return computed;
}

type ImageResourceRow = Awaited<ReturnType<typeof getImageResourcesFromImageId>>[number];

// A version id taken as-is from meta.civitaiResources: the only branch of get_image_resources that
// yields a detected version with no hash to have matched it through.
const isMetaAssertedResource = (r: ImageResourceRow) => r.detected && !r.hash && !!r.modelversionid;

async function withoutUnviewableMetaVersions({
  imageId,
  resources,
  dbClient,
  inTransaction,
}: {
  imageId: number;
  resources: ImageResourceRow[];
  dbClient: Prisma.TransactionClient;
  inTransaction: boolean;
}) {
  const assertedIds = uniq(resources.filter(isMetaAssertedResource).map((r) => r.modelversionid!));
  if (!assertedIds.length) return resources;

  const image = await dbClient.image.findUnique({
    where: { id: imageId },
    select: { user: { select: { id: true, isModerator: true } } },
  });
  const versions = await dbClient.modelVersion.findMany({
    where: { id: { in: assertedIds } },
    select: modelVersionVisibilitySelect,
  });
  const viewable = image?.user
    ? await filterViewableModelVersions(versions, image.user, { checkGrants: !inTransaction })
    : [];
  const allowed = new Set(viewable.map((v) => v.id));
  const dropped = assertedIds.filter((id) => !allowed.has(id));
  if (dropped.length)
    void logToAxiom({
      type: 'info',
      name: 'image-resources-meta-version-dropped',
      imageId,
      modelVersionIds: dropped,
      payload: { uploaderId: image?.user?.id ?? null },
    });
  return resources.filter((r) => !isMetaAssertedResource(r) || allowed.has(r.modelversionid!));
}

/** The resources createImageResources writes, so the set reconcileDetectedImageResources keeps. */
export async function detectImageResources({
  imageId,
  tx,
}: {
  imageId: number;
  tx?: Prisma.TransactionClient;
}) {
  return withoutUnviewableMetaVersions({
    imageId,
    resources: await getImageResourcesFromImageId({ imageId, tx }),
    dbClient: tx ?? dbWrite,
    inTransaction: !!tx,
  });
}

export async function createImageResources({
  imageId,
  tx,
}: {
  imageId: number;
  tx?: Prisma.TransactionClient;
}) {
  const dbClient = tx ?? dbWrite;
  const resources = await detectImageResources({ imageId, tx });
  // Per run, so a credit later missing from a gallery shows whether detection ever wrote it.
  void logToAxiom({
    type: 'info',
    name: 'image-resources-detected',
    imageId,
    modelVersionIds: uniq(resources.map((r) => r.modelversionid).filter(isDefined)),
  });
  if (!resources.length) return null;

  const withModelVersionId = resources
    .map((x) => {
      if (!x.modelversionid) return null;
      return x;
    })
    .filter(isDefined);
  const resourcesWithModelVersions = uniqBy(withModelVersionId, 'modelversionid');

  if (resourcesWithModelVersions.length) {
    const values = Prisma.join(
      resourcesWithModelVersions.map(
        (r) => Prisma.sql`(${r.id}, ${r.modelversionid}, ${r.strength}, ${r.detected})`
      )
    );

    await dbClient.$queryRaw`
      INSERT INTO "ImageResourceNew" ("imageId", "modelVersionId", strength, detected)
      VALUES ${values}
      ON CONFLICT ("imageId", "modelVersionId") DO UPDATE
      SET
        detected = excluded.detected,
        strength = excluded.strength;
    `;
    const modelVersionIds = resourcesWithModelVersions.map((r) => r.modelversionid!);
    if (tx) {
      // Thrown, not logged: a failed statement has already aborted the caller's transaction.
      // Its images were just inserted without a post, so there is no cache to refresh.
      const restricted = await getRestrictedModelVersionIds(tx, modelVersionIds);
      await flagRestrictedImages(tx, { modelVersionIds: restricted, imageIds: [imageId] });
    } else {
      const { postIds } = await flagImagesOnRestrictedVersions({
        modelVersionIds,
        imageIds: [imageId],
      });
      if (postIds.length) await bustCachesForPosts(postIds).catch(handleLogError);
    }
  }

  const unmatchedHashes = new Set(
    resources
      .filter((r) => r.detected && !r.modelversionid && r.hash)
      .map((r) => r.hash!.toLowerCase())
  );

  // Unguarded on purpose: an `unmatchedHashes.size > 0` guard skips the whole block for an image
  // that just became fully matched, so the warning never clears after the user uploads the model.
  const image = await dbClient.image.findUnique({
    where: { id: imageId },
    select: { meta: true },
  });

  const meta = (image?.meta ?? {}) as Record<string, any>;
  const metaResources = (meta.resources ?? []) as {
    type?: string;
    name?: string;
    hash?: string;
    unmatched?: boolean;
  }[];
  let updated = false;

  for (const resource of metaResources) {
    const unmatched = !!resource.hash && unmatchedHashes.has(resource.hash.toLowerCase());
    if (unmatched === !!resource.unmatched) continue;
    // Set false, not deleted: bundles deployed before meta.unmatchedResources read an absent key as
    // "legacy" and fall through to a count heuristic that over-reports. Removable once those are gone.
    resource.unmatched = unmatched;
    updated = true;
  }

  const unmatchedResources = deriveUnmatchedResources(resources, metaResources);
  if (!isEqual(unmatchedResources, meta.unmatchedResources ?? [])) updated = true;

  if (updated) {
    await dbClient.image.update({
      where: { id: imageId },
      data: { meta: { ...meta, resources: metaResources, unmatchedResources } },
    });
  }

  await imageResourcesCache.refresh(imageId);
  return resources;
}

// `metadata` carries a video's duration, which the crucible picker needs to grey out clips
// over a crucible's maxClipSeconds before the user spends a click on them.
const myImagesSelect = {
  id: true,
  url: true,
  meta: true,
  metadata: true,
  createdAt: true,
  type: true,
  nsfwLevel: true,
  ingestion: true,
  postId: true,
} satisfies Prisma.ImageSelect;

/**
 * The caller's own uploads whose scan failed, from the crucible entry modal's unpublished drafts:
 * without them the modal would lose such an upload without a word. Its own query, first page only:
 * an OR on ingestion would stop getMyImages' semi-join on Post. These were never scanned, so it
 * lists only what the owner's other checks would let them see, and nothing when those checks
 * cannot be read.
 */
async function getFailedEntryDrafts({
  userId,
  type,
  limit,
  servableLevels,
}: {
  userId: number;
  type: Prisma.ImageWhereInput['type'];
  limit: number;
  servableLevels: number;
}) {
  try {
    const rows = await dbRead.image.findMany({
      select: { ...myImagesSelect, pHash: true },
      where: {
        userId,
        type,
        ingestion: ImageIngestionStatus.Error,
        blockedFor: null,
        nsfwLevel: { not: NsfwLevel.Blocked },
        createdAt: { gte: decreaseDate(new Date(), 7, 'days') },
        ...entryDraftImageWhere(),
        AND: [servableLevelWhere(servableLevels)],
      },
      take: limit,
      orderBy: { id: 'desc' },
    });
    // Near matches on the live blocklist; any failed lookup lists nothing (the catch below), and a
    // hashed row is left out when the blocklist cannot be read at all.
    const canCheck = canCheckBlockedImageHash();
    const blocked = await Promise.all(
      rows.map((row) =>
        row.pHash == null ? false : canCheck ? getIsImageBlocked(row.pHash) : true
      )
    );
    return rows.filter((_row, i) => !blocked[i]).map(({ pHash: _pHash, ...row }) => row);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'failed-entry-drafts',
      message: (error as Error).message,
    });
    return [];
  }
}

/** How many of the owner's newest media a typed `getMyImages` query matches within. */
export const OWN_MEDIA_QUERY_WINDOW = 1000;

/** The owner's media among their newest `OWN_MEDIA_QUERY_WINDOW` whose prompt, post title or post tag contains `query`. */
async function getOwnMediaIdsMatching({
  userId,
  types,
  query,
}: {
  userId: number;
  types: MediaType[];
  query: string;
}) {
  const pattern = ilikeContains(query);
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    WITH recent AS (
      SELECT i.id, i."postId", i.meta->>'prompt' AS prompt
      FROM "Image" i
      WHERE i."userId" = ${userId}
        AND i.type = ANY(${types}::"MediaType"[])
        AND i."postId" IS NOT NULL
      ORDER BY i.id DESC
      LIMIT ${OWN_MEDIA_QUERY_WINDOW}
    )
    SELECT r.id
    FROM recent r
    LEFT JOIN "Post" p ON p.id = r."postId"
    WHERE r.prompt ILIKE ${pattern}
      OR p.title ILIKE ${pattern}
      OR EXISTS (
        SELECT 1 FROM "TagsOnPost" top JOIN "Tag" t ON t.id = top."tagId"
        WHERE top."postId" = r."postId" AND NOT top.disabled AND t.name ILIKE ${pattern}
      )
  `;
  return rows.map((row) => row.id);
}

export const getMyImages = async ({
  mediaTypes,
  publishedOnly,
  includeEntryDrafts,
  query,
  userId,
  limit,
  cursor = 0,
  servableLevels,
}: GetMyImagesInput & {
  userId: number;
  /** `requestServableLevels(ctx)`: the input carries no level, so the domain cap is applied here. */
  servableLevels: number;
}) => {
  const allowedMediaTypes = mediaTypes.filter((x) => x !== MediaType.audio);
  const type = {
    in: allowedMediaTypes.length ? allowedMediaTypes : [MediaType.image, MediaType.video],
  };

  try {
    const matchingIds = query
      ? await getOwnMediaIdsMatching({ userId, types: type.in, query })
      : undefined;
    if (matchingIds && !matchingIds.length) return { items: [], nextCursor: undefined };

    const mediaQuery = dbRead.image.findMany({
      select: myImagesSelect,
      where: {
        userId,
        type,
        postId: { not: null },
        ...(matchingIds && { id: { in: matchingIds } }),
        // Published-only callers render still-scanning images as pending rather than hiding them.
        ingestion: publishedOnly
          ? { in: [ImageIngestionStatus.Pending, ImageIngestionStatus.Scanned] }
          : ImageIngestionStatus.Scanned,
        ...(publishedOnly && includeEntryDrafts
          ? publishedOrEntryDraftImageWhere()
          : publishedOnly
          ? publishedImageWhere()
          : {}),
        // The unpublished path has no review gate of its own; these holds stay out of it too,
        // for moderators as well: they review held media in the mod tools.
        AND: [notHeldForReviewWhere(), servableLevelWhere(servableLevels)],
      },
      take: limit + 1,
      cursor: cursor ? { id: cursor } : undefined,
      orderBy: { id: 'desc' },
    });
    const failedEntryDraftsQuery =
      publishedOnly && includeEntryDrafts && !cursor && !query
        ? getFailedEntryDrafts({ userId, type, limit, servableLevels })
        : Promise.resolve([]);
    const [media, failedEntryDrafts] = await Promise.all([mediaQuery, failedEntryDraftsQuery]);

    let nextCursor: number | undefined;
    if (media.length > limit) {
      const nextItem = media.pop();
      nextCursor = nextItem?.id;
    }

    return {
      items: failedEntryDrafts.length
        ? [...media, ...failedEntryDrafts].sort((a, b) => b.id - a.id)
        : media,
      nextCursor,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

const trainingSampleFetchCounter = registerCounterWithLabels({
  name: 'training_sample_fetch_total',
  help: 'Training sample image urls refused before or while fetching',
  labelNames: ['outcome'] as const,
});

/** Whether a training sample url may be copied; a refused one is counted and its host logged. */
export function isTrainingSampleUrlUsable(url: string) {
  if (isTrustedOrchestratorUrl(url)) return true;
  trainingSampleFetchCounter.inc({ outcome: 'skipped' });
  logToAxiom({ type: 'info', name: 'training-sample-skipped', host: logHostOf(url) });
  return false;
}

const MAX_TRAINING_SAMPLE_REDIRECTS = 3;

/** A training sample url, or a redirect from it, that is not fetched. */
export class TrainingSampleRefusedError extends Error {
  constructor() {
    super('Unsupported image url');
  }
}

/** Fetches a training sample, following redirects only between orchestrator urls. */
async function fetchTrainingSample(url: string) {
  let current = url;
  const signal = AbortSignal.timeout(120_000);
  for (let hop = 0; hop <= MAX_TRAINING_SAMPLE_REDIRECTS; hop++) {
    if (!isTrustedOrchestratorUrl(current)) {
      trainingSampleFetchCounter.inc({ outcome: hop ? 'redirect_refused' : 'url_refused' });
      throw new TrainingSampleRefusedError();
    }
    const response = await fetch(current, { redirect: 'manual', credentials: 'omit', signal });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => null);
      current = new URL(location, current).toString();
      continue;
    }
    return response.blob().catch(() => null);
  }
  trainingSampleFetchCounter.inc({ outcome: 'too_many_redirects' });
  throw new TrainingSampleRefusedError();
}

/** Copies a training sample image into image storage. Only orchestrator urls are fetched. */
export const uploadImageFromUrl = async ({ imageUrl }: { imageUrl: string }) => {
  const blob = await fetchTrainingSample(imageUrl);

  if (!blob) {
    throw new Error('Failed to fetch image');
  }

  const imageKey = randomUUID();

  const upload = await serverUploadImage({
    file: blob,
    key: imageKey,
    bucket: env.S3_IMAGE_B2_BUCKET ?? 'civitai-media-uploads',
  });

  const data = await upload.done();
  const meta = await getMetadata(blob);
  // Attempt to guess if this is a video or image based off of the sample image url.
  // This is no accurate science for all scenarios, but should give out a decent result at least.
  const isVideo = imageUrl.includes('.mp4') || imageUrl.includes('.mov');

  const response = {
    type: (isVideo ? 'video' : 'image') as MediaType,
    meta: meta,
    metadata: {
      size: blob.size,
      // We need a better way to determine the size of the content here. However, due to the fact that we can't
      // present these images in the server size, we have no exact measurements. We can only assume the size.
      // The front-end has an easier time determining the size of the content because they can render it.
      ...(isVideo
        ? {
            width: 640,
            height: 480,
          }
        : { width: 512, height: 512 }),
    },
    url: data.Key,
  };

  return response;
};

export async function getImagesModRules() {
  const modRules = await fetchThroughCache(
    REDIS_KEYS.CACHES.MOD_RULES.IMAGES,
    async () => {
      const rules = await dbRead.moderationRule.findMany({
        where: { entityType: EntityType.Image, enabled: true },
        select: { id: true, definition: true, action: true, reason: true },
        orderBy: [{ order: 'asc' }],
      });

      return rules.map(({ definition, ...rule }) => ({
        ...rule,
        definition: definition as RuleDefinition,
      }));
    },
    { ttl: CacheTTL.day }
  );

  return modRules;
}

export async function bustImageModRulesCache() {
  await bustFetchThroughCache(REDIS_KEYS.CACHES.MOD_RULES.IMAGES);
}

export const toggleImageFlag = async ({
  id,
  flag,
  csamReview,
  moderatorId,
}: ToggleImageFlagInput & { csamReview: boolean; moderatorId: number }) => {
  // primary: the current value decides whether this toggle clears the flag.
  const image = await dbWrite.image.findUnique({
    where: { id },
    select: { [flag]: true },
  });

  if (!image) throw throwNotFoundError();
  const clearing = !!image[flag];
  if (clearing) await assertMayLoosenImages([id], { csamReview });

  const written = await updateImagesFlag({
    ids: [id],
    flag,
    value: !clearing,
    moderatorId,
    ...(clearing && { withheldFor: { csamReview } }),
  });
  if (!written.length) {
    // Withheld after the check above, so the write left the flag as it was; or the image is gone.
    if (clearing) await assertMayLoosenImages([id], { csamReview });
    throw throwNotFoundError();
  }

  return true;
};

/**
 * With `withheldFor`, a row `moderatorWithheldSql` withholds from that caller is left as it is.
 * With `moderatorId`, each written row's `${flag}:${value}` ModActivity row is written in the same
 * statement: the owner minor release and cooldown read it, so a flag must never commit without it.
 * Returns the ids written.
 */
export const updateImagesFlag = async ({
  ids,
  flag,
  value,
  withheldFor,
  moderatorId,
}: Pick<ToggleImageFlagInput, 'flag'> & {
  ids: number[];
  value: boolean;
  withheldFor?: { csamReview: boolean };
  moderatorId?: number;
}) => {
  if (ids.length === 0) return [];

  const update = (db: typeof kyselyWrite) =>
    db
      .updateTable('Image as i')
      .set({ [flag]: value, updatedAt: new Date() })
      .where('i.id', 'in', ids)
      .$if(!!withheldFor, (qb) => qb.where(notWithheldRowSql(withheldFor!)))
      .returning('i.id');
  const rows =
    moderatorId === undefined
      ? await update(kyselyWrite).execute()
      : await kyselyWrite
          .with('written', () => update(kyselyWrite))
          .with('logged', (db) =>
            db
              .insertInto('ModActivity')
              .columns(['userId', 'entityType', 'entityId', 'activity', 'createdAt'])
              .expression((eb) =>
                eb.selectFrom('written').select([
                  sql<number>`${moderatorId}::int`.as('userId'),
                  sql<string>`'image'`.as('entityType'),
                  'written.id as entityId',
                  sql<string>`${`${flag}:${value}`}`.as('activity'),
                  // After the row lock, not at statement start: it orders against an owner's flag.
                  sql<Date>`clock_timestamp()`.as('createdAt'),
                ])
              )
              .onConflict((oc) => oc.doNothing())
          )
          .selectFrom('written')
          .select('written.id')
          .execute();
  // Only the rows it wrote: a gone id is neither reported nor reindexed.
  const written = rows.map((r) => r.id);
  await afterImagesFlagWritten({ ids: written, flag });
  if (flag === 'minor' && !value && moderatorId !== undefined)
    await disableMinorTagsAfterRulingLogged({ imageIds: written, moderatorId, kind: 'explicit' });
  return written;
};

/** The flag is already written: a failed tag disable is logged, never thrown. */
async function disableMinorTagsAfterRulingLogged(
  input: Parameters<typeof disableMinorTagsAfterRuling>[0]
) {
  if (!input.imageIds.length) return;
  try {
    const disabled = await disableMinorTagsAfterRuling(input);
    if (disabled.length)
      logToAxiom({
        type: 'info',
        name: 'minor-ruling-tag-disable',
        imageIds: uniq(disabled.map((row) => row.imageId)),
        payload: { tagCounts: countBy(disabled, 'tagId') },
      });
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'minor-ruling-tag-disable',
      imageIds: input.imageIds,
      error: safeError(error),
    });
  }
}

/**
 * What every write of an image's minor or poi flag must be followed by, whichever path wrote it,
 * moderator or owner. A minor flag on an R+ image hides it from public reads, so it also leaves the
 * shared caches now, not when they expire. The flag is already written: each step runs whatever
 * another does, and a failed one is logged, never thrown.
 */
export async function afterImagesFlagWritten({
  ids,
  flag,
}: Pick<ToggleImageFlagInput, 'flag'> & { ids: number[] }) {
  if (!ids.length) return;
  const results = await Promise.allSettled([
    imageMetadataCache.refresh(ids),
    imagesMetricsSearchIndex.queueUpdate(
      ids.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
    ),
    ...(flag === 'minor'
      ? [
          queueDocumentsForImageMinorChanges({ minorImageIds: ids }),
          bustCachesForImagePosts(ids),
          refreshProfilePicturesForImages(ids),
          evictHomeBlocksForImages({ imageIds: ids }),
        ]
      : []),
  ]);
  for (const result of results)
    if (result.status === 'rejected')
      logToAxiom({
        type: 'error',
        name: 'image-flag-after-write',
        imageIds: ids,
        payload: { flag },
        error: safeError(result.reason),
      });
}

async function bustCachesForImagePosts(imageIds: number[]) {
  const rows = await dbWrite.$queryRaw<{ postId: number }[]>`
    SELECT DISTINCT "postId" FROM "Image" WHERE id IN (${Prisma.join(
      imageIds
    )}) AND "postId" IS NOT NULL
  `;
  await bustCachesForPosts(rows.map((r) => r.postId));
}

/** Re-runs detection for an image and returns the version ids of the detected rows it removed. */
export async function reconcileDetectedImageResources(imageId: number) {
  // Detect and upsert first, then drop only the detected rows detection no longer returns:
  // deleting first would leave the image with no detected resources whenever detection throws.
  const resources = await createImageResources({ imageId });
  const keptVersionIds = (resources ?? []).map((r) => r.modelversionid).filter(isDefined);
  const removed = await dbWrite.$queryRaw<{ modelVersionId: number }[]>`
    DELETE FROM "ImageResourceNew"
    WHERE "imageId" = ${imageId} AND detected
    ${
      keptVersionIds.length
        ? Prisma.sql`AND "modelVersionId" NOT IN (${Prisma.join(keptVersionIds)})`
        : Prisma.empty
    }
    RETURNING "modelVersionId"
  `;
  await imageResourcesCache.refresh(imageId);
  return removed.map((r) => r.modelVersionId);
}

export async function refreshImageResources(imageId: number) {
  await reconcileDetectedImageResources(imageId);
  return await dbWrite.imageResourceHelper.findMany({ where: { imageId } });
}

export async function addSeenImageIds(imageIds: number[], maxSize = 10000) {
  if (imageIds.length === 0) return;

  const key = REDIS_SYS_KEYS.QUEUES.SEEN_IMAGES;
  const score = Date.now();

  await sysRedis
    .multi()
    .zAdd(
      key,
      imageIds.map((id) => ({ score, value: id.toString() }))
    )
    .zRemRangeByRank(key, 0, -(maxSize + 1))
    .exec()
    .catch((e) => {
      const err = e as Error;
      logToAxiom(
        {
          type: 'search-redis-error',
          error: err.message,
          cause: err.cause,
          stack: err.stack,
        },
        'temp-search'
      );
    });
}

export async function getSeenImageIds(): Promise<number[]> {
  const key = REDIS_SYS_KEYS.QUEUES.SEEN_IMAGES;
  const ids = await sysRedis.zRange(key, 0, -1, { REV: true });
  return ids.map((id) => parseInt(id, 10));
}

export async function getReportViolationDetailsForImages(
  imageIds: number[]
): Promise<Record<number, { violation?: string; comment?: string; reason?: string }>> {
  if (!imageIds.length) return {};

  const reports = await dbRead.$queryRaw<
    { imageId: number; reason: string; details: Prisma.JsonValue }[]
  >`
    SELECT DISTINCT ON (ir."imageId") ir."imageId", r.reason, r.details
    FROM "Report" r
    JOIN "ImageReport" ir ON ir."reportId" = r.id
    WHERE ir."imageId" IN (${Prisma.join(imageIds)})
      AND r.reason = 'TOSViolation'
    ORDER BY ir."imageId", r."createdAt" DESC
  `;

  const result: Record<number, { violation?: string; comment?: string; reason?: string }> = {};
  for (const report of reports) {
    const details = report.details as Record<string, string> | null;
    result[report.imageId] = {
      violation: details?.violation,
      comment: details?.comment,
      reason: report.reason,
    };
  }
  return result;
}
