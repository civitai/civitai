import { getLockedVersionIds } from '~/server/services/weights-lock.service';
import { splitRepublishedPosts } from '@civitai/db-queries/post-takedown';
import { moveOwnerStatements } from '~/server/services/content-owner';
import { imagesMovingWith, imagesMovingWithSql } from '~/server/services/model-transfer-images';
import type { withCuratedShowcases } from '~/server/services/version-showcase.service';
import {
  MINOR_FLAG_SNAPSHOT_KEY,
  refuseWhileMinorRevertLive,
} from '~/server/services/minor-revert-claim';
import { queueLeftPrivateForKnights } from '~/server/services/knights/sources';
import { deletePostRows } from '@civitai/db-queries/content-deletion';
import { modelNotTakenDownWhere, modelNotWithheldSql } from '~/server/utils/model-withheld';
import { ilikeContains } from '~/server/utils/ilike';
import { PLATFORM_REVENUE_SOURCES_SQL } from '@civitai/buzz';
import { kyselyOver } from '~/server/db/prisma-kysely';
import { isGenerationEligible } from '@civitai/shared/generation-eligibility';
import { minorContentBrowsingLevelsFlag } from '@civitai/shared/minor-content-gate';
import { minorFlagHeldOnLiftSql } from '@civitai/shared/minor-review-activity';
import { moderatorWithheldSql } from '@civitai/shared/retracted-media-tier';
import { queueModelCollectionsReindex } from '~/server/services/collection-index-sync';
import { queueModelArticlesReindex } from '~/server/services/article-cover-reindex';
import type { ArticleReader } from '~/server/services/article-read';
import {
  articleReadSelect,
  articleWithinBrowsingLevel,
  canReadArticle,
} from '~/server/services/article-read';
import type { EventViewer } from '~/server/events/event-access';
import { onStorySparkPostsHidden, onStorySparkPostsRestored } from '~/server/events/points/hooks';
import {
  coverageColumn,
  coveragePair,
  coveragePairWithReadiness,
  coveredForUserSql,
  pickCovered,
  nextCoverageEnabled,
  type CoverageAudience,
} from '~/server/services/generation/coverage-source';
import type { VersionReadiness } from '~/shared/generation/generator-readiness';
import { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import {
  recordCurrentModelOwnersSql,
  recordModelOwnershipSql,
} from '~/server/services/model-ownership.sql';
import type { ManipulateType } from 'dayjs';
import { groupBy, uniq } from 'lodash-es';
import dayjs from '~/shared/utils/dayjs';
import { publishedRangeBounds, publishedRangeError } from '~/shared/utils/published-range';
import type { SearchParams, SearchResponse } from 'meilisearch';
import type { SessionUser } from '~/types/session';
import { clickhouse, Tracker } from '~/server/clickhouse/client';
import type { BaseModelType } from '~/server/common/constants';
import {
  CacheTTL,
  constants,
  FEATURED_MODEL_COLLECTION_ID,
  MODELS_SEARCH_INDEX,
  nonCommercialBaseModels,
  normalizeMergePermissions,
} from '~/server/common/constants';
import {
  disabledBaseModelKeys,
  isBaseModelDisabled,
  isMatureRestricted,
  matureRestrictedBaseModels,
} from '@civitai/shared/basemodel2';
import {
  ImageConnectionType,
  ModelSort,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import { toApiModelFile } from '~/server/common/model-helpers';
import type { Context } from '~/server/createContext';
import { dbRead, dbWrite } from '~/server/db/client';
import { scanRatingKeptMessage } from '~/server/services/scan-rating-kept-message';
import { PUBLIC_MODEL_STATUSES } from '~/server/services/text-scan/public-content';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import {
  readPostModelVersionIdsViaKysely,
  readPostModelVersionIdsViaPrisma,
} from '~/server/services/hot-reads-7.reads';
import { readDownedModel } from '~/server/services/model-takedown-lock';
import {
  planReciprocalAssociations,
  selectNewlyAddedModelIds,
} from '~/server/services/model-association.utils';
import type { AssociationType } from '~/shared/utils/prisma/enums';
import { connectionImageExists } from '~/server/selectors/image.selector';
import { articleRegionGate, type ArticleRegionReader } from '~/server/utils/article-region';
import {
  getDbWithoutLag,
  getKyselyWithoutLag,
  preventModelVersionLagBatch,
  preventReplicationLag,
  preventReplicationLagBatch,
} from '~/server/db/db-lag-helpers';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  isTransientMeiliError,
  MeiliCallTimeoutError,
  searchClient,
  withMeili,
} from '~/server/meilisearch/client';
import { modelMetrics } from '~/server/metrics';
import { withSpan } from '~/server/utils/otel-helpers';
import {
  diffEntityChanges,
  resolveActorRole,
  stableStringify,
} from '~/server/utils/entity-change-helpers';
import { htmlEdited, moderatorActor, nameEdited } from '~/server/utils/moderator-edit-activity';
import { modelUpsertSchema } from '~/server/schema/model.schema';
import {
  dataForModelsCache,
  modelTagCache,
  modelVersionPublicDonationGoalsCache,
  modelVotableTagsCache,
  refreshHasReceivedReviews,
  userBasicCache,
  userModelCountCache,
} from '~/server/redis/caches';
import { syncReviewsOfMovedPosts } from '~/server/services/resourceReview.visibility';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { bustOfficialPinRecords } from '~/server/services/official-pin-bust';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import {
  listModelStake,
  listRecentFollows,
  listRecentlyVersionedModels,
} from '@civitai/db-queries/model';
import {
  getAllHiddenForUser,
  getUsersBlockingViewer,
} from '~/server/services/user-preferences.service';
import {
  bustModelGallerySettings,
  getCreatorGalleryHiddenUserIds,
} from '~/server/services/creator-gallery-hidden-users.service';
import type { GetAllSchema, GetByIdInput } from '~/server/schema/base.schema';
import type { ModelVersionMeta } from '~/server/schema/model-version.schema';
import type {
  GetAllModelsOutput,
  GetModelVersionsSchema,
  GetMyTrainingModelsSchema,
  LimitOnly,
  MigrateResourceToCollectionInput,
  MinorFlagSnapshot,
  ModelGallerySettingsSchema,
  ModelInput,
  ModelMeta,
  ModelUpsertInput,
  PrivateModelFromTrainingInput,
  PublishModelSchema,
  PublishPrivateModelInput,
  SetModelCollectionShowcaseInput,
  SetModelMinorInput,
  SetModelPoiInput,
  SetModelSfwOnlyInput,
  SetModelOfficialInput,
  ToggleCheckpointCoverageInput,
  ToggleModelLockInput,
  TransferModelOwnershipInput,
  UnpublishModelSchema,
} from '~/server/schema/model.schema';
import { modelFeedTagNames } from '~/shared/utils/model-feed-tags';
import { isNotTag, isTag } from '~/server/schema/tag.schema';
import {
  collectionsSearchIndex,
  imagesMetricsSearchIndex,
  modelsSearchIndex,
} from '~/server/search-index';
import type { ModelSearchIndexRecord } from '~/server/search-index/models.search-index';
import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';
import {
  associatedResourceSelect,
  modelWithDetailsSelect,
} from '~/server/selectors/model.selector';
import {
  associatedModelVisibilitySelect,
  canListAssociatedModel,
  type AssociatedModelAddons,
  type AssociatedModelVisibility,
} from '~/server/services/associated-model-visibility';
import { readModelWithDetailsViaKysely } from '~/server/services/model-details.reads';
import { readModelsWithVersionsStats } from '~/server/services/hot-reads-11.reads';
import { readSimpleModelWithOwner } from '~/server/services/hot-reads-12.reads';
import { modelFileSelect } from '~/server/selectors/modelFile.selector';
import { simpleUserSelect } from '~/server/selectors/user.selector';
import { evaluateAutoNsfw, writeAutoNsfw } from '~/server/services/auto-nsfw';
import { getServerProfanityFilter } from '~/server/services/profanity-list.service';
import { holdRestrictedVerdict } from '~/server/services/text-scan/actions/hold-restricted-verdict';
import { deleteBidsForModel, getLastAuctionReset } from '~/server/services/auction.service';
import {
  enforceBlockedBrowsingTagsForModels,
  getShowcaseImageFilterByImageLevel,
} from '~/server/services/blocked-browsing-tags.service';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { newTagNames } from '~/server/services/new-tag-names';
import { getNewCreatorUserIds } from '~/server/services/new-creators.service';
import {
  getAvailableCollectionItemsFilterForUser,
  getUserCollectionPermissionsById,
  saveItemInCollections,
} from '~/server/services/collection.service';
import {
  enqueueCollectionRebuild,
  getCollectionIdsForModelCascade,
  getCollectionIdsForModelImages,
} from '~/server/services/collection-media-index';
import {
  getCosmeticsForEntity,
  getEventDecorationsForEntity,
} from '~/server/services/cosmetic.service';
import {
  enqueueImageIngestion,
  type ImagesForModelVersions,
} from '~/server/services/image.service';
import { queueDocumentsForImageMinorChanges } from '~/server/services/image-models-reindex.service';
import {
  getImagesForModelVersion,
  getImagesForModelVersionCache,
  queueImageSearchIndexUpdate,
  deleteImages,
  ownsFeedRow,
} from '~/server/services/image.service';
import { intersectLevels, passesHold } from '~/server/utils/held-level';
import {
  assertBaseModelAttestations,
  assertNoUnattestedScopeEntry,
} from '~/server/services/base-model-attestation.service';
import { assertNonCommercialVersionsUnmonetized } from '~/server/services/non-commercial-publish.service';
import { getFilesForModelVersionCache } from '~/server/services/model-file.service';
import { queueTensorSummaryReads } from '~/server/services/tensor-metadata.service';
import { buildRepublishImageIndexTouch } from '~/server/services/model-republish-image-index.sql';
import { recordStatusAtDelete } from '~/server/services/model-status-at-delete';
import {
  expandBlurbs,
  getReferencedBlurbIds,
  reconcileBlurbReferences,
} from '~/server/services/blurb-materialize.service';
import { submitModelTextModeration } from '~/server/services/model-moderation.adapter';
import {
  summarizeTextScan,
  summarizeTextScanFlags,
  textScanLabelDetected,
  type TextScanLabelVerdict,
  type TextScanModeratorSummary,
} from '~/server/services/text-scan/moderator-summary';
import {
  TEXT_SCAN_WEB_SEARCH_LABELS,
  textScanEmEntityType,
} from '~/server/services/text-scan/mode';
import {
  POI_LOCKED_PROPERTIES,
  reassertModelPoiRestrictions,
} from '~/server/services/text-scan/actions/model-poi-minor';
import type { holdModelForLiteralRules } from '~/server/services/text-scan/actions/model-rules';
import type { NotifyTextScanRatingRaisedArgs } from '~/server/services/text-scan/notify';
import { hasOpenTextScanFlag } from '~/server/services/text-scan/flag-snapshot';
import { loadModelRulesUnpublishDetail } from '~/server/services/text-scan/model-rules';
import { checkModelRulesLiteralHold } from '~/server/services/text-scan/model-rules-hold';
import { legacyProfanityAutoNsfwApplies } from '~/server/services/text-scan/route';
import { scanEntitiesInBackground, scanModelAndRules } from '~/server/services/text-scan/submit';
import {
  bustMvCache,
  createModelVersionPostFromTraining,
  publishModelVersionsWithEarlyAccess,
  purgePublicModelShowcaseEdgeCache,
} from '~/server/services/model-version.service';
import { availabilityToRestoreAfterPublish } from '~/server/services/model-version-availability';
import {
  bustOrchestratorAirs,
  getOrchestratorVersionAirs,
} from '~/server/services/orchestrator/models';
import { withVersionAirBust } from '~/server/services/orchestrator/version-air-bust';
import { trackModActivity } from '~/server/services/moderator.service';
import { recordModelUnpublish } from '~/server/services/model-mod-activity';
import { getHighestTierSubscription } from '~/server/services/subscriptions.service';
import { getCategoryTags } from '~/server/services/system-cache';
import {
  bustUserSettings,
  deleteBasicDataForUser,
  getCosmeticsForUsers,
  getProfilePicturesForUsers,
  patchUserSettings,
} from '~/server/services/user.service';
import {
  bustFetchThroughCache,
  createCachedObject,
  fetchThroughCache,
  setFetchThroughCache,
} from '~/server/utils/cache-helpers';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { createTtlMemo } from '~/server/utils/ttl-memoize';
import { isSessionOrFullUserKey } from '~/server/services/oauth/enforce-token-scope';
import {
  anyMetricHidden,
  gateHiddenMetrics,
  getMetaMetricPrivacy,
  getUserMetricPrivacyDefaults,
  pickMetaMetricPrivacy,
  resolveModelHiddenMetrics,
  resolveVersionHiddenMetrics,
  type HiddenModelMetrics,
} from '~/server/utils/model-metric-privacy';
import {
  getValidCreatorMembershipMap,
  getUserMetricPrivacyDefaultsMap,
} from '~/server/services/creator-program.service';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwConflictError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { assertNoFailedScanFiles } from '~/server/utils/failed-scan';
import { enforceLockedProperties } from '~/server/utils/locked-properties';
import {
  buildPermissionSnapshots,
  permissionsChanged,
  writesPermissions,
} from '~/server/utils/model-permission-snapshot';
import {
  pickModerationOwnedMeta,
  pickServerOwnedMeta,
  readComFaceHeldVerdict,
  readSystemNsfwLockAt,
  SCAN_RATING_SOURCES,
  RESTORE_CANNOT_PROMOTE_KEY,
  type SERVER_OWNED_META_KEYS,
  filterModelMetaForClient,
  stripModerationOwnedMeta,
  stripServerOwnedMeta,
  systemNsfwLockMarker,
  withPrivateCannotPromote,
  withStoredPublishKeys,
} from '~/server/utils/minor-flag-meta';
import { moderatorRuledNsfwSince } from '~/server/services/rating-review.entities';
import {
  comFaceIntentMetaAfterModeratorUnlock,
  comFaceIntentTextHash,
  getOwnTriggerWords,
} from '~/server/services/model-com-face-intent.service';
import {
  buildGetAllModelImages,
  filterImagesForViewer,
  GET_ALL_IMAGES_PER_MODEL,
} from '~/server/utils/model-getall-images';
import {
  DEFAULT_PAGE_SIZE,
  getCursorClauses,
  getPagination,
  getPagingData,
} from '~/server/utils/pagination-helpers';
import {
  allBrowsingLevelsFlag,
  heldGalleryLevel,
  nsfwBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
  savedGalleryLevel,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import type { CommercialUse, DomainColor, ModelType } from '~/shared/utils/prisma/enums';
import {
  AuctionType,
  Availability,
  EntityType,
  MetricTimeframe,
  ModelModifier,
  ModelStatus,
  ModelUploadType,
  TagTarget,
} from '~/shared/utils/prisma/enums';
import { decreaseDate } from '~/utils/date-helpers';
import { OWNER_ONLY_LISTING_AVAILABILITY } from '~/server/utils/listing-availability';
import { isPaidAccessActive } from '@civitai/buzz';
import {
  bustPaidAccessCache,
  getPaidAccess,
  getPublicPaidAccessForModelVersions,
  getAllPaidModelIds,
  getModelPaidAccessGates,
} from '~/server/services/paid-access.service';
import {
  freePublishedVersionExistsSql,
  paidAccessLiveSql,
  paidAccessPriceSql,
} from '~/server/services/paid-access-sql';
import { linkedTargetListableSql } from '~/server/services/linked-component-sql';
import { prepareFile } from '~/utils/file-helpers';
import { fromJson, toJson } from '~/utils/json-helpers';
import { deleteModelFileObjects } from '~/utils/s3-utils';
import { deregisterFileLocationsBatch } from '~/utils/storage-resolver';
import { isDefined } from '~/utils/type-guards';
import type {
  GetAssociatedResourcesInput,
  GetModelsWithCategoriesSchema,
  SetAssociatedResourcesInput,
  SetModelsCategoryInput,
} from './../schema/model.schema';
import { Flags } from '~/shared/utils/flags';
import {
  hasCompleteSfwFace,
  hoistCoverImage,
  imagesForFace,
  normalizeSfwFaceInput,
  apiModelFaceSite,
  modelFaceSite,
  pickCoverImageId,
  servedFaceOf,
  servedModelFace,
  servedModelText,
  showsSfwFace,
  type ModelFaceSite,
} from '~/shared/utils/model-sfw-face';
import { isModelWithheld } from '~/shared/utils/model-withhold';
import { ownerViewOrModerator } from '~/server/auth/full-user-credential';
import { canViewPoiModel, canViewPostOnModel } from '~/server/utils/poi-model-visibility';
import {
  updateModelNsfwLevels,
  updateModelVersionNsfwLevels,
} from '~/server/services/nsfwLevels.service';
import {
  linkModelDescriptionImages,
  linkModelDescriptionInTx,
  prepareModelDescriptionSave,
  servedModelDescriptions,
  type ModelDescriptionField,
} from '~/server/services/model-description-images.service';
import type { ReportListedViewer } from '~/server/services/report-listed-visibility';
import { assertCoverImagesValid, getCoverImages } from '~/server/services/model-cover.service';
import {
  showcaseSiteForBrowsingLevel,
  siteForCoverId,
} from '~/shared/constants/version-showcase.constants';
import {
  assertSfwFaceSafe,
  type ModelFaceRow,
  servedNamesForModels,
} from '~/server/services/model-sfw-face.service';
import {
  hasSfwFaceParts,
  losesSfwFace,
  sfwFaceStamp,
} from '~/server/services/model-sfw-face-stamp';
import {
  faceLossNotice as heldVerdictNotice,
  queueComFaceRecheck,
  queueComFaceRestore,
  rescanTextAfterFaceLoss,
} from '~/server/services/model-com-face-recheck.service';
import {
  ModelVersionFlag,
  isGenerationDisabled,
  isWeightsLocked,
  toPublicApiVersionFlags,
} from '~/shared/constants/model-version-flags.constants';
import {
  isModelNameTooLong,
  MODEL_NAME_TOO_LONG_MESSAGE,
  truncateModelName,
} from '~/shared/constants/model-name.constants';
import { pgDbRead } from '~/server/db/pgDb';
import { asJsonbObjectSql } from '~/server/utils/jsonb-object';
import { SYSTEM_NSFW_LOCK_META_KEY } from '@civitai/shared/rating-review';

/** Also recomputes the model's level when the link may have changed it. Never throws: the save stands. */
async function linkAndIngestModelDescriptionImages(
  args: Parameters<typeof linkModelDescriptionImages>[0]
) {
  const { toIngest: images, levelMayChange } = await linkModelDescriptionImages(args);
  try {
    enqueueImageIngestion({
      images,
      name: 'model-description-image-ingest',
      userId: args.editorId,
    });
  } catch (error) {
    handleLogError(error as Error, 'model-description-image-ingest', { modelId: args.modelId });
  }
  if (levelMayChange)
    await updateModelNsfwLevels([args.modelId]).catch((error) =>
      handleLogError(error as Error, 'model-description-image-level', { modelId: args.modelId })
    );
}

export const getModel = async <TSelect extends Prisma.ModelSelect>({
  id,
  user,
  select,
}: GetByIdInput & {
  user?: SessionUser;
  select: TSelect;
}) => {
  // The model page's read (`getModelHandler`, the only caller passing this select) goes through
  // Kysely, in the same shape, on the client the same lag decision picks: `getKyselyWithoutLag` is
  // `getDbWithoutLag`'s twin. Every other select reads through Prisma below.
  if ((select as Prisma.ModelSelect) === modelWithDetailsSelect) {
    const model = await readModelWithDetailsViaKysely(await getKyselyWithoutLag('model', id), id);
    return model as unknown as Awaited<ReturnType<typeof findModel<TSelect>>>;
  }
  return findModel(id, select);
};

async function findModel<TSelect extends Prisma.ModelSelect>(id: number, select: TSelect) {
  const db = await getDbWithoutLag('model', id);
  const result = await db.model.findFirst({
    where: {
      id,
    },
    select,
  });

  return result;
}

type ModelRaw = {
  id: number;
  name: string;
  meta?: ModelMeta | null;
  description?: string | null;
  sfwName: string | null;
  sfwDescription?: string | null;
  coverImageId: number | null;
  sfwCoverImageId: number | null;
  type: ModelType;
  poi?: boolean;
  minor?: boolean;
  sfwOnly?: boolean;
  nsfw: boolean;
  nsfwLevel: number;
  // The model's own level; `nsfwLevel` is the metric table's copy, per base model on one path.
  modelNsfwLevel: number;
  allowNoCredit?: boolean;
  allowCommercialUse?: CommercialUse[];
  allowDerivatives?: boolean;
  allowDifferentLicense?: boolean;
  status: string;
  createdAt: Date;
  lastVersionAt: Date;
  publishedAt: Date | null;
  locked: boolean;
  earlyAccessDeadline: Date | null;
  hasActivePaidAccess: boolean;
  mode: string;
  rank: {
    downloadCount: number;
    thumbsUpCount: number;
    thumbsDownCount: number;
    commentCount: number;
    collectedCount: number;
    tippedAmountCount: number;
  };
  tagsOnModels: {
    tagId: number;
    name: string;
  }[];
  hashes: {
    hash: string;
  }[];
  modelVersions: {
    id: number;
    name: string;
    earlyAccessTimeFrame: number;
    baseModel: string;
    baseModelType: BaseModelType;
    createdAt: Date;
    trainingStatus: string;
    trainedWords?: string[];
    publishedAt: Date | null;
    status: ModelStatus;
    covered: boolean;
    flags: number;
  }[];
  userId: number;
  cosmetic?: ContentDecorationCosmetic | null;
  availability?: Availability;
};

/**
 * IMPORTANT: When modifying filters in this function, ensure both query paths
 * (standard ModelMetric and ModelBaseModelMetric) apply the same filters.
 * The base model metrics path (when useBaseModelMetrics=true) combines mbmAND and AND arrays.
 *
 * Test endpoint: GET /api/internal/test-model-feed-filters?token=<JOB_TOKEN>
 * Run after changes to verify filters work correctly with baseModel filtering.
 */

export async function getActiveEarlyAccessModelIds(): Promise<number[]> {
  const rows = await dbRead.$queryRaw<{ modelId: number }[]>`
    SELECT DISTINCT mv."modelId"
    FROM "PaidAccess" pa
    JOIN "ModelVersion" mv ON mv.id = pa."entityId"
    WHERE pa."entityType" = 'ModelVersion' AND pa."endsAt" > NOW()
      AND mv.status = 'Published'::"ModelStatus"
  `;
  return rows.map((r) => Number(r.modelId));
}

// Permanent gates only. `timeframeDays IS NULL` is the discriminator, not `endsAt`:
// a timed gate carries a NULL `endsAt` until it is materialized at publish, so
// keying off `endsAt` would sweep in pending early access. The rule is owned by
// `paid-access.service.ts` — change it there and here together.
export async function getPermanentPaidAccessModelIds(): Promise<number[]> {
  const rows = await dbRead.$queryRaw<{ modelId: number }[]>`
    SELECT DISTINCT mv."modelId"
    FROM "PaidAccess" pa
    JOIN "ModelVersion" mv ON mv.id = pa."entityId"
    WHERE pa."entityType" = 'ModelVersion' AND pa."timeframeDays" IS NULL
      AND mv.status = 'Published'::"ModelStatus"
  `;
  return rows.map((r) => Number(r.modelId));
}

/**
 * A flagged model, unless a Model rules takedown flagged it: that is ruled on in the model rule matches queue.
 * A JSON-null `modelRules` is no takedown, so it stays listed, as it does in the Prisma `AnyNull` filter.
 */
export const MODEL_NEEDS_REVIEW_WITHOUT_RULES_SQL = Prisma.sql`(m."meta"->>'needsReview' = 'true'
          AND (m."meta"->'modelRules' IS NULL OR m."meta"->'modelRules' = 'null'::jsonb))`;

/** A feed card's Create: the model page's coverage rule when the caller passed the viewer's audience. */
export function feedVersionCanGenerate({
  version,
  modelType,
  next,
  coverage,
  readiness,
}: {
  version: { covered: boolean; coveredNext: boolean; baseModel?: string; flags?: number };
  modelType: ModelType;
  next: boolean;
  coverage?: CoverageAudience;
  readiness?: VersionReadiness;
}) {
  return isGenerationEligible({
    ...(coverage
      ? coveragePairWithReadiness(version, readiness, next, {
          member: coverage.member,
          isCheckpoint: modelType === 'Checkpoint',
        })
      : coveragePair(version, next)),
    baseModel: version.baseModel ?? '',
    modelType,
    flags: version.flags ?? 0,
  });
}

export const getModelsRaw = async ({
  input,
  include,
  user: sessionUser,
  domain,
  site,
  ignoreBrowsingAddons,
  ownerUserId,
  publicVersionsOnly,
  onlyModelIds,
  excludeModelIds,
  _forceBaseModelMetrics,
  eventDecorationViewer,
  faceBrowsingLevel,
  coverage,
  includeWithheld,
  ownerView = true,
}: {
  /**
   * Whether `user` reads their own taken-down and POI models as their owner: a session or a
   * full-access key (`isSessionOrFullUserKey`). Their own drafts follow `user` either way.
   */
  ownerView?: boolean;
  input: Omit<GetAllModelsOutput, 'limit' | 'page'> & {
    take?: number;
    skip?: number;
  };
  // Request color, used to pick which "new & upcoming" board backs `newCreators`.
  domain?: DomainColor;
  /** The request's face site (`modelFaceReader`), which an unknown host resolves to .com. */
  site?: ModelFaceSite;
  include?: Array<'details' | 'cosmetics'>;
  user?: { id: number; isModerator?: boolean; username?: string };
  /**
   * Drop the addon-derived discovery exclusions — for by-id lookups, whose
   * `browsingLevel` is a permission ceiling rather than viewer intent.
   * Deliberately a sibling of `input` (not a field on it) so it can never arrive
   * from parsed query params.
   */
  ignoreBrowsingAddons?: boolean;
  /**
   * Restrict to models owned by this user id — the block catalog's `owner=mine`, taken from a
   * verified token. A sibling of `input` for the same reason as `ignoreBrowsingAddons`, and kept
   * apart from the `username` filter, which serves profile views: that one throws NotFound for an
   * unknown name and changes `hidePrivateModels` below. This is a filter only; it grants the owner
   * nothing a stranger would not see.
   */
  ownerUserId?: number;
  /** Keep only Public-availability versions, whatever `hidePrivateModels` resolves to. */
  publicVersionsOnly?: boolean;
  /**
   * Restrict to / drop these model ids — the browse feed's official-checkpoint pin. Unlike
   * `input.ids`, neither relaxes `hidePrivateModels`, so the pinned rows pass every feed filter.
   */
  onlyModelIds?: number[];
  excludeModelIds?: number[];
  /**
   * The level that picks each model's .com or .red face when `input.browsingLevel` is a content
   * filter rather than the viewer's (the featured block queries every level, then shows SFW only).
   */
  faceBrowsingLevel?: number;
  /** For testing only: force the ModelBaseModelMetric query path regardless of feature flag */
  _forceBaseModelMetrics?: boolean;
  // Who sees event decorations before launch (see getEventDecorationsForEntity). Set only by
  // routes whose response is never cached for another viewer.
  eventDecorationViewer?: EventViewer;
  /**
   * The viewer's `coverageAudience`, which narrows generation coverage for free accounts. Set only
   * by routes whose response is never cached for another viewer; omitted, every viewer gets the
   * audience-blind answer.
   */
  coverage?: CoverageAudience;
  /**
   * Keep taken-down models listed. No Node caller sets it now: the v1 by-id route it existed for is
   * served by the Go feed service (feed-go's `ServeDetail` sets `IncludeWithheld`). A sibling of
   * `input` so it can never arrive from parsed query params.
   */
  includeWithheld?: boolean;
}) => {
  // Ahead of every early empty return below, including the Meilisearch no-hits one: the point of
  // throwing rather than falling back is that the misuse is legible, and an empty page hides it.
  if (input.sort === ModelSort.RecentlyAdded && !input.collectionId) {
    throw throwBadRequestError('Recently Added sort requires a collectionId');
  }
  const publishedError = publishedRangeError({
    from: input.publishedFrom,
    to: input.publishedTo,
  });
  if (publishedError) throw throwBadRequestError(publishedError);

  const blockedEnforcement = await enforceBlockedBrowsingTagsForModels(
    input,
    {
      id: sessionUser?.id,
      username: sessionUser?.username,
      isModerator: sessionUser?.isModerator,
    },
    { ignoreBrowsingAddons }
  );
  if (blockedEnforcement.emptyResult) return { items: [], isPrivate: false };

  const {
    user,
    take,
    cursor,
    query,
    followed,
    newCreators,
    archived,
    tag,
    tagname,
    username,
    baseModels,
    types,
    sort,
    period,
    periodMode,
    publishedFrom,
    publishedTo,
    hidden,
    checkpointType,
    status,
    allowNoCredit,
    allowDifferentLicense,
    allowDerivatives,
    allowCommercialUse,
    ids,
    earlyAccess,
    paidAccess,
    hidePaid,
    onSale,
    priceMin,
    priceMax,
    supportsGeneration,
    downloadable,
    fromPlatform,
    needsReview,
    collectionId,
    fileFormats,
    modelVersionIds,
    browsingLevel,
    excludedUserIds,
    collectionTagId,
    availability,
    disablePoi,
    disableMinor,
    isFeatured,
    poiOnly,
    minorOnly,
    downloadDisabled,
  } = input;

  // A creator's own list or a collection matches the name in SQL (below), not in the index: the index
  // answers the site-wide top `take` hits, which rarely include that list's models.
  const nameQuery = query && (username || user || collectionId) && !ids ? query : undefined;

  // TODO yes, this will not work with pagination. dont have time to adjust the cursor for both dbs.
  let searchModelIds: number[] = [];
  if (query && !nameQuery && searchClient && (!ids || ids.length === 0)) {
    const request: SearchParams = {
      limit: take ?? 100,
      filter: [
        browsingLevel
          ? `nsfwLevel IN [${Flags.instanceToArray(browsingLevel).join(',')}]`
          : undefined,
      ].filter(isDefined),
    };

    // Wrap the SDK call under withMeili('search', ...) so a backend brownout
    // is bounded by MEILI_CALL_TIMEOUT_MS instead of bleeding the event loop
    // until Traefik's 30s router timeout — same cascade pattern that bit
    // image.getInfinite (PR #2351). Translate the timeout to a TRPCError
    // TIMEOUT here (vs at each controller) so every getModelsRaw caller
    // — models.getAll, recommenders, associated-resources, etc. — fails fast
    // with a 408 instead of hanging on a slow Meili.
    // searchClient was null-checked on the outer if; pin a local non-null
    // reference so TS narrowing survives the closure boundary.
    const client = searchClient;
    let results: SearchResponse<ModelSearchIndexRecord>;
    try {
      results = await withMeili('search', () =>
        client.index(MODELS_SEARCH_INDEX).search(query, request)
      );
    } catch (err) {
      // Widened from `instanceof MeiliCallTimeoutError` to isTransientMeiliError
      // (same fix as /api/v1/models' resolveModelSearchIds + #2972's user
      // search). getModelsRaw is the search path behind the models feed read
      // (getModelsFeed); its timeout-wrapper only caught civitai's own
      // MeiliCallTimeoutError. A Meilisearch brownout ALSO throws the SDK's own
      // transient types (MeiliSearchCommunicationError 408/429/5xx,
      // MeiliSearchApiError gateway 502/503/504, network ECONNRESET, …), which
      // fell through `throw err` → getModelsFeed's throwDbError
      // wrapped them as TRPCError INTERNAL_SERVER_ERROR → a 500 (invisible in
      // Axiom). Converting them to SERVICE_UNAVAILABLE here surfaces a transient
      // brownout as a retryable 503 through getModelsFeed's
      // `if (error instanceof TRPCError) throw error` (which re-throws it
      // unchanged). Non-transient errors (malformed filter / auth / real app
      // bug) are NOT matched and still surface as their real status.
      if (isTransientMeiliError(err)) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Model search is temporarily overloaded — please retry.',
          cause: err,
        });
      }
      throw err;
    }

    // console.log(results.hits);
    searchModelIds = results.hits.map((m) => m.id);
    if (!searchModelIds.length) {
      return {
        items: [],
        isPrivate: false,
      };
    }
  }

  let pending = input.pending;
  const hasDraftModels = status?.includes(ModelStatus.Draft);

  if (hasDraftModels) {
    pending = true;
  }

  const includeDetails = !!include?.includes('details');
  const includeCosmetics = !!include?.includes('cosmetics');

  function ifDetails(sql: TemplateStringsArray) {
    return includeDetails ? Prisma.raw(sql[0]) : Prisma.empty;
  }

  let isPrivate = false;
  const AND: Prisma.Sql[] = [];
  let collectionJoin = Prisma.empty;

  const userId = sessionUser?.id;
  const isModerator = sessionUser?.isModerator ?? false;
  const moderationOwnerId = ownerViewOrModerator(sessionUser, ownerView)?.id;

  // Determine which query path to use for base model filtering
  // When using base model metrics, we JOIN ModelBaseModelMetric and use mbm.* for denormalized fields
  const useBaseModelMetrics =
    baseModels?.length && (_forceBaseModelMetrics ?? (await isFlipt('base-model-feed-metrics')));

  // Multi-baseModel + Newest/Oldest sort gets a special path: the legacy aggregate
  // subquery scans every "ModelBaseModelMetric" row matching the requested base
  // models BEFORE the cursor predicate can be applied (since the cursor lives on
  // mm."lastVersionAt"). On production this is ~2.8s/query at deep cursors. The
  // new path drives from "ModelMetric" using its feed_newest / feed_oldest / feed_hot
  // covering index, semi-joins to "ModelBaseModelMetric" via EXISTS, and pulls
  // the per-base-model rank sums via LATERAL aggregate that fires only for the
  // LIMIT survivors.
  // Newest, Oldest and Hot all order on a ModelMetric column, so driving from ModelMetric
  // lets its index seek and the cursor push down. The aggregate path below has to scan every
  // matching ModelBaseModelMetric row first. Measurements: docs/model-feed-hot-ranking.md §10.
  const useModelMetricDrivenMultiBmPath =
    !!useBaseModelMetrics &&
    (baseModels?.length ?? 0) > 1 &&
    (sort === ModelSort.Newest || sort === ModelSort.Oldest || sort === ModelSort.Hot);

  // Dynamic alias: 'mbm' for ModelBaseModelMetric path, 'mm' for standard ModelMetric path
  // pSql is used for columns denormalized on both tables (status, nsfwLevel, availability, mode, minor, poi)
  // mm.* is still used for ModelMetric-only columns (userId, lastVersionAt, commentCount, collectedCount, etc.)
  //
  // The newest/oldest multi-bm path drives from mm and only references mbm for the
  // per-base-model rank sums (downloadCount, thumbsUpCount). All other denormalized
  // columns come from mm so the feed_newest / feed_oldest / feed_hot covering index is fully
  // exploited (filters are applied during the index scan, not after).
  const pAlias = useBaseModelMetrics && !useModelMetricDrivenMultiBmPath ? 'mbm' : 'mm';
  const pSql = Prisma.raw(pAlias);

  // For the SELECT-list rank fields, the per-base-model sums must come from mbm
  // (the ModelBaseModelMetric driver in the legacy paths, or the LATERAL alias in
  // the new path). Other paths can keep using `${pSql}` directly.
  const rankPSql = useModelMetricDrivenMultiBmPath ? Prisma.raw('mbm') : pSql;

  if (searchModelIds.length) {
    AND.push(Prisma.sql`mm."modelId" IN (${Prisma.join(searchModelIds, ',')})`);
  }

  const hidePrivateModels = !ids && !username && !user && !followed && !collectionId;

  if (!archived) {
    AND.push(
      Prisma.sql`(${pSql}."mode" IS NULL OR ${pSql}."mode" != ${ModelModifier.Archived}::"ModelModifier")`
    );
  }
  if (!includeWithheld) {
    AND.push(
      modelNotWithheldSql({
        mode: Prisma.sql`${pSql}."mode"`,
        ownerId: Prisma.raw('mm."userId"'),
        signedIn: !!moderationOwnerId,
        viewerId: moderationOwnerId,
        isModerator,
      })
    );
  }

  if (disablePoi) {
    AND.push(Prisma.sql`(${pSql}."poi" = false OR mm."userId" = ${moderationOwnerId})`);
  }
  if (disableMinor) {
    AND.push(
      moderationOwnerId
        ? Prisma.sql`(${pSql}."minor" = false OR mm."userId" = ${moderationOwnerId})`
        : Prisma.sql`${pSql}."minor" = false`
    );
  }
  if (input.excludedTagIds?.length) {
    const notExcluded = Prisma.sql`NOT EXISTS (
      SELECT 1 FROM "TagsOnModels" tom
      WHERE tom."modelId" = m."id"
        AND tom."tagId" IN (${Prisma.join([...new Set(input.excludedTagIds)])})
    )`;
    AND.push(userId ? Prisma.sql`(${notExcluded} OR m."userId" = ${userId})` : notExcluded);
  }

  if (isModerator) {
    if (poiOnly) {
      AND.push(Prisma.sql`${pSql}."poi" = true`);
    }
    if (minorOnly) {
      AND.push(Prisma.sql`${pSql}."minor" = true`);
    }
  }

  if (needsReview && sessionUser?.isModerator) {
    AND.push(Prisma.sql`
      (
        ${MODEL_NEEDS_REVIEW_WITHOUT_RULES_SQL}
        OR
        EXISTS (
          SELECT 1 FROM "ModelVersion" mv
          WHERE mv."modelId" = m."id"
            AND mv."meta"->>'needsReview' = 'true'
        )
      )
    `);

    isPrivate = true;
  }

  const tagNames = modelFeedTagNames({ tag, tagname });
  if (tagNames.length) {
    const tags = await dbRead.tag.findMany({
      where: { name: { in: tagNames } },
      select: { id: true },
    });
    // One name no tag has adds no filter, as it always has; among several, no model carries it.
    if (tagNames.length > 1 && tags.length < tagNames.length)
      return { items: [], isPrivate: false };

    for (const { id } of tags) {
      AND.push(
        Prisma.sql`EXISTS (
            SELECT 1 FROM "TagsOnModels" tom
            WHERE tom."modelId" = m."id" AND tom."tagId" = ${id}
          )`
      );
    }
  }

  if (fromPlatform) {
    AND.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "ModelVersion" mv
      WHERE mv."trainingStatus" IS NOT NULL AND mv."modelId" = m."id"
    )`);
  }

  let listedUserId: number | undefined;
  if (username || user) {
    const userFindArgs = { where: { username: (username || user) ?? '' }, select: { id: true } };
    const targetUser =
      (await dbRead.user.findUnique(userFindArgs)) ?? (await dbWrite.user.findUnique(userFindArgs));

    if (!targetUser) throw throwNotFoundError('User not found');
    listedUserId = targetUser.id;

    AND.push(Prisma.sql`mm."userId" = ${targetUser.id}`);
  }
  if (nameQuery) AND.push(Prisma.sql`m."name" ILIKE ${ilikeContains(nameQuery)}`);

  // Kept on ModelMetric, not Model: the deployed database indexes ModelMetric."userId" too (not
  // declared in this repo's DDL), and m."userId" measured several times slower for prolific owners
  // on Newest and Highest Rated (faster in one base-model-filtered case of the eight measured).
  if (ownerUserId !== undefined) AND.push(Prisma.sql`mm."userId" = ${ownerUserId}`);

  if (types?.length) {
    AND.push(Prisma.sql`m.type = ANY(ARRAY[${Prisma.join(types)}]::"ModelType"[])`);
  }

  if (hidden && sessionUser?.id) {
    AND.push(
      Prisma.sql`EXISTS (
          SELECT 1 FROM "ModelEngagement" e
          WHERE e."modelId" = mm."modelId" AND e."userId" = ${sessionUser?.id} AND e."type" = 'Hide'::"ModelEngagementType")
        `
    );
  }

  if (followed && sessionUser?.id) {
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

    if (!followedUsersIds.length) {
      // Return no results.
      AND.push(Prisma.sql`1 = 0`);
    } else {
      AND.push(Prisma.sql`mm."userId" IN (${Prisma.join(followedUsersIds, ',')})`);
    }

    isPrivate = true;
  }

  // Creators on the "new & upcoming" board. Global per domain rather than per
  // viewer, so unlike `followed` it doesn't mark the query private. An unpopulated
  // board returns nothing rather than degrading to the unfiltered feed.
  if (newCreators) {
    const newCreatorIds = await getNewCreatorUserIds({ entity: 'models', domain });
    AND.push(
      newCreatorIds.length
        ? Prisma.sql`mm."userId" IN (${Prisma.join(newCreatorIds, ',')})`
        : Prisma.sql`1 = 0`
    );
  }

  // Base model filtering:
  // - Standard path: EXISTS subquery on ModelVersion
  // - Base model metrics, single base model: direct equality on mbm."baseModel" (preserves index scan)
  // - Base model metrics, multiple base models, Newest/Oldest sort: EXISTS semi-join
  //   on ModelBaseModelMetric (planner-friendly, lets the ModelMetric feed index drive)
  // - Base model metrics, multiple base models, per-base-model-stat sort: filter is
  //   inside the FROM subquery (see fromClause)
  if (baseModels?.length && !useBaseModelMetrics) {
    AND.push(
      Prisma.sql`EXISTS (
          SELECT 1 FROM "ModelVersion" mv
          WHERE mv."modelId" = m."id"
            AND mv."baseModel" IN (${Prisma.join(baseModels, ',')})
        )`
    );
  } else if (useBaseModelMetrics && baseModels!.length === 1) {
    // Single base model: filter in WHERE clause so covering indexes can be fully utilized
    AND.push(Prisma.sql`mbm."baseModel" = ${baseModels![0]}`);
  } else if (useModelMetricDrivenMultiBmPath) {
    // Multi-base-model + lastVersionAt sort: semi-join via EXISTS so the planner
    // keeps the ModelMetric feed index as the driver. The PK on
    // (modelId, baseModel) makes this lookup index-only.
    AND.push(
      Prisma.sql`EXISTS (
          SELECT 1 FROM "ModelBaseModelMetric" mbmm
          WHERE mbmm."modelId" = mm."modelId"
            AND mbmm."baseModel" IN (${Prisma.join(baseModels!, ',')})
        )`
    );
  }

  if (period && period !== MetricTimeframe.AllTime && periodMode !== 'stats') {
    AND.push(
      Prisma.sql`(mm."lastVersionAt" >= ${decreaseDate(
        new Date(),
        1,
        period.toLowerCase() as ManipulateType
      )})`
    );
  }
  const published = publishedRangeBounds({ from: publishedFrom, to: publishedTo });
  if (published.gte) AND.push(Prisma.sql`m."publishedAt" >= ${published.gte}`);
  if (published.lt) AND.push(Prisma.sql`m."publishedAt" < ${published.lt}`);
  // If the user is not a moderator, only show published models
  if (!sessionUser?.isModerator || !status?.length) {
    AND.push(Prisma.sql`${pSql}."status" = ${ModelStatus.Published}::"ModelStatus"`);
  } else if (sessionUser?.isModerator) {
    if (status?.includes(ModelStatus.Unpublished)) status.push(ModelStatus.UnpublishedViolation);
    AND.push(
      Prisma.sql`${pSql}."status" IN (${Prisma.raw(
        status.map((s) => `'${s}'::"ModelStatus"`).join(',')
      )})`
    );

    isPrivate = true;
  }

  // Filter by model permissions
  if (allowCommercialUse && allowCommercialUse.length > 0) {
    // getEffectiveCommercialUse: a model whose card version is on a non-commercial base allows [None]
    // whatever it stores. The card shows the first published version the version filters below keep
    // (Public only, baseModels, modelVersionIds). Keep in sync with feed-go modelfeed/query.go and
    // v1models/raw.go.
    const stored = Prisma.sql`m."allowCommercialUse" && ARRAY[${Prisma.join(
      allowCommercialUse,
      ','
    )}]::"CommercialUse"[]`;
    const shownVersion = [
      Prisma.sql`lv."modelId" = m.id AND lv.status = 'Published'::"ModelStatus"`,
    ];
    if (hidePrivateModels || publicVersionsOnly)
      shownVersion.push(Prisma.sql`lv.availability = 'Public'::"Availability"`);
    if (baseModels?.length)
      shownVersion.push(Prisma.sql`lv."baseModel" IN (${Prisma.join(baseModels, ',')})`);
    if (modelVersionIds?.length)
      shownVersion.push(Prisma.sql`lv.id IN (${Prisma.join(modelVersionIds, ',')})`);
    const nonCommercialBase = Prisma.sql`COALESCE((
        SELECT lv."baseModel" FROM "ModelVersion" lv
        WHERE ${Prisma.join(shownVersion, ' AND ')}
        ORDER BY lv.index LIMIT 1
      ) = ANY(ARRAY[${Prisma.join(nonCommercialBaseModels, ',')}]::text[]), false)`;
    AND.push(
      allowCommercialUse.includes('None')
        ? Prisma.sql`(${nonCommercialBase} OR ${stored})`
        : Prisma.sql`(NOT ${nonCommercialBase} AND ${stored})`
    );
  }

  if (allowDerivatives !== undefined)
    AND.push(Prisma.sql`m."allowDerivatives" = ${allowDerivatives}`);
  // Same rule as allowsDifferentLicenseOnMerges: the term means nothing while merges are off.
  if (allowDifferentLicense !== undefined)
    AND.push(
      Prisma.sql`(m."allowDifferentLicense" AND m."allowDerivatives") = ${allowDifferentLicense}`
    );
  if (allowNoCredit !== undefined) AND.push(Prisma.sql`m."allowNoCredit" = ${allowNoCredit}`);

  if (!!ids?.length) AND.push(Prisma.sql`mm."modelId" IN (${Prisma.join(ids, ',')})`);
  if (onlyModelIds?.length)
    AND.push(Prisma.sql`mm."modelId" IN (${Prisma.join(onlyModelIds, ',')})`);
  if (excludeModelIds?.length)
    AND.push(Prisma.sql`mm."modelId" NOT IN (${Prisma.join(excludeModelIds, ',')})`);

  if (!!modelVersionIds?.length) {
    AND.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "ModelVersion" mv
      WHERE mv."id" IN (${Prisma.join(modelVersionIds, ',')})
        AND mv."modelId" = mm."modelId"
    )`);
  }

  if (checkpointType && (!types?.length || types?.includes('Checkpoint'))) {
    const TypeOr: Prisma.Sql[] = [
      Prisma.sql`m."checkpointType" = ${checkpointType}::"CheckpointType"`,
    ];

    const otherTypes = (types ?? []).filter((t) => t !== 'Checkpoint');

    if (otherTypes?.length) {
      TypeOr.push(
        Prisma.sql`m."type" IN (${Prisma.raw(
          otherTypes.map((t) => `'${t}'::"ModelType"`).join(',')
        )})`
      );
    } else TypeOr.push(Prisma.sql`m."type" != 'Checkpoint'`);

    AND.push(Prisma.sql`(${Prisma.join(TypeOr, ' OR ')})`);
  }

  if (earlyAccess) {
    AND.push(
      Prisma.sql`EXISTS (
        SELECT 1 FROM "PaidAccess" pa
        JOIN "ModelVersion" pamv ON pamv.id = pa."entityId"
        WHERE pa."entityType" = 'ModelVersion' AND pamv."modelId" = m.id
          AND pamv.status = 'Published'::"ModelStatus" AND pa."endsAt" > NOW()
      )`
    );
  }
  if (paidAccess) {
    AND.push(
      Prisma.sql`EXISTS (
        SELECT 1 FROM "PaidAccess" pa
        JOIN "ModelVersion" pamv ON pamv.id = pa."entityId"
        WHERE pa."entityType" = 'ModelVersion' AND pamv."modelId" = m.id
          AND pamv.status = 'Published'::"ModelStatus" AND pa."timeframeDays" IS NULL
      )`
    );
  }
  if (hidePaid) {
    // NOT EXISTS rather than an id list: the gated set is ~3k models and grows ~2.5k/month, and this
    // keeps the probe on PaidAccess_pkey. Measured 1.09ms -> 2.06ms on a p50 feed page; the planner
    // places it above every other predicate, so it only sees rows that already survived them.
    // The OR arm runs only for a gated model, and keeps it when it has a free version to show.
    AND.push(
      Prisma.sql`(NOT EXISTS (
        SELECT 1 FROM "PaidAccess" pa
        JOIN "ModelVersion" mv ON mv.id = pa."entityId"
        WHERE ${paidAccessLiveSql}
          AND mv."modelId" = m.id
      ) OR ${freePublishedVersionExistsSql(Prisma.sql`m.id`, {
        publicOnly: hidePrivateModels || !!publicVersionsOnly,
      })})`
    );
  }
  if (onSale) {
    // A sale prices a PERMANENT gate only (timeframeDays IS NULL), matching the resolver — a version in a
    // timed early-access window is never discounted, so listing it as on sale would be a lie the price
    // page then contradicts. Ownership is re-checked here for the same reason the resolver does it: sales
    // are authored in another application.
    AND.push(
      Prisma.sql`EXISTS (
        SELECT 1 FROM "ModelVersionSaleItem" si
        JOIN "ModelVersionSale" s ON s.id = si."saleId"
        JOIN "ModelVersion" smv ON smv.id = si."modelVersionId"
        JOIN "PaidAccess" spa ON spa."entityType" = 'ModelVersion' AND spa."entityId" = smv.id
        WHERE smv."modelId" = m.id
          AND smv.status = 'Published'::"ModelStatus"
          AND spa."timeframeDays" IS NULL
          AND s."userId" = m."userId"
          AND s."startsAt" <= NOW() AND s."endsAt" > NOW()
          AND (s."canceledAt" IS NULL OR s."canceledAt" > NOW())
      )`
    );
  }
  if (priceMin || priceMax != null) {
    // Any live gate, timed or permanent, on a published version priced in range (the paidAccess
    // filter takes permanent gates only). List price: a sale is not applied. Without a minimum a free
    // published version is a price of 0. Both arms see the versions the feed shows (publicOnly).
    const publicOnly = hidePrivateModels || !!publicVersionsOnly;
    const bounds = [
      priceMin ? Prisma.sql`${paidAccessPriceSql} >= ${priceMin}` : undefined,
      priceMax != null ? Prisma.sql`${paidAccessPriceSql} <= ${priceMax}` : undefined,
    ].filter(isDefined);
    const gatedInRange = Prisma.sql`EXISTS (
        SELECT 1 FROM "PaidAccess" pa
        JOIN "ModelVersion" mv ON mv.id = pa."entityId"
        WHERE ${paidAccessLiveSql}
          AND mv."modelId" = m.id
          ${publicOnly ? Prisma.sql`AND mv.availability = 'Public'::"Availability"` : Prisma.empty}
          AND ${Prisma.join(bounds, ' AND ')}
      )`;
    AND.push(
      priceMin
        ? gatedInRange
        : Prisma.sql`(${freePublishedVersionExistsSql(Prisma.sql`m.id`, {
            publicOnly,
          })} OR ${gatedInRange})`
    );
  }
  if (availability) {
    // Private models are listed only to their owner and moderators.
    const ownListing = !!sessionUser && listedUserId === sessionUser.id;
    if (availability === Availability.Private && !(ownListing || isModerator)) {
      throw throwAuthorizationError();
    }

    AND.push(Prisma.sql`${pSql}."availability" = ${availability}::"Availability"`);
  } else if (!isModerator) {
    // Makes it so that our feeds never contain private stuff by default.
    AND.push(
      Prisma.sql`${pSql}."availability" != ${Prisma.raw(
        `'${OWNER_ONLY_LISTING_AVAILABILITY}'`
      )}::"Availability"`
    );
  }

  if (supportsGeneration) {
    const audience = coverage ?? { next: await nextCoverageEnabled(), member: true };
    AND.push(
      Prisma.sql`EXISTS (SELECT 1 FROM "GenerationCoverage" gc WHERE gc."modelId" = m."id" AND ${coveredForUserSql(
        audience,
        'gc'
      )})`
    );
  }

  if (downloadable) {
    // Paid versions count: Hide Paid is the filter for those.
    AND.push(
      Prisma.sql`EXISTS (
        SELECT 1 FROM "ModelVersion" dmv
        WHERE dmv."modelId" = m.id
          AND dmv.status = 'Published'::"ModelStatus"
          AND dmv."usageControl" = 'Download'::"ModelUsageControl"
          ${
            hidePrivateModels || publicVersionsOnly
              ? Prisma.sql`AND dmv.availability = 'Public'::"Availability"`
              : Prisma.empty
          }
      )`
    );
  }

  if (downloadDisabled && isModerator) {
    AND.push(
      Prisma.sql`(
        SELECT bool_and(ddmv."usageControl" != 'Download'::"ModelUsageControl")
        FROM "ModelVersion" ddmv
        WHERE ddmv."modelId" = m.id
          AND ddmv.status = 'Published'::"ModelStatus"
          ${
            hidePrivateModels || publicVersionsOnly
              ? Prisma.sql`AND ddmv.availability = 'Public'::"Availability"`
              : Prisma.empty
          }
      )`
    );
  }

  if (isFeatured) {
    const featuredModels = await getFeaturedModels();
    AND.push(
      Prisma.sql`mm."modelId" IN (${Prisma.join(
        featuredModels.map((m) => m.modelId),
        ','
      )})`
    );
  }

  if (collectionId) {
    const permissions = await getUserCollectionPermissionsById({
      userId: sessionUser?.id,
      id: collectionId,
    });

    if (!permissions.read) {
      return { items: [], isPrivate: true };
    }

    const { rawAND: collectionItemModelsAND }: { rawAND: Prisma.Sql[] } =
      getAvailableCollectionItemsFilterForUser({ permissions, userId: sessionUser?.id });

    // A semi-join cannot expose ci."id" to the ORDER BY. Safe to widen: CollectionItem is unique on
    // ("collectionId", "modelId"), so the join cannot multiply rows. schema.full.prisma does not
    // declare it, and the name has drifted — CollectionItem_model_idx in
    // containers/db/docker-init/02_all_dll.sql, CollectionItem_model on prod.
    if (sort === ModelSort.RecentlyAdded) {
      collectionJoin = Prisma.sql`JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId"
        AND ci."collectionId" = ${collectionId}
        AND ${Prisma.join(collectionItemModelsAND, ' AND ')}
        ${collectionTagId ? Prisma.sql`AND ci."tagId" = ${collectionTagId}` : Prisma.empty}`;
    } else {
      AND.push(
        Prisma.sql`EXISTS (
        SELECT 1 FROM "CollectionItem" ci
        WHERE ci."modelId" = mm."modelId"
        AND ci."collectionId" = ${collectionId}
        AND ${Prisma.join(collectionItemModelsAND, ' AND ')}
        ${collectionTagId ? Prisma.sql`AND ci."tagId" = ${collectionTagId}` : Prisma.empty}
      )`
      );
    }

    isPrivate = !permissions.publicCollection;
  }

  // Exclude user content
  if (excludedUserIds?.length) {
    AND.push(Prisma.sql`mm."userId" != ALL(${excludedUserIds}::int[])`);
  }

  // Build ORDER BY - use pAlias for per-base-model stats (downloadCount, thumbsUpCount, imageCount)
  // Use mm.* for model-level stats (commentCount, collectedCount, lastVersionAt)
  let orderBy = `mm."lastVersionAt" DESC NULLS LAST, ${pAlias}."modelId" DESC`;

  if (sort === ModelSort.Hot) orderBy = `${pAlias}."hotScore" DESC, ${pAlias}."modelId"`;
  else if (sort === ModelSort.HighestRated)
    orderBy = `${pAlias}."thumbsUpCount" DESC, ${pAlias}."downloadCount" DESC, ${pAlias}."modelId"`;
  else if (sort === ModelSort.MostLiked)
    orderBy = `${pAlias}."thumbsUpCount" DESC, ${pAlias}."downloadCount" DESC, ${pAlias}."modelId"`;
  else if (sort === ModelSort.MostDownloaded)
    orderBy = `${pAlias}."downloadCount" DESC, ${pAlias}."thumbsUpCount" DESC, ${pAlias}."modelId"`;
  else if (sort === ModelSort.MostDiscussed)
    orderBy = `mm."commentCount" DESC, ${pAlias}."thumbsUpCount" DESC, ${pAlias}."modelId"`;
  else if (sort === ModelSort.MostCollected)
    orderBy = `mm."collectedCount" DESC, ${pAlias}."thumbsUpCount" DESC, ${pAlias}."modelId"`;
  else if (sort === ModelSort.ImageCount)
    orderBy = `${pAlias}."imageCount" DESC, ${pAlias}."thumbsUpCount" DESC, ${pAlias}."modelId"`;
  else if (sort === ModelSort.Oldest) orderBy = `mm."lastVersionAt" ASC, ${pAlias}."modelId"`;
  else if (sort === ModelSort.RecentlyAdded) orderBy = `ci."id" DESC`;

  // Cursor predicate split (perf): we build two branches that are combined with
  // UNION ALL when there is a multi-field sort + cursor. The OR-form predicate
  // produced by the legacy `getCursor` can't be pushed into an index seek and
  // degrades sharply at deep offsets (~211 ms on production at offset ~100K vs
  // ~0.83 ms for the UNION ALL form). When splittable=false (no cursor or
  // single-field sort), we apply the strict clause directly to AND like before.
  const {
    strict: cursorStrict,
    equality: cursorEquality,
    prop: cursorProp,
    splittable,
  } = getCursorClauses(orderBy, cursor);
  if (!splittable && cursorStrict) AND.push(cursorStrict);

  if (!!fileFormats?.length) {
    AND.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "ModelFile" mf
      JOIN "ModelVersion" mv ON mf."modelVersionId" = mv."id" AND mv."modelId" = mm."modelId"
      WHERE mf."modelVersionId" = mv."id"
        AND mf."type" = 'Model'
        AND (${Prisma.join(
          fileFormats.map((format) => Prisma.raw(`mf."metadata" @> '{"format": "${format}"}'`)),
          ' OR '
        )})
    )`);
  }

  const browsingLevelQuery = Prisma.sql`(${pSql}."nsfwLevel" & ${browsingLevel}) != 0`;
  if (pending && (isModerator || userId)) {
    if (isModerator) {
      AND.push(Prisma.sql`(${browsingLevelQuery} OR ${pSql}."nsfwLevel" = 0)`);
    } else if (userId) {
      AND.push(
        Prisma.sql`(${browsingLevelQuery} OR (${pSql}."nsfwLevel" = 0 AND mm."userId" = ${userId}))`
      );
    }
  } else {
    AND.push(browsingLevelQuery);
  }

  // A published range is at most a month, a few tens of thousands of models. Materializing them
  // gives the planner a small driver; walking the ModelMetric feed index in lastVersionAt order
  // until enough of them turn up costs up to a second and a half for a year-old range.
  const rangedModels =
    published.gte && published.lt
      ? Prisma.sql`ranged AS MATERIALIZED (
        SELECT "id" FROM "Model"
        WHERE ${
          !sessionUser?.isModerator || !status?.length
            ? Prisma.sql`"status" = ${ModelStatus.Published}::"ModelStatus" AND `
            : Prisma.empty
        }"publishedAt" >= ${published.gte} AND "publishedAt" < ${published.lt}${
          types?.length
            ? Prisma.sql` AND "type" = ANY(ARRAY[${Prisma.join(types)}]::"ModelType"[])`
            : Prisma.empty
        }
      )`
      : undefined;
  const queryWith = rangedModels ? Prisma.sql`WITH ${rangedModels}` : Prisma.sql``;
  const rangedJoin = rangedModels ? Prisma.sql`JOIN ranged ON ranged."id" = m."id"` : Prisma.empty;

  // Build dynamic FROM clause based on query path
  // Four paths:
  // 1. Standard: ModelMetric JOIN Model (no base model metrics)
  // 2. Base model metrics, single base model: direct JOIN on ModelBaseModelMetric
  //    (preserves covering index scan + sort order + early LIMIT termination)
  // 3. Base model metrics, multiple base models, lastVersionAt-based sort
  //    (Newest/Oldest/Hot): drive from ModelMetric so its feed_newest / feed_oldest / feed_hot
  //    index seek + cursor pushdown work; semi-join to ModelBaseModelMetric via
  //    EXISTS; pull per-base-model rank sums via LATERAL that fires only for the
  //    LIMIT survivors.
  // 4. Base model metrics, multiple base models, per-base-model-stat sort
  //    (HighestRated/MostDownloaded/ImageCount): aggregate subquery on
  //    ModelBaseModelMetric so the mbmm_feed_* covering indexes can be used.
  // Paths 3 and 4 cap each summed count at the model's own total: a user who liked versions
  // in two bases is in both rows, and a row for a base the model no longer has keeps its old
  // counts, so a raw SUM can read above the whole model.
  const fromClause = !useBaseModelMetrics
    ? Prisma.sql`FROM "ModelMetric" mm
      JOIN "Model" m ON m."id" = mm."modelId"`
    : baseModels!.length === 1
    ? Prisma.sql`FROM "ModelBaseModelMetric" mbm
      JOIN "Model" m ON m."id" = mbm."modelId"
      JOIN "ModelMetric" mm ON mm."modelId" = mbm."modelId"`
    : useModelMetricDrivenMultiBmPath
    ? Prisma.sql`FROM "ModelMetric" mm
      JOIN "Model" m ON m."id" = mm."modelId"
      LEFT JOIN LATERAL (
        SELECT
          LEAST(SUM("downloadCount")::int, mm."downloadCount") as "downloadCount",
          LEAST(SUM("thumbsUpCount")::int, mm."thumbsUpCount") as "thumbsUpCount"
        FROM "ModelBaseModelMetric"
        WHERE "modelId" = mm."modelId"
          AND "baseModel" IN (${Prisma.join(baseModels!, ',')})
      ) mbm ON true`
    : Prisma.sql`FROM (
        SELECT "modelId",
          SUM("downloadCount")::int as "downloadCount",
          SUM("thumbsUpCount")::int as "thumbsUpCount",
          SUM("imageCount")::int as "imageCount",
          MIN("status") as "status",
          MIN("nsfwLevel") as "nsfwLevel",
          MIN("availability") as "availability",
          MIN("mode") as "mode",
          MAX("minor"::int)::bool as "minor",
          MAX("poi"::int)::bool as "poi"
        FROM "ModelBaseModelMetric"
        WHERE "baseModel" IN (${Prisma.join(baseModels!, ',')})
        GROUP BY "modelId"
      ) mbs
      JOIN "Model" m ON m."id" = mbs."modelId"
      JOIN "ModelMetric" mm ON mm."modelId" = mbs."modelId"
      CROSS JOIN LATERAL (
        SELECT mbs."modelId",
          LEAST(mbs."downloadCount", mm."downloadCount") as "downloadCount",
          LEAST(mbs."thumbsUpCount", mm."thumbsUpCount") as "thumbsUpCount",
          mbs."imageCount", mbs."status", mbs."nsfwLevel", mbs."availability",
          mbs."mode", mbs."minor", mbs."poi"
      ) mbm`;

  // Unified query - uses pSql for denormalized fields and per-base-model stats.
  //
  // Branch shape: the SELECT list, FROM/JOIN, and ORDER BY are identical between
  // branches. Only the WHERE predicate differs. We extract them as reusable
  // fragments so the splittable path can emit a UNION ALL of two branches
  // (strict tuple-compare + tie-handler) with no duplication.
  const selectList = Prisma.sql`
      ${pSql}."modelId" as "id",
      m."name",
      m."sfwName",
      m."coverImageId",
      m."sfwCoverImageId",
      ${ifDetails`
        m."description",
        m."sfwDescription",
        m."allowNoCredit",
        m."allowCommercialUse",
        m."allowDerivatives",
        m."allowDifferentLicense",
      `} m."type",
      ${pSql}."minor",
      m."sfwOnly",
      ${pSql}."poi",
      m."nsfw",
      ${pSql}."nsfwLevel",
      m."nsfwLevel" as "modelNsfwLevel",
      ${pSql}."status",
      m."createdAt",
      mm."lastVersionAt",
      m."publishedAt",
      m."locked",
      m."meta",
      ${pSql}."mode",
      ${pSql}."availability",
      jsonb_build_object(
        'downloadCount', ${rankPSql}."downloadCount",
        'thumbsUpCount', ${rankPSql}."thumbsUpCount",
        'thumbsDownCount', mm."thumbsDownCount",
        'commentCount', mm."commentCount",
        'collectedCount', mm."collectedCount",
        'tippedAmountCount', mm."tippedAmountCount"
      ) as "rank",
      mm."userId",
      ${Prisma.raw(cursorProp ? cursorProp : 'null')} as "cursorId"`;

  const fromAndJoin = Prisma.sql`${fromClause}
      ${rangedJoin}
      ${collectionJoin}`;

  const limitValue = (take ?? 100) + 1;
  const orderByRaw = Prisma.raw(orderBy);
  const baseAndClause = Prisma.join(AND, ' AND ');

  const modelQuery =
    splittable && cursorStrict && cursorEquality
      ? // Split-cursor path (see getCursorClauses).
        //
        // Branch order matters: for DESC head fields, equality rows
        // (head = cursor values) sort BEFORE strict rows (head < cursor values).
        // PostgreSQL's Append node returns rows from the first child fully
        // before the second, so emitting equality first yields the correct
        // merged sort order without an outer ORDER BY. We can't add an outer
        // ORDER BY because output column names don't preserve table aliases
        // (mm."lastVersionAt" → "lastVersionAt"; thumbsUpCount/downloadCount
        // are buried inside the rank JSONB and aren't directly accessible).
        Prisma.sql`
    ${queryWith}
    (
      SELECT
        ${selectList}
      ${fromAndJoin}
      WHERE
        ${baseAndClause} AND ${cursorEquality}
      ORDER BY
        ${orderByRaw}
      LIMIT ${limitValue}
    )
    UNION ALL
    (
      SELECT
        ${selectList}
      ${fromAndJoin}
      WHERE
        ${baseAndClause} AND ${cursorStrict}
      ORDER BY
        ${orderByRaw}
      LIMIT ${limitValue}
    )
    LIMIT ${limitValue}
  `
      : // No cursor or single-field sort: original single-branch query
        // (cursorStrict, when present, has already been pushed into AND above).
        Prisma.sql`
    ${queryWith}
    SELECT
      ${selectList}
    ${fromAndJoin}
    WHERE
      ${baseAndClause}
    ORDER BY
      ${orderByRaw}
    LIMIT ${limitValue}
  `;

  // const models = await dbRead.$queryRaw<(ModelRaw & { cursorId: string | bigint | null })[]>(
  //   modelQuery
  // );
  const pgQuery = await pgDbRead.cancellableQuery<ModelRaw & { cursorId: string | bigint | null }>(
    modelQuery
  );
  const models = await pgQuery.result();

  const userIds = [...new Set(models.map((m) => m.userId))];
  const modelIds = models.map((m) => m.id);

  const [
    userBasicData,
    profilePictures,
    userCosmetics,
    modelData,
    cosmetics,
    paidAccessGates,
    eventDecorations,
  ] = await withSpan('model:getAll:parallelFetch', () =>
    Promise.all([
      userBasicCache.fetch(userIds),
      getProfilePicturesForUsers(userIds),
      getCosmeticsForUsers(userIds),
      dataForModelsCache.fetch(modelIds),
      includeCosmetics
        ? getCosmeticsForEntity({ ids: modelIds, entity: 'Model' })
        : ({} as Record<number, ContentDecorationCosmetic>),
      getModelPaidAccessGates(modelIds),
      includeCosmetics
        ? getEventDecorationsForEntity({
            ids: modelIds,
            entity: 'Model',
            viewer: eventDecorationViewer,
          })
        : undefined,
    ])
  );
  for (const model of models) {
    // Under Hide Paid the card shows only free versions, so the model-level chip would contradict it.
    const gate = hidePaid ? undefined : paidAccessGates.get(model.id);
    model.earlyAccessDeadline = gate?.earlyAccessDeadline ?? null;
    model.hasActivePaidAccess = gate?.gated ?? false;
  }

  let nextCursor: string | bigint | undefined;
  if (take && models.length > take) {
    // The popped lookahead row is the cursor on purpose: the predicate is inclusive on the
    // last sort field, so handing out the last RETURNED row instead would emit it twice.
    nextCursor = models[models.length - 1]?.cursorId || undefined;
    models.pop();
  }

  const showSfwFace = showsSfwFace(faceBrowsingLevel ?? input.browsingLevel);
  const served = servedNamesForModels(
    models.map((model) => ({ ...model, nsfwLevel: model.modelNsfwLevel })),
    site ?? (domain ? modelFaceSite(domain) : apiModelFaceSite(showSfwFace)),
    showSfwFace
  );
  const descriptionFields = new Map<number, ModelDescriptionField>();
  const items = withSpan('model:getAll:transform', () =>
    models
      .map(({ rank, cursorId, meta, sfwName, sfwDescription, modelNsfwLevel, ...rawModel }) => {
        const face = servedFaceOf(served, rawModel.id);
        const text = servedModelText({ ...rawModel, sfwName, sfwDescription }, face);
        if (face === 'face' && sfwName != null)
          descriptionFields.set(rawModel.id, 'sfwDescription');
        const model = {
          ...rawModel,
          name: text.name,
          ...('description' in rawModel ? { description: text.description } : {}),
          hasSfwFace: hasCompleteSfwFace({ ...rawModel, sfwName, nsfwLevel: modelNsfwLevel }),
        };
        const data = modelData[model.id.toString()];
        if (!data) return null;

        // Every public model read (browse feed, associated resources, /api/v1/models) starts here.
        const publicVersions = data.versions.map((version) => ({
          ...version,
          flags: toPublicApiVersionFlags(version.flags),
        }));
        // The .com face has no per-version description.
        let modelVersions =
          face === 'own'
            ? publicVersions
            : publicVersions.map((version) => ({ ...version, description: '' }));

        // Visibility filters first, so the badge's base-model list reflects only
        // versions the viewer can actually see (no Private/license-restricted leaks).
        modelVersions = modelVersions.filter((mv) =>
          isCardVisibleVersion(mv, {
            anyStatus: !!sessionUser?.isModerator && !!status?.length,
            publicOnly: !!(hidePrivateModels || publicVersionsOnly),
          })
        );

        if (hidePaid) {
          const gatedVersionIds = paidAccessGates.get(model.id)?.versionIds ?? [];
          modelVersions = modelVersions.filter((mv) => !gatedVersionIds.includes(mv.id));
        }

        // Distinct base models across the visible versions — surfaced to the card
        // badge for multi-base support and matched-first ordering. Computed before
        // the selection filters below so it covers all of the model's visible bases,
        // not just the one matched by an active base-model filter.
        const allBaseModels = [...new Set(modelVersions.map((mv) => mv.baseModel))];

        // Selection filters — narrow to the versions matching the active query.
        if (baseModels) {
          modelVersions = modelVersions.filter((mv) => baseModels.includes(mv.baseModel));
        }

        if (!!modelVersionIds?.length) {
          modelVersions = modelVersions.filter((mv) => modelVersionIds.includes(mv.id));
        }

        // eject if no versions
        if (modelVersions.length === 0) return null;

        // If not getting full details, only return the latest version
        if (!includeDetails) modelVersions = modelVersions.slice(0, 1);

        if (!!input.excludedTagIds && input.excludedTagIds.length) {
          // Support for excluded tags
          const hasExcludedTag = data.tags.some((tag) =>
            (input.excludedTagIds ?? []).includes(tag.tagId)
          );
          if (hasExcludedTag) return null;
        }

        return {
          ...model,
          rank: {
            [`downloadCount${input.period}`]: rank.downloadCount,
            [`thumbsUpCount${input.period}`]: rank.thumbsUpCount,
            [`thumbsDownCount${input.period}`]: rank.thumbsDownCount,
            [`commentCount${input.period}`]: rank.commentCount,
            [`collectedCount${input.period}`]: rank.collectedCount,
            [`tippedAmountCount${input.period}`]: rank.tippedAmountCount,
          },
          modelVersions,
          baseModels: allBaseModels,
          hashes: data.hashes,
          tagsOnModels: data.tags,
          user: {
            id: model.userId,
            username: userBasicData[model.userId]?.username ?? null,
            deletedAt: userBasicData[model.userId]?.deletedAt ?? null,
            image: userBasicData[model.userId]?.image ?? null,
            profilePicture:
              (profilePictures?.[model.userId] as (typeof profilePictures)[number] | undefined) ??
              null,
            cosmetics: userCosmetics[model.userId] ?? [],
          },
          cosmetic: cosmetics[model.id] ?? null,
          eventDecoration: eventDecorations?.[model.id] ?? null,
          metricPrivacy: pickMetaMetricPrivacy(meta),
        };
      })
      .filter(isDefined)
  );
  // Each page's descriptions in one pass, after the map: the filter may query.
  const described = items.filter(
    (item): item is typeof item & { description: string | null } => 'description' in item
  );
  if (described.length) {
    const descriptions = await servedModelDescriptions(
      described.map((item) => ({
        id: item.id,
        ownerId: item.user.id,
        field: descriptionFields.get(item.id) ?? 'description',
        text: item.description,
      })),
      {
        userId: sessionUser?.id,
        isModerator: sessionUser?.isModerator,
        reportListed: { userId: sessionUser?.id, seesReportListed: false },
        browsingLevel: faceBrowsingLevel ?? browsingLevel ?? publicBrowsingLevelsFlag,
      }
    );
    described.forEach((item, index) => (item.description = descriptions[index]));
  }
  return {
    items,
    nextCursor,
    isPrivate,
  };
};

/** @deprecated use getModelsRaw */
export const getModels = async <TSelect extends Prisma.ModelSelect>({
  input,
  select,
  user: sessionUser,
  count = false,
}: {
  input: Omit<GetAllModelsOutput, 'limit' | 'page' | 'cursor'> & {
    take?: number;
    skip?: number;
    cursor?: number;
  };
  select: TSelect;
  user?: SessionUser;
  count?: boolean;
}) => {
  const blockedEnforcement = await enforceBlockedBrowsingTagsForModels(input, {
    id: sessionUser?.id,
    username: sessionUser?.username,
    isModerator: sessionUser?.isModerator,
  });
  if (blockedEnforcement.emptyResult) {
    return count ? { items: [], count: 0 } : { items: [], isPrivate: false };
  }

  const {
    take,
    skip,
    cursor,
    query,
    tag,
    tagname,
    user,
    username,
    baseModels,
    types,
    sort,
    period,
    periodMode,
    favorites,
    hidden,
    excludedTagIds,
    excludedUserIds,
    excludedModelIds,
    checkpointType,
    status,
    allowNoCredit,
    allowDifferentLicense,
    allowDerivatives,
    allowCommercialUse,
    ids,
    needsReview,
    earlyAccess,
    paidAccess,
    hidePaid,
    supportsGeneration,
    followed,
    collectionId,
    fileFormats,
    browsingLevel,
  } = input;

  const AND: Prisma.Enumerable<Prisma.ModelWhereInput> = [];
  const lowerQuery = query?.toLowerCase();
  let isPrivate = false;

  // A Private model is listed to moderators only: these lists are cached per moderator flag, not per
  // user, so an owner exemption here would reach other viewers.
  if (!sessionUser?.isModerator) AND.push({ availability: { not: Availability.Private } });

  // If the user is not a moderator, only show published models
  if (!sessionUser?.isModerator || !status?.length) {
    AND.push({ status: ModelStatus.Published });
  } else if (sessionUser?.isModerator) {
    if (status?.includes(ModelStatus.Unpublished)) status.push(ModelStatus.UnpublishedViolation);
    AND.push({ status: { in: status } });
    isPrivate = true;
  }

  // Filter by model permissions
  if (allowCommercialUse && allowCommercialUse.length > 0) {
    AND.push({ allowCommercialUse: { hasSome: allowCommercialUse } });
  }
  if (allowDerivatives !== undefined) AND.push({ allowDerivatives });
  if (allowDifferentLicense !== undefined) {
    const differentOnMerges = { allowDifferentLicense: true, allowDerivatives: true };
    AND.push(allowDifferentLicense ? differentOnMerges : { NOT: differentOnMerges });
  }
  if (allowNoCredit !== undefined) AND.push({ allowNoCredit });

  if (query) {
    AND.push({
      OR: [
        { name: { contains: query, mode: 'insensitive' } },
        {
          modelVersions: {
            some: {
              id: { notIn: await getLockedVersionIds() },
              files: query
                ? {
                    some: {
                      hashes: { some: { hash: query } },
                    },
                  }
                : undefined,
            },
          },
        },
        {
          modelVersions: {
            some: {
              trainedWords: { has: lowerQuery },
            },
          },
        },
      ],
    });
  }
  if (!!ids?.length) AND.push({ id: { in: ids } });
  if (excludedUserIds && excludedUserIds.length && !username) {
    AND.push({ userId: { notIn: excludedUserIds } });
  }
  if (excludedTagIds && excludedTagIds.length) {
    AND.push({
      OR: [
        { tagsOnModels: { none: { tagId: { in: excludedTagIds } } } },
        ...(sessionUser?.id ? [{ userId: sessionUser.id }] : []),
      ],
    });
  }
  if (excludedModelIds && !hidden && !username) {
    AND.push({ id: { notIn: excludedModelIds } });
  }
  if (checkpointType && (!types?.length || types?.includes('Checkpoint'))) {
    const TypeOr: Prisma.Enumerable<Prisma.ModelWhereInput> = [{ checkpointType }];
    if (types?.length) {
      const otherTypes = types.filter((t) => t !== 'Checkpoint');
      TypeOr.push({ type: { in: otherTypes } });
    } else TypeOr.push({ type: { not: 'Checkpoint' } });
    AND.push({ OR: TypeOr });
  }
  if (needsReview && sessionUser?.isModerator) {
    AND.push({
      OR: [
        {
          // A Model rules takedown is ruled on in the model rule matches queue, not here.
          AND: [
            { meta: { path: ['needsReview'], equals: true } },
            { meta: { path: ['modelRules'], equals: Prisma.AnyNull } },
          ],
        },
        { modelVersions: { some: { meta: { path: ['needsReview'], equals: true } } } },
      ],
    });
    isPrivate = true;
  }
  if (earlyAccess) {
    AND.push({ id: { in: await getActiveEarlyAccessModelIds() } });
  }

  if (paidAccess) {
    AND.push({ id: { in: await getPermanentPaidAccessModelIds() } });
  }

  if (hidePaid) {
    AND.push({ id: { notIn: await getAllPaidModelIds() } });
  }

  if (supportsGeneration) {
    AND.push({
      generationCoverage: { some: { [coverageColumn(await nextCoverageEnabled())]: true } },
    });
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
    AND.push({ userId: { in: followedUsersIds } });
    isPrivate = true;
  }

  if (collectionId) {
    const permissions = await getUserCollectionPermissionsById({
      userId: sessionUser?.id,
      id: collectionId,
    });

    if (!permissions.read) {
      return { items: [], isPrivate: true };
    }

    const {
      AND: collectionItemModelsAND,
    }: { AND: Prisma.Enumerable<Prisma.CollectionItemWhereInput> } =
      getAvailableCollectionItemsFilterForUser({ permissions, userId: sessionUser?.id });

    AND.push({
      collectionItems: {
        some: {
          collectionId,
          AND: collectionItemModelsAND,
        },
      },
    });
    isPrivate = !permissions.publicCollection;
  }

  if (!!fileFormats?.length) {
    AND.push({
      modelVersions: {
        some: {
          files: {
            some: {
              type: 'Model',
              OR: fileFormats.map((format) => ({
                metadata: { path: ['format'], equals: format },
              })),
            },
          },
        },
      },
    });
  }

  // TODO - filter by browsingLevel
  const where: Prisma.ModelWhereInput = {
    // tagsOnModels: tagname ?? tag ? { some: { tag: { name: tagname ?? tag } } } : undefined,
    user: username || user ? { username: username ?? user } : undefined,
    type: types?.length ? { in: types } : undefined,
    engagements: favorites
      ? { some: { userId: sessionUser?.id, type: 'Notify' } }
      : hidden
      ? { some: { userId: sessionUser?.id, type: 'Hide' } }
      : undefined,
    AND: AND.length ? AND : undefined,
    modelVersions: { some: { baseModel: baseModels?.length ? { in: baseModels } : undefined } },
    lastVersionAt:
      period !== MetricTimeframe.AllTime && periodMode !== 'stats'
        ? { gte: decreaseDate(new Date(), 1, period.toLowerCase() as ManipulateType) }
        : undefined,
  };
  if (favorites || hidden) isPrivate = true;

  const orderBy: Prisma.ModelOrderByWithRelationInput = {
    lastVersionAt: { sort: 'desc', nulls: 'last' },
  };

  // No more rank view...
  // if (sort === ModelSort.HighestRated) orderBy = { rank: { [`rating${period}Rank`]: 'asc' } };
  // else if (sort === ModelSort.MostLiked)
  //   orderBy = { rank: { [`thumbsUpCount${period}Rank`]: 'asc' } };
  // else if (sort === ModelSort.MostDownloaded)
  //   orderBy = { rank: { [`downloadCount${period}Rank`]: 'asc' } };
  // else if (sort === ModelSort.MostDiscussed)
  //   orderBy = { rank: { [`commentCount${period}Rank`]: 'asc' } };
  // else if (sort === ModelSort.MostCollected)
  //   orderBy = { rank: { [`collectedCount${period}Rank`]: 'asc' } };
  // else if (sort === ModelSort.ImageCount)
  //   orderBy = { rank: { [`imageCount${period}Rank`]: 'asc' } };

  const items = await dbRead.model.findMany({
    take,
    skip,
    where,
    cursor: cursor ? { id: cursor } : undefined,
    orderBy,
    select,
  });

  if (count) {
    const count = await dbRead.model.count({ where });
    return { items, count };
  }

  return { items, isPrivate };
};

export type GetModelsWithImagesAndModelVersions = AsyncReturnType<
  typeof getModelsWithImagesAndModelVersions
>['items'][0];

/**
 * The showcase of a minor or SFW-only model, capped at its gallery level for every viewer but the
 * model's owner, who sees it whole. Moderators are the caller's to exempt.
 */
async function holdForViewer<E extends { images: { nsfwLevel: number }[] }>(
  byVersion: Record<number, E>,
  models: {
    id: number;
    minor?: boolean;
    sfwOnly?: boolean;
    user: { id: number };
    modelVersions: { id: number }[];
  }[],
  viewer?: { id: number }
) {
  const held = await holdShowcaseImages(
    byVersion,
    new Map(
      models.flatMap((model) =>
        model.modelVersions.map(
          (version) =>
            [version.id, { modelId: model.id, minor: model.minor, sfwOnly: model.sfwOnly }] as const
        )
      )
    )
  );
  if (!viewer) return held;
  for (const model of models)
    if (model.user.id === viewer.id)
      for (const version of model.modelVersions)
        if (byVersion[version.id]) held[version.id] = byVersion[version.id];
  return held;
}

async function holdCovers<I extends { nsfwLevel: number }>(
  covers: Map<number, I>,
  models: Parameters<typeof holdForViewer>[1],
  viewer?: { id: number }
) {
  const byVersion: Record<number, { images: I[] }> = {};
  for (const model of models) {
    const cover = covers.get(model.id);
    const shown = model.modelVersions[0]?.id;
    if (cover && shown) byVersion[shown] = { images: [cover] };
  }
  const held = await holdForViewer(byVersion, models, viewer);
  const result = new Map<number, I>();
  for (const model of models) {
    const cover = held[model.modelVersions[0]?.id]?.images[0];
    if (cover) result.set(model.id, cover);
  }
  return result;
}

/**
 * A version a model card may show: published unless `anyStatus`, public when `publicOnly`, and not
 * a mature version on a base model restricted for models.
 */
function isCardVisibleVersion(
  version: { status: string; availability: string; nsfwLevel: number; baseModel: string },
  { anyStatus, publicOnly }: { anyStatus: boolean; publicOnly: boolean }
) {
  if (!anyStatus && version.status !== ModelStatus.Published) return false;
  if (publicOnly && version.availability !== Availability.Public) return false;
  return !(
    (version.nsfwLevel & nsfwBrowsingLevelsFlag) !== 0 &&
    isMatureRestricted(version.baseModel, 'models')
  );
}

// Bounds the read for a creator-controlled version count.
const OTHER_VERSIONS_READ_LIMIT = 5;

/**
 * For each model whose shown version has no image within `level`, its images within `level` from
 * the model's newest few other published public versions, newest version first: the same cached creator-only
 * read as the shown version's, held the same way.
 */
async function getOtherVersionImagesWithin(
  models: Parameters<typeof holdForViewer>[1],
  byVersion: Record<number, { images: ImagesForModelVersions[] }>,
  level: number,
  holdExempt?: SessionUser
) {
  const within = (image: { nsfwLevel: number }) =>
    image.nsfwLevel !== 0 && Flags.hasFlag(level, image.nsfwLevel);
  const result = new Map<number, ImagesForModelVersions[]>();
  const lacking = models.filter((model) => {
    const shown = model.modelVersions[0]?.id;
    return shown && !(byVersion[shown]?.images ?? []).some(within);
  });
  if (!lacking.length) return result;

  const data = await dataForModelsCache.fetch(lacking.map((model) => model.id));
  const others = lacking.map((model) => ({
    ...model,
    modelVersions: (data[model.id]?.versions ?? [])
      .filter(
        (version) =>
          version.id !== model.modelVersions[0].id &&
          isCardVisibleVersion(version, { anyStatus: false, publicOnly: true })
      )
      .slice(0, OTHER_VERSIONS_READ_LIMIT),
  }));
  const versionIds = others.flatMap((model) => model.modelVersions.map((version) => version.id));
  if (!versionIds.length) return result;

  let images = await getImagesForModelVersionCache(versionIds);
  if (!holdExempt?.isModerator) images = await holdForViewer(images, others, holdExempt);
  for (const model of others) {
    const found = model.modelVersions.flatMap(
      (version) => images[version.id]?.images.filter(within) ?? []
    );
    if (found.length) result.set(model.id, found);
  }
  return result;
}

export const getModelsWithImagesAndModelVersions = async ({
  input,
  user,
  // Per-model image cap for the RESPONSE (the shared image cache is untouched).
  // The browse-feed controller selects the SLIM cap when the DARK
  // `getAllModelImagesSlim` flag is on; other callers (home blocks, collections)
  // default to `GET_ALL_IMAGES_PER_MODEL`.
  imagesPerModel = GET_ALL_IMAGES_PER_MODEL,
  // When true (flag-ON browse feed only) pick the nsfw-biased coverage slice instead
  // of the naive first-`imagesPerModel`, so reducing the count adds ~zero feed drops.
  biasImageSlice = false,
  // Read-time Creator-Controls metric-privacy gate (#3266 A/B). DEFAULTS TRUE so
  // callers that don't thread it (home blocks, collections) keep today's behavior;
  // the browse-feed controller passes the once-per-request `modelMetricPrivacyReadtime`
  // flag. When false, the per-request owner-settings + membership work below is
  // skipped and raw metrics are emitted (pre-#3266 visibility).
  metricPrivacyEnabled = true,
  domain,
  site,
  eventDecorationViewer,
  faceBrowsingLevel,
  onlyModelIds,
  excludeModelIds,
  coverage,
  heldViewer,
  ownerView = heldViewer ?? true,
  otherVersionImagesLevel,
}: {
  input: GetAllModelsOutput;
  user?: SessionUser;
  /** `getModelsRaw`'s `ownerView`; defaults to `heldViewer` when that is set. */
  ownerView?: boolean;
  /**
   * Set when `user` signed in with a session or a full-access key: only then do a held model's
   * owner and moderators see its showcase whole, as in the gallery (`withoutHeldFromViewer`).
   */
  heldViewer?: boolean;
  // Who sees event decorations before launch (see getEventDecorationsForEntity). Set only by
  // routes whose response is never cached for another viewer.
  eventDecorationViewer?: EventViewer;
  imagesPerModel?: number;
  biasImageSlice?: boolean;
  metricPrivacyEnabled?: boolean;
  domain?: DomainColor;
  /** See `getModelsRaw`. */
  site?: ModelFaceSite;
  /** See `getModelsRaw`. */
  faceBrowsingLevel?: number;
  /** See `getModelsRaw`. */
  onlyModelIds?: number[];
  excludeModelIds?: number[];
  /** See `getModelsRaw`. */
  coverage?: CoverageAudience;
  /**
   * When the shown version has no image within this level, show the model's images within it from
   * its other versions instead of dropping the model for having none. Off under a base-model filter
   * or Hide Paid, where the card keeps to the shown version.
   */
  otherVersionImagesLevel?: number;
}) => {
  input.limit = input.limit ?? 100;

  let modelVersionWhere: Prisma.ModelVersionWhereInput | undefined = {};

  if (!user?.isModerator || !input.status?.length) {
    modelVersionWhere.status = ModelStatus.Published;
  }

  if (input.baseModels) {
    modelVersionWhere.baseModel = { in: input.baseModels };
  }

  if (Object.keys(modelVersionWhere).length === 0) {
    modelVersionWhere = undefined;
  }

  // getModelsRaw resolves the viewer's poi/minor exclusions onto this copy; the images use them too.
  const rawInput = { ...input, take: input.limit };
  const { items, isPrivate, nextCursor } = await getModelsRaw({
    input: rawInput,
    user,
    ownerView,
    domain,
    site,
    include: ['cosmetics'],
    eventDecorationViewer,
    faceBrowsingLevel,
    onlyModelIds,
    excludeModelIds,
    coverage,
  });

  const modelVersionIds = items
    .filter((model) => !isModelWithheld(model))
    .flatMap((m) => m.modelVersions)
    .map((m) => m.id);

  const holdExempt = heldViewer ? user : undefined;
  // Under a base-model filter or Hide Paid the card shows a chosen version, so an image from another
  // (under Hide Paid, possibly a paid one) is not shown.
  const sameVersionOnly = !!input.baseModels?.length || !!input.hidePaid;
  let modelVersionImages: Record<
    number,
    { modelVersionId: number; images: ImagesForModelVersions[] }
  > = {};
  const { status } = input;
  // As getModelsRaw resolved them: the viewer's own plus the browsing-settings tags.
  const { excludedTagIds } = rawInput;
  if (!!modelVersionIds.length) {
    if (input.pending) {
      const images = await getImagesForModelVersion({
        modelVersionIds,
        imagesPerVersion: 20,
        pending: input.pending,
        // Mirrors `actsAsModerator(ctx)`: heldViewer is `isSessionOrFullUserKey(ctx)`.
        ownerSeesHeld: !!heldViewer,
        asModerator: !!heldViewer && !!user?.isModerator,
        browsingLevel: input.browsingLevel,
        user,
        include: excludedTagIds ? ['tags'] : undefined,
      });
      for (const image of images) {
        if (!modelVersionImages[image.modelVersionId])
          modelVersionImages[image.modelVersionId] = {
            modelVersionId: image.modelVersionId,
            images: [],
          };
        modelVersionImages[image.modelVersionId].images.push(image);
      }
    } else {
      modelVersionImages = await getImagesForModelVersionCache(modelVersionIds);
    }
    if (!holdExempt?.isModerator)
      modelVersionImages = await holdForViewer(modelVersionImages, items, holdExempt);
    if (otherVersionImagesLevel && !sameVersionOnly) {
      const fallback = await getOtherVersionImagesWithin(
        items.filter((model) => !isModelWithheld(model)),
        modelVersionImages,
        otherVersionImagesLevel,
        holdExempt
      );
      for (const [modelId, images] of fallback) {
        const shown = items.find((model) => model.id === modelId)!.modelVersions[0].id;
        modelVersionImages[shown] = {
          modelVersionId: shown,
          images: [...(modelVersionImages[shown]?.images ?? []), ...images],
        };
      }
    }
  }

  const showSfwFace = showsSfwFace(faceBrowsingLevel ?? input.browsingLevel);
  const unheldCovers = await getCoverImages({
    covers: items.map((model) => ({
      modelId: model.id,
      ownerId: model.user.id,
      shownVersionId: model.modelVersions[0]?.id,
      coverId: pickCoverImageId(model, showSfwFace),
      site: siteForCoverId(model, pickCoverImageId(model, showSfwFace)),
    })),
    modelVersionImages,
    sameVersionOnly,
  });
  // A cover found outside the held images is read unheld, so it is held here too.
  const coverImages = holdExempt?.isModerator
    ? unheldCovers
    : await holdCovers(unheldCovers, items, holdExempt);

  const includeDrafts = status?.includes(ModelStatus.Draft);

  // Creator Controls metric privacy for the card feed. Fetch owner defaults once,
  // then only resolve CP membership for owners who actually have a hide flag set
  // (keeps the common no-flags case free of membership lookups).
  // Flag-gated (#3266 A/B): when `metricPrivacyEnabled` is false the whole batched
  // owner-settings + `getValidCreatorMembershipMap` block is skipped and raw metrics
  // are emitted (pre-#3266 visibility).
  const isMod = !!user?.isModerator;
  // Cache-backed per-owner metric-privacy DEFAULT flags (the three `hideModel*`
  // booleans). Replaces a per-request `dbRead.user.findMany({ settings })` that
  // deserialized every owner's full `settings` blob just to read three booleans — the
  // measured api-primary read-time longtask (#3266). Values are the tiny derived slice,
  // fed unchanged into the resolvers below (byte-identical).
  let feedOwnerSettingsMap = new Map<number, unknown>();
  let feedMembershipMap = new Map<number, boolean>();
  if (metricPrivacyEnabled) {
    const feedOwnerIds = [...new Set(items.map((m) => m.user.id))];
    feedOwnerSettingsMap = await getUserMetricPrivacyDefaultsMap(feedOwnerIds);
    const membershipCandidates = new Set<number>();
    for (const it of items) {
      const ownerId = it.user.id;
      if (isMod || ownerId === user?.id) continue;
      const defHidden = getUserMetricPrivacyDefaults(feedOwnerSettingsMap.get(ownerId));
      if (anyMetricHidden(getMetaMetricPrivacy(it.metricPrivacy)) || anyMetricHidden(defHidden))
        membershipCandidates.add(ownerId);
    }
    feedMembershipMap = await getValidCreatorMembershipMap([...membershipCandidates]);
  }

  const next = coverage?.next ?? (await nextCoverageEnabled());
  // Residency from the cache the submit path reads, so the card and the submit agree.
  let readinessById: Map<number, VersionReadiness> | undefined;
  if (coverage?.next && !coverage.member) {
    const { resourceDataCache } = await import('~/server/redis/resource-data.redis');
    const versionIds = items
      .filter((m) => m.type === 'Checkpoint' && m.modelVersions[0])
      .map((m) => m.modelVersions[0].id);
    readinessById = new Map((await resourceDataCache.fetch(versionIds)).map((r) => [r.id, r]));
  }
  const result = {
    nextCursor,
    isPrivate,
    items: items
      .map(({ hashes, modelVersions, rank, tagsOnModels, metricPrivacy, ...model }) => {
        const [version] = modelVersions;
        if (!version) {
          return null;
        }
        const faceImages = imagesForFace(
          hoistCoverImage(modelVersionImages[version.id]?.images ?? [], coverImages.get(model.id)),
          model,
          showSfwFace
        );
        // The image cache holds every level; send only what this viewer's settings show, and
        // only public images to a caller that names no level.
        const versionImages = filterImagesForViewer(faceImages, {
          browsingLevel: input.browsingLevel || publicBrowsingLevelsFlag,
          modelNsfw: model.nsfw,
          disablePoi: rawInput.disablePoi,
          disableMinor: rawInput.disableMinor,
          viewer: user,
        });
        // The owner is exempt from the whole set, as in getModelsRaw's tag clause.
        const filteredImages =
          excludedTagIds && model.user.id !== user?.id
            ? versionImages.filter(
                (x) => x.tags && x.tags.every((id) => !excludedTagIds.includes(id))
              )
            : versionImages;

        const showImageless =
          (user?.isModerator || model.user.id === user?.id) &&
          (input.user || input.username || includeDrafts);
        if (!filteredImages.length && !showImageless) return null;

        const canGenerate = feedVersionCanGenerate({
          version,
          modelType: model.type,
          next,
          coverage,
          readiness: readinessById?.get(version.id),
        });

        const isOwner = isMod || model.user.id === user?.id;
        const modelHidden = gateHiddenMetrics(metricPrivacyEnabled, () =>
          resolveModelHiddenMetrics({
            modelMeta: metricPrivacy,
            userSettings: feedOwnerSettingsMap.get(model.user.id),
            isOwnerOrModerator: isOwner,
            hasValidMembership: feedMembershipMap.get(model.user.id) ?? false,
          })
        );

        return {
          ...model,
          tags: tagsOnModels.map((x) => x.tagId), // not sure why we even use scoring here...
          hashes: hashes.map((hash) => hash.toLowerCase()),
          hiddenMetrics: modelHidden,
          rank: {
            downloadCount: modelHidden.downloads
              ? null
              : rank?.[`downloadCount${input.period}`] ?? 0,
            thumbsUpCount: rank?.[`thumbsUpCount${input.period}`] ?? 0,
            thumbsDownCount: rank?.[`thumbsDownCount${input.period}`] ?? 0,
            commentCount: rank?.[`commentCount${input.period}`] ?? 0,
            collectedCount: rank?.[`collectedCount${input.period}`] ?? 0,
            tippedAmountCount: modelHidden.buzz
              ? null
              : rank?.[`tippedAmountCount${input.period}`] ?? 0,
          },
          version,
          // // !important - for feed queries, when `model.nsfw === true`, we set all image `nsfwLevel` values to `NsfwLevel.XXX`
          // images: model.nsfw
          //   ? versionImages.map((x) => ({ ...x, nsfwLevel: NsfwLevel.XXX }))
          //   : versionImages,
          // Trim the images in the getAll (browse feed) response — the #1
          // serialize-freeze source. `buildGetAllModelImages` caps the array to
          // `imagesPerModel` (flag-selected) AND drops the per-image fields no
          // consumer reads (always-on). It returns NEW arrays/objects, so the
          // shared `imagesForModelVersionsCache` entries (still used at full 20
          // with all fields by model-detail pages, auctions, etc.) are untouched.
          // See `~/server/utils/model-getall-images`.
          images: buildGetAllModelImages(filteredImages, imagesPerModel, biasImageSlice),
          canGenerate,
        };
      })
      .filter(isDefined),
  };

  return result;
};

/**
 * Re-queue a user's published models for search reindex. Creator Controls metric
 * privacy is baked into the search doc (effective = flag AND active membership), so
 * a `hideModel*` user-setting flip or a membership lapse must re-run the transform,
 * otherwise the search cards stay stale (over-hidden after a lapse; user-default
 * flips invisible until an incidental reindex).
 */
export async function queueModelMetricPrivacyReindex(userId: number) {
  if (!userId) return;
  const models = await dbRead.model.findMany({
    where: { userId, status: ModelStatus.Published },
    select: { id: true },
  });
  if (!models.length) return;
  await modelsSearchIndex.queueUpdate(
    models.map((m) => ({ id: m.id, action: SearchIndexUpdateQueueAction.Update }))
  );
}

export const getModelVersionsMicro = async ({
  id,
  excludeUnpublished: excludeDrafts,
}: GetModelVersionsSchema) => {
  const versions = await dbRead.modelVersion.findMany({
    where: {
      modelId: id,
      status: excludeDrafts ? ModelStatus.Published : undefined,
    },
    orderBy: { index: 'asc' },
    select: {
      id: true,
      name: true,
      index: true,
      createdAt: true,
      publishedAt: true,
      metrics: { select: { thumbsUpCount: true, thumbsDownCount: true } },
    },
  });

  const paidAccess = await getPaidAccess(
    'ModelVersion',
    versions.map((v) => v.id)
  );
  return versions.map(({ metrics, ...v }) => {
    const row = paidAccess[v.id];
    return {
      ...v,
      isEarlyAccess: !!row && isPaidAccessActive(row),
      rank: {
        thumbsUpCountAllTime: metrics[0]?.thumbsUpCount ?? 0,
        thumbsDownCountAllTime: metrics[0]?.thumbsDownCount ?? 0,
      },
    };
  });
};

// Mutation rows go straight back to callers and feed many of them, so strip moderator-only meta
// here rather than narrowing the Prisma select.
function withoutModeratorOnlyMeta<T extends { meta: unknown }>(model: T): T {
  const meta = model.meta as ModelMeta | null;
  return { ...model, meta: meta && filterModelMetaForClient(meta, false) } as T;
}

export const updateModelById = async ({
  id,
  data,
  meta,
}: {
  id: number;
  /** A function builds the write from the row re-read under a lock held for it; it may throw to refuse. */
  data: Prisma.ModelUpdateInput | ((row: LockedModelRow) => Prisma.ModelUpdateInput);
  /**
   * Builds the meta to write from the stored row, re-read under a lock held for the write; it may
   * throw to refuse the write on what that row says.
   */
  meta?: (stored: ModelMeta | null, row: LockedModelRow) => ModelMeta;
}) => {
  let written = typeof data === 'function' ? undefined : data;
  // The mode before this write; undefined when the write locked no row to read it from.
  let priorMode: ModelModifier | null | undefined;
  const model =
    meta || typeof data === 'function'
      ? await dbWrite.$transaction(async (tx) => {
          const row = await lockModelRow(tx, id);
          priorMode = row?.mode ?? null;
          const fields = typeof data === 'function' ? data(row) : data;
          written = fields;
          return tx.model.update({
            where: { id },
            data: meta
              ? { ...fields, meta: meta(row?.meta ?? null, row) as Prisma.JsonObject }
              : fields,
          });
        }, lockedWriteOptions)
      : await dbWrite.model.update({ where: { id }, data });

  await userModelCountCache.refresh(model.userId);
  // Flag replica-lag on the model BEFORE busting so a concurrent edge-miss read
  // routes the LAG-AWARE parts of the rebuild to primary during the replication
  // window instead of repopulating the just-busted response cache with pre-takedown
  // state. Mirrors the publish/unpublish paths.
  //
  // SCOPE (important — do not overstate): this flag only covers the data that flows
  // through dataForModelsCache.lookupFn -> getDbWithoutLagBatch('model', ids) — i.e.
  // the VERSION-level fields (status/availability/covered). It does NOT cover the
  // base Model row read by getModelsRaw, which uses pgDbRead unconditionally
  // (model.service.ts ~910) and is never lag-aware. That base row carries
  // `model.mode` — the field that gates images/downloadUrl in the cached body
  // ([id].ts: includeImages/includeDownloadUrl). So a takedown's `mode` can still be
  // read stale from a lagging replica and repopulate the origin cache for up to the
  // origin TTL (CacheTTL.sm, 180s). That residual is bounded by — and ⊆ — the
  // pre-existing Cloudflare edge window (s-maxage=300s), which this Redis-only bust
  // does NOT purge anyway; so this does not widen takedown exposure beyond the edge.
  // (To fully close the origin half, getModelsRaw's base read would need to honor
  // the 'model' lag flag — deliberately not done here to avoid touching that shared
  // hot path for an origin window already inside the edge window.)
  await preventModelVersionLagBatch(id, []);
  if (written && 'mode' in written) {
    const writtenMode =
      written.mode && typeof written.mode === 'object' ? written.mode.set : written.mode;
    // Update would not remove a taken-down model's document: the indexer only writes eligible models.
    await modelsSearchIndex.queueUpdate([
      {
        id,
        action:
          writtenMode === ModelModifier.TakenDown
            ? SearchIndexUpdateQueueAction.Delete
            : SearchIndexUpdateQueueAction.Update,
      },
    ]);
    // The resource picker's official pin caches this model's record for 60 s (feed-go serves from
    // the same entry): a takedown, or its reversal, drops it now.
    await bustOfficialPinRecords([id]);
    // Collection covers drawn from its images change only when it enters or leaves TakenDown.
    // Not awaited: the lookup reads every image on the model.
    if (
      writtenMode === ModelModifier.TakenDown ||
      priorMode === ModelModifier.TakenDown ||
      priorMode === undefined
    ) {
      void getCollectionIdsForModelImages({ modelId: id })
        .then((found) => enqueueCollectionRebuild({ ...found, source: 'model-mode-change' }))
        .catch(() => undefined);
      void queueModelArticlesReindex(id);
    }
  }

  return withoutModeratorOnlyMeta(model);
};

export const deleteModelById = async ({
  id,
  userId,
  isModerator,
  onBidRefundFailed,
}: GetByIdInput & {
  /** Who deletes it; null when no person ordered it (a system-run account wipe). */
  userId: number | null;
  isModerator?: boolean;
  /**
   * Called with the refunds that failed, or the error that stopped them, when its bids are refunded;
   * the delete then still returns. Without it, a failure is only logged, or thrown.
   */
  onBidRefundFailed?: (
    failure: { versionIds: number[] } & ({ transactionIds: string[] } | { error: string })
  ) => void;
}) => {
  if (!isModerator) {
    const versions = await dbRead.modelVersion.findMany({
      where: { modelId: id },
      select: { id: true, meta: true },
    });

    if (
      versions.some((v) => {
        const meta = v.meta as ModelVersionMeta | null;
        if (meta?.hadEarlyAccessPurchase) {
          return true;
        }
      })
    ) {
      throw throwBadRequestError(
        'Cannot unpublish a model with early access purchases. You may still unpublish individual versions.'
      );
    }

    // primary: a lock a moderator just set must stop the delete.
    const [locked] = await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT id FROM "ModelVersion"
      WHERE "modelId" = ${id} AND (flags & ${ModelVersionFlag.WeightsLocked}) <> 0
      LIMIT 1
    `;
    if (locked)
      throw throwBadRequestError(
        "One of this model's versions has its weights locked, so it can't be deleted until a moderator unlocks them."
      );
  }

  const deletedModel = await dbWrite.$transaction(async (tx) => {
    // Re-deleting a deleted model keeps the first delete's actor: the creator score reads `deletedBy`,
    // and an owner must not be able to overwrite a moderator's.
    const firstDelete = (await recordStatusAtDelete(tx, id)) > 0;
    const model = await tx.model.update({
      where: { id },
      data: {
        ...(firstDelete ? { deletedAt: new Date(), deletedBy: userId } : {}),
        status: ModelStatus.Deleted,
        modelVersions: {
          updateMany: {
            where: { status: { in: [ModelStatus.Published, ModelStatus.Scheduled] } },
            data: { status: ModelStatus.Deleted },
          },
        },
      },
      select: {
        id: true,
        userId: true,
        nsfwLevel: true,
        deletedBy: true,
        modelVersions: { select: { id: true } },
      },
    });
    if (!model) return null;

    // TODO - account for case that a user restores a model and doesn't want all posts to be re-published
    const versionIds = model.modelVersions.map(({ id }) => id);
    if (versionIds.length > 0)
      await tx.$executeRaw`
        UPDATE "Post"
        SET "metadata" = "metadata" || jsonb_build_object(
          'unpublishedAt', ${new Date().toISOString()},
          'unpublishedBy', ${userId}::int,
          'prevPublishedAt', "publishedAt"
                                       ),
            "publishedAt" = NULL
        WHERE
            "publishedAt" IS NOT NULL
        AND "userId" = ${model.userId}
        AND "modelVersionId" IN (${Prisma.join(
          model.modelVersions.map(({ id }) => id),
          ','
        )})
      `;

    return model;
  });

  const deletedVersionIds = deletedModel?.modelVersions.map((v) => v.id) ?? [];
  if (deletedVersionIds.length)
    void onStorySparkPostsHidden({ modelVersionIds: deletedVersionIds });
  // Refunded before the cache and index steps below: the delete has committed, and a failure in one
  // of them must not leave the bids standing. Without `onBidRefundFailed` its error is thrown last.
  let refundError: unknown;
  try {
    const { refundFailed } = await deleteBidsForModel({ modelId: id });
    if (refundFailed.length)
      onBidRefundFailed?.({ versionIds: deletedVersionIds, transactionIds: refundFailed });
  } catch (e) {
    if (onBidRefundFailed)
      onBidRefundFailed({ versionIds: deletedVersionIds, error: (e as Error)?.message });
    else refundError = e;
  }

  if (deletedModel) {
    await userModelCountCache.refresh(deletedModel.userId);
  }
  await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Delete }]);
  // Flag replica-lag BEFORE busting so a concurrent edge-miss read routes the
  // lag-aware version data (dataForModelsCache.lookupFn) to primary instead of
  // repopulating the just-busted cache with pre-delete state. Mirrors publish/
  // unpublish; version ids are in scope here from the delete transaction. (Same
  // scope caveat as updateModelById: the getModelsRaw base row is not lag-aware —
  // but for a delete the model row is gone, so a fresh read rebuilds to null→404,
  // never cached, so the base-row gap is benign on this path.)
  await preventModelVersionLagBatch(id, deletedVersionIds);
  // Drop the deleted model's post images from the image search index — parity
  // with unpublishModelById / permaDeleteModelById. The image index doesn't
  // filter on model status, so without this a soft-deleted model's images keep
  // surfacing in Meili-backed feeds even though the DB feed already hides them.
  // dbWrite to dodge replica lag on the just-committed txn (same as unpublish).
  if (deletedModel && deletedVersionIds.length) {
    try {
      const deletedPosts = await dbWrite.post.findMany({
        where: { modelVersionId: { in: deletedVersionIds }, userId: deletedModel.userId },
        select: { id: true },
      });
      if (deletedPosts.length) {
        const deletedImages = await dbWrite.image.findMany({
          where: { postId: { in: deletedPosts.map((p) => p.id) } },
          select: { id: true },
        });
        if (deletedImages.length)
          await queueImageSearchIndexUpdate({
            ids: deletedImages.map((i) => i.id),
            action: SearchIndexUpdateQueueAction.Delete,
          });
      }
    } catch (error) {
      // Best-effort: the model is already committed-deleted, so an index-queue
      // hiccup must not throw to the caller and skip the trailing cache busts.
      logToAxiom({
        type: 'error',
        name: 'model-delete-image-search-index',
        message: `Failed to queue image search index update for model ${id}`,
        error,
      });
    }
  }
  if (refundError) throw refundError;

  return deletedModel;
};

export const restoreModelById = async ({ id }: GetByIdInput) => {
  // Derive restored status from publishedAt so a previously-public model
  // returns to Unpublished (was public -> hidden) rather than Draft. Blanket
  // Draft would let the next publish reset publishedAt under the legacy gate
  // (the anti-bump SQL guard now blocks that, but mismatched status was its
  // own UX bug — restored work shouldn't pretend it was never published).
  //   publishedAt IS NULL    -> Draft
  //   publishedAt >  NOW()   -> Scheduled (future publish was queued)
  //   publishedAt <= NOW()   -> Unpublished
  //
  // 🔴 `"updatedAt" = now()` is load-bearing. This is `$queryRaw`, so Prisma's
  // `@updatedAt` does NOT fire and the row keeps the timestamp it carried while
  // deleted — the deletion instant, since `deleteModelById` writes through the
  // client.
  //
  // 🔴 READ THE REAPER'S PREDICATE BEFORE EDITING THIS COMMENT. Three successive
  // versions of it justified the bump with a story about what restoring does,
  // and all three were false. `remove-old-drafts` selects on:
  //
  //     status IN ('Draft','Deleted')
  //     AND m."updatedAt" < now() - INTERVAL '30 days'   -- REAP_AGE_DAYS
  //     AND mm."downloadCount" < 10
  //     AND m."availability" != 'Private'
  //     AND NOT EXISTS (recent ModelVersion) AND NOT EXISTS (recent ModelFile)
  //
  // `'Deleted'` is IN that set, so the clock is already running while the model
  // sits deleted: a low-download model is destroyed the night after
  // deletion + 30 days, still `Deleted`, having never been restored. Restoring
  // changes exactly one term — status goes `Deleted` -> `Draft` (still in the
  // set) or `Unpublished`/`Scheduled` (out of it). Nothing else the predicate
  // reads moves: the `ModelVersion` statement below is raw SQL and does not bump
  // `mv."updatedAt"` either, and downloadCount / availability / the ModelMetric
  // join are untouched. **The post-restore candidate set is therefore a strict
  // subset of the pre-restore one — without this bump, restoring can never make
  // a model reapable that was not already.** Do not re-justify this line with a
  // "restore it and it dies that night" scenario; no such model exists.
  //
  // What the bump actually buys, both real:
  //
  //  1. A PARTLY-SPENT CLOCK. Deleted day 0, restored day 29: without the bump
  //     the model is reaped the night of day 30/31 — one day after restore, with
  //     the version fence (where the delete set one at all) expiring at the same
  //     instant. The bump turns whatever remains of the window into a full
  //     REAP_AGE_DAYS, which is what a restored model is entitled to.
  //  2. THE `old-draft` WARNING, and this is the stronger one. That notification
  //     warns on `Draft` ONLY — a `Deleted` model is deliberately never warned —
  //     and its band is evaluated ONCE, at `U + OLD_DRAFT_NOTICE_DAYS` (23 days),
  //     never re-evaluated for that `U` (`model.notifications.ts`). A model
  //     restored while carrying its pre-restore `U` is now `Draft`, so it is
  //     warnable for the first time — but only if its band has not already gone
  //     by.
  //       - restored BEFORE `U + 23d`: the band still matches, and it IS warned.
  //         Deleted day 0, restored day 10 -> `Draft` at day 23 with `U` = day 0
  //         -> warned. The bump is not what saves this one.
  //       - restored AFTER `U + 23d` (the day-29 case above, or a path where
  //         `downloadCount` drops below 10 late): the band is in the past and is
  //         never revisited, so the model is cascade-deleted UNWARNED.
  //     So the bump re-arms the band, and that is the only way the user hears
  //     about it in the second case. Stated at that width deliberately: this
  //     comment tells the next editor not to justify the line from a story, so
  //     it has to meet its own bar.
  //
  // And independently of the reaper: restoring a model is a write to the row, so
  // the bump is what the column is supposed to mean.
  //
  // (Nuance, so the fences are not over-credited: `deleteModelById`'s nested
  // `modelVersions.updateMany` is scoped to `status IN (Published, Scheduled)`,
  // so a Draft-only model has NO ModelVersion row bumped at delete time. Those
  // timestamps are older still, making the fences less protective, not more.)
  //
  // Pinned by `no-unbumped-draft-status-write.test.ts` and exercised through
  // this function by `restore-model-updated-at.service.test.ts`.
  const result = await dbWrite.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ userId: number }[]>`
      UPDATE "Model"
      SET "deletedAt" = NULL,
          "deletedBy" = NULL,
          "status" = CASE
            WHEN "publishedAt" IS NULL      THEN 'Draft'::"ModelStatus"
            WHEN "publishedAt" >  NOW()     THEN 'Scheduled'::"ModelStatus"
            ELSE 'Unpublished'::"ModelStatus"
          END,
          "updatedAt" = now()
      WHERE id = ${id}
        AND "status" = 'Deleted'::"ModelStatus"
      RETURNING "userId"
    `;
    await tx.$executeRaw`
      UPDATE "ModelVersion"
      SET "status" = CASE
        WHEN "publishedAt" IS NULL  THEN 'Draft'::"ModelStatus"
        WHEN "publishedAt" >  NOW() THEN 'Scheduled'::"ModelStatus"
        ELSE 'Unpublished'::"ModelStatus"
      END
      WHERE "modelId" = ${id}
        AND "status" = 'Deleted'::"ModelStatus"
    `;
    return rows[0] ?? null;
  });

  if (!result) return null;
  await userModelCountCache.refresh(result.userId);

  return { id, userId: result.userId };
};

const PERMA_DELETE_ACTOR = { system: 'perma-delete-model' } as const;

export const permaDeleteModelById = async ({
  id,
}: GetByIdInput & {
  userId: number;
}) => {
  // Read before anything goes: `CollectionItem` cascades from `Model`, `Post` AND `Image`, so
  // afterwards there is nothing left to read. The resolver is non-throwing, so a failure costs the
  // reindex, not the deletion.
  const collectionsToRebuild = await getCollectionIdsForModelCascade({ modelId: id });

  // primary: these reads pick what the deletes below remove.
  const model = await dbWrite.model.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      nsfwLevel: true,
      modelVersions: { select: { id: true } },
    },
  });
  if (!model) throw new TRPCError({ code: 'NOT_FOUND', message: `No model with id ${id}` });
  // The ModelFile urls and version ids, read before the cascade removes them, for the storage
  // cleanup and the storage-resolver deregister after the delete.
  const versionIds = model.modelVersions.map((version) => version.id);
  // primary: read just before the cascade removes the rows.
  const modelFiles = await dbWrite.modelFile.findMany({
    where: { modelVersion: { modelId: id } },
    select: { url: true },
  });
  const modelFileUrls = modelFiles.map((f) => f.url);
  // primary: picks the posts the delete below removes.
  const posts = await dbWrite.post.findMany({
    where: { userId: model.userId, modelVersionId: { in: versionIds } },
    select: { id: true },
  });
  const postIds = posts.map((post) => post.id);
  const imageIds = postIds.length
    ? (
        await dbWrite.$queryRaw<{ id: number }[]>`
          SELECT id FROM "Image" WHERE "postId" = ANY(${postIds}::int[])`
      ).map((image) => image.id)
    : [];

  // Images, then posts, then the model: no transaction, so a step that fails leaves the ones after
  // it, which a retry deletes.
  await deleteImages(imageIds, { actor: PERMA_DELETE_ACTOR, updatePosts: false });
  await deletePostRows(kyselyOver(dbWrite), { ids: postIds, actor: PERMA_DELETE_ACTOR });
  const [deletedModel] = await withVersionAirBust(
    versionIds,
    () => dbWrite.$queryRaw<{ id: number; userId: number; nsfwLevel: number }[]>`
      DELETE FROM "Model" m
      WHERE m.id = ${id}
      RETURNING m.id, m."userId", m."nsfwLevel"
    `
  );
  // Gone already, by a concurrent delete.
  if (!deletedModel) throw new TRPCError({ code: 'NOT_FOUND', message: `No model with id ${id}` });

  // Each step after the deletes is independently best-effort. The rows are
  // gone, so a downstream failure in bid cleanup or search-index
  // queueing must NOT shortcut the S3 cleanup — otherwise we leak orphan
  // objects in B2/R2 every time one of these auxiliary services hiccups.
  try {
    await deleteBidsForModel({ modelId: deletedModel.id });
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-perma-delete-bids',
      message: `Failed to delete bids for model ${id}`,
      error,
    });
  }
  try {
    await modelsSearchIndex.queueUpdate([
      { id: deletedModel.id, action: SearchIndexUpdateQueueAction.Delete },
    ]);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-perma-delete-search-index',
      message: `Failed to queue search index update for model ${id}`,
      error,
    });
  }
  // Rebuild the collections that held this model, its posts or its gallery images,
  // using the snapshot read before the deletes — the membership rows cascaded away with
  // them, so this is the only remaining record of which documents went stale.
  // `enqueueCollectionRebuild` never throws by contract; wrapped so a broken contract
  // cannot skip the S3 and storage-resolver cleanup below.
  try {
    await enqueueCollectionRebuild({
      ...collectionsToRebuild,
      source: 'model-perma-delete',
    });
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-perma-delete-collection-search-index',
      message: `Failed to queue collection search index update for model ${id}`,
      // `logToAxiom` stringifies its payload, and a bare Error serialises to `{}`.
      error: safeError(error),
    });
  }
  // Clean up S3 objects for all deleted ModelFiles (admin-triggered, latency-tolerant → await).
  if (modelFileUrls.length > 0) {
    try {
      await deleteModelFileObjects(modelFileUrls);
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'model-perma-delete-s3-objects',
        message: `Failed to delete S3 objects for model ${id}`,
        error,
      });
    }
  }
  // After the deletes: deregister storage-resolver file_locations for every version
  // this model owned. For a tiered file the real backend object is keyed by
  // file_locations.path (not the stale ModelFile.url the S3 cleanup used), and
  // the surviving row keeps that object whitelisted against the dereference-
  // quarantine sweep — a permanent leak. Best-effort + never throws.
  if (versionIds.length > 0) {
    try {
      await deregisterFileLocationsBatch(versionIds);
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'model-perma-delete-deregister-file-locations',
        message: `Failed to deregister file locations for model ${id}`,
        error,
      });
    }
  }

  return deletedModel;
};

const prepareModelVersions = (versions: ModelInput['modelVersions']) => {
  return versions.map(({ files, ...version }) => {
    // Keep tab whether there's a file format-type conflict.
    // We needed to manually check for this because Prisma doesn't do
    // error handling all too well
    const fileConflicts: Record<string, boolean> = {};

    return {
      ...version,
      files: files.map((file) => {
        const preparedFile = prepareFile(file);
        const {
          type,
          metadata: { format, size },
        } = preparedFile;
        const key = [size, type, format].filter(Boolean).join('-');

        if (fileConflicts[key])
          throw new TRPCError({
            code: 'CONFLICT',
            message: `Only 1 ${key.replace(
              '-',
              ' '
            )} file can be attached to a version, please review your uploads and try again`,
          });
        else fileConflicts[key] = true;

        return preparedFile;
      }),
    };
  });
};

export async function applyModelFlagSideEffects({
  before,
  after,
  tagsChanged = false,
}: {
  before: {
    poi: boolean;
    minor: boolean;
    sfwOnly: boolean;
    nsfw: boolean;
    gallerySettings: Prisma.JsonValue;
  };
  after: {
    id: number;
    name: string;
    description: string | null;
    poi: boolean;
    nsfw: boolean;
    minor: boolean;
    sfwOnly: boolean;
    status: ModelStatus;
    gallerySettings: Prisma.JsonValue;
  };
  tagsChanged?: boolean;
}): Promise<void> {
  const { id } = after;
  const poiChanged = after.poi !== before.poi;
  const minorChanged = after.minor !== before.minor || after.sfwOnly !== before.sfwOnly;

  const prevGallerySettings = before.gallerySettings as ModelGallerySettingsSchema;
  const newGallerySettings = after.gallerySettings as ModelGallerySettingsSchema;
  const galleryBrowsingLevelChanged = prevGallerySettings?.level !== newGallerySettings?.level;

  // The served level is held by the flags too (see heldGalleryLevel), not only by the stored one.
  // First, so a failing tag refresh or search enqueue below cannot leave a new hold unserved.
  if (galleryBrowsingLevelChanged || minorChanged) await bustModelGallerySettings([id]);

  // Update search index if listing changes
  const listingChanged = tagsChanged || poiChanged || minorChanged;
  if (listingChanged) {
    await modelTagCache.refresh(id);
    if (tagsChanged) await modelVotableTagsCache.bust(id);
    await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);
  }

  let modelVersionIds: number[] | undefined;

  // A sfwOnly-only change leaves image rows alone: they carry no sfwOnly. A minor model re-syncs
  // its images on every flag write, so an image added since the last one is flagged too.
  const syncImageFlags = after.minor !== before.minor || poiChanged || after.minor;
  // An image's own minor flag (set by a scan or a moderator) is written only by a change to the
  // model's minor flag or by a minor model: a poi-only change on a non-minor model leaves it.
  const syncMinor = after.minor !== before.minor || after.minor;
  if (minorChanged || poiChanged) {
    modelVersionIds = (
      await dbWrite.modelVersion.findMany({ where: { modelId: id }, select: { id: true } })
    ).map(({ id }) => id);

    if (modelVersionIds.length !== 0) {
      // Set-based on purpose: a gallery can hold hundreds of thousands of images, and
      // binding one parameter per image id blows past Postgres' 65535 parameter limit.
      // The value guard keeps a re-toggle from rewriting every row (and re-queueing every
      // id into the search index) when the flags already match.
      // Whoever lifts the model, `minor` stays on withheld images, on owner self-flags and on
      // flags a moderator kept, and `poi` stays on withheld images, until a moderator releases
      // them on the image. Setting either flag stays unguarded.
      const notWithheld = Prisma.sql`NOT ${Prisma.raw(
        moderatorWithheldSql('i', { csamReview: false })
      )}`;
      const minorWrite = !syncMinor
        ? Prisma.sql`false`
        : after.minor
        ? Prisma.sql`true`
        : Prisma.sql`${notWithheld} AND NOT ${Prisma.raw(minorFlagHeldOnLiftSql('i'))}`;
      const poiWrite = after.poi ? Prisma.sql`true` : notWithheld;
      const updatedImages = !syncImageFlags
        ? []
        : await dbWrite.$queryRaw<{ id: number }[]>`
        UPDATE "Image" i
          SET minor = CASE WHEN i.minor IS DISTINCT FROM ${after.minor} AND ${minorWrite}
                THEN ${after.minor} ELSE i.minor END,
              poi = CASE WHEN i.poi IS DISTINCT FROM ${after.poi} AND ${poiWrite}
                THEN ${after.poi} ELSE i.poi END
        FROM "Post" p
        WHERE i."postId" = p.id
          AND p."modelVersionId" IN (${Prisma.join(modelVersionIds, ',')})
          AND (${
            syncMinor
              ? Prisma.sql`(i.minor IS DISTINCT FROM ${after.minor} AND ${minorWrite}) OR`
              : Prisma.empty
          } (i.poi IS DISTINCT FROM ${after.poi} AND ${poiWrite}))
        RETURNING i.id
      `;

      if (updatedImages.length !== 0) {
        await queueImageSearchIndexUpdate({
          ids: updatedImages.map(({ id }) => id),
          action: SearchIndexUpdateQueueAction.Update,
        });
      }

      await bustMvCache(modelVersionIds, id);
      // The documents showing these images apply the minor rule. Not awaited: a gallery can be
      // large, and it never throws.
      if (after.minor !== before.minor && updatedImages.length !== 0)
        void queueDocumentsForImageMinorChanges({
          minorImageIds: updatedImages.map(({ id }) => id),
        });
    }
  }

  const heldLevelChanged = galleryBrowsingLevelChanged && (after.minor || after.sfwOnly);
  // The search document carries the held showcase, so it is rebuilt at the new level.
  if (heldLevelChanged && !listingChanged)
    await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);
  if (minorChanged || heldLevelChanged) await purgeHeldShowcase(id, modelVersionIds);
  // Not awaited: finding the collections can be slow, and it never throws.
  if (minorChanged || heldLevelChanged) {
    void queueModelCollectionsReindex([id]);
    void queueModelArticlesReindex(id);
  }
}

/**
 * After a write that changes what the public API serves of a minor or SFW-only model's showcase
 * (a flag, or its gallery level), drop the cached public bodies. Best-effort: a failure is logged
 * and the write stands.
 */
export async function purgeHeldShowcase(modelId: number, modelVersionIds?: number[]) {
  try {
    const versionIds =
      modelVersionIds ??
      (await dbWrite.modelVersion.findMany({ where: { modelId }, select: { id: true } })).map(
        ({ id }) => id
      );
    await purgePublicModelShowcaseEdgeCache(modelId, versionIds);
  } catch (error) {
    logToAxiom({
      type: 'warning',
      name: 'showcase-hold-edge-purge',
      message: 'model showcase level changed; public API edge cache not purged',
      modelId,
      error: safeError(error),
    });
  }
}

// Kept in sync with `lockableProperties` in ModelUpsertForm.tsx — these are the
// fields the "Set as Minor" quick action locks against creator edits.
export const MINOR_LOCKED_PROPERTIES = ['minor', 'nsfw', 'sfwOnly'];

export type ModelMinorActivity =
  | 'setMinor'
  | 'unsetMinor'
  | 'setMinorAutoHash'
  | 'setMinorTextScan'
  | 'rollbackMinorAutoHash';

export { MINOR_FLAG_SNAPSHOT_KEY };

// Flagging minor overwrites nsfw/sfwOnly/gallerySettings.level and propagates
// `minor` to every image, keeping no record of what was there before — so without
// this the change is unrecoverable, whether a job or a moderator made it.
// `source` is what lets a bulk rollback undo only the automated flags and leave
// deliberate moderator decisions alone.
// A re-flag of a model that is still minor never clobbers the original pre-state; a snapshot left
// behind by an unset is replaced, or the new flag would inherit the old one's source and pre-state.
// Best-effort — losing the snapshot must block a later rollback, not the flag itself, so a failure is
// rolled back to a savepoint and returned for the caller to log after commit. Runs on the flag's own
// transaction: on another connection it would wait on the row lock that transaction holds.
async function captureMinorFlagSnapshot(
  tx: Prisma.TransactionClient,
  modelId: number,
  source: MinorFlagSnapshot['source']
) {
  await tx.$executeRaw`SAVEPOINT minor_flag_snapshot`;
  try {
    await tx.$executeRaw`
      UPDATE "Model" m
      SET meta = ${asJsonbObjectSql('m.meta')} || jsonb_build_object(
        ${MINOR_FLAG_SNAPSHOT_KEY}, jsonb_build_object(
          'at', now(),
          'source', ${source},
          'prevMinor', m.minor,
          'prevNsfw', m.nsfw,
          'prevSfwOnly', m."sfwOnly",
          'prevGalleryLevel', (m."gallerySettings"->>'level')::int,
          'prevLockedProperties', to_jsonb(COALESCE(m."lockedProperties", ARRAY[]::text[])),
          'prevMinorImageIds', COALESCE((
            SELECT jsonb_agg(i.id)
            FROM "ModelVersion" mv
            JOIN "Post" p ON p."modelVersionId" = mv.id
            JOIN "Image" i ON i."postId" = p.id
            WHERE mv."modelId" = m.id AND i.minor
          ), '[]'::jsonb)
        )
      )
      WHERE m.id = ${modelId}
        AND (NOT (COALESCE(m.meta, '{}'::jsonb) ? ${MINOR_FLAG_SNAPSHOT_KEY}) OR NOT m.minor)
    `;
    await tx.$executeRaw`RELEASE SAVEPOINT minor_flag_snapshot`;
    return null;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT minor_flag_snapshot`;
    return error;
  }
}

// Waiting on the row lock counts against the transaction's timeout, and a save or publish can hold
// that lock for as long as its own 30s.
const lockedWriteOptions = { maxWait: 10000, timeout: 30000 };

/** The model row a flag setter decides from, re-read under a lock held for its write. */
async function lockFlagRow(tx: Prisma.TransactionClient, id: number) {
  const row = await lockModelRow(tx, id);
  if (!row) throw throwNotFoundError(`No model with id ${id}`);
  return row;
}

const flagResultSelect = {
  id: true,
  name: true,
  description: true,
  poi: true,
  nsfw: true,
  minor: true,
  sfwOnly: true,
  status: true,
  gallerySettings: true,
} satisfies Prisma.ModelSelect;

function minorFlagSource(activity: ModelMinorActivity | undefined): MinorFlagSnapshot['source'] {
  if (activity === 'setMinorAutoHash') return 'auto';
  if (activity === 'setMinorTextScan') return 'text-scan';
  return 'manual';
}

// An earlier attempt set the flag but died before propagating it, so the row already reads as flagged
// and diffing against it would skip the gallery, search and image work. The flag snapshot holds the
// state from before the flag, which is what that work has to be diffed against.
async function priorStateForReapply<
  T extends { minor: boolean; sfwOnly: boolean; nsfw: boolean; gallerySettings: Prisma.JsonValue }
>(id: number, minor: boolean, before: T): Promise<T> {
  const row = await dbWrite.model.findUnique({ where: { id }, select: { meta: true } });
  const snapshot = (row?.meta as ModelMeta | null)?.minorFlagSnapshot;
  const gallery = (before.gallerySettings ?? {}) as Record<string, unknown>;
  return {
    ...before,
    minor: !minor,
    ...(snapshot && {
      sfwOnly: snapshot.prevSfwOnly ?? before.sfwOnly,
      nsfw: snapshot.prevNsfw ?? before.nsfw,
      gallerySettings: {
        ...gallery,
        level: snapshot.prevGalleryLevel ?? undefined,
      } as Prisma.JsonValue,
    }),
  };
}

export async function setModelMinor({
  id,
  minor,
  userId,
  activity,
  tracker,
  isModerator,
  recordTextScanRuling,
  reapplySideEffects,
  reason,
  note,
  textHash,
}: SetModelMinorInput & {
  /** Recorded on the moderator's text-scan ruling when `recordTextScanRuling` is set. */
  reason?: string;
  note?: string;
  /** The flagged text the moderator ruled on; stamped instead of the model's current text. */
  textHash?: string;
  userId: number;
  activity?: ModelMinorActivity;
  tracker?: Tracker;
  isModerator?: boolean;
  recordTextScanRuling?: boolean;
  /** Redo the fan-out for a flag an earlier attempt set but did not finish propagating. */
  reapplySideEffects?: boolean;
}) {
  // Dynamic: model.service is imported almost everywhere; only the ruling branches need the profiles.
  const loadAppealTextHash = () => import('~/server/services/text-scan/actions/appeal-text-hash');

  if (!minor && recordTextScanRuling) {
    const { stampModeratorTextScanRuling } = await loadAppealTextHash();
    const stamped = await stampModeratorTextScanRuling({
      modelId: id,
      userId,
      label: 'minor',
      reason,
      note,
      textHash,
    });
    if (!stamped)
      logToAxiom({
        type: 'error',
        name: 'text-scan',
        message: 'moderator minor ruling not recorded: model text unreadable',
        modelId: id,
      });
  }

  const heldVerdict = await import('~/server/services/text-scan/actions/model-nsfw');
  const { before, data, result, snapshotError } = await dbWrite.$transaction(async (tx) => {
    const before = await lockFlagRow(tx, id);
    const byModerator =
      minorFlagSource(activity) === 'manual' || (isModerator && activity === 'setMinorTextScan');
    if (minor && byModerator) await refuseWhileMinorRevertLive(tx, id);

    // Must run before the update below and before side effects propagate `minor`
    // to images, or the snapshot records post-flag state.
    const snapshotError = minor
      ? await captureMinorFlagSnapshot(tx, id, minorFlagSource(activity))
      : null;
    // The setMinor audit lands after the commit, so a revert claim in between would not see it. Only
    // an already-minor model keeps the automation's snapshot; any other set has just replaced it.
    const kept = (before.meta as ModelMeta | null)?.[MINOR_FLAG_SNAPSHOT_KEY]?.source;
    if (
      minor &&
      minorFlagSource(activity) === 'manual' &&
      before.minor &&
      (kept === 'auto' || kept === 'text-scan')
    )
      await tx.$executeRaw`
        UPDATE "Model" m
        SET meta = jsonb_set(m.meta, ARRAY[${MINOR_FLAG_SNAPSHOT_KEY}, 'manualSetAt'], to_jsonb(now()))
        WHERE m.id = ${id}
          AND m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' IN ('auto', 'text-scan')
      `;

    const prevLockedProperties = before.lockedProperties ?? [];
    const lockedProperties = minor
      ? uniq([...prevLockedProperties, ...MINOR_LOCKED_PROPERTIES])
      : prevLockedProperties.filter((prop) => !MINOR_LOCKED_PROPERTIES.includes(prop));

    const prevGallerySettings = before.gallerySettings as ModelGallerySettingsSchema;

    // A rollback restores its own snapshot after this write, and settles the override then.
    const lift =
      !minor && before.minor && activity !== 'rollbackMinorAutoHash'
        ? await liftRestore(
            tx,
            id,
            { ...before, minor: false, lockedProperties },
            { minorLift: true }
          )
        : undefined;
    if (!minor && before.minor) await markMinorSnapshotSuperseded(tx, id);

    // Unset leaves sfwOnly/nsfw/gallerySettings untouched unless a recorded ruling comes back —
    // the model may have been legitimately SFW-only before it was flagged, and guessing wrong
    // would silently re-open NSFW generation nobody asked to re-open.
    const data = minor
      ? {
          minor: true,
          nsfw: false,
          sfwOnly: true,
          gallerySettings: { ...prevGallerySettings, level: minorContentBrowsingLevelsFlag },
          lockedProperties,
        }
      : {
          minor: false,
          lockedProperties,
          ...(lift && restoredFlagData(lift, prevGallerySettings)),
        };

    const result = await tx.model.update({ where: { id }, data, select: flagResultSelect });
    if (minor && before.meta?.restrictedNsfwVerdict?.liftedBy)
      await heldVerdict.dropLiftedBy(tx, id, { flagged: true });
    else if (before.minor)
      await heldVerdict.holdLeadAfterFlagLift(
        tx,
        id,
        activity === 'rollbackMinorAutoHash' ? 'hashRevert' : 'moderator'
      );
    return { before, data, result, snapshotError };
  }, lockedWriteOptions);
  if (snapshotError)
    logToAxiom({
      type: 'error',
      name: 'minor-flag-snapshot',
      message: snapshotError instanceof Error ? snapshotError.message : String(snapshotError),
      modelId: id,
    });

  await preventReplicationLag('model', id);
  const modActivity = activity ?? (minor ? 'setMinor' : 'unsetMinor');
  // Audit before the fan-out: the flag write has already committed, so a fan-out failure
  // must not cost the record of who flipped it — and neither audit write may block the
  // fan-out, so both swallow their own errors.
  await trackModActivity(userId, {
    entityType: 'model',
    entityId: id,
    activity: modActivity,
  }).catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'set-model-minor-track-activity',
      message: `Failed to track mod activity for model ${id}`,
      error,
    })
  );
  if (tracker) {
    tracker
      .entityChanges(
        diffEntityChanges({
          entityType: 'Model',
          entityId: id,
          ownerId: before.userId,
          before,
          after: data as Record<string, unknown>,
          actorRole: resolveActorRole({
            actorUserId: userId,
            ownerId: before.userId,
            isModerator,
          }),
          reason: modActivity,
        })
      )
      .catch(() => null);
  }
  await applyModelFlagSideEffects({
    before: reapplySideEffects ? await priorStateForReapply(id, minor, before) : before,
    after: result,
  });
  if (!minor && 'nsfw' in data && data.nsfw !== before.nsfw) await refreshRestoredRating(id);
  if (!minor && result.poi) await reassertModelPoiRestrictions(id);
  // The ruling went in ahead of the write above; this only closes the owner's now-moot appeal.
  if (!minor && recordTextScanRuling && before.minor) {
    const { settleFlagAppealsAfterModeratorLift } = await loadAppealTextHash();
    await settleFlagAppealsAfterModeratorLift({
      modelId: id,
      userId,
      liftedLabels: ['minor'],
      recordRulings: false,
    });
  }

  return result;
}

// Kept in sync with `lockableProperties` in ModelUpsertForm.tsx — these are the
// fields the "Set as SFW" quick action locks against creator edits.
export const SFW_ONLY_LOCKED_PROPERTIES = ['nsfw', 'sfwOnly'];

export async function setModelSfwOnly({
  id,
  sfwOnly,
  userId,
  tracker,
  isModerator,
}: SetModelSfwOnlyInput & { userId: number; tracker?: Tracker; isModerator?: boolean }) {
  const { before, data, result } = await dbWrite.$transaction(async (tx) => {
    const before = await lockFlagRow(tx, id);

    // Both invariants are enforced by `ModelUpsertForm`'s schema, so clearing the flag here
    // would leave a model no creator could save again.
    if (!sfwOnly) {
      if (before.minor)
        throw throwBadRequestError('Minor models are SFW only. Unset as Minor first.');
      if (before.availability === Availability.Private)
        throw throwBadRequestError('Private models must be SFW only.');
    }

    const prevLockedProperties = before.lockedProperties ?? [];
    const lockedProperties = sfwOnly
      ? uniq([...prevLockedProperties, ...SFW_ONLY_LOCKED_PROPERTIES])
      : prevLockedProperties.filter((prop) => !SFW_ONLY_LOCKED_PROPERTIES.includes(prop));

    const prevGallerySettings = before.gallerySettings as ModelGallerySettingsSchema;
    // A moderator's own ruling on the rating replaces what a lift would restore.
    if (before.meta?.ownerFlagOverride) await writeOwnerFlagOverride(tx, id, null);
    await markMinorSnapshotSuperseded(tx, id);

    // Unset deliberately leaves nsfw untouched — the model may have been legitimately SFW before
    // it was flagged, and guessing wrong would silently re-open NSFW generation nobody asked to
    // re-open. The PG/PG-13 cap goes only with an unlocked flag, as on a save (savedGalleryLevel).
    const galleryLevel = savedGalleryLevel(prevGallerySettings?.level, before, { poi: before.poi });
    const data = sfwOnly
      ? {
          sfwOnly: true,
          nsfw: false,
          gallerySettings: { ...prevGallerySettings, level: sfwBrowsingLevelsFlag },
          lockedProperties,
        }
      : {
          sfwOnly: false,
          lockedProperties,
          ...(galleryLevel !== prevGallerySettings?.level && {
            gallerySettings: { ...prevGallerySettings, level: galleryLevel },
          }),
        };

    const result = await tx.model.update({ where: { id }, data, select: flagResultSelect });
    // A moderator's lift is not a ruling on the rating: a lead the lock held waits for one.
    if (!sfwOnly && isModerator !== false) {
      const { holdLeadAfterSfwOnlyLift } = await import(
        '~/server/services/text-scan/actions/model-nsfw'
      );
      await holdLeadAfterSfwOnlyLift(tx, id);
    }
    return { before, data, result };
  }, lockedWriteOptions);

  await preventReplicationLag('model', id);
  // The owner's own untick applies a lead the lock held, as their save does.
  if (!sfwOnly && isModerator === false) {
    const { applyHeldRestrictedVerdict } = await import(
      '~/server/services/text-scan/actions/model-nsfw'
    );
    await applyHeldRestrictedVerdict(id, { ownerCleared: true }).catch((error: Error) =>
      logToAxiom({
        name: 'text-scan',
        type: 'error',
        message: 'held restricted nsfw verdict not applied',
        modelId: id,
        error: error.message,
      })
    );
  }
  const modActivity = sfwOnly ? 'setSfwOnly' : 'unsetSfwOnly';
  await trackModActivity(userId, {
    entityType: 'model',
    entityId: id,
    activity: modActivity,
  }).catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'set-model-sfw-only-track-activity',
      message: `Failed to track mod activity for model ${id}`,
      error,
    })
  );
  if (tracker) {
    tracker
      .entityChanges(
        diffEntityChanges({
          entityType: 'Model',
          entityId: id,
          ownerId: before.userId,
          before,
          after: data as Record<string, unknown>,
          actorRole: resolveActorRole({
            actorUserId: userId,
            ownerId: before.userId,
            isModerator,
          }),
          reason: modActivity,
        })
      )
      .catch(() => null);
  }
  await applyModelFlagSideEffects({ before, after: result });

  return result;
}

export type ModelPoiActivity = 'setPoi' | 'unsetPoi' | 'setPoiAutoHash' | 'revertPoiAutoHash';

export const POI_FLAG_SNAPSHOT_KEY = 'poiFlagSnapshot';
export const POI_HASH_MATCH_KEY = 'poiHashMatch';
export const POI_HASH_CLEARED_KEY = 'poiHashCleared';

/** A human said "not a real person": the match no longer applies to files already uploaded. */
export async function clearPoiHashMeta(modelId: number) {
  await dbWrite.$executeRaw`
    UPDATE "Model" m
    SET meta = (${asJsonbObjectSql(
      'm.meta'
    )} - ${POI_FLAG_SNAPSHOT_KEY}::text - ${POI_HASH_MATCH_KEY}::text)
      || jsonb_build_object(${POI_HASH_CLEARED_KEY}::text, jsonb_build_object('at', now()))
    WHERE m.id = ${modelId}
  `;
}

/** A flag set by hand takes the model off the match queue. On a model that was not flagged, any
 *  snapshot is left by an automated attempt that never applied, and is not this flag's. */
async function dropPoiHashLead(modelId: number, { staleSnapshot }: { staleSnapshot: boolean }) {
  await dbWrite.$executeRaw`
    UPDATE "Model" m
    SET meta = ${asJsonbObjectSql('m.meta')} - ${POI_HASH_MATCH_KEY}::text${
    staleSnapshot ? Prisma.sql` - ${POI_FLAG_SNAPSHOT_KEY}::text` : Prisma.empty
  }
    WHERE m.id = ${modelId}
  `;
}

// Unlike the minor snapshot this is not best-effort: without it the automated flag could neither be
// reverted nor appealed, so the caller does not apply the flag. Runs on the flag's own transaction:
// on another connection it would wait on the row lock that transaction holds.
async function capturePoiFlagSnapshot(tx: Prisma.TransactionClient, modelId: number) {
  const captured = await tx.$executeRaw`
      UPDATE "Model" m
      SET meta = ${asJsonbObjectSql('m.meta')} || jsonb_build_object(
        ${POI_FLAG_SNAPSHOT_KEY}::text, jsonb_build_object(
          'at', now(),
          'source', 'auto',
          'prevNsfw', m.nsfw,
          'prevSfwOnly', m."sfwOnly",
          'prevGalleryLevel', (m."gallerySettings"->>'level')::int,
          'prevLockedProperties', to_jsonb(COALESCE(m."lockedProperties", ARRAY[]::text[]))
        )
      )
      WHERE m.id = ${modelId} AND NOT m.poi
    `;
  if (!captured) throw new Error(`No real-person flag snapshot recorded for model ${modelId}`);
}

/**
 * Set or lift a model's "depicts a real person" flag, as a moderator — what the model edit form's POI
 * checkbox does, without the form. Setting it applies the restrictions a POI model always carries
 * (SFW-only, not NSFW, SFW gallery, those fields locked against the creator), the same set
 * `reassertModelPoiRestrictions` keeps in force; `applyModelFlagSideEffects` then carries `poi` to the
 * model's images and the search index, which is what flags images made with it.
 *
 * Lifting mirrors `setModelMinor`'s unset: the ruling is stamped BEFORE the write, so a text scan
 * landing mid-lift sees it and does not re-flag (a flag set after the read that decides this gets its
 * ruling right after the write); sfwOnly/nsfw are left as they are unless the lift brings back a
 * recorded ruling (`replacedNsfwRuling`); and the owner's now-moot appeal is closed.
 *
 * Any lift also stamps `poiHashCleared`, so the hash match does not re-flag files that predate it.
 */
export async function setModelPoi({
  id,
  poi,
  userId,
  tracker,
  isModerator,
  activity,
  fromAppeal,
  onlyIf,
}: SetModelPoiInput & {
  userId: number;
  tracker?: Tracker;
  isModerator?: boolean;
  activity?: ModelPoiActivity;
  /** The appeal resolver stamps its own grant and closes the appeal itself afterwards. */
  fromAppeal?: boolean;
  /** Checked on the locked row: when false nothing is written and this returns null. */
  onlyIf?: (row: NonNullable<LockedModelRow>) => boolean;
}) {
  const loadAppealTextHash = () => import('~/server/services/text-scan/actions/appeal-text-hash');
  const stampLift = async () => {
    const { stampModeratorTextScanRuling } = await loadAppealTextHash();
    const stamped = await stampModeratorTextScanRuling({ modelId: id, userId, label: 'poi' });
    if (!stamped)
      logToAxiom({
        type: 'error',
        name: 'text-scan',
        message: 'moderator poi ruling not recorded: model text unreadable',
        modelId: id,
      });
  };
  // The ruling is written on its own connection, so it cannot go inside the locked write below.
  const flagged = await dbWrite.model.findUnique({ where: { id }, select: { poi: true } });
  if (!flagged) throw throwNotFoundError(`No model with id ${id}`);
  // A guarded lift (the queue's revert) may be refused under the lock, so its ruling waits for the
  // write. Deliberate: the gap only lets a text scan re-flag, which a moderator then sees; stamping
  // ahead would leave a false ruling on a refused revert.
  const stampedAhead = !poi && flagged.poi && !fromAppeal && !onlyIf;
  if (stampedAhead) await stampLift();

  const heldVerdict = await import('~/server/services/text-scan/actions/model-nsfw');
  const written = await dbWrite.$transaction(async (tx) => {
    const before = await lockFlagRow(tx, id);
    if (onlyIf && !onlyIf(before)) return null;

    const prevLockedProperties = before.lockedProperties ?? [];
    // A lift keeps whatever a minor flag still locks: the two share nsfw/sfwOnly.
    const lockedProperties = poi
      ? uniq([...prevLockedProperties, ...POI_LOCKED_PROPERTIES])
      : uniq([
          ...prevLockedProperties.filter((prop) => !POI_LOCKED_PROPERTIES.includes(prop)),
          ...(before.minor ? MINOR_LOCKED_PROPERTIES : []),
        ]);

    const prevGallerySettings = before.gallerySettings as ModelGallerySettingsSchema;
    // A hash revert restores its own snapshot after this write, and settles the override then.
    const lift =
      !poi && before.poi && activity !== 'revertPoiAutoHash'
        ? await liftRestore(
            tx,
            id,
            { ...before, poi: false, lockedProperties },
            { minorLift: false }
          )
        : undefined;
    const data = poi
      ? {
          poi: true,
          nsfw: false,
          sfwOnly: true,
          gallerySettings: { ...prevGallerySettings, level: sfwBrowsingLevelsFlag },
          lockedProperties,
        }
      : {
          poi: false,
          lockedProperties,
          ...(lift && restoredFlagData(lift, prevGallerySettings)),
        };

    // Before the write, or the snapshot records the flagged state.
    if (poi && !before.poi && activity === 'setPoiAutoHash') await capturePoiFlagSnapshot(tx, id);

    const result = await tx.model.update({ where: { id }, data, select: flagResultSelect });
    if (poi && before.meta?.restrictedNsfwVerdict?.liftedBy)
      await heldVerdict.dropLiftedBy(tx, id, { flagged: true });
    else if (before.poi)
      await heldVerdict.holdLeadAfterFlagLift(
        tx,
        id,
        activity === 'revertPoiAutoHash' ? 'hashRevert' : 'moderator'
      );
    return { before, data, result };
  }, lockedWriteOptions);
  if (!written) return null;
  const { before, data, result } = written;
  const lifting = !poi && before.poi;
  // The flag landed after the read above: the lift still records the ruling, just after the write.
  // The lift has committed, so a failed stamp must not cost it the follow-up below.
  if (lifting && !fromAppeal && !stampedAhead)
    await stampLift().catch((error) =>
      logToAxiom({
        type: 'error',
        name: 'text-scan',
        message: `moderator poi ruling not recorded: ${
          error instanceof Error ? error.message : error
        }`,
        modelId: id,
      })
    );

  if (poi)
    await dropPoiHashLead(id, { staleSnapshot: !before.poi && activity !== 'setPoiAutoHash' });
  else if (lifting) await clearPoiHashMeta(id);

  await preventReplicationLag('model', id);
  const modActivity = activity ?? (poi ? 'setPoi' : 'unsetPoi');
  await trackModActivity(userId, {
    entityType: 'model',
    entityId: id,
    activity: modActivity,
  }).catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'set-model-poi-track-activity',
      message: `Failed to track mod activity for model ${id}`,
      error,
    })
  );
  if (tracker) {
    tracker
      .entityChanges(
        diffEntityChanges({
          entityType: 'Model',
          entityId: id,
          ownerId: before.userId,
          before,
          after: data as Record<string, unknown>,
          actorRole: resolveActorRole({
            actorUserId: userId,
            ownerId: before.userId,
            isModerator,
          }),
          reason: modActivity,
        })
      )
      .catch(() => null);
  }
  await applyModelFlagSideEffects({ before, after: result });
  if (!poi && 'nsfw' in data && data.nsfw !== before.nsfw) await refreshRestoredRating(id);
  if (lifting && !fromAppeal) {
    const { settleFlagAppealsAfterModeratorLift } = await loadAppealTextHash();
    await settleFlagAppealsAfterModeratorLift({
      modelId: id,
      userId,
      liftedLabels: ['poi'],
      recordRulings: false,
    });
  }

  return result;
}

const MODEL_FLAG_ACTIVITIES = {
  poi: ['setPoi', 'unsetPoi'],
  minor: ['setMinor', 'unsetMinor'],
  sfwOnly: ['setSfwOnly', 'unsetSfwOnly'],
} as const;

/**
 * The moderation-log activities for a moderator's model save: the names the set-flag actions write,
 * one per flag the save flipped, plus one per property it locked or unlocked. A field the save did
 * not send is one it did not change.
 */
function moderatorFlagActivities(
  before: { poi: boolean; minor: boolean; sfwOnly: boolean; lockedProperties: string[] },
  data: { poi?: boolean; minor?: boolean; sfwOnly?: boolean; lockedProperties?: string[] }
) {
  const activities: Array<
    | (typeof MODEL_FLAG_ACTIVITIES)[keyof typeof MODEL_FLAG_ACTIVITIES][number]
    | `lockProperty:${string}`
    | `unlockProperty:${string}`
  > = [];
  for (const field of ['poi', 'minor', 'sfwOnly'] as const) {
    const next = data[field];
    if (next === undefined || next === before[field]) continue;
    const [set, unset] = MODEL_FLAG_ACTIVITIES[field];
    activities.push(next ? set : unset);
  }
  if (data.lockedProperties) {
    const prev = new Set(before.lockedProperties);
    const next = new Set(data.lockedProperties);
    for (const prop of next) if (!prev.has(prop)) activities.push(`lockProperty:${prop}`);
    for (const prop of prev) if (!next.has(prop)) activities.push(`unlockProperty:${prop}`);
  }
  return activities;
}

// Model columns the GenerationCoverage view reads that THIS path can change. `poi` and `mode` are
// read by the view too, but move through applyModelFlagSideEffects and updateModelById, which bust
// the version caches themselves.
const coverageModelFields = ['allowCommercialUse', 'availability', 'type', 'uploadType'] as const;

function modelTextEditActivities(
  stored: Pick<NonNullable<LockedModelRow>, 'name' | 'description' | 'sfwName' | 'sfwDescription'>,
  data: {
    name?: string;
    description?: string | null;
    sfwName?: string | null;
    sfwDescription?: string | null;
  }
) {
  const activities: Array<'editName' | 'editDescription' | 'editSfwName' | 'editSfwDescription'> =
    [];
  if (nameEdited(stored.name, data.name)) activities.push('editName');
  if (htmlEdited(modelUpsertSchema.shape.description, stored.description, data.description))
    activities.push('editDescription');
  if (nameEdited(stored.sfwName, data.sfwName)) activities.push('editSfwName');
  if (
    htmlEdited(modelUpsertSchema.shape.sfwDescription, stored.sfwDescription, data.sfwDescription)
  )
    activities.push('editSfwDescription');
  return activities;
}

/** The model's row, re-read under a lock held for the write that follows in the same transaction. */
async function lockModelRow(tx: Prisma.TransactionClient, id: number) {
  await tx.$queryRaw`SELECT id FROM "Model" WHERE id = ${id} FOR NO KEY UPDATE`;
  const row = await tx.model.findUnique({
    where: { id },
    select: {
      userId: true,
      status: true,
      availability: true,
      mode: true,
      meta: true,
      lockedProperties: true,
      nsfw: true,
      minor: true,
      sfwOnly: true,
      poi: true,
      gallerySettings: true,
      name: true,
      description: true,
      sfwName: true,
      sfwDescription: true,
      sfwCoverImageId: true,
    },
  });
  return row && { ...row, meta: row.meta as ModelMeta | null };
}
type LockedModelRow = Awaited<ReturnType<typeof lockModelRow>>;

type ContentFlags = { nsfw: boolean; minor: boolean; poi: boolean; sfwOnly: boolean };

/**
 * The content flags the row holds after this save: what it writes, over the locked row. A save
 * that changes none of them is let through, so a row already in a refused combination stays
 * editable.
 */
type ContentFlagWrite = { nsfw?: boolean; minor?: boolean; poi?: boolean; sfwOnly?: boolean };

function assertAllowedContentFlags(stored: ContentFlags, data: ContentFlagWrite): ContentFlags {
  const merged: ContentFlags = {
    nsfw: data.nsfw ?? stored.nsfw,
    minor: data.minor ?? stored.minor,
    poi: data.poi ?? stored.poi,
    sfwOnly: data.sfwOnly ?? stored.sfwOnly,
  };
  const changed = (Object.keys(merged) as (keyof ContentFlags)[]).some(
    (flag) => merged[flag] !== stored[flag]
  );
  if (!changed || !merged.nsfw) return merged;
  if (merged.poi)
    throw throwBadRequestError('Mature content depicting actual people is not permitted.');
  if (merged.minor) throw throwBadRequestError('Mature content depicting minors is not permitted.');
  if (merged.sfwOnly)
    throw throwBadRequestError('Mature content on a model marked as SFW is not permitted.');
  return merged;
}

const NO_CONTENT_FLAGS: ContentFlags = { nsfw: false, minor: false, poi: false, sfwOnly: false };

/** The minor and POI flags a save turns on. */
function raisedRestrictions(stored: ContentFlags, data: { minor?: boolean; poi?: boolean }) {
  return (['minor', 'poi'] as const).filter((flag) => data[flag] === true && !stored[flag]);
}

/** Whether the row is minor, POI or SFW-only after this save: the profanity rating stays off it. */
function holdsRestriction(stored: ContentFlags, data: ContentFlagWrite) {
  return !!(
    (data.minor ?? stored.minor) ||
    (data.poi ?? stored.poi) ||
    (data.sfwOnly ?? stored.sfwOnly)
  );
}

/**
 * Why the profanity rating may not land on the row after this save, or null when it may. A Private
 * model keeps it as a moderator's lead (`holdRestrictedVerdict`), which applies when it leaves Private.
 */
function profanityRatingRefusal(
  stored: ContentFlags & { availability?: Availability },
  storedLocks: string[],
  data: ContentFlagWrite
) {
  if (storedLocks.includes('nsfw')) return 'locked';
  if (holdsRestriction(stored, data)) return 'restricted';
  if (stored.availability === Availability.Private) return 'private';
  return null;
}

/**
 * An owner's save that turns minor or POI on takes what those flags carry, as `setModelMinor` and
 * `setModelPoi` write it, even over a stored nsfw or SFW-only lock. Clearing a locked nsfw this way
 * also takes the locks those setters add, so undoing it takes a moderator, and returns what it
 * replaced for the row's meta.
 */
function applyRaisedRestrictions(
  stored: ContentFlags & { lockedProperties?: string[]; gallerySettings?: Prisma.JsonValue },
  data: ContentFlagWrite & { lockedProperties?: string[] },
  // A scan's rating carries no lock, but clearing it still has to reach a moderator.
  { scanRated = false }: { scanRated?: boolean } = {}
): ModelMeta['ownerFlagOverride'] | undefined {
  const raised = raisedRestrictions(stored, data);
  if (!raised.length) return;
  data.nsfw = false;
  data.sfwOnly = true;
  const storedLocks = stored.lockedProperties ?? [];
  if (!stored.nsfw || !(storedLocks.includes('nsfw') || scanRated)) return;
  data.lockedProperties = uniq([
    ...storedLocks,
    ...raised.flatMap((flag) =>
      flag === 'minor' ? MINOR_LOCKED_PROPERTIES : POI_LOCKED_PROPERTIES
    ),
  ]);
  return {
    at: new Date().toISOString(),
    flags: raised,
    prevNsfw: stored.nsfw,
    prevSfwOnly: stored.sfwOnly,
    prevLockedProperties: storedLocks,
    // The save's own sfwOnly clamps the gallery level, so the record keeps the one it replaced.
    prevGalleryLevel: (stored.gallerySettings as ModelGallerySettingsSchema | null)?.level ?? null,
  };
}

/**
 * An override already on the row also lists a flag the owner declares later, which finds the
 * rating already cleared: an automated revert must know that flag was the owner's as well.
 */
function withRaisedFlags(
  stored: ContentFlags & { meta: ModelMeta | null },
  data: { minor?: boolean; poi?: boolean }
): ModelMeta['ownerFlagOverride'] | undefined {
  const override = stored.meta?.ownerFlagOverride;
  const raised = raisedRestrictions(stored, data);
  if (!override || !raised.length) return;
  return { ...override, flags: uniq([...override.flags, ...raised]) };
}

const OWNER_FLAG_OVERRIDE_KEY = 'ownerFlagOverride';

type LiftedFlagRow = ContentFlags & { lockedProperties: string[]; availability: Availability };
export type RestoredNsfwRuling = {
  nsfw: boolean;
  sfwOnly: boolean;
  lockedProperties: string[];
  /** Absent: the gallery level stays as it is. */
  galleryLevel?: number | null;
};

/**
 * The nsfw ruling a minor/POI flag replaced, to put back once a lift leaves the model with neither
 * flag. Only a ruling recorded with its nsfw lock comes back, and only while the row still holds what
 * the flag wrote: a moderator who changed the rating since made the later decision. A private model
 * stays SFW-only, and a record that was never a valid pair (nsfw and SFW-only) does not come back.
 *
 * An owner's override predates any flag snapshot of the same flag (a flagged model is never nsfw, so
 * no override can be recorded on top of one), so it wins; a snapshot passed here must belong to the
 * flag being lifted.
 */
export function replacedNsfwRuling(
  row: LiftedFlagRow,
  {
    ownerFlagOverride,
    minorFlagSnapshot,
  }: {
    ownerFlagOverride?: ModelMeta['ownerFlagOverride'];
    minorFlagSnapshot?: MinorFlagSnapshot;
  }
): RestoredNsfwRuling | undefined {
  if (row.minor || row.poi || row.nsfw || !row.sfwOnly) return;
  if (row.availability === Availability.Private) return;
  const fromSnapshot = minorFlagSnapshot?.prevLockedProperties?.includes('nsfw');
  const record = ownerFlagOverride ?? (fromSnapshot ? minorFlagSnapshot : undefined);
  if (!record) return;
  // The locks the flags behind the record add; the rest of the row's locks are not the record's.
  const flags: ('minor' | 'poi')[] = ownerFlagOverride?.flags ?? ['minor'];
  const touched = uniq([
    'nsfw',
    'sfwOnly',
    ...flags.flatMap((flag) =>
      flag === 'minor' ? MINOR_LOCKED_PROPERTIES : POI_LOCKED_PROPERTIES
    ),
  ]);
  const nsfw = record.prevNsfw ?? row.nsfw;
  const sfwOnly = record.prevSfwOnly ?? row.sfwOnly;
  if (nsfw && sfwOnly) return;
  const prevLocks = record.prevLockedProperties ?? [];
  return {
    nsfw,
    sfwOnly,
    lockedProperties: uniq([
      ...row.lockedProperties.filter((prop) => !touched.includes(prop)),
      ...prevLocks.filter((prop) => touched.includes(prop)),
    ]),
    // An override written before it recorded the level leaves the gallery as it is.
    ...('prevGalleryLevel' in record && { galleryLevel: record.prevGalleryLevel ?? null }),
  };
}

/**
 * What a lift leaves of an owner's override: nothing once neither flag is left (restored or not, it
 * has been ruled on), else the flags still set. `undefined` is no change.
 */
export function settleOwnerFlagOverride(
  row: ContentFlags,
  override: ModelMeta['ownerFlagOverride'] | undefined
): ModelMeta['ownerFlagOverride'] | null | undefined {
  if (!override) return;
  if (!row.minor && !row.poi) return null;
  const flags = override.flags.filter((flag) => row[flag]);
  return flags.length === override.flags.length ? undefined : { ...override, flags };
}

async function writeOwnerFlagOverride(
  tx: Prisma.TransactionClient,
  id: number,
  next: ModelMeta['ownerFlagOverride'] | null | undefined
) {
  if (next === undefined) return;
  await tx.$executeRaw`
    UPDATE "Model" m
    SET meta = ${
      next === null
        ? Prisma.sql`${asJsonbObjectSql('m.meta')} - ${OWNER_FLAG_OVERRIDE_KEY}::text`
        : Prisma.sql`${asJsonbObjectSql('m.meta')} || jsonb_build_object(
            ${OWNER_FLAG_OVERRIDE_KEY}::text, ${JSON.stringify(next)}::jsonb
          )`
    }
    WHERE m.id = ${id}
  `;
}

// A moderator's own ruling on the rating, which a later lift must not undo.
const RATING_RULING_ACTIVITIES = [
  'setSfwOnly',
  'unsetSfwOnly',
  'lockProperty:nsfw',
  'unlockProperty:nsfw',
];
// A snapshot also ends with the flag it was taken for.
const SNAPSHOT_SUPERSEDING_ACTIVITIES = [
  'unsetMinor',
  'rollbackMinorAutoHash',
  ...RATING_RULING_ACTIVITIES,
];

async function loggedSince(
  tx: Prisma.TransactionClient,
  id: number,
  at: string,
  activities: string[]
) {
  const [found] = await tx.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM "ModActivity"
    WHERE "entityType" = 'model' AND "entityId" = ${id}
      AND activity = ANY(${activities}::text[])
      AND "createdAt" > ${at}::timestamptz
    LIMIT 1
  `;
  return !!found;
}

// A snapshot outlives the lift that ended its flag, and a flag raised by a save takes none of its
// own. `supersededAt` is stamped in the writes that end it; the activity log covers snapshots from
// before the stamp, and an audit row lost after commit.
async function currentMinorFlagSnapshot(
  tx: Prisma.TransactionClient,
  id: number,
  meta: ModelMeta | null
) {
  const snapshot = meta?.minorFlagSnapshot;
  if (!snapshot?.at || snapshot.supersededAt) return;
  if (await loggedSince(tx, id, snapshot.at, SNAPSHOT_SUPERSEDING_ACTIVITIES)) return;
  return snapshot;
}

/** Marks the minor flag snapshot as no longer describing the rating a lift should restore. */
async function markMinorSnapshotSuperseded(tx: Prisma.TransactionClient, id: number) {
  await tx.$executeRaw`
    UPDATE "Model" m
    SET meta = jsonb_set(
      m.meta, ARRAY[${MINOR_FLAG_SNAPSHOT_KEY}::text, 'supersededAt'], to_jsonb(now())
    )
    WHERE m.id = ${id} AND jsonb_typeof(m.meta->${MINOR_FLAG_SNAPSHOT_KEY}) = 'object'
  `;
}

/**
 * A lift, on the row it locked as the lift leaves it: the ruling to restore, with the override
 * settled. Only a minor lift reads the minor flag snapshot.
 */
async function liftRestore(
  tx: Prisma.TransactionClient,
  id: number,
  row: LiftedFlagRow & { meta: ModelMeta | null },
  { minorLift }: { minorLift: boolean }
) {
  const ownerFlagOverride = row.meta?.ownerFlagOverride;
  // Overrides from before a moderator's rating ruling dropped them are checked against the log.
  const overrideStands =
    ownerFlagOverride &&
    !(await loggedSince(tx, id, ownerFlagOverride.at, RATING_RULING_ACTIVITIES));
  const restored = replacedNsfwRuling(row, {
    ownerFlagOverride: overrideStands ? ownerFlagOverride : undefined,
    minorFlagSnapshot: minorLift ? await currentMinorFlagSnapshot(tx, id, row.meta) : undefined,
  });
  await writeOwnerFlagOverride(tx, id, settleOwnerFlagOverride(row, ownerFlagOverride));
  return restored;
}

/** A restored rating moves nsfw, which the model's nsfw level and public response are built from. */
async function refreshRestoredRating(id: number) {
  await updateModelNsfwLevels([id]);
}

function restoredFlagData(
  restored: RestoredNsfwRuling,
  gallerySettings: ModelGallerySettingsSchema | null
) {
  const { level: _level, ...gallery } = gallerySettings ?? {};
  return {
    nsfw: restored.nsfw,
    sfwOnly: restored.sfwOnly,
    lockedProperties: restored.lockedProperties,
    ...(restored.galleryLevel !== undefined && {
      gallerySettings:
        restored.galleryLevel === null ? gallery : { ...gallery, level: restored.galleryLevel },
    }),
  };
}

/**
 * For a revert that put back its own flag snapshot: an owner's override is the older record, so the
 * ruling it replaced comes back on top, under the same conditions as a moderator's lift. Not when
 * the owner declared the flag being reverted: the revert undoes the automated flag, never the
 * owner's own declaration, so the override is settled without restoring. Returns what it wrote,
 * for the caller's fan-out.
 */
export async function restoreOwnerFlagOverride(
  modelId: number,
  { revertedFlag }: { revertedFlag: 'minor' | 'poi' }
) {
  const written = await dbWrite.$transaction(async (tx) => {
    const row = await lockFlagRow(tx, modelId);
    const override = row.meta?.ownerFlagOverride;
    if (!override) return;
    // Dropped even so: left behind, the next lift or revert of the other flag would restore it.
    if (override.flags.includes(revertedFlag)) {
      await writeOwnerFlagOverride(tx, modelId, null);
      return;
    }
    const lockedProperties = row.lockedProperties ?? [];
    const restored = await liftRestore(
      tx,
      modelId,
      { ...row, lockedProperties },
      { minorLift: false }
    );
    if (!restored) return;
    const data = restoredFlagData(
      restored,
      row.gallerySettings as ModelGallerySettingsSchema | null
    );
    await tx.model.update({ where: { id: modelId }, data });
    return data;
  }, lockedWriteOptions);
  if (written) await refreshRestoredRating(modelId);
  return written;
}

/**
 * Whether a moderator's save rules on the nsfw rating: adds or removes the nsfw lock, or changes
 * nsfw itself. Such a save makes the rating the moderator's, so it drops the `systemNsfwLock`
 * marker that lets an owner dispute a system-set lock.
 */
function rulesOnNsfw(
  stored: { nsfw: boolean; lockedProperties: string[] | null } | null | undefined,
  next: { nsfw?: boolean; lockedProperties?: string[] }
) {
  const lockChanged =
    next.lockedProperties !== undefined &&
    (stored?.lockedProperties ?? []).includes('nsfw') !== next.lockedProperties.includes('nsfw');
  return lockChanged || (next.nsfw !== undefined && next.nsfw !== stored?.nsfw);
}

/**
 * A moderator's untick of a text-scan POI flag drops the nsfw/sfwOnly locks that flag added, as the
 * appeal grant does: the form sends back the locks it loaded, which would otherwise outlive the flag.
 * A lock on a value the save leaves restrictive (SFW-only, or nsfw on) is the moderator's and stays.
 * Once the scan's flag is ruled on (an appeal grant, or a moderator's lift), a later POI flag is not
 * the scan's, so its `prev` snapshot no longer says which locks the flag added.
 */
function withoutPoiFlagLocks(
  stored: ContentFlags & { lockedProperties: string[]; meta: ModelMeta | null },
  after: ContentFlags,
  locks: string[]
) {
  const prevLocks = stored.meta?.textScanFlags?.poi?.prev?.lockedProperties;
  if (!stored.poi || after.poi || after.minor || !prevLocks) return locks;
  if (!hasOpenTextScanFlag(stored.meta, 'poi')) return locks;
  const reasserted = (prop: string) => (prop === 'sfwOnly' ? after.sfwOnly : after.nsfw);
  return locks.filter(
    (prop) =>
      !SFW_ONLY_LOCKED_PROPERTIES.includes(prop) ||
      !stored.lockedProperties.includes(prop) ||
      prevLocks.includes(prop) ||
      reasserted(prop)
  );
}

function liftsLock(lock: string, stored: string[] | null | undefined, next: string[] | undefined) {
  return next !== undefined && (stored ?? []).includes(lock) && !next.includes(lock);
}

/** Hashes the listing the save leaves, not the stored one: an unlock save may also edit the text. */
async function intentMetaAfterModeratorUnlock(
  tx: Prisma.TransactionClient,
  modelId: number,
  locked: NonNullable<LockedModelRow>,
  data: { name?: string; description?: string | null; lockedProperties?: string[] }
) {
  if (!liftsLock('nsfw', locked.lockedProperties, data.lockedProperties)) return {};
  const textHash = comFaceIntentTextHash({
    name: data.name ?? locked.name,
    description: data.description !== undefined ? data.description : locked.description,
    triggerWords: await getOwnTriggerWords({ modelId, userId: locked.userId, db: tx }),
  });
  return comFaceIntentMetaAfterModeratorUnlock(locked.meta, textHash, new Date().toISOString());
}

function withoutSystemNsfwLock(meta: ModelMeta): ModelMeta {
  const { [SYSTEM_NSFW_LOCK_META_KEY]: _marker, ...rest } = meta;
  return rest;
}

const cannotPublishError = () =>
  throwBadRequestError('This model cannot be published due to moderation restrictions.');

/**
 * A scan verdict held, or kept dormant, because the model was minor or POI applies once an owner's save
 * clears both flags; a later save retries one still waiting on an unrestricted model (an earlier apply
 * failed). Never fails the save.
 */
async function applyHeldVerdictAfterOwnerSave(
  before: { minor: boolean; poi: boolean; meta: Prisma.JsonValue },
  after: { id: number; minor: boolean; poi: boolean },
  { isModerator = false }: { isModerator?: boolean } = {}
) {
  const meta = before.meta as ModelMeta | null;
  const waiting =
    (meta?.restrictedNsfwVerdict && !meta.restrictedNsfwVerdict.applied) ||
    !!meta?.restrictedNsfwVerdictDormant;
  if (!(before.minor || before.poi || waiting) || after.minor || after.poi) return;
  const { applyHeldRestrictedVerdict } = await import(
    '~/server/services/text-scan/actions/model-nsfw'
  );
  await applyHeldRestrictedVerdict(after.id, {
    ownerCleared: !isModerator && (before.minor || before.poi),
  }).catch((error: Error) =>
    logToAxiom({
      name: 'text-scan',
      type: 'error',
      message: 'held restricted nsfw verdict not applied',
      modelId: after.id,
      error: error.message,
    })
  );
}

/**
 * Runs `write`, which takes the model out of Private, and applies a held scan verdict in the same
 * transaction: if the apply fails, the write rolls back with it and the model stays Private.
 */
export async function leavePrivateWithHeldVerdict(
  modelId: number,
  write: (tx: Prisma.TransactionClient) => Promise<unknown>
) {
  const { applyHeldVerdictLeavingPrivate, finishHeldVerdictApply } = await import(
    '~/server/services/text-scan/actions/model-nsfw'
  );
  const applied = await dbWrite.$transaction(async (tx) => {
    await write(tx);
    return applyHeldVerdictLeavingPrivate(tx, modelId);
  });
  if (applied) await finishHeldVerdictApply(modelId);
}

/**
 * The private flow's locks: the stored ones, plus nsfw while the text scan's rating holds it. That
 * rating carries no lock, but this flow keeps it, dropping the owner's nsfw as for a locked setting.
 */
function locksWithScanRating(row: {
  meta: unknown;
  lockedProperties: string[] | null;
  nsfw: boolean;
}) {
  const locks = row.lockedProperties ?? [];
  const source = (row.meta as ModelMeta | null)?.systemNsfwLock?.source;
  const scanRated =
    (!!source && SCAN_RATING_SOURCES.includes(source)) ||
    (row.nsfw && !!readComFaceHeldVerdict(row.meta));
  return scanRated ? uniq([...locks, 'nsfw']) : locks;
}

/**
 * Holds the text scan's mature rating, which carries no lock, against an owner's save that unticks
 * mature (face or not) or removes the face that listed a model already not mature. A text edit is no
 * exemption: only a rescan reading the text as not mature drops the scan's marker, and this guard.
 * Runs after `normalizeSfwFaceInput`, and again on the locked row inside the save's transaction.
 */
async function assertScanRatingKept({
  modelId,
  before,
  data,
  db,
}: {
  modelId: number;
  db?: Prisma.TransactionClient;
  before: {
    nsfw: boolean;
    name: string;
    description: string | null;
    sfwName: string | null;
    sfwCoverImageId: number | null;
    lockedProperties: string[] | null;
    meta: unknown;
    minor: boolean;
    poi: boolean;
    sfwOnly: boolean;
  };
  data: {
    nsfw?: boolean;
    name?: string;
    description?: string | null;
    sfwName?: string | null;
    sfwCoverImageId?: number | null;
    minor?: boolean;
    poi?: boolean;
    sfwOnly?: boolean;
  };
}) {
  if (before.lockedProperties?.includes('nsfw')) return;
  // Only a text check's rating, which a clean read of edited text releases.
  const source = (before.meta as ModelMeta | null)?.systemNsfwLock?.source;
  const markedAt =
    source && SCAN_RATING_SOURCES.includes(source) ? readSystemNsfwLockAt(before.meta) : null;
  // A verdict the scan held for a clean .com face is the same mature reading with no marker yet. It
  // holds the rating only: removing the face applies the verdict in the save itself.
  const held = markedAt ? null : readComFaceHeldVerdict(before.meta);
  if (!markedAt && !held) return;
  const after = <K extends keyof typeof data>(key: K) =>
    (data[key] !== undefined ? data[key] : before[key as keyof typeof before]) as
      | (typeof data)[K]
      | undefined;
  // A minor or POI flag hands the verdict to a moderator as a lead (`applyRaisedRestrictions`);
  // SFW-only has no such handoff, so it is held to the guard like any other save.
  if (after('minor') || after('poi')) return;

  // Not `hasCompleteSfwFace`: the save's face is judged as stored, before its level is recomputed.
  const hasFace = (face: { sfwName?: string | null; sfwCoverImageId?: number | null }) =>
    face.sfwName != null && face.sfwCoverImageId != null;
  const faceAfter = hasFace({
    sfwName: after('sfwName'),
    sfwCoverImageId: after('sfwCoverImageId'),
  });
  if (after('nsfw')) return;
  // A row already not mature: a marked row (an older one) is refused only for removing the face that
  // listed it.
  if (!before.nsfw && (held || faceAfter || !hasFace(before))) return;
  // A held verdict whose time cannot be read has no ruling to compare against: it holds.
  const ratedAt = markedAt ?? held?.at;
  if (ratedAt && (await moderatorRuledNsfwSince(modelId, ratedAt, { db }))) return;
  // The versions the scan reads, for the explanation: published ones only.
  const versions = await (db ?? dbWrite).modelVersion.findMany({
    where: { modelId, status: { in: PUBLIC_MODEL_STATUSES } },
    select: { name: true, description: true, trainedWords: true },
    orderBy: { index: 'asc' },
  });
  throw throwBadRequestError(
    scanRatingKeptMessage({ name: before.name, description: before.description, versions })
  );
}

export const upsertModel = async (
  input: ModelUpsertInput & {
    userId: number;
    // meta?: Prisma.ModelCreateInput['meta']; // TODO.manuel: hardcoding meta type since it causes type issues in lots of places if we set it in the schema
    isModerator?: boolean;
    impersonatedBy?: number | null;
    gallerySettings?: Partial<ModelGallerySettingsSchema>;
    tracker?: Tracker;
    /** Server-owned meta keys (SERVER_OWNED_META_KEYS). Never from a request — `input.meta` is
     *  stripped of them. */
    serverMeta?: Pick<ModelMeta, (typeof SERVER_OWNED_META_KEYS)[number]>;
    reportListedViewer?: Omit<ReportListedViewer, 'userId'>;
  }
) => {
  await throwOnBlockedUserContent(
    [
      input.name,
      input.description,
      input.sfwName,
      input.sfwDescription,
      ...(await newTagNames(input.tagsOnModels?.map((tag) => tag.name))),
    ],
    {
      isModerator: input.isModerator,
      surface: 'model',
    }
  );

  const {
    id,
    tagsOnModels,
    userId,
    templateId,
    bountyId,
    isModerator,
    impersonatedBy,
    status,
    gallerySettings,
    tracker,
    serverMeta,
    reportListedViewer,
    ...data
  } = input;
  const modActor = moderatorActor({ id: userId, isModerator, impersonatedBy });
  // `modelUpsertSchema.meta` is a looseObject and the client's copy wins the merge
  // below, so moderation-owned keys have to be dropped before anything reads them.
  // Runs ahead of the profanity branch, which adds its own keys to this same object.
  let meta = stripServerOwnedMeta(stripModerationOwnedMeta(input.meta, isModerator));
  if (serverMeta) meta = { ...(meta ?? {}), ...serverMeta };

  // Primary, not the replica: ownership, the availability lock and the meta merge below all act on
  // this row, and a lagging copy can show a stale availability or omit a just-written key.
  const beforeUpdate =
    id && !templateId
      ? await dbWrite.model.findUnique({
          where: { id },
          select: {
            name: true,
            description: true,
            sfwName: true,
            sfwDescription: true,
            coverImageId: true,
            sfwCoverImageId: true,
            poi: true,
            userId: true,
            minor: true,
            sfwOnly: true,
            nsfw: true,
            lockedProperties: true,
            gallerySettings: true,
            meta: true,
            availability: true,
            status: true,
            mode: true,
            allowNoCredit: true,
            allowCommercialUse: true,
            allowDerivatives: true,
            allowDifferentLicense: true,
            type: true,
            uploadType: true,
          },
        })
      : null;

  if (data.name !== undefined && isModelNameTooLong(data.name, beforeUpdate?.name))
    throw throwBadRequestError(MODEL_NAME_TOO_LONG_MESSAGE);

  const storedLockedProperties = beforeUpdate?.lockedProperties ?? [];
  enforceLockedProperties({ data, storedLockedProperties, isModerator });
  normalizeMergePermissions(data, beforeUpdate?.allowDerivatives);
  normalizeSfwFaceInput(data);
  // Only the owner is told about the scan's rating; anyone else gets the not-found below.
  if (beforeUpdate && id && !isModerator && beforeUpdate.userId === userId)
    await assertScanRatingKept({ modelId: id, before: beforeUpdate, data });
  // `?? null`: on a create there is no stored row, and a null from the form is not a change.
  const sfwFaceChanged =
    (data.sfwName !== undefined && data.sfwName !== (beforeUpdate?.sfwName ?? null)) ||
    (data.sfwDescription !== undefined &&
      data.sfwDescription !== (beforeUpdate?.sfwDescription ?? null));
  const coverChanged =
    (data.coverImageId !== undefined &&
      data.coverImageId !== (beforeUpdate?.coverImageId ?? null)) ||
    (data.sfwCoverImageId !== undefined &&
      data.sfwCoverImageId !== (beforeUpdate?.sfwCoverImageId ?? null));
  // Checked as it will be stored: a save carrying only one .com field, or only a cover (the step
  // that lists a mature model on .com), still has its whole face checked.
  const storedSfwName = data.sfwName !== undefined ? data.sfwName : beforeUpdate?.sfwName;
  // Emptying the .com description or dropping the .com cover adds nothing to check, so it is never
  // refused; the re-check queued after the save still reads the face that stays.
  const addsToFace =
    (data.sfwName !== undefined && data.sfwName !== (beforeUpdate?.sfwName ?? null)) ||
    (data.sfwDescription != null &&
      data.sfwDescription !== (beforeUpdate?.sfwDescription ?? null)) ||
    (data.coverImageId !== undefined &&
      data.coverImageId !== (beforeUpdate?.coverImageId ?? null)) ||
    (data.sfwCoverImageId != null &&
      data.sfwCoverImageId !== (beforeUpdate?.sfwCoverImageId ?? null));
  if (!isModerator && storedSfwName && addsToFace) {
    const storedSfwDescription =
      data.sfwDescription !== undefined ? data.sfwDescription : beforeUpdate?.sfwDescription;
    const { stamp } = await assertSfwFaceSafe({
      sfwName: storedSfwName,
      sfwDescription: storedSfwDescription,
      name: data.name ?? beforeUpdate?.name ?? '',
      description: data.description !== undefined ? data.description : beforeUpdate?.description,
      modelId: id,
      userId,
    });
    if (stamp)
      meta = {
        ...(meta ?? {}),
        sfwFaceCheckedAt: sfwFaceStamp(
          {
            sfwName: storedSfwName,
            sfwDescription: storedSfwDescription ?? null,
            sfwCoverImageId:
              (data.sfwCoverImageId !== undefined
                ? data.sfwCoverImageId
                : beforeUpdate?.sfwCoverImageId) ?? null,
            versionFields: stamp.versionFields,
          },
          stamp.promptId
        ),
      };
  }
  if (coverChanged) {
    if (!beforeUpdate || !id)
      throw throwBadRequestError('Covers can be picked once the model has published images.');
    // Only the cover this save changes: an unchanged one may be a featured image a reader skips
    // for now (waiting on a review, showcases paused), and must not refuse the rest of the edit.
    const changed = (next: number | null | undefined, stored: number | null | undefined) =>
      next !== undefined && next !== (stored ?? null) ? next : undefined;
    await assertCoverImagesValid({
      modelId: id,
      ownerId: beforeUpdate.userId,
      coverImageId: changed(data.coverImageId, beforeUpdate.coverImageId),
      sfwCoverImageId: changed(data.sfwCoverImageId, beforeUpdate.sfwCoverImageId),
    });
  }

  // Re-expanded from the OWNER's rows rather than trusted from the client, and before the write
  // so what is stored is what the blurb actually says — and before the profanity filter below,
  // which must evaluate the text that will actually be published. A moderator saving someone
  // else's model resolves none of their blurbs, so they get the ids the model already
  // references instead of stripping every span.
  const ownerId = beforeUpdate?.userId ?? userId;
  const restrictToBlurbIds =
    beforeUpdate && ownerId !== userId
      ? () => getReferencedBlurbIds({ entityType: 'Model', entityId: id as number })
      : undefined;
  // Whether the CALLER supplied the column, captured before the expansion overwrites it below.
  // A write that omits `description` — the review handlers select without it — must not
  // reconcile: Prisma leaves the column alone, so an empty expansion would delete every
  // reference row while the blurb markup stays in the body, stranding it permanently.
  const descriptionSupplied = data.description != null;
  const expansion = await expandBlurbs({
    userId: ownerId,
    html: data.description ?? '',
    restrictToBlurbIds,
  });
  if (descriptionSupplied) {
    data.description = expansion.html;
    // The guard at the top of this function saw the CLIENT's html. Blurb bodies were spliced in
    // since, so the string about to be written is one it never checked.
    await throwOnBlockedUserContent(data.description, { isModerator, surface: 'model' });
  }

  // Media the saver was not shown goes back in, and the images each field adds are checked.
  const storedDescriptions = {
    description: beforeUpdate?.description,
    sfwDescription: beforeUpdate?.sfwDescription,
  };
  const descriptions = await prepareModelDescriptionSave({
    modelId: beforeUpdate ? id : undefined,
    ownerId,
    userId,
    isModerator,
    reportListedViewer,
    sent: { description: data.description, sfwDescription: data.sfwDescription },
    stored: storedDescriptions,
  });
  if (data.description != null) data.description = descriptions.description;
  if (data.sfwDescription != null) data.sfwDescription = descriptions.sfwDescription;

  let profanityAutoNsfw = false;
  // The transaction decides again, against the locked row.
  let profanityDetected = false;
  let profanityHeldLead = false;
  // The save's own nsfw, put back if the transaction finds the profanity nsfw must not apply.
  let nsfwBeforeProfanity: boolean | undefined;
  if (!isModerator && (await legacyProfanityAutoNsfwApplies('Model', id))) {
    const evaluation = evaluateAutoNsfw({
      name: data.name,
      description: data.description,
      alreadyNsfw: !!data.nsfw,
      lockedProperties: storedLockedProperties,
      profanity: await getServerProfanityFilter(),
    });

    if (evaluation) {
      meta = { ...(meta ?? {}), ...evaluation.metaPatch };
      profanityDetected = true;
      // A stored nsfw lock is a moderator's call (minor-flagging sets it false), and a minor, POI,
      // SFW-only or Private model stays SFW: keep the detection for review, but never mark nsfw over them.
      if (!profanityRatingRefusal(beforeUpdate ?? NO_CONTENT_FLAGS, storedLockedProperties, data)) {
        nsfwBeforeProfanity = data.nsfw;
        data.nsfw = true;
        data.lockedProperties = uniq([...storedLockedProperties, 'nsfw']);
        meta = {
          ...meta,
          systemNsfwLock: {
            ...systemNsfwLockMarker('profanity-filter'),
            ...evaluation.attribution,
          },
        };
        profanityAutoNsfw = true;
      }
    }
  }

  // Validate NSFW + restricted base model combination
  if (data.nsfw && 'modelVersions' in input && input.modelVersions) {
    const modelVersions = input.modelVersions as Array<{ baseModel: string }>;
    const hasRestrictedBaseModel = modelVersions.some((version) =>
      isMatureRestricted(version.baseModel, 'models')
    );

    if (hasRestrictedBaseModel) {
      throw throwBadRequestError(
        `NSFW models cannot use base models with license restrictions. Restricted base models: ${matureRestrictedBaseModels(
          'models'
        ).join(', ')}`
      );
    }
  }

  if (!id || templateId) {
    if (!isModerator && data.availability === Availability.Private)
      throw throwBadRequestError('Private models are created from the private model flow.');
    if (!isModerator) applyRaisedRestrictions(NO_CONTENT_FLAGS, data);
    assertAllowedContentFlags(NO_CONTENT_FLAGS, data);
    const createGallerySettings =
      data.minor || data.sfwOnly
        ? { ...gallerySettings, level: savedGalleryLevel(gallerySettings?.level, null, data) }
        : gallerySettings;

    const result = await dbWrite.$transaction(
      async (tx) => {
        const created = await tx.model.create({
          select: { id: true, nsfwLevel: true, meta: true, availability: true },
          data: {
            ...data,
            // Publishing goes through model.publish, which enforces what a create would skip.
            status: isModerator ? status : ModelStatus.Draft,
            gallerySettings: createGallerySettings,
            meta:
              bountyId || meta
                ? {
                    ...((meta ?? {}) as MixedObject),
                    bountyId,
                  }
                : undefined,
            userId,
            // Official by definition. `isOfficial` is otherwise only reachable through
            // `model.setOfficial`, a separate call nobody makes — which is how 14 models went
            // unflagged, and why anything keyed on the flag (attribution, the official-models cache)
            // silently excluded the newest official releases.
            ...(userId === constants.system.officialUserId ? { isOfficial: true } : {}),
            tagsOnModels: tagsOnModels
              ? {
                  create: tagsOnModels.map((tag) => {
                    const name = tag.name.toLowerCase().trim();
                    return {
                      tag: {
                        connectOrCreate: {
                          where: { name },
                          create: { name, target: [TagTarget.Model] },
                        },
                      },
                    };
                  }),
                }
              : undefined,
          },
        });

        await tx.$executeRaw(
          recordModelOwnershipSql({
            where: Prisma.sql`m.id = ${created.id}`,
            userId,
            reason: 'create',
            actorId: userId,
          })
        );

        if (descriptionSupplied && expansion.evaluated)
          await reconcileBlurbReferences({
            entityType: 'Model',
            entityId: created.id,
            uses: expansion.uses,
            tx,
          });

        return created;
      },
      { maxWait: 10000, timeout: 30000 }
    );

    let modelMeta = result.meta as ModelMeta | null;
    const showcaseCollectionId = modelMeta?.showcaseCollectionId;
    if (showcaseCollectionId) {
      // Best-effort: a refused add (e.g. a collection the user can't write) leaves the model
      // created with no showcase, by the update branch's rule.
      await addModelToShowcaseCollection({
        modelId: result.id,
        collectionId: showcaseCollectionId,
        userId,
        isModerator,
      }).catch(async (error) => {
        logToAxiom({
          type: 'error',
          name: 'save-model-showcase-collection',
          error,
          message: error.message,
        });
        const cleared = await updateModelById({
          id: result.id,
          data: {},
          meta: (stored) =>
            ({
              ...stored,
              ...(stored?.showcaseCollectionId === showcaseCollectionId && {
                showcaseCollectionId: null,
              }),
            } as ModelMeta),
        }).catch((revertError) => {
          logToAxiom({
            type: 'error',
            name: 'revert-model-showcase-collection',
            error: revertError,
            message: revertError.message,
          });
          return null;
        });
        if (cleared) modelMeta = cleared.meta as ModelMeta | null;
      });
    }

    await modelTagCache.refresh(result.id);
    // Model tag set changed → the votable-tags list (score>0 ModelTag rows) changed too.
    await modelVotableTagsCache.bust(result.id);
    await preventReplicationLag('model', result.id);
    if (data.uploadType === ModelUploadType.Trained) {
      // getTrainingModelsByUserId filters by userId — flag that path so the
      // dashboard refresh right after create reads from primary.
      await preventReplicationLag('userTrainingModels', userId);
    }

    // Fire-and-forget: the helper owns its own flag check and swallows its own errors, so a
    // moderation outage can never fail a model save.
    submitModelTextModeration({
      id: result.id,
      name: data.name,
      description: data.description,
      isModerator,
    }).catch(() => null);

    await linkAndIngestModelDescriptionImages({
      modelId: result.id,
      ownerId,
      editorId: userId,
      written: { description: data.description, sfwDescription: data.sfwDescription },
    });

    return { ...result, meta: modelMeta && filterModelMetaForClient(modelMeta, false) };
  } else {
    if (!beforeUpdate) return null;

    const isOwner = beforeUpdate.userId === userId || isModerator;
    if (!isOwner) return null;

    // Going public skips `publishPrivateModel`'s checks and going private skips the
    // `maxPrivateModels` cap, so availability only changes through those flows.
    if (!isModerator && data.availability && data.availability !== beforeUpdate.availability) {
      throw throwBadRequestError(
        beforeUpdate.availability === Availability.Private
          ? 'A private model can only be made public by publishing it.'
          : 'A model cannot be made private here. Use the private model flow.'
      );
    }

    let airsBeforeTypeChange: string[] = [];
    if (data.type && data.type !== beforeUpdate.type) {
      const versions = await dbWrite.modelVersion.findMany({
        where: { modelId: id },
        select: { id: true, baseModel: true, publishedAt: true, status: true, meta: true },
      });
      for (const version of versions)
        assertNoUnattestedScopeEntry({
          before: { ...version, modelType: beforeUpdate.type },
          after: { ...version, modelType: data.type },
          ownerId: beforeUpdate.userId,
        });
      // The model type is the AIR's type segment, so a bust after the write derives only the new AIRs.
      airsBeforeTypeChange = await getOrchestratorVersionAirs(
        versions.map((version) => version.id)
      );
    }

    const prevGallerySettings = beforeUpdate.gallerySettings as ModelGallerySettingsSchema;

    let clearedLicensingSources: { id: number; licensingSourceVersionId: number }[] = [];
    let typeBeforeUpdate: ModelType | undefined;
    // The locks as the transaction found them, for the change history's "before".
    let lockedBeforeUpdate: string[] | undefined;

    let heldVerdictApplied = false;
    let faceLossNotice: NotifyTextScanRatingRaisedArgs | null = null;
    const result = await dbWrite.$transaction(
      async (tx) => {
        // Merged over the row as it is now: a wipe, a moderator or a scan may have written its meta
        // since the read above, and a merge over that read would write it back.
        const locked = await lockModelRow(tx, id);
        const prevMeta = locked?.meta ?? null;
        // Locks are enforced again against this locked row: the enforcement above read the row
        // before the transaction, and a lock set since then wins over the owner's value. The
        // profanity lock is built from this row too, so it keeps every lock the row has now.
        lockedBeforeUpdate = locked?.lockedProperties;
        const lockedGallerySettings =
          (locked?.gallerySettings as ModelGallerySettingsSchema | undefined) ??
          prevGallerySettings;
        if (!isModerator && locked) {
          enforceLockedProperties({ data, storedLockedProperties: locked.lockedProperties });
          // The scan's rating has no lock to enforce here: a rating that landed since the read
          // above is held by its guard, judged again on this row.
          await assertScanRatingKept({ modelId: id, before: locked, data, db: tx });
          const profanityRefusal = profanityDetected
            ? profanityRatingRefusal(locked, locked.lockedProperties, data)
            : null;
          profanityHeldLead = profanityRefusal === 'private';
          if (profanityAutoNsfw && profanityRefusal) {
            profanityAutoNsfw = false;
            meta = withoutSystemNsfwLock(meta ?? {});
            // A locked nsfw was already stripped from the save above.
            if (!locked.lockedProperties.includes('nsfw')) data.nsfw = nsfwBeforeProfanity;
          } else if (profanityAutoNsfw) {
            data.nsfw = true;
            data.lockedProperties = uniq([...locked.lockedProperties, 'nsfw']);
          }
          // A verdict the scan held for a clean .com face is its rating too, with no marker yet.
          const heldVerdict = prevMeta?.systemNsfwLock ? null : readComFaceHeldVerdict(prevMeta);
          const raisedOverScanLock = applyRaisedRestrictions(locked, data, {
            scanRated: !!prevMeta?.systemNsfwLock || !!heldVerdict,
          });
          const ownerFlagOverride = raisedOverScanLock ?? withRaisedFlags(locked, data);
          if (ownerFlagOverride) meta = { ...(meta ?? {}), ownerFlagOverride };
          // The owner's flag clears a rating a scan set: the scan's verdict waits for a moderator,
          // as one held on a model already flagged does, rather than going with the rating.
          const scanLock = prevMeta?.systemNsfwLock;
          const restriction = raisedOverScanLock?.flags.includes('minor') ? 'minor' : 'poi';
          if (raisedOverScanLock && scanLock && !prevMeta?.restrictedNsfwVerdict)
            meta = {
              ...(meta ?? {}),
              restrictedNsfwVerdict: { source: scanLock.source, at: scanLock.at, restriction },
            };
          else if (raisedOverScanLock && heldVerdict && !prevMeta?.restrictedNsfwVerdict)
            meta = {
              ...(meta ?? {}),
              restrictedNsfwVerdict: {
                source: 'text-scan',
                at: (heldVerdict.at ?? new Date()).toISOString(),
                restriction,
                level: heldVerdict.level,
              },
            };
        }
        if (
          !isModerator &&
          locked &&
          data.availability &&
          data.availability !== locked.availability
        )
          throw throwBadRequestError('A model’s availability changes only through its own flows.');
        const flags = locked ? assertAllowedContentFlags(locked, data) : undefined;
        let mergedMeta: ModelMeta = { ...prevMeta, ...meta };
        // The cover gate compared against the first read; a cover written since then (the listing
        // re-check clearing it) would be overwritten without the gate running.
        // The showcase writes both covers too, so either one changing since the first read conflicts.
        const lockedCover =
          !isModerator && (data.sfwCoverImageId !== undefined || data.coverImageId !== undefined)
            ? await tx.model.findUnique({
                where: { id },
                select: { sfwCoverImageId: true, coverImageId: true },
              })
            : null;
        if (
          lockedCover &&
          data.sfwCoverImageId !== undefined &&
          lockedCover.sfwCoverImageId !== (beforeUpdate.sfwCoverImageId ?? null)
        )
          throw throwConflictError(
            'This model’s civitai.com card changed while you were editing. Reload and save again.'
          );
        if (
          lockedCover &&
          data.coverImageId !== undefined &&
          lockedCover.coverImageId !== (beforeUpdate.coverImageId ?? null)
        )
          throw throwConflictError(
            'This model’s cover changed while you were editing. Reload and save again.'
          );
        // A .com cover this save changed (through the gate, for an owner) ends the re-check's
        // removal, and so does turning the face off: there is no face left to have removed.
        if ((coverChanged && data.sfwCoverImageId) || data.sfwName === null) {
          const { comFaceRemoved: _removed, ...rest } = mergedMeta;
          mergedMeta = rest;
        }
        // A save that leaves neither flag has ruled on the override, so a later flag cannot revive it.
        if (flags && !flags.minor && !flags.poi) {
          const { [OWNER_FLAG_OVERRIDE_KEY]: _override, ...rest } = mergedMeta;
          mergedMeta = rest;
        }
        if ((locked?.availability ?? beforeUpdate.availability) === Availability.Private) {
          // `meta` only carries `cannotPromote` for a moderator. While private it is forced on, so the
          // moderator's decision is what publish restores.
          const sent = (meta as ModelMeta | undefined)?.cannotPromote;
          const banned =
            typeof sent === 'boolean'
              ? sent
              : (prevMeta as Record<string, unknown> | null)?.[RESTORE_CANNOT_PROMOTE_KEY] === true;
          mergedMeta = withPrivateCannotPromote(mergedMeta, banned);
        }
        // Not `beforeUpdate.type` — that is a `dbRead` read, and a stale replica reads as "type
        // unchanged", skipping the repair below on exactly the save that needed it. The flags are
        // read here for the same reason: the moderation log records what this save replaced.
        const replaced = await tx.model.findUnique({
          where: { id },
          select: { type: true, poi: true, minor: true, sfwOnly: true, lockedProperties: true },
        });
        typeBeforeUpdate = replaced?.type;
        if (isModerator && locked && flags && data.lockedProperties)
          data.lockedProperties = withoutPoiFlagLocks(locked, flags, data.lockedProperties);
        if (isModerator && rulesOnNsfw(locked, data)) {
          mergedMeta = withoutSystemNsfwLock(mergedMeta);
          const { [OWNER_FLAG_OVERRIDE_KEY]: _override, ...rest } = mergedMeta;
          mergedMeta = rest;
        }
        if (isModerator && locked)
          mergedMeta = {
            ...mergedMeta,
            ...(await intentMetaAfterModeratorUnlock(tx, id, locked, data)),
          };
        if (locked?.minor && flags && !flags.minor && mergedMeta.minorFlagSnapshot)
          mergedMeta = {
            ...mergedMeta,
            minorFlagSnapshot: {
              ...mergedMeta.minorFlagSnapshot,
              supersededAt: new Date().toISOString(),
            },
          };
        // Read here rather than off `beforeUpdate` so the recorded "before" is the row this
        // transaction replaces. Only for a save that sends permissions at all.
        const storedPermissions = writesPermissions(data)
          ? await tx.model.findUnique({
              where: { id },
              select: {
                createdAt: true,
                allowNoCredit: true,
                allowCommercialUse: true,
                allowDerivatives: true,
                allowDifferentLicense: true,
              },
            })
          : null;

        const updated = await tx.model.update({
          select: {
            id: true,
            name: true,
            description: true,
            sfwDescription: true,
            nsfwLevel: true,
            poi: true,
            minor: true,
            sfwOnly: true,
            nsfw: true,
            gallerySettings: true,
            status: true,
            meta: true,
            availability: true,
            type: true,
          },
          where: { id },
          data: {
            ...data,
            meta: mergedMeta,
            // From the locked row, like meta: a flag set since the first read also set the level.
            gallerySettings: {
              ...lockedGallerySettings,
              level: savedGalleryLevel(lockedGallerySettings?.level, locked, flags ?? input),
            },
            tagsOnModels: tagsOnModels
              ? {
                  deleteMany: {
                    tagId: {
                      notIn: tagsOnModels.filter(isTag).map((x) => x.id),
                    },
                  },
                  connectOrCreate: tagsOnModels.filter(isTag).map((tag) => ({
                    where: { modelId_tagId: { tagId: tag.id, modelId: id as number } },
                    create: { tagId: tag.id },
                  })),
                  create: tagsOnModels.filter(isNotTag).map((tag) => {
                    const name = tag.name.toLowerCase().trim();
                    return {
                      tag: {
                        connectOrCreate: {
                          where: { name },
                          create: { name, target: [TagTarget.Model] },
                        },
                      },
                    };
                  }),
                }
              : undefined,
          },
        });

        // In the transaction, so a moderator's edit cannot commit without its log row.
        if (modActor && replaced && locked)
          for (const activity of [
            ...moderatorFlagActivities(replaced, data),
            ...modelTextEditActivities(locked, data),
          ])
            await trackModActivity(
              modActor,
              { entityType: 'model', entityId: updated.id, activity },
              tx
            );

        // In the transaction, so a permission change cannot land without the record mods judge merges by.
        if (storedPermissions && permissionsChanged(storedPermissions, data)) {
          const snapshots = buildPermissionSnapshots({
            modelId: updated.id,
            modelCreatedAt: storedPermissions.createdAt,
            before: storedPermissions,
            data,
            hasSnapshots: !!(await tx.modelPermissionSnapshot.findFirst({
              where: { modelId: updated.id },
              select: { id: true },
            })),
            actorUserId: userId,
            actorRole: resolveActorRole({
              actorUserId: userId,
              ownerId: beforeUpdate.userId,
              isModerator,
            }),
          });
          if (snapshots.length) await tx.modelPermissionSnapshot.createMany({ data: snapshots });
        }

        // The same lineage rule `upsertModelVersionHandler` coerces on a version write, applied to
        // the other write that can break the pairing: the model's type (CU 868kwf2fd).
        //
        // Inside the transaction: a reader between the type change and the repair would price
        // generations against a lineage the model no longer supports.
        //
        // 🔴 Gate on the type CHANGING, not on the payload carrying one: `type` is required by
        // `modelUpsertSchema`, so `data.type !== undefined` is true on every save — a rename, a
        // tag edit.
        if (updated.type !== typeBeforeUpdate) {
          const stamped = await tx.modelVersion.findMany({
            where: { modelId: updated.id, licensingSourceVersionId: { not: null } },
            select: { id: true, baseModel: true, licensingSourceVersionId: true },
          });
          // Type-narrowing only; the `where` above already excludes nulls.
          const stampedWithSource = stamped.filter(
            (v): v is typeof v & { licensingSourceVersionId: number } =>
              v.licensingSourceVersionId != null
          );
          if (stampedWithSource.length) {
            const roots = await tx.licensingRoot.findMany({
              where: {
                modelVersionId: {
                  in: uniq(stampedWithSource.map((v) => v.licensingSourceVersionId)),
                },
              },
              select: { modelVersionId: true, baseModel: true, modelType: true },
            });
            const rootByVersionId = new Map(roots.map((r) => [r.modelVersionId, r]));
            clearedLicensingSources = stampedWithSource
              .filter((v) => {
                const root = rootByVersionId.get(v.licensingSourceVersionId);
                return !root || root.baseModel !== v.baseModel || root.modelType !== updated.type;
              })
              .map((v) => ({
                id: v.id,
                licensingSourceVersionId: v.licensingSourceVersionId,
              }));
            if (clearedLicensingSources.length)
              await tx.modelVersion.updateMany({
                where: { id: { in: clearedLicensingSources.map((v) => v.id) } },
                data: { licensingSourceVersionId: null },
              });
          }
        }

        if (descriptionSupplied && expansion.evaluated)
          await reconcileBlurbReferences({
            entityType: 'Model',
            entityId: updated.id,
            uses: expansion.uses,
            tx,
          });

        if (profanityHeldLead)
          await holdRestrictedVerdict(tx, updated.id, 'profanity-filter', { privateOnly: true });

        const heldVerdict = await import('~/server/services/text-scan/actions/model-nsfw');
        if ((updated.minor || updated.poi) && prevMeta?.restrictedNsfwVerdict?.liftedBy)
          await heldVerdict.dropLiftedBy(tx, updated.id, { flagged: true });
        else if (isModerator && (locked?.minor || locked?.poi) && !updated.minor && !updated.poi)
          await heldVerdict.holdLeadAfterFlagLift(tx, updated.id, 'moderator');
        if (isModerator && liftsLock('sfwOnly', locked?.lockedProperties, data.lockedProperties))
          await heldVerdict.holdLeadAfterSfwOnlyLift(tx, updated.id);
        if (
          (locked?.availability ?? beforeUpdate.availability) === Availability.Private &&
          data.availability &&
          data.availability !== Availability.Private
        )
          heldVerdictApplied = await heldVerdict.applyHeldVerdictLeavingPrivate(tx, updated.id);
        // Applied even when this save also edits the listing text, so a failed rescan never leaves
        // the model unrated: the rescan of the new text releases the marker if it is not mature.
        if (losesSfwFace(beforeUpdate, data)) {
          faceLossNotice = await heldVerdict.applyComFaceHeldVerdict(tx, updated.id);
          if (faceLossNotice) heldVerdictApplied = true;
        }

        return updated;
      },
      { maxWait: 10000, timeout: 30000 }
    );
    // Before the steps below, which can throw; this one cannot.
    await bustOrchestratorAirs(airsBeforeTypeChange);
    // The owner's notice follows the level refresh, so a slow notice cannot keep the old level listed.
    try {
      // First queued step, so a later one that throws cannot drop it. Re-checked even when
      // the gate ran: it read the description before blurb expansion, not the text stored.
      const listingChanged =
        (data.name !== undefined && data.name !== beforeUpdate.name) ||
        (data.description !== undefined && data.description !== beforeUpdate.description);
      const keepsFace = data.sfwName !== undefined ? !!data.sfwName : !!beforeUpdate.sfwName;
      if (!isModerator && keepsFace && (listingChanged || sfwFaceChanged || coverChanged))
        await queueComFaceRecheck(id);
      if (!isModerator && listingChanged) await queueComFaceRestore(id);
      if (losesSfwFace(beforeUpdate, data)) await rescanTextAfterFaceLoss(id);
      if (heldVerdictApplied) {
        const { finishHeldVerdictApply } = await import(
          '~/server/services/text-scan/actions/model-nsfw'
        );
        await finishHeldVerdictApply(id);
      }
    } finally {
      if (faceLossNotice) await heldVerdictNotice.send([faceLossNotice]);
    }
    await preventReplicationLag('model', id);
    await userModelCountCache.refresh(userId);
    // Becoming a Checkpoint or an Upscaler brings the model's weight files into the ones with a
    // stored tensor summary.
    if (typeBeforeUpdate !== undefined && data.type !== typeBeforeUpdate)
      await queueTensorSummaryReads({ modelId: id as number });

    if (tracker) {
      const changeRows = diffEntityChanges({
        entityType: 'Model',
        entityId: id as number,
        ownerId: beforeUpdate.userId,
        // `type` off the transaction's own read, not the `dbRead` one beside it: a stale replica
        // reads as "type unchanged" and emits no row, on exactly the save whose fee clears need
        // explaining. Same reason the repair above does not use `beforeUpdate.type`.
        before: {
          ...beforeUpdate,
          type: typeBeforeUpdate ?? beforeUpdate.type,
          lockedProperties: lockedBeforeUpdate ?? beforeUpdate.lockedProperties,
        },
        after: data as Record<string, unknown>,
        actorRole: resolveActorRole({
          actorUserId: userId,
          ownerId: beforeUpdate.userId,
          isModerator,
        }),
        systemFields: profanityAutoNsfw
          ? { nsfw: 'profanity-filter', lockedProperties: 'profanity-filter' }
          : undefined,
      });
      tracker.entityChanges(changeRows).catch(() => null);
    }

    if (clearedLicensingSources.length) {
      // `systemFields` attributes the clear to the rule, not the owner, who changed a type, not a fee.
      const actorRole = resolveActorRole({
        actorUserId: userId,
        ownerId: beforeUpdate.userId,
        isModerator,
      });
      if (tracker)
        tracker
          .entityChanges(
            clearedLicensingSources.flatMap((v) =>
              diffEntityChanges({
                entityType: 'ModelVersion',
                entityId: v.id,
                ownerId: beforeUpdate.userId,
                before: { licensingSourceVersionId: v.licensingSourceVersionId },
                after: { licensingSourceVersionId: null },
                actorRole,
                systemFields: { licensingSourceVersionId: 'model-type-changed' },
              })
            )
          )
          .catch(() => null);
      logToAxiom({
        name: 'model-version-licensing-source-cleared',
        type: 'info',
        reason: 'model-type-changed',
        userId,
        modelId: result.id,
        modelType: result.type,
        modelVersionIds: clearedLicensingSources.map((v) => v.id),
      });
      // Flag lag BEFORE the bust (as publishModelById does): otherwise a concurrent read inside the
      // replication window refills these caches from the replica's pre-clear row and the fee stays
      // live. A type change already busts every version id below — the ordering is what this adds.
      const clearedVersionIds = clearedLicensingSources.map((v) => v.id);
      await preventModelVersionLagBatch(result.id, clearedVersionIds);
      await bustMvCache(clearedVersionIds, result.id, userId).catch(() => undefined);
    }

    const modelMeta = result.meta as ModelMeta | null;
    const showcaseCollectionChanged =
      modelMeta?.showcaseCollectionId !== (beforeUpdate.meta as ModelMeta)?.showcaseCollectionId;

    await applyModelFlagSideEffects({
      before: beforeUpdate,
      after: result,
      tagsChanged: !!tagsOnModels,
    });

    // The face, the .com cover and maturity feed the model's level, which decides whether .com
    // lists it.
    const maturityChanged = result.nsfw !== beforeUpdate.nsfw;
    if (sfwFaceChanged || coverChanged || maturityChanged) {
      await updateModelNsfwLevels([result.id]);
    }
    // The generator's cached version rows carry the .com title.
    if (sfwFaceChanged) {
      const versions = await dbWrite.modelVersion.findMany({
        where: { modelId: result.id },
        select: { id: true },
      });
      const { resourceDataCache } = await import('~/server/redis/resource-data.redis');
      await resourceDataCache.bust(versions.map((version) => version.id));
    }

    // A lift is the moderator's only when their input set the flag false: a sweep clearing it
    // between the read and the write must not be stamped as their decision.
    const liftedLabels = (['minor', 'poi'] as const).filter(
      (label) => beforeUpdate[label] && data[label] === false
    );
    // A moderator's decision only: an owner toggling a self-declared flag off would otherwise clear
    // the model for the hash match before its upload is scanned.
    if (isModerator && liftedLabels.includes('poi')) await clearPoiHashMeta(result.id);
    else if (isModerator && data.poi === true && !beforeUpdate.poi)
      await dropPoiHashLead(result.id, { staleSnapshot: true });
    if (isModerator && liftedLabels.length) {
      const { settleFlagAppealsAfterModeratorLift } = await import(
        '~/server/services/text-scan/actions/appeal-text-hash'
      );
      await settleFlagAppealsAfterModeratorLift({ modelId: result.id, userId, liftedLabels });
    }
    await applyHeldVerdictAfterOwnerSave(beforeUpdate, result, { isModerator });

    // GenerationCoverage is a view over these columns, but the orchestrator holds its own copy of
    // each resource: without this, a creator who adds RentCivit is told the model is "not enabled
    // for generation" until something else makes the orchestrator refetch. bustMvCache wraps
    // bustOrchestratorModelCache plus the resource-data/data-for-model/search-index busts that read
    // `covered` too. Never rejects — the write has already committed.
    const coverageChanged = coverageModelFields.some(
      (field) =>
        data[field] !== undefined &&
        stableStringify(data[field]) !== stableStringify(beforeUpdate[field])
    );
    if (coverageChanged) {
      const versions = await dbWrite.modelVersion.findMany({
        where: { modelId: result.id },
        select: { id: true },
      });
      if (versions.length)
        await bustMvCache(
          versions.map((v) => v.id),
          result.id,
          userId
        ).catch(() => undefined);
    }

    // The model is already saved: a refused add puts the previous showcase back, and is returned
    // only after the follow-ups below run.
    let showcaseAddError: unknown;
    if (showcaseCollectionChanged) {
      if (modelMeta?.showcaseCollectionId) {
        await addModelToShowcaseCollection({
          modelId: id,
          collectionId: modelMeta.showcaseCollectionId,
          userId,
          isModerator,
        }).catch(async (error) => {
          showcaseAddError = error;
          const previous = (beforeUpdate.meta as ModelMeta | null)?.showcaseCollectionId ?? null;
          await updateModelById({
            id,
            data: {},
            meta: (stored) =>
              ({
                ...stored,
                ...(stored?.showcaseCollectionId === modelMeta.showcaseCollectionId && {
                  showcaseCollectionId: previous,
                }),
              } as ModelMeta),
          }).catch((revertError) =>
            logToAxiom({
              type: 'error',
              name: 'revert-model-showcase-collection',
              error: revertError,
              message: revertError.message,
            })
          );
        });
      } else {
        saveItemInCollections({
          input: {
            collections: [],
            removeFromCollectionIds: [
              (beforeUpdate.meta as ModelMeta)?.showcaseCollectionId as number,
            ],
            userId,
            isModerator,
            modelId: id,
            type: 'Model',
            ownerView: false,
            // A removal enters nothing, so no entry fee can apply.
            impersonatedBy: null,
          },
        }).catch((error) =>
          logToAxiom({
            type: 'error',
            name: 'save-model-showcase-collection',
            error,
            message: error.message,
          })
        );
      }
    }

    // Skipped when neither field moved. contentHash dedup would drop the moderation submit
    // anyway, but only after a round trip and an EntityModeration upsert on every unrelated
    // model edit. `result` carries the post-update values, not `beforeUpdate`'s.
    const descriptionWritten = {
      ...(result.description !== beforeUpdate.description && { description: result.description }),
      ...(result.sfwDescription !== beforeUpdate.sfwDescription && {
        sfwDescription: result.sfwDescription,
      }),
    };
    if (Object.keys(descriptionWritten).length)
      await linkAndIngestModelDescriptionImages({
        modelId: result.id,
        ownerId: beforeUpdate.userId,
        editorId: userId,
        written: descriptionWritten,
        stored: storedDescriptions,
      });
    if (result.name !== beforeUpdate.name || result.description !== beforeUpdate.description) {
      await applyModelContentChange({
        id: result.id,
        description: result.description ?? '',
        context: { name: result.name, isModerator },
      });
    }

    if (showcaseAddError) throw showcaseAddError;

    return withoutModeratorOnlyMeta(result);
  }
};

/**
 * The one path for "a model's description changed": the column write plus the follow-up that
 * change implies. `upsertModel` calls it, and so does the blurb fan-out — which is what stops
 * the two drifting.
 *
 * Deliberately narrow. `upsertModel` is form-shaped, so a caller holding only new HTML cannot
 * use it without clearing tags, gallery settings and the whole licensing block. `updateModelById`
 * is not the answer either: it takes an arbitrary Prisma update and runs neither the moderation
 * submit nor the response-cache bust below.
 */
export async function applyModelContentChange({
  id,
  description,
  context,
  expectedDescription,
}: {
  id: number;
  description: string;
  /**
   * Compare-and-set: the body this caller READ before splicing. The fan-out does load → splice →
   * save with nothing held across it, so a creator saving in that window had their edit silently
   * reverted by the replay — no error, and the save it clobbered had already returned success.
   * Supplied, a mismatch writes nothing and returns false; the reference stays pending and the
   * next pass re-reads. Omitted, the write is unconditional as before.
   */
  expectedDescription?: string;
  /**
   * A caller that has ALREADY written this body passes its post-write snapshot here. Delete it
   * from such a call site and the write below replays the body over a save that committed in
   * between.
   */
  context?: { name: string; isModerator?: boolean };
}) {
  // The blocklist can move after a blurb was saved, and the fan-out has no user in the loop to
  // catch it — same reason `applyArticleContentChange` re-checks.
  await throwOnBlockedUserContent(description, { surface: 'model' });

  let resolved = context;
  if (!resolved) {
    const stored = await dbWrite.model.findUnique({
      where: { id },
      select: {
        name: true,
        nsfw: true,
        lockedProperties: true,
        meta: true,
        userId: true,
        description: true,
      },
    });
    if (!stored) throw throwNotFoundError(`No model with id ${id}`);
    resolved = { name: stored.name };

    // Raw SQL because Prisma's @updatedAt fires on every client-side update(), and a blurb
    // re-materialization is not a creator edit: `updatedAt` orders the "recently updated"
    // model lists.
    const affected =
      await dbWrite.$executeRaw`UPDATE "Model" SET description = ${description} WHERE id = ${id}${
        expectedDescription === undefined
          ? Prisma.empty
          : Prisma.sql` AND description = ${expectedDescription}`
      }`;
    if (expectedDescription !== undefined && !affected) return false;
    await preventReplicationLag('model', id);
    // A changed description is part of the listing the .com face re-check reads.
    if (affected) {
      await queueComFaceRecheck(id);
      await queueComFaceRestore(id);
      await linkAndIngestModelDescriptionImages({
        modelId: id,
        ownerId: stored.userId,
        editorId: stored.userId,
        written: { description },
        stored: { description: stored.description },
      });
    }

    // A caller passing `context` has already written the body AND already run this gate on it.
    // This branch is the fan-out, which has neither — and the text it just wrote is text the
    // upsert's gate never saw. Without this, editing a blurb is a way to put profanity into a
    // published description while it keeps the SFW classification it earned with the old text.
    const flagged = (await legacyProfanityAutoNsfwApplies('Model', id))
      ? evaluateAutoNsfw({
          name: stored.name,
          description,
          alreadyNsfw: stored.nsfw,
          lockedProperties: stored.lockedProperties,
          profanity: await getServerProfanityFilter(),
        })
      : null;
    if (flagged) await writeAutoNsfw(dbWrite, { id, ...flagged });
  }

  // Fire-and-forget: the helper owns its own flag check and swallows its own errors, so a
  // moderation outage can never fail a model save.
  submitModelTextModeration({
    id,
    name: resolved.name,
    description,
    isModerator: resolved.isModerator,
  }).catch(() => null);

  return true;
}

const publishedModelSelect = {
  id: true,
  name: true,
  description: true,
  poi: true,
  nsfw: true,
  minor: true,
  sfwOnly: true,
  type: true,
  userId: true,
  modelVersions: { select: { id: true, baseModel: true } },
  status: true,
  availability: true,
} satisfies Prisma.ModelSelect;

// Fails open like the check: a model that cannot be held is published.
async function tryHoldModelForLiteralRules(args: Parameters<typeof holdModelForLiteralRules>[0]) {
  try {
    // Dynamic: the action imports model-version.service, which imports this module.
    const { holdModelForLiteralRules } = await import(
      '~/server/services/text-scan/actions/model-rules'
    );
    await holdModelForLiteralRules(args);
    return true;
  } catch (error) {
    logToAxiom({
      name: 'text-scan',
      type: 'error',
      message: 'model rules literal hold failed',
      entityType: 'ModelRules',
      entityId: args.modelId,
      error: error instanceof Error ? error.message : error,
    });
    // The hold can fail after it has already written the held status; publishing on would then
    // trip the held-model guard and report "not authorized" for a model that is in review.
    const current = await dbWrite.model
      .findUnique({ where: { id: args.modelId }, select: { status: true } })
      .catch(() => null);
    return current?.status === ModelStatus.UnpublishedViolation;
  }
}

export const publishModelById = async ({
  id,
  versionIds: requestedVersionIds,
  publishedAt,
  meta,
  republishing,
  enforceModelRules,
}: PublishModelSchema & {
  /**
   * The meta to write. A builder gets the stored meta as it is under the publish's lock; plain meta
   * has the keys no publish may set or clear replaced by the stored ones.
   */
  meta?: ModelMeta | ((stored: ModelMeta | null) => ModelMeta);
  republishing?: boolean;
  /** Hold the model for review instead of publishing it when its text literally matches a Model rule. */
  enforceModelRules?: boolean;
}) => {
  // The literal-rules check below may write, so a blocked model is refused before it.
  const snapshot =
    typeof meta === 'function'
      ? ((await dbWrite.model.findUnique({ where: { id }, select: { meta: true } }))
          ?.meta as ModelMeta | null)
      : meta;
  if (snapshot?.cannotPublish) throw cannotPublishError();
  // Publish only touches this model's own versions; ids of versions on any other model are ignored.
  const ownVersions = requestedVersionIds?.length
    ? await dbWrite.modelVersion.findMany({
        where: { id: { in: requestedVersionIds }, modelId: id },
        select: {
          id: true,
          baseModel: true,
          publishedAt: true,
          meta: true,
          model: { select: { type: true, userId: true } },
        },
      })
    : undefined;
  const versionIds = ownVersions ? ownVersions.map((v) => v.id) : requestedVersionIds;
  if (ownVersions) {
    assertBaseModelAttestations({ versions: ownVersions });
    await assertNonCommercialVersionsUnmonetized(ownVersions);
  }
  await assertNoFailedScanFiles(
    versionIds?.length
      ? { id: { in: versionIds }, modelId: id }
      : { modelId: id, status: { in: [ModelStatus.Published, ModelStatus.Scheduled] } }
  );
  if (enforceModelRules) {
    const hold = await checkModelRulesLiteralHold({
      modelId: id,
      // Publishing without versions makes none public; the loader adds the already-public ones.
      versionIds: versionIds ?? [],
      meta: snapshot,
    });
    if (hold && (await tryHoldModelForLiteralRules({ modelId: id, ...hold }))) {
      return dbWrite.model.findUniqueOrThrow({ where: { id }, select: publishedModelSelect });
    }
  }
  const includeVersions = versionIds && versionIds.length > 0;
  let status: ModelStatus = ModelStatus.Published;
  if (publishedAt && publishedAt > new Date()) status = ModelStatus.Scheduled;
  else publishedAt = new Date();

  let movedPostIds: number[] = [];
  let keptDownPostIds: number[] = [];
  let leftPrivateIds: number[] = [];
  const model = await dbWrite.$transaction(
    async (tx) => {
      // The caller read the meta before this: a wipe, a moderator or a scan may have written the
      // model since, and what they wrote must be refused on or kept, not written over.
      const stored = (await lockModelRow(tx, id))?.meta ?? null;
      if (stored?.cannotPublish) throw cannotPublishError();
      const writtenMeta =
        typeof meta === 'function' ? meta(stored) : withStoredPublishKeys(meta ?? {}, stored);
      // A held model must not be overwritten by a publish that raced the hold. Moderators and
      // internal callers don't enforce rules and may republish a held model.
      const model = await tx.model
        .update({
          where: {
            id,
            ...(enforceModelRules ? { status: { notIn: constants.modPublishOnlyStatuses } } : {}),
          },
          data: {
            status,
            meta: writtenMeta,
            deletedAt: null,
          },
          select: publishedModelSelect,
        })
        .catch((error) => {
          if (enforceModelRules && error?.code === 'P2025')
            throw throwAuthorizationError('You are not authorized to publish this model');
          throw error;
        });

      // A version a moderator took down must not come back because its id was in this list. Every
      // listed row is read under a share lock, so a take-down racing this publish is either seen or
      // waits for it; a status filter in the WHERE would skip, unlocked, a row it is changing.
      if (enforceModelRules && includeVersions) {
        const listed = await tx.$queryRaw<{ status: ModelStatus }[]>`
          SELECT status FROM "ModelVersion"
          WHERE id IN (${Prisma.join(versionIds)}) AND "modelId" = ${id}
          FOR SHARE
        `;
        if (listed.some((v) => constants.modPublishOnlyStatuses.includes(v.status)))
          throw throwAuthorizationError('You are not authorized to publish this model version');
      }

      // Validate NSFW + restricted base model combination
      if (model.nsfw) {
        const hasRestrictedBaseModel = model.modelVersions.some((version) =>
          isMatureRestricted(version.baseModel, 'models')
        );

        if (hasRestrictedBaseModel) {
          throw throwBadRequestError(
            `NSFW models cannot use base models with license restrictions. Restricted base models: ${matureRestrictedBaseModels(
              'models'
            ).join(', ')}`
          );
        }
      }

      // Check if any of the versions being published use deprecated base models
      if (includeVersions) {
        const versionsToPublish = model.modelVersions.filter((version) =>
          versionIds.includes(version.id)
        );
        const hasDeprecatedBaseModel = versionsToPublish.some((version) =>
          isBaseModelDisabled(version.baseModel)
        );
        if (hasDeprecatedBaseModel) {
          throw throwBadRequestError(
            `Cannot publish models with versions using deprecated base models: ${disabledBaseModelKeys.join(
              ', '
            )}`
          );
        }
      }

      if (includeVersions) {
        if (status === ModelStatus.Published) {
          // Read before the publish below writes availability = 'Public' over it.
          const hiddenVersions = await tx.$queryRaw<
            { id: number; status: ModelStatus; availability: Availability }[]
          >`
            SELECT id, status, availability FROM "ModelVersion"
            WHERE id IN (${Prisma.join(versionIds)}) AND "modelId" = ${id}
              AND availability IN ('Private', 'Unsearchable')
            FOR NO KEY UPDATE
          `;
          const restores = hiddenVersions.map((v) => ({
            id: v.id,
            from: v.availability,
            to: availabilityToRestoreAfterPublish(v, model.availability),
          }));
          leftPrivateIds = restores
            .filter((v) => v.from === Availability.Private && !v.to)
            .map((v) => v.id);
          // Publish model versions with early access check. Anti-bump guard
          // for ModelVersion.publishedAt lives inside this call.
          await publishModelVersionsWithEarlyAccess({
            modelVersionIds: versionIds,
            modelId: id,
            publishedAt,
            tx,
          });
          for (const availability of [Availability.Private, Availability.Unsearchable]) {
            const ids = restores.filter((v) => v.to === availability).map((v) => v.id);
            if (ids.length)
              await tx.modelVersion.updateMany({
                where: { id: { in: ids } },
                data: { availability },
              });
          }
        } else if (status === ModelStatus.Scheduled) {
          // Schedule model versions. A version already live stays live: put back to Scheduled with
          // its past date, the job would re-release it at once and take the model with it.
          // publishedAt only flips while the row is mutable (Draft or future-Scheduled) — anti-bump
          // guard via raw SQL.
          await tx.modelVersion.updateMany({
            where: { id: { in: versionIds }, modelId: id, status: { not: ModelStatus.Published } },
            data: { status },
          });
          await tx.$executeRaw`
            UPDATE "ModelVersion"
            SET "publishedAt" = ${publishedAt}
            WHERE id IN (${Prisma.join(versionIds, ',')})
            AND "modelId" = ${id}
            AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
          `;
        }

        // Restore posts that were unpublished alongside the model, and re-target
        // posts that are still scheduled (future publishedAt) so a reschedule of
        // the model also reschedules its attached posts. The `publishedAt <= NOW()`
        // exclusion preserves the anti-bump guard for already-public posts —
        // without it, calling publish on an already-published model would
        // overwrite every attached post's publishedAt and let an owner repeatedly
        // bump old posts to the top of feeds. Mirrors the unpublish path's
        // `WHERE "publishedAt" IS NOT NULL`.
        const movedPosts = await tx.$queryRaw<{ id: number; publishedAt: Date | null }[]>`
          UPDATE "Post" p
          SET "publishedAt" = CASE
                                WHEN p."metadata" ->> 'prevPublishedAt' IS NOT NULL
                                  THEN (p."metadata" ->> 'prevPublishedAt')::timestamptz
                                ELSE mv."publishedAt"
            END,
              "metadata"    = p."metadata" - 'unpublishedAt' - 'unpublishedBy' - 'prevPublishedAt' - 'unpublishedReason'
          FROM "ModelVersion" mv
          WHERE mv.id = p."modelVersionId"
            AND mv."modelId" = ${id}
            AND p."userId" = ${model.userId}
            AND p."modelVersionId" IN (${Prisma.join(versionIds, ',')})
            AND (p."publishedAt" IS NULL OR p."publishedAt" > NOW())
          RETURNING p.id, p."publishedAt"
        `;
        ({ movedPostIds, keptDownPostIds } = splitRepublishedPosts(movedPosts));
      }

      // Never later than the earliest still-future scheduled version: a live version may have been
      // published at once, ahead of the model's date. Must run after the version writes.
      await tx.$executeRaw`
        UPDATE "Model" m
        SET "publishedAt" = LEAST(
          ${publishedAt},
          (
            SELECT MIN(mv."publishedAt") FROM "ModelVersion" mv
            WHERE mv."modelId" = m.id AND mv.status = 'Scheduled' AND mv."publishedAt" > NOW()
          )
        )
        WHERE m.id = ${id}
        AND (m."publishedAt" IS NULL OR m."publishedAt" > NOW())
      `;
      await updateModelLastVersionAt({ id, tx, onlyForward: republishing });

      return model;
    },
    { timeout: 10000 }
  );

  // First after the commit, so a later step that throws cannot drop it. The publish sweep reads posts by
  // publishedAt and misses a post that was live before its version left Private.
  if (leftPrivateIds.length) void queueLeftPrivateForKnights({ modelVersionIds: leftPrivateIds });
  // Flag replica-lag BEFORE any post-commit reader runs so lag-aware lookups
  // (dataForModelsCache.lookupFn, getDbWithoutLag) route to primary during the
  // replication window — otherwise a concurrent feed read can poison
  // dataForModelsCache with the pre-publish version state.
  const allVersionIds = model.modelVersions.map((x) => x.id);
  await preventModelVersionLagBatch(model.id, allVersionIds);

  await userModelCountCache.refresh(model.userId);

  if (includeVersions && status !== ModelStatus.Scheduled) {
    await bustMvCache(allVersionIds, model.id);
  }

  // Fetch affected posts to update their images in search index. Use dbWrite —
  // these run immediately after publish commit and the replica may not yet
  // have the post/image rows (especially when post + version are written in
  // the same publish flow), which would silently drop them from the
  // search-index update batch.
  const posts = await dbWrite.post.findMany({
    where: {
      modelVersionId: { in: allVersionIds },
      userId: model.userId,
      id: { notIn: keptDownPostIds },
    },
    select: { id: true, modelVersionId: true },
  });
  const images = await dbWrite.image.findMany({
    where: { postId: { in: posts.map((x) => x.id) } },
    select: { id: true },
  });

  // Unchanged text dedups to a no-op on a republish, so no republish guard.
  submitModelTextModeration({
    id: model.id,
    name: model.name,
    description: model.description,
    rules: false,
  }).catch(() => null);
  if (includeVersions) {
    const versionPostIds = posts
      .filter((p) => p.modelVersionId && versionIds.includes(p.modelVersionId))
      .map((p) => p.id);
    scanEntitiesInBackground('Post', versionPostIds);
    void onStorySparkPostsRestored({ postIds: versionPostIds });
  }
  syncReviewsOfMovedPosts({
    change: 'publish',
    postIds: movedPostIds,
    onReviews: (reviews) => refreshHasReceivedReviews(reviews),
  });

  // Republish only: a dropped Update on this path has no recovery without an updatedAt bump (both
  // image indexes re-derive a missing Update solely from a delta scan of moved rows, and a
  // republish otherwise never touches the image rows — see buildRepublishImageIndexTouch). A
  // first/scheduled publish's images were just created, so they carry a fresh updatedAt the delta
  // scan already sees; bumping thousands of rows there is pure duplicate work against the direct
  // queueUpdate below.
  if (republishing && allVersionIds.length > 0) {
    await dbWrite.$executeRaw(
      buildRepublishImageIndexTouch({ userId: model.userId, versionIds: allVersionIds })
    );
  }

  // Update search index for model
  await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);
  // Update search index for all affected images
  await imagesMetricsSearchIndex.queueUpdate(
    images.map((x) => ({ id: x.id, action: SearchIndexUpdateQueueAction.Update }))
  );

  return model;
};

import {
  getModelEarlyAccessRefundRequirement,
  refundModelEarlyAccessPurchases,
} from '~/server/services/model-early-access-refund.service';

// Re-exported for the callers that predate the extraction. The version-scoped entry point is
// deliberately NOT re-exported here — reaching it through this module is what would put the
// model-version → model import edge back.

export { getModelEarlyAccessRefundRequirement } from '~/server/services/model-early-access-refund.service';
export type { ModelEarlyAccessRefundRequirement } from '~/server/services/model-early-access-refund.service';

export const unpublishModelById = async ({
  id,
  reason,
  customMessage,
  refundEarlyAccess,
  metaPatch,
  metaUnset,
  userId,
  isModerator,
}: UnpublishModelSchema & {
  /** Meta keys to set. Merged into the stored meta under the transaction's lock, never written over it. */
  metaPatch?: Partial<ModelMeta>;
  /** Meta keys to remove from the stored meta. */
  metaUnset?: (keyof ModelMeta)[];
  userId: number;
  isModerator?: boolean;
}) => {
  if (!isModerator) {
    // The guard below reasons from "an owner-initiated unpublish carries no reason". `reason` is a
    // plain optional input, so without this that is an assumption rather than a precondition: an
    // owner supplying one takes the non-preserve branch and overwrites the moderator's verdict,
    // explanation and attribution — no republish escape, but the record destroyed by the person it
    // is against, and the take-down notification re-fired.
    if (reason || customMessage)
      throw throwAuthorizationError('Only a moderator can give a reason for unpublishing.');

    const requirement = await getModelEarlyAccessRefundRequirement({ id });
    if (requirement.purchases.length > 0) {
      if (!refundEarlyAccess) {
        throw throwBadRequestError(
          `Cannot unpublish a model with active early access purchases without refunding buyers. ${requirement.buyerCount} member(s) must be refunded a total of ${requirement.totalBuzz} Buzz.`
        );
      }
      await refundModelEarlyAccessPurchases({ modelId: id, requirement });
    }
  }

  let preservedModStatus = false;
  const model = await dbWrite.$transaction(
    async (tx) => {
      // 🔴 Never write a moderator's verdict down. A reasonless unpublish — every owner-initiated
      // one — would otherwise overwrite an existing UnpublishedViolation with plain Unpublished and
      // restamp the record, and `model.controller.ts` blocks an owner republish only WHILE the
      // status is UnpublishedViolation. That is an owner-reachable way to clear a moderation flag.
      //
      // Decided from the STATUS, not from `meta.unpublishedReason`: 2,327 of 43,492 violation rows
      // in prod carry no reason in meta, and keying on meta fails open for exactly those. The
      // moderator's explanation, timestamp and actor are all left untouched — refreshing
      // `unpublishedAt` alone re-fires the take-down notification, and `customMessage` is the ONLY
      // explanation rendered when the reason is 'other', which is the largest bucket.
      //
      // Locked, and first: the status decided here and the meta merged below must be the row as it is
      // now. A caller's earlier read of the meta is stale by the time this runs, and writing it back
      // drops whatever a moderator set in between.
      const [existing] = await tx.$queryRaw<{ status: ModelStatus; meta: unknown }[]>`
        SELECT status, meta FROM "Model" WHERE id = ${id} FOR NO KEY UPDATE
      `;
      if (!existing) throw throwNotFoundError(`No model with id ${id}`);
      // Any moderator-only status, not UnpublishedViolation alone: Deleted is the other one, and
      // clearing it lets an owner republish a soft-deleted model.
      const preserveModStatus =
        !reason && constants.modPublishOnlyStatuses.includes(existing.status);
      preservedModStatus = preserveModStatus;

      const stored =
        existing.meta && typeof existing.meta === 'object' && !Array.isArray(existing.meta)
          ? (existing.meta as Record<string, unknown>)
          : {};
      const meta = {
        ...Object.fromEntries(
          Object.entries(stored).filter(([key]) => !metaUnset?.includes(key as keyof ModelMeta))
        ),
        ...metaPatch,
      } as ModelMeta;

      const unpublishedAt = new Date().toISOString();
      const updatedMeta = preserveModStatus
        ? meta
        : {
            ...meta,
            ...(reason
              ? {
                  unpublishedReason: reason,
                  customMessage,
                }
              : {}),
            unpublishedAt,
            unpublishedBy: userId,
          };
      const updatedModel = await tx.model.update({
        where: { id },
        data: {
          status: reason
            ? ModelStatus.UnpublishedViolation
            : preserveModStatus
            ? existing.status
            : ModelStatus.Unpublished,
          meta: updatedMeta,
        },
        select: { userId: true, modelVersions: { select: { id: true } } },
      });

      const versionIds = updatedModel.modelVersions.map((x) => x.id);

      // One statement for the version take-down, and it has to stay one.
      //
      // 🔴 MERGE the keys into each version's own meta rather than writing an object over the
      // column. Overwriting replaced every version's meta wholesale and `hadEarlyAccessPurchase`
      // went with it — that flag is the only pre-filter on the refund requirement and the guard on
      // both delete paths, so losing it turns an unpublish into a way to shed the refund obligation
      // and then delete the version past every guard. `updateMany` cannot write a different value
      // per row, hence raw SQL.
      //
      // On a preserved take-down the status follows the model but the NARRATIVE does not: merging
      // unpublishedAt into version meta re-fires the per-version notification —
      // unpublish.notifications.ts selects on that meta with no status predicate — naming the owner
      // as the actor of a moderator's decision.
      //
      // 🔴 And the keys must land on exactly the versions this call takes down. They are what
      // unpublish.notifications.ts selects on — meta alone, no status predicate, keyed per version —
      // so stamping a draft tells the creator a version they never published was unpublished.
      // Status and meta move together under one snapshot, which makes "stamped iff transitioned"
      // structural rather than two predicates someone has to keep in step.
      await tx.$executeRaw`
        UPDATE "ModelVersion"
        SET "status" = ${
          reason
            ? ModelStatus.UnpublishedViolation
            : preserveModStatus
            ? existing.status
            : ModelStatus.Unpublished
        }::"ModelStatus",
            "meta" = ${asJsonbObjectSql('"meta"')} || ${JSON.stringify(
        preserveModStatus
          ? {}
          : {
              ...(reason ? { unpublishedReason: reason, customMessage } : {}),
              unpublishedAt,
              unpublishedBy: userId,
            }
      )}::jsonb,
            -- Prisma's @updatedAt does not apply to raw SQL, and there is no DB default or trigger.
            -- Without this a taken-down version keeps a pre-take-down updatedAt, which is on the
            -- public v1 payload via modelVersion.selector.
            "updatedAt" = NOW()
        WHERE "modelId" = ${id}
          AND "status" IN (${ModelStatus.Published}::"ModelStatus", ${
        ModelStatus.Scheduled
      }::"ModelStatus")
      `;

      // Deliberately the WIDE id list, unlike the statement above: a post attached to a version that
      // was already down can still be published, and `publishedAt IS NOT NULL` is what scopes this —
      // not the id set. Narrowing it to the versions this call took down would leave those posts public.
      await tx.$executeRaw`
        UPDATE "Post"
        SET "metadata"    = "metadata" || jsonb_build_object(
          'unpublishedAt', ${unpublishedAt},
          'unpublishedBy', ${userId},
          'prevPublishedAt', "publishedAt"
                                          ),
            "publishedAt" = NULL
        WHERE
          "publishedAt" IS NOT NULL
        AND "userId" = ${updatedModel.userId}
        AND "modelVersionId" IN (${Prisma.join(versionIds)})
      `;

      return updatedModel;
    },
    { timeout: 30000, maxWait: 10000 }
  );

  // After the commit: a failed audit insert must not roll back a take-down.
  await recordModelUnpublish({
    modelId: id,
    ownerId: model.userId,
    actorId: userId,
    isModerator,
    reason,
    preservedModStatus,
  }).catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'model-unpublish-track-activity',
      message: `Failed to track mod activity for model ${id}`,
      error,
    })
  );

  // Flag replica-lag and refresh feed-side caches so the unpublished model
  // disappears from feeds and the model page reflects the new status without
  // waiting for cache TTL.
  const allVersionIds = model.modelVersions.map((x) => x.id);
  await preventModelVersionLagBatch(id, allVersionIds);
  await bustMvCache(allVersionIds, id);
  await userModelCountCache.refresh(model.userId);

  // Use dbWrite for the search-index lookups for the same reason as
  // publishModelById — the replica may not yet reflect the txn we just
  // committed.
  try {
    const posts = await dbWrite.post.findMany({
      where: { modelVersionId: { in: allVersionIds }, userId: model.userId },
      select: { id: true },
    });
    void onStorySparkPostsHidden({ postIds: posts.map((x) => x.id) });
    syncReviewsOfMovedPosts({
      change: 'unpublish',
      postIds: posts.map((x) => x.id),
      onReviews: (reviews) => refreshHasReceivedReviews(reviews),
    });
    const images = await dbWrite.image.findMany({
      where: { postId: { in: posts.map((x) => x.id) } },
      select: { id: true },
    });

    // Remove this model from search index as it's been unpublished.
    await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Delete }]);
    // Remove all affected images from search index
    await queueImageSearchIndexUpdate({
      ids: images.map((x) => x.id),
      action: SearchIndexUpdateQueueAction.Delete,
    });
  } catch (error) {
    // Best-effort: the unpublish txn is already committed, so an index-queue
    // hiccup must not throw to the caller and skip the trailing bid cleanup.
    logToAxiom({
      type: 'error',
      name: 'model-unpublish-image-search-index',
      message: `Failed to queue search index update for model ${id}`,
      error,
    });
  }

  await deleteBidsForModel({ modelId: id });

  return model;
};

export const getVaeFiles = async ({ vaeIds }: { vaeIds: number[] }) => {
  if (!vaeIds.length) return [];
  const listable = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT v.id FROM unnest(${vaeIds}::int[]) AS v(id)
    WHERE ${linkedTargetListableSql(Prisma.sql`v.id`)}
  `;
  if (!listable.length) return [];
  const files = (
    await dbRead.modelFile.findMany({
      // No replacedAt/visibility filter needed: only primary `Model` files are read here,
      // and primary files are never quarantined (linked-component replace rejects them).
      where: {
        modelVersionId: { in: listable.map((v) => v.id) },
        type: 'Model',
      },
      select: { ...modelFileSelect, modelVersionId: true },
    })
  ).map((x) => {
    x.type = 'VAE';
    return { ...x, metadata: x.metadata as BasicFileMetadata };
  });

  return files;
};

export const getDraftModelsByUserId = async <TSelect extends Prisma.ModelSelect>({
  userId,
  select,
  page,
  limit = DEFAULT_PAGE_SIZE,
  ownerView,
}: GetAllSchema & {
  userId: number;
  select: TSelect;
  /** Without it (a scoped key), models a moderator took down are left out. */
  ownerView: boolean;
}) => {
  const { take, skip } = getPagination(limit, page);
  const where: Prisma.ModelFindManyArgs['where'] = {
    userId,
    ...(!ownerView && {
      AND: [{ status: { not: ModelStatus.UnpublishedViolation } }, modelNotTakenDownWhere],
    }),
    OR: [
      {
        status: { notIn: [ModelStatus.Published, ModelStatus.Deleted] },
        uploadType: ModelUploadType.Created,
      },
      {
        uploadType: ModelUploadType.Trained,
        // Scheduled belongs here, not on the Training tab: getTrainingModelsByUserId
        // whitelists only Draft/Training, so a trained model scheduled to publish would
        // otherwise appear on no tab. Draft/Training stay excluded here — they surface on
        // the Training tab, and listing them notIn [Published, Deleted] would double-list.
        status: {
          in: [ModelStatus.Unpublished, ModelStatus.UnpublishedViolation, ModelStatus.Scheduled],
        },
      },
      // A Published model is excluded by the model-status branches above, so a new
      // version scheduled on it (version status Scheduled, publishedAt in the future)
      // or still being drafted (version status Draft) was invisible in Drafts — the
      // one place creators go to find and manage pending work. Match on the child
      // version's status so that pending version surfaces here regardless of the
      // parent model's status.
      {
        status: { not: ModelStatus.Deleted },
        modelVersions: {
          some: { status: { in: [ModelStatus.Scheduled, ModelStatus.Draft] } },
        },
      },
    ],
  };

  const items = await dbRead.model.findMany({
    select,
    skip,
    take,
    where,
    orderBy: { updatedAt: 'desc' },
  });
  const count = await dbRead.model.count({ where });

  return getPagingData({ items, count }, take, page);
};

export const getTrainingModelsByUserId = async <TSelect extends Prisma.ModelVersionSelect>({
  userId,
  select,
  page,
  limit = DEFAULT_PAGE_SIZE,
  query,
  trainingStatus,
  baseModel,
  type,
  sort = 'startDesc',
}: GetMyTrainingModelsSchema & {
  userId: number;
  select: TSelect;
}) => {
  const { take, skip } = getPagination(limit, page);

  // Build trainingDetails filters (need AND to combine multiple JSON path filters)
  const trainingDetailsFilters: Prisma.ModelVersionWhereInput[] = [];
  if (baseModel) {
    trainingDetailsFilters.push({
      trainingDetails: {
        path: ['baseModel'],
        equals: baseModel,
      },
    });
  }
  if (type) {
    trainingDetailsFilters.push({
      trainingDetails: {
        path: ['type'],
        equals: type,
      },
    });
  }

  // Build where clause with filters
  const where: Prisma.ModelVersionFindManyArgs['where'] = {
    // Only in-flight trainings. A model that was published then swept (post
    // emptied/deleted -> requirements cron) now comes back as Draft (the cron
    // resets trained versions to Draft, and the one-time backfill did the same
    // for already-swept ones), so it reappears here without surfacing
    // Unpublished — which would otherwise also pull in ToS/moderation removals.
    status: { in: [ModelStatus.Draft, ModelStatus.Training] },
    uploadType: ModelUploadType.Trained,
    model: {
      userId,
      status: { notIn: [ModelStatus.Deleted] },
      ...(query ? { name: { contains: query, mode: 'insensitive' } } : {}),
    },
    ...(trainingStatus && trainingStatus.length > 0
      ? { trainingStatus: { in: trainingStatus } }
      : {}),
    ...(trainingDetailsFilters.length > 0 ? { AND: trainingDetailsFilters } : {}),
  };

  // Determine orderBy based on sort option
  // Note: start/end dates are in file metadata, so we fall back to createdAt/updatedAt for DB sorting
  // The frontend will handle more granular sorting if needed
  let orderBy: Prisma.ModelVersionFindManyArgs['orderBy'];
  switch (sort) {
    case 'startAsc':
    case 'endAsc':
      orderBy = { createdAt: 'asc' };
      break;
    case 'createdAsc':
      orderBy = { createdAt: 'asc' };
      break;
    case 'createdDesc':
      orderBy = { createdAt: 'desc' };
      break;
    case 'updatedAsc':
      orderBy = { updatedAt: 'asc' };
      break;
    case 'updatedDesc':
      orderBy = { updatedAt: 'desc' };
      break;
    case 'startDesc':
    case 'endDesc':
    default:
      orderBy = { createdAt: 'desc' };
      break;
  }

  // Route to primary when the user just wrote to their training models so the
  // list reflects the change. Flag is set by updateModelVersionTrainingStatus
  // and by upsertModel on create-training.
  const db = await getDbWithoutLag('userTrainingModels', userId);
  const [items, count] = await Promise.all([
    db.modelVersion.findMany({
      select,
      skip,
      take,
      where,
      orderBy,
    }),
    db.modelVersion.count({ where }),
  ]);

  return getPagingData({ items, count }, take, page);
};

export const getAvailableModelsByUserId = async ({ userId }: { userId: number }) => {
  return dbRead.model.findMany({
    select: { id: true },
    where: {
      userId,
      status: { in: [ModelStatus.Published] },
    },
    orderBy: { updatedAt: 'desc' },
  });
};

export const getRecentlyManuallyAdded = async ({
  take,
  userId,
}: LimitOnly & { userId: number }) => {
  const data = await dbRead.imageResourceNew.findMany({
    select: { modelVersion: { select: { modelId: true } } },
    where: {
      detected: false,
      image: { userId },
      // ImageResourceNew.modelVersion is a required relation, but orphaned rows
      // exist in prod (modelVersionId pointing at a hard-deleted ModelVersion).
      // Selecting the required relation on such a row makes Prisma throw
      // "Inconsistent query result: Field modelVersion is required ... got null"
      // → HTTP 500. Filtering on relation existence excludes the orphans so the
      // query degrades gracefully (returns the resolvable rows) instead.
      modelVersion: { is: {} },
    },
    orderBy: { image: { createdAt: 'desc' } },
    take,
  });
  return uniq(data.map((d) => d.modelVersion?.modelId).filter(isDefined));
};

export const getRecentlyRecommended = async ({ take, userId }: LimitOnly & { userId: number }) => {
  const data = await dbRead.recommendedResource.findMany({
    select: { resource: { select: { modelId: true } } },
    where: {
      source: { model: { userId } },
    },
    orderBy: { source: { updatedAt: 'desc' } },
    take,
  });
  return uniq(data.map((d) => d.resource.modelId));
};

export const getRecentlyBid = async ({ take, userId }: LimitOnly & { userId: number }) => {
  const data = await dbRead.bid.findMany({
    select: { entityId: true },
    where: {
      userId,
      auction: {
        auctionBase: {
          type: AuctionType.Model,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
    take,
  });
  return uniq(data.map((d) => d.entityId));
};

// export const getFeaturedModels = async ({ take }: LimitOnly) => {
//   const homeblocks = await getSystemHomeBlocks({ input: {} });
//   const featuredModelCollection = homeblocks.find(
//     (h) => h.type === HomeBlockType.Collection && h.metadata.link === '/models'
//   );
//   const collectionId = featuredModelCollection?.metadata?.collection?.id ?? 104;

//   const featured = await dbRead.collectionItem.findMany({
//     where: { collectionId },
//     select: { modelId: true },
//     orderBy: { createdAt: 'desc' },
//     take,
//   });

//   return featured.map(({ modelId }) => modelId).filter(isDefined);
// };

export const toggleLockModel = async ({ id, locked }: ToggleModelLockInput) => {
  const model = await dbWrite.model.update({ where: { id }, data: { locked } });
  await userModelCountCache.refresh(model.userId);
};

export async function toggleLockComments({ id, locked }: { id: number; locked: boolean }) {
  await dbWrite.$executeRaw`
    UPDATE "Model"
    SET meta = jsonb_set(meta, '{commentsLocked}', to_jsonb(${locked}))
    WHERE id = ${id}
  `;
}

export const getSimpleModelWithVersions = async ({
  id,
}: GetByIdInput & {
  // Unused: the read never depended on the viewer (`getModel` ignores its `user`).
  ctx?: Context;
}) => {
  // `getModel`'s read with this select (`findModel`), behind `kysely-hot-reads-12`: one Kysely
  // statement where Prisma issues one for the model and one per relation of its owner.
  const model = await readSimpleModelWithOwner(id);
  if (!model) throw throwNotFoundError();
  return model;
};

export const queueModelEarlyAccessReindex = async ({ id }: GetByIdInput) => {
  await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);
  await dataForModelsCache.refresh(id);
};

/**
 * Mod-driven "bump" — pushes a model to the top of the Newest feed by
 * setting `lastVersionAt = NOW()`. Invalidates the caches that drive feed
 * ordering and search.
 *
 * Note: this currently re-qualifies the model for the external `updated-model`
 * webhook fan-out (see `src/server/webhooks/model.webooks.ts`). Per product
 * decision, bumps are intended to be a maintenance action and should not
 * notify webhook subscribers — suppressing that fan-out cleanly requires
 * either a per-model `bumpedAt` column or a webhook predicate change. Tracking
 * as a follow-up; the current fan-out side-effect is acceptable for Phase 1.
 */
export async function bumpModel({ id }: { id: number }) {
  // Truncated DB clock for the same reason as process-scheduled-publishing: a value ahead of the
  // DB's NOW() is dropped by sync_model_to_metric, and the bump never reaches the feed.
  const [updated] = await dbWrite.$queryRaw<{ id: number; userId: number; lastVersionAt: Date }[]>`
    UPDATE "Model" SET "lastVersionAt" = date_trunc('milliseconds', NOW()), "updatedAt" = NOW()
    WHERE id = ${id}
    RETURNING id, "userId", "lastVersionAt"
  `;
  if (!updated) throw throwNotFoundError(`No model with id ${id}`);

  await Promise.all([
    dataForModelsCache.refresh([id]),
    modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]),
    userModelCountCache.refresh(updated.userId),
  ]);

  return updated;
}

/**
 * `onlyForward` never lowers the stored value, so a republish can restore the date a version
 * already had without undoing a moderator bump (`bumpModel`) that sits above every version's date.
 */
export async function updateModelLastVersionAt({
  id,
  tx,
  onlyForward = false,
}: {
  id: number;
  tx?: Prisma.TransactionClient;
  onlyForward?: boolean;
}) {
  const dbClient = tx ?? dbWrite;

  // lte: NOW() — never propagate a future publishedAt into lastVersionAt;
  // a future value pins the model to the top of the Newest feed.
  const modelVersion = await dbClient.modelVersion.findFirst({
    where: {
      modelId: id,
      status: ModelStatus.Published,
      publishedAt: { not: null, lte: new Date() },
    },
    select: { publishedAt: true },
    orderBy: { publishedAt: 'desc' },
  });
  const publishedAt = modelVersion?.publishedAt;
  if (!publishedAt) return;

  try {
    if (onlyForward) {
      const { count } = await dbClient.model.updateMany({
        where: {
          id,
          OR: [{ lastVersionAt: null }, { lastVersionAt: { lt: publishedAt } }],
        },
        data: { lastVersionAt: publishedAt },
      });
      if (!count) return;

      const model = await dbClient.model.findUniqueOrThrow({
        where: { id },
        select: { userId: true },
      });
      await userModelCountCache.refresh(model.userId);
      return;
    }

    const model = await dbClient.model.update({
      where: { id },
      data: { lastVersionAt: publishedAt },
    });

    await userModelCountCache.refresh(model.userId);
  } catch (error) {
    logToAxiom({ type: 'lastVersionAt-failure', modelId: id, message: (error as Error).message });
    throw error;
  }
}

export const getAllModelsWithCategories = async ({
  userId,
  limit,
  page,
  viewer,
  poiViewer,
}: GetModelsWithCategoriesSchema & {
  viewer?: { id?: number; isModerator?: boolean | null } | null;
  /** Who reads POI-flagged models as their owner: `ownerOrModeratorViewer(ctx)`. */
  poiViewer: { id?: number; isModerator?: boolean | null } | null | undefined;
}) => {
  const { take, skip } = getPagination(limit, page);
  const seesUnpublished = !!viewer?.isModerator || (!!viewer?.id && userId === viewer.id);
  const where: Prisma.ModelFindManyArgs['where'] = {
    status: {
      in: seesUnpublished
        ? [ModelStatus.Published, ModelStatus.Draft, ModelStatus.Training]
        : [ModelStatus.Published],
    },
    ...(!seesUnpublished && { availability: { not: Availability.Private } }),
    deletedAt: null,
    userId,
    // Same rule as canViewPoiModel, as a query: moderators see all, others only their own.
    ...(!poiViewer?.isModerator && {
      OR: [{ poi: false }, ...(poiViewer?.id ? [{ userId: poiViewer.id }] : [])],
    }),
  };

  const modelCategories = await getCategoryTags('model');
  const categoryIds = modelCategories.map((c) => c.id);

  try {
    const [models, count] = await dbRead.$transaction([
      dbRead.model.findMany({
        take,
        skip,
        where,
        select: {
          id: true,
          name: true,
        },
        orderBy: { name: 'asc' },
      }),
      dbRead.model.count({ where }),
    ]);
    const modelIds = models.map((m) => m.id);
    const modelTags = await modelTagCache.fetch(modelIds);
    const items = models.map((model) => ({
      ...model,
      tags: modelTags[model.id]?.tags.filter((x) => categoryIds.includes(x.id)) ?? [],
    }));

    return getPagingData({ items, count }, take, page);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const setModelsCategory = async ({
  categoryId,
  modelIds,
  userId,
}: SetModelsCategoryInput & {
  userId: number;
}) => {
  try {
    const modelCategories = await getCategoryTags('model');
    const category = modelCategories.find((c) => c.id === categoryId);
    if (!category) throw throwNotFoundError(`No category with id ${categoryId}`);

    const models = Prisma.join(modelIds);
    const allCategories = Prisma.join(modelCategories.map((c) => c.id));

    // Remove all categories from models
    await dbWrite.$executeRaw`
      DELETE
      FROM "TagsOnModels" tom
        USING "Model" m
      WHERE
          m.id = tom."modelId"
      AND m."userId" = ${userId}
      AND "modelId" IN (${models})
      AND "tagId" IN (${allCategories})
    `;

    // Add category to models
    await dbWrite.$executeRaw`
      INSERT INTO "TagsOnModels" ("modelId", "tagId")
      SELECT
        m.id,
        ${categoryId}
      FROM "Model" m
      WHERE
          m."userId" = ${userId}
      AND m.id IN (${models})
      ON CONFLICT ("modelId", "tagId") DO NOTHING;
    `;

    await modelTagCache.refresh(modelIds);
    // Applied tags land as score>0 ModelTag rows → refresh the votable-tags cache too.
    await modelVotableTagsCache.bust(modelIds);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

// #region [associated models]
/** The editor lists the same set, so a save never removes an article this hides. */
async function filterAssociatedArticles(
  articles: (Parameters<typeof canReadArticle>[0] & {
    id: number;
    nsfwLevel: number;
    userId: number;
  })[],
  reader: ArticleRegionReader,
  viewer: ArticleReader,
  browsingLevel: number
) {
  const [blockedBy, connections] = await Promise.all([
    getUsersBlockingViewer(reader.viewer),
    articles.length
      ? dbRead.imageConnection.findMany({
          where: {
            entityType: ImageConnectionType.Article,
            entityId: { in: articles.map((a) => a.id) },
            ...connectionImageExists,
          },
          select: { entityId: true, image: { select: { nsfwLevel: true } } },
        })
      : [],
  ]);
  let regionDependent = false;
  const shown = new Set<number>();
  const imagesOf = groupBy(connections, (c) => c.entityId);
  for (const article of articles) {
    if (
      !canReadArticle(article, viewer) ||
      !articleWithinBrowsingLevel(article, viewer, browsingLevel) ||
      blockedBy.has(article.userId)
    )
      continue;
    // Every connected image, where getById counts those the reader may see: stricter, never looser.
    const contentImages = (imagesOf[article.id] ?? []).map((c) => c.image);
    const gate = articleRegionGate(
      { ...article, contentImages },
      { ...reader, viewer: viewer ?? {} }
    );
    regionDependent ||= gate.regionDependent;
    if (!gate.withheld) shown.add(article.id);
  }
  return { shown, regionDependent };
}

/** The card read's article ids through the list's rule, so a card never shows what the list hides. */
export async function shownAssociatedArticleIds(
  ids: number[],
  reader: ArticleRegionReader,
  viewer: ArticleReader,
  browsingLevel: number
) {
  if (!ids.length) return { shown: new Set<number>(), regionDependent: false };
  const articles = await dbRead.article.findMany({
    where: { id: { in: ids } },
    select: { id: true, ...articleReadSelect },
  });
  return filterAssociatedArticles(articles, reader, viewer, browsingLevel);
}

export const getAssociatedResourcesSimple = async (
  {
    fromId,
    type,
    browsingLevel,
    site,
    ...addons
  }: GetAssociatedResourcesInput & AssociatedModelAddons & { site: ModelFaceSite },
  reader: ArticleRegionReader,
  viewer: ArticleReader
) => {
  const associations = await dbWrite.modelAssociations.findMany({
    where: { fromModelId: fromId, type },
    orderBy: { index: 'asc' },
    select: {
      id: true,
      toModel: {
        select: {
          ...associatedResourceSelect,
          ...associatedModelVisibilitySelect,
          nsfw: true,
          sfwName: true,
          sfwCoverImageId: true,
          meta: true,
        },
      },
      toArticle: {
        select: {
          id: true,
          title: true,
          user: { select: simpleUserSelect },
          ...articleReadSelect,
        },
      },
    },
  });

  const { shown, regionDependent } = await filterAssociatedArticles(
    associations.map((x) => x.toArticle).filter(isDefined),
    reader,
    viewer,
    browsingLevel
  );
  const items = associations
    .map(({ id, toModel, toArticle }) => {
      if (toModel) return associatedModelItem(id, toModel, viewer, browsingLevel, site, addons);
      if (!toArticle || !shown.has(toArticle.id)) return null;
      const { userId, publishedAt, status, ingestion, availability, ...item } = toArticle;
      return { id, item, resourceType: 'article' as const };
    })
    .filter(isDefined);

  return { items, regionDependent };
};

function associatedModelItem<T extends AssociatedModelVisibility & ModelFaceRow>(
  id: number,
  model: T,
  viewer: ArticleReader,
  browsingLevel: number,
  site: ModelFaceSite,
  addons: AssociatedModelAddons
) {
  if (!canListAssociatedModel(model, viewer, browsingLevel, addons)) return null;
  const face = servedModelFace(model, site, {
    kind: 'viewer',
    showSfwFace: showsSfwFace(browsingLevel),
  });
  const {
    userId,
    status,
    availability,
    mode,
    poi,
    minor,
    tagsOnModels,
    nsfw,
    sfwName,
    sfwCoverImageId,
    meta,
    ...item
  } = model;
  const { name } = servedModelText(model, face);
  return { id, item: { ...item, name }, resourceType: 'model' as const };
}

export const setAssociatedResources = async (
  {
    fromId,
    type,
    associations,
    reciprocal,
    browsingLevel,
    ...addons
  }: SetAssociatedResourcesInput & AssociatedModelAddons,
  user: SessionUser | undefined,
  reader: ArticleRegionReader,
  viewer: ArticleReader
) => {
  const fromModel = await dbWrite.model.findUnique({
    where: { id: fromId },
    select: {
      userId: true,
      associations: {
        where: { type },
        select: {
          id: true,
          toModelId: true,
          toModel: { select: associatedModelVisibilitySelect },
          toArticle: { select: { id: true, ...articleReadSelect } },
        },
        orderBy: { index: 'asc' },
      },
    },
  });

  if (!fromModel) throw throwNotFoundError();
  // only allow moderators or model owners to add/remove associated models
  if (!reader.viewer.isModerator && fromModel.userId !== user?.id) throw throwAuthorizationError();

  // The editor never lists a link the caller cannot see (an article or a model withheld from
  // them), so its absence from the payload is not a removal.
  const { shown } = await filterAssociatedArticles(
    fromModel.associations.map((x) => x.toArticle).filter(isDefined),
    reader,
    viewer,
    browsingLevel
  );
  const existingAssociations = fromModel.associations
    .filter((x) => !x.toArticle || shown.has(x.toArticle.id))
    .filter((x) => !x.toModel || canListAssociatedModel(x.toModel, viewer, browsingLevel, addons))
    .map((x) => x.id);
  const ownIds = new Set(fromModel.associations.map((x) => x.id));
  const existingModelTargets = new Set(
    fromModel.associations.map((x) => x.toModelId).filter(isDefined)
  );
  // Only a model the editor could list may be newly linked.
  const newModelTargets = [
    ...new Set(
      associations
        .filter((x) => x.resourceType === 'model' && !existingModelTargets.has(x.resourceId))
        .map((x) => x.resourceId)
    ),
  ];
  if (newModelTargets.length) {
    // primary: a check guarding this write
    const targets = await dbWrite.model.findMany({
      where: { id: { in: newModelTargets } },
      select: associatedModelVisibilitySelect,
    });
    const linkable = new Set(
      targets
        .filter((x) => canListAssociatedModel(x, viewer, browsingLevel, addons))
        .map((x) => x.id)
    );
    if (newModelTargets.some((id) => !linkable.has(id))) throw throwNotFoundError();
  }
  const associationsToRemove = existingAssociations.filter(
    (existingToId) => !associations.find((item) => item.id === existingToId)
  );

  const result = await dbWrite.$transaction([
    // remove associated resources not included in payload
    dbWrite.modelAssociations.deleteMany({
      where: {
        fromModelId: fromId,
        type,
        id: { in: associationsToRemove },
      },
    }),
    // add or update associated models
    ...associations.map((association, index) => {
      const data =
        association.resourceType === 'model'
          ? { fromModelId: fromId, toModelId: association.resourceId, type }
          : { fromModelId: fromId, toArticleId: association.resourceId, type };

      // An id this model does not hold, foreign or stale, is a new row for this model.
      const id = association.id !== undefined && ownIds.has(association.id) ? association.id : -1;
      return dbWrite.modelAssociations.upsert({
        where: { id },
        update: { index },
        create: { ...data, associatedById: user?.id, index },
      });
    }),
  ]);

  const reciprocalRequested = new Set(reciprocal ?? []);
  const reciprocalResult = reciprocalRequested.size
    ? await addReciprocalAssociations({
        fromId,
        ownerId: fromModel.userId,
        type,
        // Only resources added during this edit, never the ones already on the list. An
        // association the model already held is one the creator linked at some earlier point
        // and chose not to link back then; a later save of an unrelated change must not
        // retroactively reach into those models.
        //
        // This is the whole enforcement of that rule, and it deliberately asks the database
        // which models are already linked rather than trusting the payload's association ids.
        // Those ids are absent for a row the client believes is new, and the client is wrong
        // about that more often than it looks: it writes its own id-less array into the query
        // cache after a save, so a second save in the same page session presents every row as
        // new. Comparing model ids is immune to that, and to a caller omitting an id on purpose.
        // The shared derivation decides what is eligible; the request only narrows it. A caller
        // naming a model that was already on the list, or one it does not own, gets nothing.
        targetIds: selectNewlyAddedModelIds(associations, existingModelTargets).filter((id) =>
          reciprocalRequested.has(id)
        ),
        actorId: user?.id,
      })
    : { linked: 0, skipped: [] };

  return { associations: result, reciprocal: reciprocalResult };
};

/**
 * Writes the "link both ways" back-links: adds `fromId` to the suggested-resource list of
 * every target that `ownerId` also owns. Targets owned by anyone else are skipped, not
 * rejected, so a mixed selection still saves its forward links.
 *
 * This is the only path that writes an association whose `fromModelId` is a model the
 * request did not name, so ownership is re-derived here from the database rather than
 * trusted from the caller.
 */
const addReciprocalAssociations = async ({
  fromId,
  ownerId,
  type,
  targetIds,
  actorId,
}: {
  fromId: number;
  ownerId: number;
  type: AssociationType;
  targetIds: number[];
  actorId?: number;
}) => {
  const ids = [...new Set(targetIds)].filter((id) => id !== fromId);
  if (!ids.length) return { linked: 0, skipped: [] };

  // Both reads go to the writer. Ownership decides whether a row may be written into a model
  // the request never named, and a replica within its lag window can report the previous owner
  // of a model that just changed hands. The same lag would hide a back-link committed moments
  // earlier, which is what stops a second save duplicating it.
  const [targets, existing] = await Promise.all([
    dbWrite.model.findMany({ where: { id: { in: ids } }, select: { id: true, userId: true } }),
    dbWrite.modelAssociations.findMany({
      where: { fromModelId: { in: ids }, type },
      select: { fromModelId: true, toModelId: true },
    }),
  ]);

  const existingCounts = new Map<number, number>();
  const alreadyLinked = new Set<number>();
  for (const association of existing) {
    existingCounts.set(
      association.fromModelId,
      (existingCounts.get(association.fromModelId) ?? 0) + 1
    );
    if (association.toModelId === fromId) alreadyLinked.add(association.fromModelId);
  }

  const { create, skipped } = planReciprocalAssociations({
    sourceModelId: fromId,
    ownerId,
    candidates: targets.map((target) => ({ modelId: target.id, ownerId: target.userId })),
    existingCounts,
    alreadyLinked,
    limit: constants.modelAssociations.limit,
  });

  if (create.length) {
    await dbWrite.modelAssociations.createMany({
      data: create.map((row) => ({ ...row, type, associatedById: actorId })),
      skipDuplicates: true,
    });
  }

  return { linked: create.length, skipped };
};
// #endregion

const gallerySettingsKey = (id: number) => `${REDIS_KEYS.MODEL.GALLERY_SETTINGS}:${id}` as const;

type CachedGallerySettings = Awaited<ReturnType<typeof getGalleryHiddenPreferences>> & {
  creatorHiddenUserIds?: number[];
  sfwHeld?: boolean;
};

/** A cached gallery settings entry: the settings, null for none, undefined when it must be rebuilt. */
function parseCachedGallerySettings(raw: string | null | undefined) {
  if (!raw) return undefined;
  // A build before the hold cached a bare null.
  const cached = fromJson<CachedGallerySettings | { none: true }>(raw) as
    | CachedGallerySettings
    | { none: true }
    | null;
  // Rebuilt when built before the SFW hold: those lack `sfwHeld`, and their null cannot tell an
  // unflagged model with no settings from a flagged one.
  if (cached && 'none' in cached) return null;
  if (cached?.sfwHeld !== undefined) return cached;
  return undefined;
}

export const getGallerySettingsByModelId = async ({ id }: GetByIdInput) => {
  const cacheKey = gallerySettingsKey(id);

  const cached = parseCachedGallerySettings(await redis.get(cacheKey));
  if (cached !== undefined) return cached;

  // primary: this entry decides the hold for a week; a replica behind a flag write would cache the
  // model unheld after the write's bust.
  const model = await dbWrite.model.findFirst({
    where: { id },
    select: { id: true, userId: true, gallerySettings: true, minor: true, sfwOnly: true },
  });
  if (!model) return null;

  const sfwHeld = model.minor || model.sfwOnly;
  let settings = null;
  if (model.gallerySettings || sfwHeld) {
    const stored = (model.gallerySettings ?? {}) as ModelGallerySettingsSchema;
    const [preferences, creatorHiddenUserIds] = await Promise.all([
      getGalleryHiddenPreferences({
        settings: sfwHeld ? { ...stored, level: heldGalleryLevel(stored.level, model) } : stored,
      }),
      getCreatorGalleryHiddenUserIds(model.userId, { fresh: true }),
    ]);
    settings = { ...preferences, creatorHiddenUserIds, sfwHeld };
  }
  // A build without the hold serves this marker as settings, so it carries their empty lists.
  const none = { none: true, hiddenTags: [], hiddenUsers: [], hiddenImages: {}, pinnedPosts: {} };
  await redis.set(cacheKey, toJson(settings ?? none), { EX: CacheTTL.week });

  return settings;
};

function createVersionModelCache() {
  return createCachedObject<{ id: number; modelId: number }>({
    key: `${REDIS_KEYS.MODEL.GALLERY_SETTINGS}:version-model`,
    idKey: 'id',
    ttl: CacheTTL.week,
    // A version id not yet created, or not yet on the replica, would otherwise be cached as
    // modelless and leave the version uncapped once it exists.
    cacheNotFound: false,
    // A bust takes effect at once rather than after a stale window: it follows a version moving model.
    staleWhileRevalidate: false,
    lookupFn: async (ids) => {
      const versions = await dbRead.modelVersion.findMany({
        where: { id: { in: ids } },
        select: { id: true, modelId: true },
      });
      const missing = missingIds(ids, versions);
      let late: typeof versions = [];
      if (missing.length)
        // primary: a version not yet on the replica would leave its model unheld for this request
        late = await dbWrite.modelVersion.findMany({
          where: { id: { in: missing } },
          select: { id: true, modelId: true },
        });
      return Object.fromEntries([...versions, ...late].map((version) => [version.id, version]));
    },
  });
}

function missingIds(ids: number[], found: { id: number }[]) {
  const foundIds = new Set(found.map(({ id }) => id));
  return ids.filter((id) => !foundIds.has(id));
}
let versionModelCacheInstance: ReturnType<typeof createVersionModelCache> | undefined;
const versionModelCache = () => (versionModelCacheInstance ??= createVersionModelCache());

/** The post-version cache's lookup: each post's model version id, from the replica or, for a post
 * not on it yet, the primary. */
export async function lookupPostModelVersions(ids: number[]) {
  const posts = (await isFlipt(FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_7))
    ? await readPostModelVersionIdsViaKysely((await loadKyselyDb()).kyselyRead, ids)
    : await readPostModelVersionIdsViaPrisma(dbRead, ids);
  const missing = missingIds(ids, posts);
  // primary: a post not yet on the replica would leave its model unheld for this request
  const late = missing.length ? await readPostModelVersionIdsViaPrisma(dbWrite, missing) : [];
  return Object.fromEntries([...posts, ...late].map((post) => [post.id, post]));
}

function createPostVersionCache() {
  return createCachedObject<{ id: number; modelVersionId: number | null }>({
    key: `${REDIS_KEYS.MODEL.GALLERY_SETTINGS}:post-version`,
    idKey: 'id',
    // Short: merging versions re-points their posts.
    ttl: CacheTTL.hour,
    // As for versions: a post not yet on the replica must not be remembered as missing.
    cacheNotFound: false,
    staleWhileRevalidate: false,
    lookupFn: lookupPostModelVersions,
  });
}
let postVersionCacheInstance: ReturnType<typeof createPostVersionCache> | undefined;
const postVersionCache = () => (postVersionCacheInstance ??= createPostVersionCache());
/**
 * Busts again after a delay: a lookup on a lagging replica between the write and the first bust
 * would otherwise cache the old mapping for the whole TTL.
 */
async function bustTwice(bust: () => Promise<void>) {
  await bust();
  setTimeout(() => bust().catch(() => null), 5_000).unref?.();
}

/** For posts re-pointed to another version. */
export async function bustPostVersionCache(postIds: number[]) {
  if (postIds.length) await bustTwice(() => postVersionCache().bust(postIds));
}

type ImageModelSelector = {
  modelId?: number | null;
  modelIds?: number[];
  modelVersionId?: number | null;
  modelVersionIds?: number[];
  reviewId?: number | null;
  postId?: number | null;
  postIds?: number[] | null;
};

/**
 * The models a request selects images by: those it names, and those of the versions, review and
 * posts it names, which pick the images ahead of `modelId`. Null when a single named version,
 * review or post cannot be found: one not yet on the replica can still be found by the image
 * query, so nothing may be served. Lists (a hub's versions, a page of posts) are not held to that,
 * so one deleted entry does not empty them; what is gone serves no images anyway.
 */
async function resolveImageModelIds({
  modelId,
  modelIds: namedModelIds = [],
  modelVersionId,
  modelVersionIds = [],
  reviewId,
  postId,
  postIds = [],
}: ImageModelSelector) {
  const requiredVersionIds = new Set<number>();
  if (modelVersionId) requiredVersionIds.add(modelVersionId);
  if (reviewId) {
    const review = await dbRead.resourceReview.findUnique({
      where: { id: reviewId },
      select: { modelVersionId: true },
    });
    if (!review) return null;
    requiredVersionIds.add(review.modelVersionId);
  }
  const listedVersionIds = new Set(modelVersionIds);
  if (postId || postIds?.length) {
    const ids = new Set(postIds);
    if (postId) ids.add(postId);
    const posts = await postVersionCache().fetch([...ids]);
    if (postId && !posts[postId]) return null;
    // A post's version is not required: the replica gets the version before its posts, so a version
    // missing behind a post it has is one deleted since, which leaves the post on no model.
    for (const id of ids) {
      const versionId = posts[id]?.modelVersionId;
      if (versionId) listedVersionIds.add(versionId);
    }
  }
  const versionIds = new Set([...listedVersionIds, ...requiredVersionIds]);

  const modelIds = new Set(namedModelIds);
  if (modelId) modelIds.add(modelId);
  if (versionIds.size) {
    const versions = await versionModelCache().fetch([...versionIds]);
    for (const id of requiredVersionIds) if (!versions[id]) return null;
    for (const version of Object.values(versions)) modelIds.add(version.modelId);
  }
  return modelIds;
}

/**
 * The level a request's images may be served at when it selects them by a minor or SFW-only
 * model: the intersection of each such model's held gallery level, or undefined when none is held.
 * 0 (nothing) when a model it names through a single selector cannot be resolved.
 */
export async function getHeldGalleryLevel(selector: ImageModelSelector) {
  const modelIds = await resolveImageModelIds(selector);
  if (!modelIds) return 0;

  const levels = await getShowcaseHeldLevels([...modelIds].map((modelId) => ({ modelId })));
  return levels.size ? intersectLevels(levels.values()) : undefined;
}

/**
 * Whether a request's images come from a taken-down or owner-only model the viewer does not own,
 * resolved as for the gallery hold, so a version, review or post selects them too. A post's author
 * still sees its images on another's owner-only model (`canViewPostOnModel`); the model's own gallery
 * stays its owner's. Withheld when a single selector cannot be resolved. Moderators are the caller's
 * to exempt.
 */
export async function isModelGalleryWithheld(selector: ImageModelSelector, viewerId?: number) {
  const modelIds = await resolveImageModelIds(selector);
  if (!modelIds) return true;
  if (!(await anyModelWithheld(modelIds, viewerId))) return false;
  const postIds = uniq([...(selector.postIds ?? []), selector.postId]).filter(isDefined);
  if (!viewerId || !postIds.length) return true;
  const galleryIds = await resolveImageModelIds({ ...selector, postId: null, postIds: null });
  if (!galleryIds || (await anyModelWithheld(galleryIds, viewerId))) return true;
  return (await getWithheldPostIds(postIds, viewerId)).size > 0;
}

/**
 * `isModelGalleryWithheld` for a request that may list posts, dropping a listed post withheld from
 * the viewer (`getWithheldPostIds`) instead of withholding the whole request. Null when nothing may
 * be served: the request is withheld, or so is every post it lists. Otherwise the `postIds` to serve
 * it with, the list unchanged when nothing is dropped. Moderators are the caller's to exempt.
 */
export async function getGalleryPostIds(selector: ImageModelSelector, viewerId?: number) {
  const listed = uniq(selector.postIds ?? []);
  if (!listed.length)
    return (await isModelGalleryWithheld(selector, viewerId))
      ? null
      : { postIds: selector.postIds };
  if (await isModelGalleryWithheld({ ...selector, postIds: null }, viewerId)) return null;
  // A listed post not found yet could be on any model: only the post read below can clear it.
  const listedPosts = await postVersionCache().fetch(listed);
  if (listed.every((id) => listedPosts[id])) {
    const listedModelIds = await resolveImageModelIds({ postIds: listed });
    if (listedModelIds && !(await anyModelWithheld(listedModelIds, viewerId)))
      return { postIds: selector.postIds };
  }
  const withheld = await getWithheldPostIds(listed, viewerId);
  const postIds = listed.filter((id) => !withheld.has(id));
  return postIds.length ? { postIds } : null;
}

/**
 * Of the named posts, those whose images are withheld from the viewer: on a taken-down model they do
 * not own, or on an owner-only model they neither own nor wrote the post for (`canViewPostOnModel`).
 * A post the replica does not have yet cannot show its author, so it is withheld too.
 */
async function getWithheldPostIds(postIds: number[], viewerId?: number) {
  const posts = await dbRead.post.findMany({
    where: { id: { in: postIds } },
    select: {
      id: true,
      userId: true,
      modelVersion: { select: { model: { select: { userId: true, mode: true, poi: true } } } },
    },
  });
  const withheld = new Set(postIds);
  for (const { id, userId, modelVersion } of posts) {
    const model = modelVersion?.model;
    if (
      !model ||
      (!isTakenDownFrom(model, viewerId) && canViewPostOnModel(model, userId, { id: viewerId }))
    )
      withheld.delete(id);
  }
  return withheld;
}

async function anyModelWithheld(modelIds: Set<number>, viewerId?: number) {
  if (!modelIds.size) return false;
  const models = await dbRead.model.findMany({
    where: { id: { in: [...modelIds] } },
    select: { userId: true, mode: true, poi: true },
  });
  return models.some(
    (model) =>
      isTakenDownFrom(model, viewerId) ||
      !canViewPoiModel(model.poi, model.userId, { id: viewerId })
  );
}

const isTakenDownFrom = (
  model: { userId: number; mode: ModelModifier | null },
  viewerId?: number
) => isModelWithheld(model) && model.userId !== viewerId;

/**
 * Of the named versions, those whose model is taken down and not owned by the viewer. A version
 * not found serves no images, so it is not returned. Moderators are the caller's to exempt.
 */
export async function getWithheldVersionIds(modelVersionIds: number[], viewerId?: number) {
  const withheld = new Set<number>();
  if (!modelVersionIds.length) return withheld;
  const versions = await versionModelCache().fetch(uniq(modelVersionIds));
  const modelIds = uniq(Object.values(versions).map((version) => version.modelId));
  if (!modelIds.length) return withheld;
  const models = await dbRead.model.findMany({
    where: { id: { in: modelIds } },
    select: { id: true, userId: true, mode: true },
  });
  const withheldModelIds = new Set(
    models.filter((m) => isTakenDownFrom(m, viewerId)).map((m) => m.id)
  );
  for (const id of modelVersionIds)
    if (versions[id] && withheldModelIds.has(versions[id].modelId)) withheld.add(id);
  return withheld;
}

/**
 * The model of each named version. `modelOf` maps versions whose model the caller already has; the
 * rest are looked up. A version not found is absent.
 */
export async function getModelIdsOfVersions(
  modelVersionIds: number[],
  modelOf: ReadonlyMap<number, number> = new Map()
) {
  const models = new Map<number, number>();
  const unknown: number[] = [];
  for (const id of uniq(modelVersionIds)) {
    const modelId = modelOf.get(id);
    if (modelId === undefined) unknown.push(id);
    else models.set(id, modelId);
  }
  if (unknown.length) {
    const versions = await versionModelCache().fetch(unknown);
    for (const version of Object.values(versions)) models.set(version.id, version.modelId);
  }
  return models;
}

/** Of the named versions, those whose model is deleted (`modelOf` as in `getModelIdsOfVersions`). */
export async function getDeletedModelVersionIds(
  modelVersionIds: number[],
  modelOf: ReadonlyMap<number, number> = new Map()
) {
  const deleted = new Set<number>();
  if (!modelVersionIds.length) return deleted;
  const models = await getModelIdsOfVersions(modelVersionIds, modelOf);
  const modelIds = uniq([...models.values()]);
  if (!modelIds.length) return deleted;
  const deletedModels = await dbRead.model.findMany({
    where: { id: { in: modelIds }, status: ModelStatus.Deleted },
    select: { id: true },
  });
  const deletedModelIds = new Set(deletedModels.map((model) => model.id));
  for (const id of modelVersionIds) {
    const modelId = models.get(id);
    if (modelId !== undefined && deletedModelIds.has(modelId)) deleted.add(id);
  }
  return deleted;
}

/**
 * For each post on a minor or SFW-only model, the level its images may be served at and the model's
 * owner, who sees them whole. A post on no held model, or not found, is absent.
 */
export async function getHeldLevelsByPost(
  postIds: number[],
  { withOwners = true }: { withOwners?: boolean } = {}
) {
  const held = new Map<number, { level: number; ownerId?: number }>();
  const ids = uniq(postIds);
  if (!ids.length) return held;
  const posts = await postVersionCache().fetch(ids);
  const versionIds = uniq(Object.values(posts).map((post) => post.modelVersionId)).filter(
    isDefined
  );
  if (!versionIds.length) return held;
  const versions = await versionModelCache().fetch(versionIds);

  const levels = await getShowcaseHeldLevels(
    Object.values(versions).map((version) => ({ modelId: version.modelId }))
  );
  if (!levels.size) return held;
  // Readers that exempt no one skip the owner read.
  const owners = withOwners
    ? await dbRead.model.findMany({
        where: { id: { in: [...levels.keys()] } },
        select: { id: true, userId: true },
      })
    : [];
  const ownerOf = new Map(owners.map((model) => [model.id, model.userId]));

  for (const id of ids) {
    const versionId = posts[id]?.modelVersionId;
    const modelId = versionId ? versions[versionId]?.modelId : undefined;
    const level = modelId ? levels.get(modelId) : undefined;
    if (modelId && level !== undefined) held.set(id, { level, ownerId: ownerOf.get(modelId) });
  }
  return held;
}

/** Who sees a held model's showcase whole: its owner or a moderator, on a session or full-access key. */
export type HeldGalleryViewer = { id: number; isModerator: boolean };

/**
 * The viewer a tRPC read exempts from the showcase hold. An app or scoped key acting for a user is
 * held like anyone else. Read it before any await: a request's other calls share `ctx`.
 */
export function heldGalleryViewer(
  ctx: Parameters<typeof isSessionOrFullUserKey>[0] & {
    user?: { id: number; isModerator?: boolean | null } | null;
  }
): HeldGalleryViewer | undefined {
  if (!ctx.user || !isSessionOrFullUserKey(ctx)) return undefined;
  return { id: ctx.user.id, isModerator: !!ctx.user.isModerator };
}

/**
 * For each minor or SFW-only model, the level its showcase images may be served at. Flags, where
 * the caller read the row, decide on their own: a flagged row is held even when its cached gallery
 * settings say otherwise, and an unflagged row is not read. A model whose settings cannot be read
 * is held at SFW for this request.
 */
export async function getShowcaseHeldLevels(
  models: { modelId: number; minor?: boolean; sfwOnly?: boolean }[]
) {
  const flagsOf = new Map<number, { minor: boolean; sfwOnly: boolean }>();
  for (const { modelId, minor, sfwOnly } of models)
    if (minor !== undefined && sfwOnly !== undefined) flagsOf.set(modelId, { minor, sfwOnly });

  const levels = new Map<number, number>();
  const ids = uniq(models.map((m) => m.modelId)).filter((id) => {
    const flags = flagsOf.get(id);
    return !flags || flags.minor || flags.sfwOnly;
  });
  // One read for the whole page; a miss, or a failed read, is built one model at a time below.
  const cached = new Map<number, CachedGallerySettings | null>();
  if (ids.length) {
    try {
      const raws = await redis.mGet(ids.map(gallerySettingsKey));
      ids.forEach((id, i) => {
        const settings = parseCachedGallerySettings(raws[i]);
        if (settings !== undefined) cached.set(id, settings);
      });
    } catch {
      // Each model is then read on its own, and held at SFW if that fails too.
    }
  }
  await limitConcurrency(
    ids.map((id) => async () => {
      const flags = flagsOf.get(id);
      try {
        const gallery = cached.has(id) ? cached.get(id) : await getGallerySettingsByModelId({ id });
        if (gallery?.sfwHeld) levels.set(id, gallery.level);
        else if (flags) levels.set(id, heldGalleryLevel(undefined, flags));
      } catch (error) {
        levels.set(id, sfwBrowsingLevelsFlag);
        logToAxiom({
          type: 'warning',
          name: 'showcase-hold-settings-read',
          message: 'gallery settings unreadable; showcase served at SFW for this request',
          modelId: id,
          error: safeError(error),
        });
      }
    }),
    5
  );
  return levels;
}

/** The images a held level allows; all of them when the level is undefined. */
export function withinHeldLevel<T extends { nsfwLevel: number }>(images: T[], level?: number) {
  return level === undefined
    ? images
    : images.filter((image) => passesHold(level, image.nsfwLevel));
}

/** The versions an image is attributed to: the version it was posted to, and its resources. */
export type ImageAttribution = {
  postedTo?: number;
  /** Resources detected from the generation data. */
  auto: number[];
  /** Resources the uploader added by hand. */
  manual: number[];
};

/**
 * The level an image may be served at given the held versions it is attributed to: the intersection
 * of their held levels, or undefined when it carries none. Every attribution counts, whatever the
 * viewer's resource filters say: those choose what collects an image, not which hold applies to it.
 */
export function heldLevelOf(
  attribution: ImageAttribution,
  heldLevels: ReadonlyMap<number, number>
) {
  const versionIds = [attribution.postedTo, ...attribution.auto, ...attribution.manual];
  const held = versionIds.flatMap((versionId) => {
    const level = versionId === undefined ? undefined : heldLevels.get(versionId);
    return level === undefined ? [] : [level];
  });
  return held.length ? intersectLevels(held) : undefined;
}

/**
 * How each image is attributed to the named versions: posted to one, or carrying one as a detected
 * or hand-added resource. Images attributed to none of them are absent.
 */
async function getImageAttributions(
  images: { id: number; postId?: number | null }[],
  versionIds: number[]
) {
  const attributions = new Map<number, ImageAttribution>();
  const of = (imageId: number) => {
    let attribution = attributions.get(imageId);
    if (!attribution) attributions.set(imageId, (attribution = { auto: [], manual: [] }));
    return attribution;
  };
  const postIds = uniq(images.map((image) => image.postId)).filter(isDefined);
  const readPosts = async () => {
    if (!postIds.length) return [];
    // primary: a post the replica has not caught up on would serve its image unheld
    return dbWrite.post.findMany({
      where: { id: { in: postIds }, modelVersionId: { in: versionIds } },
      select: { id: true, modelVersionId: true },
    });
  };
  const [resources, posts] = await Promise.all([
    // primary: a resource row the replica has not caught up on would serve its image unheld
    dbWrite.$queryRaw<{ imageId: number; modelVersionId: number; detected: boolean }[]>`
      SELECT "imageId", "modelVersionId", detected
      FROM "ImageResourceNew"
      WHERE "imageId" IN (${Prisma.join(images.map((image) => image.id))})
        AND "modelVersionId" IN (${Prisma.join(versionIds)})
    `,
    readPosts(),
  ]);
  for (const { imageId, modelVersionId, detected } of resources)
    (detected ? of(imageId).auto : of(imageId).manual).push(modelVersionId);
  const postedTo = new Map(posts.map((post) => [post.id, post.modelVersionId]));
  for (const image of images) {
    const versionId = image.postId ? postedTo.get(image.postId) : undefined;
    if (versionId) of(image.id).postedTo = versionId;
  }
  return attributions;
}

/**
 * A page of a hub's images without those above the level of a held version they are attributed to
 * (see `heldLevelOf`). `heldVersionLevels` is the hub's (`ResolvedHubSources`). When the attributions
 * cannot be read, every image is held to the intersection of all those levels instead, as if the
 * whole hub were held: the page is never served unheld. An unrated image (level 0) a held version
 * would drop still passes for its owner (`ownerId`, as `feedViewer` gives it).
 */
export async function holdHubRows<
  T extends { id: number; user: { id: number }; postId?: number | null; nsfwLevel: number }
>(rows: T[], heldVersionLevels: [number, number][], ownerId?: number): Promise<T[]> {
  if (!rows.length || !heldVersionLevels.length) return rows;
  const heldLevels = new Map(heldVersionLevels);
  const passes = (row: T, level: number | undefined) =>
    passesHold(level, row.nsfwLevel) || (row.nsfwLevel === 0 && ownsFeedRow(row.user.id, ownerId));
  try {
    const attributions = await getImageAttributions(rows, [...heldLevels.keys()]);
    return rows.filter((row) => {
      const attribution = attributions.get(row.id);
      return !attribution || passes(row, heldLevelOf(attribution, heldLevels));
    });
  } catch (error) {
    const level = intersectLevels(heldLevels.values());
    logToAxiom({
      type: 'warning',
      name: 'hub-hold-attribution-read',
      message: 'image attributions unreadable; hub page held at every held level for this request',
      error: safeError(error),
    });
    return rows.filter((row) => passes(row, level));
  }
}

/**
 * Every version of each minor or SFW-only model among `modelIds` and the models of `versionIds`, with
 * the level its images may be served at: the hold is by model, so a version the caller did not
 * resolve is held too, and so is a deleted model's (its images can still reach a hub).
 */
export async function getHeldVersionLevelsOfModels(modelIds: number[], versionIds: number[]) {
  const held = new Map<number, number>();
  const ofVersions = versionIds.length ? await getModelIdsOfVersions(versionIds) : new Map();
  const candidates = uniq([...modelIds, ...ofVersions.values()]);
  if (!candidates.length) return held;
  const levels = await getShowcaseHeldLevels(candidates.map((modelId) => ({ modelId })));
  if (!levels.size) return held;
  // primary: a version the replica has not caught up on would serve its images unheld
  const versions = await dbWrite.modelVersion.findMany({
    where: { modelId: { in: [...levels.keys()] } },
    select: { id: true, modelId: true },
  });
  for (const { id, modelId } of versions) {
    const level = levels.get(modelId);
    if (level !== undefined) held.set(id, level);
  }
  return held;
}

/**
 * Showcase images by model version, leaving out those above the gallery level of each version's
 * minor or SFW-only model (see `getShowcaseHeldLevels`). `models` maps a version to its model, with
 * the model's flags and owner where the caller read the row; a version it leaves out is resolved
 * through the version cache. A `viewer` sees the whole showcase when they moderate or own the
 * model; pass none where no one is exempt (the public API, the search index, results shared
 * between viewers). Never mutates `byVersion`: its entries can be the shared cache's.
 */
export async function holdShowcaseImages<E extends { images: { nsfwLevel: number }[] }>(
  byVersion: Record<number, E>,
  models: Map<number, { modelId: number; minor?: boolean; sfwOnly?: boolean; ownerId?: number }>,
  viewer?: HeldGalleryViewer
): Promise<Record<number, E>> {
  if (viewer?.isModerator) return byVersion;
  const modelOf = new Map(models);
  const unmapped = Object.keys(byVersion)
    .map(Number)
    .filter((id) => !modelOf.has(id));
  if (unmapped.length) {
    const versions = await versionModelCache().fetch(unmapped);
    for (const version of Object.values(versions))
      modelOf.set(version.id, { modelId: version.modelId });
  }

  const levels = await getShowcaseHeldLevels(
    [...modelOf.values()].filter((m) => !viewer || m.ownerId !== viewer.id)
  );
  const owners = new Map<number, number>();
  if (viewer) {
    const unknown = uniq(
      [...modelOf.values()]
        .filter((m) => m.ownerId === undefined && levels.has(m.modelId))
        .map((m) => m.modelId)
    );
    if (unknown.length) {
      const rows = await dbRead.model.findMany({
        where: { id: { in: unknown } },
        select: { id: true, userId: true },
      });
      for (const row of rows) owners.set(row.id, row.userId);
    }
  }

  const result: Record<number, E> = {};
  for (const [key, entry] of Object.entries(byVersion)) {
    const versionId = Number(key);
    const model = modelOf.get(versionId);
    const ownedByViewer =
      !!viewer && !!model && (model.ownerId ?? owners.get(model.modelId)) === viewer.id;
    // A version with no model to clear it serves none of its images.
    const level = !model ? 0 : ownedByViewer ? undefined : levels.get(model.modelId);
    result[versionId] =
      level === undefined ? entry : { ...entry, images: withinHeldLevel(entry.images, level) };
  }
  return result;
}

export { heldGalleryLevel };

export const getGalleryHiddenPreferences = async ({
  settings,
}: {
  settings: ModelGallerySettingsSchema;
}) => {
  const { tags, users, level, pinnedPosts = {}, hiddenImages = {}, hiddenPosts = {} } = settings;
  const hiddenTags =
    tags && tags.length
      ? await dbRead.tag.findMany({
          where: { id: { in: tags } },
          select: { id: true, name: true },
        })
      : [];

  const hiddenUsers =
    users && users.length
      ? await dbRead.user.findMany({
          where: { id: { in: users } },
          select: { id: true, username: true },
        })
      : [];

  return {
    hiddenTags,
    hiddenUsers,
    hiddenImages,
    level: level ?? allBrowsingLevelsFlag,
    pinnedPosts,
    hiddenPosts,
  };
};

export async function getCheckpointGenerationCoverage(versionIds: number[]) {
  if (versionIds.length === 0) {
    return [];
  }

  const coveredResources = await dbRead.$queryRaw<{ version_id: number }[]>`
    SELECT
      version_id
    FROM "CoveredCheckpoint"
    WHERE
      version_id IN (${Prisma.join(versionIds)});
  `;

  return coveredResources.map((x) => x.version_id);
}

export async function isModelHashBlocked(sha256Hash: string) {
  const [{ blocked }] = await dbRead.$queryRaw<{ blocked: boolean }[]>`
    SELECT
      EXISTS (
        SELECT
          1
        FROM "BlockedModelHashes"
        WHERE
          hash = ${sha256Hash}
      ) as blocked;
  `;

  return blocked;
}

export async function refreshBlockedModelHashes() {
  await dbWrite.$executeRaw`
    REFRESH MATERIALIZED VIEW CONCURRENTLY "BlockedModelHashes";
  `;
}

export async function toggleCheckpointCoverage({ id, versionId }: ToggleCheckpointCoverageInput) {
  const affectedVersionIds = await dbWrite.$queryRaw<{ version_id: number }[]>`
    SELECT
      version_id
    FROM "CoveredCheckpoint"
         JOIN "ModelVersion" mv ON mv.id = version_id
    WHERE
      mv."modelId" = ${id};
  `;

  if (versionId) {
    if (affectedVersionIds.some((x) => x.version_id === versionId)) {
      await dbWrite.$executeRaw`
          DELETE
          FROM "CoveredCheckpoint"
          WHERE
            ("model_id" = ${id} AND "version_id" = ${versionId})
          OR ("model_id" = ${id} AND "version_id" IS NULL);
        `;
      affectedVersionIds.splice(
        affectedVersionIds.findIndex((x) => x.version_id === versionId),
        1
      );
    } else {
      await dbWrite.$executeRaw`
          INSERT INTO "CoveredCheckpoint" ("model_id", "version_id")
          VALUES
            (${id}, ${versionId})
          ON CONFLICT DO NOTHING;
        `;
      affectedVersionIds.push({ version_id: versionId });
    }
  }

  return affectedVersionIds.map((x) => x.version_id);
}

export async function getModelsWithVersions({
  input,
  user,
  ignoreBrowsingAddons,
  ownerUserId,
  publicVersionsOnly,
  curate,
  includeWithheld,
  ownerView,
}: {
  input: GetAllModelsOutput & { take?: number; skip?: number };
  user?: {
    id: number;
    isModerator?: boolean;
    username?: string;
    filePreferences?: UserFilePreferences;
  };
  /** See `getModelsRaw` — by-id lookups opt out of the addon discovery gates. */
  ignoreBrowsingAddons?: boolean;
  /** See `getModelsRaw`. */
  ownerUserId?: number;
  /** See `getModelsRaw`. */
  publicVersionsOnly?: boolean;
  /** Puts each version's curated showcase in place of its default images. */
  curate?: typeof withCuratedShowcases;
  /** See `getModelsRaw`. */
  includeWithheld?: boolean;
  /** See `getModelsRaw`. */
  ownerView?: boolean;
}) {
  const { items, nextCursor } = await getModelsRaw({
    input,
    user,
    ownerView,
    include: ['details'],
    ignoreBrowsingAddons,
    ownerUserId,
    publicVersionsOnly,
    includeWithheld,
  });

  const modelVersionIds = items.flatMap(({ modelVersions }) => modelVersions.map(({ id }) => id));
  const paidAccessMap = await getPublicPaidAccessForModelVersions(modelVersionIds);
  // Let's swap to the new cache based method for now...
  curate ??= (await import('~/server/services/version-showcase.service')).withCuratedShowcases;
  const images = await holdShowcaseImages(
    await curate(
      await getImagesForModelVersionCache(modelVersionIds),
      showcaseSiteForBrowsingLevel(input.browsingLevel ?? sfwBrowsingLevelsFlag)
    ),
    new Map(
      items.flatMap((model) =>
        model.modelVersions.map(
          (version) =>
            [version.id, { modelId: model.id, minor: model.minor, sfwOnly: model.sfwOnly }] as const
        )
      )
    )
  );
  // Card images follow the viewer's browsing-settings exclusions at the request's level, also on a
  // by-id lookup, where `ignoreBrowsingAddons` only stops them deciding which models are found. The
  // minor rule goes by each image's own level, as on /api/v1/model-versions.
  const showsCardImage = await getShowcaseImageFilterByImageLevel({
    browsingLevel: input.browsingLevel,
    viewer: { id: user?.id, username: user?.username, isModerator: user?.isModerator },
    excludedTagIds: input.excludedTagIds,
  });
  // const images = await getImagesForModelVersion({
  //   modelVersionIds,
  //   imagesPerVersion: 10,
  //   include: [],
  //   excludedTagIds: input.excludedImageTagIds,
  //   excludedIds: await getHiddenImagesForUser({ userId: user?.id }),
  //   excludedUserIds: input.excludedUserIds,
  //   currentUserId: user?.id,
  // });

  const next = await nextCoverageEnabled();
  const modelIds = items.map(({ id }) => id);
  const { vaeLinkedRows, metrics, versionMetrics, versionMetaRows } =
    await readModelsWithVersionsStats({ modelIds, modelVersionIds });
  // Get VAE version IDs from linked components
  const vaeMap = new Map<number, number>();
  for (const row of vaeLinkedRows) {
    const s = row.settings as Record<string, unknown>;
    if (s?.componentType === 'VAE' && row.sourceId) {
      vaeMap.set(row.sourceId, row.resourceId);
    }
  }
  const vaeIds = [...new Set(vaeMap.values())];
  const vaeFiles = vaeIds.length ? await getVaeFiles({ vaeIds }) : [];

  const groupedFiles = await getFilesForModelVersionCache(modelVersionIds);

  // Creator Controls metric privacy for the v1 public API. Only download + tipped
  // are exposed today (no generation count in v1 stats), so we gate what exists.
  const isMod = !!user?.isModerator;
  const viewerId = user?.id;
  const apiOwnerIds = [...new Set(items.map((m) => m.user.id))];
  // Cache-backed per-owner metric-privacy DEFAULT flags — see the feed path above;
  // avoids deserializing every owner's full `settings` blob per request.
  const apiOwnerSettingsMap = await getUserMetricPrivacyDefaultsMap(apiOwnerIds);
  const apiMembershipCandidates = new Set<number>();
  for (const it of items) {
    const ownerId = it.user.id;
    if (isMod || ownerId === user?.id) continue;
    const defHidden = getUserMetricPrivacyDefaults(apiOwnerSettingsMap.get(ownerId));
    if (anyMetricHidden(getMetaMetricPrivacy(it.metricPrivacy)) || anyMetricHidden(defHidden))
      apiMembershipCandidates.add(ownerId);
  }
  const apiMembershipMap = await getValidCreatorMembershipMap([...apiMembershipCandidates]);

  // Version-level meta isn't carried by dataForModelsCache, so fetch it to honor the
  // version-OR-model-OR-user precedence for v1 version stats (a version-only hide).
  const versionMetaMap = new Map<number, unknown>(versionMetaRows.map((v) => [v.id, v.meta]));

  function getStatsForModel(modelId: number, hidden: HiddenModelMetrics) {
    const stats = metrics.find((x) => x.modelId === modelId);
    return {
      downloadCount: hidden.downloads ? null : stats?.downloadCount ?? 0,
      thumbsUpCount: stats?.thumbsUpCount ?? 0,
      thumbsDownCount: stats?.thumbsDownCount ?? 0,
      commentCount: stats?.commentCount ?? 0,
      tippedAmountCount: hidden.buzz ? null : stats?.tippedAmountCount ?? 0,
    };
  }

  function getStatsForVersion(versionId: number, hidden: HiddenModelMetrics) {
    const stats = versionMetrics.find((x) => x.modelVersionId === versionId);
    return {
      downloadCount: hidden.downloads ? null : stats?.downloadCount ?? 0,
      thumbsUpCount: stats?.thumbsUpCount ?? 0,
      thumbsDownCount: stats?.thumbsDownCount ?? 0,
    };
  }

  return {
    items: items.map(
      ({
        modelVersions,
        rank,
        hashes,
        earlyAccessDeadline,
        status,
        locked,
        publishedAt,
        createdAt,
        lastVersionAt,
        user,
        metricPrivacy,
        ...model
      }) => {
        const isOwner = isMod || user.id === viewerId;
        const modelHidden = resolveModelHiddenMetrics({
          modelMeta: metricPrivacy,
          userSettings: apiOwnerSettingsMap.get(user.id),
          isOwnerOrModerator: isOwner,
          hasValidMembership: apiMembershipMap.get(user.id) ?? false,
        });
        return {
          ...model,
          user: user.username === 'civitai' ? undefined : user,
          supportsGeneration: modelVersions.some((x) => !!pickCovered(x, next)),
          modelVersions: modelVersions.map(
            ({ trainingStatus, earlyAccessTimeFrame, ...version }) => {
              const versionHidden = resolveVersionHiddenMetrics({
                versionMeta: versionMetaMap.get(version.id),
                modelMeta: metricPrivacy,
                userSettings: apiOwnerSettingsMap.get(user.id),
                isOwnerOrModerator: isOwner,
                hasValidMembership: apiMembershipMap.get(user.id) ?? false,
              });
              const stats = getStatsForVersion(version.id, versionHidden);
              const vaeVersionId = vaeMap.get(version.id);
              const vaeFile = vaeVersionId
                ? vaeFiles.filter((x) => x.modelVersionId === vaeVersionId)
                : [];
              // Build a NEW array rather than pushing onto the cached record's own. The cache
              // layer shallow-clones records and documents nested fields as read-only, and its
              // fail-open degraded path hands one shared `files` array to every concurrent
              // reader of that version — a `push` here would leak this VAE into other in-flight
              // requests (and, via the 180s origin response cache on
              // `src/pages/api/v1/models/[id].ts`, into every later reader of that model id).
              // The next statement rebuilds the list with `.map()` anyway, so nothing downstream
              // wanted the mutation.
              const files = [...(groupedFiles[version.id]?.files ?? []), ...vaeFile];

              // `earlyAccessTimeFrame` is dead — no write path has touched it since the PaidAccess
              // cutover, so the deadline has to come from PaidAccess.
              const paidAccess = paidAccessMap[version.id] ?? null;
              const earlyAccessDeadline = paidAccess?.endsAt ?? undefined;

              return {
                ...version,
                // `modelVersionId` is deliberately PRESERVED on each file. The
                // `files.push(...vaeFile)` above splices in files that live on
                // the LINKED VAE version, so "which version owns this file" is
                // not derivable from the enclosing `version.id` — and the v1
                // response shapers need it to decide whether a per-file
                // `downloadUrl` may be pinned with `fileId` (see
                // createSerializedFileDownloadUrl). Dropping it here is what let
                // a VAE file's id be paired with the host version, producing a
                // 404 on a previously-working URL. Both public consumers
                // (api/v1/models/[id], model-search.service) strip it from the
                // wire body, so the public shape is unchanged.
                files: files.map(toApiModelFile),
                earlyAccessDeadline,
                paidAccess,
                stats,
                // images: images
                //   .filter((image) => image.modelVersionId === version.id)
                //   .map(
                //     ({ modelVersionId, name, userId, sizeKB, availability, metadata, ...image }) => ({
                //       ...image,
                //     })
                //   ),
                images: (images[version.id]?.images ?? [])
                  .filter(showsCardImage)
                  .map(
                    ({
                      modelVersionId,
                      name,
                      userId,
                      sizeKB,
                      availability,
                      metadata,
                      tags,
                      ...image
                    }) => ({
                      ...image,
                    })
                  ),
              };
            }
          ),
          stats: getStatsForModel(model.id, modelHidden),
        };
      }
    ),
    nextCursor,
  };
}

export async function copyGallerySettingsToAllModelsByUser({
  settings,
  userId,
}: {
  settings: Pick<ModelGallerySettingsSchema, 'level' | 'users' | 'tags'>;
  userId: number;
}) {
  const result = await dbWrite.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { settings: true } });
    if (!user) throw throwNotFoundError(`No user with id ${userId}`);

    // Merge in Postgres, over the stored column. Writing the whole blob back from a JS
    // snapshot replaced every other settings key with its read-time value, discarding
    // anything that landed in between.
    await patchUserSettings(
      userId,
      { mergeInto: { gallerySettings: settings }, location: 'model.service:updateGallerySettings' },
      tx
    );

    // Flagged models keep the SFW level a moderator forced on them — otherwise one
    // "copy to all my models" re-opens every model the user has ever had flagged.
    await tx.$executeRaw`
      UPDATE "Model"
      SET "gallerySettings" = ${asJsonbObjectSql('"gallerySettings"')} || jsonb_build_object(
        'level', CASE WHEN minor THEN ${minorContentBrowsingLevelsFlag}
          WHEN "sfwOnly" THEN ${sfwBrowsingLevelsFlag} ELSE ${settings.level} END,
        'users', ${JSON.stringify(settings.users || [])}::jsonb,
        'tags', ${JSON.stringify(settings.tags || [])}::jsonb
                                                   )
      WHERE
        "userId" = ${userId}
    `;
  });

  // Count-cache refresh hits Redis — run after commit, off the txn budget. Same for the
  // user-settings cache, which this path never busted at all: `getUserSettings` went on
  // serving pre-copy gallery defaults for up to its 4h TTL, and the next whole-blob
  // writer then persisted that stale snapshot.
  await Promise.all([userModelCountCache.refresh(userId), bustUserSettings(userId)]);

  const models = await dbWrite.model.findMany({ where: { userId }, select: { id: true } });
  const modelIds = models.map((x) => x.id);

  await bustModelGallerySettings(modelIds);
  return result;
}

/**
 * A showcase collection must list its model. A model already in it needs the caller's write access
 * and is not re-saved: that would demand a tag the caller may not have, and would clear an existing
 * item's tag. Otherwise it is added, which a caller who may only submit for review can do too.
 */
async function addModelToShowcaseCollection({
  modelId,
  collectionId,
  userId,
  isModerator,
}: {
  modelId: number;
  collectionId: number;
  userId: number;
  isModerator?: boolean;
}) {
  const refused = () => throwBadRequestError('The model could not be added to that collection');
  // Checked before anything that depends on whether the model is already in it, so a refusal
  // looks the same either way.
  const permissions = await getUserCollectionPermissionsById({
    id: collectionId,
    userId,
    isModerator,
  });
  if (!permissions.write && !permissions.manage && !permissions.writeReview) throw refused();
  const existing = await dbWrite.collectionItem.findFirst({
    where: { collectionId, modelId },
    select: { id: true },
  });
  if (existing) {
    if (!permissions.write && !permissions.manage) throw refused();
    return;
  }
  const status = await saveItemInCollections({
    input: {
      collections: [{ collectionId }],
      modelId,
      type: 'Model',
      userId,
      isModerator,
      ownerView: false,
      // A showcase add enters a model, never an image, and entry fees are charged per image.
      impersonatedBy: null,
    },
  });
  if (status !== 'added') throw refused();
}

/**
 * After a model leaves collections, clears its showcase if it named one of them and the model is no
 * longer listed there, whether the model's owner or the collection's side removed it.
 */
export async function clearModelShowcaseAfterRemoval({
  modelId,
  collectionIds,
}: {
  modelId: number;
  collectionIds: number[];
}) {
  if (!collectionIds.length) return;
  const model = await getModel({ id: modelId, select: { id: true, meta: true } });
  const showcaseCollectionId = (model?.meta as ModelMeta | null)?.showcaseCollectionId;
  if (!showcaseCollectionId || !collectionIds.includes(showcaseCollectionId)) return;
  // primary: the removal this follows was just written.
  const stillListed = await dbWrite.collectionItem.findFirst({
    where: { collectionId: showcaseCollectionId, modelId },
    select: { id: true },
  });
  if (stillListed) return;

  await updateModelById({
    id: modelId,
    data: {},
    meta: (stored) =>
      ({
        ...stored,
        ...(stored?.showcaseCollectionId === showcaseCollectionId && {
          showcaseCollectionId: null,
        }),
      } as ModelMeta),
  });
  await dataForModelsCache.refresh(modelId);
}

export async function setModelShowcaseCollection({
  id,
  collectionId,
  userId,
  isModerator,
  modelAlreadyInCollection,
}: SetModelCollectionShowcaseInput & {
  userId: number;
  isModerator?: boolean;
  /** The caller has already written this model's item into the collection; nothing to add. */
  modelAlreadyInCollection?: boolean;
}) {
  const model = await getModel({ id, select: { id: true, userId: true, meta: true } });
  if (!model) throw throwNotFoundError(`No model with id ${id}`);
  if (model.userId !== userId && !isModerator)
    throw throwAuthorizationError('You are not allowed to set this model collection showcase');
  // Add first so a refused add leaves the showcase unchanged.
  if (collectionId != null && !modelAlreadyInCollection)
    await addModelToShowcaseCollection({ modelId: id, collectionId, userId, isModerator });

  const updated = await updateModelById({
    id,
    data: {},
    // A null collectionId clears the showcase.
    meta: (stored) => ({ ...stored, showcaseCollectionId: collectionId } as ModelMeta),
  });

  await dataForModelsCache.refresh(updated.id);

  return updated;
}

export async function migrateResourceToCollection({
  id: modelId,
  collectionName,
  isModerator,
}: MigrateResourceToCollectionInput & { isModerator?: boolean }) {
  const model = await dbRead.model.findUnique({
    where: { id: modelId },
    include: { modelVersions: true, tagsOnModels: true, licenses: true, resourceReviews: true },
  });
  if (!model) throw throwNotFoundError('Model not found');
  if (model.status !== ModelStatus.Published) throw throwBadRequestError('Model must be published');
  if (model.locked || model.mode || model.tosViolation)
    throw throwBadRequestError(
      'Model cannot be locked, archived, taken down, or have a ToS violation'
    );

  const { id, modelVersions, tagsOnModels, licenses, resourceReviews, ...modelData } = model;
  const filteredVersions = modelVersions.filter((v) => v.status === ModelStatus.Published);
  if (filteredVersions.length <= 1)
    throw throwBadRequestError('Only models with more than one published version can be migrated');

  // The civitai.com face goes with the version its cover is posted on: the rollup only counts a
  // cover posted on the model's own versions.
  const coverVersionId = model.sfwCoverImageId
    ? (
        await dbRead.image.findUnique({
          where: { id: model.sfwCoverImageId },
          select: { post: { select: { modelVersionId: true } } },
        })
      )?.post?.modelVersionId ?? null
    : null;
  const remainingVersions = filteredVersions.slice(1);
  const faceMoves = remainingVersions.some((v) => v.id === coverVersionId);
  const noFace = { sfwName: null, sfwDescription: null, sfwCoverImageId: null };
  // Each moved version's AIRs carry the old model id, which a bust after the move cannot derive.
  const oldAirs = await getOrchestratorVersionAirs(remainingVersions.map((v) => v.id));

  const { collection, modelIds, faceless, faceLossNotices } = await dbWrite.$transaction(
    async (tx) => {
      // Create the collection
      const collection = await tx.collection.create({
        data: {
          name: collectionName ?? model.name,
          userId: model.userId,
          type: 'Model',
          nsfw: model.nsfw || model.nsfwLevel >= nsfwBrowsingLevelsFlag,
          nsfwLevel: model.nsfwLevel,
          read: 'Public',
          write: 'Private',
          contributors: { create: { userId: model.userId, permissions: ['VIEW', 'ADD'] } },
          metadata: { originalModelId: model.id },
        },
      });

      // create a model for each remaining version
      const modelIds = [];
      let faceModelId: number | undefined = faceMoves ? undefined : model.id;
      for (const version of remainingVersions) {
        const newModel = await tx.model.create({
          data: {
            ...modelData,
            ...(version.id === coverVersionId ? {} : noFace),
            name: truncateModelName(`${modelData.name} - ${version.name}`),
            meta: { ...((modelData.meta as ModelMeta) ?? {}), showcaseCollectionId: collection.id },
            gallerySettings:
              modelData.gallerySettings === null ? Prisma.JsonNull : modelData.gallerySettings,
            userId: modelData.userId,
            nsfwLevel: version.nsfwLevel,
            lastVersionAt: version.publishedAt,
            modelVersions: { connect: { id: version.id } },
            licenses: { create: licenses },
          },
          select: { id: true },
        });
        await tx.$executeRaw(
          recordModelOwnershipSql({
            where: Prisma.sql`m.id = ${newModel.id}`,
            userId: modelData.userId,
            reason: 'create',
          })
        );

        modelIds.push(newModel.id);
        if (version.id === coverVersionId) faceModelId = newModel.id;
        // The copied text's images are the owner's, so they connect: no new rows.
        const copiedText = {
          description: modelData.description,
          sfwDescription: version.id === coverVersionId ? modelData.sfwDescription : null,
        };
        for (const field of ['description', 'sfwDescription'] as const)
          if (copiedText[field])
            await linkModelDescriptionInTx(tx, {
              modelId: newModel.id,
              ownerId: modelData.userId,
              field,
              text: copiedText[field]!,
              creatable: () => false,
            });

        const versionReviewIds = resourceReviews
          .filter((r) => r.modelVersionId === version.id)
          .map((r) => r.id);
        if (versionReviewIds.length > 0) {
          await tx.resourceReview.updateMany({
            where: { id: { in: versionReviewIds } },
            data: { modelId: newModel.id },
          });
        }
      }

      for (const modelId of modelIds) {
        // Add the tags to the models
        await tx.tagsOnModels.createMany({
          data: tagsOnModels.map((tag) => ({
            tagId: tag.tagId,
            modelId,
          })),
        });
      }

      // Add the models to the collection as collection items
      modelIds.push(model.id); // Include the original model
      await tx.collectionItem.createMany({
        data: modelIds.map((id) => ({
          collectionId: collection.id,
          modelId: id,
          addedById: model.userId,
        })),
      });

      // update the original model name to include the version
      await tx.model.update({
        where: { id: model.id },
        data: {
          name: truncateModelName(`${model.name} - ${filteredVersions[0].name}`),
          ...(faceMoves ? noFace : {}),
        },
      });
      if (faceMoves && model.sfwDescription)
        await linkModelDescriptionInTx(tx, {
          modelId: model.id,
          ownerId: model.userId,
          field: 'sfwDescription',
          text: '',
          creatable: () => false,
        });

      // A model left without the face is rated here if the text scan let it stand on that face.
      const { applyComFaceHeldVerdict } = await import(
        '~/server/services/text-scan/actions/model-nsfw'
      );
      const faceless = hasSfwFaceParts(model) ? modelIds.filter((id) => id !== faceModelId) : [];
      const faceLossNotices = [];
      for (const id of faceless) faceLossNotices.push(await applyComFaceHeldVerdict(tx, id));

      return { collection, modelIds, faceless, faceLossNotices };
    },
    { timeout: 60000, maxWait: 10000 }
  );
  // The owners' notices follow the level refresh, as in upsertModel.
  try {
    // The Model trigger fires on UPDATE only, so nothing queues a recompute for the new models, and
    // each was given its version's stored level. Versions first: the model level reads them.
    await updateModelVersionNsfwLevels(filteredVersions.map((v) => v.id));
    await updateModelNsfwLevels(modelIds);

    // Set the showcase collection for the original model
    await setModelShowcaseCollection({
      collectionId: collection.id,
      id: modelId,
      userId: model.userId,
      isModerator,
      modelAlreadyInCollection: true,
    });

    // Bust caches
    await Promise.all([
      dataForModelsCache.refresh(modelIds),
      bustMvCache(
        filteredVersions.map((v) => v.id),
        modelIds
      ),
      // The versions now belong to new models.
      bustTwice(() => versionModelCache().bust(filteredVersions.map((v) => v.id))),
      bustOrchestratorAirs(oldAirs),
    ]);
  } finally {
    const notices = faceLossNotices.filter((notice) => notice !== null);
    if (notices.length) await heldVerdictNotice.send(notices);
  }

  modelMetrics
    .queueUpdate(modelIds)
    .catch((error) =>
      logToAxiom({ name: 'model-metrics', type: 'error', message: error.message, modelIds })
    );

  // Update search indexes
  await collectionsSearchIndex.queueUpdate([
    { id: collection.id, action: SearchIndexUpdateQueueAction.Update },
  ]);
  await modelsSearchIndex.queueUpdate(
    modelIds.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
  );
  modelIds.forEach((id) => scanModelAndRules(id, { rules: !isModerator }));
  // Past the unchanged-text skip: a face this split took away was what let the text stand.
  await Promise.all(faceless.map((id) => rescanTextAfterFaceLoss(id)));

  return { ok: true };
}

/**
 * The featured list is one global value, the same for every caller, and it sits on hot per-call
 * paths: the mini endpoint (`/api/v1/model-versions/mini/[id]`) reads it for every resource the
 * orchestrator resolves, and generation reads it per submit. Each pod keeps the decoded list for
 * FEATURED_MODELS_MEMO_MS rather than pulling and unpacking the shared Redis entry on every read.
 *
 * 🔴 A bust must reach EVERY pod at once, not after the memo window. The busting jobs rebuild
 * downstream caches straight after the bust (the featured home block, an hour in Redis; the
 * orchestrator's re-fetch of mini, whose `isFeatured` decides the additional-resource fee), and any
 * pod can serve that rebuild. So each read first GETs FEATURED_MODELS_STAMP (a small integer) and
 * drops this pod's copy when it moved; `bustFeaturedModelsCache` refills the shared entry from the
 * origin BEFORE bumping the stamp, so a pod that sees the new stamp reads the new list, never the
 * old entry a peer's refresh lock would hand back (when the refill fails, it bumps the stamp again
 * after FEATURED_MODELS_REBUMP_MS, so that window is the lock's, as before). Without a bust, a pod serves a copy at most
 * FEATURED_MODELS_MEMO_MS old, on top of the shared entry's own CacheTTL.sm and refresh. A failed
 * stamp read keeps the copy (bounded by the same window). Only a resolved read is kept
 * (createTtlMemo), so a failure is retried on the next call.
 */
const FEATURED_MODELS_MEMO_MS = CacheTTL.xs * 1000;
const featuredModelsMemo = createTtlMemo(
  () => fetchThroughCache(REDIS_KEYS.CACHES.FEATURED_MODELS, loadFeaturedModels),
  FEATURED_MODELS_MEMO_MS,
  () => Date.now(),
  // One array is handed to every caller on the pod for the whole window.
  { freeze: true }
);
// The stamp this pod's copy belongs to. A load already running when the copy is dropped cannot
// write it back (createTtlMemo's clear generation), so a copy is never older than its stamp.
let featuredModelsMemoStamp: string | null = null;

async function readFeaturedModelsStamp(): Promise<string | null | undefined> {
  try {
    const stamp = await clusterCacheGuard.call('featured-models stamp get (cache cluster)', () =>
      redis.get(REDIS_KEYS.CACHES.FEATURED_MODELS_STAMP)
    );
    return stamp == null ? null : String(stamp);
  } catch {
    return undefined;
  }
}

export type GetFeaturedModels = AsyncReturnType<typeof getFeaturedModels>;
export async function getFeaturedModels() {
  try {
    const stamp = await readFeaturedModelsStamp();
    if (stamp !== undefined && stamp !== featuredModelsMemoStamp) {
      featuredModelsMemo.clear();
      featuredModelsMemoStamp = stamp;
    }
    return await featuredModelsMemo();
  } catch (e) {
    const error = e as Error;
    logToAxiom({
      name: 'featured-models',
      type: 'error',
      message: error.message,
      stack: error.stack,
      cause: error.cause,
    });
    return [];
  }
}

async function loadFeaturedModels() {
  // was trying to subtract 2 minutes
  const now = dayjs();

  let retries = 0;
  while (retries < 3) {
    const nowDate = now.subtract(retries, 'day').toDate();
    const data = await dbRead.featuredModelVersion.findMany({
      where: {
        validFrom: { lte: nowDate },
        validTo: { gt: nowDate },
      },
      select: {
        position: true,
        modelVersion: {
          select: {
            id: true,
            modelId: true,
            baseModel: true,
            model: { select: { type: true } },
          },
        },
      },
      orderBy: { position: 'asc' },
    });
    if (data.length === 0) {
      retries++;
    } else {
      return data.map((row) => ({
        modelId: row.modelVersion.modelId,
        modelVersionId: row.modelVersion.id,
        position: row.position,
        baseModel: row.modelVersion.baseModel,
        type: row.modelVersion.model.type,
      }));
    }
  }

  // if nothing found, get from the collection
  const query = await dbWrite.$queryRaw<
    { modelId: number; modelVersionId: number; baseModel: string; type: string }[]
  >`
        SELECT
          ci."modelId",
          mv.id AS "modelVersionId",
          mv."baseModel",
          m."type"
        FROM "CollectionItem" ci
        JOIN "Model" m ON m.id = ci."modelId"
        JOIN "ModelVersion" mv ON mv."modelId" = m.id
        WHERE
          ci."collectionId" = ${FEATURED_MODEL_COLLECTION_ID}
          AND mv.status = 'Published'
        ORDER BY ci."createdAt" desc, mv."createdAt" desc
        LIMIT 500
      `;
  return query.map((row) => ({
    modelId: row.modelId,
    modelVersionId: row.modelVersionId,
    position: 0,
    baseModel: row.baseModel,
    type: row.type as ModelType,
  }));
}

/**
 * When the bust's refill does not land, how long until the stamp moves again: past the shared
 * entry's refresh lock (fetchThroughCache's default lockTTL, 10 s), by when one reader has refreshed
 * it from the origin.
 */
export const FEATURED_MODELS_REBUMP_MS = 11_000;

export async function bustFeaturedModelsCache() {
  const key = REDIS_KEYS.CACHES.FEATURED_MODELS;
  const bumpStamp = () => redis.incrBy(REDIS_KEYS.CACHES.FEATURED_MODELS_STAMP, 1);
  // Mark the entry stale first: if the refill below fails, readers refresh it themselves, as before.
  await bustFetchThroughCache(key);
  let refilled = false;
  try {
    refilled = await setFetchThroughCache(key, await loadFeaturedModels());
  } catch (e) {
    const error = e as Error;
    logToAxiom({
      name: 'featured-models',
      type: 'error',
      message: `bust refill: ${error.message}`,
    });
  }
  try {
    // Only after the refill: a pod that sees the new stamp must read the new entry (see the memo).
    await bumpStamp();
    if (!refilled) {
      // The entry is only marked stale, so a pod that lost its refresh lock just now was handed
      // the old list and keeps it under the new stamp. Move the stamp again once a reader has
      // refreshed the entry; the caller's downstream busts wait for it.
      await new Promise((resolve) => setTimeout(resolve, FEATURED_MODELS_REBUMP_MS));
      await bumpStamp();
    }
  } finally {
    featuredModelsMemo.clear();
  }
}

// Mod-only read of a model's moderation state — surfaces why a model is
// locked / marked nsfw / hidden so mods can self-triage instead of escalating
// (automated actions such as the profanity nsfw-lock or the text-scan nsfw flag are otherwise
// invisible to them).
const textScanRowSelect = {
  status: true,
  nsfwLevel: true,
  triggeredLabels: true,
  result: true,
  updatedAt: true,
} as const;

// Once the web-search pass is active, the main pass is submitted without poi/minor, but its row
// keeps the poi/minor it last carried, and the search mode can fall back to off. So each label
// takes the newest Succeeded row that carries it, else whichever row carries it.
type TextScanRow = Parameters<typeof summarizeTextScan>[0];

function withWebSearchVerdict(
  mainRow: TextScanRow,
  searchRow: TextScanRow
): TextScanModeratorSummary | null {
  const main = summarizeTextScan(mainRow);
  const search = summarizeTextScan(searchRow);
  const base = main ?? search;
  if (!base) return null;
  const candidates = [
    ...(main && mainRow ? [{ summary: main, row: mainRow, source: 'main' as const }] : []),
    ...(search && searchRow
      ? [{ summary: search, row: searchRow, source: 'web search' as const }]
      : []),
  ].sort((a, b) => b.summary.updatedAt.getTime() - a.summary.updatedAt.getTime());
  const picks = TEXT_SCAN_WEB_SEARCH_LABELS.flatMap((label) => {
    const carrying = candidates.filter((c) => c.summary.reasons.some((r) => r.label === label));
    const picked = carrying.find((c) => c.summary.status === 'Succeeded') ?? carrying[0];
    return picked ? [{ label, ...picked }] : [];
  });
  const labelVerdicts = picks.map(
    ({ label, summary, row, source }): TextScanLabelVerdict => ({
      label,
      detected: textScanLabelDetected(row.result, label),
      reason: summary.reasons.find((r) => r.label === label)?.reason ?? '',
      source,
      status: summary.status,
      updatedAt: summary.updatedAt,
    })
  );
  const fromSearch = (label: string) =>
    (TEXT_SCAN_WEB_SEARCH_LABELS as readonly string[]).includes(label);
  return {
    ...base,
    triggeredLabels: [
      ...base.triggeredLabels.filter((label) => !fromSearch(label)),
      ...picks.filter((p) => p.summary.triggeredLabels.includes(p.label)).map((p) => p.label),
    ],
    reasons: [
      ...base.reasons.filter(({ label }) => !fromSearch(label)),
      ...labelVerdicts.map(({ label, reason }) => ({ label, reason })),
    ],
    labelVerdicts,
  };
}

export async function getModelModerationDetail({ id }: { id: number }) {
  const [model, scan, searchScan] = await Promise.all([
    dbRead.model.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        nsfw: true,
        nsfwLevel: true,
        status: true,
        availability: true,
        minor: true,
        poi: true,
        lockedProperties: true,
        deletedAt: true,
        deletedBy: true,
        meta: true,
      },
    }),
    dbRead.entityModeration.findUnique({
      where: { entityType_entityId: { entityType: 'Model', entityId: id } },
      select: textScanRowSelect,
    }),
    dbRead.entityModeration.findUnique({
      where: {
        entityType_entityId: {
          entityType: textScanEmEntityType('Model', 'active', 'web-search'),
          entityId: id,
        },
      },
      select: textScanRowSelect,
    }),
  ]);
  if (!model) throw throwNotFoundError(`No model with id ${id}`);

  const meta = (model.meta ?? {}) as ModelMeta;
  const modelRules = await loadModelRulesUnpublishDetail(meta);
  return {
    id: model.id,
    name: model.name,
    nsfw: model.nsfw,
    nsfwLevel: model.nsfwLevel,
    status: model.status,
    availability: model.availability,
    minor: model.minor,
    poi: model.poi,
    lockedProperties: model.lockedProperties ?? [],
    cannotPromote: meta.cannotPromote ?? false,
    cannotPublish: meta.cannotPublish ?? false,
    commentsLocked: meta.commentsLocked ?? false,
    deletedAt: model.deletedAt,
    deletedBy: model.deletedBy,
    profanity: meta.profanityMatches?.length
      ? {
          matches: meta.profanityMatches,
          reason: meta.profanityEvaluation?.reason ?? null,
          metrics: meta.profanityEvaluation?.metrics ?? null,
        }
      : null,
    textModeration: meta.textModeration ?? null,
    textScan: withWebSearchVerdict(scan, searchScan),
    textScanFlags: summarizeTextScanFlags(model.meta),
    unpublishedAt: meta.unpublishedAt ?? null,
    unpublishedBy: meta.unpublishedBy ?? null,
    unpublishedReason: meta.unpublishedReason ?? null,
    modelRules,
    takenDownAt: meta.takenDownAt ?? null,
    takenDownBy: meta.takenDownBy ?? null,
    needsReview: meta.needsReview ?? false,
  };
}

export const getPrivateModelCount = async ({ userId }: { userId: number }) => {
  return await dbRead.model.count({
    where: {
      userId,
      availability: Availability.Private,
      status: { not: ModelStatus.Deleted },
      deletedAt: null,
    },
  });
};

/** Both steps of the private flow publish the model, so they honor the same moderation limits as `model.publish`. */
function assertPrivateFlowPublishable({
  status,
  meta,
  isModerator,
}: {
  status: ModelStatus;
  meta: unknown;
  isModerator?: boolean;
}) {
  if (isModerator) return;
  if (constants.modPublishOnlyStatuses.includes(status))
    throw throwAuthorizationError('You are not authorized to publish this model');
  if ((meta as ModelMeta | null)?.cannotPublish)
    throw throwBadRequestError('This model cannot be published due to moderation restrictions.');
}

export const privateModelFromTraining = async ({
  modelVersionIds,
  ...input
}: PrivateModelFromTrainingInput & {
  user: SessionUser; // @luis: Against this personally, but the way createPostImage is implemented requires this.
  impersonatedBy?: number | null;
  tracker?: Tracker;
  reportListedViewer?: Omit<ReportListedViewer, 'userId'>;
}) => {
  // The .com face and covers are set from the model editor, where they are checked; a model
  // created from training starts without them.
  const {
    id,
    tagsOnModels,
    user,
    templateId,
    bountyId,
    meta,
    status,
    sfwName: _sfwName,
    sfwDescription: _sfwDescription,
    coverImageId: _coverImageId,
    sfwCoverImageId: _sfwCoverImageId,
    impersonatedBy,
    tracker,
    reportListedViewer,
    ...data
  } = input;
  const modActor = moderatorActor({ id: user.id, isModerator: user.isModerator, impersonatedBy });

  // Primary: the gates below fail fast on it; the transaction re-checks them on the locked row.
  const model = await dbWrite.model.findUnique({
    where: { id },
    select: {
      name: true,
      userId: true,
      lockedProperties: true,
      meta: true,
      status: true,
      availability: true,
      minor: true,
      poi: true,
      nsfw: true,
      description: true,
    },
  });

  if (!model) return null;

  const isOwner = model.userId === user.id || user.isModerator;
  if (!isOwner) return null;

  if (data.description != null)
    data.description = (
      await prepareModelDescriptionSave({
        modelId: id,
        ownerId: model.userId,
        userId: user.id,
        isModerator: user.isModerator,
        reportListedViewer,
        sent: { description: data.description },
        stored: { description: model.description },
      })
    ).description;

  if (data.name !== undefined && isModelNameTooLong(data.name, model.name))
    throw throwBadRequestError(MODEL_NAME_TOO_LONG_MESSAGE);

  assertPrivateFlowPublishable({
    status: model.status,
    meta: model.meta,
    isModerator: user.isModerator,
  });
  // A model a moderator took down stays down when a moderator runs this flow too: restoring it is
  // its own moderator action.
  if (constants.modPublishOnlyStatuses.includes(model.status))
    throw throwAuthorizationError('You are not authorized to publish this model');
  await assertNoFailedScanFiles({
    modelId: id,
    status: { notIn: constants.modPublishOnlyStatuses },
  });

  enforceLockedProperties({
    data,
    storedLockedProperties: locksWithScanRating(model),
    isModerator: user.isModerator,
  });

  const totalPrivateModels = await dbRead.model.count({
    where: {
      userId: input.user.id,
      availability: Availability.Private,
      status: ModelStatus.Published,
    },
  });

  const subscription = await getHighestTierSubscription(input.user.id);

  const maxPrivateModels = subscription?.tier
    ? constants.memberships.membershipDetailsAddons[
        subscription.tier as keyof typeof constants.memberships.membershipDetailsAddons
      ]?.maxPrivateModels ?? 0
    : 0;

  if (totalPrivateModels >= maxPrivateModels) {
    throw throwBadRequestError('You have reached the maximum number of private models');
  }

  // A version a moderator took down stays down, whoever runs this flow: it neither republishes it,
  // posts to it, nor resets it to a Draft its owner could publish when the flow fails. Restoring one
  // is its own moderator action.
  const keepDowned = { status: { notIn: constants.modPublishOnlyStatuses } };
  const isPublishable = (v: { status: ModelStatus }) =>
    !constants.modPublishOnlyStatuses.includes(v.status);
  // Set when the flow is refused before it wrote anything (a take-down first, or a gate on the locked
  // row), so there is nothing to roll back.
  let takenDown = false;
  // The flags as the locked row had them, for the side effects of the sfwOnly this flow forces on.
  let flagsBefore: Parameters<typeof applyModelFlagSideEffects>[0]['before'] | undefined;
  let textBefore: Pick<NonNullable<LockedModelRow>, 'userId' | 'name' | 'description'> | undefined;

  try {
    // One transaction: the model row stays locked until its versions are written, so a model
    // take-down waits, and its own cascade then takes these versions down with it.
    const result = await dbWrite.$transaction(
      async (tx) => {
        // The meta below is built from the row as it is now: a wipe, a moderator or a scan may have
        // written it since the read above. Refused before any write, so nothing is rolled back.
        const locked = await lockModelRow(tx, id);
        try {
          if (!locked) throw throwNotFoundError(`No model with id ${id}`);
          assertPrivateFlowPublishable({ ...locked, isModerator: user.isModerator });
          // Against this locked row as well as the read above: a lock or scan rating set since wins.
          enforceLockedProperties({
            data,
            storedLockedProperties: locksWithScanRating(locked),
            isModerator: user.isModerator,
          });
          assertAllowedContentFlags(locked, { ...data, sfwOnly: true });
        } catch (error) {
          takenDown = true;
          throw error;
        }
        textBefore = { userId: locked.userId, name: locked.name, description: locked.description };
        flagsBefore = {
          poi: locked.poi,
          minor: locked.minor,
          sfwOnly: locked.sfwOnly,
          nsfw: locked.nsfw,
          gallerySettings: locked.gallerySettings,
        };
        const storedMeta = locked.meta;
        const moderatorChangesNsfwLock = user.isModerator && rulesOnNsfw(locked, data);
        const intentMeta = user.isModerator
          ? await intentMetaAfterModeratorUnlock(tx, id, locked, data)
          : {};
        // A private model already had its cannotPromote forced on, so only a first entry can record a moderator's ban.
        const restoreCannotPromote =
          locked.availability !== Availability.Private && storedMeta?.cannotPromote === true;
        const result = await tx.model
          .update({
            select: {
              id: true,
              name: true,
              description: true,
              nsfwLevel: true,
              poi: true,
              minor: true,
              sfwOnly: true,
              nsfw: true,
              gallerySettings: true,
              status: true,
              meta: true,
              modelVersions: {
                where: modelVersionIds
                  ? {
                      id: {
                        in: modelVersionIds,
                      },
                    }
                  : undefined,
                select: {
                  id: true,
                  status: true,
                },
              },
            },
            // Re-checked by the write itself, so a model take-down that lands after the check above wins.
            where: { id, ...keepDowned },
            data: {
              ...data,
              meta: {
                // This write replaces meta wholesale. A moderator's form never holds the hidden
                // moderation-owned keys, so they are carried under the moderator's input.
                ...(user.isModerator
                  ? pickModerationOwnedMeta(storedMeta, { includeFlowKeys: false })
                  : {}),
                ...(stripServerOwnedMeta(
                  stripModerationOwnedMeta(meta as ModelMeta, user.isModerator)
                ) ?? {}),
                ...(moderatorChangesNsfwLock
                  ? withoutSystemNsfwLock(pickServerOwnedMeta(storedMeta))
                  : pickServerOwnedMeta(storedMeta)),
                ...(user.isModerator ? {} : pickModerationOwnedMeta(storedMeta)),
                ...intentMeta,
                // Makes it so these models cannot go into auctions or be promoted
                cannotPromote: true,
                ...(restoreCannotPromote && { [RESTORE_CANNOT_PROMOTE_KEY]: true }),
              },
              availability: Availability.Private,
              // Model publishedAt stays NULL until publishPrivateModel publishes its versions;
              // dated from then.
              status: ModelStatus.Published,
              sfwOnly: true, // Private models only allow sfw generation
            },
          })
          .catch((error) => {
            if (error?.code !== 'P2025') throw error;
            takenDown = true;
            throw throwAuthorizationError('You are not authorized to publish this model');
          });

        const heldVerdict = await import('~/server/services/text-scan/actions/model-nsfw');
        if ((result.minor || result.poi) && storedMeta?.restrictedNsfwVerdict?.liftedBy)
          await heldVerdict.dropLiftedBy(tx, id, { flagged: true });
        else if (user.isModerator && (locked.minor || locked.poi) && !result.minor && !result.poi)
          await heldVerdict.holdLeadAfterFlagLift(tx, id, 'moderator');

        // In the transaction, like upsertModel's, so a moderator's edit cannot commit unlogged.
        if (modActor)
          for (const activity of [
            ...moderatorFlagActivities(
              {
                poi: false,
                minor: false,
                sfwOnly: false,
                lockedProperties: locked.lockedProperties,
              },
              { lockedProperties: data.lockedProperties }
            ),
            ...modelTextEditActivities(locked, data),
          ])
            await trackModActivity(modActor, { entityType: 'model', entityId: id, activity }, tx);

        if (result.modelVersions.length > 0) {
          const now = new Date();

          // Make this private:
          await tx.modelVersion.updateMany({
            where: { modelId: id, ...keepDowned },
            data: {
              // availability: Availability.Private, -- moved to second updateMany
              publishedAt: now,
              status: ModelStatus.Published,
            },
          });

          // Do this after the fact to avoid some triggers. Downed versions too: Private is the safe side
          // if a moderator later restores one through a path that leaves availability alone.
          await tx.modelVersion.updateMany({
            where: { modelId: id },
            data: {
              availability: Availability.Private,
            },
          });
        }
        return result;
      },
      { timeout: 10000 }
    );

    if (result.modelVersions.length > 0) {
      // Create posts:
      await Promise.all(
        result.modelVersions.filter(isPublishable).map(async (modelVersion) => {
          await createModelVersionPostFromTraining({
            modelVersionId: modelVersion.id,
            user,
          });
        })
      );
    }

    await preventReplicationLag('model', id);
    await userModelCountCache.refresh(user.id);
    await dataForModelsCache.refresh(id);
    await bustMvCache(
      result.modelVersions.map((x) => x.id),
      result.id
    );
    // The model is now SFW-only, which holds the gallery level it serves.
    await bustModelGallerySettings([id]);
    // Logged, not thrown: the model is already Private, and a throw here would send it down the revert below.
    if (flagsBefore)
      await applyModelFlagSideEffects({ before: flagsBefore, after: result }).catch((error) =>
        logToAxiom({
          name: 'private-model-from-training',
          type: 'error',
          message: 'flag side effects failed',
          modelId: id,
          error: error instanceof Error ? error.message : String(error),
        })
      );
    await applyHeldVerdictAfterOwnerSave(model, result, { isModerator: user.isModerator });

    if (textBefore && data.description != null && data.description !== textBefore.description)
      await linkAndIngestModelDescriptionImages({
        modelId: id,
        ownerId: textBefore.userId,
        editorId: user.id,
        written: { description: data.description },
        stored: { description: textBefore.description },
      });

    if (tracker && textBefore)
      tracker
        .entityChanges(
          diffEntityChanges({
            entityType: 'Model',
            entityId: id,
            ownerId: textBefore.userId,
            before: textBefore,
            after: { name: data.name, description: data.description },
            actorRole: resolveActorRole({
              actorUserId: user.id,
              ownerId: textBefore.userId,
              isModerator: user.isModerator,
            }),
          })
        )
        .catch(() => null);

    return withoutModeratorOnlyMeta(result);
  } catch (error) {
    if (takenDown) throw error;
    // Never a Draft over a take-down that landed during the flow.
    let revertWriteFailed = false;
    const reverted = await leavePrivateWithHeldVerdict(id, async (tx) => {
      try {
        return await tx.model.updateMany({
          where: { id, ...keepDowned },
          data: { status: ModelStatus.Draft, availability: Availability.Public },
        });
      } catch (writeError) {
        revertWriteFailed = true;
        throw writeError;
      }
    }).then(
      () => true,
      (revertError: Error) =>
        logToAxiom({
          name: 'private-model-from-training',
          type: 'error',
          message: revertWriteFailed
            ? 'revert write failed: the model stayed Private'
            : 'revert left the model Private: held scan verdict not applied',
          modelId: id,
          error: revertError.message,
        }).then(() => false)
    );
    // The model stayed Private, so its versions stay with it; the caller sees the flow's own error.
    if (!reverted) throw throwDbError(error);

    await dbWrite.modelVersion.updateMany({
      where: { modelId: id, ...keepDowned },
      data: {
        status: ModelStatus.Draft,
        publishedAt: null,
        // Revert availability too — the success path flips versions to Private
        // before the post creation step, so a failure there would otherwise
        // leave versions orphaned at Private with a Public parent model.
        availability: Availability.Public,
      },
    });

    throw throwDbError(error);
  }
};

export const publishPrivateModel = async (
  { modelId, publishVersions, isModerator }: PublishPrivateModelInput & { isModerator?: boolean },
  { enforceModelRules }: { enforceModelRules?: boolean } = {}
) => {
  // Primary: the stored meta decides the publish gates and the cannotPromote value restored.
  const model = await dbWrite.model.findUnique({
    where: { id: modelId },
    select: {
      id: true,
      userId: true,
      name: true,
      description: true,
      availability: true,
      status: true,
      meta: true,
      type: true,
    },
  });

  if (!model) throw throwNotFoundError('Model not found');

  assertPrivateFlowPublishable({ status: model.status, meta: model.meta, isModerator });

  const versions = await dbWrite.modelVersion.findMany({
    where: { modelId, status: ModelStatus.Published },
    select: { id: true, baseModel: true, publishedAt: true, meta: true },
  });

  if (!versions.length) {
    throw throwBadRequestError('Model has no published versions');
  }
  await assertNoFailedScanFiles({ id: { in: versions.map((v) => v.id) } });

  if (publishVersions) {
    assertBaseModelAttestations({
      versions: versions.map((version) => ({ ...version, model })),
      grandfatherPublished: false,
    });
    await assertNonCommercialVersionsUnmonetized(versions);
  }

  const versionIds = versions.map((v) => v.id);
  const now = new Date();

  // Going public requires a showcase post on each version. A privately-published
  // trained LoRA can be postless (its auto-created post may have been emptied by
  // sample-image moderation, then deleted by clean-if-empty). Without this guard
  // it would go public with no post and the nightly requirements cron would
  // immediately re-unpublish it. Block instead, directing the user to add images.
  if (publishVersions) {
    // Read from primary: this gates the write transaction below, and a user who
    // just added the showcase post then immediately publishes could otherwise
    // hit replica lag → false "missing post" → incorrect hard block.
    const versionsWithPost = await dbWrite.post.findMany({
      where: { modelVersionId: { in: versionIds }, userId: model.userId },
      select: { modelVersionId: true },
      distinct: ['modelVersionId'],
    });
    const havePost = new Set(versionsWithPost.map((p) => p.modelVersionId));
    const missingPost = versionIds.filter((id) => !havePost.has(id));
    if (missingPost.length) {
      throw throwBadRequestError(
        'Add example images before making this model public. Each version must include a showcase post.'
      );
    }
  }

  if (publishVersions && enforceModelRules) {
    const hold = await checkModelRulesLiteralHold({
      modelId,
      versionIds,
      meta: model.meta as ModelMeta | null,
    });
    if (hold && (await tryHoldModelForLiteralRules({ modelId, ...hold }))) {
      return { versionIds, held: true };
    }
  }

  const heldVerdict = await import('~/server/services/text-scan/actions/model-nsfw');
  let heldVerdictApplied = false;
  let movedPostIds: number[] = [];
  let keptDownPostIds: number[] = [];
  await dbWrite.$transaction(async (tx) => {
    // Everything above ran before this transaction, and a takedown can land in between. Re-read
    // under a lock that the writes below then hold: the model first, then its versions, the order
    // a model takedown takes them. Filtered on Published, a version taken down meanwhile drops out.
    if ((await readDownedModel(tx, modelId, 'update')) && !isModerator)
      throw throwAuthorizationError('You are not authorized to publish this model');
    // Re-read under that lock: the meta written back below must be the row as it is now, or a
    // moderator's change since the read above is overwritten.
    const current = await tx.model.findUnique({
      where: { id: modelId },
      select: { status: true, meta: true },
    });
    if (!current) throw throwNotFoundError('Model not found');
    assertPrivateFlowPublishable({ status: current.status, meta: current.meta, isModerator });
    // Back to what a moderator had set before the private cycle forced cannotPromote on.
    const { [RESTORE_CANNOT_PROMOTE_KEY]: restoreCannotPromote, ...storedMeta } = (current.meta ??
      {}) as ModelMeta & Record<string, unknown>;
    const publishedMeta = {
      ...storedMeta,
      cannotPromote: restoreCannotPromote === true,
    };
    const stillPublished = await tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM "ModelVersion"
      WHERE id IN (${Prisma.join(versionIds)}) AND status = 'Published'
      FOR NO KEY UPDATE
    `;
    if (stillPublished.length !== versionIds.length)
      throw throwAuthorizationError('You are not authorized to publish this model version');

    // Availability + demotion to null flip unconditionally; the publish
    // bump to `now` is routed through the anti-bump SQL guard below so an
    // already-public post (e.g. a Public→Private→Public flip) keeps its
    // original publishedAt. Same invariant as publishModelById:2154-2167.
    await tx.post.updateMany({
      where: {
        modelVersionId: { in: versionIds },
      },
      data: {
        publishedAt: publishVersions ? undefined : null,
        availability: Availability.Public,
      },
    });
    if (publishVersions) {
      // Write-once-on-republish: honor the prevPublishedAt stash if it
      // exists (e.g. post was previously public, unpublished via parent,
      // then the model went through a Private cycle). Strips the stash on
      // success. Mirrors the CASE pattern used by publishModelVersionById
      // and publishModelById.
      const movedPosts = await tx.$queryRaw<{ id: number; publishedAt: Date | null }[]>`
        UPDATE "Post"
        SET
          "publishedAt" = CASE
            WHEN "metadata"->>'prevPublishedAt' IS NOT NULL
            THEN ("metadata"->>'prevPublishedAt')::timestamptz
            ELSE ${now}
          END,
          "metadata" = "metadata" - 'unpublishedAt' - 'unpublishedBy' - 'prevPublishedAt' - 'unpublishedReason'
        WHERE "modelVersionId" IN (${Prisma.join(versionIds, ',')})
        AND "userId" = ${model.userId}
        AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
        RETURNING id, "publishedAt"
      `;
      ({ movedPostIds, keptDownPostIds } = splitRepublishedPosts(movedPosts));
    }

    await tx.modelVersion.updateMany({
      where: { id: { in: versionIds } },
      data: {
        availability: Availability.Public,
        status: publishVersions ? ModelStatus.Published : ModelStatus.Draft,
        // Private->Public flip: status flips unconditionally; publishedAt is
        // handled separately under the anti-bump SQL guard below so legacy
        // rows with NULL publishedAt still get a first-publish timestamp,
        // while already-public rows keep their original date. Demotion
        // writes null so a follow-up publish can transition cleanly.
        publishedAt: publishVersions ? undefined : null,
      },
    });

    await tx.model.update({
      where: {
        id: modelId,
      },
      data: {
        availability: Availability.Public,
        status: publishVersions ? ModelStatus.Published : ModelStatus.Unpublished,
        // Same rationale as the ModelVersion write above.
        publishedAt: publishVersions ? undefined : null,
        meta: publishedMeta,
      },
      select: { id: true },
    });
    heldVerdictApplied = await heldVerdict.applyHeldVerdictLeavingPrivate(tx, modelId);

    if (publishVersions) {
      // Anti-bump guard: set publishedAt = NOW() only on rows that are
      // currently NULL (never published) or scheduled in the future. Rows
      // already public keep their original publishedAt — same invariant as
      // publishModelById / publishModelVersionById.
      await tx.$executeRaw`
        UPDATE "ModelVersion"
        SET "publishedAt" = ${now}
        WHERE id IN (${Prisma.join(versionIds, ',')})
        AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
      `;
      await tx.$executeRaw`
        UPDATE "Model"
        SET "publishedAt" = ${now}
        WHERE id = ${modelId}
        AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
      `;
    }
  });
  if (heldVerdictApplied) await heldVerdict.finishHeldVerdictApply(modelId);
  syncReviewsOfMovedPosts({
    change: 'publish',
    postIds: movedPostIds,
    onReviews: (reviews) => refreshHasReceivedReviews(reviews),
  });

  const updatedImageIds = await dbRead.image.findMany({
    where: {
      post: {
        modelVersionId: { in: versionIds },
        id: { notIn: keptDownPostIds },
      },
    },
  });

  if (updatedImageIds.length > 0) {
    await imagesMetricsSearchIndex.queueUpdate(
      updatedImageIds.map((x) => ({ id: x.id, action: SearchIndexUpdateQueueAction.Update }))
    );
  }

  if (publishVersions) {
    submitModelTextModeration({
      id: model.id,
      name: model.name,
      description: model.description,
      rules: false,
    }).catch(() => null);
    // Every post on the versions, not only the owner's: all of them left Private above.
    void queueLeftPrivateForKnights({ modelVersionIds: versionIds });
    const posts = await dbWrite.post.findMany({
      where: {
        modelVersionId: { in: versionIds },
        userId: model.userId,
        id: { notIn: keptDownPostIds },
      },
      select: { id: true },
    });
    scanEntitiesInBackground(
      'Post',
      posts.map((p) => p.id)
    );
  }

  return { versionIds, held: false };
};

export const toggleCannotPromote = async ({
  id,
  isModerator,
}: GetByIdInput & {
  isModerator: boolean;
}) => {
  if (!isModerator) throw throwAuthorizationError();

  // One statement over the row as it is now: a meta read earlier and written back whole would erase
  // whatever a scan or a moderator wrote in between. A private model has cannotPromote forced on, so
  // the moderator's own decision is the restore marker (`withPrivateCannotPromote`).
  const meta = asJsonbObjectSql('m.meta');
  const key = Prisma.sql`${RESTORE_CANNOT_PROMOTE_KEY}::text`;
  const [updated] = await dbWrite.$queryRaw<
    { id: number; meta: unknown; cannotPromote: boolean }[]
  >`
    UPDATE "Model" m
    SET meta = CASE WHEN m.availability = 'Private'
      THEN (${meta} - ${key}) || jsonb_build_object('cannotPromote', true) || CASE
        WHEN ${meta}->${key} = 'true'::jsonb THEN '{}'::jsonb
        ELSE jsonb_build_object(${key}, true) END
      ELSE ${meta} || jsonb_build_object(
        'cannotPromote', NOT COALESCE(${meta}->'cannotPromote' = 'true'::jsonb, false)
      ) END
    WHERE m.id = ${id}
    RETURNING m.id, m.meta, CASE WHEN m.availability = 'Private'
      THEN m.meta ? ${key} ELSE m.meta->'cannotPromote' = 'true'::jsonb END AS "cannotPromote"
  `;
  if (!updated) throw throwNotFoundError(`No model with id ${id}`);
  const { cannotPromote } = updated;

  await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);

  if (cannotPromote) {
    await deleteBidsForModel({ modelId: id });
  }

  return {
    id: updated.id,
    meta: updated.meta as ModelMeta | null,
  };
};

export const setModelOfficial = async ({
  id,
  isOfficial,
  isModerator,
}: SetModelOfficialInput & {
  isModerator: boolean;
}) => {
  if (!isModerator) throw throwAuthorizationError();

  const model = await getModel({ id, select: { id: true } });
  if (!model) throw throwNotFoundError(`No model with id ${id}`);

  const updated = await dbWrite.model.update({
    where: { id },
    data: { isOfficial },
    select: { id: true, isOfficial: true },
  });

  await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);
  await bustFetchThroughCache(REDIS_KEYS.CACHES.OFFICIAL_MODELS);

  return updated;
};

export async function getTopWeeklyEarners(fresh = false) {
  if (fresh) await bustFetchThroughCache(REDIS_KEYS.CACHES.TOP_EARNERS);

  const results = await fetchThroughCache(
    REDIS_KEYS.CACHES.TOP_EARNERS,
    async () => {
      const auctionReset = await getLastAuctionReset();
      if (!auctionReset) return [];

      const topEarners = await clickhouse!.$query<{ modelVersionId: number; earned: number }>`
        SELECT
        modelVersionId,
        cast(SUM(amount) as int) as earned
        FROM orchestration.resourceCompensations
        WHERE date >= toStartOfDay(${auctionReset}::Date)
          AND source NOT IN (${PLATFORM_REVENUE_SOURCES_SQL})
        GROUP BY modelVersionId
        ORDER BY earned DESC
        LIMIT 100;
      `;
      const asArray = topEarners.map((x) => [x.modelVersionId, x.earned] as const);
      const json = JSON.stringify(asArray);

      const data = await dbWrite.$queryRawUnsafe<
        { modelId: number; modelVersionId: number; earnedAmount: number }[]
      >(`
        WITH input_data AS (
          SELECT
            (value->>0)::INT AS modelVersionId,
            (value->>1)::INT AS earned
          FROM jsonb_array_elements('${json}'::jsonb) AS arr(value)
        )
        SELECT
          m.id as "modelId",
          mv.id as "modelVersionId",
          i.earned as "earnedAmount"
        FROM input_data i
        JOIN "ModelVersion" mv ON mv.id = i.modelVersionId
        JOIN "Model" m ON m.id = mv."modelId"
        WHERE
          m.type = 'Checkpoint'
          AND mv.id NOT IN (SELECT id FROM "EcosystemCheckpoints")
        ORDER BY i.earned DESC
        LIMIT 100;
      `);
      return data;
    },
    { ttl: CacheTTL.day }
  );
  // TODO: fetch additional details about these models as needed, we just don't need to catch all that data...
  // If it's expensive/slow, feel free to throw it in the cache instead...

  return results;
}

export async function transferModelOwnership({
  modelIds,
  targetUserId,
  modUserId,
}: TransferModelOwnershipInput & { modUserId: number }) {
  const targetUser = await dbWrite.user.findFirst({
    where: { id: targetUserId, deletedAt: null },
    select: { id: true },
  });
  if (!targetUser) throw throwNotFoundError('Target user not found or deleted');

  const models = await dbWrite.model.findMany({
    where: { id: { in: modelIds } },
    select: { id: true, userId: true, nsfw: true },
  });
  if (models.length !== modelIds.length) {
    const found = new Set(models.map((m) => m.id));
    const missing = modelIds.filter((id) => !found.has(id));
    throw throwNotFoundError(`Models not found: ${missing.join(', ')}`);
  }

  const sourceUserIds = Array.from(new Set(models.map((m) => m.userId)));
  if (models.some((m) => m.userId === targetUserId))
    throw throwBadRequestError('One or more models already belong to the target user');

  const affectedPosts = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT p.id
    FROM "Post" p
    JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
    WHERE mv."modelId" = ANY(${modelIds}::int[])
    AND p."userId" = ANY(${sourceUserIds}::int[])
  `;
  const affectedPostIds = affectedPosts.map((p) => p.id);
  const transferImages = { modelIds, postIds: affectedPostIds, sourceUserIds };
  const affectedImageIds = await imagesMovingWith(transferImages);

  // A model becomes official by arriving at the official account — which is how every mirrored
  // model gets there, since `model.upsert` makes the caller the owner and the transfer follows.
  // Not cleared on a transfer AWAY: `isOfficial` is also set on partner-hosted models that have
  // never belonged to this account, so unsetting it here would revoke a claim it didn't grant.
  const becomesOfficial = targetUserId === constants.system.officialUserId;

  const [, ...result] = await dbWrite.$transaction([
    dbWrite.$executeRaw(recordCurrentModelOwnersSql(Prisma.sql`m.id = ANY(${modelIds}::int[])`)),
    dbWrite.model.updateMany({
      where: { id: { in: modelIds } },
      data: { userId: targetUserId, ...(becomesOfficial ? { isOfficial: true } : {}) },
    }),
    // PaidAccess.ownerId is a denormalised copy of the model owner, and it is what decides who
    // generates free from a gated version and whose scheduled sales may reprice it. Left behind, the
    // previous owner keeps both over a model they no longer hold. Joined against ModelVersion rather
    // than a pre-read id list so a version created between the read and this statement is still moved.
    //
    // ModelVersionSale.userId deliberately does NOT move: a sale is the previous owner's pricing
    // decision. getSalesFor re-checks it against the owner resolved here, so their running sale stops
    // applying to a transferred version — the version reprices to full at the transfer, and that is the
    // intended outcome, not an oversight.
    dbWrite.$executeRaw`
      UPDATE "PaidAccess" pa
      SET "ownerId" = ${targetUserId}, "updatedAt" = NOW()
      FROM "ModelVersion" mv
      WHERE pa."entityType" = 'ModelVersion'::"PaidAccessEntityType"
        AND pa."entityId" = mv.id
        AND mv."modelId" = ANY(${modelIds}::int[])
        AND pa."ownerId" <> ${targetUserId}
    `,
    // DonationGoal.userId is the other owner copy the transfer used to miss, and this one routes
    // money: a donation pays goal.userId, so a donation on a transferred model paid the previous
    // owner. The target is dual-written (legacy modelVersionId + polymorphic entityType/entityId), so
    // both spellings have to move — as two statements, not one OR, because an OR across them makes the
    // planner drive from DonationGoal and seq-scan the whole table on every transfer regardless of how
    // many models it names (measured on prod: 176ms/155k buffers as an OR, ~20ms/3k buffers split).
    // The `userId <> target` guard also makes the two disjoint, so their counts sum without
    // double-counting a dual-written row — which holds only because these run in ONE transaction, in
    // THIS order, with that guard: leg 1 writes the target, so leg 2 no longer matches the row. Move
    // either statement out of the array or reorder them and the sum silently double-counts.
    dbWrite.$executeRaw`
      UPDATE "DonationGoal" dg
      SET "userId" = ${targetUserId}
      FROM "ModelVersion" mv
      WHERE mv."modelId" = ANY(${modelIds}::int[])
        AND dg."modelVersionId" = mv.id
        AND dg."userId" <> ${targetUserId}
    `,
    dbWrite.$executeRaw`
      UPDATE "DonationGoal" dg
      SET "userId" = ${targetUserId}
      FROM "ModelVersion" mv
      WHERE mv."modelId" = ANY(${modelIds}::int[])
        AND dg."entityType" = 'ModelVersion'::"PaidAccessEntityType"
        AND dg."entityId" = mv.id
        AND dg."userId" <> ${targetUserId}
    `,
    dbWrite.modelMetric.updateMany({
      where: { modelId: { in: modelIds } },
      data: { userId: targetUserId },
    }),
    ...moveOwnerStatements(dbWrite, {
      postIds: affectedPostIds,
      imageIds: affectedImageIds,
      userId: targetUserId,
      imagesWhere: imagesMovingWithSql(transferImages),
    }),
    // DELETED, not moved: ownerId records who spent an allowance, so moving it charges the recipient
    // for a pricing they never made. Leaving it is worse — the key is the entity alone, so the row is
    // both unreleasable (owner mismatch) and un-insertable, letting the recipient re-price that version
    // forever off the books. Every other stranded slot goes inert at the month turn; a transferred
    // entity outlives it.
    dbWrite.$executeRaw`
      DELETE FROM "PricingSlot" ps
      USING "ModelVersion" mv
      WHERE ps."entityType" = 'ModelVersion'::"PaidAccessEntityType"
        AND ps."entityId" = mv.id
        AND mv."modelId" = ANY(${modelIds}::int[])
    `,
    dbWrite.$executeRaw(
      recordModelOwnershipSql({
        where: Prisma.sql`m.id = ANY(${modelIds}::int[])`,
        userId: targetUserId,
        reason: 'transfer',
        actorId: modUserId,
      })
    ),
  ]);

  const tracker = new Tracker();
  for (const m of models) {
    await tracker.modelEvent({ type: 'Transfer', modelId: m.id, nsfw: m.nsfw, userId: modUserId });
  }

  const affectedVersionIds = (
    await dbWrite.modelVersion.findMany({
      where: { modelId: { in: modelIds } },
      select: { id: true },
    })
  ).map((v) => v.id);

  // Fail-open, individually. These run AFTER the commit, so a throw here reports failure for a
  // transfer that already happened — and the retry is refused by the pre-flight guard above, leaving
  // the operator with no in-product way to finish the invalidation. A logged stale cache expires on
  // its own; nothing here can misroute money, because both payout paths read the primary fresh.
  const invalidation = (name: string, work: Promise<unknown>) =>
    work.catch((error) =>
      logToAxiom({
        type: 'error',
        name: 'model-ownership-transfer-invalidation',
        message: `${name} failed after a committed transfer`,
        error: { name, modelIds, targetUserId, error: String(error) },
      })
    );

  // Before the gallery-settings bust: its rebuild reads Model.userId to pick the owner's hidden list,
  // and a replica still showing the previous owner would cache that owner's list for a week. The
  // versions too: per-version owner checks (App Blocks `ownedModelVersions`) read through the
  // 'modelVersion' key, and a replica still showing the previous owner would answer them wrongly.
  await invalidation(
    'preventReplicationLagBatch',
    Promise.all([
      preventReplicationLagBatch('model', modelIds),
      preventReplicationLagBatch('modelVersion', affectedVersionIds),
    ])
  );

  await Promise.all([
    ...(becomesOfficial
      ? [
          invalidation(
            'bustOfficialModels',
            bustFetchThroughCache(REDIS_KEYS.CACHES.OFFICIAL_MODELS)
          ),
        ]
      : []),
    // Everything keyed off the owner. modelVersionAccessCache is the one that matters most here: it
    // holds Model.userId for a DAY, and hasEntityAccess grants "owners always have access" from it, so
    // without this the previous owner keeps reaching a gated version the UPDATE above just moved.
    // Also queues the model search-index update these transferred models need.
    invalidation('bustMvCache', bustMvCache(affectedVersionIds, modelIds)),
    // Deliberately duplicated with the queueUpdate inside bustMvCache. That one sits behind four
    // awaits that can throw, and it is the only leg here whose loss is permanent — every cache
    // self-heals on a TTL, while the Meilisearch document keeps the previous owner until something
    // else touches the model. A duplicate enqueue is free: processQueues dedupes with a Set.
    invalidation(
      'modelsSearchIndex.queueUpdate',
      modelsSearchIndex.queueUpdate(
        modelIds.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
      )
    ),
    // The gate row carries ownerId and the public donation goal carries userId, so both have to go.
    // bustMvCache busts the gate row too as of 868kwp6ne — this stays as the deliberate duplicate that
    // keeps the pair together, and a second bust of an already-busted key costs one SET.
    // Built from the previous owner's creator-wide hidden list.
    invalidation('bustModelGallerySettings', bustModelGallerySettings(modelIds)),
    invalidation('bustPaidAccessCache', bustPaidAccessCache('ModelVersion', affectedVersionIds)),
    invalidation(
      'bustPublicDonationGoals',
      modelVersionPublicDonationGoalsCache.bust(affectedVersionIds)
    ),
    affectedImageIds.length
      ? invalidation(
          'queueImageSearchIndexUpdate',
          queueImageSearchIndexUpdate({
            ids: affectedImageIds,
            action: SearchIndexUpdateQueueAction.Update,
          })
        )
      : Promise.resolve(),
  ]);

  logToAxiom({
    type: 'info',
    name: 'model-ownership-transfer',
    message: 'Mod transferred model ownership',
    error: {
      modelIds,
      targetUserId,
      sourceUserIds,
      modUserId,
      modelsUpdated: result[0].count,
      paidAccessUpdated: Number(result[1]),
      donationGoalsUpdated: Number(result[2]) + Number(result[3]),
      metricsUpdated: result[4].count,
      postsUpdated: Number(result[5]),
      imagesUpdated: Number(result[6]),
    },
  });

  await Promise.all([...sourceUserIds, targetUserId].map((id) => deleteBasicDataForUser(id)));

  return {
    modelsUpdated: result[0].count,
    paidAccessUpdated: Number(result[1]),
    donationGoalsUpdated: Number(result[2]) + Number(result[3]),
    metricsUpdated: result[4].count,
    postsUpdated: Number(result[5]),
    imagesUpdated: Number(result[6]),
  };
}

// ── Personalised Hot lead ────────────────────────────────────────────────────────────────────
// Up to PERSONAL_LEAD_K models a signed-in viewer has a stake in that have something new. Page 1 of
// the default Hot feed (model.getAll) leads with them; that procedure's Node implementation is
// deleted and the Go feed service computes its lead (apps/feed-go DESIGN.md §15.2.3; page 1 behind
// its FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1 switch). The Node caller of getPersonalLeadModelIds is
// the models landing For-You shelf (model-landing.service.ts, behind `modelsLanding`).

const PERSONAL_LEAD_K = 6;
const PERSONAL_LEAD_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const PERSONAL_LEAD_CANDIDATES_LIMIT = 5000;
const PERSONAL_LEAD_STAKE_LIMIT = 500;
const PERSONAL_LEAD_BUDGET_MS = 150;
const PERSONAL_LEAD_TTL_S = 60 * 60;
const PERSONAL_LEAD_TIMEOUT_TTL_S = 60;
const PERSONAL_LEAD_CANDIDATES_FRESH_MS = 5 * 60 * 1000;
const PERSONAL_LEAD_CANDIDATES_TTL_S = 60 * 60;
// Recency weighting, mirrored in feed-go's personal_lead_page1.go and pinned on both sides by the shared
// fixture apps/feed-go/internal/modelfeed/testdata/personal_lead_vectors.json. A like or favourite
// halves in weight every half-life; a follow older than the cap no longer feeds the creator arm.
const PERSONAL_LEAD_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
const PERSONAL_LEAD_FOLLOW_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;
// Past this, follows are dropped so the lead is still cached for PERSONAL_LEAD_TTL_S, not retried after
// PERSONAL_LEAD_TIMEOUT_TTL_S.
const PERSONAL_LEAD_FOLLOWS_BUDGET_MS = 100;
// Newest follows only: a heavy follower has far more follows than candidates, and only creators with
// a candidate matter.
const PERSONAL_LEAD_FOLLOWS_LIMIT = 1000;

export type PersonalLeadCandidate = {
  modelId: number;
  userId: number;
  hotScore: number | null;
  versionPublishedAt: Date | string | null;
  versionNsfwLevel: number;
};
export type PersonalLeadStake = {
  modelId: number;
  userId: number;
  touchedAt: Date | string | null;
  muted?: boolean;
  /** A Notify engagement: an explicit ask for new versions, so it does not decay. */
  notify?: boolean;
};
export type PersonalLeadFollow = { userId: number; followedAt: Date | string };

const toMs = (d: Date | string | null) => (d ? new Date(d).getTime() : 0);

/**
 * 0.5^(age / half-life), linear between half-lives. Only + − × ÷ and exact halvings, so it is
 * bit-identical to feed-go's leadDecay (Math.pow and Go's math.Pow may differ in the last bit, which
 * would reorder near-ties between the two sides).
 */
export function leadDecay(ageMs: number) {
  const a = Math.max(ageMs, 0) / PERSONAL_LEAD_HALF_LIFE_MS;
  const n = Math.floor(a);
  let w = 1 - (a - n) / 2;
  for (let i = 0; i < n && w > 0; i++) w /= 2;
  return w;
}

/**
 * The lead, from the global candidate list. Stake arm: a model the viewer liked, favourited or set
 * Notify on whose new version came out after their latest touch. Creator arm: a model by a creator
 * they followed within PERSONAL_LEAD_FOLLOW_MAX_AGE_MS or whose model they hold a stake in, one per
 * creator. Muted, hidden and blocked models and users, the viewer's own models, and versions outside
 * their browsing level are dropped. Stake arm first. Each arm orders by hotScore × recency weight: a
 * model's weight is the highest weight among its touches (leadDecay of a like or favourite's age, 1
 * for Notify); a creator's is the highest of leadDecay(follow age) and the weights of the viewer's
 * touches on that creator's models.
 */
export function pickPersonalLead({
  viewerId,
  browsingLevel,
  stake,
  follows,
  hiddenModelIds,
  hiddenUserIds,
  candidates,
  now,
  k = PERSONAL_LEAD_K,
}: {
  viewerId: number;
  browsingLevel: number;
  stake: PersonalLeadStake[];
  follows: PersonalLeadFollow[];
  hiddenModelIds: Set<number>;
  hiddenUserIds: Set<number>;
  candidates: PersonalLeadCandidate[];
  now: number;
  k?: number;
}) {
  const touchedAt = new Map<number, number>();
  const modelWeight = new Map<number, number>();
  const creatorWeight = new Map<number, number>();
  const muted = new Set<number>();
  const raise = (m: Map<number, number>, id: number, w: number) =>
    m.set(id, Math.max(m.get(id) ?? 0, w));
  for (const f of follows) {
    const age = now - toMs(f.followedAt);
    if (age < PERSONAL_LEAD_FOLLOW_MAX_AGE_MS) raise(creatorWeight, f.userId, leadDecay(age));
  }
  for (const s of stake) {
    if (s.muted) {
      muted.add(s.modelId);
      continue;
    }
    const touched = toMs(s.touchedAt);
    touchedAt.set(s.modelId, Math.max(touchedAt.get(s.modelId) ?? 0, touched));
    const w = s.notify ? 1 : leadDecay(now - touched);
    raise(modelWeight, s.modelId, w);
    raise(creatorWeight, s.userId, w);
  }
  creatorWeight.delete(viewerId);

  const visible = (c: PersonalLeadCandidate) =>
    c.userId !== viewerId &&
    !muted.has(c.modelId) &&
    !hiddenModelIds.has(c.modelId) &&
    !hiddenUserIds.has(c.userId) &&
    Flags.intersects(c.versionNsfwLevel, browsingLevel);
  const hot = (c: PersonalLeadCandidate) => Math.max(c.hotScore ?? 0, 0);
  const scored = (c: PersonalLeadCandidate, w: number) => ({ c, score: hot(c) * w });
  const byScore = (a: { score: number }, b: { score: number }) => b.score - a.score;

  const stakeArm = candidates
    .filter((c) => {
      const touched = touchedAt.get(c.modelId);
      return touched !== undefined && toMs(c.versionPublishedAt) > touched && visible(c);
    })
    .map((c) => scored(c, modelWeight.get(c.modelId) ?? 0))
    .sort(byScore)
    .map((s) => s.c);
  const creatorArm: PersonalLeadCandidate[] = [];
  const creatorsUsed = new Set<number>();
  for (const { c } of candidates
    .filter((c) => !touchedAt.has(c.modelId) && creatorWeight.has(c.userId) && visible(c))
    .map((c) => scored(c, creatorWeight.get(c.userId) ?? 0))
    .sort(byScore)) {
    if (creatorsUsed.has(c.userId)) continue;
    creatorsUsed.add(c.userId);
    creatorArm.push(c);
  }
  const ids = [...stakeArm, ...creatorArm].slice(0, k).map((c) => c.modelId);
  return {
    ids,
    stakeArm: Math.min(stakeArm.length, k),
    creatorArm: ids.length - Math.min(stakeArm.length, k),
  };
}

type CandidatesEntry = { data: PersonalLeadCandidate[]; cachedAt: number };
let candidatesRefreshing = false;
// Per-pod copy of the global list, so a per-viewer compute does not fetch and decode it from Redis.
const PERSONAL_LEAD_CANDIDATES_L1_MS = 60 * 1000;
let candidatesL1: { data: PersonalLeadCandidate[]; at: number } | undefined;

/**
 * Rebuild the global candidate list (`packed:caches:personal-hot-lead-candidates`, `{ data, cachedAt }`
 * for an hour) under its 60 s refresh lock: every model with a version new in the last 14 days,
 * hottest first, at most 5000. Two callers write it the same way: the background refresh a stale
 * Node read starts (`getPersonalLeadCandidates`, from the landing For-You shelf), and the
 * `model-feed-cache-writers` job, which keeps it fresh for the Go feed service (which only reads it,
 * and hands a page back on an entry older than 5 minutes) without a Node read. A lock held elsewhere
 * is `lock_held` and writes nothing; a lock command that failed is `lock_failed` and writes nothing; a
 * write the cluster refused is `write_failed`. The background refresh ignores the outcome.
 */
export async function refreshPersonalLeadCandidates(): Promise<
  'wrote' | 'lock_held' | 'lock_failed' | 'write_failed'
> {
  const key = REDIS_KEYS.CACHES.PERSONAL_HOT_LEAD_CANDIDATES;
  const gotLock = await clusterCacheGuard
    .call('personal hot lead candidates lock', () =>
      redis.setNxKeepTtlWithEx(`${REDIS_KEYS.CACHE_LOCKS}:${key}`, '1', 60)
    )
    .catch(() => 'failed' as const);
  // The lock command itself failing (the cluster, its guard's deadline or breaker) is not contention.
  if (gotLock === 'failed') return 'lock_failed';
  if (!gotLock) return 'lock_held';
  const { kyselyRead } = await loadKyselyDb();
  const data = await listRecentlyVersionedModels(kyselyRead, {
    since: new Date(Date.now() - PERSONAL_LEAD_WINDOW_MS),
    limit: PERSONAL_LEAD_CANDIDATES_LIMIT,
  });
  if (data.length >= PERSONAL_LEAD_CANDIDATES_LIMIT)
    logToAxiom({
      type: 'info',
      name: 'personal-hot-lead-candidates-capped',
      payload: { count: data.length },
    });
  const wrote = await clusterCacheGuard.writeBestEffort('personal hot lead candidates set', () =>
    redis.packed.set(key, { data, cachedAt: Date.now() } satisfies CandidatesEntry, {
      EX: PERSONAL_LEAD_CANDIDATES_TTL_S,
    })
  );
  return wrote ? 'wrote' : 'write_failed';
}

/**
 * The global candidate list. A stale or missing entry starts one background refresh and is served
 * as it is (missing: null), so no viewer waits on the global query.
 */
async function getPersonalLeadCandidates() {
  if (candidatesL1 && Date.now() - candidatesL1.at < PERSONAL_LEAD_CANDIDATES_L1_MS)
    return candidatesL1.data;
  const entry = await clusterCacheGuard.readOr(
    'personal hot lead candidates get',
    () => redis.packed.get<CandidatesEntry>(REDIS_KEYS.CACHES.PERSONAL_HOT_LEAD_CANDIDATES),
    'unavailable' as const
  );
  if (entry === 'unavailable') return null;
  if (!entry || Date.now() - entry.cachedAt > PERSONAL_LEAD_CANDIDATES_FRESH_MS) {
    if (!candidatesRefreshing) {
      candidatesRefreshing = true;
      void refreshPersonalLeadCandidates()
        .catch((error) =>
          logToAxiom({
            type: 'error',
            name: 'personal-hot-lead-candidates',
            error: safeError(error),
          })
        )
        .finally(() => {
          candidatesRefreshing = false;
        });
    }
  }
  if (entry) candidatesL1 = { data: entry.data, at: Date.now() };
  return entry?.data ?? null;
}

const personalLeadSources = {
  getCandidates: getPersonalLeadCandidates,
  listStake: async (userId: number) =>
    listModelStake((await loadKyselyDb()).kyselyRead, { userId, limit: PERSONAL_LEAD_STAKE_LIMIT }),
  listFollows: async (userId: number, since: Date) =>
    listRecentFollows((await loadKyselyDb()).kyselyRead, {
      userId,
      since,
      limit: PERSONAL_LEAD_FOLLOWS_LIMIT,
    }),
  getHidden: (userId: number) => getAllHiddenForUser({ userId }),
};

export async function computePersonalLead(
  userId: number,
  browsingLevel: number,
  sources: Pick<typeof personalLeadSources, 'getCandidates' | 'listStake'> & {
    listFollows: (userId: number, since: Date) => Promise<PersonalLeadFollow[]>;
    getHidden: (userId: number) => Promise<{
      hiddenModels: { id: number }[];
      hiddenUsers: { id: number }[];
      blockedUsers: { id: number }[];
      blockedByUsers: { id: number }[];
    }>;
  } = personalLeadSources
) {
  const candidates = await sources.getCandidates();
  if (!candidates) return 'no-candidates' as const;
  const now = Date.now();
  let followsTimedOut = false;
  const [{ likes, engagements }, follows, hidden] = await Promise.all([
    sources.listStake(userId),
    withTimeoutFallback(
      sources.listFollows(userId, new Date(now - PERSONAL_LEAD_FOLLOW_MAX_AGE_MS)),
      PERSONAL_LEAD_FOLLOWS_BUDGET_MS,
      [] as PersonalLeadFollow[],
      () => {
        followsTimedOut = true;
      }
    ),
    sources.getHidden(userId),
  ]);
  const picked = pickPersonalLead({
    viewerId: userId,
    browsingLevel,
    stake: [
      ...likes,
      ...engagements.map((e) => ({ ...e, muted: e.type === 'Mute', notify: e.type === 'Notify' })),
    ],
    follows,
    hiddenModelIds: new Set(hidden.hiddenModels.map((m) => m.id)),
    hiddenUserIds: new Set(
      [...hidden.hiddenUsers, ...hidden.blockedUsers, ...hidden.blockedByUsers].map((u) => u.id)
    ),
    candidates,
    now,
  });
  return { ...picked, followsTimedOut };
}

/**
 * Lead ids, cached per viewer and browsing level. Only page 1 computes; later pages read the same entry
 * to exclude what page 1 showed, and a miss there excludes nothing. Any failure, or a compute past the
 * budget, gives no lead (plain Hot).
 */
export async function getPersonalLeadModelIds(
  {
    userId,
    browsingLevel,
    firstPage,
  }: {
    userId: number;
    browsingLevel: number;
    firstPage: boolean;
  },
  compute: (
    userId: number,
    browsingLevel: number
  ) => ReturnType<typeof computePersonalLead> = computePersonalLead
): Promise<number[]> {
  const key = `${REDIS_KEYS.CACHES.PERSONAL_HOT_LEAD}:${userId}:${browsingLevel}` as const;
  const cached = await clusterCacheGuard.readOr(
    'personal hot lead get',
    () => redis.packed.get<number[]>(key),
    'unavailable' as const
  );
  if (cached === 'unavailable') return [];
  if (Array.isArray(cached)) return cached;
  if (!firstPage) return [];

  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), PERSONAL_LEAD_BUDGET_MS);
  });
  const result = await Promise.race([
    compute(userId, browsingLevel).catch((error) => {
      logToAxiom({ type: 'error', name: 'personal-hot-lead', error: safeError(error) });
      return 'failed' as const;
    }),
    budget,
  ]).finally(() => clearTimeout(timer));
  if (result === 'failed' || result === 'no-candidates') return [];

  const ids = result === 'timeout' ? [] : result.ids;
  // A timeout is cached briefly: long enough that a slow viewer is not recomputed on every page 1
  // and page 2 hides nothing, short enough that a passing slowdown does not cost an hour of leads.
  await clusterCacheGuard.writeBestEffort('personal hot lead set', () =>
    redis.packed.set(key, ids, {
      EX: result === 'timeout' ? PERSONAL_LEAD_TIMEOUT_TTL_S : PERSONAL_LEAD_TTL_S,
    })
  );
  logToAxiom({
    type: 'info',
    name: 'personal-hot-lead',
    payload: {
      size: ids.length,
      stakeArm: result === 'timeout' ? 0 : result.stakeArm,
      creatorArm: result === 'timeout' ? 0 : result.creatorArm,
      followsTimedOut: result !== 'timeout' && result.followsTimedOut,
      timedOut: result === 'timeout',
      ms: Date.now() - started,
    },
  });
  return ids;
}
