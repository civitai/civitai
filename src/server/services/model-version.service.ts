import { queueTensorSummaryReads } from '~/server/services/tensor-metadata.service';
import { escape as escapeHtml } from 'he';
import { sanitizeHtml } from '~/utils/html-sanitize-helpers';
import { splitRepublishedPosts } from '@civitai/db-queries/post-takedown';
import { Prisma } from '@prisma/client';
import { onStorySparkPostsHidden, onStorySparkPostsRestored } from '~/server/events/points/hooks';
import { keepTrainingDataPrivateOnStudioVersion } from '~/server/services/training-data-restricted.service';
import { TRPCError } from '@trpc/server';
import { asResourceValue } from '~/shared/utils/resource.utils';
import type { GenerationResource } from '~/shared/types/generation.types';
import dayjs from '~/shared/utils/dayjs';
import type { SessionUser } from '~/types/session';
import type { UserMeta } from '~/server/schema/user.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import {
  getMaxEarlyAccessDays,
  getMaxEarlyAccessModels,
} from '~/server/utils/early-access-helpers';
import { env } from '~/env/server';
import type { Tracker } from '~/server/clickhouse/client';
import {
  MODEL_VERSION_DESCRIPTION_SANITIZE,
  type LicensingSourceRejection,
} from '~/server/schema/model-version.schema';
import { clickhouse } from '~/server/clickhouse/client';
import { diffEntityChanges, resolveActorRole } from '~/server/utils/entity-change-helpers';
import {
  allowsDifferentLicenseOnMerges,
  CacheTTL,
  constants,
  notCommerciallyAvailableMessage,
} from '~/server/common/constants';
import type { ModelFileType } from '~/server/common/constants';
import { primaryModelFileTypes } from '~/utils/file-display-helpers';
import {
  EntityAccessPermission,
  NotificationCategory,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import {
  filterViewableModelVersions,
  modelVersionVisibilitySelect,
} from '~/server/services/model-version-visibility.service';
import { readDownedVersion } from '~/server/services/model-takedown-lock';
import {
  getDbWithoutLag,
  getKyselyWithoutLag,
  preventModelVersionLag,
  preventModelVersionLagBatch,
  preventReplicationLag,
} from '~/server/db/db-lag-helpers';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { readDefaultModelVersionsViaKysely } from '~/server/services/hot-reads-3.reads';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import {
  donationGoalVersionFindArgs,
  readDonationGoalVersionViaKysely,
  readDonationGoalVersionViaPrisma,
} from '~/server/services/hot-reads-8.reads';
import { dbReadFallbackCounter } from '~/server/prom/client';
import { logToAxiom } from '~/server/logging/client';
import { modelMetrics } from '~/server/metrics/model.metrics';
import {
  dataForModelsCache,
  modelVersionAccessCache,
  refreshHasReceivedReviews,
} from '~/server/redis/caches';
import type { DonationGoalWithTotal } from '~/server/redis/caches';
import type { RedisKeyTemplateCache } from '~/server/redis/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { resourceDataCache } from '~/server/redis/resource-data.redis';
import {
  assertBaseModelAttestations,
  assertNoUnattestedScopeEntry,
  resolveBaseModelAttestation,
} from '~/server/services/base-model-attestation.service';
import {
  allBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { TransactionType } from '~/shared/constants/buzz.constants';
import type { ModelFileMetadata, TrainingResultsV2 } from '~/server/schema/model-file.schema';
import type {
  MergeVersionsInput,
  DeleteExplorationPromptInput,
  EarlyAccessModelVersionsOnTimeframeSchema,
  GetModelVersionByModelTypeProps,
  ModelVersionPaidAccessInputSchema,
  ModelVersionMeta,
  ModelVersionsGeneratedImagesOnTimeframeSchema,
  ModelVersionUpsertInput,
  PublishVersionInput,
  RecommendedSettingsSchema,
  AddLinkedComponentInput,
  LinkedComponentSettings,
  LinkOfficialFileByHashInput,
  SetLinkedComponentsInput,
  UpdateModelVersionPaidAccessInput,
  UpsertExplorationPromptInput,
} from '~/server/schema/model-version.schema';
import {
  modelVersionUpsertSchema2,
  TURBO_VARIANT_MODEL_TYPES,
} from '~/server/schema/model-version.schema';
import { trackModActivity } from '~/server/services/moderator.service';
import {
  htmlEdited,
  moderatorActor,
  nameEdited,
  wordsEdited,
} from '~/server/utils/moderator-edit-activity';
import type { ModelMeta, UnpublishModelSchema } from '~/server/schema/model.schema';
import { imagesMetricsSearchIndex, modelsSearchIndex } from '~/server/search-index';
import { deleteBidsForModelVersion } from '~/server/services/auction.service';
import {
  assertPaidAccessInput,
  getPaidAccess,
  getFreshSalesForPermanentGate,
  bustModelSaleCache,
  bustPaidAccessCache,
  materializePaidAccessEndsAt,
  writePaidAccessForModelVersion,
} from '~/server/services/paid-access.service';
import {
  type ModelVersionTerms,
  discountedPrice,
  isPermanentGate,
  acceptsBlueBuzz,
  generationPrice,
  isPaidAccessActive,
  isTimedGateActive,
  migrateTermsForUsageControl,
  paidAccessCharges,
  paidGenerationGrant,
} from '@civitai/buzz';
import { applyModelMonetizationPolicy } from '~/server/services/model-monetization-policy';
import { assertNonCommercialVersionsUnmonetized } from '~/server/services/non-commercial-publish.service';
import { resolveRightsAffirmation } from '~/server/services/monetization-rights.service';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import {
  expandBlurbs,
  getReferencedBlurbIds,
  reconcileBlurbReferences,
} from '~/server/services/blurb-materialize.service';
import { findOfficialFileByHash } from '~/server/services/model-file.service';
import {
  createMultiAccountBuzzTransaction,
  refundMultiAccountTransaction,
} from '~/server/services/buzz.service';
import { hasEntityAccess } from '~/server/services/common.service';
import {
  getModelVersionAccessPermissions,
  EARLY_ACCESS_PURCHASES,
  grantModelVersionAccess,
} from '~/server/services/model-version-access.service';
import {
  checkDonationGoalComplete,
  ensureDonationGoal,
  getDonationGoals,
  getOwnerDonationGoals,
} from '~/server/services/donation-goal.service';
import {
  imagesForModelVersionsCache,
  isTrainingSampleUrlUsable,
  TrainingSampleRefusedError,
  uploadImageFromUrl,
} from '~/server/services/image.service';
import { createNotification } from '~/server/services/notification.service';
import { scanEntitiesInBackground, scanModelAndRules } from '~/server/services/text-scan/submit';
import { queueLeftPrivateForKnights } from '~/server/services/knights/sources';
import {
  availabilityToRestoreAfterPublish,
  versionAvailabilityOnSave,
} from '~/server/services/model-version-availability';
import {
  queueComFaceRecheck,
  queueComFaceRestore,
} from '~/server/services/model-com-face-recheck.service';
import {
  bustOrchestratorAirs,
  bustOrchestratorModelCache,
  getOrchestratorVersionAirs,
} from '~/server/services/orchestrator/models';
import { withVersionAirBust } from '~/server/services/orchestrator/version-air-bust';
import { bustVersionScannedFileAirs } from '~/server/services/orchestrator/scanned-file-airs';
import { addPostImage, bustCachesForPosts, createPost } from '~/server/services/post.service';
import { syncReviewsOfMovedPosts } from '~/server/services/resourceReview.visibility';
import { createCachedArray } from '~/server/utils/cache-helpers';
import {
  handleLogError,
  runClickHouseRead,
  sleep,
  throwAuthorizationError,
  throwBadRequestError,
  throwConflictError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { assertNoFailedScanFiles } from '~/server/utils/failed-scan';
import { isWeightsLocked } from '~/shared/constants/model-version-flags.constants';
import { WEIGHTS_LOCKED_REPLACE_REFUSAL } from '~/server/utils/model-version-gates';
import {
  assertFileTypeChangeAllowed,
  assertFormatChangeAllowed,
  scanResetConflictMessage,
  scanResetForFileChange,
  scanResetWriteGuard,
  versionAcceptsNewTrainingData,
} from '~/server/utils/model-file-replace';
import {
  isDatasetEditable,
  versionRemovalLockedTrainingStatuses,
} from '~/shared/constants/training.constants';
import {
  getModelVersionEarlyAccessRefundRequirement,
  refundModelEarlyAccessPurchases,
} from '~/server/services/model-early-access-refund.service';
import type { ModelType, ModelVersionEngagementType } from '~/shared/utils/prisma/enums';
import {
  Availability,
  CommercialUse,
  ModelStatus,
  ModelUsageControl,
  TrainingStatus,
} from '~/shared/utils/prisma/enums';
import type { LicensingFeeSettlementCurrency, LicensingFeeType } from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import { bustPostVersionCache, updateModelLastVersionAt } from './model.service';
import { markFileReplaced, deleteFilesForModelVersionCache } from './model-file.service';
import { getBuzzTransactionSupportedAccountTypes } from '~/utils/buzz';
import { deleteModelFileObjects } from '~/utils/s3-utils';
import { deregisterFileLocations } from '~/utils/storage-resolver';
import { purgeCache } from '~/server/cloudflare/client';
import { getBaseUrl } from '~/server/utils/url-helpers';
import {
  getAddonOptions,
  getSamplingModes,
  getSurfaceBaseModels,
  getSurfaceKeyFor,
  isMatureRestricted,
  matureRestrictedBaseModels,
  isNonCommercialBaseModel,
} from '@civitai/shared/basemodel2';
import {
  samplingModeLoraLabel,
  getLoraSamplingMode,
  writeSamplingModeSettings,
} from '~/shared/utils/lora-sampling-mode';
import type { ImageMetadata } from '~/server/schema/media.schema';
import { asJsonbObjectSql } from '~/server/utils/jsonb-object';
import { flagImagesOnRestrictedVersions } from '~/server/services/restricted-images.service';
import {
  hasCompleteSfwFace,
  type ModelFaceSite,
  showsSfwFace,
  withServedModelNames,
} from '~/shared/utils/model-sfw-face';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';

export const getModelVersionRunStrategies = async ({
  modelVersionId,
}: {
  modelVersionId: number;
}) =>
  dbRead.runStrategy.findMany({
    where: { modelVersionId },
    select: {
      partnerId: true,
    },
  });

export const getVersionById = async <TSelect extends Prisma.ModelVersionSelect>({
  id,
  select,
  forceWriteDb,
}: GetByIdInput & { select: TSelect; forceWriteDb?: boolean }) => {
  const db = forceWriteDb ? dbWrite : await getDbWithoutLag('modelVersion', id);
  const result = await db.modelVersion.findUnique({ where: { id }, select });
  return result;
};

export const getVersionsByIds = async ({
  ids,
  browsingLevel,
  site,
  viewer,
}: {
  ids: number[];
  browsingLevel?: number;
  site: ModelFaceSite;
  viewer: Parameters<typeof filterViewableModelVersions>[1];
}) => {
  if (ids.length === 0) return [];

  const results = await dbRead.modelVersion.findMany({
    where: { id: { in: ids } },
    select: {
      ...modelVersionVisibilitySelect,
      name: true,
      baseModel: true,
      model: {
        select: {
          ...modelVersionVisibilitySelect.model.select,
          id: true,
          name: true,
          minor: true,
          sfwOnly: true,
        },
      },
    },
  });

  const versions = (await filterViewableModelVersions(results, viewer)).map((v) => ({
    id: v.id,
    name: v.name,
    baseModel: v.baseModel,
    modelId: v.model.id,
    modelName: v.model.name,
    minor: v.model.minor,
    sfwOnly: v.model.sfwOnly,
  }));
  const served = await getServedModelNames(
    versions.map((v) => v.modelId),
    site,
    showsSfwFace(browsingLevel)
  );
  return withServedModelNames(versions, served);
};

export const getDefaultModelVersion = async ({
  modelId,
  modelVersionId,
  userId,
  isModerator,
}: {
  modelId: number;
  modelVersionId?: number;
  userId?: number;
  isModerator?: boolean;
}) => {
  const db = await getKyselyWithoutLag('model', modelId);
  const result = await readDefaultModelVersionsViaKysely(db, { modelId, modelVersionId });

  if (!result) throw throwNotFoundError();

  const isOwner =
    isModerator || (userId != null && result.modelVersions[0]?.model?.userId === userId);

  // If the model itself is scheduled/draft and the user is not the owner, return nothing
  const modelStatus = result.modelVersions[0]?.model?.status;
  if (!isOwner && modelStatus && modelStatus !== ModelStatus.Published) {
    return undefined;
  }

  // Attempt to return the first published version. Otherwise, return whatever is available.
  const now = new Date();
  const published = result.modelVersions.find(
    (v) => v.status === ModelStatus.Published && (isOwner || !v.publishedAt || v.publishedAt <= now)
  );
  return published ?? (isOwner ? result.modelVersions[0] : undefined);
};

export const toggleModelVersionEngagement = async ({
  userId,
  versionId,
  type,
}: {
  userId: number;
  versionId: number;
  type: ModelVersionEngagementType;
}) => {
  const engagement = await dbWrite.modelVersionEngagement.findUnique({
    where: { userId_modelVersionId: { userId, modelVersionId: versionId } },
    select: { type: true },
  });

  // Scoped by the `type` the row was READ as, never by the PK alone.
  // `ModelVersionEngagementType` has exactly one member today, so a PK-addressed
  // write here is not yet a bug — it becomes one silently the day a second value is
  // added, which is the only reason this reads as belt-and-braces.
  if (engagement) {
    if (engagement.type === type)
      await dbWrite.modelVersionEngagement.deleteMany({
        where: { userId, modelVersionId: versionId, type },
      });
    else
      await dbWrite.modelVersionEngagement.updateMany({
        where: { userId, modelVersionId: versionId, type: engagement.type },
        data: { type },
      });

    return;
  }

  await dbWrite.modelVersionEngagement
    .create({
      data: { type, modelVersionId: versionId, userId },
    })
    .catch((error) => {
      // A toggle racing itself: both calls see no engagement and both create,
      // so the second hits the (userId, modelVersionId) unique constraint
      // (P2002). The engagement already exists — a toggle is idempotent, so
      // treat this as success instead of bubbling a 500.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return;
      throw error;
    });
  return;
};

export const toggleNotifyModelVersion = ({ id, userId }: GetByIdInput & { userId: number }) => {
  return toggleModelVersionEngagement({ userId, versionId: id, type: 'Notify' });
};

export const getUserEarlyAccessModelVersions = async ({ userId }: { userId: number }) => {
  // Timed-active only (the concurrent-EA cap): `endsAt > now()` excludes permanent (endsAt NULL)
  // gates, matching the old `earlyAccessEndsAt: { gt: now }` which permanent versions never satisfied.
  return await dbRead.$queryRaw<{ id: number }[]>`
    SELECT mv.id
    FROM "ModelVersion" mv
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE m."userId" = ${userId}
      AND m."deletedAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM "PaidAccess" pa
        WHERE pa."entityType" = 'ModelVersion' AND pa."entityId" = mv.id AND pa."endsAt" > now()
      )
  `;
};

// The user-level early-access caps (max timed-window days + max concurrent timed-EA models), enforced
// in ONE place for both the tRPC upsert and the REST early-access endpoint. Throws BAD_REQUEST on
// violation; a no-op for moderators, permanent gates, and non-gated writes (no timeframeDays).
export async function assertUserEarlyAccessLimits({
  userId,
  userMeta,
  features,
  isModerator,
  timeframeDays,
  versionId,
}: {
  userId: number;
  userMeta?: UserMeta;
  features?: FeatureAccess;
  isModerator?: boolean;
  timeframeDays?: number | null;
  versionId?: number;
}) {
  if (!timeframeDays || isModerator) return;

  // A timed window can't be STARTED on a version that has ever been published: it's meant to precede
  // release, and on expiry process-ending-early-access bumps `publishedAt`, which would resurface an old
  // model as New. `initialPublishedAt` is the test — `publishedAt` is what that job rewrites, and a
  // Scheduled version carries a FUTURE anchor, so only a date that has passed counts.
  //
  // Lives here rather than in the REST endpoint because both write paths (the endpoint and tRPC
  // `modelVersion.upsert`) already call this, and enforcing in one of the two left the other open.
  // Editing a window a version already has stays allowed.
  if (versionId) {
    const existing = await dbRead.modelVersion.findUnique({
      where: { id: versionId },
      select: { initialPublishedAt: true, status: true },
    });
    const everPublished =
      (!!existing?.initialPublishedAt && existing.initialPublishedAt <= new Date()) ||
      existing?.status === ModelStatus.Published;
    if (everPublished) {
      // The primary, not getPaidAccess's hour-old cache: writeModelVersionGateAndGoal decides from the
      // primary whether to rewrite this gate, and the two must agree on which row they are looking at.
      const gate = await dbWrite.paidAccess.findUnique({
        where: { entityType_entityId: { entityType: 'ModelVersion', entityId: versionId } },
        select: { timeframeDays: true, endsAt: true },
      });
      const hasActiveTimedGate =
        !!gate && gate.timeframeDays != null && (gate.endsAt == null || gate.endsAt > new Date());
      // writeModelVersionGateAndGoal leaves this gate as it is, so there is no window to cap.
      if (gate && isEndedTimedGateResubmitted(gate, { timeframeDays })) return;
      if (!hasActiveTimedGate)
        throw throwBadRequestError(
          "Early access can't be started on a version that has already been published."
        );
    }
  }

  if (timeframeDays > getMaxEarlyAccessDays({ userMeta, features })) {
    throw throwBadRequestError('Early access days exceeds user limit');
  }

  const active = await getUserEarlyAccessModelVersions({ userId });
  if (
    active.length >= getMaxEarlyAccessModels({ userMeta, features }) &&
    (!versionId || !active.some((v) => v.id === versionId))
  ) {
    throw throwBadRequestError(
      'You have exceeded the maximum number of early access models you can have.'
    );
  }
}

// Licensing lineage roots selectable for a given base model — versions
// registered in `LicensingRoot` whose fee others inherit (e.g. an ecosystem's
// Base / Turbo checkpoints). Scoped to the caller's model type so a LoRA isn't
// offered a checkpoint's fee. `defaultVersionId` is the root a derivative
// pre-selects. Feeds the version-form picker.
export const getLicensingRoots = async ({
  baseModel,
  modelType,
}: {
  baseModel: string;
  modelType?: ModelType;
}) => {
  const roots = await dbRead.$queryRaw<
    Array<{
      id: number;
      modelId: number;
      versionName: string;
      licensingFee: number | null;
      licensingFeeType: LicensingFeeType | null;
      licensingFeeSettlementCurrency: LicensingFeeSettlementCurrency | null;
      isDefault: boolean;
      restricted: boolean;
    }>
  >`
    SELECT
      mv.id,
      mv."modelId",
      mv.name AS "versionName",
      mv."licensingFee"::float8 AS "licensingFee",
      mv."licensingFeeType",
      mv."licensingFeeSettlementCurrency",
      lr."isDefault",
      lr.restricted
    FROM "LicensingRoot" lr
    JOIN "ModelVersion" mv ON mv.id = lr."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE lr."baseModel" = ${baseModel}
      AND mv.status = ${ModelStatus.Published}::"ModelStatus"
      AND m.status = ${ModelStatus.Published}::"ModelStatus"
      AND m.availability = ${Availability.Public}::"Availability"
      AND m."deletedAt" IS NULL
      ${modelType ? Prisma.sql`AND lr."modelType" = ${modelType}::"ModelType"` : Prisma.empty}
    ORDER BY lr."isDefault" DESC, m.name, mv.index
  `;

  // Restricted roots stay in the returned list (the editor needs them to recognise a root's own version);
  // only the pre-selected default skips them.
  const defaultVersionId = roots.find((r) => r.isDefault && !r.restricted)?.id ?? null;
  return { roots, defaultVersionId };
};

// An edit form reloads an ended window's row and sends it back with the rest of the version. Writing it
// would recompute endsAt from publishedAt, which the ending job has moved to the expiry, and so restart
// the paywall. Judged on the server clock: a client clock must never decide that a gate has ended.
export function isEndedTimedGateResubmitted(
  stored: { timeframeDays?: number | null; endsAt: Date | null },
  input: { permanent?: boolean; timeframeDays?: number | null },
  now: Date = new Date()
) {
  return (
    stored.timeframeDays != null &&
    stored.endsAt != null &&
    stored.endsAt <= now &&
    !input.permanent &&
    input.timeframeDays === stored.timeframeDays
  );
}

// Shared tail of both upsertModelVersion branches: write the gate + (optional) donation goal natively,
// then invalidate the derived caches. Kept out of the version write's transaction deliberately.
// Returns whether the stored gate was kept as it was (see isEndedTimedGateResubmitted).
async function writeModelVersionGateAndGoal(
  version: { id: number; modelId: number },
  ownerId: number,
  paidAccess: ModelVersionPaidAccessInputSchema | null | undefined,
  donationGoal: { amount: number } | null | undefined
) {
  const stored = paidAccess
    ? await dbWrite.paidAccess.findUnique({
        where: { entityType_entityId: { entityType: 'ModelVersion', entityId: version.id } },
        select: { timeframeDays: true, endsAt: true },
      })
    : null;
  const keptGate = !!stored && !!paidAccess && isEndedTimedGateResubmitted(stored, paidAccess);

  if (!keptGate) await writePaidAccessForModelVersion(version.id, paidAccess ?? null);
  // A goal ends a running window early; an ended one has nothing left to end.
  if (donationGoal && !keptGate)
    await ensureDonationGoal({
      entityType: 'ModelVersion',
      entityId: version.id,
      amount: donationGoal.amount,
      userId: ownerId,
    });

  await Promise.all([
    preventModelVersionLag(version.modelId, version.id),
    bustMvCache(version.id, version.modelId),
    dataForModelsCache.refresh(version.modelId),
  ]);
  return keptGate;
}

// Entity-change audit shapes (docs/entity-change-tracking-plan.md): normalize the
// PaidAccess row and the write input to one comparable shape so the differ only emits
// when the effective gate config changes. `null` = no gate, matching
// writePaidAccessForModelVersion (an ungated input clears the row). endsAt is excluded
// on purpose — it's materialized at publish, which isn't a settings change.
function toPaidAccessAuditState(input: ModelVersionPaidAccessInputSchema | null | undefined) {
  const permanent = !!input?.permanent;
  const timeframeDays = input?.timeframeDays ?? 0;
  if (!input || (!permanent && timeframeDays <= 0)) return null;
  return { permanent, timeframeDays: permanent ? null : timeframeDays, terms: input.terms };
}

async function readPaidAccessAuditState(versionId: number) {
  const row = await dbWrite.paidAccess.findUnique({
    where: { entityType_entityId: { entityType: 'ModelVersion', entityId: versionId } },
    select: { timeframeDays: true, terms: true },
  });
  if (!row) return null;
  return {
    permanent: row.timeframeDays == null,
    timeframeDays: row.timeframeDays,
    terms: row.terms,
  };
}

function toMonetizationAuditShape(
  m?: {
    type?: string | null;
    unitAmount?: number | null;
    sponsorshipSettings?: { type?: string | null; unitAmount?: number | null } | null;
  } | null
) {
  return m?.type
    ? {
        type: m.type,
        unitAmount: m.unitAmount ?? null,
        sponsorshipSettings: m.sponsorshipSettings
          ? {
              type: m.sponsorshipSettings.type ?? null,
              unitAmount: m.sponsorshipSettings.unitAmount ?? null,
            }
          : null,
      }
    : null;
}

// Denied and Paused are moderation decisions: an owner can neither set them nor move a version out
// of them. Once a run has started, an owner can't move the version back to a status that takes a new
// dataset either; only the run itself (failing, expiring) does that. Every other transition, replay
// included, is the training wizard's to make.
const MODERATOR_ONLY_TRAINING_STATUSES: (TrainingStatus | null)[] = [
  TrainingStatus.Denied,
  TrainingStatus.Paused,
];
function assertOwnerTrainingStatusChange(
  stored: TrainingStatus | null,
  next: TrainingStatus | null | undefined
) {
  if (next === undefined || next === stored) return;
  if (
    MODERATOR_ONLY_TRAINING_STATUSES.includes(stored) ||
    MODERATOR_ONLY_TRAINING_STATUSES.includes(next) ||
    (!isDatasetEditable(stored) && isDatasetEditable(next))
  )
    throw throwBadRequestError("A version's training status can't be changed here.");
}

// Internal and External generation are set by moderators: an owner can neither set them nor move a
// version out of them. Replaying the stored value is not a change.
const MODERATOR_MANAGED_USAGE_CONTROLS: ModelUsageControl[] = [
  ModelUsageControl.InternalGeneration,
  ModelUsageControl.ExternalGeneration,
];
function assertOwnerUsageControlChange(
  stored: ModelUsageControl,
  next: ModelUsageControl | undefined
) {
  if (next === undefined || next === stored) return;
  if (
    MODERATOR_MANAGED_USAGE_CONTROLS.includes(stored) ||
    MODERATOR_MANAGED_USAGE_CONTROLS.includes(next)
  )
    throw throwBadRequestError("This version's usage control is managed by moderators.");
}

type PublishState = {
  status: ModelStatus;
  publishedAt: Date | null;
  initialPublishedAt: Date | null;
};
const PUBLISHED_STATUSES: ModelStatus[] = [
  ModelStatus.Published,
  ModelStatus.Unpublished,
  ModelStatus.UnpublishedViolation,
];
// initialPublishedAt is write-once, so it holds after a version goes back to Draft with publishedAt
// cleared (the private-model flow does this). The status covers legacy rows with no dates.
// A scheduled version counts too, even before its date: initialPublishedAt keeps the first schedule
// date when the version is published early, so "is that date past" can't tell scheduled from live.
function hasBeenPublished(v: PublishState) {
  return !!v.initialPublishedAt || !!v.publishedAt || PUBLISHED_STATUSES.includes(v.status);
}

// A version published on a non-commercial base model keeps it: its files went out under that
// licence. Drafts can still be relabelled, and moderators correct a published mislabel.
function assertOwnerBaseModelChange(
  stored: PublishState & { baseModel: string },
  next: string | undefined
) {
  if (next === undefined || next === stored.baseModel) return;
  if (hasBeenPublished(stored) && isNonCommercialBaseModel(stored.baseModel))
    throw throwBadRequestError(
      `This version was published on "${stored.baseModel}", which is licensed for non-commercial use, so its base model can't be changed. If it was labelled incorrectly, contact a moderator.`
    );
}

/** Refuses a sampling mode on a non-LoRA or on a base model with no row for it, and a band without a mode. */
export function assertRecommendedSettingsForType(
  settings: ModelVersionUpsertInput['settings'],
  { modelType, baseModel }: { modelType: ModelType; baseModel?: string | null }
) {
  const samplingMode = getLoraSamplingMode(settings);
  if (samplingMode && !TURBO_VARIANT_MODEL_TYPES.includes(modelType))
    throw throwBadRequestError('Only LoRA versions can switch the sampling mode');
  if (settings?.sampling && !samplingMode)
    throw throwBadRequestError('Only sampling mode LoRAs carry their own sampling');
  if (samplingMode && !getSamplingModes(baseModel ?? '').some((m) => m.mode === samplingMode.mode))
    throw throwBadRequestError(
      `${samplingModeLoraLabel(samplingMode.mode)}s are not supported for ${
        baseModel ?? 'this base model'
      }`
    );
}

type TurboLoraCandidate = { baseModel: string; type: ModelType; settings: unknown };

/** Whether a checkpoint of this base model may keep this LoRA as its stored Turbo LoRA. */
export function fitsAsTurboLora(checkpointBaseModel: string, lora: TurboLoraCandidate) {
  if (!getSamplingModes(checkpointBaseModel).some((m) => m.mode === 'turbo')) return false;
  if (getLoraSamplingMode(lora.settings)?.mode !== 'turbo') return false;
  return getAddonOptions(checkpointBaseModel).some(
    (o) =>
      o.type === lora.type &&
      TURBO_VARIANT_MODEL_TYPES.includes(o.type) &&
      [...o.full, ...o.partial].includes(lora.baseModel)
  );
}

/**
 * The previous release serves a checkpoint's stored Turbo LoRA to every viewer as its toggle's
 * default, so an unfit one is dropped, not refused: the editor has no control to clear it.
 */
export async function withCheckedTurboLora<T extends ModelVersionUpsertInput['settings']>(
  settings: T,
  { modelType, baseModel }: { modelType: ModelType; baseModel?: string | null }
): Promise<T> {
  if (!settings?.generation) return settings;
  if (modelType !== 'Checkpoint') return { ...settings, generation: undefined };
  const id = settings.generation.turboLora?.id;
  if (!id) return settings;
  const lora = await getVersionById({
    id,
    select: { baseModel: true, settings: true, model: { select: { type: true } } },
  });
  if (lora && fitsAsTurboLora(baseModel ?? '', { ...lora, type: lora.model.type })) return settings;
  return { ...settings, generation: { ...settings.generation, turboLora: null } };
}

/**
 * Recommended-resource rows only write `strength`; spreading the row's settings JSON would
 * clobber the resource's hydrated `settings`.
 */
export function withPairedStrength<T extends GenerationResource>(
  resource: T,
  row: unknown
): T & { strength: number } {
  const strength = (row as { strength?: number | null } | null | undefined)?.strength;
  return asResourceValue(resource, strength);
}

// `trainedWords` is a nullable column (TEXT[], no default), and some versions hold NULL. Prisma's
// model reads turn that NULL into [], but a `$queryRaw` returns it as null, so a row read raw must
// be typed to say so.
type VersionText = { name: string; trainedWords: string[] | null };

/** The name and trained words a write would change: everything, for a version not yet stored. */
function changedVersionText(
  next: { name?: string | null; trainedWords?: string[] | null },
  stored: VersionText | null
) {
  if (!stored) return [next.name, ...(next.trainedWords ?? [])];
  const storedWords = new Set(stored.trainedWords);
  return [
    next.name !== stored.name ? next.name : undefined,
    ...(next.trainedWords ?? []).filter((word) => !storedWords.has(word)),
  ];
}

/** NULL and [] are the same stored text: both mean the version has no trained words. */
function sameVersionText(a: VersionText, b: VersionText) {
  const aWords = a.trainedWords ?? [];
  const bWords = b.trainedWords ?? [];
  return (
    a.name === b.name &&
    aWords.length === bWords.length &&
    aWords.every((word, i) => word === bWords[i])
  );
}

function versionTextEditActivities(
  stored: { name: string; description: string | null; trainedWords: string[] | null },
  data: { name?: string; description?: string | null; trainedWords?: string[] }
) {
  const activities: Array<'editName' | 'editDescription' | 'editTrainedWords'> = [];
  if (nameEdited(stored.name, data.name)) activities.push('editName');
  if (htmlEdited(modelVersionUpsertSchema2.shape.description, stored.description, data.description))
    activities.push('editDescription');
  if (wordsEdited(stored.trainedWords, data.trainedWords)) activities.push('editTrainedWords');
  return activities;
}

export const upsertModelVersion = async ({
  id,
  monetization,
  settings,
  recommendedResources,
  templateId,
  paidAccess,
  donationGoal,
  rightsAffirmed,
  baseModelAttested,
  meta: metaInput,
  tracker,
  actorUserId,
  isModerator,
  impersonatedBy,
  licensingSourceCoercedReason,
  ...data
}: Omit<ModelVersionUpsertInput, 'trainingDetails'> & {
  meta?: Prisma.ModelVersionCreateInput['meta'];
  trainingDetails?: Prisma.ModelVersionCreateInput['trainingDetails'];
  tracker?: Tracker;
  actorUserId?: number;
  isModerator?: boolean;
  impersonatedBy?: number | null;
  /**
   * Why the controller cleared `licensingSourceVersionId` — `model-type-mismatch`,
   * `base-model-mismatch`, `not-a-root` or `model-not-found`. A rule acting, not the actor, and the
   * audit says which rule: otherwise the repairs land in the change log as edits by creators who did
   * nothing, and a moderator reading the history cannot tell a type mismatch from an unreadable model.
   */
  licensingSourceCoercedReason?: LicensingSourceRejection;
}) => {
  const patternLogIds = { entityType: 'ModelVersion', entityId: id, userId: actorUserId };
  const modActor =
    actorUserId != null
      ? moderatorActor({ id: actorUserId, isModerator, impersonatedBy })
      : undefined;
  await throwOnBlockedUserContent(data.description, {
    isModerator,
    surface: 'modelVersion',
    ...patternLogIds,
  });

  // Name and trained words are scanned only where they DIFFER from the stored row.
  // `requestReviewHandler` and `declineReviewHandler` replay the stored row through here with no
  // moderator flag, and the link half exempts nobody, so scanning the full values would make a
  // version that trips a list impossible to decline or resubmit: the guard would block the remedy
  // for the abuse it found. A replay changes nothing, so it scans nothing.
  //
  // 🔴 Do not "simplify" this to scanning `data.name` and `data.trainedWords` outright. That was
  // tried, and it is the defect above. The transaction below re-reads the row under a lock and
  // refuses if it moved, so a concurrent edit cannot change what this diff was taken against.
  const storedText =
    id && !templateId
      ? await dbWrite.modelVersion.findUnique({
          where: { id },
          select: { name: true, trainedWords: true },
        })
      : null;
  await throwOnBlockedUserContent(changedVersionText(data, storedText), {
    isModerator,
    surface: 'modelVersion',
    ...patternLogIds,
  });
  // Version names and trigger words show on .com unchanged: the .com face re-check rates them
  // (queued after commit).
  const trainedWordsChanged = wordsEdited(storedText?.trainedWords, data.trainedWords);
  const comTextChanged =
    trainedWordsChanged || (data.name !== undefined && data.name !== storedText?.name);

  // `undefined` means the caller didn't send a fee at all — requestReviewHandler / declineReviewHandler
  // pass a partial version — so only an explicitly supplied fee may rewrite fee state below. Treating
  // absent as cleared would wipe a creator's fee when a moderator declines a review.
  // Note the model-level strip below bypasses this: on a POI model the fee columns are cleared even when
  // the caller sent no fee at all, which is how a partial write (a moderator review action) stops
  // carrying one forward.
  let feeProvided = data.licensingFee !== undefined;
  const hasLicensingFee = data.licensingFee != null && data.licensingFee > 0;

  // A cleared fee persists NULL, not 0: the monetization guard below (and the studio's fee filters)
  // read a stored 0 as "still has a fee".
  if (feeProvided && !hasLicensingFee) {
    data.licensingFee = null;
    data.licensingFeeType = null;
    data.licensingFeeSettlementCurrency = null;
  }

  // Get model information to check NSFW + restricted base model combination
  const model = await dbWrite.model.findUniqueOrThrow({
    where: { id: data.modelId },
    select: { nsfw: true, meta: true, userId: true, poi: true, availability: true, type: true },
  });
  settings = writeSamplingModeSettings(
    settings,
    getSamplingModes(data.baseModel ?? '').find((m) => m.mode === 'turbo')?.sampling ?? undefined
  );
  assertRecommendedSettingsForType(settings, { modelType: model.type, baseModel: data.baseModel });
  settings = await withCheckedTurboLora(settings, {
    modelType: model.type,
    baseModel: data.baseModel,
  });

  // Model-level monetization policy, enforced here because the editors are only the explanation. A POI
  // model earns nothing; a private model can't be sold. STRIPPED rather than rejected: every edit
  // resubmits the whole version, and 207 POI versions already carry a stored fee — rejecting would make
  // each of them unsavable until someone cleared it by hand, which is the "blocked version saves
  // entirely" shape hot-fixed in 82f64846ba. Callers that explicitly ASK to create a charge (the REST
  // endpoint, Creator Studio) refuse instead, where there is nothing to strand.
  const policy = applyModelMonetizationPolicy(model, {
    paidAccess,
    donationGoal,
    monetization,
    licensingFee: data.licensingFee,
  });
  paidAccess = policy.paidAccess;
  donationGoal = policy.donationGoal;
  monetization = policy.monetization;
  if (policy.clearFee) {
    data.licensingFee = null;
    data.licensingFeeType = null;
    data.licensingFeeSettlementCurrency = null;
  }

  // Re-expanded from the OWNER's rows rather than trusted from the client, and before the write
  // so what is stored is what the blurb actually says. A moderator saving someone else's version
  // resolves none of their blurbs, so they get the ids the version already references instead of
  // stripping every span.
  const actorId = actorUserId ?? model.userId;
  // `id` alone is not "the row this lands on" — a templated write creates a NEW version even with
  // an id present, and that new row references nothing yet.
  const editsExistingVersion = !!id && !templateId;
  const restrictToBlurbIds =
    model.userId === actorId
      ? undefined
      : editsExistingVersion
      ? () => getReferencedBlurbIds({ entityType: 'ModelVersion', entityId: id as number })
      : // A new row references nothing yet, so there is no set to keep — and `undefined` here
        // would leave a moderator adding a version to someone else's model free to guess
        // `data-id`s and read the creator's private blurb text out of the response.
        () => [];
  // Whether the CALLER supplied the column, captured before the expansion overwrites it below.
  // A write that omits `description` — the review handlers select without it — must not
  // reconcile: Prisma leaves the column alone, so an empty expansion would delete every
  // reference row while the blurb markup stays in the body, stranding it permanently.
  const descriptionSupplied = data.description != null;
  const expansion = await expandBlurbs({
    userId: model.userId,
    html: data.description ?? '',
    restrictToBlurbIds,
  });
  if (descriptionSupplied) {
    data.description = expansion.html;
    // The guard at the top of this function saw the CLIENT's html. Blurb bodies were spliced in
    // since, so the string about to be written is one it never checked.
    await throwOnBlockedUserContent(data.description, {
      isModerator,
      surface: 'modelVersion',
      ...patternLogIds,
    });
  }

  // Validate NSFW + restricted base model combination
  if (model.nsfw && data.baseModel && isMatureRestricted(data.baseModel, 'models')) {
    throw throwBadRequestError(
      `NSFW models cannot use base models with license restrictions. The base model "${
        data.baseModel
      }" is restricted for NSFW content. Restricted base models: ${matureRestrictedBaseModels(
        'models'
      ).join(', ')}`
    );
  }

  // Non-commercial base models (e.g. Ideogram) can't be monetized — reject any
  // monetization on this version. Scoped to the version, so a model's other
  // versions on commercial base models can still monetize.
  if (isNonCommercialBaseModel(data.baseModel)) {
    const attemptsMonetization =
      (data.licensingFee != null && data.licensingFee > 0) || !!monetization?.type || !!paidAccess;
    if (attemptsMonetization) {
      throw throwBadRequestError(
        `The base model "${data.baseModel}" is licensed for non-commercial use and cannot be monetized.`
      );
    }
    // A write that omits the fee would otherwise carry a stored one forward, including one set while
    // the version was on a commercial base model.
    if (!feeProvided) {
      data.licensingFee = null;
      data.licensingFeeType = null;
      data.licensingFeeSettlementCurrency = null;
      feeProvided = true;
    }
  }

  // Publishing goes through modelVersion.publish, which enforces what this route would skip.
  if (!isModerator && (!id || templateId)) data.status = ModelStatus.Draft;

  // Check if trying to publish a model version when model is marked as cannotPublish
  const modelMeta = model.meta as ModelMeta | null;
  if (modelMeta?.cannotPublish && data.status === ModelStatus.Published) {
    throw throwBadRequestError(
      'This model version cannot be published due to moderation restrictions.'
    );
  }

  // Paid access is limited to downloadable or on-site-generation versions; API-only generation can't be
  // gated, and a gen-only version can't charge for download (mirrors updateModelVersionPaidAccess).
  if (
    !!paidAccess &&
    data.usageControl !== ModelUsageControl.Download &&
    data.usageControl !== ModelUsageControl.Generation
  ) {
    throw throwBadRequestError('Paid access is not available for this version’s usage control.');
  }
  // Migrate rather than refuse — same rule Creator Studio applies (see docs/features/monetization-rules.md).
  if (paidAccess?.terms)
    paidAccess.terms = migrateTermsForUsageControl(
      paidAccess.terms,
      data.usageControl !== ModelUsageControl.Download
    ) as typeof paidAccess.terms;

  assertPaidAccessInput(paidAccess);

  // Selling access — or charging per generation — needs the creator on record as holding the rights to
  // do so. Both channels are gated here because both are settable from this one write.
  // `versionId` must be the row this write will actually land on. A templated write creates a NEW
  // version even with an `id` present (see the branch below), so reading the affirmation off `id`
  // would let one affirmed version vouch for unlimited new monetized ones.
  const createsNewVersion = !id || !!templateId;
  const rightsAffirmation = await resolveRightsAffirmation({
    userId: actorUserId ?? model.userId,
    ownerId: model.userId,
    versionId: createsNewVersion ? undefined : id,
    // Post-policy, not `hasLicensingFee` above it: a POI version whose stored fee was just stripped
    // monetizes nothing, and asking it to affirm rights it no longer exercises makes the save impossible
    // — for a fee field the editor no longer shows.
    monetizes: policy.feeMonetizes || paidAccessCharges(paidAccess),
    rightsAffirmed,
    isModerator,
  });

  if (createsNewVersion) {
    const baseModelAttestation = resolveBaseModelAttestation({
      actorId,
      ownerId: model.userId,
      attested: baseModelAttested,
      baseModel: data.baseModel,
      modelType: model.type,
    });
    assertNoUnattestedScopeEntry({
      after: {
        baseModel: data.baseModel,
        modelType: model.type,
        status: data.status,
        meta: { baseModelAttestation },
      },
      ownerId: model.userId,
    });

    const existingVersions = await dbWrite.modelVersion.findMany({
      where: { modelId: data.modelId },
      select: {
        id: true,
        model: {
          select: { availability: true },
        },
      },
      orderBy: { index: 'asc' },
    });

    if (
      existingVersions.length > 0 &&
      existingVersions[0].model.availability === Availability.Private
    ) {
      // Ensures people won't abuse the system by adding versions to private models.
      throw throwBadRequestError('You cannot add versions to a private model.');
    }

    const version = await dbWrite.$transaction(
      async (tx) => {
        const created = await tx.modelVersion.create({
          data: {
            ...data,
            // The column is nullable with no default and the input field is optional, so a create
            // without it stored NULL, which raw reads of the row then see as null.
            trainedWords: data.trainedWords ?? [],
            meta:
              ((rightsAffirmation || baseModelAttestation
                ? {
                    ...((metaInput as Record<string, unknown> | null) ?? {}),
                    ...(rightsAffirmation ? { rightsAffirmation } : {}),
                    ...(baseModelAttestation ? { baseModelAttestation } : {}),
                  }
                : metaInput) as Prisma.ModelVersionCreateInput['meta']) ?? undefined,
            availability: [ModelStatus.Published, ModelStatus.Scheduled].some(
              (s) => s === data?.status
            )
              ? Availability.Public
              : Availability.Private,
            settings: settings !== null ? settings : Prisma.JsonNull,
            monetization:
              monetization && monetization.type
                ? {
                    create: {
                      type: monetization.type,
                      unitAmount: monetization.unitAmount,
                      currency: constants.defaultCurrency,
                      sponsorshipSettings: monetization.sponsorshipSettings
                        ? {
                            create: {
                              type: monetization.sponsorshipSettings?.type,
                              currency: constants.defaultCurrency,
                              unitAmount: monetization?.sponsorshipSettings?.unitAmount,
                            },
                          }
                        : undefined,
                    },
                  }
                : undefined,
            index: 0,
            recommendedResources: recommendedResources
              ? {
                  createMany: {
                    data: recommendedResources?.map((resource) => ({
                      resourceId: resource.resourceId,
                      settings: resource.settings !== null ? resource.settings : Prisma.JsonNull,
                    })),
                  },
                }
              : undefined,
            baseModelType: data.baseModelType ?? undefined,
          },
        });

        for (const [index, { id: existingId }] of existingVersions.entries())
          await tx.modelVersion.update({ where: { id: existingId }, data: { index: index + 1 } });

        if (modActor && modActor !== model.userId)
          await trackModActivity(
            modActor,
            { entityType: 'modelVersion', entityId: created.id, activity: 'createVersion' },
            tx
          );

        if (descriptionSupplied && expansion.evaluated)
          await reconcileBlurbReferences({
            entityType: 'ModelVersion',
            entityId: created.id,
            uses: expansion.uses,
            tx,
          });

        return created;
      },
      { maxWait: 10000, timeout: 30000 }
    );
    // First after commit, so a later step that throws cannot drop it.
    if (!isModerator && comTextChanged) {
      await queueComFaceRecheck(version.modelId);
      await queueComFaceRestore(version.modelId);
    }

    // Native: derive the gate straight from the config input (endsAt materialized at publish for a
    // timed window), and create the EA donation goal here (option A) instead of at publish.
    await writeModelVersionGateAndGoal(version, model.userId, paidAccess, donationGoal);

    if (!isModerator) scanModelAndRules(version.modelId);
    return version;
  } else {
    const existingVersion = await dbWrite.modelVersion.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        name: true,
        status: true,
        trainingStatus: true,
        description: true,
        trainedWords: true,
        publishedAt: true,
        initialPublishedAt: true,
        meta: true,
        baseModel: true,
        usageControl: true,
        flags: true,
        licensingFee: true,
        licensingFeeType: true,
        // Read for the audit diff, not for the write. `watchedEntityFields` compares before/after by
        // key, so a watched field missing from this select silently produces no row rather than an
        // error — the audit would look wired up and record nothing.
        licensingSourceVersionId: true,
        model: {
          select: {
            id: true,
            availability: true,
            meta: true,
            type: true,
          },
        },
        monetization: {
          select: {
            id: true,
            type: true,
            unitAmount: true,
            sponsorshipSettings: {
              select: {
                id: true,
                type: true,
                unitAmount: true,
              },
            },
          },
        },
      },
    });

    // Check if trying to publish a model version when model is marked as cannotPublish
    const existingModelMeta = existingVersion.model.meta as ModelMeta | null;
    if (existingModelMeta?.cannotPublish && data.status === ModelStatus.Published) {
      throw throwBadRequestError(
        'This model version cannot be published due to moderation restrictions.'
      );
    }

    // `status` is client-settable on this route (`z.enum(ModelStatus)`, unconstrained) and rides the
    // general `...data` spread into the update, so an edit-and-save could move a published version to
    // any other status. Downloads and the public reads both gate on `status === 'Published'`, so
    // EVERY other value takes the version off the page — Draft as surely as Unpublished — and none of
    // them computes the refund that unpublishModelVersionById owes its buyers. So this refuses
    // LEAVING Published rather than listing the values that do it: an enumeration of forbidden
    // statuses is not a control, and ModelStatus has eight members.
    if (
      existingVersion.status === ModelStatus.Published &&
      data.status !== undefined &&
      data.status !== ModelStatus.Published
    ) {
      throw throwBadRequestError(
        'Use the unpublish action to take a published version down — it settles any refunds owed to buyers.'
      );
    }

    // Any other move is a publish or a takedown laundered into Draft, which modelVersion.publish then
    // accepts. The form and the review handlers replay the stored status, which is not a change.
    if (!isModerator && data.status !== undefined && data.status !== existingVersion.status) {
      throw throwBadRequestError(
        "Use the publish or unpublish action to change a version's status."
      );
    }

    if (!isModerator) {
      if (data.modelId !== undefined && data.modelId !== existingVersion.model.id) {
        throw throwBadRequestError('A version cannot be moved to another model.');
      }
      assertOwnerTrainingStatusChange(existingVersion.trainingStatus, data.trainingStatus);
      assertOwnerBaseModelChange(existingVersion, data.baseModel);
      assertOwnerUsageControlChange(existingVersion.usageControl, data.usageControl);
    }

    const baseModel = data.baseModel ?? existingVersion.baseModel;
    const baseModelAttestation = resolveBaseModelAttestation({
      actorId,
      ownerId: model.userId,
      attested: baseModelAttested,
      baseModel,
      modelType: model.type,
      existingMeta: existingVersion.meta,
    });
    assertNoUnattestedScopeEntry({
      before: {
        baseModel: existingVersion.baseModel,
        modelType: existingVersion.model.type,
        publishedAt: existingVersion.publishedAt,
      },
      after: {
        baseModel,
        modelType: model.type,
        status: data.status ?? existingVersion.status,
        meta: baseModelAttestation ? { baseModelAttestation } : existingVersion.meta,
      },
      ownerId: model.userId,
    });

    const mergedMeta =
      metaInput || rightsAffirmation || baseModelAttestation
        ? {
            ...((existingVersion.meta as Record<string, unknown> | null) ?? {}),
            ...((metaInput as Record<string, unknown> | null) ?? {}),
            ...(rightsAffirmation ? { rightsAffirmation } : {}),
            ...(baseModelAttestation ? { baseModelAttestation } : {}),
          }
        : undefined;

    // The base model (ecosystem) and model id are in the AIR, so a bust after the write would derive
    // only the new AIRs.
    const airChanged =
      (data.baseModel !== undefined && data.baseModel !== existingVersion.baseModel) ||
      (data.modelId !== undefined && data.modelId !== existingVersion.model.id);
    const airsBeforeChange = airChanged ? await getOrchestratorVersionAirs([id]) : [];

    const version = await dbWrite.$transaction(
      async (tx) => {
        // The name and trained words were scanned as a diff against `storedText`. Lock the row and
        // refuse if either moved since, or a concurrent edit could slip an unscanned value past.
        const [locked] = await tx.$queryRaw<
          ({
            name: string;
            description: string | null;
            trainedWords: string[] | null;
            trainingStatus: TrainingStatus | null;
            usageControl: ModelUsageControl;
            availability: Availability;
          } & PublishState & { baseModel: string })[]
        >`
          SELECT name, description, "trainedWords", "trainingStatus", "baseModel", "usageControl", status,
            "publishedAt", "initialPublishedAt", availability
          FROM "ModelVersion" WHERE id = ${id} FOR UPDATE
        `;
        if (storedText && locked && !sameVersionText(locked, storedText))
          throw throwConflictError(
            'This version changed while you were saving. Reload and try again.'
          );
        // A run can start, the version publish, or a moderator change its usage control between the read
        // above and this lock.
        if (!isModerator && locked) {
          assertOwnerTrainingStatusChange(locked.trainingStatus, data.trainingStatus);
          assertOwnerBaseModelChange(locked, data.baseModel);
          assertOwnerUsageControlChange(locked.usageControl, data.usageControl);
        }

        const updated = await tx.modelVersion.update({
          where: { id },
          data: {
            ...data,
            meta: (mergedMeta as Prisma.ModelVersionUpdateInput['meta']) ?? undefined,
            availability: versionAvailabilityOnSave(locked, existingVersion.model.availability),
            settings: settings !== null ? settings : Prisma.JsonNull,
            monetization:
              existingVersion.monetization?.id && !monetization
                ? { delete: true }
                : monetization && monetization.type
                ? {
                    upsert: {
                      create: {
                        type: monetization.type,
                        unitAmount: monetization.unitAmount,
                        currency: constants.defaultCurrency,
                        sponsorshipSettings: monetization.sponsorshipSettings
                          ? {
                              create: {
                                type: monetization.sponsorshipSettings?.type,
                                currency: constants.defaultCurrency,
                                unitAmount: monetization?.sponsorshipSettings?.unitAmount,
                              },
                            }
                          : undefined,
                      },
                      update: {
                        type: monetization.type,
                        unitAmount: monetization.unitAmount,
                        currency: constants.defaultCurrency,
                        sponsorshipSettings:
                          existingVersion.monetization?.sponsorshipSettings &&
                          !monetization.sponsorshipSettings
                            ? { delete: true }
                            : monetization.sponsorshipSettings
                            ? {
                                upsert: {
                                  create: {
                                    type: monetization.sponsorshipSettings?.type,
                                    currency: constants.defaultCurrency,
                                    unitAmount: monetization?.sponsorshipSettings?.unitAmount,
                                  },
                                  update: {
                                    type: monetization.sponsorshipSettings?.type,
                                    currency: constants.defaultCurrency,
                                    unitAmount: monetization?.sponsorshipSettings?.unitAmount,
                                  },
                                },
                              }
                            : undefined,
                      },
                    },
                  }
                : undefined,
            recommendedResources: recommendedResources
              ? {
                  deleteMany: {
                    id: {
                      notIn: recommendedResources.map((resource) => resource.id).filter(isDefined),
                    },
                  },
                  createMany: {
                    data: recommendedResources
                      .filter((resource) => !resource.id)
                      .map((resource) => ({
                        resourceId: resource.resourceId,
                        settings: resource.settings !== null ? resource.settings : Prisma.JsonNull,
                      })),
                  },
                  update: recommendedResources
                    .filter((resource) => resource.id)
                    .map((resource) => ({
                      where: { id: resource.id },
                      data: {
                        settings: resource.settings !== null ? resource.settings : Prisma.JsonNull,
                      },
                    })),
                }
              : undefined,
            baseModelType: data.baseModelType ?? undefined,
          },
        });

        if (descriptionSupplied && expansion.evaluated)
          await reconcileBlurbReferences({
            entityType: 'ModelVersion',
            entityId: updated.id,
            uses: expansion.uses,
            tx,
          });

        // In the transaction, so a moderator's edit cannot commit without its log row.
        if (modActor && locked)
          for (const activity of versionTextEditActivities(locked, data))
            await trackModActivity(
              modActor,
              { entityType: 'modelVersion', entityId: updated.id, activity },
              tx
            );

        return updated;
      },
      { maxWait: 10000, timeout: 30000 }
    );
    // First after commit, so a later step that throws cannot drop it.
    if (!isModerator && comTextChanged) {
      await queueComFaceRecheck(version.modelId);
      await queueComFaceRestore(version.modelId);
    }
    if (airChanged) {
      await bustOrchestratorAirs(airsBeforeChange);
      await bustOrchestratorModelCache(version.id);
    }

    const paidAccessBefore = tracker ? await readPaidAccessAuditState(version.id) : null;
    const keptGate = await writeModelVersionGateAndGoal(
      version,
      model.userId,
      paidAccess,
      donationGoal
    );

    if (tracker) {
      const changeRows = diffEntityChanges({
        entityType: 'ModelVersion',
        entityId: version.id,
        ownerId: model.userId,
        before: {
          ...existingVersion,
          licensingFee:
            existingVersion.licensingFee != null ? Number(existingVersion.licensingFee) : null,
          monetization: toMonetizationAuditShape(existingVersion.monetization),
          paidAccess: paidAccessBefore,
        },
        after: {
          ...data,
          // Mirror the write semantics above: paidAccess + monetization are always
          // applied (absent input = gate cleared / monetization deleted).
          paidAccess: keptGate ? paidAccessBefore : toPaidAccessAuditState(paidAccess),
          monetization: toMonetizationAuditShape(monetization),
        },
        actorRole: resolveActorRole({
          actorUserId: actorUserId ?? 0,
          ownerId: model.userId,
          isModerator,
        }),
        systemFields: licensingSourceCoercedReason
          ? { licensingSourceVersionId: `cleared: ${licensingSourceCoercedReason}` }
          : undefined,
      });
      tracker.entityChanges(changeRows).catch(() => null);
    }

    // The orchestrator caches fee + payoutEnabled per version, and payoutEnabled now derives from the
    // fee, so a fee change that doesn't invalidate it keeps pricing and paying against the old value.
    // Never rejects: the write has already committed, and a failed bust must not surface as a failed save.
    const feeBefore =
      existingVersion.licensingFee != null ? Number(existingVersion.licensingFee) : null;
    const feeAfter = feeProvided ? data.licensingFee ?? null : feeBefore;
    // The type changes what the number means (Buzz per image or a percent), so it busts too.
    const typeChanged =
      data.licensingFeeType !== undefined &&
      data.licensingFeeType !== existingVersion.licensingFeeType;
    if (feeBefore !== feeAfter || typeChanged)
      await bustMvCache(version.id, version.modelId, actorUserId).catch(() => undefined);

    if (version.description !== existingVersion.description)
      await applyModelVersionContentChange({
        id: version.id,
        description: version.description ?? '',
        context: { modelId: version.modelId },
      });

    if (
      !isModerator &&
      (data.name !== undefined || data.description !== undefined || data.trainedWords !== undefined)
    )
      scanModelAndRules(version.modelId);
    // The publish handler reads this meta back and rewrites it; a replica read missing the new
    // attestation would refuse the publish, or erase the record.
    if (baseModelAttestation) await preventReplicationLag('modelVersion', version.id);
    return version;
  }
};

/**
 * The one path for "a model version's description changed": the column write plus the follow-up
 * that change implies. `upsertModelVersion` calls it, and so does the blurb fan-out — which is
 * what stops the two drifting.
 *
 * Deliberately narrow. `upsertModelVersion` is form-shaped, so a caller holding only new HTML
 * cannot use it without clearing the base model, files, monetization and recommended resources.
 *
 * The follow-up mirrors what `upsertModelVersionHandler` runs after a save, inlined rather than
 * imported: it lives in model.service.ts, which already imports this module.
 */
export async function applyModelVersionContentChange({
  id,
  description,
  context,
  expectedDescription,
}: {
  /**
   * Compare-and-set: the body this caller READ before splicing. The fan-out does load → splice →
   * save with nothing held across it, so a creator saving in that window had their edit silently
   * reverted by the replay — no error, and the save it clobbered had already returned success.
   * Supplied, a mismatch writes nothing and returns false; the reference stays pending and the
   * next pass re-reads. Omitted, the write is unconditional as before.
   */
  expectedDescription?: string;
  id: number;
  description: string;
  /**
   * A caller that has ALREADY written this body passes its post-write snapshot here. Delete it
   * from such a call site and the write below replays the body over a save that committed in
   * between.
   */
  context?: { modelId: number };
}) {
  // The blocklist can move after a blurb was saved, and the fan-out has no user in the loop to
  // catch it — same reason `applyArticleContentChange` re-checks.
  await throwOnBlockedUserContent(description, {
    surface: 'modelVersion',
    entityType: 'ModelVersion',
    entityId: id,
  });

  let modelId: number;
  if (context) {
    modelId = context.modelId;
  } else {
    const stored = await dbWrite.modelVersion.findUnique({
      where: { id },
      select: { modelId: true },
    });
    if (!stored) throw throwNotFoundError(`No model version with id ${id}`);
    modelId = stored.modelId;

    // Raw SQL because Prisma's @updatedAt fires on every client-side update(), and a blurb
    // re-materialization is not a creator edit.
    const affected =
      await dbWrite.$executeRaw`UPDATE "ModelVersion" SET description = ${description} WHERE id = ${id}${
        expectedDescription === undefined
          ? Prisma.empty
          : Prisma.sql` AND description = ${expectedDescription}`
      }`;
    if (expectedDescription !== undefined && !affected) return false;
    await preventModelVersionLagBatch(modelId, [id]);
  }

  // The public GET /api/v1/models/[id] body carries the version rows, so all of these serve the
  // pre-rewrite text until they are dropped.
  await bustModelLevelVersionCaches(modelId);
  // With a context, the caller is upsertModelVersion, which starts its own scan.
  if (!context) scanModelAndRules(modelId);

  return true;
}

// Narrow write for just the paid-access config — the studio (and any caller that only wants to edit
// monetization) doesn't have to round-trip the whole version payload through `upsertModelVersion`.
// Applies the same monetization guards, then writes PaidAccess + the donation goal natively.
export const updateModelVersionPaidAccess = async ({
  id,
  paidAccess,
  donationGoal,
  rightsAffirmed,
  tracker,
  actorUserId,
  isModerator,
}: UpdateModelVersionPaidAccessInput & {
  tracker?: Tracker;
  actorUserId?: number;
  isModerator?: boolean;
}) => {
  const existingVersion = await dbWrite.modelVersion.findUniqueOrThrow({
    where: { id },
    select: {
      id: true,
      baseModel: true,
      usageControl: true,
      modelId: true,
      meta: true,
      model: { select: { userId: true } },
    },
  });

  if (isNonCommercialBaseModel(existingVersion.baseModel) && !!paidAccess) {
    throw throwBadRequestError(
      `The base model "${existingVersion.baseModel}" is licensed for non-commercial use and cannot be monetized.`
    );
  }

  // Only downloadable or on-site-generation versions can be gated; API-only generation can't.
  if (
    !!paidAccess &&
    existingVersion.usageControl !== ModelUsageControl.Download &&
    existingVersion.usageControl !== ModelUsageControl.Generation
  ) {
    throw throwBadRequestError('Paid access is not available for this version’s usage control.');
  }

  if (paidAccess?.terms)
    paidAccess.terms = migrateTermsForUsageControl(
      paidAccess.terms,
      existingVersion.usageControl !== ModelUsageControl.Download
    ) as typeof paidAccess.terms;

  assertPaidAccessInput(paidAccess);

  const rightsAffirmation = await resolveRightsAffirmation({
    userId: actorUserId ?? existingVersion.model.userId,
    ownerId: existingVersion.model.userId,
    versionId: id,
    monetizes: paidAccessCharges(paidAccess),
    rightsAffirmed,
    isModerator,
    existingMeta: existingVersion.meta,
  });
  const { modelId } = existingVersion;
  const paidAccessBefore = tracker ? await readPaidAccessAuditState(id) : null;
  // Native: paid access + donation goal are written directly (a published version's existing goal is
  // never replaced — ensureDonationGoal is create-once). Shares upsertModelVersion's write+bust tail.
  const keptGate = await writeModelVersionGateAndGoal(
    { id, modelId },
    existingVersion.model.userId,
    paidAccess,
    donationGoal
  );

  // After the gate write, so a failed write can't leave the version marked as having affirmed a price
  // it never got. Merged in SQL rather than read-modify-write: `meta` is shared with moderation flags
  // (needsReview / declinedReason), and rewriting the whole object would clobber a concurrent change.
  // A kept gate applied no price, so there is nothing affirmed.
  if (rightsAffirmation && !keptGate)
    await dbWrite.$executeRaw`
      UPDATE "ModelVersion"
      SET meta = ${asJsonbObjectSql('meta')} || ${JSON.stringify({ rightsAffirmation })}::jsonb
      WHERE id = ${id}
    `;

  if (tracker) {
    const changeRows = diffEntityChanges({
      entityType: 'ModelVersion',
      entityId: id,
      ownerId: existingVersion.model.userId,
      before: { paidAccess: paidAccessBefore },
      after: { paidAccess: keptGate ? paidAccessBefore : toPaidAccessAuditState(paidAccess) },
      actorRole: resolveActorRole({
        actorUserId: actorUserId ?? 0,
        ownerId: existingVersion.model.userId,
        isModerator,
      }),
    });
    tracker.entityChanges(changeRows).catch(() => null);
  }

  return { id, modelId };
};

// Evict the by-hash single-lookup endpoint from the Cloudflare edge.
//
// `GET /api/v1/model-versions/by-hash/[hash]` is a PublicEndpoint edge-cached
// via Cache-Control (s-maxage) and emits NO Cache-Tag, so the tag-based
// purge (which resolves tags→urls out of Redis) can't target it. The only
// lever is a purge by exact URL. When a version is unpublished/deleted the
// endpoint should stop resolving it (Published-only filter), and when a
// version is published a previously-cached 404 should be dropped so it starts
// resolving — both need the cached response evicted early rather than waiting
// out the TTL.
//
// The endpoint's zod schema uppercases the hash, so the canonical cache key is
// the uppercase URL. The Cloudflare cache key is the raw request URL and is
// case-sensitive, and clients may request either casing, so we purge both the
// upper- and lower-case variants for each hash.
async function purgeModelVersionByHashCache(hashes: string[]) {
  const unique = [...new Set(hashes.filter(Boolean))];
  if (!unique.length) return;

  const origin = getBaseUrl();
  const urls = [
    ...new Set(
      unique.flatMap((hash) => {
        const upper = hash.toUpperCase();
        const lower = hash.toLowerCase();
        const variants = upper === lower ? [upper] : [upper, lower];
        return variants.map((h) => `${origin}/api/v1/model-versions/by-hash/${h}`);
      })
    ),
  ];

  await purgeCache({ urls });
}

/**
 * Purge the edge-cached public API bodies that carry a model's showcase, once its minor or SFW-only
 * flag or its held gallery level changes: by-hash for every file of its versions, and the model and
 * version by-id URLs. The origin's model response goes first, so the edge cannot refill from it.
 * URLs with a query string are left to their TTL.
 */
export async function purgePublicModelShowcaseEdgeCache(
  modelId: number,
  modelVersionIds: number[]
) {
  await purgeModelVersionByHashCacheById(modelVersionIds);
  const origin = getBaseUrl();
  await purgeCache({
    urls: [
      `${origin}/api/v1/models/${modelId}`,
      ...modelVersionIds.map((id) => `${origin}/api/v1/model-versions/${id}`),
    ],
  });
}

// Resolve versions' file hashes then purge the by-hash edge cache. Used by the
// showcase purge and publish/unpublish, where the ModelFile/ModelFileHash rows still exist. The
// delete path can't use this (the cascade removes the rows), so it snapshots
// the hashes inside the transaction and calls purgeModelVersionByHashCache
// directly.
async function purgeModelVersionByHashCacheById(modelVersionIds: number[]) {
  if (!modelVersionIds.length) return;
  const hashes = await dbRead.modelFileHash.findMany({
    where: { file: { modelVersionId: { in: modelVersionIds } } },
    select: { hash: true },
  });
  await purgeModelVersionByHashCache(hashes.map((h) => h.hash));
}

export const deleteVersionById = async ({
  id,
  isModerator,
}: GetByIdInput & { isModerator?: boolean }) => {
  // Populated inside the tx so the snapshot is consistent with the cascade.
  let modelFileUrls: string[] = [];
  // Snapshot the by-hash cache keys inside the tx too — the version cascade
  // nukes ModelFileHash rows, so they must be read before the delete.
  let modelFileHashes: string[] = [];

  const version = await withVersionAirBust([id], () =>
    dbWrite.$transaction(async (tx) => {
      // Locked, so a run can't enter a locked status between this check and the delete.
      const [run] = await tx.$queryRaw<{ trainingStatus: TrainingStatus | null; flags: number }[]>`
      SELECT "trainingStatus", flags FROM "ModelVersion" WHERE id = ${id} FOR UPDATE
    `;
      // The lock stops the owner pulling the weights; it never blocks a moderator's removal.
      if (run && !isModerator && isWeightsLocked(run.flags))
        throw throwBadRequestError(
          "This version's weights are locked, so it can't be deleted until a moderator unlocks them."
        );
      if (
        !isModerator &&
        run?.trainingStatus &&
        versionRemovalLockedTrainingStatuses.includes(run.trainingStatus)
      )
        throw throwBadRequestError(
          "This version's training run is in progress, under review or denied, so it can't be deleted."
        );

      // Snapshot URLs + hashes inside the tx — must read before the cascade nukes
      // the ModelFile / ModelFileHash rows.
      const files = await tx.modelFile.findMany({
        where: { modelVersionId: id },
        select: { url: true, hashes: { select: { hash: true } } },
      });
      modelFileUrls = files.map((f) => f.url);
      modelFileHashes = files.flatMap((f) => f.hashes.map((h) => h.hash));

      const data = await tx.modelVersion.findFirstOrThrow({
        where: { id },
        select: {
          id: true,
          modelId: true,
          status: true,
          meta: true,
        },
      });

      const meta = data.meta as ModelVersionMeta;
      if (meta?.hadEarlyAccessPurchase) {
        if (!isModerator) {
          throw throwBadRequestError(
            'Cannot delete a model version that has had early access purchases.'
          );
        }
        // Moderators may only delete once the early access period is over —
        // deleting mid-period would strip buyers of paid access with no refund. Read the gate row
        // fresh from the tx (primary), not the cache/replica: this guard protects buyers' money, so
        // it must not act on a lagged endsAt. Timed gate only; permanent (endsAt null) never blocked.
        const paidAccess = await tx.paidAccess.findUnique({
          where: { entityType_entityId: { entityType: 'ModelVersion', entityId: id } },
        });
        if (paidAccess && isTimedGateActive(paidAccess)) {
          throw throwBadRequestError(
            'Cannot delete a model version while its early access period is still active.'
          );
        }
      }

      // EntityAccess and PaidAccess are polymorphic (no FK), so the version cascade won't remove
      // purchased-access / gate rows — clean them up here or they orphan. (A permanent gate passes
      // the delete guard above, so its PaidAccess row would otherwise survive and inflate the owner's
      // permanent-cap count.)
      await tx.entityAccess.deleteMany({
        where: { accessToId: id, accessToType: 'ModelVersion' },
      });
      await tx.paidAccess.deleteMany({
        where: { entityType: 'ModelVersion', entityId: id },
      });

      // The caller returns the whole row, so it is read here, under the lock taken above.
      const deleted = await tx.modelVersion.findUniqueOrThrow({ where: { id } });
      const removed = await tx.$executeRaw`DELETE FROM "ModelVersion" WHERE id = ${id}`;
      if (!removed) throw throwNotFoundError(`No model version with id ${id}`);
      await updateModelLastVersionAt({ id: deleted.modelId, tx });

      return deleted;
    })
  );

  // Post-commit: deleteBidsForModelVersion issues external Buzz refunds
  // (buzzApiFetch + retries) and notifications. It runs on its own connection
  // (no tx), so awaiting it inside the interactive transaction only added an
  // external HTTP round-trip to the txn's wall-clock budget for no atomicity
  // benefit — a Postgres rollback can't undo a refund that already hit the Buzz
  // ledger. Behavior change: a refund failure no longer rolls back the version
  // delete (the delete is already committed); it's best-effort + logged here,
  // consistent with the other post-commit side effects below.
  try {
    await deleteBidsForModelVersion({ modelVersionId: id });
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-version-delete-bids',
      message: `Failed to delete/refund bids for deleted model version ${id}`,
      error,
    });
  }

  // Post-commit: Redis-level flags and cache busts must run only after the
  // Postgres transaction actually commits. Running them inside the txn would
  // invalidate caches on rollback, and would publish a lag flag for a delete
  // that never happened.
  // Each step is independently best-effort: a Redis blip on the lag flag must
  // NOT shortcut the cache bust or the S3 cleanup, otherwise we leak orphan
  // objects in B2/R2 every time Redis hiccups during a delete.
  try {
    await preventModelVersionLag(version.modelId, version.id);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-version-delete-prevent-lag',
      message: `Failed to set lag flag for deleted model version ${id}`,
      error,
    });
  }
  try {
    await bustMvCache(version.id, version.modelId);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-version-delete-bust-cache',
      message: `Failed to bust cache for deleted model version ${id}`,
      error,
    });
  }
  // Best-effort: evict the by-hash single-lookup endpoint from the edge so the
  // deleted version stops resolving by-hash before the cache TTL expires. A
  // purge failure must not fail the (already-committed) delete.
  try {
    await purgeModelVersionByHashCache(modelFileHashes);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-version-delete-purge-by-hash',
      message: `Failed to purge by-hash edge cache for deleted model version ${id}`,
      error,
    });
  }

  // Post-commit S3 cleanup — only after Postgres confirms the delete stuck.
  // Keyed on ModelFile.url; this deletes the bytes for non-tiered / legacy
  // files. For a TIERED file ModelFile.url is a known-stale pointer, so this
  // path misses the real object — the deregister step below is what stops that
  // leak. The two are complementary; keep both.
  if (modelFileUrls.length > 0) {
    try {
      await deleteModelFileObjects(modelFileUrls);
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'model-version-delete-s3-objects',
        message: `Failed to delete S3 objects for model version ${id}`,
        error,
      });
    }
  }

  // Post-commit: deregister storage-resolver file_locations rows for this
  // version. For a tiered file the real backend object is keyed by
  // file_locations.path (not the stale ModelFile.url the S3 cleanup used), and
  // the surviving row keeps that object whitelisted against the dereference-
  // quarantine sweep. Removing the row turns the now catalog-gone object into a
  // true storage orphan the existing sweep reclaims (reversibly) on its next
  // cycle. deregisterFileLocations is best-effort and never throws, but wrap it
  // anyway so a future change can't turn a registry blip into a failed delete.
  try {
    await deregisterFileLocations(id);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-version-delete-deregister-file-locations',
      message: `Failed to deregister file locations for model version ${id}`,
      error,
    });
  }

  return version;
};

export const updateModelVersionById = async ({
  id,
  data,
  enforceTakedown,
}: GetByIdInput & {
  data: Prisma.ModelVersionUpdateInput;
  /** Refuse a version, or a version of a model, a moderator took down: true for everyone but moderators. Required, so no caller skips it by omission. */
  enforceTakedown: boolean;
}) => {
  // Check if trying to publish a model version when model is marked as cannotPublish
  if (data.status === ModelStatus.Published) {
    const modelVersion = await dbWrite.modelVersion.findUniqueOrThrow({
      where: { id },
      select: {
        model: {
          select: { meta: true },
        },
      },
    });

    const modelMeta = modelVersion.model.meta as ModelMeta | null;
    if (modelMeta?.cannotPublish) {
      throw throwBadRequestError(
        'This model version cannot be published due to moderation restrictions.'
      );
    }
  }

  // Peel off a plain-Date publishedAt so it can be routed through the
  // anti-bump guard. Other update-input shapes (null, FieldUpdateOperations,
  // undefined) flow through prisma .update() unchanged. Wrapped in a tx so
  // the two writes can't half-apply.
  const publishedAt = data.publishedAt instanceof Date ? data.publishedAt : undefined;
  const restData = publishedAt !== undefined ? { ...data, publishedAt: undefined } : data;

  const result = await dbWrite.$transaction(async (tx) => {
    if (enforceTakedown && (await readDownedVersion(tx, id, 'update')))
      throw throwAuthorizationError('You are not authorized to publish this model version');
    const updated = await tx.modelVersion.update({ where: { id }, data: restData });
    if (publishedAt !== undefined) {
      const writeCount = await tx.$executeRaw`
        UPDATE "ModelVersion"
        SET "publishedAt" = ${publishedAt}
        WHERE id = ${id}
        AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
      `;
      // Reflect the guard outcome on the returned object. tx.modelVersion
      // .update() captured row state BEFORE this raw write, so without
      // patching here callers reading `result.publishedAt` would see the
      // pre-guard value. When writeCount = 0 the guard blocked the write
      // and the original returned value is still authoritative.
      if (writeCount > 0) updated.publishedAt = publishedAt;
      // Materialize the timed gate from the date the version carries, as in
      // publishModelVersionsWithEarlyAccess. No-op without a PaidAccess row.
      if (updated.publishedAt != null) {
        await materializePaidAccessEndsAt(id, updated.publishedAt, tx, {
          pendingOnly: writeCount === 0,
        });
      }
    }
    return updated;
  });

  await preventModelVersionLag(result.modelId, id);
  await bustMvCache(id, result.modelId);
};

export const publishModelVersionsWithEarlyAccess = async ({
  modelVersionIds,
  modelId,
  publishedAt,
  meta,
  tx,
  continueOnError = false,
}: {
  modelVersionIds: number[];
  /** Restricts the publish to versions of this model. */
  modelId?: number;
  publishedAt?: Date;
  meta?: ModelVersionMeta;
  tx?: Prisma.TransactionClient;
  continueOnError?: boolean;
}) => {
  if (modelVersionIds.length === 0) return [];
  const dbClient = tx ?? dbWrite;

  const versions = await dbClient.modelVersion.findMany({
    where: { id: { in: modelVersionIds }, ...(modelId !== undefined ? { modelId } : {}) },
    select: {
      id: true,
      name: true,
      baseModel: true,
      publishedAt: true,
      model: { select: { id: true, userId: true, name: true, nsfw: true, meta: true } },
    },
  });

  // Validate NSFW + restricted base model combination for all versions
  for (const version of versions) {
    if (
      version.model.nsfw &&
      version.baseModel &&
      isMatureRestricted(version.baseModel, 'models')
    ) {
      throw throwBadRequestError(
        `Cannot publish NSFW model version "${
          version.name
        }" with restricted base model. The base model "${
          version.baseModel
        }" does not permit NSFW content. Restricted base models: ${matureRestrictedBaseModels(
          'models'
        ).join(', ')}`
      );
    }

    // Check if model is marked as cannotPublish
    const modelMeta = version.model.meta as ModelMeta | null;
    if (modelMeta?.cannotPublish) {
      throw throwBadRequestError(
        `Model version "${version.name}" cannot be published due to moderation restrictions.`
      );
    }
  }

  const updatedVersions = await Promise.all(
    versions.map(async (currentVersion) => {
      try {
        const updatedVersion = await dbClient.modelVersion.update({
          where: { id: currentVersion.id },
          data: {
            status: ModelStatus.Published,
            meta,
            availability: Availability.Public,
          },
          select: {
            id: true,
            modelId: true,
            baseModel: true,
            model: { select: { userId: true, id: true, type: true, nsfw: true } },
          },
        });

        // Anti-bump guard: publishedAt is immutable once a version has gone
        // public. Allowed transitions: NULL (Draft) -> set, or future
        // (Scheduled) -> reschedule. Republish of an already-public version
        // is a no-op for this column.
        let livePublishedAt = currentVersion.publishedAt;
        let wrotePublishedAt = false;
        if (publishedAt !== undefined) {
          const writeCount = await dbClient.$executeRaw`
            UPDATE "ModelVersion"
            SET "publishedAt" = ${publishedAt}
            WHERE id = ${currentVersion.id}
            AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
          `;
          wrotePublishedAt = writeCount > 0;
          if (wrotePublishedAt) livePublishedAt = publishedAt;
        }
        // Materialize the timed gate (endsAt = publishedAt + timeframeDays) from the date the version
        // actually carries, whether or not this call wrote it. A version can arrive here already dated
        // in the past: the scheduled-publishing job passes no publishedAt, and "publish now" from a client
        // whose clock runs ahead lands as a schedule seconds out, then gets published directly once that
        // moment has passed. Materializing only on a write left those with endsAt NULL, which every read
        // treats as a PERMANENT gate. Without a write it only fills a NULL endsAt: a set one is the date
        // creators and buyers have seen. A write (Draft -> live, or a reschedule) moves it.
        if (livePublishedAt != null) {
          await materializePaidAccessEndsAt(currentVersion.id, livePublishedAt, dbClient, {
            pendingOnly: !wrotePublishedAt,
          });
        }

        await bustMvCache(updatedVersion.id, updatedVersion.modelId);

        // TODO @Luis do we need to do the below here?
        // await modelsSearchIndex.queueUpdate([
        //   { id: version.model.id, action: SearchIndexUpdateQueueAction.Update },
        // ]);
        // await imagesMetricsSearchIndex.queueUpdate(
        //   images.map((image) => ({ id: image.id, action: SearchIndexUpdateQueueAction.Update }))
        // );

        return updatedVersion;
      } catch (e: any) {
        console.log(e.message);
        if (e?.message?.includes('Insufficient funds to pay for early access.')) {
          // Fire-and-forget ON PURPOSE: this runs inside an interactive $transaction (dbClient = tx,
          // see the dbWrite.$transaction caller). Awaiting a cross-service HTTP call here would hold the
          // transaction open for the client's retry window and risk the Prisma tx timeout, rolling back
          // the publish. Best-effort delivery is the right trade here.
          void createNotification({
            userId: currentVersion.model.userId,
            type: 'early-access-failed-to-publish',
            category: NotificationCategory.System,
            details: {
              error: e,
              modelVersionId: currentVersion.id,
              modelId: currentVersion.model.id,
              displayName: `${currentVersion.model.name}: ${currentVersion.name}`,
            },
            key: `early-access-failed-to-publish:${currentVersion.id}`,
          }).catch((error) => {
            // Print out any errors
            // TODO.logs: sent to logger service
            console.error(error);
          });
        }

        if (!continueOnError) throw e;
      }
    })
  );

  return updatedVersions;
};

export const publishModelVersionById = async ({
  id,
  publishedAt,
  meta,
  republishing,
  enforceTakedown,
}: PublishVersionInput & {
  meta?: ModelVersionMeta;
  republishing?: boolean;
  /** Refuse a version, or a version of a model, a moderator took down: true for everyone but moderators. Required, so no caller skips it by omission. */
  enforceTakedown: boolean;
}) => {
  let status: ModelStatus = ModelStatus.Published;
  if (publishedAt && publishedAt > new Date()) status = ModelStatus.Scheduled;
  else publishedAt = new Date();

  const versionFindArgs = {
    where: { id },
    select: {
      id: true,
      name: true,
      baseModel: true,
      publishedAt: true,
      meta: true,
      model: {
        select: {
          userId: true,
          type: true,
          name: true,
          availability: true,
          publishedAt: true,
          nsfw: true,
          meta: true,
        },
      },
    },
  } as const;
  const currentVersion = await dbRead.modelVersion.findUniqueOrThrow(versionFindArgs).catch(() => {
    dbReadFallbackCounter.inc({ entity: 'modelVersion', caller: 'publishModelVersionById' });
    return dbWrite.modelVersion.findUniqueOrThrow(versionFindArgs);
  });

  // Validate NSFW + restricted base model combination
  if (
    currentVersion.model.nsfw &&
    currentVersion.baseModel &&
    isMatureRestricted(currentVersion.baseModel, 'models')
  ) {
    throw throwBadRequestError(
      `Cannot publish NSFW model version with restricted base model. The base model "${
        currentVersion.baseModel
      }" does not permit NSFW content. Restricted base models: ${matureRestrictedBaseModels(
        'models'
      ).join(', ')}`
    );
  }

  // Check if model is marked as cannotPublish
  const modelMeta = currentVersion.model.meta as ModelMeta | null;
  if (modelMeta?.cannotPublish) {
    throw throwBadRequestError(
      'This model version cannot be published due to moderation restrictions.'
    );
  }

  // `meta` is what the write below stores, so it is the record that has to carry the attestation.
  assertBaseModelAttestations({
    versions: [{ ...currentVersion, meta: meta ?? currentVersion.meta }],
  });
  await assertNonCommercialVersionsUnmonetized([currentVersion]);
  await assertNoFailedScanFiles({ id });

  // Native: a version is "in early access" iff it has a pending (endsAt NULL) or still-active
  // (endsAt future) PaidAccess gate. A tombstone (ended gate) routes through the normal publish path.
  const paidAccessGate = await dbWrite.paidAccess.findFirst({
    where: {
      entityType: 'ModelVersion',
      entityId: id,
      OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }],
    },
    select: { entityId: true },
  });

  let movedPostIds: number[] = [];
  let keptDownPostIds: number[] = [];
  let leftPrivate = false;
  const version = await dbWrite.$transaction(
    async (tx) => {
      // Re-checked here, under a lock, because the caller's check ran before this transaction and
      // a takedown can land in between. Locked even when not enforced: it takes the model before
      // the version, and the writes below would otherwise take them the other way round.
      const downed = await readDownedVersion(tx, id, 'update');
      if (enforceTakedown && downed)
        throw throwAuthorizationError('You are not authorized to publish this model version');
      // Under the lock: a replica read can still show a version the owner just published as Draft.
      const [stored] = await tx.$queryRaw<{ status: ModelStatus; availability: Availability }[]>`
        SELECT status, availability FROM "ModelVersion" WHERE id = ${id}
      `;
      const isLive = stored?.status === ModelStatus.Published;

      let updatedVersion;
      if (status === ModelStatus.Published && paidAccessGate) {
        // Materialize the timed gate's endsAt from the publish timestamp (see the EA publish path).
        const [updated] = await publishModelVersionsWithEarlyAccess({
          modelVersionIds: [id],
          publishedAt,
          meta,
          tx,
        });

        if (!updated) {
          throw throwBadRequestError('Failed to publish model version.');
        }

        updatedVersion = updated;
        const restore = availabilityToRestoreAfterPublish(
          stored,
          currentVersion.model.availability
        );
        if (restore)
          await tx.modelVersion.update({ where: { id }, data: { availability: restore } });
        const written = restore ?? Availability.Public;
        leftPrivate =
          stored?.availability === Availability.Private && written !== Availability.Private;
      }

      if (!updatedVersion) {
        // A version scheduled for later keeps its availability until the go-live job, which offers
        // it to the Knights if it was Private; publishModelById schedules the same way. A republish
        // of a live version keeps what a save would.
        const availability = isLive
          ? versionAvailabilityOnSave(stored, currentVersion.model.availability)
          : status === ModelStatus.Scheduled
          ? undefined
          : currentVersion.model.availability;
        updatedVersion = await tx.modelVersion.update({
          where: { id },
          data: {
            // A live version stays live: put back to Scheduled with its past date, the job would
            // re-release it at once, taking a scheduled model with it.
            status: isLive ? ModelStatus.Published : status,
            meta,
            availability,
          },
          select: {
            id: true,
            modelId: true,
            baseModel: true,
            model: { select: { userId: true, id: true, type: true, nsfw: true } },
          },
        });
        // A scheduled version's images stay hidden until it goes live; only a live one is offered.
        leftPrivate =
          stored?.availability === Availability.Private &&
          (availability ?? stored?.availability) !== Availability.Private &&
          (isLive || status === ModelStatus.Published);

        // Anti-bump guard: publishedAt is immutable once a version has gone
        // public. Allowed transitions: NULL (Draft) -> set, or future
        // (Scheduled) -> reschedule. Republish of an already-public version
        // is a no-op for this column. Mirrors the Post guard below.
        await tx.$executeRaw`
          UPDATE "ModelVersion"
          SET "publishedAt" = ${publishedAt}
          WHERE id = ${id}
          AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
        `;
      }

      // Restore posts that were unpublished alongside this version, and re-target
      // posts that are still scheduled (future publishedAt) so a reschedule of the
      // version also reschedules its attached posts. The `publishedAt <= NOW()`
      // exclusion preserves the anti-bump guard for already-public posts —
      // without it, calling publish on an already-published version would
      // overwrite every attached post's publishedAt and let an owner repeatedly
      // bump old posts to the top of feeds. Mirrors the `WHERE "publishedAt" IS
      // NOT NULL` guard in the unpublish path below.
      const movedPosts = await tx.$queryRaw<{ id: number; publishedAt: Date | null }[]>`
        UPDATE "Post"
        SET
          "publishedAt" = CASE
            WHEN "metadata"->>'prevPublishedAt' IS NOT NULL
            THEN ("metadata"->>'prevPublishedAt')::timestamptz
            ELSE ${publishedAt}
          END,
          "metadata" = "metadata" - 'unpublishedAt' - 'unpublishedBy' - 'prevPublishedAt' - 'unpublishedReason'
        WHERE "userId" = ${updatedVersion.model.userId}
        AND "modelVersionId" = ${updatedVersion.id}
        AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
        RETURNING id, "publishedAt"
      `;
      ({ movedPostIds, keptDownPostIds } = splitRepublishedPosts(movedPosts));

      if (!currentVersion.model.publishedAt) {
        // Safeguard to ensure the model is marked as published if it wasn't
        // already. Anti-bump guard prevents racing writers from rewriting an
        // already-public Model.publishedAt — only NULL or future values flip.
        await tx.$executeRaw`
          UPDATE "Model"
          SET "publishedAt" = ${publishedAt}
          WHERE id = ${updatedVersion.model.id}
          AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
        `;
      }

      return updatedVersion;
    },
    { timeout: 10000 }
  );

  if (!version) throw throwNotFoundError('Something went wrong. Please try again.');

  // First after the commit, so a later step that throws cannot drop it. The publish sweep reads posts by
  // publishedAt and misses a post that was live before its version left Private.
  if (leftPrivate) void queueLeftPrivateForKnights({ modelVersionIds: [version.id] });
  // Flag replica-lag BEFORE any post-commit reader runs so lag-aware lookups
  // (dataForModelsCache.lookupFn, getDbWithoutLag) route to primary during the
  // replication window — otherwise a concurrent feed read can poison
  // dataForModelsCache with the pre-publish version state.
  await preventModelVersionLag(version.modelId, id);

  // Fetch posts and images for search-index update. Use dbWrite — these run
  // immediately after publish commit and the replica may not yet have the
  // post/image rows (especially when post + version are written in the same
  // publish flow), which would silently drop them from the search-index
  // update batch.
  const posts = await dbWrite.post.findMany({
    where: {
      modelVersionId: version.id,
      userId: version.model.userId,
      id: { notIn: keptDownPostIds },
    },
    select: { id: true },
  });
  const images = await dbWrite.image.findMany({
    where: { postId: { in: posts.map((x) => x.id) } },
    select: { id: true },
  });
  scanEntitiesInBackground(
    'Post',
    posts.map((p) => p.id)
  );
  void onStorySparkPostsRestored({ postIds: posts.map((p) => p.id) });
  syncReviewsOfMovedPosts({
    change: 'publish',
    postIds: movedPostIds,
    onReviews: (reviews) => refreshHasReceivedReviews(reviews),
  });

  await updateModelLastVersionAt({ id: version.modelId, onlyForward: republishing });
  await bustMvCache(version.id, version.modelId);

  // Best-effort: evict any cached by-hash 404 for this version's hashes so a
  // freshly-published version starts resolving by-hash immediately instead of
  // serving the stale not-found until the edge cache TTL expires.
  try {
    await purgeModelVersionByHashCacheById([version.id]);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-version-publish-purge-by-hash',
      message: `Failed to purge by-hash edge cache for published model version ${id}`,
      error,
    });
  }

  // Update search index for model and images
  await modelsSearchIndex.queueUpdate([
    { id: version.model.id, action: SearchIndexUpdateQueueAction.Update },
  ]);
  await imagesMetricsSearchIndex.queueUpdate(
    images.map((image) => ({ id: image.id, action: SearchIndexUpdateQueueAction.Update }))
  );

  return version;
};

/**
 * Whether unpublishing this version takes the whole model down with it.
 *
 * It removes the SURPRISE, not the state: unpublishing a Published version while a Scheduled one
 * waits leaves the model up (correct — a release is coming), and unpublishing that scheduled version
 * afterwards takes the early return, so a model can still end up published with nothing live under
 * it in two ordinary steps. Closing that needs a rule about scheduled versions, not a bigger count.
 *
 * 🔴 Read from the PRIMARY. On a replica this decides a take-down against lagged rows: stale-low
 * unpublishes a model whose sibling has just been published, and stale-high leaves a model
 * Published with nothing published under it — the state the cascade exists to prevent.
 *
 * The dialog and the mutation both call this, so what a creator consents to and what the server
 * does come from one answer rather than two that have to agree.
 */
export type UnpublishScope = 'model' | 'version';

export const resolveUnpublishScope = async (
  id: number
): Promise<{ kind: UnpublishScope; modelId: number }> => {
  const version = await dbWrite.modelVersion.findUniqueOrThrow({
    where: { id },
    select: { modelId: true, status: true },
  });
  // A version that is not itself published cannot be the last published one; treating it as such
  // would run a full model unpublish off an edit to a draft.
  if (version.status !== ModelStatus.Published)
    return { kind: 'version', modelId: version.modelId };

  // Scheduled counts as a sibling. unpublishModelById takes Published AND Scheduled versions down,
  // so cascading past a pending release would silently unpublish tomorrow's launch on a confirm
  // whose copy said "this is the only published version" — true, and not what the creator agreed to.
  // Leaving the model published with a scheduled release under it is the correct outcome: something
  // is coming.
  const liveSiblings = await dbWrite.modelVersion.count({
    where: {
      modelId: version.modelId,
      status: { in: [ModelStatus.Published, ModelStatus.Scheduled] },
      id: { not: id },
    },
  });
  return { kind: liveSiblings === 0 ? 'model' : 'version', modelId: version.modelId };
};

export const unpublishModelVersionById = async ({
  id,
  reason,
  customMessage,
  refundEarlyAccess,
  meta,
  user,
}: UnpublishModelSchema & {
  meta?: ModelMeta;
  user: Pick<SessionUser, 'id' | 'isModerator'>;
}) => {
  // Same obligation as unpublishing the whole model, scoped to this version: taking a version down
  // revokes its buyers' access, so recent purchases have to be refunded first. Moderators bypass it
  // exactly as they do in unpublishModelById.
  if (!user.isModerator) {
    // Same rule as unpublishModelById: only a moderator gives a reason. Without it the preserve
    // guard below has a precondition rather than an assumption on one half and not the other — an
    // owner supplying a reason takes the non-preserve branch, overwrites a moderator's verdict and
    // attribution on the version they took down, and re-fires the per-version notification.
    if (reason || customMessage)
      throw throwAuthorizationError('Only a moderator can give a reason for unpublishing.');

    const requirement = await getModelVersionEarlyAccessRefundRequirement({ id });
    if (requirement.purchases.length > 0) {
      if (!refundEarlyAccess) {
        throw throwBadRequestError(
          `Cannot unpublish a version with active early access purchases without refunding buyers. ${requirement.buyerCount} member(s) must be refunded a total of ${requirement.totalBuzz} Buzz.`
        );
      }
      const { modelId } = await dbWrite.modelVersion.findUniqueOrThrow({
        where: { id },
        select: { modelId: true },
      });
      await refundModelEarlyAccessPurchases({ modelId, requirement, scope: 'version' });
    }
  }

  const unpublishedAt = new Date().toISOString();
  const version = await dbWrite.$transaction(
    async (tx) => {
      // 🔴 Same rule as unpublishModelById, and this is the SHORTER path to the same place: a
      // moderator takes one version down, the owner calls unpublish on it with no reason, and
      // without this it lands at plain Unpublished with the owner as the actor — which is all the
      // status-keyed republish gate checks. One call, no setup.
      //
      // Preserves any moderator-only status, not UnpublishedViolation alone: Deleted is the other
      // one, and clearing it lets an owner republish a soft-deleted version.
      const existing = await tx.modelVersion.findUniqueOrThrow({
        where: { id },
        select: { status: true },
      });
      const preserveModStatus =
        !reason && constants.modPublishOnlyStatuses.includes(existing.status);

      const updatedVersion = await tx.modelVersion.update({
        where: { id },
        data: {
          status: reason
            ? ModelStatus.UnpublishedViolation
            : preserveModStatus
            ? existing.status
            : ModelStatus.Unpublished,

          // Untouched on the preserve path: the moderator's explanation is what the take-down
          // notification and the model-page banner render, and refreshing unpublishedAt re-fires
          // that notification against the creator with the owner named as the actor.
          meta: preserveModStatus
            ? (meta as Prisma.ModelVersionUpdateInput['meta']) ?? undefined
            : {
                ...meta,
                ...(reason
                  ? {
                      unpublishedReason: reason,
                      customMessage,
                    }
                  : {}),
                unpublishedAt,
                unpublishedBy: user.id,
              },
        },
        select: { id: true, model: { select: { id: true, userId: true, nsfw: true } } },
      });

      await tx.$executeRaw`
        UPDATE "Post"
        SET
          "metadata" = "metadata" || jsonb_build_object(
            'unpublishedAt', ${unpublishedAt},
            'unpublishedBy', ${user.id},
            'prevPublishedAt', "publishedAt"
          ),
          "publishedAt" = NULL
        WHERE "publishedAt" IS NOT NULL
        AND "userId" = ${updatedVersion.model.userId}
        AND "modelVersionId" = ${updatedVersion.id}
      `;

      return updatedVersion;
    },
    { timeout: 10000 }
  );

  // Post-commit only — flagging lag inside the txn would publish a flag for
  // a write that could still roll back.
  await preventModelVersionLag(version.model.id, version.id);

  // Use dbWrite for search-index lookups — replica may not yet reflect the
  // post metadata update we just committed.
  const posts = await dbWrite.post.findMany({
    where: { modelVersionId: version.id, userId: version.model.userId },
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

  await modelsSearchIndex.queueUpdate([
    { id: version.model.id, action: SearchIndexUpdateQueueAction.Update },
  ]);
  await imagesMetricsSearchIndex.queueUpdate(
    images.map((image) => ({ id: image.id, action: SearchIndexUpdateQueueAction.Delete }))
  );

  await updateModelLastVersionAt({ id: version.model.id });
  await bustMvCache(version.id, version.model.id);
  // Its posts are unpublished with it, and one may hold the model's .com cover.
  const { updateModelNsfwLevels } = await import('~/server/services/nsfwLevels.service');
  await updateModelNsfwLevels([version.model.id]);

  // Best-effort: evict the by-hash single-lookup endpoint so an unpublished
  // version stops resolving by-hash before the edge cache TTL expires.
  try {
    await purgeModelVersionByHashCacheById([version.id]);
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'model-version-unpublish-purge-by-hash',
      message: `Failed to purge by-hash edge cache for unpublished model version ${id}`,
      error,
    });
  }

  return version;
};

export const getExplorationPromptsById = async ({ id }: GetByIdInput) => {
  try {
    const prompts = await dbRead.modelVersionExploration.findMany({
      where: { modelVersionId: id },
      select: { name: true, prompt: true, index: true, modelVersionId: true },
    });

    return prompts;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const upsertExplorationPrompt = async ({
  id: modelVersionId,
  name,
  index,
  prompt,
}: UpsertExplorationPromptInput) => {
  await throwOnBlockedUserContent([name, prompt], { surface: 'explorationPrompt' });

  try {
    const explorationPrompt = await dbWrite.modelVersionExploration.upsert({
      where: { modelVersionId_name: { modelVersionId, name } },
      create: { modelVersionId, name, prompt, index: index ?? 0 },
      update: { index, prompt },
    });
    if (!explorationPrompt)
      throw throwNotFoundError(`No prompt with name ${name} belongs to version ${modelVersionId}`);

    return explorationPrompt;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const deleteExplorationPrompt = async ({
  name,
  id: modelVersionId,
}: DeleteExplorationPromptInput) => {
  try {
    const deleted = await dbWrite.modelVersionExploration.delete({
      where: { modelVersionId_name: { modelVersionId, name } },
    });
    if (!deleted)
      throw throwNotFoundError(`No prompt with name ${name} belongs to version ${modelVersionId}`);

    return deleted;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const getModelVersionsByModelType = async ({
  type,
  query,
  baseModel,
  take,
}: GetModelVersionByModelTypeProps) => {
  const sqlAnd = [Prisma.sql`mv.status = 'Published' AND m.type = ${type}::"ModelType"`];
  if (baseModel) {
    const baseModels = getSurfaceBaseModels(getSurfaceKeyFor(baseModel) ?? '');
    if (baseModels.length)
      sqlAnd.push(Prisma.sql`mv."baseModel" IN (${Prisma.join(baseModels, ',')})`);
  }
  if (query) {
    const pgQuery = '%' + query + '%';
    sqlAnd.push(Prisma.sql`m.name ILIKE ${pgQuery}`);
  }

  const results = await dbRead.$queryRaw<Array<{ id: number; name: string; modelName: string }>>`
    SELECT
      mv.id,
      mv.name,
      m.name "modelName"
    FROM "ModelVersion" mv
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE ${Prisma.join(sqlAnd, ' AND ')}
    ORDER BY m.name
    LIMIT ${take}
  `;

  return results;
};

export const earlyAccessModelVersionsOnTimeframe = async ({
  userId,
  // Timeframe is on days
  timeframe = 14,
}: EarlyAccessModelVersionsOnTimeframeSchema & {
  userId: number;
}) => {
  type ModelVersionForEarlyAccess = {
    id: number;
    modelId: number;
    createdAt: Date;
    publishedAt: Date;
    earlyAccessTimeFrame: number;
    meta: ModelVersionMeta;
    modelName: string;
    modelVersionName: string;
    userId: number;
  };

  const modelVersions = await dbRead.$queryRaw<ModelVersionForEarlyAccess[]>`
    SELECT
      mv.id,
      mv."modelId",
      mv."createdAt",
      mv."publishedAt",
      mv."earlyAccessTimeFrame",
      mv."meta",
      m.name as "modelName",
      mv.name as "modelVersionName",
      m."userId"
    FROM "ModelVersion" mv
    JOIN "Model" m ON mv."modelId" = m.id
    WHERE mv."status" = 'Published'
      AND mv."earlyAccessTimeFrame" > 0
      AND m."userId" = ${userId}
      AND GREATEST(mv."createdAt", mv."publishedAt")
        + (mv."earlyAccessTimeFrame" || ' day')::INTERVAL
        >= ${dayjs().subtract(timeframe, 'day').toDate()};
  `;

  return modelVersions;
};

type ModelVersionForGeneratedImages = {
  id: number;
  modelName: string;
  modelVersionName: string;
  userId: number;
};
type Row = { modelVersionId: number; createdAt: Date; generations: number };
export const modelVersionGeneratedImagesOnTimeframe = async ({
  userId,
  // Timeframe is on days
  timeframe = 31,
}: ModelVersionsGeneratedImagesOnTimeframeSchema & {
  userId: number;
}) => {
  const modelVersions = await dbRead.$queryRaw<ModelVersionForGeneratedImages[]>`
    SELECT
      mv.id,
      m."userId",
      m.name as "modelName",
      mv.name as "modelVersionName"
    FROM "ModelVersion" mv
    JOIN "Model" m ON mv."modelId" = m.id
    WHERE mv."status" = 'Published'
      AND m."userId" = ${userId}
  `;

  if (!clickhouse || modelVersions.length === 0) return [];
  // Capture the narrowed (non-undefined) client so the read closure below keeps the
  // type guard — TS doesn't propagate the `!clickhouse` narrowing into a callback.
  const ch = clickhouse;

  const date = dayjs().startOf('day').subtract(timeframe, 'day').toDate();

  // A transient ClickHouse blip here is a retryable dependency outage, not a query
  // fault — 503 rather than 500.
  const generationData = await runClickHouseRead(
    () => ch.$query<Row>`
      SELECT
        modelVersionId,
        createdDate AS createdAt,
        SUM(count) AS generations
      FROM orchestration.daily_resource_generation_counts
      WHERE createdDate >= ${date}
        -- A legacy import left rows dated 2079 and 2120 carrying a version's whole
        -- all-time total. Without the upper bound they answer every window, and the
        -- chart gets a point in the next century.
        AND createdDate <= today()
        AND modelVersionId IN (${modelVersions.map((x) => x.id)})
      GROUP BY modelVersionId, createdDate
      ORDER BY createdAt DESC, generations DESC;
    `,
    { path: 'model-version-generations' }
  );

  const versions = modelVersions
    .map((version) => {
      const versionData = generationData
        .filter((x) => x.modelVersionId === version.id)
        .map((x) => ({
          createdAt: dayjs(x.createdAt).format('YYYY-MM-DD'),
          generations: x.generations,
        }));

      const generations = versionData.reduce((acc, curr) => acc + curr.generations, 0);

      return { ...version, data: versionData, generations };
    })
    .filter((v) => v.data.length > 0)
    // Pre-sort by most generations.
    .sort((a, b) => b.generations - a.generations);

  return versions;
};

// Typed so a new CommercialUse member cannot be added without a clause. Restrictions are emitted
// by ABSENCE, so a member with no entry here imposes nothing and silently GRANTS the permission.
// This does not catch a member added with '' -- None is the legitimate precedent for that.
const commercialUsePermissionContent: Record<CommercialUse, string> = {
  [CommercialUse.None]: '',
  [CommercialUse.Image]: `
<b>Image Sales: Do not sell or license images generated by the Model. The following are a few examples of what is prohibited: selling or licensing a product such as a game, book, or other work that incorporates or is based on those generated images.</b>
`,
  [CommercialUse.Rent]: `
<b>Generation Services: Do not use the Model on any service that monetizes image generation. The following are a few examples of what is prohibited:
<ol type="a">
<li>Providing the Model on an as-a-service basis for a fee, whether as a subscription fee, per image generation fee, or otherwise; and</li>
<li>Providing the Model as-a-service on a platform that is ad-supported or presents advertising.</li>
</ol></b>
`,
  [CommercialUse.RentCivit]: `
<b>Civitai Generation Services: Do not run the Model on the Civitai platform for generation (available at [${env.NEXTAUTH_URL}/generate](/generate)).</b>
`,
  [CommercialUse.Sell]: `
<b>Sale of the Model: Do not sell or license the Model in exchange for a fee or something else of value. This restriction does not apply to a Merge.</b>
`,
  [CommercialUse.SellMerge]: `
<b>Sale of Merges: Do not sell or license a Merge in exchange for a fee or something else of value.</b>
`,
};

export function addAdditionalLicensePermissions(
  license: string,
  options: {
    modelId: number;
    modelName: string;
    versionId: number;
    username: string | null;
    allowNoCredit: boolean;
    allowDerivatives: boolean;
    allowDifferentLicense: boolean;
    allowCommercialUse: CommercialUse[];
  }
) {
  license += `
<b>Attachment B

Additional Restrictions

This Attachment B supplements the license to which it is attached (“License”). In addition to any restrictions set forth in the License, the following additional terms apply.  A restriction below that references the Model applies to the Model and Derivatives of the Model, except to the extent that restriction expressly states otherwise.  A statement that a restriction does not apply to something limits only that restriction and does not permit that thing.  “Merge” means, with respect to the Model, combining the Model or a Derivative of the Model with one or more other models to produce a single model. A Derivative of the Model will be understood to include Merges, and a Merge will be understood to include Derivatives of a Merge.

You agree to the following with respect to the Model (each a “Permission”):
</b>
`;

  if (!options.allowNoCredit) {
    const modelUrl = `${env.NEXTAUTH_URL}/models/${options.modelId}?modelVersionId=${options.versionId}`;
    const creatorUrl = `${env.NEXTAUTH_URL}/user/${options.username}`;
    const licenseUrl = `${env.NEXTAUTH_URL}/models/license/${options.versionId}`;

    license += `
<b>Creator Credit: to use or distribute the Model you must credit the creator as follows:
- Model: ${options.modelName} [${modelUrl}](${modelUrl})
- Creator: ${options.username} [${creatorUrl}](${creatorUrl})
- License: [${licenseUrl}](${licenseUrl})
</b>
`;
  }

  if (!options.allowDerivatives) {
    license += `
<b>Do not Share or make available a Merge. The following are a few examples of what is prohibited:
<ol type="a">
<li>Running an image generation service that uses a Merge; and</li>
<li>Making a Merge available for deployment by another person on an as-a-service basis, download, or otherwise.</li>
</ol></b>
`;
  }

  const additionalCommercialRestrictions = Object.entries(commercialUsePermissionContent)
    .map(([key, value]) => {
      if (options.allowCommercialUse.includes(key as CommercialUse)) return '';
      return value;
    })
    .join('');
  license += additionalCommercialRestrictions;

  // Last on purpose: it grants against every restriction above it, so nothing may be appended after.
  if (allowsDifferentLicenseOnMerges(options)) {
    license += `
<b>Changing Permissions: You may modify or eliminate any of the Permissions in this Attachment B when sharing or making available a Merge. This does not change the terms of the License itself, which continue to apply to the Merge.</b>
`;
  }

  return license;
}

// Read from the primary: the face can have been removed seconds ago. Neutral message: it must not
// disclose the model's .com status.
export async function assertSellableInDomainCurrency({
  modelId,
  buzzType,
}: {
  modelId: number;
  buzzType: BuzzSpendType;
}) {
  if (buzzType !== 'green') return;
  const face = await dbWrite.model.findUniqueOrThrow({
    where: { id: modelId },
    select: { nsfw: true, nsfwLevel: true, sfwName: true, sfwCoverImageId: true },
  });
  // A rated model with no PG/PG-13 bit is off .com whatever its nsfw flag says. Level 0 is unrated
  // (a new model's launch) and stays sellable.
  const noSfwLevel = face.nsfwLevel > 0 && (face.nsfwLevel & sfwBrowsingLevelsFlag) === 0;
  if (noSfwLevel || (face.nsfw && !hasCompleteSfwFace(face)))
    throw throwBadRequestError('This model version is not available with this currency.');
}

export const earlyAccessPurchase = async ({
  userId,
  modelVersionId,
  type = 'download',
  buzzType,
}: {
  userId: number;
  modelVersionId: number;
  type: 'generation' | 'download';
  buzzType: BuzzSpendType;
}) => {
  const permission =
    type === 'generation'
      ? EntityAccessPermission.EarlyAccessGeneration
      : EntityAccessPermission.EarlyAccessDownload;
  const purchase = EARLY_ACCESS_PURCHASES.find((kind) => kind.type === type);
  if (!purchase) throw throwBadRequestError('Unknown early access type.');
  const buzzTransactionKey = purchase.transactionKey;

  const modelVersion = await getVersionById({
    id: modelVersionId,
    select: {
      id: true,
      status: true,
      name: true,
      meta: true,
      baseModel: true,
      model: {
        select: {
          id: true,
          name: true,
          userId: true,
        },
      },
    },
  });

  if (!modelVersion) {
    throw throwNotFoundError('Model version not found.');
  }

  if (isNonCommercialBaseModel(modelVersion.baseModel)) {
    throw throwBadRequestError(notCommerciallyAvailableMessage(modelVersion.baseModel));
  }

  if (userId === modelVersion.model.userId) {
    throw throwBadRequestError('You cannot purchase early access for your own model.');
  }

  // Gate + terms sourced from PaidAccess: active <=> a row exists and endsAt is null (permanent) or
  // future. isPaidAccessActive checks the live timestamp, so a just-lapsed (tombstone) gate is rejected.
  const paidAccess = (await getPaidAccess('ModelVersion', [modelVersionId]))[modelVersionId];
  if (!paidAccess || !isPaidAccessActive(paidAccess)) {
    throw throwBadRequestError('This model version does not have early access enabled.');
  }
  const terms = paidAccess.terms as ModelVersionTerms;
  const generationTier = paidGenerationGrant(terms);

  if (buzzType === 'blue' && !acceptsBlueBuzz(terms)) {
    throw throwBadRequestError('This model version does not accept Blue Buzz.');
  }

  await assertSellableInDomainCurrency({ modelId: modelVersion.model.id, buzzType });

  // The EA donation goal is the forward relation (DonationGoal entity target), not a config back-link.
  // Only an active goal receives the purchase's donation record. We use the raw owner accessor (not the
  // public getDonationGoals, whose display filters would drop the goal for permanent/opted-out gates) —
  // safe on this buyer path because we only read `.id`/`.active` internally to attach the donation and
  // trip completion; the goal is never returned to the purchaser.
  // A completed goal ends the early-access window early, so a blue purchase must not advance one:
  // blue is granted by rewards, which would let farmed credit close a paid window for everyone.
  const ownerGoal =
    buzzType === 'blue'
      ? null
      : (await getOwnerDonationGoals('ModelVersion', [modelVersionId]))[modelVersionId];
  const earlyAccessDonationGoal = ownerGoal?.active ? ownerGoal : null;

  if (modelVersion.status !== ModelStatus.Published) {
    throw throwBadRequestError('You can only purchase early access for published models.');
  }

  if (type === 'download' && !terms.download) {
    throw throwBadRequestError('This model version does not support purchasing download.');
  }

  if (type === 'generation' && !generationTier) {
    throw throwBadRequestError('This model version does not support purchasing generation only.');
  }

  // Confirm this user does not have early access:
  const [access] = await hasEntityAccess({
    entityIds: [modelVersionId],
    entityType: 'ModelVersion',
  });

  if (
    access?.hasAccess &&
    access?.meta?.[buzzTransactionKey] &&
    (access?.permissions & permission) !== 0
  ) {
    // This user has already purchased early access.
    throw throwBadRequestError('You have already purchased early access for this model.');
  }

  let buzzTransactionId: string | undefined;
  // Generation `price` is optional — `generationPrice` applies the download-price fallback (and is
  // unit-tested in @civitai/buzz, so the charged amount stays covered).
  //
  // The stored price is the pre-sale price, permanent or timed alike.
  const storedPrice = (type === 'download' ? terms.download?.price : generationPrice(terms)) ?? 0;
  const permanent = isPermanentGate(paidAccess);
  // Sales are read from the PRIMARY, not the cached gate: a cancelled sale must stop discounting the
  // moment the creator ends it, and the cache is an hour behind with a fire-and-forget bust. The same
  // `discountedPrice` runs in getViewerMonetization, which also owns the floor — the two must agree or
  // buyers are billed a price they were never shown. Two copies of this arithmetic drifted apart once.
  const sales = await getFreshSalesForPermanentGate(modelVersionId, permanent, paidAccess.ownerId);
  const amount = discountedPrice(storedPrice, sales);

  const heldPermissions = await getModelVersionAccessPermissions(userId, modelVersionId);
  const requestedPermissions = purchase.permissions;
  if ((heldPermissions & requestedPermissions) === requestedPermissions)
    throw throwBadRequestError('You already have access to this model version.');

  try {
    // A timed early-access window and a permanent paid-access sale are different products and must be
    // separable in the ledger. They previously shared the `early-access-` prefix, leaving the description
    // string as the only signal — which made a copy edit enough to silently reclassify revenue. Both
    // prefixes are two segments, so the `<versionId>` position is unchanged for anything parsing them.
    // Readers must match BOTH: rows written before this change carry `early-access-` either way.
    const externalTransactionIdPrefix = `${
      permanent ? 'permanent-access' : 'early-access'
    }-${modelVersionId}-${type}-${userId}`;
    const data = await createMultiAccountBuzzTransaction({
      fromAccountId: userId,
      toAccountId: modelVersion.model.userId,
      amount,
      type: TransactionType.Purchase,
      description: `${permanent ? 'Gain access to model' : 'Gain early access on model'}: ${
        modelVersion.model.name
      } - ${modelVersion.name}`,
      details: { modelVersionId, type, earlyAccessPurchase: true, permanent },
      externalTransactionIdPrefix: externalTransactionIdPrefix,
      fromAccountTypes: [buzzType],
      // Paid in kind. Naming the buyer's own account is what stops the buzz
      // service applying its yellow default, which had converted every green
      // purchase into yellow for the seller since green became spendable.
      toAccountType: buzzType,
    });

    if (data?.transactionCount === 0)
      throw throwBadRequestError('Failed to create Buzz transaction.');

    buzzTransactionId = externalTransactionIdPrefix;

    // The grant is the only write whose failure warrants a refund, and it's a single
    // statement on purpose: the previous interactive transaction's client-side timeout
    // could fire while the COMMIT was still in flight on the server, so the catch
    // refunded buyers who ended up keeping access (see ClickUp 868k97v07).
    await grantModelVersionAccess({
      userId,
      modelVersionId,
      permissions: requestedPermissions,
      // Dated per purchase: a later download lands on the same row as an earlier generation
      // purchase, and the unpublish refund window runs from each one's own date.
      meta: {
        [buzzTransactionKey]: buzzTransactionId,
        [purchase.purchasedAtKey]: new Date().toISOString(),
        [purchase.amountKey]: amount,
        [purchase.buzzTypeKey]: buzzType,
      },
      addedById: userId,
    });

    // Post-grant side effects: failures here must not trigger a refund,
    // since the purchase itself (charge + grant) already succeeded.
    if (earlyAccessDonationGoal) {
      try {
        await dbWrite.donation.create({
          data: {
            amount,
            donationGoalId: earlyAccessDonationGoal.id,
            userId,
            buzzTransactionId,
          },
        });
        await checkDonationGoalComplete({ entityType: 'ModelVersion', entityId: modelVersionId });
      } catch (error) {
        logToAxiom({
          type: 'error',
          name: 'early-access-donation-goal-check',
          error,
          modelVersionId,
          donationGoalId: earlyAccessDonationGoal.id,
          buzzTransactionId,
        });
      }
    }

    if (!(modelVersion.meta as ModelVersionMeta | null)?.hadEarlyAccessPurchase) {
      try {
        await dbWrite.$queryRaw`
          UPDATE "ModelVersion"
          SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{hadEarlyAccessPurchase}', to_jsonb(${true}))
          WHERE "id" = ${modelVersionId}
            AND COALESCE((meta->>'hadEarlyAccessPurchase')::boolean, false) = false;
        `;
      } catch (error) {
        logToAxiom({
          type: 'error',
          name: 'early-access-had-purchase-flag',
          error,
          modelVersionId,
        });
      }
    }

    try {
      // Ensures user gets access to the resource after purchasing.
      await bustMvCache(modelVersionId, modelVersion.model.id, userId);
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'early-access-bust-mv-cache',
        error,
        modelVersionId,
        userId,
      });
    }

    return true;
  } catch (error) {
    if (buzzTransactionId) {
      // A thrown error does NOT prove the grant didn't commit — a timeout can fire
      // while the write is still in flight. Refunding blindly here is exactly how
      // buyers got refunded while keeping access. Verify the final DB state first,
      // re-checking to let any in-flight write land.
      let grantCommitted: boolean | undefined;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) await sleep(2000);
        try {
          const grant = await dbWrite.entityAccess.findUnique({
            where: {
              accessToId_accessToType_accessorId_accessorType: {
                accessToId: modelVersionId,
                accessToType: 'ModelVersion',
                accessorId: userId,
                accessorType: 'User',
              },
            },
            select: { meta: true },
          });
          grantCommitted =
            (grant?.meta as Record<string, unknown> | null)?.[buzzTransactionKey] ===
            buzzTransactionId;
          if (grantCommitted) break;
        } catch {
          grantCommitted = undefined;
        }
      }

      if (grantCommitted) {
        // The purchase actually went through — recover instead of refunding.
        logToAxiom({
          type: 'error',
          name: 'early-access-purchase-recovered',
          error,
          modelVersionId,
          userId,
          buzzTransactionId,
        });
        try {
          await bustMvCache(modelVersionId, modelVersion.model.id, userId);
        } catch {}
        return true;
      }

      if (grantCommitted === false) {
        await refundMultiAccountTransaction({
          externalTransactionIdPrefix: buzzTransactionId,
          description: `Refund early access on model: ${modelVersion.model.name} - ${modelVersion.name}`,
        });

        logToAxiom({
          type: 'error',
          name: 'early-access-purchase-refund',
          error,
          modelVersionId,
          buzzTransactionId,
        });
      } else {
        // Verification itself failed, so the grant state is unknown. Do NOT refund:
        // an unrefunded charge is recoverable by support via the buzz transaction id,
        // while an erroneous refund with access kept is the ongoing incident.
        logToAxiom({
          type: 'error',
          name: 'early-access-purchase-unverified',
          error,
          modelVersionId,
          userId,
          buzzTransactionId,
        });
      }
    }
    throw throwDbError(error);
  }
};

// Serve the PUBLIC (viewer-independent) donation-goal variant from the shared, modelVersionId-
// keyed cache. A missing entry means the version doesn't exist → 404, matching the uncached
// read→primary-fallback→NOT_FOUND behavior (the cache's lookupFn does the same primary
// fallback and only seeds entries for versions that exist).
const getPublicDonationGoal = async (id: number): Promise<DonationGoalWithTotal | null> => {
  const goals = await getDonationGoals('ModelVersion', [id]);
  // getDonationGoals omits non-existent versions (existing-but-no-goal → null).
  if (!(id in goals)) throw throwNotFoundError(`No model version with id ${id}`);
  return goals[id] ?? null;
};

export const modelVersionDonationGoal = async ({
  id,
  userId,
  isModerator,
}: {
  id: number;
  userId?: number;
  isModerator?: boolean;
}): Promise<DonationGoalWithTotal | null> => {
  // Fast path — a caller that can be NEITHER the owner NOR a moderator always receives the
  // public variant, which does not vary by viewer. Serve it from the shared cache with no
  // per-viewer DB read. (canSeeAllGoals below can only be true when userId === ownerId or
  // isModerator, so this branch can never be a privileged caller.)
  if (!isModerator && userId == null) {
    return getPublicDonationGoal(id);
  }

  // The caller MIGHT be privileged (owner or moderator) — resolve the version to learn the
  // owner and to 404 / fall back to the primary on replica lag.
  const donationFindArgs = donationGoalVersionFindArgs(id);
  // `kysely-hot-reads-8` on: the replica read goes through Kysely, and a missing row rejects, as
  // `findFirstOrThrow` does, so it reaches the same primary retry below.
  const readReplica = async () =>
    (await isFlipt(FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_8))
      ? readDonationGoalVersionViaKysely((await loadKyselyDb()).kyselyRead, id)
      : readDonationGoalVersionViaPrisma(dbRead, id);
  const version = await readReplica()
    .catch(() => {
      // Replica miss (often replica lag) — retry against the primary before
      // deciding the record is truly gone.
      dbReadFallbackCounter.inc({ entity: 'modelVersion', caller: 'modelVersionDonationGoal' });
      return dbWrite.modelVersion.findFirstOrThrow(donationFindArgs);
    })
    .catch((error) => {
      // Genuinely not found on the primary too (P2025) is a client/not-found
      // condition — surface 404 at the source. (The controller handler also
      // maps P2025→NOT_FOUND via throwDbError, but only once its `return` is
      // awaited; throwing here makes the 404 correct regardless of that.)
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw throwNotFoundError(`No model version with id ${id}`);
      }
      throw error;
    });

  const canSeeAllGoals = userId === version.model.userId || isModerator;

  // Logged-in but NOT the owner and NOT a moderator → still the public variant. Route through
  // the same shared cache: it can only ever hold the public payload, so no privileged/draft
  // data can leak in, and the expensive donationGoal.findMany + Donation SUM are elided.
  if (!canSeeAllGoals) {
    return getPublicDonationGoal(id);
  }

  // PRIVILEGED (owner or moderator): the raw goal incl. inactive/draft, computed fresh and NEVER
  // routed through the public cache (which holds only active goals) — so a draft-inclusive payload
  // can't leak into the shared key. Ownership was authorized above (`canSeeAllGoals`).
  return (await getOwnerDonationGoals('ModelVersion', [id]))[id] ?? null;
};

/**
 * The model-level caches that carry a version's data. Both callers below reach it: `bustMvCache`
 * after a status/takedown change, and `applyModelVersionContentChange` after a fan-out rewrite.
 *
 * One function because cache invalidation is the worst place for a second copy — the next cache
 * added here would otherwise reach one path and not the other, and the symptom ("the fan-out ran
 * but the model page still shows the old text") points nowhere near the omission.
 */
export async function bustModelLevelVersionCaches(modelIds: number | number[]) {
  const mIds = Array.isArray(modelIds) ? modelIds : [modelIds];
  // Stale entries here filter the model out of feeds (versions with status='Draft' get dropped by
  // the post-fetch transform), and `dataForModelsCache` carries `mv."description"`.
  await dataForModelsCache.refresh(mIds);
  await modelsSearchIndex.queueUpdate(
    mIds.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
  );
}

export const bustMvCache = async (
  ids: number | number[],
  modelIds?: number | number[],
  userId?: number,
  /** `orchestrator: false` for a caller that busts the orchestrator itself, with its own pacing. */
  { orchestrator = true }: { orchestrator?: boolean } = {}
) => {
  const versionIds = Array.isArray(ids) ? ids : [ids];
  await resourceDataCache.bust(versionIds);
  // The sale badge is cached per MODEL and reached only from here — Creator Studio's bust POSTs to the
  // endpoint that calls this, so without it a cancelled sale stayed advertised for the whole TTL.
  try {
    await bustModelSaleCache(versionIds);
  } catch (error) {
    // Best-effort, like the busts around it: a stale badge is not worth failing an unpublish over.
    // Logged rather than silent — a sustained Redis fault otherwise advertises stale sales for a full
    // TTL with nothing recorded anywhere.
    logToAxiom({ type: 'error', name: 'bust-model-sale-cache', message: 'sale badge', error });
  }
  // Not covered by the badge bust above: the gate row caches the sale windows too, and it is what the
  // model page prices from. Busting one and not the other left the card and the page disagreeing about
  // the same sale for the rest of the hour (868kwp6ne). Guarded like the badge for the same reason, and
  // separately from it so one Redis fault cannot take both — this row self-heals on its TTL, while the
  // search-index enqueue at the end of this function does not.
  try {
    await bustPaidAccessCache('ModelVersion', versionIds);
  } catch (error) {
    // Best-effort: a stale price on the model page is not worth failing an unpublish over.
    logToAxiom({ type: 'error', name: 'bust-paid-access-cache', message: 'gate row', error });
  }
  if (orchestrator) await bustOrchestratorModelCache(versionIds, userId);
  await modelVersionAccessCache.refresh(versionIds);
  // Refresh imagesForModelVersionsCache too — TTL is up to 1 day on Datapacket,
  // so a stale `images: []` entry from the publish race will hide the model
  // from feeds (the feed render drops items with no images for non-self
  // viewers) until the next image upload or natural expiry.
  await imagesForModelVersionsCache.refresh(versionIds);
  if (modelIds) await bustModelLevelVersionCaches(modelIds);
};

export const getWorkflowIdFromModelVersion = async ({ id }: GetByIdInput) => {
  // TODO(replica-toast): revert to dbRead once the data-packet logical subscriber replicates ModelFile.metadata TOAST correctly
  const modelVersion = await dbWrite.modelVersion.findFirst({
    where: { id },
    select: {
      id: true,
      files: {
        select: { id: true, metadata: true },
      },
    },
  });
  if (!modelVersion) return null;

  const modelFile = modelVersion.files?.[0];
  if (!modelFile) return null;

  const metadata = modelFile.metadata as ModelFileMetadata;
  if (!metadata) return null;

  const trainingResults = (metadata.trainingResults ?? {}) as TrainingResultsV2;
  return trainingResults.workflowId ?? null;
};

export const createModelVersionPostFromTraining = async ({
  modelVersionId,
  user,
}: {
  modelVersionId: number;
  user: SessionUser; // @luis: Against this personally, but the way createPostImage is implemented requires this.
}) => {
  const now = new Date();
  // TODO(replica-toast): revert to dbRead once the data-packet logical subscriber replicates ModelFile.metadata TOAST correctly
  const files = await dbWrite.modelFile.findMany({
    where: { modelVersionId, deletedAt: null },
    select: { id: true, metadata: true },
  });
  const trainingFile = files.find((file) => {
    const metadata = file.metadata as ModelFileMetadata;
    return !!metadata?.trainingResults;
  });

  if (!trainingFile) {
    return;
  }

  const fileMetadata = trainingFile.metadata as ModelFileMetadata;

  const epoch = fileMetadata.selectedEpochUrl
    ? fileMetadata.trainingResults?.epochs?.find((e) =>
        'modelUrl' in e
          ? e.modelUrl === fileMetadata.selectedEpochUrl
          : e.model_url === fileMetadata.selectedEpochUrl
      )
    : fileMetadata.trainingResults?.epochs?.[fileMetadata.trainingResults.epochs?.length - 1];

  if (!epoch) {
    return;
  }

  const imageUrls = 'sampleImages' in epoch ? epoch.sampleImages : epoch.sample_images;

  if (!imageUrls || imageUrls?.length === 0) {
    return;
  }

  const uploadedImages = (
    await Promise.all(
      imageUrls.map(async (data) => {
        const imageUrl = typeof data === 'string' ? data : data.image_url;
        // '' is a failed sample's slot; uploading it throws and fails the whole publish.
        if (!imageUrl || !isTrainingSampleUrlUsable(imageUrl)) return undefined;
        return uploadImageFromUrl({ imageUrl }).catch((error) => {
          if (error instanceof TrainingSampleRefusedError) return undefined;
          throw error;
        });
      })
    )
  ).filter((x): x is NonNullable<typeof x> => isDefined(x?.url));

  // No post rather than an empty one: publishPrivateModelVersionHandler skips any version that already has a post.
  if (!uploadedImages.length) return;

  const post = await createPost({
    userId: user.id,
    isModerator: user.isModerator,
    modelVersionId,
    publishedAt: now,
  });

  await Promise.all(
    uploadedImages.map((image, index) =>
      addPostImage({
        type: image.type,
        postId: post.id,
        index,
        modelVersionId,
        width: image.metadata?.width,
        height: image.metadata?.height,
        metadata: image.metadata as ImageMetadata,
        meta: image.meta,
        url: image.url as string,
        user,
        serverMintedUrl: true,
      })
    )
  );

  // Returned so request handlers can emit the post-create ClickHouse event
  // (track.post) — the service-level createPost above doesn't track on its own.
  return post;
};

/**
 * Resolves VAE version IDs from linked components for a set of model version IDs.
 * Returns a Map<sourceVersionId, vaeVersionId>.
 */
export async function getLinkedVaeIds(sourceVersionIds: number[]): Promise<Map<number, number>> {
  if (sourceVersionIds.length === 0) return new Map();

  const rows = await dbRead.recommendedResource.findMany({
    where: {
      sourceId: { in: sourceVersionIds },
      settings: { path: ['isLinkedComponent'], equals: true },
    },
    select: { sourceId: true, resourceId: true, settings: true },
  });

  const map = new Map<number, number>();
  for (const row of rows) {
    const s = row.settings as LinkedComponentSettings;
    if (s.componentType === 'VAE' && row.sourceId) {
      map.set(row.sourceId, row.resourceId);
    }
  }
  return map;
}

export const setLinkedComponents = async ({ id, components }: SetLinkedComponentsInput) => {
  const existing = await dbWrite.recommendedResource.findMany({
    where: {
      sourceId: id,
      settings: { path: ['isLinkedComponent'], equals: true },
    },
    select: { id: true, resourceId: true },
  });

  const ownIds = new Set(existing.map((x) => x.id));
  const linkedVersionIds = new Set(existing.map((x) => x.resourceId));
  // Saves only this version's existing links. A new link goes through `addLinkedComponent`, which
  // checks the version it links to.
  const kept = components.filter(
    (c) => (c.id !== undefined && ownIds.has(c.id)) || linkedVersionIds.has(c.resourceId)
  );
  const keptIds = new Set(kept.map((c) => c.id).filter(isDefined));
  const toDelete = [...ownIds].filter((eid) => !keptIds.has(eid));

  await dbWrite.$transaction([
    ...(toDelete.length > 0
      ? [dbWrite.recommendedResource.deleteMany({ where: { id: { in: toDelete }, sourceId: id } })]
      : []),
    ...kept.map((component) =>
      dbWrite.recommendedResource.upsert({
        where: { id: component.id !== undefined && ownIds.has(component.id) ? component.id : -1 },
        create: {
          resourceId: component.resourceId,
          sourceId: id,
          settings: component.settings,
        },
        update: {
          settings: component.settings,
        },
      })
    ),
  ]);

  const source = await dbWrite.modelVersion.findUnique({
    where: { id },
    select: { modelId: true },
  });
  if (source) await preventModelVersionLag(source.modelId, id);
};

export const addLinkedComponent = async (
  input: AddLinkedComponentInput & {
    userId: number;
    isModerator?: boolean;
    /** A system job's storage dedupe, not a moderator's remedy: the weights lock refuses it. */
    housekeeping?: boolean;
  }
) => {
  const { userId, isModerator } = input;

  type LinkedFile = {
    id: number;
    name: string;
    sizeKB: number;
    type: string;
    metadata: unknown;
  };

  let linkedFile: LinkedFile;
  // `resourceId` is the linked/canonical version stored on the row. When an
  // explicit file is given we take it from the file itself (authoritative);
  // otherwise it's the version the caller passed.
  let resourceId = input.targetVersionId;

  if (input.targetFileId != null) {
    const file = await dbRead.modelFile.findUnique({
      where: { id: input.targetFileId },
      select: {
        id: true,
        name: true,
        sizeKB: true,
        type: true,
        metadata: true,
        modelVersionId: true,
        modelVersion: { select: { model: { select: { userId: true } } } },
      },
    });

    if (!file) throw new TRPCError({ code: 'NOT_FOUND', message: 'Linked file not found' });

    // The version being edited (`input.id`) already passed isOwnerOrModerator;
    // this guards the *referenced* file's owner.
    if (!isModerator && file.modelVersion.model.userId !== userId)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not own the file you are trying to link',
      });

    // resourceId + returned version data come from the file's parent version, so a
    // targetVersionId that disagrees would produce inconsistent denormalized data
    // (versionName/modelName). Reject the mismatch instead of silently ignoring it.
    if (input.targetVersionId !== file.modelVersionId)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'targetVersionId must match the parent version of targetFileId',
      });

    linkedFile = file;
    resourceId = file.modelVersionId;
  } else {
    // No explicit file requested — auto-pick the primary by modelFileOrder priority.
    const files = await dbRead.modelFile.findMany({
      where: { modelVersionId: input.targetVersionId, deletedAt: null },
      select: { id: true, name: true, sizeKB: true, type: true, metadata: true },
    });

    if (files.length === 0)
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'No files found for the target model version',
      });

    linkedFile = files.sort(
      (a, b) =>
        (constants.modelFileOrder[a.type as ModelFileType] ?? 99) -
        (constants.modelFileOrder[b.type as ModelFileType] ?? 99)
    )[0];
  }

  // Validate the redundant file up front (before any write) so a bad
  // replaceFileId can't leave a dangling pointer: it must live on the version
  // being edited and must not be a primary model file (never delete weights).
  if (input.replaceFileId != null) {
    // primary: a lock set since the caller looked must still refuse.
    const replaceFile = await dbWrite.modelFile.findUnique({
      where: { id: input.replaceFileId },
      select: { modelVersionId: true, type: true, modelVersion: { select: { flags: true } } },
    });
    if (!replaceFile || replaceFile.modelVersionId !== input.id)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'replaceFileId must be a file on the version being edited',
      });
    if (
      primaryModelFileTypes.includes(replaceFile.type as ModelFileType) ||
      replaceFile.type === 'Training Data'
    )
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Cannot replace a primary model or training-data file',
      });
    // A replaced file is later purged, so replacing is a removal.
    if ((!isModerator || input.housekeeping) && isWeightsLocked(replaceFile.modelVersion.flags))
      throw new TRPCError({ code: 'BAD_REQUEST', message: WEIGHTS_LOCKED_REPLACE_REFUSAL });
  }

  const settings = {
    isLinkedComponent: true as const,
    componentType: input.componentType,
    fileId: linkedFile.id,
    modelId: input.modelId,
    modelName: input.modelName,
    versionName: input.versionName,
    fileName: linkedFile.name,
    isRequired: input.isRequired ?? true,
  };

  // Dedupe on (sourceId, resourceId, fileId) so two distinct files from the
  // same target version coexist instead of overwriting each other.
  const existing = await dbWrite.recommendedResource.findFirst({
    where: {
      sourceId: input.id,
      resourceId,
      AND: [
        { settings: { path: ['isLinkedComponent'], equals: true } },
        { settings: { path: ['fileId'], equals: linkedFile.id } },
      ],
    },
    select: { id: true },
  });

  const result = existing
    ? await dbWrite.recommendedResource.update({
        where: { id: existing.id },
        data: { settings },
      })
    : await dbWrite.recommendedResource.create({
        data: { sourceId: input.id, resourceId, settings },
      });

  // Quarantine the now-redundant local file instead of hard-deleting it: bytes
  // are retained for 30 days (restorable) and freed later by the
  // purge-replaced-files job. Requires the created pointer's id.
  if (input.replaceFileId != null) {
    await markFileReplaced({ fileId: input.replaceFileId, recommendedResourceId: result.id });
  }

  const source = await dbWrite.modelVersion.findUnique({
    where: { id: input.id },
    select: { modelId: true },
  });
  if (source) await preventModelVersionLag(source.modelId, input.id);

  const meta = linkedFile.metadata as Record<string, unknown> | null;

  return {
    recommendedResourceId: result.id,
    componentType: input.componentType,
    modelId: input.modelId,
    modelName: input.modelName,
    versionId: resourceId,
    versionName: input.versionName,
    fileId: linkedFile.id,
    fileName: linkedFile.name,
    sizeKB: linkedFile.sizeKB,
    fileType: linkedFile.type,
    fileMetadata: meta
      ? {
          format: meta.format as string | null,
          size: meta.size as string | null,
          fp: meta.fp as string | null,
        }
      : undefined,
    isRequired: input.isRequired ?? true,
  };
};

export async function updateModelVersionTrainingStatus({
  id,
  trainingStatus,
  modelFileId,
}: {
  id: number;
  trainingStatus: TrainingStatus;
  modelFileId: number;
}) {
  // TODO(replica-toast): read-then-write; reading from replica would wipe epochs (empty TOAST). Revert when replication fixed.
  const modelFile = await dbWrite.modelFile.findUnique({
    where: { id: modelFileId },
    select: { id: true, modelVersionId: true, metadata: true },
  });
  if (!modelFile || modelFile.modelVersionId !== id)
    throw throwBadRequestError('No model file associated with this model version');

  const currentFileMetadata = (modelFile.metadata ?? {}) as FileMetadata;
  const trainingResults = (currentFileMetadata.trainingResults ?? {}) as TrainingResultsV2;
  const history = trainingResults.history ?? [];

  const newFileMetadata: FileMetadata = {
    ...currentFileMetadata,
    trainingResults: {
      ...trainingResults,
      history: [...history, { time: new Date().toISOString(), status: trainingStatus }],
    },
  };

  const [updatedVersion] = await dbWrite.$transaction([
    dbWrite.modelVersion.update({
      where: { id },
      data: { trainingStatus },
      include: { model: { select: { userId: true } } },
    }),
    dbWrite.modelFile.update({
      where: { id: modelFile.id },
      data: { metadata: newFileMetadata },
    }),
  ]);

  await preventReplicationLag('modelVersion', id);
  // getTrainingModelsByUserId filters by userId, so flag by user too — the
  // modelVersion id alone can't help that list query.
  if (updatedVersion.model?.userId) {
    await preventReplicationLag('userTrainingModels', updatedVersion.model.userId);
  }

  return updatedVersion;
}

/**
 * The appended text brings its blurb spans, and the fan-out only rewrites entities it has rows for.
 * Always pending: the text was read before the transaction, so a blurb edited since may be stale in it.
 */
const carryBlurbReferences = ({
  sourceVersionIds,
  targetVersionId,
  tx,
}: {
  sourceVersionIds: number[];
  targetVersionId: number;
  tx: Prisma.TransactionClient;
}) => tx.$executeRaw`
  INSERT INTO "BlurbReference" ("blurbId", "entityType", "entityId", "materializedHash", "materializedAt", "pendingSince")
  SELECT DISTINCT ON (r."blurbId")
    r."blurbId", r."entityType", ${targetVersionId}::int, r."materializedHash", r."materializedAt", ${new Date()}::timestamp
  FROM "BlurbReference" r
  WHERE r."entityType" = 'ModelVersion' AND r."entityId" = ANY(${sourceVersionIds}::int[])
  ORDER BY r."blurbId", r."materializedAt"
  ON CONFLICT ("blurbId", "entityType", "entityId") DO UPDATE
    SET "pendingSince" = COALESCE("BlurbReference"."pendingSince", EXCLUDED."pendingSince")
`;

export const mergeVersions = async ({
  modelId,
  targetVersionId,
  sourceVersionIds,
  fileTypeMappings,
  appendDescriptions,
  userId,
}: MergeVersionsInput & { userId: number }) => {
  // Validate ownership
  const model = await dbRead.model.findUniqueOrThrow({
    where: { id: modelId },
    select: {
      userId: true,
      type: true,
      modelVersions: {
        select: {
          id: true,
          name: true,
          description: true,
          status: true,
          monetization: { select: { id: true, type: true } },
          meta: true,
        },
      },
    },
  });

  if (model.userId !== userId) {
    throw throwBadRequestError('You do not own this model.');
  }

  const allVersionIds = model.modelVersions.map((v) => v.id);
  if (!allVersionIds.includes(targetVersionId)) {
    throw throwBadRequestError('Target version does not belong to this model.');
  }
  if (sourceVersionIds.some((id) => !allVersionIds.includes(id))) {
    throw throwBadRequestError('One or more source versions do not belong to this model.');
  }
  if (sourceVersionIds.includes(targetVersionId)) {
    throw throwBadRequestError('Target version cannot be in the source versions list.');
  }
  // Defensive: every raw query below interpolates `Prisma.join(sourceVersionIds)`,
  // which throws "Expected join([]) to be called with an array of multiple
  // elements" on an empty array. The tRPC schema enforces `.min(1)`, but guard
  // here too so any non-router caller gets a clean 400 (nothing to merge) rather
  // than an INTERNAL_SERVER_ERROR.
  if (sourceVersionIds.length === 0) {
    throw throwBadRequestError('No source versions to merge.');
  }

  // Block if any source version has active monetization or early access purchases. Read gate rows
  // fresh from the primary (dbWrite), not the cache/replica — this guard protects buyers' money.
  const paidAccessSources = await dbWrite.paidAccess.findMany({
    where: { entityType: 'ModelVersion', entityId: { in: sourceVersionIds } },
    select: { entityId: true, endsAt: true },
  });
  const endsAtBySource = new Map(paidAccessSources.map((r) => [r.entityId, r.endsAt]));
  const now = new Date();
  for (const sv of model.modelVersions.filter((v) => sourceVersionIds.includes(v.id))) {
    if (sv.monetization) {
      throw throwBadRequestError(
        `Version "${sv.name}" has active monetization. Remove it before merging.`
      );
    }
    if (isTimedGateActive({ endsAt: endsAtBySource.get(sv.id) ?? null }, now)) {
      throw throwBadRequestError(
        `Version "${sv.name}" has active early access. Wait for it to end or remove it before merging.`
      );
    }
    const meta = sv.meta as ModelVersionMeta | null;
    if (meta?.hadEarlyAccessPurchase) {
      throw throwBadRequestError(
        `Version "${sv.name}" has had early access purchases and cannot be merged.`
      );
    }
  }

  // Populated inside the tx after files are moved to the target — captures any
  // file row that slipped past the move and would be orphaned by the cascade.
  let sourceFileUrls: string[] = [];

  let movedPostIds: number[] = [];
  let baseModelByVersion = new Map<number, string>();
  let movedFiles: { id: number; modelVersionId: number }[] = [];
  // Read before the write, while the versions still derive them: the bust after it finds the sources
  // deleted and derives only the target's new AIR.
  const oldAirs = await getOrchestratorVersionAirs([targetVersionId, ...sourceVersionIds]);
  await dbWrite.$transaction(
    async (tx) => {
      // 0. Lock the rows, in id order, so a run can't change status under these checks.
      const runs = await tx.$queryRaw<
        ({
          id: number;
          name: string;
          trainingStatus: TrainingStatus | null;
          baseModel: string;
          flags: number;
        } & PublishState)[]
      >`
        SELECT id, name, status, "trainingStatus", "baseModel", "publishedAt", "initialPublishedAt", flags
        FROM "ModelVersion"
        WHERE id IN (${Prisma.join([targetVersionId, ...sourceVersionIds])})
        ORDER BY id
        FOR UPDATE
      `;
      if (runs.length !== new Set([targetVersionId, ...sourceVersionIds]).size)
        throw throwNotFoundError('One or more versions to merge no longer exist.');
      baseModelByVersion = new Map(runs.map((r) => [r.id, r.baseModel]));
      const weightsLocked = runs.find((r) => isWeightsLocked(r.flags));
      if (weightsLocked)
        throw throwBadRequestError(
          `Version "${weightsLocked.name}" has its weights locked, so it can't be merged until a moderator unlocks them.`
        );
      const sourceRuns = runs.filter((r) => sourceVersionIds.includes(r.id));
      const lockedSource = sourceRuns.find(
        (r) => r.trainingStatus && versionRemovalLockedTrainingStatuses.includes(r.trainingStatus)
      );
      if (lockedSource)
        throw throwBadRequestError(
          `Version "${lockedSource.name}" has a training run in progress, under review or denied, and can't be merged.`
        );
      // Files keep the licence of the base model they were made on, and a published source's lock on
      // that base model (assertOwnerBaseModelChange) moves with them, so its target must hold it too.
      const target = runs.find((r) => r.id === targetVersionId);
      const ncSources = sourceRuns.filter((r) => isNonCommercialBaseModel(r.baseModel));
      if (ncSources.some((r) => r.baseModel !== target?.baseModel))
        throw throwBadRequestError(
          "Files from a version on a non-commercial base model can't be merged into a version on a different base model. Contact a moderator."
        );
      if (target && !hasBeenPublished(target) && ncSources.some(hasBeenPublished))
        throw throwBadRequestError(
          'Files from a published version on a non-commercial base model can only be merged into a published version. Contact a moderator.'
        );
      // A trained dataset stays fixed: its run's results live in the file's metadata, so it can't
      // move to a version that still takes a new dataset. Owner-deleted datasets count too: step 2
      // moves them with the rest.
      const trainedSourceIds = sourceRuns
        .filter((r) => !isDatasetEditable(r.trainingStatus))
        .map((r) => r.id);
      if (target && versionAcceptsNewTrainingData(target) && trainedSourceIds.length) {
        const dataset = await tx.modelFile.findFirst({
          where: {
            modelVersionId: { in: trainedSourceIds },
            type: 'Training Data',
          },
          select: { modelVersionId: true },
        });
        const trainedSource = dataset && sourceRuns.find((r) => r.id === dataset.modelVersionId);
        if (trainedSource)
          throw throwBadRequestError(
            `Version "${trainedSource.name}" has a finished training run, so its training data can't move to a version that still accepts new training data.`
          );
      }

      // 1. Remap file types and metadata if provided. Only files of the versions being merged, of
      // the caller's own model, re-checked here in the transaction that writes them.
      if (fileTypeMappings?.length) {
        const mergedVersionIds = [targetVersionId, ...sourceVersionIds];
        const inMerge = {
          modelVersionId: { in: mergedVersionIds },
          deletedAt: null,
          modelVersion: { modelId, model: { userId } },
        } satisfies Prisma.ModelFileWhereInput;
        const files = await tx.modelFile.findMany({
          where: { id: { in: fileTypeMappings.map((m) => m.fileId) }, ...inMerge },
          select: {
            id: true,
            type: true,
            name: true,
            metadata: true,
            virusScanResult: true,
            pickleScanResult: true,
            modelVersion: { select: { uploadType: true, trainingStatus: true } },
          },
        });
        const fileById = new Map(files.map((f) => [f.id, f]));

        for (const mapping of fileTypeMappings) {
          const file = fileById.get(mapping.fileId);
          if (!file) throw throwBadRequestError('A file to update is not part of this merge.');
          assertFileTypeChangeAllowed(file, mapping.type, false);
          const change = { type: mapping.type, format: mapping.metadata?.format };
          assertFormatChangeAllowed(file, change, false);

          const updateData: Record<string, unknown> = {};
          if (mapping.type) updateData.type = mapping.type;
          if (mapping.metadata)
            updateData.metadata = {
              ...((file.metadata as Record<string, unknown>) ?? {}),
              ...mapping.metadata,
            };
          Object.assign(updateData, scanResetForFileChange(file, change));
          if (Object.keys(updateData).length > 0) {
            const { count } = await tx.modelFile.updateMany({
              where: {
                id: mapping.fileId,
                ...inMerge,
                ...scanResetWriteGuard(file, change),
              },
              data: updateData,
            });
            if (count !== 1)
              throw throwBadRequestError(
                Object.keys(scanResetWriteGuard(file, change)).length
                  ? scanResetConflictMessage(file)
                  : 'A file to update is not part of this merge.'
              );
          }
        }
      }

      // 2. Move all files from source versions to target
      movedFiles = await tx.modelFile.findMany({
        where: { modelVersionId: { in: sourceVersionIds } },
        select: { id: true, modelVersionId: true },
      });
      await tx.modelFile.updateMany({
        where: { modelVersionId: { in: sourceVersionIds } },
        data: { modelVersionId: targetVersionId },
      });
      // The moved files skipped the upload path's cap, and a moved Studio dataset can make the
      // target a Studio version.
      await keepTrainingDataPrivateOnStudioVersion(tx, targetVersionId);

      // Capture any file rows that slipped past the move — those are the ones the
      // cascade in step 12 will actually orphan. Read inside the tx so the snapshot
      // is consistent with the cascade.
      sourceFileUrls = (
        await tx.modelFile.findMany({
          where: { modelVersionId: { in: sourceVersionIds } },
          select: { url: true },
        })
      ).map((f) => f.url);

      // 3. Aggregate ModelVersionMetric stats
      const sourceMetrics = await tx.modelVersionMetric.findMany({
        where: { modelVersionId: { in: sourceVersionIds } },
      });
      if (sourceMetrics.length > 0) {
        const totals = sourceMetrics.reduce(
          (acc, m) => ({
            downloadCount: acc.downloadCount + m.downloadCount,
            commentCount: acc.commentCount + m.commentCount,
            collectedCount: acc.collectedCount + m.collectedCount,
            imageCount: acc.imageCount + m.imageCount,
            tippedCount: acc.tippedCount + m.tippedCount,
            tippedAmountCount: acc.tippedAmountCount + m.tippedAmountCount,
            generationCount: acc.generationCount + m.generationCount,
            thumbsUpCount: acc.thumbsUpCount + m.thumbsUpCount,
            thumbsDownCount: acc.thumbsDownCount + m.thumbsDownCount,
            earnedAmount: acc.earnedAmount + m.earnedAmount,
          }),
          {
            downloadCount: 0,
            commentCount: 0,
            collectedCount: 0,
            imageCount: 0,
            tippedCount: 0,
            tippedAmountCount: 0,
            generationCount: 0,
            thumbsUpCount: 0,
            thumbsDownCount: 0,
            earnedAmount: 0,
          }
        );

        await tx.$executeRaw`
          INSERT INTO "ModelVersionMetric" ("modelVersionId", "downloadCount", "commentCount",
            "collectedCount", "imageCount", "tippedCount", "tippedAmountCount",
            "generationCount", "thumbsUpCount", "thumbsDownCount", "earnedAmount", "updatedAt")
          VALUES (${targetVersionId}, ${totals.downloadCount}, ${totals.commentCount},
            ${totals.collectedCount}, ${totals.imageCount}, ${totals.tippedCount},
            ${totals.tippedAmountCount}, ${totals.generationCount}, ${totals.thumbsUpCount},
            ${totals.thumbsDownCount}, ${totals.earnedAmount}, NOW())
          ON CONFLICT ("modelVersionId") DO UPDATE SET
            "downloadCount" = "ModelVersionMetric"."downloadCount" + EXCLUDED."downloadCount",
            "commentCount" = "ModelVersionMetric"."commentCount" + EXCLUDED."commentCount",
            "collectedCount" = "ModelVersionMetric"."collectedCount" + EXCLUDED."collectedCount",
            "imageCount" = "ModelVersionMetric"."imageCount" + EXCLUDED."imageCount",
            "tippedCount" = "ModelVersionMetric"."tippedCount" + EXCLUDED."tippedCount",
            "tippedAmountCount" = "ModelVersionMetric"."tippedAmountCount" + EXCLUDED."tippedAmountCount",
            "generationCount" = "ModelVersionMetric"."generationCount" + EXCLUDED."generationCount",
            "thumbsUpCount" = "ModelVersionMetric"."thumbsUpCount" + EXCLUDED."thumbsUpCount",
            "thumbsDownCount" = "ModelVersionMetric"."thumbsDownCount" + EXCLUDED."thumbsDownCount",
            "earnedAmount" = "ModelVersionMetric"."earnedAmount" + EXCLUDED."earnedAmount",
            "updatedAt" = NOW()
        `;
      }

      // 4. Merge ModelMetricDaily — re-point source rows to target, summing on conflict
      await tx.$executeRaw`
        INSERT INTO "ModelMetricDaily" ("modelId", "modelVersionId", "type", "date", "count")
        SELECT "modelId", ${targetVersionId}, "type", "date", "count"
        FROM "ModelMetricDaily"
        WHERE "modelVersionId" IN (${Prisma.join(sourceVersionIds)})
        ON CONFLICT ("modelId", "modelVersionId", "type", "date") DO UPDATE SET
          "count" = "ModelMetricDaily"."count" + EXCLUDED."count"
      `;
      await tx.modelMetricDaily.deleteMany({
        where: { modelVersionId: { in: sourceVersionIds } },
      });

      // 5. Re-point ModelVersionEngagement — PK (userId, modelVersionId).
      // Drop sources where target already has the user, then dedupe across
      // sources (keep highest modelVersionId per user), then move.
      await tx.$executeRaw`
        DELETE FROM "ModelVersionEngagement"
        WHERE "modelVersionId" IN (${Prisma.join(sourceVersionIds)})
          AND "userId" IN (
            SELECT "userId" FROM "ModelVersionEngagement"
            WHERE "modelVersionId" = ${targetVersionId}
          )
      `;
      await tx.$executeRaw`
        DELETE FROM "ModelVersionEngagement" a
        USING "ModelVersionEngagement" b
        WHERE a."modelVersionId" IN (${Prisma.join(sourceVersionIds)})
          AND b."modelVersionId" IN (${Prisma.join(sourceVersionIds)})
          AND a."userId" = b."userId"
          AND a."modelVersionId" < b."modelVersionId"
      `;
      await tx.modelVersionEngagement.updateMany({
        where: { modelVersionId: { in: sourceVersionIds } },
        data: { modelVersionId: targetVersionId },
      });

      // 6. Re-point Posts
      const movedPosts = await tx.post.findMany({
        where: { modelVersionId: { in: sourceVersionIds } },
        select: { id: true },
      });
      movedPostIds = movedPosts.map((post) => post.id);
      await tx.post.updateMany({
        where: { modelVersionId: { in: sourceVersionIds } },
        data: { modelVersionId: targetVersionId },
      });

      // 7. Re-point ImageResource
      await tx.imageResource.updateMany({
        where: { modelVersionId: { in: sourceVersionIds } },
        data: { modelVersionId: targetVersionId },
      });

      // 8. Re-point ImageResourceNew — PK (imageId, modelVersionId).
      // Drop sources where target already has the image, then dedupe across
      // sources (keep highest modelVersionId per image), then move.
      await tx.$executeRaw`
        DELETE FROM "ImageResourceNew"
        WHERE "modelVersionId" IN (${Prisma.join(sourceVersionIds)})
          AND "imageId" IN (
            SELECT "imageId" FROM "ImageResourceNew"
            WHERE "modelVersionId" = ${targetVersionId}
          )
      `;
      await tx.$executeRaw`
        DELETE FROM "ImageResourceNew" a
        USING "ImageResourceNew" b
        WHERE a."modelVersionId" IN (${Prisma.join(sourceVersionIds)})
          AND b."modelVersionId" IN (${Prisma.join(sourceVersionIds)})
          AND a."imageId" = b."imageId"
          AND a."modelVersionId" < b."modelVersionId"
      `;
      await tx.imageResourceNew.updateMany({
        where: { modelVersionId: { in: sourceVersionIds } },
        data: { modelVersionId: targetVersionId },
      });

      // 9. Re-point ResourceReview — unique on (modelVersionId, userId).
      // Drop sources where target already has the user, then dedupe across
      // sources (keep highest id per user), then move. Cascade drops
      // reactions/reports/helper for deleted reviews.
      const supersededByTarget = Prisma.sql`SELECT r.id FROM "ResourceReview" r
        WHERE r."modelVersionId" IN (${Prisma.join(sourceVersionIds)})
          AND r."userId" IN (
            SELECT "userId" FROM "ResourceReview"
            WHERE "modelVersionId" = ${targetVersionId}
          )`;
      await tx.$executeRaw`DELETE FROM "ResourceReview" WHERE id IN (${supersededByTarget})`;
      const supersededBySource = Prisma.sql`SELECT a.id FROM "ResourceReview" a
        JOIN "ResourceReview" b ON a."userId" = b."userId" AND a.id < b.id
        WHERE a."modelVersionId" IN (${Prisma.join(sourceVersionIds)})
          AND b."modelVersionId" IN (${Prisma.join(sourceVersionIds)})`;
      await tx.$executeRaw`DELETE FROM "ResourceReview" WHERE id IN (${supersededBySource})`;
      await tx.resourceReview.updateMany({
        where: { modelVersionId: { in: sourceVersionIds } },
        data: { modelVersionId: targetVersionId },
      });

      // 10. Re-point RecommendedResource (where source versions are the resource or source)
      // Delete any that would create self-references
      await tx.recommendedResource.deleteMany({
        where: {
          OR: [
            { sourceId: { in: sourceVersionIds }, resourceId: targetVersionId },
            { sourceId: targetVersionId, resourceId: { in: sourceVersionIds } },
          ],
        },
      });
      await tx.recommendedResource.updateMany({
        where: { resourceId: { in: sourceVersionIds } },
        data: { resourceId: targetVersionId },
      });
      await tx.recommendedResource.updateMany({
        where: { sourceId: { in: sourceVersionIds } },
        data: { sourceId: targetVersionId },
      });

      // 11. Optionally append source version descriptions
      if (appendDescriptions) {
        const targetVersion = model.modelVersions.find((v) => v.id === targetVersionId);
        const sourceVersions = model.modelVersions.filter((v) => sourceVersionIds.includes(v.id));
        const descriptionParts = sourceVersions
          .filter((v) => v.description)
          .map((v) => `<p><strong>${escapeHtml(v.name)}:</strong></p>${v.description}`);

        if (descriptionParts.length > 0) {
          const combined = sanitizeHtml(
            [targetVersion?.description, ...descriptionParts].filter(Boolean).join(''),
            MODEL_VERSION_DESCRIPTION_SANITIZE
          );
          await tx.modelVersion.update({
            where: { id: targetVersionId },
            data: { description: combined },
          });
          await carryBlurbReferences({ sourceVersionIds, targetVersionId, tx });
        }
      }

      // 11b. A source's ClickHouse history stays keyed by its deleted id; the metrics jobs fold it
      // into the target through these rows. Re-point rows that target a source (A→B, B→C is A→C),
      // or the targetVersionId FK cascade drops them when step 12 deletes it.
      await tx.modelVersionMerge.updateMany({
        where: { targetVersionId: { in: sourceVersionIds } },
        data: { targetVersionId },
      });
      await tx.modelVersionMerge.createMany({
        data: [...new Set(sourceVersionIds)].map((sourceVersionId) => ({
          sourceVersionId,
          targetVersionId,
        })),
        skipDuplicates: true,
      });

      // 12. Delete source versions (cascade handles remaining child records).
      // PaidAccess is polymorphic (no FK) so the cascade misses it — a permanent-gated source
      // passes the merge guard above, so remove its gate row explicitly or it orphans.
      await tx.paidAccess.deleteMany({
        where: { entityType: 'ModelVersion', entityId: { in: sourceVersionIds } },
      });
      const removed = await tx.$executeRaw`
        DELETE FROM "ModelVersion" WHERE id = ANY(${sourceVersionIds}::int[])
      `;
      if (removed < new Set(sourceVersionIds).size)
        throw throwNotFoundError('One or more source versions no longer exist.');

      // 13. Update the model's lastVersionAt
      await updateModelLastVersionAt({ id: modelId, tx });
    },
    { timeout: 60000 }
  );

  await modelMetrics.queueUpdate(modelId).catch(handleLogError);
  const restricted = await flagImagesOnRestrictedVersions({ modelVersionIds: [targetVersionId] });
  if (restricted.postIds.length) await bustCachesForPosts(restricted.postIds).catch(handleLogError);

  // Post-transaction cache busting
  const allVersionIds2 = [targetVersionId, ...sourceVersionIds];
  await Promise.all([
    bustMvCache(allVersionIds2, modelId, userId),
    dataForModelsCache.bust(modelId),
    bustPostVersionCache(movedPostIds),
    deleteFilesForModelVersionCache(targetVersionId),
    ...sourceVersionIds.map((id) => deleteFilesForModelVersionCache(id)),
    preventReplicationLag('model', modelId),
    preventReplicationLag('modelVersion', targetVersionId),
  ]);
  // A showcase failure never fails the merge.
  const { repointVersionShowcases } = await import('~/server/services/version-showcase.service');
  await repointVersionShowcases(targetVersionId, sourceVersionIds);
  // Then the AIRs read before the write, and the file-pinned AIRs of files version busts miss (non-weight,
  // or moved off the version): a pinned AIR names its version, so a moved file is cached under its
  // source's AIR, and the target's coverage now counts the moved files.
  const versionAir = (id: number) => ({
    modelId,
    baseModel: baseModelByVersion.get(id) ?? '',
    model: { type: model.type },
  });
  await Promise.all([
    bustOrchestratorAirs(oldAirs),
    bustVersionScannedFileAirs(targetVersionId, versionAir(targetVersionId)),
    ...sourceVersionIds.map((id) =>
      bustVersionScannedFileAirs(
        id,
        versionAir(id),
        movedFiles.filter((f) => f.modelVersionId === id).map((f) => f.id)
      )
    ),
  ]).catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'model-version-merge',
      message: `Failed to bust file AIRs for merged versions of model ${modelId}`,
      error,
    })
  );
  scanModelAndRules(modelId);
  // A relabel that keeps the scan can bring a file into the ones pricing reads precision from.
  if (fileTypeMappings?.length)
    await queueTensorSummaryReads({ fileIds: fileTypeMappings.map((m) => m.fileId) });

  // Post-commit S3 cleanup for any stragglers the move missed.
  if (sourceFileUrls.length > 0) {
    try {
      await deleteModelFileObjects(sourceFileUrls);
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'model-version-merge-s3-objects',
        message: `Failed to delete S3 objects for merged source versions ${sourceVersionIds.join(
          ', '
        )}`,
        error,
      });
    }
  }
};

export const linkOfficialFileByHash = async (
  input: LinkOfficialFileByHashInput & { userId: number; isModerator?: boolean }
) => {
  // Host-version ownership is enforced by the router middleware (isOwnerOrModerator on input.id).
  // Re-verify the byte match server-side — never trust a client-claimed match.
  const match = await findOfficialFileByHash({ sha256: input.sha256 });
  if (!match) return null;

  // Link with OFFICIAL credentials so addLinkedComponent's target-ownership guard passes.
  return addLinkedComponent({
    id: input.id,
    targetVersionId: match.versionId,
    targetFileId: match.fileId,
    componentType: match.componentType,
    modelId: match.modelId,
    modelName: match.modelName,
    versionName: match.versionName,
    isRequired: true,
    userId: constants.system.officialUserId,
    isModerator: true,
  });
};
