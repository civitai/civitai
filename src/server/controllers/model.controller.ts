import {
  ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
  assertNotImpersonating,
} from '~/server/auth/refuse-while-impersonating';
import type { SessionUser } from '~/types/session';
import { ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import { isSessionOrFullUserKey } from '~/server/services/oauth/enforce-token-scope';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import { readCollectionForViewer } from '~/server/services/collection-viewer';
import { queueModelCollectionsReindex } from '~/server/services/collection-index-sync';
import { queueModelArticlesReindex } from '~/server/services/article-cover-reindex';
import { filterImagesForViewer } from '~/server/utils/model-getall-images';
import { Flags } from '~/shared/utils/flags';
import { getSponsoredModels } from '~/server/services/promotion.service';
import { sponsoredSlotIndex } from '~/shared/utils/promotion';
import { Prisma } from '@prisma/client';
import {
  coverageAudience,
  coveragePair,
  coveragePairForUser,
  nextCoverageEnabled,
} from '~/server/services/generation/coverage-source';
import { TRPCError } from '@trpc/server';
import { isPaidAccessActive } from '@civitai/buzz';
import {
  getViewerMonetization,
  toModelVersionPaidAccessDto,
} from '~/server/services/paid-access.service';
import type { CommandResourcesAdd, ResourceType } from '~/components/CivitaiLink/shared-types';
import type { BaseModelType, ModelFileType } from '~/server/common/constants';
import { constants } from '~/server/common/constants';
import { canViewModelVersionStatus } from '~/server/common/model-version-visibility';
import {
  EntityAccessPermission,
  ModelSort,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import type { Context, ProtectedContext } from '~/server/createContext';
import { dbRead, dbWrite } from '~/server/db/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import {
  countSuggestedResourcesViaKysely,
  readModelPagePostsViaKysely,
  readOwnerSettingsViaKysely,
  type ModelPagePostsInput,
} from '~/server/services/hot-reads-3.reads';
import { getDbWithoutLag, getKyselyWithoutLag } from '~/server/db/db-lag-helpers';
import { readModelMetaViaKysely } from '~/server/services/hot-reads-5.reads';
import { canReadCollectionItems } from '~/server/services/collection-item-access';
import { isCoverWithinBrowsingLevel } from '~/server/services/collection-cover-visibility';
import { isCoverShownByBrowsingRules } from '~/server/services/blocked-browsing-tags.service';
import { getComCoverState, getCoverImages } from '~/server/services/model-cover.service';
import { readModelAssociationTargetsViaKysely } from '~/server/services/hot-reads-6.reads';
import { findHashOwnership } from '~/server/services/model-file-hash-owner.service';
import {
  assertTrainingSourcePublishable,
  stampPublishedTrainingRuns,
} from '~/server/services/orchestrator/training/publish-from-workflow';
import { getTrainingWorkflowOverlay } from '~/server/services/orchestrator/training/training-state';
import { assertNotCrossOwnerDuplicate } from '~/server/services/duplicate-model-hash.service';
import {
  applyTrainingWorkflowOverlay,
  collectTrainingWorkflowRefs,
  emptyTrainingOverlay,
} from '~/server/services/orchestrator/training/workflow-state';
import { eventEngine } from '~/server/events';
import { eventViewerOf } from '~/server/events/event-viewer';
import {
  getValidCreatorMembershipMap,
  hasValidCreatorMembershipCached,
  getUserMetricPrivacyDefaultsMap,
} from '~/server/services/creator-program.service';
import { getOwnerMetricPrivacyDefaultsForEditor } from '~/server/services/creator-membership.service';
import {
  anyMetricHidden,
  gateHiddenMetrics,
  getMetaMetricPrivacy,
  getUserMetricPrivacyDefaults,
  resolveModelHiddenMetrics,
  resolveVersionHiddenMetrics,
} from '~/server/utils/model-metric-privacy';
import { dataForModelsCache, modelTagCache } from '~/server/redis/caches';
import { getOwnerDonationGoals } from '~/server/services/donation-goal.service';
import { getInfiniteArticlesSchema } from '~/server/schema/article.schema';
import type { GetAllSchema, GetByIdInput, UserPreferencesInput } from '~/server/schema/base.schema';
import type {
  LinkedComponentSettings,
  ModelVersionMeta,
  RecommendedSettingsSchema,
  TrainingDetailsObj,
} from '~/server/schema/model-version.schema';
import type {
  ChangeModelModifierSchema,
  CopyGallerySettingsInput,
  DeclineReviewSchema,
  DeleteModelSchema,
  FindResourcesToAssociateSchema,
  GetAllModelsOutput,
  GetAssociatedResourcesInput,
  GetDownloadSchema,
  GetModelTemplateFieldsInput,
  GetModelVersionsSchema,
  GetMyTrainingModelsSchema,
  GetSimpleModelsInfiniteSchema,
  LimitOnly,
  ModelByHashesInput,
  ModelGallerySettingsSchema,
  ModelMeta,
  ModelUpsertInput,
  PrivateModelFromTrainingInput,
  PublishModelSchema,
  PublishPrivateModelInput,
  ReorderModelVersionsSchema,
  SetModelCollectionShowcaseInput,
  SetModelMinorInput,
  SetModelPoiInput,
  SetModelSfwOnlyInput,
  ToggleCheckpointCoverageInput,
  ToggleModelLockInput,
  UnpublishModelSchema,
  ToggleGalleryPostHiddenInput,
  UpdateGallerySettingsInput,
  GetModelByIdSchema,
} from '~/server/schema/model.schema';
import { getAllModelsSchema } from '~/server/schema/model.schema';
import type { ModelsLandingShelfInput, RecentModelsShelfInput } from '~/server/schema/model.schema';
import {
  getForYouShelf,
  getLandingHot,
  getRecentShelf,
} from '~/server/services/model-landing.service';
import { modelsSearchIndex } from '~/server/search-index';
import {
  associatedResourceSelect,
  getAllModelsWithVersionsSelect,
  modelWithDetailsSelect,
} from '~/server/selectors/model.selector';
import { userWithCosmeticsSelect } from '~/server/selectors/user.selector';
import { getArticles } from '~/server/services/article.service';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { getCollectionItemCount } from '~/server/services/collection.service';
import { hasEntityAccess } from '~/server/services/common.service';
import {
  getModelVersionAccessPermissions,
  getModelVersionsAccessPermissions,
} from '~/server/services/model-version-access.service';
import {
  holdsDownloadGrant,
  isVersionDownloadableFor,
} from '~/shared/utils/model-version-download';
import { getFilesByEntity } from '~/server/services/file.service';
import { isWeightsLockedStorageKey } from '~/server/services/weights-lock.service';
import type { ImagesForModelVersions } from '~/server/services/image.service';
import { getImagesForModelVersion } from '~/server/services/image.service';
import {
  bustMvCache,
  getLinkedVaeIds,
  withPairedStrength,
} from '~/server/services/model-version.service';
import { getLinkedFileData } from '~/server/services/linked-file-data.service';
import { getModelVersionCountsByModelId } from '~/server/services/model-version-count.service';
import {
  copyGallerySettingsToAllModelsByUser,
  deleteModelById,
  getDraftModelsByUserId,
  getGallerySettingsByModelId,
  getModel,
  getModels,
  getModelsRaw,
  getModelsWithImagesAndModelVersions,
  getModelVersionsMicro,
  getPrivateModelCount,
  getTrainingModelsByUserId,
  getVaeFiles,
  permaDeleteModelById,
  privateModelFromTraining,
  publishModelById,
  publishPrivateModel,
  restoreModelById,
  setModelMinor,
  setModelPoi,
  setModelSfwOnly,
  setModelShowcaseCollection,
  toggleCheckpointCoverage,
  toggleLockModel,
  unpublishModelById,
  updateModelById,
  purgeHeldShowcase,
  queueModelEarlyAccessReindex,
  upsertModel,
  holdShowcaseImages,
  shownAssociatedArticleIds,
} from '~/server/services/model.service';
import { associatedResourcesReadersOf } from '~/server/utils/article-region';
import { keepAnswerOutOfEdgeCache } from '~/server/utils/image-media-visibility';
import {
  closeAppealsDeletedByOwner,
  closeAppealsOnDeletedModel,
} from '~/server/services/report.service';
import { trackModActivity } from '~/server/services/moderator.service';
import { recordModelRepublish } from '~/server/services/model-mod-activity';
import { latestModelAppealOfKind } from '~/server/services/lock-review.service';
import { getHighestTierSubscription } from '~/server/services/subscriptions.service';
import { getCategoryTags, getCreationBlockedTags } from '~/server/services/system-cache';
import {
  BlockedByUsers,
  BlockedUsers,
  HiddenUsers,
} from '~/server/services/user-preferences.service';
import {
  amIBlockedByUser,
  bustUserDownloadsCache,
  getCosmeticsAndProfilePicturesForUsers,
  getUserSettings,
} from '~/server/services/user.service';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { canViewPoiModel } from '~/server/utils/poi-model-visibility';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import {
  downloadNameShowsSfwFace,
  getRequestBrowsingLevel,
  relatedPostsBrowsingLevel,
  modelFaceReader,
} from '~/server/utils/browsing-level';
import {
  apiModelFaceSite,
  hasCompleteSfwFace,
  hoistCoverImage,
  pickCoverImageId,
  resolveModelFace,
  servedModelFace,
  servedModelText,
  showsSfwFace,
  type ServedModelFace,
  withServedModelNames,
} from '~/shared/utils/model-sfw-face';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';
import { servedModelFileName } from '~/utils/model-file-naming';
import { removeTags } from '~/utils/string-helpers';
import { metaDescriptionText } from '~/components/Model/model-meta-description';
import { servedModelDescriptions } from '~/server/services/model-description-images.service';
import { reportListedViewerOf } from '~/server/utils/report-listed-viewer';
import { getPrimaryFile, selectLiveLinkedComponents } from '~/server/utils/model-helpers';
import {
  GET_ALL_IMAGES_PER_MODEL,
  GET_ALL_IMAGES_PER_MODEL_SLIM,
} from '~/server/utils/model-getall-images';
import { DEFAULT_PAGE_SIZE, getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import { filterSensitiveProfanityData } from '~/libs/profanity-simple/helpers';
import { getMatureLockReason } from '~/server/services/mature-lock-reason.service';
import { withModelRulesClearance } from '~/server/services/text-scan/actions/model-rules';
import { resolveFlagScanReasons } from '~/server/services/text-scan/flag-snapshot';
import {
  filterModelMetaForClient,
  resolveMinorAppeal,
  resolveMinorFlagged,
  resolvePoiFlagged,
} from '~/server/utils/minor-flag-meta';
import {
  allBrowsingLevelsFlag,
  getIsSafeBrowsingLevel,
  modelBrowsingLevelLimit,
  onlySelectableLevels,
} from '~/shared/constants/browsingLevel.constants';
import { siteForCoverId } from '~/shared/constants/version-showcase.constants';
import {
  Availability,
  BountyType,
  CollectionItemStatus,
  EntityType,
  MetricTimeframe,
  ModelHashType,
  ModelModifier,
  ModelStatus,
  ModelType,
  ModelUploadType,
  ModelUsageControl,
} from '~/shared/utils/prisma/enums';
import { isModelWithheld } from '~/shared/utils/model-withhold';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import {
  isModelDeleted,
  isModelTakenDown,
  isVersionPublished,
  isVersionWeightsLocked,
} from '~/server/utils/model-version-gates';
import { resolveDownloadUrl } from '~/utils/delivery-worker';
import { failedScanFileWhere } from '~/server/utils/failed-scan';
import { countsAsPublicDownload, resolveActorFor } from '~/utils/resolve-attribution';
import { primaryModelFileTypes } from '~/utils/file-display-helpers';
import { isDefined } from '~/utils/type-guards';
import { bustModelGallerySettings } from '~/server/services/creator-gallery-hidden-users.service';
import { notifyNewlyPinnedPosts } from '~/server/services/model-gallery-pin-notify.service';
import { logToAxiom } from '~/server/logging/client';
import type { BountyDetailsSchema } from '../schema/bounty.schema';
import {
  trainingDataOwnerView,
  withoutEpochUrls,
} from '~/server/services/training-data-restricted.service';
import { isModelDeletedOrTakenDown } from '~/server/utils/model-withheld';
import {
  getResourceData,
  resolveCanGenerateForVersions,
} from '../services/generation/generation.service';

// TODO.Briant - determine all the logic to check when getting model versions
/*
  1. If the model version status is not published, only return the version if the user is an owner or moderator
  2. Check if the user is blocked from using a model version (this should probably be done during page load)
  3. Don't fetch posts each time you get the model versions, only need to check for posts when a model is not published
  4  don't check for entity access on each version. Doesn't need to happen for versions that are already available
  5. ensure that we aren't fetching vae files when `!vadIds.length`
  6. get suggested resources in another api call
*/
export type GetModelReturnType = AsyncReturnType<typeof getModelHandler>;
function linkPreviewText(
  model: Parameters<typeof servedModelText>[0] & { type: string },
  face: ServedModelFace
) {
  const { name, description } = servedModelText(model, face);
  return { face, name: removeTags(name), description: metaDescriptionText(description) };
}

export const getModelHandler = async ({
  input: { excludeTrainingData, forEditor, ...input },
  ctx,
}: {
  input: GetModelByIdSchema;
  ctx: Context;
}) => {
  try {
    const model = await getModel({
      ...input,
      user: ctx.user,
      select: modelWithDetailsSelect,
    });
    const ownerViewer = ownerOrModeratorViewer(ctx);
    if (!model || !canViewPoiModel(model.poi, model.user.id, ownerViewer))
      throw throwNotFoundError(`No model with id ${input.id}`);

    if (ctx.user && !ctx.user.isModerator) {
      const blocked = await amIBlockedByUser({ userId: ctx.user.id, targetUserId: model.user.id });
      if (blocked) throw throwNotFoundError();
    }

    const features = ctx.features;
    const isOwner = ownerViewer?.id === model.user.id || !!ownerViewer?.isModerator;
    // The editor needs the stored .red pair; the page shows owners and mods the same face as everyone.
    const editorRead = isOwner && !!forEditor;
    const { site, showSfwFace, browsingLevel } = modelFaceReader(ctx);
    const servedFace = servedModelFace(model, site, { kind: 'viewer', showSfwFace, editorRead });
    const withSfwFace = servedFace === 'face';
    // The page's og:/twitter: tags are read by link previews, which get their own answer.
    const previewFace = servedModelFace(model, site, { kind: 'linkPreview' });

    // Prevent non-owners from viewing scheduled/draft/unpublished models
    if (!isOwner && model.status !== ModelStatus.Published) {
      throw throwNotFoundError(`No model with id ${input.id}`);
    }

    const filteredVersions = model.modelVersions.filter((version) =>
      canViewModelVersionStatus({
        viewer: ownerViewer,
        ownerId: model.user.id,
        modelStatus: model.status,
        versionStatus: version.status,
        publishedAt: version.publishedAt,
      })
    );
    const modelVersionIds = filteredVersions.map((version) => version.id);
    const { kyselyRead } = await loadKyselyDb();
    // Owners and moderators see every owner post on the versions; anyone else only published ones.
    const postsInput: ModelPagePostsInput = isOwner
      ? { modelVersionIds, userId: model.user.id }
      : { modelVersionIds, userId: model.user.id, publishedOnly: true };
    // `model-getbyid-skip-owner-posts` on: a viewer who is neither the owner nor a moderator gets
    // `posts: []` on every version without the read — every reader of the field is owner/mod-only.
    const skipOwnerPosts =
      !isOwner && (await isFlipt(FLIPT_FEATURE_FLAGS.MODEL_GETBYID_SKIP_OWNER_POSTS));
    const posts: Awaited<ReturnType<typeof readModelPagePostsViaKysely>> = skipOwnerPosts
      ? []
      : await readModelPagePostsViaKysely(kyselyRead, postsInput);
    const tagsOnModels = await modelTagCache.fetch(model.id);

    const isLinkedComponent = (settings: unknown): settings is LinkedComponentSettings =>
      (settings as LinkedComponentSettings)?.isLinkedComponent === true;

    const suggestedResources = await countSuggestedResourcesViaKysely(kyselyRead, model.id);

    const modelCategories = await getCategoryTags('model');

    const sfwOnly = !!features.isGreen;
    const { next: useNext, member } = await coverageAudience(ctx.user ?? undefined);
    const versionGenStates = await resolveCanGenerateForVersions(
      filteredVersions.map((v) => ({
        id: v.id,
        status: v.status,
        availability: v.availability,
        usageControl: v.usageControl,
        baseModel: v.baseModel,
        ...coveragePairForUser(v, useNext, { member, isCheckpoint: model.type === 'Checkpoint' }),
        modelUserId: model.user.id,
        modelType: model.type,
        flags: v.flags,
        modelVersionAlias: (v.meta as ModelVersionMeta | null)?.generationAlias,
      })),
      {
        user: { id: ctx.user?.id, isModerator: ctx.user?.isModerator },
        sfwOnly,
        wildcardsEnabled: !!ctx?.features.wildcards,
      }
    );

    const metrics = model.metrics[0];
    const entityAccess = await hasEntityAccess({
      entityIds: filteredVersions.map((x) => x.id),
      entityType: 'ModelVersion',
      isModerator: ctx.user?.isModerator,
      userId: ctx.user?.id,
    });

    const heldPermissionsByVersion =
      ctx.user &&
      !isOwner &&
      filteredVersions.some((x) => x.usageControl !== ModelUsageControl.Download)
        ? await getModelVersionsAccessPermissions(
            ctx.user.id,
            filteredVersions.map((x) => x.id)
          )
        : new Map<number, number>();

    const monetizationByVersion = await getViewerMonetization({
      versions: filteredVersions.map((x) => ({
        id: x.id,
        ownerId: model.user.id,
        licensingFee: x.licensingFee != null ? Number(x.licensingFee) : null,
      })),
      viewer: { id: ctx.user?.id, isModerator: ctx.user?.isModerator },
    });
    // The DTO donationGoal seeds ONLY the owner's edit form → raw owner read (unfiltered by the
    // public EA-window/opt-out), and owner/mod only. Public display reads modelVersion.donationGoal.
    const donationGoalsByVersion = isOwner
      ? await getOwnerDonationGoals(
          'ModelVersion',
          filteredVersions.map((x) => x.id)
        )
      : {};

    // Only pass non-linked-component resources to getResourceData
    const regularResourceIds =
      model.modelVersions.flatMap((version) =>
        version?.recommendedResources
          .filter((x) => !isLinkedComponent(x.settings))
          .map((x) => x.resource.id)
      ) ?? [];
    const generationResources = await getResourceData(regularResourceIds, {
      user: ctx?.user,
      browsingLevel: getRequestBrowsingLevel(ctx),
      site,
    });

    // Batch-fetch file data for linked components to enrich sizeKB/fileName at read time
    const linkedFileDataMap = await getLinkedFileData(
      model.modelVersions.flatMap((version) =>
        version.recommendedResources
          .filter((r) => isLinkedComponent(r.settings))
          .map((r) => ({
            fileId: (r.settings as LinkedComponentSettings).fileId,
            modelVersionId: r.resource.id,
          }))
          .filter((l) => isDefined(l.fileId))
      ),
      ctx?.user
    );

    // Creator Controls metric privacy: resolve once per request. Owners/mods bypass;
    // otherwise flags apply only while the owner holds a valid CP membership.
    // Flag-gated (#3266 A/B): when `modelMetricPrivacyReadtime` is OFF, skip the
    // owner-settings + membership lookups AND the resolvers entirely and emit raw
    // metrics. Evaluated ONCE per request off the memoized per-request flag object.
    const metricPrivacyEnabled = !!features.modelMetricPrivacyReadtime;
    let ownerSettings: unknown = null;
    let ownerHasMembership = false;
    if (metricPrivacyEnabled && !isOwner) {
      ownerSettings = await readOwnerSettingsViaKysely(kyselyRead, model.user.id);
      // Only resolve CP membership when the owner actually hides something (model meta,
      // any version meta, or a user default). When nothing is hidden, resolveModel/Version
      // return NONE regardless of membership, so the cached membership read (and the
      // resolvers themselves) can be skipped — byte-identical raw metrics. The membership
      // check, when needed, is served from the shared read-through cache.
      const ownerHidesAnything =
        anyMetricHidden(getMetaMetricPrivacy(model.meta)) ||
        anyMetricHidden(getUserMetricPrivacyDefaults(ownerSettings)) ||
        filteredVersions.some((v) => anyMetricHidden(getMetaMetricPrivacy(v.meta)));
      if (ownerHidesAnything)
        ownerHasMembership = await hasValidCreatorMembershipCached(model.user.id);
    }
    const modelHidden = gateHiddenMetrics(metricPrivacyEnabled, () =>
      resolveModelHiddenMetrics({
        modelMeta: model.meta,
        userSettings: ownerSettings,
        isOwnerOrModerator: isOwner,
        hasValidMembership: ownerHasMembership,
      })
    );
    const hideIf = (hidden: boolean, value: number) => (hidden ? null : value);

    const mappedVersions = filteredVersions.map((version) => {
      const { paidAccess, licensingFee, sale } = monetizationByVersion[version.id];
      const eaDonationGoal = donationGoalsByVersion[version.id] ?? null;
      const paidAccessGated =
        features.earlyAccessModel && !!paidAccess && isPaidAccessActive(paidAccess);
      // Permanent gate => endsAt null => no countdown; a timed gate surfaces its live deadline.
      const earlyAccessDeadline = paidAccessGated ? paidAccess?.endsAt ?? undefined : undefined;

      const entityAccessForVersion = entityAccess.find((x) => x.entityId === version.id);
      const viewerHoldsDownload = holdsDownloadGrant(heldPermissionsByVersion.get(version.id) ?? 0);
      const isDownloadable = isVersionDownloadableFor({
        usageControl: version.usageControl,
        isOwnerOrMod: isOwner,
        holdsDownload: viewerHoldsDownload,
      });
      const canDownload =
        isDownloadable &&
        !isVersionWeightsLocked(version) &&
        model.mode !== ModelModifier.Archived &&
        entityAccessForVersion?.hasAccess &&
        (!paidAccessGated ||
          (entityAccessForVersion?.permissions ?? 0) >= EntityAccessPermission.EarlyAccessDownload);

      const versionState = versionGenStates.get(version.id);
      const canGenerate = versionState?.canGenerate ?? false;
      const wildcardSetId = versionState?.wildcardSetId;

      // sort version files by file type, 'Model' type goes first
      // Note: VAE files from linked components are NOT pushed into version.files here
      // because they are already returned in the linkedComponents array.
      // The list endpoint and public API still push them for backward compat.
      const files = isDownloadable
        ? version.files
            .filter((x) => x.visibility === 'Public' || isOwner)
            .sort((a, b) => {
              const aType = a.type as ModelFileType;
              const bType = b.type as ModelFileType;

              if (constants.modelFileOrder[aType] < constants.modelFileOrder[bType]) return -1;
              else if (constants.modelFileOrder[aType] > constants.modelFileOrder[bType]) return 1;
              else return 0;
            })
        : [];

      if (excludeTrainingData) {
        for (const file of files) {
          if (file.metadata && typeof file.metadata === 'object') {
            delete (file.metadata as Record<string, any>).trainingResults;
            delete (file.metadata as Record<string, any>).selectedEpochUrl;
          }
        }
      }

      const hashes = version.files
        .filter((file) => primaryModelFileTypes.includes(file.type as ModelFileType))
        .map((file) => file.hashes.find((x) => x.type === ModelHashType.SHA256)?.hash.toLowerCase())
        .filter(isDefined);

      const versionMetrics = version.metrics[0];

      const versionHidden = gateHiddenMetrics(metricPrivacyEnabled, () =>
        resolveVersionHiddenMetrics({
          versionMeta: version.meta,
          modelMeta: model.meta,
          userSettings: ownerSettings,
          isOwnerOrModerator: isOwner,
          hasValidMembership: ownerHasMembership,
        })
      );

      return {
        ...version,
        // Only the stored .red pair shows version notes; a .com face must not carry them.
        description: servedFace === 'own' ? version.description : null,
        licensingFee,
        metrics: undefined,
        hiddenMetrics: versionHidden,
        rank: {
          generationCountAllTime: hideIf(
            versionHidden.generations,
            versionMetrics?.generationCount ?? 0
          ),
          downloadCountAllTime: hideIf(versionHidden.downloads, versionMetrics?.downloadCount ?? 0),
          thumbsUpCountAllTime: versionMetrics?.thumbsUpCount ?? 0,
          thumbsDownCountAllTime: versionMetrics?.thumbsDownCount ?? 0,
          earnedAmountAllTime: hideIf(versionHidden.buzz, versionMetrics?.earnedAmount ?? 0),
        },
        posts: posts
          .filter((x) => x.modelVersionId === version.id)
          .map((x) => ({ id: x.id, hasImages: x.hasImages })),
        hashes,
        earlyAccessDeadline,
        paidAccess: toModelVersionPaidAccessDto(paidAccess, sale),
        donationGoal: eaDonationGoal ? { goalAmount: eaDonationGoal.goalAmount } : null,
        canDownload,
        viewerHoldsDownload,
        canGenerate,
        // Raw flags are mod-only — they also carry payout/licensing state that
        // isn't public. `...version` spreads the real value in, so overwrite it
        // for everyone else, who get only the weights-lock bit the page explains.
        flags: ctx.user?.isModerator
          ? version.flags
          : version.flags & ModelVersionFlag.WeightsLocked,
        wildcardSetId,
        // A weights-locked version's files and hashes: model.getById's `lockedFiles`.
        // A file's custom download name is the owner's text, like the stored model name.
        files: files.map((file) => (withSfwFace ? { ...file, overrideName: null } : file)) as Array<
          Omit<(typeof files)[number], 'metadata'> & { metadata: FileMetadata }
        >,
        baseModel: version.baseModel,
        baseModelType: version.baseModelType as BaseModelType,
        meta: version.meta
          ? filterSensitiveProfanityData(version.meta as ModelVersionMeta, ctx?.user?.isModerator)
          : null,
        trainingDetails: version.trainingDetails as TrainingDetailsObj | undefined,
        settings: version.settings as RecommendedSettingsSchema | undefined,
        recommendedResources: version.recommendedResources
          .filter((item) => !isLinkedComponent(item.settings))
          .map((item) => {
            const match = generationResources.find((x) => x.id === item.resource.id);
            if (!match) return null;
            return withPairedStrength(match, item.settings);
          })
          .filter(isDefined),
        linkedComponents: selectLiveLinkedComponents(
          version.recommendedResources
            .filter((r) => isLinkedComponent(r.settings))
            .map((r) => {
              const s = r.settings as LinkedComponentSettings;
              const fileData = linkedFileDataMap.get(s.fileId);
              return {
                recommendedResourceId: r.id,
                componentType: s.componentType as ModelFileComponentType,
                modelId: s.modelId,
                modelName: s.modelName,
                versionId: r.resource?.id ?? 0,
                versionName: s.versionName,
                fileId: s.fileId,
                fileName: fileData?.name ?? s.fileName,
                sizeKB: fileData?.sizeKB,
                fileType: fileData?.type,
                fileMetadata: fileData?.metadata ?? undefined,
                isRequired: s.isRequired,
              };
            }),
          new Set(linkedFileDataMap.keys())
        ),
      };
    });

    // The editor keeps what the owner linked.
    const linkedNames = editorRead
      ? null
      : await getServedModelNames(
          mappedVersions.flatMap((v) => v.linkedComponents.map((c) => c.modelId)),
          site,
          showSfwFace
        );
    const servedVersions = linkedNames
      ? mappedVersions.map((v) => ({
          ...v,
          linkedComponents: withServedModelNames(v.linkedComponents, linkedNames),
        }))
      : mappedVersions;

    // Gated here to skip the query for the vast majority of page views (visitors);
    // resolveMinorAppeal below is the actual enforced boundary, independent of this.
    // The flag appeal only: a lock review on the same model says nothing about the flag.
    const minorAppeal = isOwner
      ? await latestModelAppealOfKind({
          modelId: model.id,
          userId: model.user.id,
          lockReview: false,
        })
      : null;

    const matureLockReason = forEditor
      ? await getMatureLockReason({
          model: { ...model, userId: model.user.id },
          viewerId: ownerViewer?.id,
        })
      : null;

    const [ownerMetricPrivacyDefaults, ownerCosmetics, comCoverState] = await Promise.all([
      getOwnerMetricPrivacyDefaultsForEditor(ctx.user, model.user.id),
      getCosmeticsAndProfilePicturesForUsers([model.user.id]),
      isOwner ? getComCoverState({ ...model, userId: model.user.id }) : Promise.resolve(null),
    ]);

    const servedText = servedModelText(model, servedFace);
    const [description, sfwDescription] = await servedModelDescriptions(
      [
        {
          id: model.id,
          ownerId: model.user.id,
          field: servedFace === 'face' && model.sfwName != null ? 'sfwDescription' : 'description',
          text: servedText.description,
        },
        {
          id: model.id,
          ownerId: model.user.id,
          field: 'sfwDescription',
          text: isOwner ? model.sfwDescription : null,
        },
      ],
      {
        userId: ctx.user?.id,
        isModerator: actsAsModerator(ctx),
        reportListed: { userId: ctx.user?.id, ...reportListedViewerOf(ctx) },
        browsingLevel,
      },
      { edit: editorRead }
    );

    return {
      ...resolveModelFace(model, withSfwFace),
      ...servedText,
      description,
      servedFace,
      // Crawlers look signed out, so only a signed-out page carries the preview pair.
      linkPreview:
        ctx.user || previewFace === servedFace ? null : linkPreviewText(model, previewFace),
      hasSfwFace: hasCompleteSfwFace(model),
      sfwName: isOwner ? model.sfwName : null,
      sfwDescription,
      // The listing re-check took the model off .com; the editor tells the owner. Only the kind of
      // removal: the check's own reason (`detail`) stays with moderators.
      comFaceRemoved: isOwner
        ? comFaceRemovedKind((model.meta as ModelMeta | null)?.comFaceRemoved)
        : null,
      comCoverState,
      user: { ...model.user, ...ownerCosmetics(model.user.id) },
      metrics: undefined,
      hiddenMetrics: modelHidden,
      ownerMetricPrivacyDefaults,
      rank: {
        downloadCountAllTime: hideIf(modelHidden.downloads, metrics?.downloadCount ?? 0),
        thumbsUpCountAllTime: metrics?.thumbsUpCount ?? 0,
        thumbsDownCountAllTime: metrics?.thumbsDownCount ?? 0,
        commentCountAllTime: metrics?.commentCount ?? 0,
        tippedAmountCountAllTime: hideIf(modelHidden.buzz, metrics?.tippedAmountCount ?? 0),
        imageCountAllTime: metrics?.imageCount ?? 0,
        collectedCountAllTime: metrics?.collectedCount ?? 0,
        generationCountAllTime: hideIf(modelHidden.generations, metrics?.generationCount ?? 0),
      },
      canGenerate: mappedVersions.some((v) => v.canGenerate),
      hasSuggestedResources: suggestedResources > 0,
      // Owner-only: this is a publicProcedure, and whether a model is flagged
      // (and by whom) is not a visitor's business.
      minorFlagged: resolveMinorFlagged({
        isOwner,
        minor: model.minor,
        meta: model.meta as ModelMeta | null,
      }),
      poiFlagged: resolvePoiFlagged({
        isOwner,
        poi: model.poi,
        meta: model.meta as ModelMeta | null,
      }),
      flagScanReasons: resolveFlagScanReasons({
        isOwner,
        poi: model.poi,
        minor: model.minor,
        meta: model.meta as ModelMeta | null,
      }),
      minorAppeal: resolveMinorAppeal({ isOwner, appeal: minorAppeal }),
      matureLockReason,
      meta: model.meta
        ? filterModelMetaForClient(model.meta as ModelMeta, ctx?.user?.isModerator)
        : null,
      tagsOnModels:
        tagsOnModels[model.id]?.tags
          .filter(({ unlisted }) => !unlisted)
          .map(({ id, name }) => ({
            tag: {
              id,
              name: name!,
              isCategory: modelCategories.some((c) => c.id === id),
            },
          })) ?? [],
      modelVersions: servedVersions,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

/**
 * model.getAll's answer, as Node's implementation returned it. The implementation is deleted: the
 * procedure forwards to the Go feed service (model.router.ts, feed-go-forwarder.ts), which answers in
 * this shape. `getModelsFeed` keeps the one Node caller of the same read (the embed availability
 * check), so its return type is the procedure's.
 */
export type ModelsInfiniteOutput = Awaited<ReturnType<typeof getModelsFeed>>;

/** The options model.getAll read its rows with, beside its input; the models search and the embed use them. */
export async function modelFeedQueryOptions(ctx: Context) {
  // Serialize-freeze lever: the browse feed is the #1 producer of oversized tRPC
  // responses. When the DARK `getAllModelImagesSlim` flag is on, cap each model's
  // images to the SLIM count AND pick the nsfw-biased coverage slice (drives the
  // browsing-level feed-drop regression of the smaller cap to ~0); OFF ⇒ today's
  // `GET_ALL_IMAGES_PER_MODEL`, naive first-N. The always-on per-image field trim
  // applies either way (see model-getall-images).
  const slim = ctx.features.getAllModelImagesSlim;
  return {
    user: ctx.user,
    heldViewer: isSessionOrFullUserKey(ctx),
    domain: getRequestBoardDomainColor(ctx.req),
    site: modelFaceReader(ctx).site,
    imagesPerModel: slim ? GET_ALL_IMAGES_PER_MODEL_SLIM : GET_ALL_IMAGES_PER_MODEL,
    biasImageSlice: slim,
    // Flag-gated (#3266 A/B): pass the once-per-request `modelMetricPrivacyReadtime`
    // value so the feed-hydration path skips the metric-privacy resolution when OFF.
    metricPrivacyEnabled: !!ctx.features.modelMetricPrivacyReadtime,
    eventDecorationViewer: eventViewerOf(ctx),
    coverage: await coverageAudience(ctx.user ?? undefined),
  };
}

/**
 * The models feed's read loop, at whatever levels `input` already carries: up to three
 * `getModelsWithImagesAndModelVersions` pages until `limit` items. Its one caller is the embed
 * availability check (civitai-embed.controller.ts), signed out and by id. model.getAll's own leads
 * (the official-checkpoint pin of Hot with a base-model filter, and the personal Hot lead) went with
 * its Node implementation: the Go feed service computes them (apps/feed-go DESIGN.md §15.2.2,
 * §15.2.3). Neither applied to the embed's request (no base-model filter, no viewer).
 */
export async function getModelsFeed(input: GetAllModelsOutput, ctx: Context) {
  try {
    let loopCount = 0;
    let isPrivate = false;
    let nextCursor: string | bigint | undefined;
    const queryOptions = await modelFeedQueryOptions(ctx);

    const results: Awaited<ReturnType<typeof getModelsWithImagesAndModelVersions>>['items'] = [];
    while (results.length < (input.limit ?? 100) && loopCount < 3) {
      const result = await getModelsWithImagesAndModelVersions({
        ...queryOptions,
        input,
      });
      if (result.isPrivate) isPrivate = true;
      results.push(...result.items);
      if (!result.nextCursor) break;

      input.cursor = result.nextCursor;
      nextCursor = result.nextCursor;
      loopCount++;
    }

    if (isPrivate) ctx.cache.canCache = false;
    return { items: results, nextCursor };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
}

export const getModelsLandingHandler = async ({
  input,
  ctx,
}: {
  input: ModelsLandingShelfInput;
  ctx: Context;
}) => {
  if (!ctx.features.modelsLanding) return { hot: [] };
  const hot = await getLandingHot({
    browsingLevel: input.browsingLevel,
    domain: getRequestBoardDomainColor(ctx.req),
  });
  return { hot };
};

export const getForYouShelfHandler = async ({
  input,
  ctx,
}: {
  input: ModelsLandingShelfInput;
  ctx: Context;
}) => {
  if (ctx.cache) ctx.cache.canCache = false;
  if (!ctx.features.modelsLanding) return [];
  return getForYouShelf({
    user: ctx.user,
    fullCredential: isSessionOrFullUserKey(ctx),
    browsingLevel: input.browsingLevel,
    options: await modelFeedQueryOptions(ctx),
  });
};

export const getRecentShelfHandler = async ({
  input,
  ctx,
}: {
  input: RecentModelsShelfInput;
  ctx: Context;
}) => {
  if (!ctx.features.modelsLanding) return [];
  return getRecentShelf({
    ids: input.ids,
    browsingLevel: input.browsingLevel,
    options: await modelFeedQueryOptions(ctx),
  });
};

export const getModelsPagedSimpleHandler = async ({
  input,
  ctx,
}: {
  input: GetAllModelsOutput;
  ctx: Context;
}) => {
  const { limit = DEFAULT_PAGE_SIZE, page, cursor, ...restInput } = input || {};
  const { take, skip } = getPagination(limit, page);
  const results = await getModels({
    input: { ...restInput, take, skip },
    user: ctx.user,
    select: {
      id: true,
      name: true,
      nsfw: true,
      meta: true,
      modelVersions:
        input.needsReview && ctx.user?.isModerator
          ? {
              select: { id: true, name: true, meta: true },
              where: { meta: { path: ['needsReview'], equals: true } },
              take: 1,
            }
          : false,
    },
  });

  // Same signal getModelsFeed acts on: getModels reports when the row
  // set it returned depends on who asked, which no cache key can express.
  if (results.isPrivate && ctx.cache) ctx.cache.canCache = false;

  const isModerator = ctx?.user?.isModerator;
  const parsedResults = {
    ...results,
    items: results.items.map(({ modelVersions = [], ...model }) => {
      const [version] = modelVersions;

      return {
        ...model,
        meta: model.meta ? filterModelMetaForClient(model.meta as ModelMeta, isModerator) : null,
        modelVersion: version
          ? {
              ...version,
              meta: version.meta
                ? filterSensitiveProfanityData(version.meta as ModelVersionMeta, isModerator)
                : null,
            }
          : undefined,
      };
    }),
  };
  return getPagingData(parsedResults, take, page);
};

export const getModelVersionsHandler = async ({ input }: { input: GetModelVersionsSchema }) => {
  try {
    const modelVersions = await getModelVersionsMicro(input);
    return modelVersions;
  } catch (error) {
    throw throwDbError(error);
  }
};

async function throwIfBlockedTags({
  tagsOnModels,
  isModerator,
}: {
  tagsOnModels: { id?: number; name: string }[];
  isModerator?: boolean;
}) {
  if (isModerator || !tagsOnModels.length) return;
  const blockedTags = await getCreationBlockedTags();
  if (!blockedTags.length) return;
  const blockedIds = new Set(blockedTags.map((t) => t.id));
  const blockedNames = new Set(blockedTags.map((t) => t.name));
  const offending = tagsOnModels.filter((tag) => {
    if (tag.id && blockedIds.has(tag.id)) return true;
    const name = tag.name?.toLowerCase().trim();
    return !!name && blockedNames.has(name);
  });
  if (!offending.length) return;
  throw throwBadRequestError(
    `The following tags can no longer be applied to models: ${offending
      .map((tag) => tag.name)
      .join(', ')}. Please remove them and try again.`
  );
}

export const upsertModelHandler = async ({
  input,
  ctx,
}: {
  input: ModelUpsertInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;
    const { nsfw, poi, minor, sfwOnly, availability } = input;

    if (nsfw && poi)
      throw throwBadRequestError('Mature content depicting actual people is not permitted.');

    if (nsfw && minor)
      throw throwBadRequestError('Mature content depicting minors is not permitted.');

    if (nsfw && sfwOnly)
      throw throwBadRequestError('Mature content on a model marked as SFW is not permitted.');

    if (availability === Availability.Private && !sfwOnly)
      throw throwBadRequestError('Private models must be set to SFW only.');

    // Check tags for multiple categories
    const { tagsOnModels } = input;
    if (tagsOnModels?.length) {
      const modelCategories = await getCategoryTags('model');
      const matchedTags = tagsOnModels.filter((tag) =>
        modelCategories.some((categoryTag) => categoryTag.name === tag.name)
      );

      if (matchedTags.length > 1)
        throw throwBadRequestError(
          `Model cannot have multiple categories. Please include only one from: ${matchedTags
            .map((tag) => tag.name)
            .join(', ')}`
        );

      await throwIfBlockedTags({ tagsOnModels, isModerator: ctx.user.isModerator });
    }

    const { gallerySettings } = await getUserSettings(userId);
    const model = await upsertModel({
      ...input,
      userId,
      isModerator: ctx.user.isModerator,
      impersonatedBy: ctx.impersonatedBy,
      reportListedViewer: reportListedViewerOf(ctx),
      gallerySettings: {
        ...gallerySettings,
        level:
          input.minor || input.sfwOnly
            ? modelBrowsingLevelLimit({ minor: !!input.minor, sfwOnly: !!input.sfwOnly })
            : gallerySettings?.level,
      },
      tracker: ctx.track,
    });
    if (!model) throw throwNotFoundError(`No model with id ${input.id as number}`);

    await ctx.track.modelEvent({
      type: input.id ? 'Update' : 'Create',
      modelId: model.id,
      nsfw: !getIsSafeBrowsingLevel(model.nsfwLevel),
    });

    if (input.id) await dataForModelsCache.refresh(input.id);

    return model;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const publishModelHandler = async ({
  input,
  ctx,
}: {
  input: PublishModelSchema;
  // Narrowed so `/api/mod/model/republish` can run the same path with its own actor and tracker.
  ctx: Pick<ProtectedContext, 'user' | 'track'>;
}) => {
  try {
    const model = await dbRead.model.findUnique({
      where: { id: input.id },
      select: { status: true, meta: true, nsfw: true, userId: true },
    });
    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);
    if (model.status === ModelStatus.Published)
      throw throwBadRequestError('Model is already published');

    const { isModerator } = ctx.user;
    if (!isModerator && constants.modPublishOnlyStatuses.includes(model.status))
      throw throwAuthorizationError('You are not authorized to publish this model');
    // The model's status says nothing about its versions: one a moderator took down while the
    // model stayed public must not come back because its id was in this list. Refused here, before
    // publishModelById's literal-rules scan, which writes; publishModelById re-checks under a lock.
    if (!isModerator && input.versionIds?.length) {
      const downed = await dbWrite.modelVersion.count({
        where: {
          id: { in: input.versionIds },
          modelId: input.id,
          status: { in: constants.modPublishOnlyStatuses },
        },
      });
      if (downed)
        throw throwAuthorizationError('You are not authorized to publish this model version');
    }

    const modelMeta = model.meta as ModelMeta | null;
    const republishing =
      model.status !== ModelStatus.Draft && model.status !== ModelStatus.Scheduled;
    const publishingVersions = await assertTrainingSourcePublishable({
      modelId: input.id,
      meta: modelMeta,
      ownerId: model.userId,
      callerId: ctx.user.id,
      versionIds: input.versionIds,
    });
    await assertNotCrossOwnerDuplicate({ modelId: input.id, ownerId: model.userId, isModerator });

    const updatedModel = await publishModelById({
      ...input,
      meta: (stored) => {
        const {
          needsReview,
          unpublishedReason,
          unpublishedAt,
          unpublishedBy,
          customMessage,
          ...rest
        } = stored || {};
        return withModelRulesClearance(rest, stored, isModerator);
      },
      republishing,
      enforceModelRules: !isModerator,
    });
    // Held for review: not published, so no publish side effects below.
    if (updatedModel.status === ModelStatus.UnpublishedViolation) return updatedModel;

    await recordModelRepublish({
      modelId: input.id,
      actorId: ctx.user.id,
      isModerator,
      republishing,
      status: updatedModel.status,
      priorMeta: modelMeta,
    }).catch(handleLogError);

    await queueModelEarlyAccessReindex({ id: updatedModel.id }).catch((e) => {
      console.error('Unable to update model early access deadline');
      console.error(e);
    });

    // Track event in the background
    ctx.track
      .modelEvent({
        type: 'Publish',
        modelId: input.id,
        nsfw: model.nsfw,
      })
      .catch(handleLogError);

    if (!input.publishedAt || input.publishedAt <= new Date()) {
      await eventEngine.processEngagement({
        userId: updatedModel.userId,
        type: 'published',
        entityType: 'model',
        entityId: updatedModel.id,
      });
    }

    // A scheduled publish skips this (status isn't Published yet) and the scheduled-publishing job
    // doesn't stamp either — the studio then just keeps offering its idempotent publish entry.
    if (updatedModel.status === ModelStatus.Published) {
      await stampPublishedTrainingRuns({
        ownerId: updatedModel.userId,
        callerId: ctx.user.id,
        modelId: updatedModel.id,
        modelMeta,
        versions: publishingVersions,
      });
    }

    await dataForModelsCache.refresh(input.id);

    return updatedModel;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throwDbError(error);
  }
};

export const unpublishModelHandler = async ({
  input,
  ctx,
}: {
  input: UnpublishModelSchema;
  ctx: ProtectedContext;
}) => {
  // The refund debits the creator's own account, so an impersonated session may not consent to it.
  if (input.refundEarlyAccess) assertNotImpersonating(ctx, ACTION_UNAVAILABLE_WHILE_IMPERSONATING);
  try {
    const { id } = input;
    const model = await dbRead.model.findUnique({
      where: { id },
      select: { nsfw: true },
    });
    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);

    const updatedModel = await unpublishModelById({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    });

    await ctx.track.modelEvent({
      type: 'Unpublish',
      modelId: id,
      nsfw: model.nsfw,
    });

    await dataForModelsCache.refresh(input.id);

    return updatedModel;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throwDbError(error);
  }
};

export const deleteModelHandler = async ({
  input,
  ctx,
}: {
  input: DeleteModelSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { id, permanently } = input;
    if (permanently && !ctx.user.isModerator) throw throwAuthorizationError();

    const deleteModel = permanently ? permaDeleteModelById : deleteModelById;
    const model = await deleteModel({ id, userId: ctx.user.id, isModerator: ctx.user.isModerator });
    if (!model) throw throwNotFoundError(`No model with id ${id}`);

    // The owner's own delete closes the appeal as deleted by its owner. A permanent delete leaves no
    // row to read `deletedBy` from. Any other delete, including a moderator's earlier one that this
    // call repeats, closes it quietly.
    const deletedByCaller =
      permanently || ('deletedBy' in model && model.deletedBy === ctx.user.id);
    if (model.userId === ctx.user.id && deletedByCaller)
      await closeAppealsDeletedByOwner({
        entityType: EntityType.Model,
        entityIds: [id],
        ownerId: ctx.user.id,
      });
    else await closeAppealsOnDeletedModel({ modelId: id });

    await ctx.track.modelEvent({
      type: permanently ? 'PermanentDelete' : 'Delete',
      modelId: model.id,
      nsfw: !getIsSafeBrowsingLevel(model.nsfwLevel),
    });

    await dataForModelsCache.refresh(id);

    return model;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throwDbError(error);
  }
};

/** WEBHOOKS CONTROLLERS */
export const getModelsWithVersionsHandler = async ({
  input,
  ctx,
}: {
  input: GetAllModelsOutput & { ids?: number[] };
  ctx: Context;
}) => {
  const { limit = DEFAULT_PAGE_SIZE, page, cursor, ...queryInput } = input;
  const { take, skip } = getPagination(limit, page);
  try {
    // TODO.manuel: Make this use the getModelsRaw instead...
    const rawResults = await getModels({
      input: { ...queryInput, take, skip },
      user: ctx.user,
      select: getAllModelsWithVersionsSelect,
      count: true,
    });

    const modelVersionIds = rawResults.items.flatMap(({ modelVersions }) =>
      modelVersions.map(({ id }) => id)
    );
    const images = await getImagesForModelVersion({
      modelVersionIds,
      imagesPerVersion: 10,
      include: [],
      excludedTagIds: input.excludedTagIds,
      excludedIds: input.excludedImageIds,
      excludedUserIds: input.excludedUserIds,
      user: ctx.user,
      browsingLevel: input.browsingLevel,
      pending: input.pending,
      ownerSeesHeld: isSessionOrFullUserKey(ctx),
      asModerator: actsAsModerator(ctx),
    });
    const modelIds = rawResults.items.map(({ id }) => id);
    const tagsOnModels = await modelTagCache.fetch(modelIds);

    // Get VAE version IDs from linked components
    const allVersionIds = rawResults.items.flatMap(({ modelVersions }) =>
      modelVersions.map((v) => v.id)
    );
    const vaeMap = await getLinkedVaeIds(allVersionIds);
    const vaeVersionIds = [...new Set(vaeMap.values())];
    const vaeFiles = vaeVersionIds.length ? await getVaeFiles({ vaeIds: vaeVersionIds }) : [];

    const metrics = await dbRead.modelMetric.findMany({
      where: { modelId: { in: modelIds } },
    });

    function getStatsForModel(modelId: number) {
      const stats = metrics.find((x) => x.modelId === modelId);
      return {
        downloadCount: stats?.downloadCount ?? 0,
        thumbsUpCount: stats?.thumbsUpCount ?? 0,
        thumbsDownCount: stats?.thumbsDownCount ?? 0,
        commentCount: stats?.commentCount ?? 0,
        tippedAmountCount: stats?.tippedAmountCount ?? 0,
      };
    }

    const results = {
      count: rawResults.count,
      items: rawResults.items.map(({ modelVersions, ...model }) => ({
        ...model,
        tags: tagsOnModels[model.id]?.tags.map((x) => x.name) ?? [],
        modelVersions: modelVersions.map(({ metrics, files, ...modelVersion }) => {
          const vaeVersionId = vaeMap.get(modelVersion.id);
          if (vaeVersionId) {
            const vaeFile = vaeFiles.filter((x) => x.modelVersionId === vaeVersionId);
            files.push(...vaeFile);
          }
          return {
            ...modelVersion,
            // `getModelVersionDetailsSelect` carries a raw Prisma `Decimal`
            // `licensingFee`; convert it to a number so the `...modelVersion`
            // spread never puts a Decimal on a tRPC response. superjson tolerates
            // a raw Decimal (silent string-coerce), but the phased devalue
            // migration would throw on it — this keeps the (currently unwired)
            // handler safe if it's ever re-attached to a router. Mirrors the
            // conversion in getModelHandler (model.controller.ts).
            licensingFee:
              modelVersion.licensingFee != null ? Number(modelVersion.licensingFee) : null,
            files,
            stats: {
              downloadCount: metrics[0]?.downloadCount ?? 0,
              thumbsUpCount: metrics[0]?.thumbsUpCount ?? 0,
              thumbsDownCount: metrics[0]?.thumbsDownCount ?? 0,
            },
            images: images
              .filter((image) => image.modelVersionId === modelVersion.id)
              .map(({ modelVersionId, name, userId, ...image }) => ({
                ...image,
              })),
          };
        }),
        stats: getStatsForModel(model.id),
      })),
    };

    return getPagingData(results, take, page);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getModelWithVersionsHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  const results = await getModelsWithVersionsHandler({
    input: {
      ids: [input.id],
      sort: ModelSort.HighestRated,
      favorites: false,
      hidden: false,
      period: 'AllTime',
      periodMode: 'published',
      browsingLevel: allBrowsingLevelsFlag,
    },
    ctx,
  });
  if (!results.items.length) throw throwNotFoundError(`No model with id ${input.id}`);

  return results.items[0];
};

// TODO - TEMP HACK for reporting modal
export const getModelReportDetailsHandler = async ({ input: { id } }: { input: GetByIdInput }) => {
  try {
    return await dbRead.model.findUnique({
      where: { id },
      select: { userId: true, reportStats: { select: { ownershipPending: true } } },
    });
  } catch (error) {}
};

const additionalFiles: { [k in ModelFileType]?: ResourceType } = {
  Config: 'CheckpointConfig',
  VAE: 'VAE',
  Negative: 'TextualInversion',
};
export const getDownloadCommandHandler = async ({
  input: { modelId, modelVersionId, type, format },
  ctx,
}: {
  input: GetDownloadSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const fileWhere: Prisma.ModelFileWhereInput = {};
    if (type) fileWhere.type = type;
    if (format) fileWhere.metadata = { path: ['format'], equals: format };
    if (!ctx.user?.isModerator) fileWhere.NOT = failedScanFileWhere;

    const modelVersion = await dbRead.modelVersion.findFirst({
      where: { modelId, id: modelVersionId },
      select: {
        id: true,
        status: true,
        model: {
          select: {
            id: true,
            name: true,
            type: true,
            status: true,
            userId: true,
            mode: true,
            nsfw: true,
            poi: true,
          },
        },
        usageControl: true,
        flags: true,
        // images: {
        //   select: {
        //     image: { select: { url: true } },
        //   },
        //   orderBy: prioritizeSafeImages
        //     ? [{ image: { nsfw: 'asc' } }, { index: 'asc' }]
        //     : [{ index: 'asc' }],
        //   take: 1,
        // },
        name: true,
        trainedWords: true,
        createdAt: true,
        files: {
          where: fileWhere,
          select: {
            id: true,
            url: true,
            name: true,
            type: true,
            metadata: true,
            visibility: true,
            replacedAt: true,
            hashes: { select: { hash: true }, where: { type: 'SHA256' } },
          },
        },
      },
      orderBy: { index: 'asc' },
    });
    if (!modelVersion) throw throwNotFoundError();
    // Matches the download route: a deleted or taken-down model is moderators-only, and that is
    // decided before any other refusal.
    if ((isModelDeleted(modelVersion) || isModelTakenDown(modelVersion)) && !ctx.user?.isModerator)
      throw throwNotFoundError();
    // As the download route: a POI model's files go only to its owner and moderators.
    if (
      !canViewPoiModel(
        modelVersion.model.poi,
        modelVersion.model.userId,
        ownerOrModeratorViewer(ctx)
      )
    )
      throw throwNotFoundError();
    const canDownload =
      modelVersion.model.mode !== ModelModifier.Archived &&
      (ctx.user?.isModerator ||
        isVersionPublished(modelVersion) ||
        modelVersion.model.userId === ctx.user?.id);
    if (!canDownload) throw throwNotFoundError();
    // After the not-found gates, so a caller who can't see the version can't learn it is locked.
    if (isVersionWeightsLocked(modelVersion))
      throw throwAuthorizationError('Downloads are locked for this version');

    const isOwner = ctx.user?.id === modelVersion.model.userId;
    const isOwnerOrMod = isOwner || !!ctx.user?.isModerator;
    const isDownloadable =
      modelVersion.usageControl === ModelUsageControl.Download ||
      isOwnerOrMod ||
      isVersionDownloadableFor({
        usageControl: modelVersion.usageControl,
        isOwnerOrMod,
        holdsDownload: holdsDownloadGrant(
          await getModelVersionAccessPermissions(ctx.user.id, modelVersion.id)
        ),
      });

    if (!isDownloadable) {
      throw throwAuthorizationError();
    }

    const [access] = await hasEntityAccess({
      entityType: 'ModelVersion',
      entityIds: [modelVersion.id],
      userId: ctx.user.id,
    });
    if (
      !access ||
      !access.hasAccess ||
      (access.permissions & EntityAccessPermission.EarlyAccessDownload) === 0
    ) {
      throw throwAuthorizationError();
    }

    const { model } = modelVersion;
    // The files the download route offers: model files only, never a replaced one, and only Public
    // ones to anyone but the owner and moderators.
    const files = modelVersion.files.filter(
      (f) =>
        f.type !== 'Training Data' &&
        !f.replacedAt &&
        (isOwner || ctx.user?.isModerator || f.visibility === 'Public')
    );
    const castedFiles = files as Array<
      Omit<(typeof files)[number], 'metadata'> & { metadata: FileMetadata }
    >;

    const file =
      type != null || format != null
        ? castedFiles[0]
        : getPrimaryFile(castedFiles, {
            metadata: ctx.user?.filePreferences,
          });
    if (!file) throw throwNotFoundError();

    // The lock protects the bytes, not the row: a file sharing a locked version's url is refused here
    // too, the additional files included.
    const sentUrls = [
      file,
      ...Object.keys(additionalFiles).map((t) => files.find((f) => f.type === t)),
    ]
      .filter((f) => !!f)
      .map((f) => f.url);
    if (await isWeightsLockedStorageKey(...sentUrls))
      throw throwAuthorizationError('Downloads are locked for this version');

    const now = new Date();

    if (isDownloadable) {
      // Best not to track for versions that are not downloadable.
      // Safer for us.
      if (countsAsPublicDownload(ctx.user))
        ctx.track.modelVersionEvent({
          type: 'Download',
          modelId: modelVersion.model.id,
          modelVersionId: modelVersion.id,
          nsfw: modelVersion.model.nsfw,
          time: now,
        });

      // Bust the downloads cache so the user sees their download immediately
      if (ctx.user?.id) {
        bustUserDownloadsCache(ctx.user.id).catch(() => {
          // ignore
        });
      }
    }

    // Named as the download route names it; a call with no request is a civitai.com one.
    const showSfwFace = !ctx.req || downloadNameShowsSfwFace(ctx.req);
    const served = await getServedModelNames(
      [model.id],
      apiModelFaceSite(showSfwFace),
      showSfwFace
    );
    const modelName = served.models.get(model.id) ?? model.name;
    const nameFile = (f: (typeof files)[number]) =>
      servedModelFileName(
        { modelId: model.id, model, modelVersion, file: f, versionFiles: files },
        served
      );

    const fileName = nameFile(file);
    const { url } = await resolveDownloadUrl(file.id, file.url, fileName, {
      caller: 'link',
      actor: resolveActorFor(ctx.user),
    });

    const commands: CommandResourcesAdd[] = [];
    commands.push({
      type: 'resources:add',
      resource: {
        type: model.type,
        hash: file.hashes[0].hash,
        name: fileName,
        modelName,
        modelVersionName: modelVersion.name,
        // previewImage: modelVersion.images[0]?.image?.url,
        url,
      },
    });

    // Add additional files
    for (const [type, resourceType] of Object.entries(additionalFiles)) {
      const additionalFile = files.find((f) => f.type === type);
      if (!additionalFile) continue;

      const additionalFileName = nameFile(additionalFile);
      commands.push({
        type: 'resources:add',
        resource: {
          type: resourceType,
          hash: additionalFile.hashes[0].hash,
          name: additionalFileName,
          modelName,
          modelVersionName: modelVersion.name,
          url: (
            await resolveDownloadUrl(additionalFile.id, additionalFile.url, additionalFileName, {
              caller: 'link',
              actor: resolveActorFor(ctx.user),
            })
          ).url,
        },
      });
    }

    return { commands };
  } catch (error) {
    throwDbError(error);
  }
};

export const getModelDetailsForReviewHandler = async ({
  input: { id },
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  try {
    const model = getModel({
      id,
      user: ctx.user,
      select: {
        poi: true,
        modelVersions: {
          select: { id: true, name: true },
        },
      },
    });
    if (!model) throw throwNotFoundError();
    return model;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const restoreModelHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  if (!ctx.user.isModerator) throw throwAuthorizationError();

  try {
    const model = await restoreModelById({ ...input });
    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);

    await modelsSearchIndex.queueUpdate([
      { id: input.id, action: SearchIndexUpdateQueueAction.Update },
    ]);

    await dataForModelsCache.refresh(input.id);

    return model;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const getMyDraftModelsHandler = async ({
  input,
  ctx,
}: {
  input: GetAllSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;
    const results = await getDraftModelsByUserId({
      ...input,
      userId,
      ownerView: isSessionOrFullUserKey(ctx),
      // NOTE: `_count: { select: { modelVersions: true } }` is intentionally NOT
      // selected here. Prisma compiles that per-row aggregate into a LEFT JOIN
      // against a subquery that GROUPs the ENTIRE ModelVersion table (Postgres
      // does not push the `Model.id IN (...)` filter into the grouped derived
      // table) — ~1.17M rows -> ~909k groups -> ~1344ms just to attach a version
      // count to the ~20 requested models. We instead derive the count below from
      // the length of the FULL `modelVersions` array already selected here (no
      // `where`/`take`), so it equals the total version count at zero DB cost.
      select: {
        id: true,
        name: true,
        type: true,
        createdAt: true,
        status: true,
        updatedAt: true,
        modelVersions: {
          select: {
            id: true,
            name: true,
            status: true,
            publishedAt: true,
            _count: {
              select: { files: true, posts: { where: { userId, publishedAt: { not: null } } } },
            },
          },
        },
      },
    });

    return {
      ...results,
      items: results.items.map((model) => ({
        ...model,
        // The FULL (unfiltered, no `where`/`take`) `modelVersions` array is
        // already selected above for the frontend's `.some(...)` checks, so its
        // length IS the total version count — no extra DB round-trip. (The
        // training handler DOES need the helper: its versions array is
        // status-filtered, so `.length` there would undercount.)
        _count: { modelVersions: model.modelVersions.length },
      })),
    };
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getMyTrainingModelsHandler = async ({
  input,
  ctx,
}: {
  input: GetMyTrainingModelsSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;
    const results = await getTrainingModelsByUserId({
      ...input,
      userId,
      select: {
        id: true,
        trainingDetails: true,
        trainingStatus: true,
        trainedWords: true,
        name: true,
        createdAt: true,
        updatedAt: true,
        flags: true,

        model: {
          select: {
            id: true,
            name: true,
            status: true,
            mode: true,
            // `_count: { select: { modelVersions: true } }` intentionally
            // omitted — see getMyDraftModelsHandler: Prisma compiles it to a
            // full-table grouped subquery (~1344ms) instead of pushing the id
            // filter down. Attached below via a batched, index-only groupBy.
          },
        },

        files: {
          select: {
            id: true,
            url: true,
            type: true,
            metadata: true,
            sizeKB: true,
            dataPurged: true,
          },
          where: { type: { equals: 'Training Data' }, deletedAt: null },
        },
      },
    });

    // Batched, pushed-down replacement for the per-row `model._count.modelVersions`.
    // Multiple returned training versions can share a model — the helper dedupes.
    //
    // Route the count through the SAME db handle the list read used:
    // getTrainingModelsByUserId reads its list via getDbWithoutLag(
    // 'userTrainingModels', userId), which returns the PRIMARY during the
    // post-write no-lag window. Calling it here with identical args yields that
    // same handle in-request, so the count and the list are read from one source.
    // A lagged-replica count that disagreed with a primary list read would
    // mislead UserTrainingModels.tsx, which gates a DESTRUCTIVE delete (whole
    // model vs. a single version) on `_count.modelVersions > 1`.
    const db = await getDbWithoutLag('userTrainingModels', userId);
    const versionCountByModelId = await getModelVersionCountsByModelId(
      results.items.map((item) => item.model.id),
      db
    );

    // Live state for every run still inside the orchestrator's 30-day retention window; older
    // rows, and every row when the flag is off or the orchestrator is unreachable, fall through
    // to the stored copy. Note the asymmetry this creates: `trainingStatus` filtering and the
    // total count are still computed in SQL from the stored value, so a row whose live status
    // has moved on can display a status outside the active filter. Fixing that needs
    // orchestrator-side filtering — see docs/features/training-orchestrator-source-of-truth.md.
    const overlay = ctx.features.trainingOrchestratorState
      ? await getTrainingWorkflowOverlay({
          userId,
          ctx,
          refs: collectTrainingWorkflowRefs(results.items),
        })
      : emptyTrainingOverlay();

    return {
      ...results,
      items: results.items.map((item) => {
        // `flags` is read only to apply the weights lock and kept out of the response.
        const { flags, ...version } = applyTrainingWorkflowOverlay(item, overlay);
        const ownerFiles = trainingDataOwnerView(version.files);
        return {
          ...version,
          files:
            isVersionWeightsLocked({ flags }) ||
            (isModelDeletedOrTakenDown(item.model) && !ctx.user.isModerator)
              ? withoutEpochUrls(ownerFiles)
              : ownerFiles,
          model: {
            ...item.model,
            _count: { modelVersions: versionCountByModelId.get(item.model.id) ?? 0 },
          },
        };
      }),
    };
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getAvailableTrainingModelsHandler = async ({
  input: { take },
  ctx,
}: {
  input: LimitOnly;
  ctx: ProtectedContext;
}) => {
  try {
    return await dbRead.model.findMany({
      where: {
        userId: ctx.user.id,
        uploadType: ModelUploadType.Trained,
        status: { notIn: [ModelStatus.Deleted] },
      },
      select: {
        id: true,
        name: true,
        modelVersions: {
          select: {
            id: true,
            trainingDetails: true,
            baseModel: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
      take,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const reorderModelVersionsHandler = async ({
  input,
}: {
  input: ReorderModelVersionsSchema;
}) => {
  try {
    const model = await updateModelById({
      id: input.id,
      data: {
        modelVersions: {
          update: input.modelVersions.map((modelVersion, index) => ({
            where: { id: modelVersion.id },
            data: { index },
          })),
        },
      },
    });

    await modelsSearchIndex.queueUpdate([
      { id: input.id, action: SearchIndexUpdateQueueAction.Update },
    ]);

    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);

    await dataForModelsCache.refresh(input.id);

    return model;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const toggleModelLockHandler = async ({ input }: { input: ToggleModelLockInput }) => {
  try {
    await toggleLockModel(input);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const setModelMinorHandler = async ({
  input,
  ctx,
}: {
  input: SetModelMinorInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await setModelMinor({
      ...input,
      userId: ctx.user.id,
      tracker: ctx.track,
      isModerator: ctx.user.isModerator,
      recordTextScanRuling: true,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const setModelPoiHandler = async ({
  input,
  ctx,
}: {
  input: SetModelPoiInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await setModelPoi({
      ...input,
      userId: ctx.user.id,
      tracker: ctx.track,
      isModerator: ctx.user.isModerator,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const setModelSfwOnlyHandler = async ({
  input,
  ctx,
}: {
  input: SetModelSfwOnlyInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await setModelSfwOnly({
      ...input,
      userId: ctx.user.id,
      tracker: ctx.track,
      isModerator: ctx.user.isModerator,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const requestReviewHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    const model = await dbRead.model.findUnique({
      where: { id: input.id },
      select: {
        id: true,
        name: true,
        status: true,
        type: true,
        uploadType: true,
        userId: true,
      },
    });
    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);
    const assertReviewable = (status: ModelStatus | undefined) => {
      if (status !== ModelStatus.UnpublishedViolation)
        throw throwBadRequestError(
          'Cannot request a review for this model because it is not in the correct status'
        );
    };
    assertReviewable(model.status);

    // Deliberately not upsertModel: this only sets meta, and routing it through the full
    // upsert ran the non-moderator profanity filter over the model name.
    const updatedModel = await updateModelById({
      id: model.id,
      data: {},
      meta: (stored, row) => {
        assertReviewable(row?.status);
        return { ...stored, needsReview: true };
      },
    });

    return updatedModel;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const declineReviewHandler = async ({
  input,
  ctx,
}: {
  input: DeclineReviewSchema;
  ctx: ProtectedContext;
}) => {
  try {
    if (!ctx.user.isModerator) throw throwAuthorizationError();

    const model = await dbRead.model.findUnique({
      where: { id: input.id },
      select: {
        id: true,
        name: true,
        status: true,
        type: true,
        uploadType: true,
        meta: true,
        userId: true,
      },
    });
    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);

    const assertDeclinable = (status: ModelStatus | undefined, meta: ModelMeta | null) => {
      if (status !== ModelStatus.UnpublishedViolation && !meta?.needsReview)
        throw throwBadRequestError(
          'Cannot decline a review for this model because it is not in the correct status'
        );
    };
    assertDeclinable(model.status, model.meta as ModelMeta | null);

    const updatedModel = await updateModelById({
      id: model.id,
      data: {},
      meta: (stored, row) => {
        assertDeclinable(row?.status, stored);
        return {
          ...stored,
          declinedReason: input.reason,
          declinedAt: new Date().toISOString(),
          needsReview: false,
        };
      },
    });
    await trackModActivity(ctx.user.id, {
      entityType: 'model',
      entityId: model.id,
      activity: 'review',
    });

    return updatedModel;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const changeModelModifierHandler = async ({
  input,
  ctx,
}: {
  input: ChangeModelModifierSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { id, mode } = input;
    // If changing to takenDown, only moderators can do it
    if (mode === ModelModifier.TakenDown && !ctx.user.isModerator) throw throwAuthorizationError();

    // Checked on the early read to fail fast, and again on the locked row: a takedown that lands in
    // between must not be undone by the owner's change.
    const assertModeChange = (current: ModelModifier | null | undefined) => {
      if (current === mode) throw throwBadRequestError(`Model is already ${String(mode)}`);
      // Only moderators move a model off a takedown.
      if (current === ModelModifier.TakenDown && !ctx.user.isModerator)
        throw throwAuthorizationError();
    };
    const model = await getModel({ id, select: { id: true, mode: true } });
    if (!model) throw throwNotFoundError(`No model with id ${id}`);
    assertModeChange(model.mode);

    const updatedModel = await updateModelById({
      id,
      data: { mode },
      meta: (stored, row) => {
        assertModeChange(row?.mode);
        const { archivedAt, takenDownAt, archivedBy, takenDownBy, ...restMeta } = stored || {};
        if (mode === ModelModifier.Archived)
          return { ...restMeta, archivedAt: new Date().toISOString(), archivedBy: ctx.user.id };
        if (mode === ModelModifier.TakenDown)
          return { ...restMeta, takenDownAt: new Date().toISOString(), takenDownBy: ctx.user.id };
        return restMeta;
      },
    });

    if (mode === ModelModifier.Archived || mode === ModelModifier.TakenDown) {
      await ctx.track.modelEvent({
        type: mode === ModelModifier.Archived ? 'Archive' : 'Takedown',
        modelId: updatedModel.id,
        nsfw: true,
      });
    }

    return updatedModel;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

// #region [associated models]
export const findResourcesToAssociateHandler = async ({
  input,
}: {
  input: FindResourcesToAssociateSchema;
  ctx: Context;
}) => {
  try {
    const { cursor, ...modelInput } = getAllModelsSchema.parse(input);
    const articleInput = getInfiniteArticlesSchema.parse(input);

    const [{ items: models }, { items: articles }] = await Promise.all([
      getModels({
        input: { ...modelInput, take: modelInput.limit },
        select: associatedResourceSelect,
      }),
      getArticles({ ...articleInput, asModerator: false }),
    ]);

    return { models, articles };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

// Used to get the associated resources for a model
type AssociatedResourceData = AsyncReturnType<typeof getAssociatedResourcesCardDataHandler>;
type AssociatedResourceCardData = AssociatedResourceData[number];
export type AssociatedResourceModelCardData = Extract<
  AssociatedResourceCardData,
  { resourceType: 'model' }
>;
export type AssociatedResourceArticleCardData = Extract<
  AssociatedResourceCardData,
  { resourceType: 'article' }
>;
/**
 * Associated-resource card images: a minor or SFW-only model's showcase held at its gallery level
 * (its owner and moderators see it whole on a session or full key, as in the gallery), then the
 * viewer's poi and minor settings, which `getModelsRaw` resolved onto the model input.
 */
async function associatedCardImages<
  I extends {
    modelVersionId: number;
    nsfwLevel: number;
    userId: number;
    poi?: boolean | null;
    minor?: boolean | null;
  }
>(
  images: I[],
  models: {
    id: number;
    minor?: boolean;
    sfwOnly?: boolean;
    user: { id: number };
    modelVersions: { id: number }[];
  }[],
  opts: {
    viewer?: SessionUser;
    exempt: boolean;
    disablePoi?: boolean;
    disableMinor?: boolean;
  }
) {
  const exemptViewer = opts.exempt ? opts.viewer : undefined;
  let shown = images;
  if (!exemptViewer?.isModerator) {
    const byVersion: Record<number, { images: I[] }> = {};
    for (const image of images)
      (byVersion[image.modelVersionId] ??= { images: [] }).images.push(image);
    const ownedVersions = new Set(
      models
        .filter((model) => exemptViewer && model.user.id === exemptViewer.id)
        .flatMap((model) => model.modelVersions.map((version) => version.id))
    );
    const held = await holdShowcaseImages(
      byVersion,
      new Map(
        models.flatMap((model) =>
          model.modelVersions.map(
            (version) =>
              [
                version.id,
                { modelId: model.id, minor: model.minor, sfwOnly: model.sfwOnly },
              ] as const
          )
        )
      )
    );
    shown = Object.entries(held).flatMap(([versionId, entry]) =>
      ownedVersions.has(Number(versionId)) ? byVersion[Number(versionId)].images : entry.images
    );
  }
  return filterImagesForViewer(shown, {
    browsingLevel: allBrowsingLevelsFlag,
    disablePoi: opts.disablePoi,
    disableMinor: opts.disableMinor,
    viewer: exemptViewer,
  });
}

/**
 * Each model's picked cover, by model id, where it passes every rule the card's own image does.
 * `getCoverImages` reads for no viewer, so the level and excluded tags are applied here as
 * `getImagesForModelVersion` applies them, and the rest by `associatedCardImages`.
 */
async function associatedCardCovers(
  models: AsyncReturnType<typeof getModelsRaw>['items'],
  shownImages: ImagesForModelVersions[],
  {
    imageRead,
    ...opts
  }: Parameters<typeof associatedCardImages>[2] & {
    /** What the cards' own images were read with. */
    imageRead: Omit<Parameters<typeof getImagesForModelVersion>[0], 'modelVersionIds'>;
  }
) {
  const { browsingLevel, excludedTagIds } = imageRead;
  const showSfwFace = showsSfwFace(browsingLevel);
  const modelVersionImages: Record<number, { images: ImagesForModelVersions[] }> = {};
  for (const image of shownImages)
    (modelVersionImages[image.modelVersionId] ??= { images: [] }).images.push(image);
  const picked = await getCoverImages({
    covers: models.map((model) => {
      const coverId = pickCoverImageId(model, showSfwFace);
      return {
        modelId: model.id,
        ownerId: model.user.id,
        shownVersionId: model.modelVersions[0]?.id,
        coverId,
        site: siteForCoverId(model, coverId),
      };
    }),
    modelVersionImages,
    sameVersionOnly: false,
  });

  // The cache behind an owner's cover can predate a re-rating, so the cover is read again as the
  // card's own image is. A community cover's state is already read live.
  const cached = models.flatMap((model) => {
    const cover = picked.get(model.id);
    return cover && cover.userId === model.user.id && !shownImages.includes(cover) ? [cover] : [];
  });
  const live = cached.length
    ? await getImagesForModelVersion({
        ...imageRead,
        modelVersionIds: cached.map((cover) => cover.modelVersionId),
        imageIds: cached.map((cover) => cover.id),
      })
    : [];
  for (const [modelId, cover] of picked) {
    if (!cached.includes(cover)) continue;
    const row = live.find((image) => image.id === cover.id);
    if (row) picked.set(modelId, { ...row, tags: cover.tags });
    else picked.delete(modelId);
  }

  const level = onlySelectableLevels(browsingLevel ?? 0) || allBrowsingLevelsFlag;
  const candidates = models.flatMap((model) => {
    const cover = picked.get(model.id);
    const version = model.modelVersions[0];
    if (!cover || !version) return [];
    if (!shownImages.includes(cover)) {
      if (!Flags.intersects(cover.nsfwLevel, level)) return [];
      if (
        excludedTagIds?.length &&
        cover.userId !== opts.viewer?.id &&
        !cover.tags?.every((id) => !excludedTagIds.includes(id))
      )
        return [];
    }
    // Held as the shown version's, whichever version it was posted on.
    return [{ ...cover, modelVersionId: version.id }];
  });
  const passed = new Set(
    (await associatedCardImages(candidates, models, opts)).map((image) => image.modelVersionId)
  );

  const covers = new Map<number, ImagesForModelVersions>();
  for (const model of models) {
    const cover = picked.get(model.id);
    if (!cover || !passed.has(model.modelVersions[0]?.id)) continue;
    // The card's own images carry no tags.
    const { tags, ...image } = cover;
    covers.set(model.id, image);
  }
  return covers;
}

export const getAssociatedResourcesCardDataHandler = async ({
  input,
  ctx,
}: {
  input: GetAssociatedResourcesInput & UserPreferencesInput;
  ctx: Context;
}) => {
  try {
    const { fromId, type, ...userPreferences } = input;
    const { user } = ctx;
    const useNext = await nextCoverageEnabled();
    const { kyselyRead } = await loadKyselyDb();
    const associatedResources = await readModelAssociationTargetsViaKysely(kyselyRead, {
      fromModelId: fromId,
      type,
    });

    let resourcesIds = associatedResources.map(({ toModelId, toArticleId }) =>
      toModelId
        ? { id: toModelId, resourceType: 'model' as const }
        : { id: toArticleId, resourceType: 'article' as const }
    );

    // Paid, host-accepted model promotions go in together from the second slot. The
    // viewer's own level and hidden lists still apply to them below, like any other card.
    const sponsored =
      type === 'Suggested'
        ? await getSponsoredModels({ modelId: fromId, features: ctx.features }).catch(() => [])
        : [];
    const sponsoredLevels = new Map(
      sponsored.map(({ modelId, servingLevel }) => [modelId, servingLevel])
    );
    if (sponsored.length) {
      // Organic copies are dropped, as in the gallery, so the card a buyer paid
      // for is the one in the sponsored slot.
      resourcesIds = resourcesIds.filter(
        ({ id, resourceType }) => resourceType !== 'model' || !id || !sponsoredLevels.has(id)
      );
      resourcesIds.splice(
        sponsoredSlotIndex(0, resourcesIds.length),
        0,
        ...sponsored.map(({ modelId }) => ({ id: modelId, resourceType: 'model' as const }))
      );
    }

    if (!resourcesIds.length) return [];

    const modelResources = resourcesIds
      .filter(({ resourceType }) => resourceType === 'model')
      .map(({ id }) => id);
    const articleShown = await shownAssociatedArticleIds(
      resourcesIds
        .filter(({ resourceType }) => resourceType === 'article')
        .map(({ id }) => id)
        .filter(isDefined),
      ...associatedResourcesReadersOf(ctx),
      input.browsingLevel
    );
    if (articleShown.regionDependent) keepAnswerOutOfEdgeCache(ctx);
    const articleResources = [...articleShown.shown];

    const period = MetricTimeframe.AllTime;
    const { cursor, ...modelInput } = getAllModelsSchema.parse({
      ...userPreferences,
      ids: modelResources,
      period,
    });
    const articleInput = getInfiniteArticlesSchema.parse({
      ...userPreferences,
      ids: articleResources,
      period,
    });

    const { items: models } =
      modelResources?.length > 0
        ? await getModelsRaw({
            user,
            ownerView: isSessionOrFullUserKey(ctx),
            input: modelInput,
            domain: getRequestBoardDomainColor(ctx.req),
            site: modelFaceReader(ctx).site,
          })
        : { items: [] };

    const { items: articles } =
      articleResources?.length > 0
        ? await getArticles({
            ...articleInput,
            sessionUser: user,
            asModerator: actsAsModerator(ctx),
          })
        : { items: [] };

    const modelVersionIds = models.flatMap((m) => m.modelVersions).map((m) => m.id);
    const imageRead = {
      excludedTagIds: modelInput.excludedTagIds,
      excludedIds: input.excludedImageIds,
      excludedUserIds: modelInput.excludedUserIds,
      user,
      pending: modelInput.pending,
      ownerSeesHeld: isSessionOrFullUserKey(ctx),
      asModerator: actsAsModerator(ctx),
      browsingLevel: modelInput.browsingLevel,
    };
    const images = !!modelVersionIds.length
      ? await getImagesForModelVersion({ ...imageRead, modelVersionIds })
      : [];
    const cardImageOpts = {
      viewer: user,
      exempt: isSessionOrFullUserKey(ctx),
      disablePoi: modelInput.disablePoi,
      disableMinor: modelInput.disableMinor,
    };
    const shownImages = await associatedCardImages(images, models, cardImageOpts);
    const covers = await associatedCardCovers(models, shownImages, {
      ...cardImageOpts,
      imageRead,
    });

    const associatedSfwOnly = !!ctx.features.isGreen;
    // `modelVersionAlias` is omitted here: these versions come from
    // `dataForModelsCache`, which doesn't carry `meta`. An aliased cover version
    // surfaced as an associated resource therefore fails closed (no Create
    // button) rather than inflating the shared cache to resolve its alias.
    const associatedGenStates = await resolveCanGenerateForVersions(
      models.flatMap((m) => {
        const v = m.modelVersions[0];
        return v
          ? [
              {
                id: v.id,
                status: v.status,
                availability: v.availability,
                baseModel: v.baseModel,
                ...coveragePair(v, useNext),
                modelUserId: m.user.id,
                modelType: m.type,
                flags: v.flags,
              },
            ]
          : [];
      }),
      {
        user: { id: user?.id, isModerator: user?.isModerator },
        sfwOnly: associatedSfwOnly,
        wildcardsEnabled: !!ctx?.features.wildcards,
      }
    );

    // Flag-gated (#3266 A/B): when `modelMetricPrivacyReadtime` is OFF, skip the
    // batched owner-settings query + `getValidCreatorMembershipMap` and emit raw
    // metrics. Evaluated once per request off the memoized per-request flag object.
    const metricPrivacyEnabled = !!ctx.features.modelMetricPrivacyReadtime;
    const assocIsMod = !!user?.isModerator;
    let assocOwnerSettingsMap = new Map<number, unknown>();
    let assocMembershipMap = new Map<number, boolean>();
    if (metricPrivacyEnabled) {
      const assocOwnerIds = [...new Set(models.map((m) => m.user.id))];
      // Cache-backed per-owner metric-privacy DEFAULT flags — see the feed path in
      // getModelsRaw; avoids deserializing every owner's full `settings` blob per request.
      assocOwnerSettingsMap = await getUserMetricPrivacyDefaultsMap(assocOwnerIds);
      const assocMembershipCandidates = new Set<number>();
      for (const m of models) {
        const ownerId = m.user.id;
        if (assocIsMod || ownerId === user?.id) continue;
        const defHidden = getUserMetricPrivacyDefaults(assocOwnerSettingsMap.get(ownerId));
        if (anyMetricHidden(getMetaMetricPrivacy(m.metricPrivacy)) || anyMetricHidden(defHidden))
          assocMembershipCandidates.add(ownerId);
      }
      assocMembershipMap = await getValidCreatorMembershipMap([...assocMembershipCandidates]);
    }

    const completeModels = models
      .map(({ hashes, modelVersions, rank, tagsOnModels, metricPrivacy, ...model }) => {
        const [version] = modelVersions;
        if (!version) return null;
        const versionImages = hoistCoverImage(
          shownImages.filter((i) => i.modelVersionId === version.id),
          covers.get(model.id)
        );
        const showImageless =
          (user?.isModerator || model.user.id === user?.id) &&
          (modelInput.user || modelInput.username);
        if (!versionImages.length && !showImageless) return null;
        const canGenerate = associatedGenStates.get(version.id)?.canGenerate ?? false;

        const isOwner = assocIsMod || model.user.id === user?.id;
        const hiddenMetrics = gateHiddenMetrics(metricPrivacyEnabled, () =>
          resolveModelHiddenMetrics({
            modelMeta: metricPrivacy,
            userSettings: assocOwnerSettingsMap.get(model.user.id),
            isOwnerOrModerator: isOwner,
            hasValidMembership: assocMembershipMap.get(model.user.id) ?? false,
          })
        );

        return {
          ...model,
          tags: tagsOnModels.map(({ tagId }) => tagId),
          hashes: hashes.map((h) => h.toLowerCase()),
          hiddenMetrics,
          rank: {
            downloadCount: hiddenMetrics.downloads ? null : rank?.downloadCountAllTime ?? 0,
            thumbsUpCount: rank?.thumbsUpCountAllTime ?? 0,
            thumbsDownCount: rank?.thumbsDownCountAllTime ?? 0,
            commentCount: rank?.commentCountAllTime ?? 0,
            collectedCount: rank?.collectedCountAllTime ?? 0,
            tippedAmountCount: hiddenMetrics.buzz ? null : rank?.tippedAmountCountAllTime ?? 0,
          },
          images: !isModelWithheld(model) ? (versionImages as typeof images) : [],
          canGenerate,
          version,
        };
      })
      .filter(isDefined);

    const hiddenUsers = await Promise.all([
      HiddenUsers.getCached({ userId: ctx.user?.id }),
      BlockedByUsers.getCached({ userId: ctx.user?.id }),
      BlockedUsers.getCached({ userId: ctx.user?.id }),
    ]);
    const excludedUserIds = [...new Set(hiddenUsers.flat().map((u) => u.id))];

    return resourcesIds
      .map(({ id, resourceType }) => {
        switch (resourceType) {
          case 'article':
            const article = articles.find((article) => article.id === id);
            if (!article) return null;
            if (excludedUserIds.includes(article.user.id)) return null;

            return { resourceType: 'article' as const, ...article };
          case 'model':
            const model = completeModels.find((model) => model.id === id);
            if (!model) return null;
            if (excludedUserIds.includes(model.user.id)) return null;
            const servingLevel = sponsoredLevels.get(model.id);
            const isSponsored = servingLevel !== undefined;
            // A buyer who re-rates their model above what the page may show ends
            // their own run.
            if (isSponsored && (!model.nsfwLevel || !Flags.hasFlag(servingLevel, model.nsfwLevel)))
              return null;

            return { resourceType: 'model' as const, ...model, sponsored: isSponsored };
        }
      })
      .filter(isDefined);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};
// #endregion
/** Per matched hash, whether a model the caller does not own already has a file with it. */
export const getModelByHashesHandler = ({
  input,
  ctx,
}: {
  input: ModelByHashesInput;
  ctx: ProtectedContext;
}) => findHashOwnership({ hashes: input.hashes, userId: ctx.user.id });

export async function getSimpleModelsInfiniteHandler({
  input,
  ctx,
}: {
  input: GetSimpleModelsInfiniteSchema;
  ctx: ProtectedContext;
}) {
  try {
    const { limit = 100, query, userId } = input;
    const { id: sessionUserId } = ctx.user;
    if (userId !== sessionUserId) throw throwAuthorizationError();

    const models = await dbRead.model.findMany({
      take: limit,
      where: {
        userId,
        name: query ? { contains: query, mode: 'insensitive' } : undefined,
        status: { not: ModelStatus.Deleted },
      },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });

    return models;
  } catch (error) {
    throw throwDbError(error);
  }
}

export async function getModelTemplateFieldsHandler({
  input,
  ctx,
}: {
  input: GetModelTemplateFieldsInput;
  ctx: ProtectedContext;
}) {
  try {
    const { id: userId } = ctx.user;
    const omit = new Set(input.omit);

    const model = await getModel({
      id: input.id,
      select: {
        description: true,
        type: true,
        checkpointType: true,
        allowCommercialUse: true,
        allowDerivatives: true,
        allowDifferentLicense: true,
        allowNoCredit: true,
        nsfw: true,
        poi: true,
        tagsOnModels: {
          select: {
            tag: { select: { id: true, name: true, isCategory: true, unlisted: true } },
          },
        },
        userId: true,
        modelVersions: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: {
            baseModel: true,
            baseModelType: true,
            settings: true,
            monetization: true,
            requireAuth: true,
            clipSkip: true,
          },
        },
      },
    });
    if (!model || model.userId !== userId) throw throwNotFoundError(`No model with id ${input.id}`);

    const modelCategories = await getCategoryTags('model');
    const { modelVersions, ...restModel } = model;
    const [version] = modelVersions;

    // The copy starts a new model: media withheld from its owner here stays out of it.
    const [description] = omit.has('description')
      ? [null]
      : await servedModelDescriptions(
          [{ id: input.id, ownerId: userId, field: 'description', text: restModel.description }],
          {
            userId,
            reportListed: { userId, ...reportListedViewerOf(ctx) },
            browsingLevel: getRequestBrowsingLevel(ctx),
          },
          { ignoreRawFlag: true }
        );

    return {
      ...restModel,
      description,
      status: ModelStatus.Draft,
      uploadType: ModelUploadType.Created,
      tagsOnModels: omit.has('tags')
        ? []
        : restModel.tagsOnModels
            .filter(({ tag }) => !tag.unlisted)
            .map(({ tag }) => ({
              ...tag,
              isCategory: modelCategories.some((c) => c.id === tag.id),
            })),
      version: version
        ? {
            ...version,
            baseModel: version.baseModel,
            baseModelType: version.baseModelType as BaseModelType,
            settings: version.settings as RecommendedSettingsSchema | undefined,
          }
        : undefined,
    };
  } catch (error) {
    throw throwDbError(error);
  }
}

const bountyTypeModelTypeMap: Record<string, ModelType> = {
  [BountyType.ModelCreation]: ModelType.Checkpoint,
  [BountyType.LoraCreation]: ModelType.LORA,
};

export async function getModelTemplateFromBountyHandler({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) {
  try {
    const { id: userId } = ctx.user;
    const awardedEntry = await dbRead.bountyEntry.findFirst({
      where: { bountyId: input.id, benefactors: { some: { userId } } },
      select: { id: true, bounty: true },
    });

    if (!awardedEntry) {
      throw throwNotFoundError(`You have no awarded entries on the bounty with id ${input.id}`);
    }

    const { bounty } = awardedEntry;

    if (!constants.bounties.supportedBountyToModels.some((t) => t === bounty.type)) {
      throw throwBadRequestError('This bounty type is not supported for model creation');
    }

    const meta = bounty.details as BountyDetailsSchema;
    const files = await getFilesByEntity({ id: awardedEntry.id, type: 'BountyEntry' });

    return {
      nsfw: bounty.nsfw,
      poi: bounty.poi,
      name: bounty.name,
      description: bounty.description,
      status: ModelStatus.Draft,
      uploadType: ModelUploadType.Created,
      type: bountyTypeModelTypeMap[bounty.type],

      version: {
        baseModel: meta.baseModel,
      },
      files,
    };
  } catch (error) {
    throw throwDbError(error);
  }
}

export const getModelGallerySettingsHandler = async ({ input }: { input: GetByIdInput }) => {
  try {
    const settings = await getGallerySettingsByModelId({ id: input.id });
    if (!settings) throw throwNotFoundError(`No model with id ${input.id}`);

    return settings;
  } catch (e) {
    throw throwDbError(e);
  }
};

export const updateGallerySettingsHandler = async ({
  input,
  ctx,
}: {
  input: UpdateGallerySettingsInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id, gallerySettings } = input;
    const { user: sessionUser } = ctx;
    let prevPinnedPosts: ModelGallerySettingsSchema['pinnedPosts'];
    let hiddenPosts: ModelGallerySettingsSchema['hiddenPosts'];
    let heldLevelChanged = false;

    const updatedModel = await updateModelById({
      id,
      // Decided on the row locked for the write, so a flag set since the request began holds.
      data: (model) => {
        if (!model || (model.userId !== sessionUser.id && !sessionUser.isModerator))
          throw throwNotFoundError(`No model with id ${id}`);
        prevPinnedPosts = (model.gallerySettings as ModelGallerySettingsSchema | null)?.pinnedPosts;
        hiddenPosts = (model.gallerySettings as ModelGallerySettingsSchema | null)?.hiddenPosts;

        // A minor/sfwOnly flag is a moderator decision; an owner must not be able to raise the
        // gallery back above SFW from here. Moderators keep full control.
        const sfwLocked = !sessionUser.isModerator && (model.minor || model.sfwOnly);

        const updatedSettings = gallerySettings
          ? {
              hiddenImages: gallerySettings.hiddenImages,
              users: gallerySettings.hiddenUsers.map(({ id }) => id),
              tags: gallerySettings.hiddenTags.map(({ id }) => id),
              level: sfwLocked ? modelBrowsingLevelLimit(model) : gallerySettings.level,
              pinnedPosts: gallerySettings.pinnedPosts,
              // Written only by toggleGalleryPostHiddenHandler.
              hiddenPosts,
            }
          : sfwLocked
          ? { level: modelBrowsingLevelLimit(model) }
          : null;
        heldLevelChanged =
          (model.minor || model.sfwOnly) &&
          (model.gallerySettings as ModelGallerySettingsSchema | null)?.level !==
            updatedSettings?.level;
        return { gallerySettings: updatedSettings !== null ? updatedSettings : Prisma.JsonNull };
      },
    });
    await bustModelGallerySettings([id]);
    if (heldLevelChanged) {
      // The search document carries the held showcase, so it is rebuilt at the new level.
      await modelsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);
      // Not awaited: finding the collections can be slow, and it never throws.
      void queueModelCollectionsReindex([id]);
      void queueModelArticlesReindex(id);
      await purgeHeldShowcase(id);
    }

    // A moderator's pin on someone else's model is curation, not the creator's credit.
    if (gallerySettings && updatedModel.userId === sessionUser.id) {
      await notifyNewlyPinnedPosts({
        model: { id, name: updatedModel.name },
        owner: { id: sessionUser.id, username: sessionUser.username },
        prev: prevPinnedPosts,
        next: {
          pinnedPosts: gallerySettings.pinnedPosts,
          hiddenUserIds: gallerySettings.hiddenUsers.map(({ id }) => id),
          hiddenImages: gallerySettings.hiddenImages,
          hiddenPosts,
        },
      }).catch((e) =>
        logToAxiom({
          type: 'warning',
          name: 'model-gallery-post-pinned',
          message: (e as Error).message,
          details: { modelId: id },
        })
      );
    }

    return { ...updatedModel, gallerySettings };
  } catch (error) {
    throw throwDbError(error);
  }
};

/**
 * Hides or shows a whole post in one version's gallery. It is kept as a post id rather than the
 * post's image ids: the settings are public, and an id list would expose images the viewer can't see.
 */
export const toggleGalleryPostHiddenHandler = async ({
  input,
  ctx,
}: {
  input: ToggleGalleryPostHiddenInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id, modelVersionId, postId, hidden } = input;
    const { user: sessionUser } = ctx;
    const version = await dbRead.modelVersion.findFirst({
      where: { id: modelVersionId, modelId: id },
      select: { id: true },
    });
    if (!version) throw throwNotFoundError(`No version ${modelVersionId} on model ${id}`);
    // Showing a post also shows its images hidden one at a time, as the old image-id hide did.
    const postImageIds = hidden
      ? []
      : (await dbRead.image.findMany({ where: { postId }, select: { id: true } })).map(
          (image) => image.id
        );

    await updateModelById({
      id,
      data: (model) => {
        if (!model || (model.userId !== sessionUser.id && !sessionUser.isModerator))
          throw throwNotFoundError(`No model with id ${id}`);
        const stored = (model.gallerySettings ?? {}) as ModelGallerySettingsSchema;
        const key = String(modelVersionId);
        const posts = (stored.hiddenPosts?.[key] ?? []).filter((x) => x !== postId);
        const images = stored.hiddenImages?.[key] ?? [];
        return {
          gallerySettings: {
            ...stored,
            hiddenPosts: { ...stored.hiddenPosts, [key]: hidden ? [...posts, postId] : posts },
            hiddenImages: hidden
              ? stored.hiddenImages
              : { ...stored.hiddenImages, [key]: images.filter((x) => !postImageIds.includes(x)) },
          },
        };
      },
    });
    await bustModelGallerySettings([id]);
  } catch (error) {
    throw throwDbError(error);
  }
};

export async function toggleCheckpointCoverageHandler({
  input,
}: {
  input: ToggleCheckpointCoverageInput;
}) {
  try {
    const affectedVersionIds = await toggleCheckpointCoverage(input);
    // Forward the model id (input.id) so bustMvCache also drops the origin-side
    // public GET /api/v1/models/[id] response cache for this model.
    if (affectedVersionIds) await bustMvCache(affectedVersionIds, input.id);

    await modelsSearchIndex.queueUpdate([
      { id: input.id, action: SearchIndexUpdateQueueAction.Update },
    ]);
    await dataForModelsCache.refresh(input.id);

    return affectedVersionIds;
  } catch (error) {
    throw throwDbError(error);
  }
}

export async function getModelOwnerHandler({ input }: { input: GetByIdInput }) {
  const model = await getModel({ ...input, select: { user: { select: userWithCosmeticsSelect } } });
  if (!model) throw throwNotFoundError();
  return model.user;
}

export async function copyGalleryBrowsingLevelHandler({
  input,
  ctx,
}: {
  input: CopyGallerySettingsInput;
  ctx: ProtectedContext;
}) {
  try {
    const { id: userId } = ctx.user;
    const model = await getModel({
      id: input.id,
      select: { id: true, userId: true, gallerySettings: true },
    });
    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);
    if (model.userId !== userId) throw throwAuthorizationError();

    const { pinnedPosts, images, ...settings } =
      model.gallerySettings as ModelGallerySettingsSchema;

    await copyGallerySettingsToAllModelsByUser({ userId, settings });
  } catch (error) {
    throw throwDbError(error);
  }
}

export async function getModelCollectionShowcaseHandler({
  ctx,
  input,
}: {
  ctx: Context;
  input: GetByIdInput;
}) {
  try {
    const model = await readModelMetaViaKysely(
      await getKyselyWithoutLag('model', input.id),
      input.id
    );
    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);

    const modelMeta = model.meta as ModelMeta | null;
    if (!modelMeta?.showcaseCollectionId) return null;

    const { permissions, collection: read } = await readCollectionForViewer(
      ctx,
      modelMeta.showcaseCollectionId
    );
    if (!read) return null;

    const { coverHidden: _coverHidden, ...found } = read;
    // The cover as collection lists show it to this viewer: within their browsing level and rules.
    const coverShown =
      !!found.image &&
      isCoverWithinBrowsingLevel(found.image, relatedPostsBrowsingLevel(ctx, undefined)) &&
      (await isCoverShownByBrowsingRules(found.image, ctx));
    const collection = {
      ...found,
      image: coverShown && found.image ? imageForViewer(found.image, false) : null,
    };
    if (!canReadCollectionItems(permissions)) return { ...collection, itemCount: null };
    const [itemCount] = await getCollectionItemCount({
      collectionIds: [collection.id],
      status: CollectionItemStatus.ACCEPTED,
    });

    return {
      ...collection,
      // getCollectionItemCount uses GROUP BY, so an empty showcase collection
      // (no accepted items) returns no row and itemCount is undefined — default to 0.
      itemCount: Number(itemCount?.count ?? 0),
    };
  } catch (error) {
    throw throwDbError(error);
  }
}

export function setModelCollectionShowcaseHandler({
  input,
  ctx,
}: {
  input: SetModelCollectionShowcaseInput;
  ctx: ProtectedContext;
}) {
  try {
    const { id: userId, isModerator } = ctx.user;

    return setModelShowcaseCollection({ ...input, userId, isModerator });
  } catch (error) {
    throw throwDbError(error);
  }
}

export const privateModelFromTrainingHandler = async ({
  input,
  ctx,
}: {
  input: PrivateModelFromTrainingInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;
    const { nsfw, poi, minor, sfwOnly } = input;

    const membership = await getHighestTierSubscription(userId);
    if (!membership && !ctx.user.isModerator)
      throw throwAuthorizationError('You must have a subscription to create private models.');

    const maxPrivateModels =
      membership?.productMeta?.maxPrivateModels ??
      constants.memberships.membershipDetailsAddons[
        membership?.tier as keyof typeof constants.memberships.membershipDetailsAddons
      ]?.maxPrivateModels;

    if (!maxPrivateModels && !ctx.user.isModerator) {
      throw throwAuthorizationError('You must have a subscription to create private models.');
    }

    const currentPrivateModels = await getPrivateModelCount({ userId });

    if (currentPrivateModels >= maxPrivateModels && !ctx.user.isModerator) {
      throw throwAuthorizationError(
        `You have reached the limit of ${maxPrivateModels} private models. You may upgrade your subscription to create more.`
      );
    }

    if (nsfw && poi)
      throw throwBadRequestError('Mature content depicting actual people is not permitted.');

    if (nsfw && minor)
      throw throwBadRequestError('Mature content depicting minors is not permitted.');

    if (nsfw && sfwOnly)
      throw throwBadRequestError('Mature content on a model marked as SFW is not permitted.');

    if (!sfwOnly) throw throwBadRequestError('Private models must be set to SFW only.');

    // Check tags for multiple categories
    const { tagsOnModels } = input;
    if (tagsOnModels?.length) {
      const modelCategories = await getCategoryTags('model');
      const matchedTags = tagsOnModels.filter((tag) =>
        modelCategories.some((categoryTag) => categoryTag.name === tag.name)
      );

      if (matchedTags.length > 1)
        throw throwBadRequestError(
          `Model cannot have multiple categories. Please include only one from: ${matchedTags
            .map((tag) => tag.name)
            .join(', ')}`
        );

      await throwIfBlockedTags({ tagsOnModels, isModerator: ctx.user.isModerator });
    }

    // Publishes the model (privately), so the training-source check applies like any publish.
    const stored = await dbRead.model.findUnique({
      where: { id: input.id },
      select: { userId: true, meta: true, modelVersions: { select: { id: true } } },
    });
    if (stored && (stored.userId === ctx.user.id || ctx.user.isModerator))
      await assertTrainingSourcePublishable({
        modelId: input.id,
        meta: stored.meta as ModelMeta | null,
        ownerId: stored.userId,
        callerId: ctx.user.id,
        // privateModelFromTraining publishes these, or every version when none are named.
        versionIds: input.modelVersionIds ?? stored.modelVersions.map((version) => version.id),
      });

    const model = await privateModelFromTraining({
      ...input,
      user: ctx.user,
      impersonatedBy: ctx.impersonatedBy,
      tracker: ctx.track,
      reportListedViewer: reportListedViewerOf(ctx),
    });
    if (!model) throw throwNotFoundError(`No model with id ${input.id}`);

    // The showcase post(s) auto-created from training go through the service-level
    // createPost, which doesn't emit the post-create ClickHouse event — so emit it
    // here for each, tagged 'training' to mark the origin.
    const trainingVersionIds = model.modelVersions?.map((v) => v.id) ?? [];
    if (trainingVersionIds.length) {
      // Read from primary: these posts were just created in privateModelFromTraining
      // above, so a replica read could miss them and silently skip the events.
      const createdPosts = await dbWrite.post.findMany({
        where: { modelVersionId: { in: trainingVersionIds }, userId: ctx.user.id },
        select: { id: true },
      });
      // nsfw is hardcoded false rather than derived from nsfwLevel (as other
      // track.post calls do): the sample images were just uploaded and aren't
      // scanned yet, so each post's nsfwLevel is still 0 and
      // !getIsSafeBrowsingLevel(0) would flag every training post as NSFW. The
      // scan pipeline sets the real level later.
      await Promise.all(
        createdPosts.map((p) =>
          ctx.track.post({ type: 'Create', postId: p.id, nsfw: false, tags: ['training'] })
        )
      );
    }

    if (input.id) await dataForModelsCache.refresh(input.id);

    return model;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const publishPrivateModelHandler = async ({
  input,
  ctx,
}: {
  input: PublishPrivateModelInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;
    const model = await getModel({
      id: input.modelId,
      select: { id: true, userId: true, status: true, availability: true, meta: true },
    });

    if (!model) throw throwNotFoundError(`No model with id ${input.modelId}`);

    if (model.availability !== Availability.Private) {
      throw throwBadRequestError('Model is not private. Cannot publish.');
    }

    if (model.userId !== userId && !ctx.user.isModerator) {
      throw throwAuthorizationError();
    }

    // primary: guards the publish below, which makes the model's Published versions public.
    const publishedVersions = await dbWrite.modelVersion.findMany({
      where: { modelId: model.id, status: ModelStatus.Published },
      select: { id: true },
    });
    await assertTrainingSourcePublishable({
      modelId: model.id,
      meta: model.meta as ModelMeta | null,
      ownerId: model.userId,
      callerId: userId,
      versionIds: publishedVersions.map((version) => version.id),
    });
    await assertNotCrossOwnerDuplicate({
      modelId: model.id,
      ownerId: model.userId,
      isModerator: ctx.user.isModerator,
    });

    const { versionIds, held } = await publishPrivateModel(
      { ...input, isModerator: ctx.user.isModerator },
      { enforceModelRules: !ctx.user.isModerator }
    );
    // The hold refreshed the caches itself and nothing went public, so no publish side effects.
    if (held) return { held };
    await dataForModelsCache.refresh(input.modelId);
    await bustMvCache(versionIds, input.modelId);
    await modelsSearchIndex.queueUpdate([
      { id: input.modelId, action: SearchIndexUpdateQueueAction.Update },
    ]);

    return { held };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

/** A marker written before `reason` existed was a detection. */
function comFaceRemovedKind(marker: ModelMeta['comFaceRemoved'] | undefined) {
  return marker ? marker.reason ?? 'detected' : null;
}
