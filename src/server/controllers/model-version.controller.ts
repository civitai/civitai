import { readTitleListVersion } from '~/server/services/model-title-check';
import {
  ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
  assertNotImpersonating,
} from '~/server/auth/refuse-while-impersonating';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { TRPCError } from '@trpc/server';
import { FLIPT_FEATURE_FLAGS, readFliptBoolean } from '~/server/flipt/client';
import { toPublicApiVersionFlags } from '~/shared/constants/model-version-flags.constants';
import {
  coverageAudience,
  coveragePairForUser,
} from '~/server/services/generation/coverage-source';

import {
  licensingFeeBlockedFor,
  lockedLicensingFeeRefusal,
  paidAccessBlockedFor,
  percentOfComputeFeeRefusal,
} from '@civitai/buzz';
import { recordPricingSlot, releasePricingSlot } from '~/server/services/pricing-slot.service';
import {
  assertMonetizationWrite,
  getViewerMonetization,
  toModelVersionPaidAccessDto,
} from '~/server/services/paid-access.service';
import { getCapTier } from '~/server/services/subscriptions.service';
import { selectLiveLinkedComponents } from '~/server/utils/model-helpers';
import { resolveGenerationOnlyGate } from '~/server/utils/model-version-usage-control';
import { logToAxiom } from '~/server/logging/client';
import { getFeatureFlagsLazy, userTiers } from '~/server/services/feature-flags.service';
import type { SessionUser } from '~/types/session';
import type { BaseModelType } from '~/server/common/constants';
import type {
  GetModelVersionsByIdsInput,
  LicensingSourceRejection,
} from '~/server/schema/model-version.schema';
import {
  type BaseModel,
  canUseBaseModel,
  DEPRECATED_BASE_MODELS,
} from '~/shared/constants/basemodel.constants';
import {
  baseModelLicenses,
  constants,
  hasAdditionalLicensePermissions,
  isNonCommercialBaseModel,
} from '~/server/common/constants';
import type { Context, ProtectedContext } from '~/server/createContext';
import { eventEngine } from '~/server/events';
import { dataForModelsCache } from '~/server/redis/caches';
import { getOwnerDonationGoals } from '~/server/services/donation-goal.service';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type {
  EarlyAccessModelVersionsOnTimeframeSchema,
  GetModelVersionSchema,
  LinkedComponentSettings,
  ModelVersionEarlyAccessPurchase,
  ModelVersionMeta,
  ModelVersionsGeneratedImagesOnTimeframeSchema,
  ModelVersionUpsertInput,
  PublishVersionInput,
  RecommendedSettingsSchema,
  TrainingDetailsObj,
} from '~/server/schema/model-version.schema';
import type {
  DeclineReviewSchema,
  ModelMeta,
  UnpublishModelSchema,
} from '~/server/schema/model.schema';
import type { ModelFileModel } from '~/server/selectors/modelFile.selector';
import { userWithCosmeticsSelect } from '~/server/selectors/user.selector';
import { getKyselyWithoutLag } from '~/server/db/db-lag-helpers';
import { readModelVersionOwnerViaKysely } from '~/server/services/hot-reads-6.reads';
import { getStaticContent } from '~/server/services/content.service';
import { resolveCanGenerateForVersions } from '~/server/services/generation/generation.service';
import {
  addAdditionalLicensePermissions,
  assertUserEarlyAccessLimits,
  createModelVersionPostFromTraining,
  deleteVersionById,
  earlyAccessModelVersionsOnTimeframe,
  earlyAccessPurchase,
  getModelVersionRunStrategies,
  getExplorationPromptsById,
  getVersionById,
  getVersionsByIds,
  getWorkflowIdFromModelVersion,
  modelVersionDonationGoal,
  modelVersionGeneratedImagesOnTimeframe,
  publishModelVersionById,
  toggleNotifyModelVersion,
  resolveUnpublishScope,
  unpublishModelVersionById,
  updateModelVersionById,
  upsertModelVersion,
  withPairedStrength,
} from '~/server/services/model-version.service';
import { getVersionByIdWithGenerationChildren } from '~/server/services/model-version-generation-children.service';
import {
  getModel,
  queueModelEarlyAccessReindex,
  unpublishModelById,
} from '~/server/services/model.service';
import {
  getModelEarlyAccessRefundRequirement,
  getModelVersionEarlyAccessRefundRequirement,
} from '~/server/services/model-early-access-refund.service';
import { trackModActivity } from '~/server/services/moderator.service';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { assertNoFailedScanFiles } from '~/server/utils/failed-scan';
import { canViewPoiModel } from '~/server/utils/poi-model-visibility';
import { ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import {
  canViewModelVersion,
  getViewableModelVersionIds,
} from '~/server/services/model-version-visibility.service';
import { getRequestBrowsingLevel } from '~/server/utils/browsing-level';
import { canViewModelVersionStatus } from '~/server/common/model-version-visibility';
import {
  modelFaceSite,
  neutralVersionName,
  neutralVersionText,
  resolveModelFace,
  servedModelFace,
  isBodyHiddenFace,
  servedModelText,
  showsSfwFace,
  withServedLinkedComponentNames,
} from '~/shared/utils/model-sfw-face';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import { getDisplayName } from '~/utils/string-helpers';
import {
  Availability,
  LicensingFeeSettlementCurrency,
  LicensingFeeType,
  ModelStatus,
  ModelUsageControl,
  TrainingStatus,
} from '~/shared/utils/prisma/enums';
import { dbRead, dbWrite } from '../db/client';
import { getOwnerMetricPrivacyDefaultsForEditor } from '~/server/services/creator-membership.service';
import { getMetaMetricVisibility } from '~/server/utils/model-metric-privacy';
import { modelFileSelect } from '../selectors/modelFile.selector';
import { getDownloadFilename, getFilesByEntity } from '../services/file.service';
import { createFile } from '../services/model-file.service';
import { getLinkedFileData } from '~/server/services/linked-file-data.service';
import {
  assertBountyEntryFileUrlAllowed,
  assertNotWeightsLockedElsewhere,
} from '~/server/utils/model-file-url-bound';
import { getResourceData } from './../services/generation/generation.service';
import { getWorkflow } from '~/server/services/orchestrator/workflows';
import { assertBaseModelAttestations } from '~/server/services/base-model-attestation.service';
import {
  assertTrainingSourcePublishable,
  stampPublishedTrainingRuns,
} from '~/server/services/orchestrator/training/publish-from-workflow';
import { assertNotCrossOwnerDuplicate } from '~/server/services/duplicate-model-hash.service';
import { updateTrainingWorkflowRecords } from '~/server/services/training.service';
import { unpublishLiveModelForLiteralRules } from '~/server/services/text-scan/actions/model-rules';
import { checkModelRulesLiteralHold } from '~/server/services/text-scan/model-rules-hold';
import { scanModelAndRules } from '~/server/services/text-scan/submit';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import { isDefined } from '~/utils/type-guards';

// A version the viewer may not see reads as one that does not exist: no rows, or NOT_FOUND.
const canViewVersion = async (id: number, ctx: Context) =>
  (await getViewableModelVersionIds([id], ownerOrModeratorViewer(ctx))).has(id);

export const getModelVersionRunStrategiesHandler = async ({
  input: { id },
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  try {
    if (!(await canViewVersion(id, ctx))) return [];
    return await getModelVersionRunStrategies({ modelVersionId: id });
  } catch (e) {
    throw throwDbError(e);
  }
};

export const getVersionsByIdsHandler = ({
  input,
  ctx,
}: {
  input: GetModelVersionsByIdsInput;
  ctx: Context;
}) =>
  getVersionsByIds({
    ...input,
    browsingLevel: getRequestBrowsingLevel(ctx),
    site: modelFaceSite(getRequestBoardDomainColor(ctx.req)),
    viewer: ownerOrModeratorViewer(ctx),
  });

export const getExplorationPromptsHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  if (!(await canViewVersion(input.id, ctx))) return [];
  return getExplorationPromptsById(input);
};

export type ModelVersionById = AsyncReturnType<typeof getModelVersionHandler>;

// Internal: shared body for the public `getById` and the owner-only
// `getByIdForEdit`. The `forceWriteDb` flag is set by the caller (controller-
// level), never by tRPC input â€” keeping it server-side prevents a public
// flag from being used to redirect read load onto the primary DB.
const loadModelVersion = async ({
  input,
  ctx,
  forceWriteDb,
  publicRead,
}: {
  input: GetModelVersionSchema;
  ctx: Context;
  forceWriteDb: boolean;
  /** The public read: a version the viewer may not see by its status is not found. */
  publicRead: boolean;
}) => {
  const { id, withFiles } = input;

  try {
    const version = await getVersionByIdWithGenerationChildren({
      id,
      forceWriteDb,
      select: {
        id: true,
        name: true,
        description: true,
        baseModel: true,
        baseModelType: true,
        trainedWords: true,
        epochs: true,
        steps: true,
        clipSkip: true,
        status: true,
        publishedAt: true,
        createdAt: true,
        trainingDetails: true,
        trainingStatus: true,
        uploadType: true,
        usageControl: true,
        generatorLoaded: true,
        availability: true,
        licensingFee: true,
        licensingFeeType: true,
        licensingFeeSettlementCurrency: true,
        licensingFeeLocked: true,
        licensingSourceVersionId: true,
        flags: true,
        meta: true,
        model: {
          select: {
            id: true,
            name: true,
            sfwName: true,
            sfwCoverImageId: true,
            nsfwLevel: true,
            type: true,
            status: true,
            mode: true,
            publishedAt: true,
            nsfw: true,
            // The version editor gates paid access on this. Omitted, `model.poi` reads undefined and the
            // gate is neither hidden nor suppressed at submit — the editor renders as if the model were
            // ordinary.
            poi: true,
            uploadType: true,
            user: { select: { id: true } },
            availability: true,
            meta: true,
            modelVersions: {
              select: { id: true, status: true, publishedAt: true },
              orderBy: { index: 'asc' },
            },
          },
        },
        files: withFiles
          ? {
              // Not in modelFileSelect: the editor needs it to label a file whose bytes were purged.
              select: { ...modelFileSelect, dataPurged: true },
              where: { replacedAt: null, deletedAt: ctx.user?.isModerator ? undefined : null },
            }
          : false,
        posts: withFiles ? { select: { id: true, userId: true } } : false,
        requireAuth: true,
        settings: true,
        // `recommendedResources` and `generationCoverage` come from
        // getVersionByIdWithGenerationChildren's single raw statement, not nested selects.
        monetization: {
          select: {
            id: true,
            type: true,
            unitAmount: true,
            currency: true,
            sponsorshipSettings: {
              select: {
                id: true,
                unitAmount: true,
                type: true,
                currency: true,
              },
            },
          },
        },
      },
    });
    const ownerViewer = ownerOrModeratorViewer(ctx);
    const hidden =
      !!version &&
      (publicRead
        ? !(await canViewModelVersion(
            {
              id: version.id,
              status: version.status as ModelStatus,
              publishedAt: version.publishedAt,
              availability: version.availability,
              model: {
                userId: version.model.user.id,
                status: version.model.status as ModelStatus,
                availability: version.model.availability,
                poi: version.model.poi,
              },
            },
            ownerViewer
          ))
        : !canViewPoiModel(version.model.poi, version.model.user.id, ownerViewer));
    if (hidden) throw throwNotFoundError(`No version with id ${input.id}`);

    // Separate linked components from regular recommended resources
    const isLinkedComponent = (settings: unknown): settings is LinkedComponentSettings =>
      (settings as LinkedComponentSettings)?.isLinkedComponent === true;

    const allResources = version?.recommendedResources ?? [];
    const linkedComponentResources = allResources.filter((r) => isLinkedComponent(r.settings));
    const regularResources = allResources.filter((r) => !isLinkedComponent(r.settings));

    // Batch-fetch file data for linked components to enrich sizeKB/fileName at read time
    const linkedFileDataMap = await getLinkedFileData(
      linkedComponentResources
        .map((r) => ({
          fileId: (r.settings as LinkedComponentSettings).fileId,
          modelVersionId: r.resource.id,
        }))
        .filter((l) => !!l.fileId)
    );

    const linkedComponents = selectLiveLinkedComponents(
      linkedComponentResources.map((r) => {
        const s = r.settings as LinkedComponentSettings;
        const fileData = linkedFileDataMap.get(s.fileId);
        return {
          recommendedResourceId: r.id,
          componentType: s.componentType,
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
    );

    const recommendedResourceIds = regularResources.map((x) => x.resource.id);
    const browsingLevel = getRequestBrowsingLevel(ctx);
    const generationResources = await getResourceData(recommendedResourceIds, {
      user: ctx?.user,
      browsingLevel,
      site: modelFaceSite(getRequestBoardDomainColor(ctx.req)),
    }).then((data) =>
      data.map((item) => {
        return withPairedStrength(
          item,
          regularResources.find((x) => x.resource.id === item.id)?.settings
        );
      })
    );

    if (!version) throw throwNotFoundError(`No version with id ${input.id}`);

    const { next, member } = await coverageAudience(ctx.user ?? undefined);
    const genStates = await resolveCanGenerateForVersions(
      [
        {
          id: version.id,
          status: version.status,
          availability: version.availability,
          usageControl: version.usageControl,
          baseModel: version.baseModel,
          ...coveragePairForUser(version, next, {
            member,
            isCheckpoint: version.model.type === 'Checkpoint',
          }),
          modelUserId: version.model.user.id,
          modelType: version.model.type,
          flags: version.flags,
          modelVersionAlias: (version.meta as ModelVersionMeta | null)?.generationAlias,
        },
      ],
      {
        user: { id: ctx?.user?.id, isModerator: ctx?.user?.isModerator },
        sfwOnly: ctx?.domain === 'green',
        wildcardsEnabled: !!ctx?.features.wildcards,
      }
    );
    const versionState = genStates.get(version.id);
    const canGenerate = versionState?.canGenerate ?? false;
    const wildcardSetId = versionState?.wildcardSetId;

    // Expose the version's gate + EA donation goal (the client reads paidAccess.terms directly).
    // The donationGoal seeds ONLY the owner's edit form, so use the RAW owner read (unfiltered by the
    // public EA-window/opt-out) and never hand it to a non-owner — public display reads the goal from
    // modelVersion.donationGoal instead.
    const { paidAccess, licensingFee, sale } = (
      await getViewerMonetization({
        versions: [
          {
            id,
            ownerId: version.model.user.id,
            licensingFee: version.licensingFee != null ? Number(version.licensingFee) : null,
          },
        ],
        viewer: { id: ctx?.user?.id, isModerator: ctx?.user?.isModerator },
      })
    )[id];
    const isOwnerOrMod =
      !!ownerViewer && (ownerViewer.id === version.model.user.id || !!ownerViewer.isModerator);
    const eaDonationGoal =
      paidAccess && isOwnerOrMod
        ? (await getOwnerDonationGoals('ModelVersion', [id]))[id] ?? null
        : null;

    const ownerMetricPrivacyDefaults = await getOwnerMetricPrivacyDefaultsForEditor(
      ctx.user,
      version.model.user.id
    );

    // The version editor shows what the model's hide/show settings make each metric. Only those
    // settings leave here, and only to the owner or a moderator: the rest of the meta is internal.
    const {
      meta: modelMeta,
      nsfwLevel,
      sfwCoverImageId,
      modelVersions: siblings,
      ...model
    } = version.model;
    const editorModelMeta: ModelMeta | null = isOwnerOrMod
      ? { metricVisibility: getMetaMetricVisibility(modelMeta) }
      : null;
    // Owners and moderators keep the .red listing, since this seeds the editor.
    const servedFace = servedModelFace(
      { ...model, nsfwLevel, sfwCoverImageId, meta: modelMeta },
      modelFaceSite(getRequestBoardDomainColor(ctx.req)),
      { kind: 'viewer', showSfwFace: showsSfwFace(browsingLevel), editorRead: isOwnerOrMod },
      await readTitleListVersion()
    );

    // A neutral or title name renames every linked component; the editor keeps what the owner linked.
    const servedLinkedComponents =
      isOwnerOrMod || isBodyHiddenFace(servedFace)
        ? linkedComponents
        : withServedLinkedComponentNames(
            linkedComponents,
            await getServedModelNames(
              linkedComponents.map((c) => c.modelId),
              modelFaceSite(getRequestBoardDomainColor(ctx.req)),
              showsSfwFace(browsingLevel)
            )
          );

    const served = {
      ...version,
      flags: ctx?.user?.isModerator ? version.flags : toPublicApiVersionFlags(version.flags),
      // Only the stored .red pair shows version notes.
      description: servedFace === 'own' ? version.description : null,
      model: {
        ...resolveModelFace(model, servedFace === 'face'),
        name: servedModelText(model, servedFace).name,
        meta: editorModelMeta,
        ownerMetricPrivacyDefaults,
      },
      licensingFee,
      canGenerate,
      wildcardSetId,
      paidAccess: toModelVersionPaidAccessDto(paidAccess, sale),
      donationGoal: eaDonationGoal ? { goalAmount: eaDonationGoal.goalAmount } : null,
      baseModel: version.baseModel as BaseModel,
      baseModelType: version.baseModelType as BaseModelType,
      trainingDetails: version.trainingDetails as TrainingDetailsObj | undefined,
      // Training data keeps its own public view (the router's strip); other non-Public files are the
      // owner's and moderators'. Only they get downloadName, which the editor shows in place of a
      // trainer blob id: it is built from the real model name, which a .com face hides.
      files: (isOwnerOrMod
        ? version.files?.map((file) => ({
            ...file,
            downloadName: getDownloadFilename({
              model,
              modelVersion: version,
              file,
              versionFiles: version.files,
            }),
          }))
        : version.files?.filter(
            (file) => file.visibility === 'Public' || file.type === 'Training Data'
          )) as unknown as Array<
        Omit<ModelFileModel, 'metadata'> & {
          metadata: FileMetadata;
          downloadName?: string;
          dataPurged?: boolean;
        }
      >,
      settings: version.settings as RecommendedSettingsSchema | undefined,
      recommendedResources: generationResources,
      linkedComponents: servedLinkedComponents,
    };
    // The owner's download name would show the stored name to a viewer served another one.
    if (servedFace === 'face')
      return { ...served, files: served.files?.map((file) => ({ ...file, overrideName: null })) };
    if (!isBodyHiddenFace(servedFace)) return served;

    // Numbered among the versions the model page lists, so both give it the same name.
    const listedIds = siblings
      .filter((sibling) =>
        canViewModelVersionStatus({
          viewer: ownerViewer,
          ownerId: model.user.id,
          modelStatus: model.status as ModelStatus,
          versionStatus: sibling.status as ModelStatus,
          publishedAt: sibling.publishedAt,
        })
      )
      .map((sibling) => sibling.id);
    const [neutral] = neutralVersionText(
      [{ ...served, files: served.files ?? [] }],
      getDisplayName(model.type)
    );
    return {
      ...neutral,
      name: neutralVersionName(listedIds, id),
      files: served.files && neutral.files,
    };
  } catch (e) {
    if (e instanceof TRPCError) throw e;
    else throw throwDbError(e);
  }
};

export const getModelVersionHandler = async (params: {
  input: GetModelVersionSchema;
  ctx: Context;
}) => loadModelVersion({ ...params, forceWriteDb: false, publicRead: true });

// Owner-only entry point. Always reads from the primary DB so freshly-mutated
// files / linked components are visible regardless of replication lag. The
// router gates this behind `protectedProcedure.use(isOwnerOrModerator)` so
// only owners and moderators can hit it.
export const getModelVersionForEditHandler = async (params: {
  input: GetModelVersionSchema;
  ctx: Context;
}) => {
  // The router's ownership guard reads the user alone; the owner's editor view also needs a
  // session or a full-access key.
  if (!ownerOrModeratorViewer(params.ctx)) throw throwAuthorizationError();
  return loadModelVersion({ ...params, forceWriteDb: true, publicRead: false });
};

export const toggleNotifyEarlyAccessHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;
    const version = await getVersionById({ ...input, select: { id: true } });
    if (!version) throw throwNotFoundError(`No model version with id ${input.id}`);

    return toggleNotifyModelVersion({ ...input, userId });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

const asUserTier = (tier: string | null): SessionUser['tier'] =>
  (userTiers as readonly string[]).includes(tier ?? '') ? (tier as SessionUser['tier']) : undefined;

/** Throws unless every file is the entry author's own upload. Null when there is nothing to copy. */
async function getAwardedEntryFiles({ bountyId, userId }: { bountyId: number; userId: number }) {
  const entry = await dbRead.bountyEntry.findFirst({
    where: { bountyId, benefactors: { some: { userId } } },
    select: { id: true, userId: true, bounty: true },
  });
  if (!entry || !constants.bounties.supportedBountyToModels.some((t) => t === entry.bounty.type))
    return null;

  const files = await getFilesByEntity({ id: entry.id, type: 'BountyEntry' });
  for (const file of files) {
    assertBountyEntryFileUrlAllowed({
      url: file.url,
      authorId: entry.userId,
      userId,
      bountyEntryId: entry.id,
    });
    await assertNotWeightsLockedElsewhere(file.url);
  }
  return { entry, files };
}

export const upsertModelVersionHandler = async ({
  input: { bountyId, ...input },
  ctx,
}: {
  input: ModelVersionUpsertInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;

    // Check if using deprecated base model
    if (input.baseModel && DEPRECATED_BASE_MODELS.includes(input.baseModel as any)) {
      throw throwBadRequestError(
        `Cannot create or update model versions using deprecated base models: ${DEPRECATED_BASE_MODELS.join(
          ', '
        )}`
      );
    }
    let capTierPromise: Promise<string | null> | undefined;
    const actorTier = () => (capTierPromise ??= getCapTier(ctx.user.id));

    // Only MOVING a version off Download is a new grant, matching the Creator Studio rule. Coercing on
    // every non-Download save would strip generation-only from the versions whose owners aren't entitled
    // — silently, on an unrelated edit, since the form resubmits the stored control and an absent one
    // also lands here.
    //
    // A templated write creates a NEW version even with an `id` present, so `id` alone is not "the row
    // this lands on" — reading the stored control off it would let one generation-only version vouch for
    // unlimited new ones. Same trap resolveRightsAffirmation documents in the service.
    const updatesExistingVersion = !!input.id && !input.templateId;
    // dbWrite, and a miss counts as a grant: this decides an entitlement, and the edit wizard saves again
    // fast enough to beat replication — a replica miss must not read as "already generation-only". The
    // monetization gate below reads the same row, so it is selected once here.
    const storedVersion = updatesExistingVersion
      ? await dbWrite.modelVersion.findUnique({
          where: { id: input.id },
          select: {
            usageControl: true,
            licensingFee: true,
            licensingFeeType: true,
            licensingFeeSettlementCurrency: true,
            licensingFeeLocked: true,
            licensingSourceVersionId: true,
            baseModel: true,
          },
        })
      : null;
    // The form only offers hidden base models to moderators; this holds API clients to the same rule.
    // A version already on a hidden base model can still be edited.
    if (
      input.baseModel !== storedVersion?.baseModel &&
      !canUseBaseModel(input.baseModel, ctx.user.isModerator)
    ) {
      throw throwBadRequestError(`${input.baseModel} is not available for new models yet`);
    }
    const storedUsageControl = storedVersion?.usageControl;
    // A stored Internal/External control is the service's to judge (assertOwnerUsageControlChange); the
    // gate coercing it to Download would turn an unrelated owner edit into a refused change.
    const storedIsModeratorManaged =
      storedUsageControl === ModelUsageControl.InternalGeneration ||
      storedUsageControl === ModelUsageControl.ExternalGeneration;
    const grantsGenerationOnly =
      input.usageControl !== ModelUsageControl.Download &&
      (!updatesExistingVersion ||
        (storedUsageControl !== ModelUsageControl.Generation && !storedIsModeratorManaged));

    if (grantsGenerationOnly) {
      const requestedUsageControl = input.usageControl;
      // `ctx.features` resolves off the SESSION tier, which lags a membership change. The registry default
      // (['user']) doesn't depend on tier, but an env override can restrict the flag to tiers again, so
      // re-evaluate the SAME flag with the fresh subscription tier rather than comparing the tier
      // ourselves: env overrides, region rules and domain gating all still apply.
      const hasFeature =
        !!ctx.features.generationOnlyModels ||
        !!getFeatureFlagsLazy({
          user: { ...ctx.user, tier: asUserTier(await actorTier()) },
          req: ctx.req,
        }).generationOnlyModels;
      const gate = resolveGenerationOnlyGate({
        requested: requestedUsageControl,
        hasFeature,
        isModerator: !!ctx.user.isModerator,
        permissions: ctx.user.permissions,
      });
      input.usageControl = gate.usageControl;

      // The gate coerces instead of rejecting, so a write that passes on the wrong branch produces no
      // record anywhere. Emit the deciding branch, and on a denial the fresh subscription tier next to
      // the session one — ctx.features resolves off the session tier, which lags a membership change.
      logToAxiom({
        name: 'model-version-usage-control-gate',
        type: 'info',
        outcome: gate.outcome,
        userId,
        modelId: input.modelId,
        modelVersionId: input.id ?? null,
        requestedUsageControl: requestedUsageControl ?? null,
        storedUsageControl: storedUsageControl ?? null,
        appliedUsageControl: input.usageControl ?? null,
        sessionTier: ctx.user.tier ?? null,
        subscriptionTier: gate.outcome === 'denied' ? await actorTier() : null,
      });
    }

    // Updates are judged against the stored control in upsertModelVersion, so an owner can resubmit a
    // moderator-set value unchanged.
    if (!updatesExistingVersion && !ctx.user.isModerator) {
      if (input.usageControl === ModelUsageControl.InternalGeneration)
        throw throwBadRequestError('Only moderators can manage internal generation models');
      if (input.usageControl === ModelUsageControl.ExternalGeneration)
        throw throwBadRequestError('Only moderators can manage external generation models');
    }

    // Denied/Paused are moderation decisions. Updates are judged against the stored value in
    // upsertModelVersion; internal creators (publish-from-workflow) call the service directly.
    if (
      !updatesExistingVersion &&
      !ctx.user.isModerator &&
      (input.trainingStatus === TrainingStatus.Denied ||
        input.trainingStatus === TrainingStatus.Paused)
    ) {
      throw throwBadRequestError("A new version's training status can't be set here.");
    }

    if (input.trainingDetails === null) {
      input.trainingDetails = undefined;
    }

    const storedFee = storedVersion?.licensingFee != null ? Number(storedVersion.licensingFee) : 0;

    // The rules are about the model's OWNER. A moderator may save anyone's version, and passing the
    // actor would check the moderator's score and spend the moderator's allowance on someone else's
    // model — the exemption moderators explicitly do not get, reached sideways.
    const owner = await getModel({
      id: input.modelId,
      select: { userId: true, poi: true, availability: true },
    });
    const ownerId = owner?.userId ?? ctx.user.id;
    const actingOnOwnModel = ownerId === ctx.user.id;

    // A POI or private model has its price STRIPPED by applyModelMonetizationPolicy rather than being
    // refused, so gating on the submitted value would spend a slot for a version that ends up unpriced.
    const policyKeepsFee = !owner || !licensingFeeBlockedFor(owner);
    const policyKeepsGate = !owner || !paidAccessBlockedFor(owner);

    const { spendsSlot, releasesSlot } = await assertMonetizationWrite({
      ownerId,
      isModerator: ctx.user.isModerator,
      // `updatesExistingVersion`, never `input.id`: a templated write creates a NEW version even with
      // an id present, so reading the stored price off it would let one already-priced version vouch
      // for unlimited new priced ones — the trap the usage-control gate above documents.
      versionId: updatesExistingVersion ? input.id : undefined,
      // `?? null` because that is literally what the write does: both upsert branches call
      // writeModelVersionGateAndGoal unconditionally, which passes `paidAccess ?? null` on to
      // writePaidAccessForModelVersion — and null DELETES the row. Passing undefined through would
      // have the ledger read "gate unchanged" for a save that removes it, so the version ends up
      // unpriced with its slot never returned.
      paidAccess: policyKeepsGate ? input.paidAccess ?? null : null,
      licensingFee: policyKeepsFee ? input.licensingFee : 0,
      storedLicensingFee: storedFee,
      tier: actingOnOwnModel ? actorTier : () => getCapTier(ownerId),
      // Only the actor's session meta is to hand; the service reads the owner's score itself otherwise.
      userMeta: actingOnOwnModel ? ctx.user.meta : undefined,
      baseModel: input.baseModel,
      storedBaseModel: storedVersion?.baseModel,
    });

    await assertUserEarlyAccessLimits({
      userId: ctx.user.id,
      userMeta: ctx.user.meta,
      features: ctx.features,
      isModerator: ctx.user.isModerator,
      timeframeDays: input.paidAccess?.timeframeDays,
      versionId: input.id,
    });

    // The service migrates the price onto the surviving tier; nothing to reject here.

    // A null type means "keep the stored one", as an omitted one does: written through, it would turn a
    // staff-set percent into Buzz per image.
    if (input.licensingFeeType === null) input.licensingFeeType = undefined;
    // Fails closed: an unreadable flag refuses, since a percent charged early is charged as Buzz per image.
    if (
      input.licensingFeeType === LicensingFeeType.PercentOfCompute &&
      storedVersion?.licensingFeeType !== LicensingFeeType.PercentOfCompute &&
      (await readFliptBoolean(FLIPT_FEATURE_FLAGS.LICENSING_FEE_PERCENT_OF_COMPUTE)) !== true
    )
      throw throwBadRequestError('Percentage license fees are not available yet.');
    const percentRefusal = percentOfComputeFeeRefusal({
      isModerator: !!ctx.user.isModerator,
      requestedType: input.licensingFeeType,
      storedType: storedVersion?.licensingFeeType,
      fee: input.licensingFee !== undefined ? input.licensingFee : storedFee,
      storedFee,
    });
    if (percentRefusal) throw throwBadRequestError(percentRefusal);

    if (input.licensingFee != null && input.licensingFee > 0) {
      const hadExistingFee = storedFee > 0;
      if (!ctx.features.licensingFee && !ctx.user.isModerator && !hadExistingFee) {
        throw throwBadRequestError('License fees are not enabled for your account.');
      }
      if (
        input.licensingFeeSettlementCurrency === LicensingFeeSettlementCurrency.Cash &&
        !ctx.user.isModerator &&
        storedVersion?.licensingFeeSettlementCurrency !== LicensingFeeSettlementCurrency.Cash
      ) {
        throw throwBadRequestError('Cash settlement is restricted; please contact support.');
      }
      if (!input.licensingFeeType)
        input.licensingFeeType = storedVersion?.licensingFeeType ?? LicensingFeeType.PerImageBuzz;
      if (!input.licensingFeeSettlementCurrency)
        input.licensingFeeSettlementCurrency = LicensingFeeSettlementCurrency.Buzz;
    }

    // Skipped when a policy clear (POI/private owner, a version already on a non-commercial base model)
    // strips the fee: refusing it would strand the owner's save. Keyed on the STORED base model, so an
    // owner cannot clear a locked fee by choosing a non-commercial one.
    if (policyKeepsFee && !isNonCommercialBaseModel(storedVersion?.baseModel)) {
      const lockRefusal = lockedLicensingFeeRefusal({
        isModerator: !!ctx.user.isModerator,
        locked: storedVersion?.licensingFeeLocked,
        stored: {
          fee: storedFee,
          type: storedVersion?.licensingFeeType ?? null,
          currency: storedVersion?.licensingFeeSettlementCurrency ?? null,
        },
        next: {
          // The service clears the fee on a non-commercial base model even when the write omits it.
          fee: isNonCommercialBaseModel(input.baseModel) ? 0 : input.licensingFee,
          type: input.licensingFeeType,
          currency: input.licensingFeeSettlementCurrency,
        },
      });
      if (lockRefusal) throw throwBadRequestError(lockRefusal);
    }

    // Set when the block below repairs the payload, so the audit can attribute the change to the rule
    // rather than to the creator. Without it the first rows this new trail ever produces are automated
    // repairs wearing an owner's name — which is the opposite of why the field was added to the audit.
    let licensingSourceCoercedReason: LicensingSourceRejection | undefined;
    // Licensing lineage: the chosen source must be a registered LicensingRoot for the same base model
    // AND the same model type. The model-type half is the one that was missing (CU 868kwf2fd,
    // Freshdesk #69622): every LicensingRoot row is a Checkpoint, so a LoRA that inherits one charges
    // the checkpoint's per-image fee to everyone who generates with it, settled to the CHECKPOINT
    // owner, on a line labelled with the LoRA's own name. The reporter paid 10 Buzz/image instead of 5
    // for a month, and no surface on the site could clear it. `getLicensingRoots` already scopes the
    // picker by model type "so a LoRA isn't offered a checkpoint's fee" — this is the same rule, on the
    // side of the wire the client cannot race.
    //
    // 🔴 Coerced to null, NOT rejected, and that is deliberate — do not "tighten" it into a throw.
    // The version editor re-submits the stored value out of `defaultValues`, so throwing would make
    // every already-stamped version unsaveable by its owner. 159 versions were in that state when this
    // landed, and six of them ALSO carry a base model that no longer matches their source (four
    // Checkpoints on Wan Video / Flux / SDXL / Other, two LoRAs on Illustrious, all pointing at Anima's
    // root) — those six already hit the older base-model throw below and cannot be saved at all today.
    // A throw would strand real creators on an error they cannot act on, which is a worse bug than the
    // one being fixed. Coercing blocks the bad write AND repairs the stored value on the owner's next
    // save.
    // Nothing legitimate is lost: the picker only ever offers roots that pass this same scope, so a
    // deliberate selection cannot reach the coercion. It is also not a way to dodge a fee — sending
    // `null` outright has always been allowed, and 99.77% of Anima and Krea 2 LoRAs do exactly that
    // (107 of 46,994 and 45 of 19,999 carry a source at all).
    // `licensingSourceVersionId` is nullish in the schema while `baseModel` and `modelId` are required,
    // so a save can move everything the stamp depends on without ever naming it — and an absent field
    // leaves the column untouched, which is a stored stamp surviving a change that invalidates it.
    // TrainingSubmit does exactly this shape: it updates the first version with a newly chosen
    // `baseModel` and no stamp field. Seeding the stored value makes the guard judge what the row will
    // actually hold. Only `undefined` is seeded — an explicit `null` is the owner clearing the stamp.
    //
    // This opens the WHOLE ladder below to partial saves, not only its base-model rung: a stored source
    // that is no longer a registered root, or whose model type no longer matches, now coerces on a save
    // that never mentioned it.
    const seededLicensingSource =
      input.licensingSourceVersionId === undefined &&
      storedVersion?.licensingSourceVersionId != null;
    // The `?? null` is unreachable — the condition already established the column is non-null — and is
    // here only because a `const` boolean does not narrow `storedVersion` for TypeScript. It makes the
    // line look safe to lift out from under the condition; relaxing that to "seed whenever the client
    // said nothing" would then write an explicit null and CLEAR the stamp, where without the `??` it
    // would not compile.
    if (seededLicensingSource)
      input.licensingSourceVersionId = storedVersion?.licensingSourceVersionId ?? null;

    if (input.licensingSourceVersionId != null) {
      const [source, destinationModel] = await Promise.all([
        // `dbWrite`, matching the destination read below rather than sitting one line above it under the
        // opposite rule. A root registered moments ago that misses on the replica reads as
        // `'not-a-root'`, which silently clears a legitimate source with no error to the creator.
        dbWrite.licensingRoot.findUnique({
          where: { modelVersionId: input.licensingSourceVersionId },
          select: { baseModel: true, modelType: true, restricted: true },
        }),
        // 🔴 The model this save LANDS the version on, which is `input.modelId` — always, on a create
        // and on an update alike. `modelId` is not destructured in `upsertModelVersion`, so it rides
        // `...data` into `dbWrite.modelVersion.update`: the payload's modelId is not a claim about
        // where the version lives that we would have to verify, it is the instruction for where it
        // will live. Whatever it names is where the fee will apply, so it is the only model whose type
        // matters.
        //
        // Two earlier rounds of this fix got that backwards — one read the STORED model (so a version
        // could be re-parented onto a LoRA model in the same request and keep a checkpoint's fee), the
        // next required BOTH to match (which silently cleared a valid root when someone moved a
        // version out of a mis-typed model into a correctly typed one). If `modelId` is ever stripped
        // from the update payload, the destination becomes the stored model and this line has to move
        // with it — the test named for the move is what will tell you.
        //
        // Not `getModel`: that resolves its client through `getDbWithoutLag`, so a model created
        // seconds ago — the ModelWizard's step-1-then-step-2 shape exactly — can come back as a
        // replica miss. The coercion below turns a miss into `null`, and because it coerces rather
        // than throws the creator is never told. `storedUsageControl` above uses `dbWrite` for the
        // same reason: "a replica miss must not read as already-generation-only".
        input.modelId
          ? dbWrite.model.findUnique({ where: { id: input.modelId }, select: { type: true } })
          : null,
      ]);
      // A destination that cannot be read coerces rather than passing. Note what this branch is and is
      // not: `upsertModelVersion` opens with `findUniqueOrThrow` on `data.modelId` against the same
      // `dbWrite` client, so a miss here is a throw a few statements later and NO save lands either
      // way. It is not load-bearing for any persisted outcome. It is kept because writing it the
      // permissive way (`destinationModel && ...`) makes "we could not check" indistinguishable from
      // "we checked and it was fine" in the source, and the next person to move this block should not
      // have to rediscover which of those it meant.
      const rejectedReason: LicensingSourceRejection | null = !source
        ? 'not-a-root'
        : source.baseModel !== input.baseModel
        ? 'base-model-mismatch'
        : !destinationModel
        ? 'model-not-found'
        : destinationModel.type !== source.modelType
        ? 'model-type-mismatch'
        : source.restricted &&
          !ctx.user.isModerator &&
          input.licensingSourceVersionId !== storedVersion?.licensingSourceVersionId
        ? 'restricted-root'
        : null;
      if (rejectedReason) {
        // A coercion leaves no trace in the row it corrected, so emit the deciding branch. This is
        // also the only signal that the client is still sending bad values — which is what `seeded`
        // separates: a seeded row is the server repairing a stored value on a save that never named
        // it, so counting it as a client submission reads the signal backwards.
        logToAxiom({
          name: 'model-version-licensing-source-rejected',
          type: 'info',
          reason: rejectedReason,
          seeded: seededLicensingSource,
          userId,
          // `modelId` is where this save puts the version, and `modelType` is that model's type — the
          // two have to name the same row or the log stops being evidence.
          modelId: input.modelId,
          modelVersionId: input.id ?? null,
          requestedSourceVersionId: input.licensingSourceVersionId,
          modelType: destinationModel?.type ?? null,
          sourceModelType: source?.modelType ?? null,
          baseModel: input.baseModel ?? null,
          sourceBaseModel: source?.baseModel ?? null,
        });
        input.licensingSourceVersionId = null;
        licensingSourceCoercedReason = rejectedReason;
      }
    }

    // Before the write: a refused file must not leave a half-built version behind.
    const bountyCopy =
      !input.id && bountyId ? await getAwardedEntryFiles({ bountyId, userId }) : null;

    const version = await upsertModelVersion({
      ...input,
      trainingDetails: input.trainingDetails,
      tracker: ctx.track,
      actorUserId: userId,
      isModerator: ctx.user.isModerator,
      impersonatedBy: ctx.impersonatedBy,
      licensingSourceCoercedReason,
    });
    if (!version) throw throwNotFoundError(`No model version with id ${input.id as number}`);

    // After the write, so a failed one never costs the creator a slot — and so a release is judged
    // against the version's post-write state.
    if (spendsSlot)
      await recordPricingSlot({ entityType: 'ModelVersion', entityId: version.id, ownerId });
    else if (releasesSlot)
      await releasePricingSlot({ entityType: 'ModelVersion', entityId: version.id, ownerId });

    // Just update early access deadline if updating the model version
    if (input.id)
      await queueModelEarlyAccessReindex({ id: version.modelId }).catch((e) => {
        console.error('Unable to update model early access deadline');
        console.error(e);
      });

    if (!input.id) {
      const model = await getModel({
        id: version.modelId,
        select: {
          nsfw: true,
        },
      });

      if (model) {
        // ctx.track.modelVersionEvent({
        //   type: 'Create',
        //   modelId: version.modelId,
        //   modelVersionId: version.id,
        //   nsfw: model.nsfw,
        // });
      }

      if (bountyCopy?.files.length) {
        const { entry, files } = bountyCopy;
        await Promise.all(
          files.map((f) =>
            createFile({
              modelVersionId: version.id,
              sizeKB: f.sizeKB,
              url: f.url,
              type: 'Model',
              metadata: {
                ...f.metadata,
                bountyId: entry.bounty.id,
                bountyEntryId: entry.id,
              },
              userId: ctx.user.id,
              name: f.name,
              select: {
                id: true,
              },
            })
          )
        );
      }
    }

    await dataForModelsCache.refresh(version.modelId);

    // The service returns a full Prisma row; devalue (TRPC_WRITE_DEVALUE pools)
    // throws on a raw `Decimal`, so convert before it hits the wire.
    return {
      ...version,
      licensingFee: version.licensingFee != null ? Number(version.licensingFee) : null,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const deleteModelVersionHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    const version = await deleteVersionById({ ...input, isModerator: ctx.user.isModerator });
    if (!version) throw throwNotFoundError(`No model version with id ${input.id}`);

    await queueModelEarlyAccessReindex({ id: version.modelId }).catch((e) => {
      console.error('Unable to update model early access deadline');
      console.error(e);
    });

    await dataForModelsCache.refresh(version.modelId);

    // `deleteVersionById` returns the full deleted row — same Decimal hazard as upsert above.
    return {
      ...version,
      licensingFee: version.licensingFee != null ? Number(version.licensingFee) : null,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const publishModelVersionHandler = async ({
  input,
  ctx,
}: {
  input: PublishVersionInput;
  ctx: ProtectedContext;
}) => {
  try {
    const version = await getVersionById({
      id: input.id,
      select: {
        meta: true,
        status: true,
        modelId: true,
        baseModel: true,
        model: {
          select: { userId: true, nsfw: true, status: true, availability: true, meta: true },
        },
      },
    });

    if (!version) throw throwNotFoundError(`No model version with id ${input.id}`);

    // Check if using deprecated base model
    if (DEPRECATED_BASE_MODELS.includes(version.baseModel as any)) {
      throw throwBadRequestError(
        `Cannot publish model versions using deprecated base models: ${DEPRECATED_BASE_MODELS.join(
          ', '
        )}`
      );
    }

    const versionMeta = version.meta as ModelVersionMeta | null;

    // A version is publishable only if BOTH it and its parent model are. Checking the version
    // alone leaves the model's status unenforced, and the two are set independently.
    if (
      !ctx.user.isModerator &&
      (constants.modPublishOnlyStatuses.includes(version.status) ||
        constants.modPublishOnlyStatuses.includes(version.model.status))
    ) {
      throw throwAuthorizationError('You are not authorized to publish this model version');
    }

    await assertTrainingSourcePublishable({
      modelId: version.modelId,
      meta: version.model.meta as ModelMeta | null,
      ownerId: version.model.userId,
      callerId: ctx.user.id,
      versionIds: [input.id],
    });
    await assertNotCrossOwnerDuplicate({
      versionId: input.id,
      ownerId: version.model.userId,
      isModerator: ctx.user.isModerator,
    });

    const republishing =
      version.status !== ModelStatus.Draft && version.status !== ModelStatus.Scheduled;
    const { needsReview, unpublishedReason, unpublishedAt, unpublishedBy, customMessage, ...meta } =
      versionMeta || {};
    // A model that is not public yet is held at its own publish; this is for one already live.
    const modelIsLive =
      (version.model.status === ModelStatus.Published ||
        version.model.status === ModelStatus.Scheduled) &&
      version.model.availability !== Availability.Private;
    const literalHold =
      modelIsLive && !ctx.user.isModerator
        ? await checkModelRulesLiteralHold({
            modelId: version.modelId,
            versionIds: [input.id],
            meta: version.model.meta as ModelMeta | null,
          })
        : null;
    const updatedVersion = await publishModelVersionById({
      ...input,
      meta,
      republishing,
      enforceTakedown: !ctx.user.isModerator,
    });
    let held = false;
    if (literalHold) {
      try {
        held = await unpublishLiveModelForLiteralRules({
          modelId: version.modelId,
          ...literalHold,
        });
      } catch (error) {
        // The version is already published and stays so.
        logToAxiom({
          name: 'text-scan',
          type: 'error',
          message: 'model rules literal takedown failed',
          entityType: 'ModelRules',
          entityId: version.modelId,
          error: error instanceof Error ? error.message : error,
        });
      }
    }
    // The Model scan reads only public versions, so the newly public one needs a scan of its own.
    scanModelAndRules(updatedVersion.modelId, { rules: false });
    // The takedown refreshed the caches, and the model is no longer live to announce or reindex.
    if (held) return { ...updatedVersion, held };

    await queueModelEarlyAccessReindex({ id: updatedVersion.modelId }).catch((e) => {
      console.error('Unable to update model early access deadline');
      console.error(e);
    });

    // Send event in background
    ctx.track
      .modelVersionEvent({
        type: 'Publish',
        modelId: updatedVersion.modelId,
        modelVersionId: updatedVersion.id,
        nsfw: updatedVersion.model.nsfw,
      })
      .catch(handleLogError);

    if (!input.publishedAt || input.publishedAt <= new Date()) {
      await eventEngine.processEngagement({
        userId: updatedVersion.model.userId,
        type: 'published',
        entityType: 'modelVersion',
        entityId: updatedVersion.id,
      });
      // A version added from a Training Studio run names the run itself; the model's own run (if
      // any) was back-linked when the model was published. A scheduled publish is not stamped, as
      // on the model path.
      await stampPublishedTrainingRuns({
        ownerId: version.model.userId,
        callerId: ctx.user.id,
        modelId: version.modelId,
        modelMeta: undefined,
        versions: [{ id: updatedVersion.id, meta: version.meta }],
      });
    }

    await dataForModelsCache.refresh(version.modelId);

    return { ...updatedVersion, held };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throwDbError(error);
  }
};

export const unpublishModelVersionHandler = async ({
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
    const version = await getVersionById({ id, select: { meta: true, modelId: true } });
    if (!version) throw throwNotFoundError(`No model version with id ${input.id}`);

    const meta = (version.meta as ModelVersionMeta | null) || {};

    // The last live version takes the model with it, rather than leaving a model published with
    // nothing under it. Delegating instead of unpublishing both in turn is what keeps it whole:
    // unpublishModelById already unpublishes every published version and runs the model-scoped
    // refund gate, so a refusal happens before anything moves.
    //
    // The resolver is the same one the dialog priced itself from and reads the primary, so the two
    // agree for a fixed database state — NOT unconditionally: a sibling can go down between the
    // dialog's read and this one, which is what `expected` below is for.
    const scope = await resolveUnpublishScope(id);

    // A consent check, NOT atomicity: the window between the dialog's read and this one is still
    // unguarded. What it refuses is proceeding on a figure the creator never saw.
    // Refuse rather than proceed when the world moved between pricing and confirming. Only the
    // directions that cost the creator something are refused: a widening scope (one version becomes
    // the whole model) or a larger debit than they saw. Narrowing is harmless — the copy was
    // pessimistic, nothing extra is taken.
    if (!ctx.user.isModerator && input.refundEarlyAccess && !input.expected) {
      // Optional `expected` would make this advisory rather than a control: any caller omitting it —
      // a tab holding the pre-deploy bundle, the moderator modal, a direct tRPC call — gets an
      // unbounded yes with the scope free to widen. Stale clients are the normal state during a
      // deploy, which is exactly when this ships.
      throw throwBadRequestError(
        'Please reopen the unpublish menu and confirm again — this request did not say what refund it was agreeing to.'
      );
    }

    if (input.expected && !ctx.user.isModerator) {
      const priced = input.expected;
      if (priced.scope === 'version' && scope.kind === 'model') {
        throw throwBadRequestError(
          'Another version was taken down while this dialog was open, so unpublishing this one now takes the whole model with it. Please reopen the menu to see what that costs.'
        );
      }
      const requirement =
        scope.kind === 'model'
          ? await getModelEarlyAccessRefundRequirement({ id: scope.modelId })
          : await getModelVersionEarlyAccessRefundRequirement({ id });
      if (requirement.totalBuzz > priced.totalBuzz) {
        throw throwBadRequestError(
          `The refund owed has changed since this dialog was opened — ${requirement.totalBuzz.toLocaleString()} Buzz rather than ${priced.totalBuzz.toLocaleString()}. Please reopen the menu to confirm the new amount.`
        );
      }
    }

    if (scope.kind === 'model') {
      const model = await getModel({
        id: scope.modelId,
        select: { nsfw: true },
      });
      if (!model) throw throwNotFoundError(`No model with id ${scope.modelId}`);

      // A model already at UnpublishedViolation keeps that status and the moderator's record —
      // unpublishModelById decides that from the status it reads, so both callers get it.
      await unpublishModelById({
        ...input,
        id: scope.modelId,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
      });

      ctx.track.modelVersionEvent({
        type: 'Unpublish',
        modelVersionId: id,
        modelId: scope.modelId,
        nsfw: model.nsfw,
      });
      // The identical effect arriving through unpublishModelHandler emits this, so without it a
      // model unpublish reached from the version menu is missing from any count of model unpublishes.
      ctx.track.modelEvent({
        type: 'Unpublish',
        modelId: scope.modelId,
        nsfw: model.nsfw,
      });
      await dataForModelsCache.refresh(scope.modelId);
      return getVersionById({ id, select: { id: true, status: true, modelId: true } });
    }

    const updatedVersion = await unpublishModelVersionById({ ...input, meta, user: ctx.user });

    // Send event in background
    ctx.track.modelVersionEvent({
      type: 'Unpublish',
      modelVersionId: id,
      modelId: updatedVersion.model.id,
      nsfw: updatedVersion.model.nsfw,
    });

    await dataForModelsCache.refresh(version.modelId);

    return updatedVersion;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throwDbError(error);
  }
};

export const requestReviewHandler = async ({ input }: { input: GetByIdInput }) => {
  try {
    // The primary, not a replica: this row is written back whole, so a lagging read would
    // overwrite a fresh edit with stale values.
    const version = await getVersionById({
      id: input.id,
      forceWriteDb: true,
      select: {
        id: true,
        name: true,
        status: true,
        meta: true,
        modelId: true,
        baseModel: true,
        trainedWords: true,
      },
    });
    if (!version) throw throwNotFoundError(`No model version with id ${input.id}`);
    if (version.status !== ModelStatus.UnpublishedViolation)
      throw throwBadRequestError(
        'Cannot request a review for this version because it is not in the correct status'
      );

    const meta = (version.meta as ModelVersionMeta | null) || {};
    const updatedModel = await upsertModelVersion({
      ...version,
      baseModel: version.baseModel as BaseModel,
      meta: { ...meta, needsReview: true },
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

    // The primary, for the reason in requestReviewHandler.
    const version = await getVersionById({
      id: input.id,
      forceWriteDb: true,
      select: {
        id: true,
        name: true,
        status: true,
        meta: true,
        modelId: true,
        baseModel: true,
        trainedWords: true,
      },
    });
    if (!version) throw throwNotFoundError(`No version with id ${input.id}`);

    const meta = (version.meta as ModelVersionMeta | null) || {};
    if (version.status !== ModelStatus.UnpublishedViolation && !meta?.needsReview)
      throw throwBadRequestError(
        'Cannot decline a review for this version because it is not in the correct status'
      );

    const updatedModel = await upsertModelVersion({
      ...version,
      baseModel: version.baseModel as BaseModel,
      meta: {
        ...meta,
        declinedReason: input.reason,
        decliendAt: new Date().toISOString(),
        needsReview: false,
      },
    });
    await trackModActivity(ctx.user.id, {
      entityType: 'modelVersion',
      entityId: version.id,
      activity: 'review',
    });

    return updatedModel;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const earlyAccessModelVersionsOnTimeframeHandler = async ({
  input,
  ctx,
}: {
  input: EarlyAccessModelVersionsOnTimeframeSchema;
  ctx: ProtectedContext;
}) => {
  try {
    return earlyAccessModelVersionsOnTimeframe({
      ...input,
      userId: ctx.user.id,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const modelVersionGeneratedImagesOnTimeframeHandler = async ({
  input,
  ctx,
}: {
  input: ModelVersionsGeneratedImagesOnTimeframeSchema;
  ctx: ProtectedContext;
}) => {
  try {
    return modelVersionGeneratedImagesOnTimeframe({
      ...input,
      userId: ctx.user.id,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

// Only available for SD 1.5 and SDXL 1.0 models for now
export async function getVersionLicenseHandler({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) {
  try {
    if (!(await canViewVersion(input.id, ctx)))
      throw throwNotFoundError(`No version with id ${input.id}`);
    const version = await getVersionById({
      id: input.id,
      select: {
        id: true,
        name: true,
        baseModel: true,
        status: true,
        model: {
          select: {
            id: true,
            name: true,
            status: true,
            allowCommercialUse: true,
            allowDerivatives: true,
            allowDifferentLicense: true,
            allowNoCredit: true,
            user: { select: { username: true } },
          },
        },
      },
    });
    if (!version || version.status !== 'Published' || version.model.status !== 'Published')
      throw throwNotFoundError(`No version with id ${input.id}`);

    if (!constants.supportedBaseModelAddendums.includes(version.baseModel as 'SD 1.5' | 'SDXL 1.0'))
      return throwBadRequestError('License not available for this model');

    const hasAdditionalPermissions = hasAdditionalLicensePermissions(version.model);

    if (!hasAdditionalPermissions) throw throwBadRequestError('No additional permissions');

    const licenseSlug = baseModelLicenses[version.baseModel as BaseModel]?.name ?? '';
    // `getStaticContent` returns its cached object by reference — assigning to `.content`
    // here would append Attachment B onto what the next request reads.
    const staticLicense = await getStaticContent({ slug: ['licenses', licenseSlug] });
    const license = {
      ...staticLicense,
      content: addAdditionalLicensePermissions(staticLicense.content, {
        modelId: version.model.id,
        modelName: version.model.name,
        versionId: version.id,
        username: version.model.user.username,
        allowCommercialUse: version.model.allowCommercialUse,
        allowNoCredit: version.model.allowNoCredit,
        allowDerivatives: version.model.allowDerivatives,
        allowDifferentLicense: version.model.allowDifferentLicense,
      }),
    };

    return { ...version, license };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
}

export const modelVersionEarlyAccessPurchaseHandler = async ({
  input,
  ctx,
}: {
  input: ModelVersionEarlyAccessPurchase;
  ctx: ProtectedContext;
}) => {
  const { payWithBlue, ...rest } = input;
  try {
    return await earlyAccessPurchase({
      ...rest,
      userId: ctx.user.id,
      buzzType: payWithBlue ? 'blue' : getAllowedAccountTypes(ctx.features)[0],
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const modelVersionDonationGoalHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  try {
    if (!(await canViewVersion(input.id, ctx)))
      throw throwNotFoundError(`No model version with id ${input.id}`);
    const viewer = ownerOrModeratorViewer(ctx);
    // `await` is load-bearing: without it the rejected promise escapes this
    // try/catch (so a Prisma error bypassed the P2025→NOT_FOUND mapping in
    // throwDbError and surfaced as INTERNAL_SERVER_ERROR). The service now also
    // throws NOT_FOUND at the source, so this is belt-and-suspenders.
    return await modelVersionDonationGoal({
      ...input,
      userId: viewer?.id,
      isModerator: viewer?.isModerator,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export async function getModelVersionOwnerHandler({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) {
  if (!(await canViewVersion(input.id, ctx))) throw throwNotFoundError();
  // No Kysely row (a missing version, or an orphaned model or user) runs the Prisma read, so a
  // missing version is still NOT_FOUND and an orphan still throws as Prisma throws.
  const version =
    (await readModelVersionOwnerViaKysely(
      await getKyselyWithoutLag('modelVersion', input.id),
      input.id
    )) ??
    (await getVersionById({
      ...input,
      select: { model: { select: { user: { select: userWithCosmeticsSelect } } } },
    }));
  if (!version) throw throwNotFoundError();
  return version.model.user;
}

export async function recheckModelVersionTrainingStatusHandler({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) {
  const { id: userId, isModerator } = ctx.user;

  const version = await getVersionById({
    ...input,
    select: {
      id: true,
      name: true,
      baseModel: true,
      model: { select: { id: true, userId: true } },
    },
  });
  if (!version) throw throwNotFoundError();
  if (version.model.userId !== userId && !isModerator) throw throwAuthorizationError();

  const workflowId = await getWorkflowIdFromModelVersion({ id: version.id });
  if (!workflowId) throw throwBadRequestError('No workflowId found for this model version');

  const workflow = await getWorkflow({
    client: internalOrchestratorClient,
    path: { workflowId },
  });

  if (!workflow.status) throw throwBadRequestError('No workflow status found');

  // Use the same update logic as the webhook to ensure consistency
  const result = await updateTrainingWorkflowRecords(workflow, workflow.status);

  // Return the updated model version
  const updatedVersion = await getVersionById({
    id: result.modelVersionId,
    select: {
      id: true,
      name: true,
      trainingStatus: true,
    },
  });

  return updatedVersion;
}

export async function publishPrivateModelVersionHandler({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) {
  const version = await getVersionById({
    ...input,
    select: {
      id: true,
      status: true,
      uploadType: true,
      baseModel: true,
      publishedAt: true,
      meta: true,
      model: {
        select: {
          id: true,
          type: true,
          publishedAt: true,
          availability: true,
          userId: true,
          status: true,
          meta: true,
        },
      },
      files: {
        where: { deletedAt: null },
        select: {
          id: true,
          metadata: true,
        },
      },
      posts: {
        select: {
          id: true,
        },
        take: 1,
      },
    },
  });

  if (!version) throw throwNotFoundError();

  if (version.model.userId !== ctx.user.id && !ctx.user?.isModerator) {
    throw throwAuthorizationError();
  }

  if (version.model.availability !== Availability.Private) {
    throw throwBadRequestError('Model is not private');
  }

  // The same status check the public publish path performs, on both the version and its model. A
  // private model is a different audience, not a different set of publishing rules.
  if (
    !ctx.user.isModerator &&
    (constants.modPublishOnlyStatuses.includes(version.status) ||
      constants.modPublishOnlyStatuses.includes(version.model.status))
  ) {
    throw throwAuthorizationError('You are not authorized to publish this model version');
  }

  await assertTrainingSourcePublishable({
    modelId: version.model.id,
    meta: version.model.meta as ModelMeta | null,
    ownerId: version.model.userId,
    callerId: ctx.user.id,
    versionIds: [version.id],
  });
  assertBaseModelAttestations({ versions: [version] });

  // TODO(replica-toast): overlay is a workaround for data-packet logical subscriber dropping TOASTed jsonb. Remove once replication is fixed.
  const fileIds = version.files.map((f) => f.id);
  const freshFiles = fileIds.length
    ? await dbWrite.modelFile.findMany({
        where: { id: { in: fileIds } },
        select: { id: true, metadata: true },
      })
    : [];
  const selectedEpochUrl = freshFiles.some((f) => (f?.metadata as FileMetadata)?.selectedEpochUrl);

  if (!selectedEpochUrl) {
    throw throwBadRequestError('No selected epoch found');
  }
  await assertNoFailedScanFiles({ id: version.id });

  if (!version.posts.length) {
    const post = await createModelVersionPostFromTraining({
      modelVersionId: version.id,
      user: ctx.user,
    });
    // createPost (service) doesn't emit the post-create ClickHouse event, so do it
    // here, tagged 'training' to mark the origin. nsfw is hardcoded false rather
    // than derived from nsfwLevel (as other track.post calls do): the sample
    // images were just uploaded and aren't scanned yet, so the post's nsfwLevel
    // is still 0 and !getIsSafeBrowsingLevel(0) would flag every training post as
    // NSFW. The scan pipeline sets the real level later.
    if (post) {
      await ctx.track.post({ type: 'Create', postId: post.id, nsfw: false, tags: ['training'] });
    }
  }

  const modelVersion = await updateModelVersionById({
    id: version.id,
    data: {
      status: ModelStatus.Published,
      publishedAt: new Date(),
      availability: Availability.Private,
    },
    enforceTakedown: !ctx.user.isModerator,
  });

  await dataForModelsCache.refresh(version.model.id);

  return modelVersion;
}
