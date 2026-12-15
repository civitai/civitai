import pLimit from 'p-limit';
import { getRequestBrowsingLevel } from '~/server/utils/browsing-level';
import { APP_BLOCK_TAG_PREFIX } from '~/shared/utils/app-block-tags';
import { assertNotImpersonating } from '~/server/auth/refuse-while-impersonating';
import { assertNoBlockMediaInputs } from '~/server/services/blocks/block-media-input-guard';
import { isoDatetimeCompat } from '@civitai/shared/iso-datetime-compat';
import { GLOBAL_SCOPE_ACTIVITY_OR } from '~/server/services/blocks/scope-activity-predicate';
import { TRPCError, getTRPCErrorFromUnknown, type TRPCMiddlewareFunction } from '@trpc/server';
import * as z from 'zod';
import { WORKFLOW_MEDIA_MAX_REFS } from '~/shared/constants/block-workflow-media.constants';
import { BLOCK_ANALYTICS_NAME_RE } from '~/shared/constants/block-analytics.constants';
import {
  APP_STORAGE_COLLECTION_NAME_RE,
  APP_STORAGE_IMPORT_ACCESS,
  APP_STORAGE_IMPORT_FROM_RE,
  APP_STORAGE_IMPORT_SCOPE,
  APP_STORAGE_MAX_IMPORT_COLLECTIONS,
  APP_STORAGE_MAX_IMPORTS,
  APP_STORAGE_PUBLISH_SCOPE,
} from '~/shared/constants/block-storage.constants';
import {
  KNOWN_SLOT_IDS as SLOT_KNOWN_SLOT_IDS,
  isLaunchSlot,
  PAGE_SLOT_ID,
} from '~/shared/constants/slot-registry';
import { env } from '~/env/server';
import { dbRead, dbWrite } from '~/server/db/client';
import { FORGEJO_ORG } from '~/server/services/blocks/forgejo.service';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  assertCallerCanSpendOnRunningWork,
  getOrchestratorToken,
} from '~/server/orchestrator/get-orchestrator-token';
import {
  BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB,
  BLOCK_TRAINING_MAX_BUZZ_PER_RUN,
  blockConfirmedStepCeiling,
  blockPerCallBudget,
  blockTrainingRunCeiling,
  parseSubjectUserId,
  type BlockTokenClaims,
} from '~/server/middleware/block-scope.middleware';
import { authorizeBlockBridgeToken } from '~/server/services/blocks/block-bridge-auth.service';
import { assertBlockSubjectIsSessionUser } from '~/server/services/block-token-session-subject';
import type {
  BlockQuoteGrantKind,
  BlockQuoteGrantRecord,
} from '~/server/services/blocks/block-quote-grant.service';
// THE App-Blocks kill-switch for a block-token subject. Lives in a service, not here,
// because `src/pages/api/v1/blocks/me.ts` is its other caller and a Next API route must
// not import this router. See that module's docblock for why a second copy is banned.
import { assertAppBlocksEnabledForTokenUser } from '~/server/services/blocks/block-token-access.service';
import { assertAccountNotRestricted } from '~/server/services/account-restriction.service';
import {
  assertSharedWriteTrust,
  hasLinkedOAuthAccount,
} from '~/server/services/blocks/block-write-trust.service';
import {
  BLOCK_POST_DETAIL_MAX,
  BLOCK_POST_MAX_SOURCES,
  BLOCK_POST_TITLE_MAX,
} from '~/server/services/blocks/block-post.logic';
import {
  BLOCK_WORKFLOW_MAX_BUZZ_PER_CALL,
  BLOCK_CONSENT_BUDGET_MAX_PER_DAY,
  BLOCK_CONSENT_BUDGET_MIN_PER_DAY,
  CONFIRMED_STEP_DAILY_LIMIT_ERROR_CODE,
  SOURCE_SCAN_PENDING_ERROR_CODE,
  isKnownBlockScope,
  PRIVATE_RUN_BUZZ_CAP,
  REVIEW_RUN_FOR_REAL_BUZZ_CAP,
  REVOKE_SCOPES_MAX_PER_CALL,
} from '~/shared/constants/block-scope.constants';
import { REDIS_KEYS, REDIS_SYS_KEYS, sysRedis } from '~/server/redis/client';
import { mountTokenFor } from '~/server/services/blocks/standing-mount-workflows';
import { takeClusterWindowCount } from '~/server/utils/cluster-window-count';
import {
  buzzCapRedisKey,
  clearDailyCapRefusal,
  consentBudgetRedisKey,
  consentCapExceeded,
  markConsentLimitRefused,
  markDailyCapRefused,
} from '~/server/services/blocks/block-buzz-cap';
import {
  oauthDefaultBuzzPerDay,
  resolveUserAppCaps,
} from '~/server/services/blocks/user-app-caps.service';
import type { RedisKeyTemplateSys } from '~/server/redis/client';
import { dailyBoostReward } from '~/server/rewards/active/dailyBoost.reward';
import {
  getDailyCompensationRewardByUser,
  getUserBuzzAccount,
  getUserBuzzAccounts,
  getUserBuzzTransactions,
} from '~/server/services/buzz.service';
import { projectBlockBuzzTransaction } from '~/server/services/blocks/block-buzz-read.projection';
import type { ConsentMirrorOrigin } from '~/server/services/blocks/oauth-consent-limit-merge';
import {
  recordAppBlockSubmitFailure,
  recordConfirmedQuoteOvercharge,
  recordConfirmedStepSubmit,
  recordSucceededWithoutMedia,
  submitFailureAppBlockLabel,
  type AppBlockRateLimitBucket,
} from '~/server/metrics/app-block-runtime.metrics';
import { recordBridgeRateLimitRefusal } from '~/server/services/blocks/rate-limit-refusal.service';
import {
  appSubmitFailureFromError,
  appSubmitFailureFromResult,
} from '~/shared/constants/app-telemetry.constants';
import {
  checkBlockCatalogRateLimit,
  checkBlockEstimateCellsRateLimit,
  checkBlockPollRateLimit,
  checkBlockPostAppRateLimit,
  checkBlockPostRateLimit,
  checkBlockPublishRateLimit,
  checkBlockSubmitRateLimit,
  checkBlockSubmitUserRateLimit,
  checkBlockUploadAppRateLimit,
  checkBlockGenerationSourceUserRateLimit,
  checkBlockUploadedGenerationSourceUserRateLimit,
  BLOCK_STANDING_CONSENT_RATE_LIMIT_WINDOW_SECONDS,
  claimBlockStandingSubmitSlot,
} from '~/server/utils/block-catalog-rate-limit';
import { withInFlightLimit } from '~/server/utils/in-flight-limit';
import { usageLimits } from '~/shared/constants/usage-limits';
import {
  appRateLimitMeta,
  BRIDGE_BUCKET_RATE_LIMIT_ID,
  rateLimitMetaOfServiceError,
  throwAppRateLimited,
} from '~/server/utils/app-rate-limit';
import { throwRateLimited } from '~/server/utils/rate-limit-error';
import { acquireBlockPollHoldSlot } from '~/server/utils/block-poll-hold-slots';
import {
  BLOCK_IDEMPOTENCY_KEY_REGEX,
  claimGenIdempotency,
  composeBlockExternalId,
  composeConfirmedStepBlockExternalId,
  composeTrainingBlockExternalId,
  finalizeGenIdempotency,
  mintServerBlockExternalId,
  releaseGenIdempotency,
  type BlockGenIdempotencyClaim,
} from '~/server/utils/block-gen-idempotency';
import {
  blockBuzzAccountTypes,
  getMyBuzzAccountsInput,
  getMyBuzzTransactionsInput,
  getMyDailyCompensationInput,
} from '~/server/schema/buzz.schema';
import { manifestSettingsSchema } from '~/server/schema/blocks/manifest-settings.meta.schema';
import { validateBlockSettings } from '~/server/services/blocks/settings-validator.service';
import {
  getAppDetailSchema,
  getAppSpendCapConfigSchema,
  getFeaturedBlocksSchema,
  getMarketplaceMetaSchema,
  listAvailableSchema,
  setAppSpendCapConfigSchema,
  setMarketplaceMetaSchema,
  blockSettingsWithinCap,
  subscriptionScopeSchema,
  toPublicBlockManifest,
} from '~/server/schema/blocks/subscription.schema';
import {
  approveRequestSchema,
  clearPublishRequestHoldSchema,
  listPublishRequestHoldsSchema,
  placePublishRequestHoldSchema,
  backfillPublishRequestSchema,
  getMyPendingForSlugSchema,
  agentReviewRequestSchema,
  getAgentReviewSchema,
  getPublishRequestDiffSchema,
  getPublishRequestSchema,
  getPublishRequestScreenshotsSchema,
  getReviewStatusSchema,
  listApprovedRequestsSchema,
  listingRatingResyncSchema,
  listPendingRequestsSchema,
  listRejectedRequestsSchema,
  listVersionHistorySchema,
  mintReviewBlockTokenSchema,
  previewRequestSchema,
  rejectRequestSchema,
  retriggerBuildSchema,
  startAgentReviewSchema,
  teardownPreviewSchema,
  withdrawRequestSchema,
} from '~/server/schema/blocks/publish-request.schema';
import {
  BLOCK_TRAINING_QUOTE_ID_REGEX,
  blockQuoteGrantConsentInputSchema,
  blockStepQuoteStandingConsentInputSchema,
  blockEstimateBatchInputSchema,
  blockOutputUnlockConfirmInputSchema,
  blockOutputUnlockInputSchema,
  blockWorkflowBodySchema,
} from '~/server/schema/blocks/workflow.schema';
import type {
  BlockEstimateBatchResult,
  BlockStepQuote,
  BlockTrainingBody,
  BlockWorkflowBody,
  BlockWorkflowSnapshot,
} from '~/server/schema/blocks/workflow.schema';
import { getClientSafeError } from '~/server/trpc/client-safe-error';
import type { Context } from '~/server/createContext';
import { appBlocksAuthorAccount, isSessionOrFullUserKey } from '~/server/auth/full-user-credential';
import type { OutputUnlockDeps } from '~/server/services/blocks/block-output-unlock.service';
import {
  allowMatureContentForCeiling,
  getIsSafeBrowsingLevel,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import {
  isAppBlocksAppReactionsEnabled,
  isAppBlocksEnabled,
  isAppBlocksPostCreationEnabled,
  resolveViewerAudienceFloor,
} from '~/server/services/app-blocks-flag';
import { listingVisibleInStore } from '~/shared/utils/app-listing-visibility';
import { rateLimit } from '~/server/middleware.trpc';
// The SITE's reaction limits, imported rather than restated: the app wrapper shares them.
import { reactionRateLimits } from '~/server/schema/reaction.schema';
import {
  getReactionsForAppSchema,
  setReactionFromAppSchema,
} from '~/server/schema/blocks/app-reaction.schema';
import { verifyReactTicket } from '~/server/services/blocks/react-ticket.service';
import {
  APP_REACTION_SCOPE,
  APP_REACTION_SERVER_ERRORS,
  isAppImageReaction,
  SITE_REACTION_RATE_LIMIT_KEY,
} from '~/shared/constants/block-reaction.constants';
import { persistBlockUploadImageSchema } from '~/server/schema/blocks/block-image-upload.schema';
import { devTunnelStartSchema } from '~/server/schema/blocks/dev-tunnel.schema';
import { estimateBudgetFields, exceedsBuzzBudget } from '~/server/services/blocks/estimate-budget';
import { BlockRegistry } from '~/server/services/block-registry.service';
import {
  emptyRevenue,
  getGoodsSalesForOwner,
  unreadableIfGoodsTableMissing,
} from '~/server/services/blocks/buzz-attribution.service';
import { getAuthorFeeEarningsForOwner } from '~/server/services/blocks/author-fee-earnings.service';
import { getAppDisplayMeta } from '~/server/services/blocks/app-display-meta.service';
import { listingIconUrl } from '~/server/services/blocks/listing-media-url';
import { appDisplayName, appLiveStatus } from '~/shared/utils/app-display';
import {
  emptyAnalytics,
  getMyAppAnalytics,
  resolveRange,
} from '~/server/services/blocks/app-analytics.service';
import {
  deniedCustomEvents,
  getMyAppCustomEvents,
} from '~/server/services/blocks/app-custom-events.service';
import { resolveBlockCheckpoint } from '~/server/services/blocks/checkpoint.service';
// The viewer-settings write body, shared verbatim with its REST twin
// `POST /api/v1/blocks/user-checkpoint/set`. `getRepresentativeBaseModel` and
// `validateBlockCheckpoint` moved WITH it and are no longer reached from this file.
import { updateBlockUserSettingsFromClaims } from '~/server/services/blocks/user-settings.service';
import { getModelShowcaseImages } from '~/server/services/blocks/showcase.service';
import {
  computeListingProblems,
  listingProblemInput,
  listingProblemLinksFrom,
  type ListingProblemKind,
} from '~/server/services/blocks/listing-problems';
// The ONE spelling of "which moderation actions can explain a removal". Value import:
// it is spread into a Prisma `where` below. See `app-listing-owner-unpublish`.
import { LISTING_STATUS_CHANGING_MODERATION_ACTIONS } from '~/server/services/blocks/app-listing-owner-unpublish';
import { getRequestDomainColor, isRedCapableHost } from '~/server/utils/server-domain';
// Type-only: the runtime `resolveCanGenerateForVersions` is loaded via a
// dynamic import() inside assertViewerCanGeneratePageResources so the heavy
// generation-service import graph (image.service → event-engine-common, etc.)
// stays OUT of this router's static import graph — mirroring the existing
// lazy import of recordScopeInvocation below.
import type { ResolveCanGenerateVersion } from '~/server/services/generation/generation.service';
import {
  assertBlockWorkflowMintedForViewer,
  assertBlockWorkflowTaggedForApp,
  assertBlockWorkflowTaggedForInstance,
  isEphemeralDevTunnelToken,
} from '~/server/services/blocks/block-workflow-access';
import {
  appBlockInstanceTag,
  appBlockTag,
  BLOCK_STEP_NAME,
  buildCustomComfyWorkflowInput,
  buildTextToImageInput,
  createBlockCustomComfyStep,
  formatStepTimeout,
  isPageLoraResource,
  orchestratorBlockStatus,
  projectAppWorkflow,
  projectAppWorkflowWithPositions,
  blockPollWaitSecondsInput,
  MAX_BLOCK_POLL_CONCURRENT_HOLDS,
  resolveBlockPollWaitSeconds,
  resolveBlockVersionContext,
  resolvePageResourceContext,
  snapshotFromWorkflow,
  snapshotWorkflowCreatedAt,
  classifySucceededWithoutMedia,
  buildBlockWorkflowStepsMetadata,
  WORKFLOW_METADATA_BLOCK_STEPS_KEY,
  WORKFLOW_METADATA_MODEL_SUBSTITUTIONS_KEY,
} from '~/server/services/blocks/workflow.service';
import {
  blockOutputCeilingFromClaims,
  pendingOutputMessage,
  restrictedOutputMessage,
} from '~/server/services/blocks/block-output-restriction';
import {
  blockViewerImageUserSelect,
  projectBlockViewerImage,
} from '~/server/services/blocks/block-viewer-image';
import {
  resolveBlockOutputRules,
  resolveBlockOutputView,
} from '~/server/services/blocks/block-media-serving';
import {
  collectBlockStepTypes,
  isRepeatStepType,
  REPEAT_SHAPE_ERROR,
  repeatUnboundedProblem,
  resolveBlockWorkflowGraph,
  writeTargetProblem,
  chatImageModalityProblem,
} from '~/server/services/blocks/workflow-graph';
import type { ResolvedBlockWorkflowStep } from '~/server/services/blocks/workflow-graph';
import { collectTrainingTriggerWords } from '~/server/services/blocks/block-training-trigger-word';
import { projectModelSubstitutions } from '~/shared/generation/model-substitution';
import { assertNoRestrictedBaseModels } from '~/server/services/blocks/app-base-model-licence';
import { checkAppStepResources } from '~/server/services/blocks/app-step-resources';
import {
  assertInlineGraphAirsDeclared,
  assertViewerEntitledToInlineResources,
  checkInlineComfyGraph,
  collectInlineAuditText,
} from '~/server/services/blocks/inline-comfy.service';
// App Blocks customComfy bridge (v1). The recipe registry is the code-reviewed
// trust root; the schema already gated `recipe` to a registered id, so `getRecipe`
// never returns undefined for a schema-valid body (defensively re-checked).
import { getRecipe, recipeCivitaiVersionIds } from '~/server/services/blocks/recipes';
import type { ComfyGraph } from '~/server/services/blocks/recipes';
// App Blocks STEP-TYPE bridge (`kind: 'step'`) — RFC #3515 migration step 1.
// The step registry is the code-reviewed trust root, exactly as the recipe
// registry is. `planStepSpend` dispatches on the entry's
// declared `billingMode` — this router contains NO per-step and NO per-mode
// branch, which is what makes adding a capability additive.
// `containsAirReference` is the SAME deep scan the registry's load-time clause 7
// runs; imported (not re-implemented) so the request-time re-assertion below can
// never drift from the load-time one — one rule, one place.
import {
  AIR_URN_PREFIX,
  containsAirReference,
  getStep,
  planStepSpend,
  resolveStepVariant,
} from '~/server/services/blocks/steps';
import { TRAINING_WORKFLOW_TAG } from '~/server/services/orchestrator/training/workflow-state';
import {
  assertStepTypeAllowed,
  foldStepTypeCase,
  isTrainingStepTypeIgnoringCase,
  PlatformInternalStepTypeError,
} from '~/server/services/blocks/steps/orchestrator-denylist';
// APP-FACING generation type for the spend-attribution row, resolved from the
// submitted body. Imported (not open-coded at each submit path) so
// the `kind` → key and step-id → key mapping has exactly one definition — and so
// the "registry id, never orchestratorType" decision lives in one place.
import { resolveBlockGenerationType } from '~/server/services/blocks/generation-type';
// The author-fee viewer-charge path (slice 2b). Imported STATICALLY, not through
// the `await import()` this file uses for most services: the quote runs on the
// submit path before the orchestrator is called, and its transitive graph
// (buzz.service, the db client, app-blocks-flag) is already statically imported
// here, so a dynamic form would defer nothing. Everything it exports is
// fail-closed behind `app-blocks-author-fee-enabled`.
import {
  BLOCK_AUTHOR_FEE_ESTIMATE_LABEL,
  chargeBlockAuthorFee,
  quoteBlockAuthorFee,
  reverseBlockAuthorFee,
} from '~/server/services/blocks/author-fee-charge.service';
// Moderation dispatch for the same registry. A SEPARATE module because it pulls
// `auditPromptServer` (Redis + ClickHouse + DB + notifications) and the registry
// itself is imported by `workflow.schema` for the wire enum, which must stay
// import-light. Dispatches on the entry's declared `moderationPosture`, so this
// router keeps no per-posture branch either.
import {
  attachModeratedStepTextOutputs,
  runStepModeration,
} from '~/server/services/blocks/steps/moderation';
// Instrument-only, both of them, and neither ever throws.
// `recordStepPriceCheck` records EVERY prepaidFixed step price check at submit —
// `exact` / `over` / `absent` — so a flat "no divergence" line can be told apart
// from a detector that never ran.
// `recordBlockPostSubjectRefusal` is the ONLY observability the post preamble's
// unreadable-subject branch has: application-container logs are not collected for
// this deployment, so a log line there would be unreadable to any later
// investigator. Dropping this call silently returns that branch to being
// undiagnosable — it is not a cosmetic emit.
import {
  recordBlockPostSubjectRefusal,
  recordBlockUnlockChargedNotReleased,
  recordBlockUnlockOutcomeUnknown,
  recordStepPriceCheck,
  type AppBlockPostSurface,
} from '~/server/metrics/app-block-runtime.metrics';
// Post-paid SETTLE-TO-ACTUAL for customComfy (plan §5.3). `persist*` is awaited in
// submit (after reserving the ceiling); `settle*` is a best-effort call on the
// terminal poll/cancel hook. Static import (both are light) — the heavy
// refundAppSpend it may call is itself dynamic-imported inside the service.
import {
  persistCustomComfySettle,
  settleCustomComfySpend,
} from '~/server/services/blocks/custom-comfy-settle.service';
// G8 — per-app aggregate spend/velocity cap. Type-only import (erased at
// runtime): the cap functions themselves are dynamic-imported in the submit
// path (mirrors recordSpendAttribution / the dev-tunnel backstop), so this adds
// no import-time cost and nothing to mock beyond the dynamic module.
import type { AppSpendDailyKey } from '~/server/services/blocks/app-spend-cap.service';
// G6 — persistent block-workflow read-model. Type-only import (erased at runtime):
// `updateBlockWorkflowStatus` is dynamic-imported in pollWorkflow (mirrors
// listMyBlockWorkflows), so nothing beyond the dynamic module needs mocking.
import type { BlockWorkflowStatus } from '~/server/services/blocks/block-workflows.service';
// The three-state spend posture read by `reserveBlockBuzzSpendForClaims`. Type-only for
// the same reason as the two above: the module is `await import`ed on the spend path, so a
// value import here would pull the consent ledger into this router's load graph and give
// every suite that mocks it a second specifier to know about.
import type { ConsentSpendPosture } from '~/server/services/blocks/scope-grant.service';
// The one scope that can spend the viewer's Buzz. A bare constant, so a value import costs
// nothing the type-only line above was avoiding.
import { CONSENT_SPEND_SCOPE } from '~/server/services/blocks/scope-grant.service';
// Two VALUE imports from the consent-revocation module: the marker writer and the message a
// degraded publish reports. Static rather than dynamic — the module's own graph is Redis +
// two constants modules, all of which this router already carries, so there is nothing to
// defer, and a dynamic import for a STRING would be noise.
import {
  ConsentRevocation,
  CONSENT_REVOKE_MARKER_DEGRADED_MESSAGE,
} from '~/server/services/blocks/consent-revocation.service';
import { getResourceGenerationSupport } from '~/shared/constants/basemodel.constants';
import type { ModelType } from '~/shared/utils/prisma/enums';
import { canMountModelSlot, isAppReviewer } from '~/shared/utils/app-blocks-access';
import { redactDeployDetailForAuthor } from '~/shared/utils/review-boot-check';
import { BuzzTypes, TransactionType } from '~/shared/constants/buzz.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { effectiveBlockScopes } from '~/shared/constants/block-effective-scopes';
import {
  getBlockAllowedAccountTypes,
  isPayoutEligibleBuzz,
  orderBlockCurrencyTypes,
} from '~/server/utils/buzz-helpers';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { getBaseModelSetType, WORKFLOW_TAGS } from '~/shared/constants/generation.constants';
import {
  AppBlockPromptRefusalError,
  auditAppBlockPrompt,
  auditPassThroughPrompts,
  auditTrainingSamplePrompts,
} from '~/server/services/blocks/pass-through-prompt-audit';
import {
  cancelWorkflow,
  getWorkflow,
  queryWorkflows,
  submitWorkflow,
} from '~/server/services/orchestrator/workflows';
import {
  getOrchestratorSubmitFailure,
  isDefiniteOrchestratorSubmitRefusal,
} from '~/server/services/orchestrator/submit-failure';
import {
  classifyQuoteFailure,
  quoteFailureCause,
  quoteFailureLogLevel,
  unquotedStepEstimateRefusal,
  unquotedTrainingRefusal,
  unquotedWorkflowEstimateRefusal,
  type PassThroughQuoteFailure,
} from '~/server/services/blocks/pass-through-quote-failure';
import {
  buildGenerationContext,
  createWorkflowStepsFromGraphInput,
} from '~/server/services/orchestrator/orchestration-new.service';
import { outputRestrictions } from '~/server/services/orchestrator/form-graph/output-restrictions';
import {
  assertGenerationInputsUsable,
  countAppBlockHostSources,
  isAppSourcePendingError,
  opaqueInputUrlsIn,
  type GenerationInputPhase,
} from '~/server/services/generation-input-urls';
import { appUsesScannedSourceRows } from '~/server/services/blocks/source-scanned-rows';
import { getUserById } from '~/server/services/user.service';
import { getHighestTierSubscription } from '~/server/services/subscriptions.service';
import { assertGenerationStatusAllows } from '~/server/services/generation/generation-kill-switch';
import { sessionClient } from '~/server/auth/session-client';
import {
  appDeveloperProcedure,
  guardedProcedure,
  moderatorProcedure,
  protectedProcedure,
  middleware,
  publicProcedure,
  rejectImpersonation,
  router,
  type TRPCMeta,
} from '~/server/trpc';
import { requireAppBlocksAuthorCredential } from '~/server/trpc/app-blocks-author.middleware';
import { throwAuthorizationError, throwNotFoundError } from '~/server/utils/errorHandling';
import type { SessionUser } from '~/types/session';
import { readOnBehalf, staffSubmissionOf } from '~/shared/utils/publish-request-on-behalf';
import {
  checkRunnerBinding,
  runnerSlotsSchema,
  type RunnerBindingBody,
} from '~/server/services/blocks/runner-binding';
import {
  readRunnerAttemptState,
  reserveRunnerAttempt,
  transitionRunnerAttempt,
  type RunnerAttemptState,
  type RunnerReservation,
} from '~/server/services/blocks/runner-ledger.service';
import {
  claimRunnerSubmitJti,
  prepareRunnerSubmit,
  refuseRunnerSubmit,
  type RunnerSubmit,
} from '~/server/services/blocks/runner-submit.service';
import {
  reserveDelegateAttempt,
  alarmDuplicateDelegateWorkflow,
  transitionDelegateAttempt,
} from '~/server/services/blocks/delegate-ledger.service';
import {
  MEDIA_UPLOAD_BATCH_DISABLED_ERROR,
  MEDIA_UPLOAD_BATCH_MAX_BYTES,
  MEDIA_UPLOAD_BATCH_MAX_ITEMS,
  MEDIA_UPLOAD_BATCH_TOO_LARGE_ERROR,
} from '~/shared/constants/media-upload-batch.constants';

/** `publishGenerationOutputs`: most outputs one call publishes, single workflow or batch. */
const PUBLISH_MAX_OUTPUTS = 20;
/** `publishGenerationOutputs`: outputs fetched and re-uploaded at once. */
const PUBLISH_FETCH_CONCURRENCY = 4;
const publishImageIndexesSchema = z.number().int().nonnegative().array().max(50);
type PublishRequest = { workflowId: string; imageIndexes?: number[] };

const APP_SETTINGS_REFUSED = "App settings can't be changed while impersonating";
const APP_PERMISSIONS_REFUSED = "App permissions can't be changed while impersonating";

// G6 — the terminal orchestrator states (as mapped onto the block-contract
// status by snapshotFromWorkflow). A block-workflow read-model row only ever
// advances to one of these; `pending`/`processing` are still in-flight. Typed
// against BlockWorkflowStatus so it can't drift from BLOCK_WORKFLOW_STATUSES.
const TERMINAL_BLOCK_WORKFLOW_STATUSES = new Set<BlockWorkflowStatus>([
  'succeeded',
  'failed',
  'expired',
  'canceled',
]);

/**
 * `civitai_app_block_submit_failures_total` for `submitWorkflow`. A middleware rather than a call
 * per branch: the procedure has seven `kind` arms and two dozen refusal sites, and failures are
 * both THROWN (limiters, scope, validation, orchestrator) and RETURNED as a failed snapshot (the
 * per-call budget and workflow-ceiling refusals). Placed before `.input()`, so a body the schema
 * refuses counts as `validation` too.
 *
 * The app id is known only once the token is verified inside the procedure, which writes it into
 * the holder this middleware hands down; a failure before that is labelled `unknown`.
 */
export type BlockSubmitTelemetry = { appBlockIdLabel: string };
/**
 * Every App Block prompt refusal, from any `kind`, answered as a failed snapshot with its code: a
 * throw reaches a block with the message alone.
 */
const promptRefusalAsSnapshot = middleware(async ({ next }) => {
  const result = await next();
  if (result.ok || !(result.error instanceof AppBlockPromptRefusalError)) return result;
  const { errorCode, appError } = result.error;
  return { ok: true as const, marker: result.marker, data: multiStepRefusal(errorCode, appError) };
});

const recordSubmitFailures = middleware(async ({ next }) => {
  const blockSubmitTelemetry: BlockSubmitTelemetry = { appBlockIdLabel: 'unknown' };
  const result = await next({ ctx: { blockSubmitTelemetry } });
  try {
    const reason = result.ok
      ? appSubmitFailureFromResult(result.data)
      : appSubmitFailureFromError(result.error);
    if (reason) recordAppBlockSubmitFailure(blockSubmitTelemetry.appBlockIdLabel, reason);
  } catch {
    // instrument-only — never let classification change the submit's outcome
  }
  return result;
});

/**
 * The App Blocks opt-in bits: outside `Full`, and granted only to a client allowed them
 * (`civitai login`).
 */
const APP_BLOCKS_OPT_IN_SCOPES = TokenScope.AppBlocksSubmit | TokenScope.AppBlocksDevTunnel;

/**
 * The account the blocks router's App Blocks flags are evaluated for. A scoped token withholds
 * moderator status from `ctx.user`; for a first-party credential (a browser session, a full-scope
 * personal key, or a token carrying an App Blocks opt-in bit) the flags read the account instead,
 * as the author gate does.
 */
function flagAccount(ctx: Context & { user: SessionUser }): SessionUser;
function flagAccount(ctx: Context): SessionUser | undefined;
function flagAccount(ctx: Context) {
  const firstParty =
    isSessionOrFullUserKey(ctx) || (ctx.tokenScope & APP_BLOCKS_OPT_IN_SCOPES) !== 0n;
  return firstParty ? appBlocksAuthorAccount(ctx) : ctx.user;
}

/**
 * H-2: every blocks router procedure gates on the Flipt flag. When the
 * substrate is dark:
 *   - listForModel returns an empty array (existing public callers see
 *     "no blocks installed" rather than a confusing error)
 *   - mutations throw UNAUTHORIZED
 *
 * The check runs first thing so a flag flip can shut the substrate down
 * without redeploying.
 */
const enforceAppBlocksFlag = middleware(async ({ ctx, next, type }) => {
  if (await isAppBlocksEnabled({ user: flagAccount(ctx) })) return next();
  if (type === 'query') {
    // listForModel and friends — return empty rather than throw, so callers
    // that always render the slot don't surface an error.
    return next({ ctx: { _appBlocksDisabled: true } });
  }
  throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Apps are not enabled' });
});

/**
 * 🔴 THE AUTHORING GATE `assertViewerIsAppDeveloper` NO LONGER LIVES IN THIS FILE.
 *
 * It moved to `~/server/services/blocks/user-settings.service.ts` when the viewer-settings
 * write was extracted there to be shared with its REST twin
 * (`POST /api/v1/blocks/user-checkpoint/set`). That write was its LAST call site in this
 * router — the docblock here used to say "EXACTLY ONE CALL SITE REMAINS: updateUserSettings"
 * — so leaving a copy behind would have been a second spelling of an AUTHZ gate, which is
 * the duplication that made this gate wrong on 14 procs in the first place.
 *
 * Its full reasoning moved WITH it: why an authoring capability stopped gating the RUNTIME
 * procedures (it blocked the entire non-author cohort from USING an app, and the platform
 * enforces per-user SCOPE GRANTS there instead), why this one write is a deliberate
 * exception rather than an oversight, and why an unhydratable subject is refused
 * structurally before the capability is evaluated. Read it there before changing it, and do
 * not re-add a copy here.
 */

/**
 * THE app-authoring access gate for this router's four owner-scoped procs
 * (`getMyAppRepo`, `getMyAppManifest`, `updateManifest`, `getMyForgejoCloneInfo`).
 *
 * A thin re-export of `app-access.service::assertAppEditAccess`, which replaced four
 * byte-identical open-codings of `block.app?.userId !== ctx.user!.id`. The guard itself
 * lives in the service so it has one home and can be unit-tested without importing this
 * 7.9k-line router; this wrapper only keeps the import dynamic, matching the rest of
 * the file's discipline for cross-service reach.
 */
async function assertAppEditAccess(
  block: { id: string; app: { userId: number } | null },
  userId: number
): Promise<void> {
  const { assertAppEditAccess: assertAccess } = await import(
    '~/server/services/blocks/app-access.service'
  );
  // The owner is already in hand from the proc's own AppBlock select — passed through
  // so the gate costs ZERO extra queries on the owner path.
  await assertAccess({ appBlockId: block.id, ownerUserId: block.app?.userId, userId });
}

/**
 * The shared payload half of `previewPostFromApp` / `createPostFromApp`.
 *
 * `blockToken` is DELIBERATELY NOT in here and is spelled INLINE at both `.input(`
 * sites. Two reasons, and the second is the load-bearing one: (a) it keeps the
 * token field visible where a reader of the procedure looks for it; (b)
 * `no-unguarded-block-bridge-token.test.ts` derives the bridge POPULATION from
 * the literal field `blockToken` inside each proc's `.input(...)`, and a proc
 * that hides its token inside a spread constant is a proc that can silently drop
 * out of that population. The payload itself is single-sourced here so the
 * preview and the write can never validate different shapes — which would let a
 * block preview one post and publish another.
 */
const blockPostPayloadShape = {
  /**
   * Image sources, in POST ORDER. TWO kinds by OPERATOR DECISION: the eligible
   * images are the app's own fresh workflow outputs AND images the app previously
   * published. The narrower alternative — fresh workflow outputs only — was
   * rejected, because an app that publishes to its grid first and lets the viewer
   * post the one they like could not be built on it.
   *
   * `PUBLISH_GENERATION_OUTPUTS` cannot express that at all (its `workflowId` is
   * a single required string), which is the shape half of why this is a sibling
   * message rather than a flag on that one.
   *
   * 🔴 NO ARM ACCEPTS A URL. A `workflow` source carries INDEXES into the
   * server's own ordered projection and a `published` source carries `Image` ids
   * the server re-verifies — so a sandboxed iframe can never name the bytes that
   * get published, only choose among bytes the server already attributed to it.
   */
  sources: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('workflow'),
          workflowId: z.string().min(1).max(64),
          imageIndexes: z.number().int().nonnegative().array().max(50).optional(),
        }),
        z.object({
          kind: z.literal('published'),
          imageIds: z.number().int().positive().array().min(1).max(50),
        }),
      ])
    )
    .min(1)
    .max(BLOCK_POST_MAX_SOURCES),
  /**
   * Bounds are re-asserted SERVER-SIDE in `validateBlockPostText` (which also
   * refuses links). They are duplicated here so an over-long payload is refused
   * before any DB or orchestrator work, not because the zod bound is the control.
   */
  title: z.string().max(BLOCK_POST_TITLE_MAX).optional(),
  detail: z.string().max(BLOCK_POST_DETAIL_MAX).optional(),
  /**
   * Requested tag NAMES. Resolved against EXISTING `Tag` rows only — unmatched
   * names are dropped, never created. See `resolveExistingPostTags`.
   */
  tags: z.string().array().max(20).optional(),
  /** Optional model-version gallery attach. Gated hard in `resolveGalleryTarget`. */
  modelVersionId: z.number().int().positive().optional(),
} as const;

/**
 * 🔴 THE CONFIRM-INTEGRITY CHECK — DEFENCE IN DEPTH, AND REQUIRED.
 *
 * The primary invariant is elsewhere and is a refusal at the source: a `workflow`
 * source must be TERMINAL (`BLOCK_POST_TERMINAL_WORKFLOW_STATUSES`), so a running
 * workflow can no longer gain an output between the preview and the write. That
 * closes the known generator of preview/write divergence.
 *
 * This stays because it is not the same claim. It pins the WHOLE resolved set
 * against the number the viewer actually saw, so any FUTURE divergence — a
 * `published` image that stops resolving, an expiring blob that drops out of a
 * terminal workflow's projection, a source arm nobody has written yet — surfaces
 * as a refusal rather than as a post the viewer did not agree to. The terminality
 * gate removes one known race; this bounds the class.
 *
 * 🔴 IT IS DECLARED HERE, OUTSIDE `blockPostPayloadShape`, AND THAT ASYMMETRY IS
 * THE POINT. The shared shape exists so the preview and the write can never
 * validate different content. This field is not content: it is the write's echo
 * of what the preview RETURNED, so the preview cannot be asked for it — it is the
 * thing that produces it. Keeping it out of the shared shape is what lets it be
 * REQUIRED on the write without making the preview demand an answer to its own
 * question.
 *
 * REQUIRED, changed from optional: an integrity check a caller may decline is not
 * an invariant, it is a suggestion. Every caller now states the count it showed.
 *
 * Sent by host chrome, echoed from the server's own preview: an integrity check
 * against the set the dialog showed, not evidence of a confirm.
 */
const confirmedImageCountInput = z.number().int().positive().max(100);

/**
 * The FIRST FIVE guards of both post procedures, in one place so the read
 * (preview) and the write (create) can never drift ON THESE FIVE — drifting on
 * them would either leak a resolvable preview to an app that may not post, or
 * render a dialog that always fails.
 *
 * ⚠️ IT IS NOT A CLAIM THAT THE TWO PROCEDURES HAVE THE SAME GATE SET, AND
 * READING IT THAT WAY WOULD BE WRONG. The write deliberately carries gates the
 * preview does not — `assertSharedWriteTrust` (#6 in the `createPostFromApp`
 * enumeration) and the two post rate buckets are WRITE-ONLY. They are write-only
 * because a read that renders a dialog is not the act those gates exist to bound,
 * and charging a rate bucket for a preview would let a dialog the viewer never
 * confirmed consume the budget. The resulting asymmetry — a resolvable
 * preview for a subject who would be refused the post — is the accepted position
 * and is asserted by a test, not an oversight. What this helper guarantees is
 * narrower and exact: NEITHER procedure can be reached without all five of the
 * gates below.
 *
 * 🔴 THE GUARD CALL LIVES HERE, AND THAT IS WHY THIS IS A MODULE-SCOPE HELPER
 * RATHER THAN AN IMPORT. `no-unguarded-block-bridge-token.test.ts` computes
 * reachability TEXTUALLY, inside `blocks.router.ts` only: a proc that delegates
 * to an imported helper which calls `authorizeBlockBridgeToken` reads as
 * UNGUARDED and fails. `authorizeQuotedGrantConsentRequest` has exactly this
 * shape, and like it, this helper is itself ledgered as a call site.
 *
 * Order, and why:
 *   1. `authorizeBlockBridgeToken` — validity, then instance revocation, then the
 *      backing app still `approved`. Nothing below can be trusted before it, and
 *      it is the ONLY place the bridge resolves claims.
 *   2. scope — cheap, and refusing an unscoped app before hydrating a session
 *      keeps the unauthorized path off the auth hub.
 *   3. non-anon subject — and that subject IS the signed-in user the request
 *      arrived with. Both procedures are `protectedProcedure`s and pass that
 *      user's id; the helper takes it as a required argument.
 *   4. the App-Blocks RUNTIME flag, evaluated on the token SUBJECT.
 *   5. the SUBJECT HYDRATES. Refused on its own terms, with its own message, and
 *      NOT folded into (6) — see the docblock on the refusal itself.
 *   6. the DEDICATED post-creation flag, also on the subject. Separate from (4)
 *      on purpose: a GA widening of the runtime flag must not arm public post
 *      creation on the same day, and this is the per-capability kill switch.
 */
type BlockPostRequestAuth = {
  claims: Awaited<ReturnType<typeof authorizeBlockBridgeToken>>;
  userId: number;
  // NON-NULLABLE ON PURPOSE. Step (5) above refuses a subject that does not
  // hydrate, so every caller downstream gets a real `SessionUser` and does not
  // have to re-derive what a `null` here would have meant. Widening this back to
  // `SessionUser | null` is how the conflated verdict comes back.
  subjectUser: SessionUser;
};

/**
 * ⚠️ THE RETURN TYPE IS A NAMED ALIAS ON PURPOSE, AND IT IS NOT STYLE.
 * `no-unguarded-block-bridge-token.test.ts` splits this router into chunks
 * textually and ends a chunk at the first line starting in COLUMN ZERO with a
 * letter or `}`. An inline multi-line return type closes with `}> {` in column
 * zero — which cuts this helper's chunk off at its own signature, so the guard
 * call below falls outside it and BOTH post procedures score as UNGUARDED.
 * Measured: that is exactly what happened on the first attempt. Keep the
 * signature one line.
 *
 * ⚠️ AND DO NOT WRITE THE GUARD'S NAME FOLLOWED BY AN OPEN PAREN IN PROSE
 * ANYWHERE IN THIS FILE. That test's call-site scan does NOT strip comments: it
 * greps every line for `<guardName>(` and attributes the hit to the nearest
 * preceding declaration. A comment that spells the call therefore invents a
 * phantom call site on whatever function happens to sit above it — measured, and
 * it named `assertAppBlocksEnabledForTokenUser` as a guard caller.
 */
async function authorizeBlockPostRequest(
  blockToken: string,
  surface: AppBlockPostSurface,
  sessionUserId: number
): Promise<BlockPostRequestAuth> {
  const claims = await authorizeBlockBridgeToken(blockToken);
  // NOT `ai:write:budgeted`. An app authorised to spend the viewer's Buzz on a
  // generation has NOT thereby been authorised to publish under their name — the
  // equivalence the publish path draws is defensible for a bare Image row and is
  // not defensible for a public Post.
  if (!claims.scopes.includes('posts:write:self')) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks posts:write:self scope' });
  }
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'posting requires an authenticated viewer',
    });
  }
  // Both halves are bound to the signed-in viewer: the token's subject must be
  // the session the request arrived with. Checked before any flag or hydration
  // read, so a mismatched request does no further work.
  assertBlockSubjectIsSessionUser(userId, sessionUserId);
  await assertAppBlocksEnabledForTokenUser(userId);

  const subjectUser = (await sessionClient.getSessionUserById(userId)) as SessionUser | null;
  // 🔴 AN UNREADABLE SUBJECT IS ITS OWN REFUSAL, WITH ITS OWN MESSAGE. This used
  // to read `{ user: subjectUser ?? undefined }` and fall straight into the flag
  // check below, which meant a `null` here was silently re-reported to the viewer
  // as "posting from apps is not enabled". It is not: `isAppBlocksPostCreationEnabled`
  // with no user takes its no-entity arm — entityId 'global', empty context — and a
  // SEGMENT-scoped rollout (the live shape: `moderators`) cannot match a no-entity
  // eval, so it answers false. A failed identity read was therefore rendered as a
  // policy decision, for a viewer the policy may well admit.
  //
  // Two different facts, and only one of them is about permission. Separating them
  // does NOT widen who may post — a subject we cannot read is still refused, and
  // there is deliberately no retry here (a blind retry on a path that creates a
  // PUBLIC post under someone's byline is how a duplicate post happens). What
  // changes is only what the viewer and the operator are told.
  //
  // 🔴 THIS IS ALSO A FAIL-CLOSED GUARD IN THE SAME SENSE AS ITS TWO SIBLINGS
  // (`assertAppBlocksEnabledForTokenUser`, `assertViewerIsAppDeveloper`): the
  // no-entity arm returns the flag's own BASE value, so under a base-`enabled: true`
  // GA flip, falling through with no subject would PASS this gate rather than
  // refuse. Losing this branch re-opens that.
  //
  // 🔴 REACHABILITY IS NARROW BUT REAL, AND IS NOT THE JUSTIFICATION ANYWAY. The
  // kill-switch above already hydrated this subject and refuses a `null`, so
  // reaching here with one needs the second read to disagree with the first: the
  // hub-backed resolver is a cached read that falls through to a network fetch on a
  // miss, and a user genuinely deleted between the two awaits produces it too — the
  // same narrow window `assertViewerIsAppDeveloper` is tested against. 🔴 DO NOT
  // ASSERT THAT THIS IS WHAT HAPPENED IN ANY PARTICULAR PRODUCTION REFUSAL. A
  // subject that hydrated but carried a stale `isModerator`, and a transient Flipt
  // evaluation failure, both produce the identical observable and neither is
  // excluded. The counter below is what will let a future investigator tell them
  // apart; before it, nothing could.
  if (!subjectUser) {
    recordBlockPostSubjectRefusal(surface);
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'posting subject could not be resolved, please try again',
    });
  }
  // Fail-closed: an ABSENT flag resolves false for everyone, mods included, so
  // the capability is fully dark until a deliberate Flipt flip.
  if (!(await isAppBlocksPostCreationEnabled({ user: subjectUser }))) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'posting from apps is not enabled' });
  }

  return { claims, userId, subjectUser };
}

/**
 * The durable per-user audit row for one post attempt — what makes the viewer's
 * Activity feed able to say "this app posted on your behalf", and what makes a
 * retroactive abuse sweep possible at all.
 *
 * ⚠️ NET-NEW ON THIS FAMILY. `publishGenerationOutputs` writes NO such row (its
 * omission is a real gap, not a precedent), so the shape is modelled on the
 * workflow-submit call site instead. `endpoint` is the `topEndpoints` GROUP BY
 * key and must stay BOUNDED — hence the templated `'post:create'` with the ids in
 * `detail`, never `post:create:<postId>`.
 *
 * BEST-EFFORT: a failed audit write must never fail an already-committed post,
 * and must never add latency to the reply.
 */
async function recordBlockPostInvocation(opts: {
  claims: Awaited<ReturnType<typeof authorizeBlockBridgeToken>>;
  userId: number;
  outcome: 'ok' | 'failed';
  imageCount: number;
  modelVersionId: number | null;
  postId?: number;
}): Promise<void> {
  try {
    const { recordScopeInvocation } = await import(
      '~/server/services/blocks/user-app-surface.service'
    );
    await recordScopeInvocation({
      userId: opts.userId,
      appBlockId: opts.claims.appBlockId,
      blockInstanceId: opts.claims.blockInstanceId,
      scope: 'posts:write:self',
      endpoint: 'post:create',
      statusCode: opts.outcome === 'failed' ? 500 : 200,
      detail: {
        action: 'post.create',
        outcome: opts.outcome,
        imageCount: opts.imageCount,
        ...(opts.postId != null ? { entityType: 'Post', entityId: opts.postId } : {}),
        ...(opts.modelVersionId != null ? { modelVersionId: opts.modelVersionId } : {}),
      },
      // A dev token may carry a SYNTHETIC, non-FK-resolving appBlockId; the
      // helper routes that to the nullable-appBlockId retry so the row persists.
      dev: opts.claims.dev === true,
      // ⚠️ SPELLED `opts.claims` — this is the ONE marker site whose verified claims arrive
      // on an options bag rather than a local, so the threading ledger accepts two spellings
      // and neither is a substring of the other.
      privateRun: opts.claims.privateRun === true,
    });
  } catch {
    /* best-effort: an audit failure never breaks (or slows) a committed post */
  }
}

type PublishOutputsInput = {
  workflowId?: string;
  imageIndexes?: number[];
  items?: Array<{ workflowId: string; imageIndexes: number[] }>;
};
type PublishedItem = { workflowId: string; outputIndex: number; imageId: number | null };
type PublishOutputsResult =
  | { imageIds: number[] }
  | {
      imageIds: number[];
      items: Array<{
        workflowId: string;
        published: Array<{ index: number; imageId: number }>;
        failedIndexes: number[];
      }>;
    };

/**
 * The publish preamble both publish procedures run: the bridge token, the spend scope (the
 * same trust boundary as submit/query: an app authorized to spend the viewer's Buzz on
 * generation can publish the outputs it produced), a real subject who is the signed-in user
 * the request arrived with, and App Blocks on for them.
 */
async function authorizePublishRequest(blockToken: string, sessionUserId: number) {
  const claims = await authorizeBlockBridgeToken(blockToken);
  if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
  }
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'publishing requires an authenticated viewer',
    });
  }
  assertBlockSubjectIsSessionUser(userId, sessionUserId);
  await assertAppBlocksEnabledForTokenUser(userId);
  await assertStaffActAsStillAdmitted(claims, userId);
  return { claims, userId };
}

/**
 * THE publish body, shared by `publishGenerationOutputs` (after the host's confirm) and
 * `publishGenerationOutputsStanding` (the viewer's standing opt-in), so every per-item gate
 * runs the same on both: the rate limits, ownership guard (a), the orchestrator tag guard (b),
 * the restricted / pending / blocked refusals, the batch cap, and default-ingestion minting.
 * `beforeMint` runs after every refusal and before any image is created.
 */
async function publishOutputsForBlock(opts: {
  ctx: Context;
  claims: BlockClaims;
  userId: number;
  input: PublishOutputsInput;
  beforeMint?: (asked: Array<{ workflowId: string; outputIndex: number }>) => Promise<void>;
}): Promise<{ result: PublishOutputsResult; items: PublishedItem[] }> {
  const { ctx, claims, userId, input } = opts;
  // Publish has its OWN (image-weighted) bucket — separate from the catalog
  // read bucket. Charge a base token per call up front (bounds call frequency
  // + the getWorkflow read); the per-image remainder is charged below, once
  // the selection is known, BEFORE the heavy fetch/upload/scan loop.
  const batch = input.items !== undefined;
  const requests: PublishRequest[] = input.items ?? [
    { workflowId: input.workflowId as string, imageIndexes: input.imageIndexes },
  ];
  const rate = await checkBlockPublishRateLimit(claims.blockInstanceId, requests.length);
  if (!rate.allowed) {
    recordBridgeRateLimitRefusal(
      'publishGenerationOutputs',
      'publish',
      claims,
      rate.retryAfterSeconds
    );
    throwAppRateLimited('apps.publish', rate.retryAfterSeconds);
  }
  const { blockWorkflowOwnedByAppUser } = await import(
    '~/server/services/blocks/block-workflows.service'
  );
  // Fetched after the first ownership check passes.
  let token: Awaited<ReturnType<typeof getOrchestratorToken>> | undefined;
  // Every guard and every refusal for EVERY workflow runs here, before any byte is
  // fetched: one workflow that is not this app's, or one named position that is
  // restricted or still being rated, refuses the whole batch.
  const selectOutputs = async ({ workflowId, imageIndexes }: PublishRequest) => {
    // GUARD (a): durable user+app-bound ownership proof — fail-closed.
    const owned = await blockWorkflowOwnedByAppUser({
      userId,
      appBlockId: claims.appBlockId,
      workflowId: workflowId,
    });
    // EPHEMERAL DEV-TUNNEL STAND-IN for the row. The row's `app_block_id` FK to `app_blocks`
    // cannot hold a synthetic `ephemeral-<slug>` id (and most submit sites also skip the write
    // for `claims.dev === true` — not all: the post-paid customComfy arm does not), so for a
    // dev-tunnel / App Assistant preview app on an ephemeral id the row can never exist, and
    // guard (a) refused every publish — after the viewer had accepted the consent dialog.
    // For THAT token class only (`isEphemeralDevTunnelToken` — not every dev token; see its
    // docblock for the moderator review token it excludes) and only with NO
    // row, the same (viewer, app block, workflow) binding is proven from facts no block can
    // write: the orchestrator-minted id names the viewer (checked HERE, before any upstream
    // read), and the orchestrator record carries the server-stamped app tag (guard b) AND the
    // calling token's per-instance tag (below). Every other token keeps the row as its only
    // proof, exactly as before.
    const devTokenProof = !owned && isEphemeralDevTunnelToken(claims);
    if (!owned && !devTokenProof) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'workflow is not in this app subqueue',
      });
    }
    if (devTokenProof) {
      assertBlockWorkflowMintedForViewer({ workflowId: workflowId, userId });
    }
    // GUARD (b): re-read + assert the orchestrator's own app-tag (defense in depth).
    token ??= await getOrchestratorToken(userId, ctx);
    const workflow = await getWorkflow({ token, path: { workflowId } });
    assertBlockWorkflowTaggedForApp({ tags: workflow.tags, appId: claims.appId });
    if (devTokenProof) {
      assertBlockWorkflowTaggedForInstance({
        tags: workflow.tags,
        blockInstanceId: claims.blockInstanceId,
      });
    }

    // The SAME output positions queryAppWorkflows hands the block as `outputs` — so
    // the block's `imageIndexes` name exactly the output it saw. Only `available`
    // outputs with a non-null url have a position (dead/pending blobs are dropped).
    //
    // 🔴 UNWRAPPED BY `attachModeratedStepTextOutputs`, and this is the
    // HIGHEST-CONSEQUENCE of the three unwrapped `projectAppWorkflow`
    // consumers (see the enumeration at `pollWorkflow`): the urls below are
    // not merely returned, they are FETCHED and re-uploaded into public
    // civitai `Image` rows. ⚠️ THE POSTURE GATE IS NO LONGER THE WHOLE ANSWER
    // HERE — the PASS-THROUGH arm contributes to `images` with no registry
    // entry and no posture (see the enumeration at `pollWorkflow`). What holds
    // for EVERY url on this path, registered or not, is the ingestion belt
    // below: `persistBlockWorkflowOutputImage` host-allowlists each url
    // (`isAllowedOutputHost`, re-validated per redirect hop), sniffs magic
    // bytes, and creates the row at default ingestion so it meets a REAL scan.
    // For a registered step the posture gate still applies on top —
    // `projectAppWorkflow` calls a registered entry's `extractOutput` only when
    // `postureProducesMedia(...)`, and a
    // text-posture entry may not declare one at all
    // (`TextOutputSurface.extractOutput?: never`, registry clause 8-ii) — so a
    // `'textOutput'` step contributes NO url here to be ingested. If that gate
    // ever loosens, THIS is the call site that turns a smuggled string into
    // published content.
    //
    // 🔴 THE INDEX SPACE IS THE STABLE OUTPUT POSITIONS (`AppWorkflow.outputs`),
    // restricted outputs included, so an index never moves when a rating lands
    // late. A NAMED restricted position is refused before anything is fetched —
    // never replaced by the next output. An omitted `imageIndexes` means every
    // available output that is not restricted.
    // No mint: publish fetches each position's media itself.
    const { positions } = projectAppWorkflowWithPositions(workflow, {
      ...(await resolveBlockOutputRules(claims)),
      mint: null,
    });
    const shape = (idx: number) => {
      const output = positions[idx]?.output;
      if (!output) return 'missing';
      if ('restricted' in output) return 'restricted';
      if ('pending' in output) return 'pending';
      if ('blocked' in output) return 'blocked';
      return 'usable';
    };
    const refuse = (message: string): never => {
      throw new TRPCError({ code: 'BAD_REQUEST', message });
    };
    const publishable = positions.map((_, i) => i).filter((i) => shape(i) === 'usable');
    if (imageIndexes === undefined) {
      // "Every available output" is not knowable while one is still being rated.
      const pending = positions.findIndex((_, i) => shape(i) === 'pending');
      if (pending !== -1) refuse(pendingOutputMessage(pending));
    }
    if (positions.length === 0 || (imageIndexes === undefined && publishable.length === 0)) {
      refuse('workflow has no available outputs to publish');
    }
    // A NAMED position that is not usable is refused before anything is fetched —
    // never skipped past to the next output.
    for (const idx of imageIndexes ?? []) {
      const kind = shape(idx);
      if (kind === 'restricted') refuse(restrictedOutputMessage(idx));
      if (kind === 'pending') refuse(pendingOutputMessage(idx));
      if (kind === 'blocked') refuse(`output ${idx} is not available`);
    }
    // Resolve the selection: given indexes (validated in-range) or all outputs.
    // Dedupe + cap so a block can't drive an unbounded fetch/upload fan-out.
    // A batch is strict instead: a named position out of range is refused, and nothing is
    // capped here, so the batch total below refuses an over-long batch rather than
    // quietly dropping its tail.
    const rawIndexes = imageIndexes ?? publishable;
    const selected: Array<(typeof positions)[number] & { index: number }> = [];
    const seenIdx = new Set<number>();
    for (const idx of rawIndexes) {
      if (batch && idx >= positions.length) refuse(`output ${idx} does not exist`);
      if (idx < 0 || idx >= positions.length || seenIdx.has(idx)) continue;
      seenIdx.add(idx);
      selected.push({ ...positions[idx], index: idx });
      if (!batch && selected.length >= PUBLISH_MAX_OUTPUTS) break;
    }
    if (selected.length === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'no valid output indexes to publish',
      });
    }
    return selected;
  };
  const selections: Array<Awaited<ReturnType<typeof selectOutputs>>> = [];
  for (const request of requests) {
    try {
      selections.push(await selectOutputs(request));
    } catch (err) {
      // A batch names the workflow it refused; a single publish keeps its message.
      if (!batch || !(err instanceof TRPCError)) throw err;
      throw new TRPCError({
        code: err.code,
        message: `workflow ${request.workflowId}: ${err.message}`,
        cause: err,
      });
    }
  }
  const outputCount = selections.reduce((sum, selected) => sum + selected.length, 0);
  if (batch && outputCount > PUBLISH_MAX_OUTPUTS) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `a batch publishes at most ${PUBLISH_MAX_OUTPUTS} outputs; this one names ${outputCount}`,
    });
  }

  // Charge the per-output REMAINDER (one token per workflow was charged up front) so a
  // 20-output publish spends 20 tokens, not 1 — BEFORE the heavy loop below.
  if (outputCount > requests.length) {
    const imageRate = await checkBlockPublishRateLimit(
      claims.blockInstanceId,
      outputCount - requests.length
    );
    if (!imageRate.allowed) {
      recordBridgeRateLimitRefusal(
        'publishGenerationOutputs',
        'publish',
        claims,
        imageRate.retryAfterSeconds
      );
      throwAppRateLimited('apps.publish', imageRate.retryAfterSeconds);
    }
  }

  const asked = selections.flatMap((selected, i) =>
    selected.map(({ index }) => ({ workflowId: requests[i].workflowId, outputIndex: index }))
  );
  await opts.beforeMint?.(asked);

  const [{ persistBlockWorkflowOutputImage }, { publishWorkflowOutputOnce }] = await Promise.all([
    import('~/server/services/blocks/block-image-upload.service'),
    import('~/server/services/blocks/block-publish-output.service'),
  ]);
  // Best-effort per output: one bad blob never blanks the whole grid. Only throw when
  // EVERY selected output failed. A few at a time, so a 20-output batch is not 20
  // whole-body fetches in a row nor 20 at once.
  const limit = pLimit(PUBLISH_FETCH_CONCURRENCY);
  const outcomes = await Promise.all(
    selections.map((selected, i) =>
      Promise.all(
        selected.map(({ image: out, mediaType, index }) =>
          limit(async () => {
            try {
              const { imageId } = await publishWorkflowOutputOnce({
                userId,
                workflowId: requests[i].workflowId,
                outputIndex: index,
                mint: () =>
                  persistBlockWorkflowOutputImage({
                    imageUrl: out.url,
                    width: out.width,
                    height: out.height,
                    mediaType,
                    userId,
                    appId: claims.appId,
                  }),
              });
              return { index, imageId, error: undefined };
            } catch (error) {
              return { index, imageId: null, error };
            }
          })
        )
      )
    )
  );
  const imageIds = outcomes.flat().flatMap(({ imageId }) => (imageId === null ? [] : [imageId]));
  if (imageIds.length === 0) {
    // The LAST output's error, in request order.
    const lastError = outcomes.flat().at(-1)?.error;
    throw lastError instanceof TRPCError
      ? lastError
      : new TRPCError({ code: 'BAD_REQUEST', message: 'failed to publish any output' });
  }
  const items = selections.flatMap((selected, i) =>
    selected.map(({ index }) => ({
      workflowId: requests[i].workflowId,
      outputIndex: index,
      imageId: outcomes[i].find((o) => o.index === index)?.imageId ?? null,
    }))
  );
  if (!batch) return { result: { imageIds }, items };
  const result = {
    imageIds,
    items: requests.map(({ workflowId }, i) => ({
      workflowId,
      published: outcomes[i].flatMap(({ index, imageId }) =>
        imageId === null ? [] : [{ index, imageId }]
      ),
      failedIndexes: outcomes[i].flatMap(({ index, imageId }) => (imageId === null ? [index] : [])),
    })),
  };
  return { result, items };
}

/**
 * The standing publish's Activity row, written and AWAITED before any image is minted: if it
 * cannot be written the publish fails (and the host asks instead), so no publish without asking
 * goes unrecorded. Outcome and image ids are stamped afterwards by
 * `stampStandingPublishInvocation`.
 */
async function insertStandingPublishInvocation(opts: {
  claims: BlockClaims;
  userId: number;
  asked: Array<{ workflowId: string; outputIndex: number }>;
}): Promise<bigint> {
  const { recordScopeInvocation } = await import(
    '~/server/services/blocks/user-app-surface.service'
  );
  const id = await recordScopeInvocation({
    userId: opts.userId,
    appBlockId: opts.claims.appBlockId,
    blockInstanceId: opts.claims.blockInstanceId,
    scope: CONSENT_SPEND_SCOPE,
    endpoint: 'publish:output',
    statusCode: 202,
    detail: {
      action: 'publish.outputs',
      consentKind: 'standing',
      items: opts.asked.map((item) => ({ ...item, imageId: null })),
    },
    dev: opts.claims.dev === true,
    privateRun: opts.claims.privateRun === true,
    mustPersist: true,
  });
  if (id == null) throw new Error('standing publish audit row was not written');
  return id;
}

/** Best-effort: the row already says a publish without asking was made, and of what. */
async function stampStandingPublishInvocation(id: bigint, items: PublishedItem[]): Promise<void> {
  const anyPublished = items.some((item) => item.imageId != null);
  const { recordScopeInvocationOutcome } = await import(
    '~/server/services/blocks/user-app-surface.service'
  );
  await recordScopeInvocationOutcome(id, {
    statusCode: anyPublished ? 200 : 500,
    detail: {
      action: 'publish.outputs',
      consentKind: 'standing',
      outcome: anyPublished ? 'ok' : 'failed',
      items,
    },
  });
}

/** Fails closed: anything but a clear yes is off. */
async function isAppPublishStandingConsentEnabledFor(user: SessionUser): Promise<boolean> {
  try {
    const { isAppPublishStandingConsentEnabled } = await import(
      '~/server/services/app-blocks-flag'
    );
    return (await isAppPublishStandingConsentEnabled({ user })) === true;
  } catch {
    return false;
  }
}

/** Nobody reads or changes a viewer's publish opt-in while acting as them. */
function refuseImpersonatedPublishStanding(ctx: { impersonatedBy?: number | null }): void {
  if (ctx.impersonatedBy != null) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'this session cannot change that setting' });
  }
}

/**
 * Who may hold, or use, a standing publish consent: a real session (not an impersonation) on
 * an ordinary token. A development, review or private-run token always asks.
 */
function mayHoldPublishStanding(
  ctx: { impersonatedBy?: number | null },
  claims: BlockClaims
): boolean {
  return (
    ctx.impersonatedBy == null &&
    claims.impersonatedBy === undefined &&
    claims.staffActAs === undefined &&
    claims.dev !== true &&
    claims.reviewRunForReal !== true &&
    claims.privateRun !== true
  );
}

/**
 * Saves the opt-in against the app's current version, only if that is the version the viewer's
 * tab runs, and records it on the Activity feed.
 */
async function rememberPublishStanding(
  userId: number,
  appBlockId: string,
  runningSha: string | null
): Promise<void> {
  const scopeGrant = await import('~/server/services/blocks/scope-grant.service');
  const versionKey = await scopeGrant.readAppPublishStandingVersionKey(appBlockId, { runningSha });
  if (versionKey == null) return;
  const written = await scopeGrant.optInPublishStanding({ userId, appBlockId, versionKey });
  if (written) {
    await scopeGrant
      .recordPublishStandingChange({ userId, appBlockId, on: true })
      .catch(() => undefined);
  }
}

/**
 * The Activity row for one publish call: what was published, and whether on a click or the
 * viewer's standing opt-in. BEST-EFFORT on the click path (the dialog was the consent and the
 * images exist). The standing path writes its own row BEFORE minting, see
 * `publishGenerationOutputsStanding`.
 */
async function recordPublishInvocation(opts: {
  claims: BlockClaims;
  userId: number;
  items: PublishedItem[];
  consentKind: 'click' | 'standing';
}): Promise<void> {
  try {
    const { recordScopeInvocation } = await import(
      '~/server/services/blocks/user-app-surface.service'
    );
    const anyPublished = opts.items.some((item) => item.imageId != null);
    await recordScopeInvocation({
      userId: opts.userId,
      appBlockId: opts.claims.appBlockId,
      blockInstanceId: opts.claims.blockInstanceId,
      scope: CONSENT_SPEND_SCOPE,
      endpoint: 'publish:output',
      statusCode: anyPublished ? 200 : 500,
      detail: {
        action: 'publish.outputs',
        outcome: anyPublished ? 'ok' : 'failed',
        consentKind: opts.consentKind,
        items: opts.items,
      },
      dev: opts.claims.dev === true,
      privateRun: opts.claims.privateRun === true,
    });
  } catch {
    /* best-effort */
  }
}

const publishGenerationOutputsInput = z
  .object({
    blockToken: z.string().min(1),
    workflowId: z.string().min(1).max(64).optional(),
    // Positions in the workflow's `outputs` (as queryAppWorkflows returns them).
    // Absent ⇒ publish every available output that is not restricted.
    imageIndexes: publishImageIndexesSchema.optional(),
    // Several of the app's workflows under ONE consent. Either this or `workflowId`.
    items: z
      .array(
        z.object({
          workflowId: z.string().min(1).max(64),
          // Required in a batch: the one confirm states exactly how many are published.
          imageIndexes: publishImageIndexesSchema.min(1),
        })
      )
      .min(1)
      .max(PUBLISH_MAX_OUTPUTS)
      .optional(),
    // Advisory label (reserved; bare Image rows carry no title today).
    title: z.string().max(255).optional(),
    // The viewer ticked "don't ask again" on the confirm this publish rode on. Honoured
    // only with the flag on and outside impersonation; an older server strips it.
    rememberConsent: z.literal(true).optional(),
    // The version sha the viewer's tab is running; the opt-in saves only if it is current.
    runningVersionSha: z.string().max(64).nullable().optional(),
  })
  .superRefine((value, refinement) => {
    const issue = (message: string) =>
      refinement.addIssue({ code: z.ZodIssueCode.custom, message });
    if ((value.workflowId === undefined) === (value.items === undefined)) {
      issue('send either workflowId or items');
    }
    if (value.items !== undefined && value.imageIndexes !== undefined) {
      issue('imageIndexes belongs inside each item');
    }
    const ids = value.items?.map((item) => item.workflowId) ?? [];
    if (new Set(ids).size !== ids.length) issue('items name the same workflow twice');
  });

type BlockReactionRequestAuth = {
  claims: Awaited<ReturnType<typeof authorizeBlockBridgeToken>>;
  userId: number;
};

/**
 * The authorization ladder for the two app-reaction procedures — `setReactionFromApp` and
 * `getReactionsForApp` — in one place, so the read can never be reachable on a token the write
 * would refuse. Modelled on `authorizeBlockPostRequest` and in the same order:
 *
 *   1. the bridge guard (validity, revocation, the backing app still approved);
 *   2. the `social:react:self` scope — consent-gated, so absent until the viewer granted it;
 *   3. a non-anon subject that IS the signed-in session user the request arrived with;
 *   4. the App-Blocks runtime flag on that subject;
 *   5. the subject hydrates;
 *   6. the dedicated, fail-closed app-reactions flag on that subject.
 *
 * The ticket check is NOT here: it is per entity, so each procedure applies it to its own ids.
 *
 * ⚠️ The return type is a named alias, and the guard is never spelled with an open paren in
 * prose, for the same two textual-scanner reasons recorded on `authorizeBlockPostRequest`.
 */
async function authorizeBlockReactionRequest(
  blockToken: string,
  sessionUserId: number
): Promise<BlockReactionRequestAuth> {
  const claims = await authorizeBlockBridgeToken(blockToken);
  if (!claims.scopes.includes(APP_REACTION_SCOPE)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: APP_REACTION_SERVER_ERRORS.missingScope });
  }
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'reacting requires a signed-in viewer' });
  }
  assertBlockSubjectIsSessionUser(userId, sessionUserId);
  await assertAppBlocksEnabledForTokenUser(userId);
  const subjectUser = (await sessionClient.getSessionUserById(userId)) as SessionUser | null;
  if (subjectUser == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'reacting subject could not be resolved, please try again',
    });
  }
  // Fail-closed: an ABSENT flag resolves false for everyone, mods included.
  if (!(await isAppBlocksAppReactionsEnabled({ user: subjectUser }))) {
    throw new TRPCError({ code: 'FORBIDDEN', message: APP_REACTION_SERVER_ERRORS.disabled });
  }
  return { claims, userId };
}

/**
 * The audit row for one reaction attempt an app made: a change it actually wrote (`ok`, with
 * the direction written) or an attempt the site handler refused or failed (`failed`, with the
 * direction requested). Not written for a no-op set — nothing happened on the viewer's account —
 * nor before the gates admit the call, so a refused app cannot fill the viewer's Activity feed.
 * Best-effort, like the post audit: a failed audit write never fails a reaction that already
 * landed (it is awaited, so it does add one write of latency).
 */
async function recordBlockReactionInvocation(opts: {
  claims: Awaited<ReturnType<typeof authorizeBlockBridgeToken>>;
  userId: number;
  imageId: number;
  reaction: string;
  reacted: boolean;
  outcome: 'ok' | 'failed';
}): Promise<void> {
  try {
    const { recordScopeInvocation } = await import(
      '~/server/services/blocks/user-app-surface.service'
    );
    await recordScopeInvocation({
      userId: opts.userId,
      appBlockId: opts.claims.appBlockId,
      blockInstanceId: opts.claims.blockInstanceId,
      scope: 'social:react:self',
      // Bounded: `endpoint` is the `topEndpoints` GROUP BY key; the ids live in `detail`.
      endpoint: 'reaction:set',
      statusCode: opts.outcome === 'failed' ? 500 : 200,
      detail: {
        action: 'reaction.set',
        outcome: opts.outcome,
        entityType: 'Image',
        entityId: opts.imageId,
        reaction: opts.reaction,
        reacted: opts.reacted,
      },
      dev: opts.claims.dev === true,
      // ⚠️ SPELLED `opts.claims`, like the post audit: the verified claims arrive on an options bag.
      privateRun: opts.claims.privateRun === true,
    });
  } catch {
    /* best-effort: an audit failure never breaks a reaction that landed */
  }
}

type MediaUploadBatchRequestAuth = {
  claims: Awaited<ReturnType<typeof authorizeBlockBridgeToken>>;
  userId: number;
};

/**
 * The authorization ladder for the three batch-upload procedures (`startMediaUploadBatch`,
 * `presignMediaUploadBatchItem`, `recordMediaUploadBatchItem`), in one place so a later step can
 * never be reachable on a token an earlier one would refuse:
 *
 *   1. the bridge guard (validity, revocation, the backing app still approved);
 *   2. a non-anon subject that IS the signed-in session user — the files go into that account;
 *   3. a page token: the batch path is page-only, like `OPEN_MEDIA_UPLOAD`;
 *   4. the App-Blocks runtime flag on that subject, which must hydrate;
 *   5. the dedicated, fail-closed batch-upload flag on that subject.
 *
 * No consent scope, like `OPEN_MEDIA_UPLOAD`: the host's confirm is the viewer's consent, and the
 * files are private to them. ⚠️ The return type is a named alias, and the guard is never spelled
 * with an open paren in prose, for the textual-scanner reasons recorded on
 * `authorizeBlockPostRequest`.
 */
async function authorizeMediaUploadBatchRequest(
  blockToken: string,
  sessionUserId: number
): Promise<MediaUploadBatchRequestAuth> {
  const claims = await authorizeBlockBridgeToken(blockToken);
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'uploading requires a signed-in viewer' });
  }
  assertBlockSubjectIsSessionUser(userId, sessionUserId);
  if (!isPageToken(claims)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'batch media upload is available to page apps only',
    });
  }
  if (claims.impersonatedBy !== undefined) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: "media can't be uploaded while viewing as another user",
    });
  }
  await assertAppBlocksEnabledForTokenUser(userId);
  const subjectUser = (await sessionClient.getSessionUserById(userId)) as SessionUser | null;
  if (subjectUser == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'uploading subject could not be resolved, please try again',
    });
  }
  const { isAppBlocksBatchMediaUploadEnabled } = await import('~/server/services/app-blocks-flag');
  if (!(await isAppBlocksBatchMediaUploadEnabled({ user: subjectUser }))) {
    throw new TRPCError({ code: 'FORBIDDEN', message: MEDIA_UPLOAD_BATCH_DISABLED_ERROR });
  }
  return { claims, userId };
}

/** What `authorizeBlockBridgeViewer` puts on `ctx.blockViewer`. */
export type BlockBridgeViewer = {
  /** Verified claims, already narrowed by the consent strip. */
  claims: BlockTokenClaims;
  /** The token's own subject. Never client input, and not the session user. */
  userId: number;
};

export type BlockBridgeViewerOptions = {
  /** The consent scope the token must carry. Refused as `block lacks <scope> scope`. */
  scope: 'user:read:self' | 'buzz:read:self' | typeof CONSENT_SPEND_SCOPE;
  /** The UNAUTHORIZED message for an anonymous subject. Wire copy, different per procedure. */
  anonMessage: string;
  rateLimit: {
    /**
     * Charges the procedure's bucket; a refusal answers TOO_MANY_REQUESTS. Must be a limiter
     * call written at the procedure or in a module-scope function of this file that it calls:
     * `no-unlimited-block-bridge-proc.test.ts` derives the bucket from those calls.
     */
    check: (
      viewer: BlockBridgeViewer
    ) => Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
    /** The bucket `check` charges, for the refusal counter this middleware records. */
    bucket: AppBlockRateLimitBucket;
  };
};

/**
 * The authorization ladder for a bridge procedure that acts for the token's own viewer:
 * authorize the token, require the consent scope, refuse an anonymous subject, apply
 * the App Blocks kill-switch to that subject, then charge the procedure's rate limit.
 *
 * Typed to take `{ blockToken: string }` as its input, so it only composes after an
 * `.input()` that declares one.
 */
export function authorizeBlockBridgeViewer(
  options: BlockBridgeViewerOptions
): TRPCMiddlewareFunction<
  Context,
  TRPCMeta,
  object,
  { blockViewer: BlockBridgeViewer },
  { blockToken: string }
> {
  return async ({ input, next, path }) => {
    const claims = await authorizeBlockBridgeToken(input.blockToken);
    if (!claims.scopes.includes(options.scope)) {
      throw new TRPCError({ code: 'FORBIDDEN', message: `block lacks ${options.scope} scope` });
    }
    const userId = parseSubjectUserId(claims.sub);
    if (userId == null) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: options.anonMessage });
    }
    await assertAppBlocksEnabledForTokenUser(userId);
    const blockViewer = { claims, userId };
    const rate = await options.rateLimit.check(blockViewer);
    if (!rate.allowed) {
      // `path` is `blocks.<procedure>`; the procedure label is its last segment.
      recordBridgeRateLimitRefusal(
        path.split('.').pop() ?? path,
        options.rateLimit.bucket,
        claims,
        rate.retryAfterSeconds
      );
      throwAppRateLimited(
        BRIDGE_BUCKET_RATE_LIMIT_ID[options.rateLimit.bucket],
        rate.retryAfterSeconds
      );
    }
    return next({ ctx: { blockViewer } });
  };
}

function mapHoldError(err: unknown): TRPCError {
  if (err instanceof TRPCError) return err;
  const name = (err as Error)?.name;
  if (name === 'PublishRequestHoldInputError')
    return new TRPCError({ code: 'BAD_REQUEST', message: (err as Error).message, cause: err });
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Review hold write failed',
    cause: err,
  });
}

/**
 * Middleware options for the buzz reads that share one refusal copy. The middleware counts each
 * refusal (`recordBridgeRateLimitRefusal`).
 */
function buzzReadOptions(): BlockBridgeViewerOptions {
  return {
    scope: 'buzz:read:self',
    anonMessage: 'buzz read requires an authenticated viewer',
    rateLimit: {
      // Bounds the buzz-service and ClickHouse reads behind these. Fail-open on a redis incident.
      bucket: 'catalog',
      check: ({ claims }) => checkBlockCatalogRateLimit(claims.blockInstanceId),
    },
  };
}

// ---- W10 page generation spend --------------------------------------------
//
// A model-slot token's ctx is `{ modelId, slotId }` (the install binds the
// generator to ONE model). A page-slot token's ctx is `{ slotId, entityType:
// 'none' }` — a page is stateless, has NO model binding, and lets the viewer
// pick ANY model they're entitled to generate against. `entityType === 'none'`
// is the discriminator the mint stamps (see the page path in
// block-tokens/index.ts); model tokens never carry `entityType`.
function isPageToken(claims: { ctx?: unknown }): boolean {
  return (claims.ctx as { entityType?: unknown } | undefined)?.entityType === 'none';
}

// ---- Maturity enforcement (GA gate) ---------------------------------------
//
// AUTHORITATIVE server-side belt. The maturity ceiling comes from the TOKEN's
// `maxBrowsingLevel` claim (server-minted from the request host at issuance —
// see block-tokens/index.ts), NEVER from a client-supplied body field, so a
// block on a SFW domain (green/blue) cannot generate mature output even if its
// own code is wrong or malicious.
//
// FAIL CLOSED: a token minted before this feature (or any token missing the
// numeric claim) is treated as the most restrictive SFW ceiling, never as
// "unrestricted". `verifyBlockToken` already rejects a present-but-non-numeric
// claim, so by here the value is either a finite number or undefined.
//
// Returns:
//   - maxBrowsingLevel:   the effective ceiling (claim value, or SFW fallback)
//   - allowMatureContent: the orchestrator flag derived from it
//                         (`false` on SFW, `undefined`/no-clamp only on red)
//   - isGreen:            the prompt-audit's "SFW prompt audit" toggle — true
//                         whenever the ceiling is SFW (i.e. NOT mature-allowed)
function resolveBlockMaturity(claims: { maxBrowsingLevel?: number }): {
  maxBrowsingLevel: number;
  allowMatureContent: boolean | undefined;
  isGreen: boolean;
} {
  const maxBrowsingLevel =
    typeof claims.maxBrowsingLevel === 'number' && Number.isFinite(claims.maxBrowsingLevel)
      ? claims.maxBrowsingLevel
      : sfwBrowsingLevelsFlag; // fail closed
  const allowMatureContent = allowMatureContentForCeiling(maxBrowsingLevel);
  return {
    maxBrowsingLevel,
    allowMatureContent,
    // `auditPromptServer`'s `isGreen` flag selects the SFW prompt audit. Tie it
    // to the maturity ceiling rather than the literal green domain: a blue
    // (SFW, per the App-Blocks product decision) block gets the SFW audit too.
    isGreen: allowMatureContent === false,
  };
}

// SECURITY-CRITICAL (W10). A page token has no model binding, so the model-
// binding check (`ctxModelId === body.modelId`) that bounds a model slot does
// NOT apply. The replacement bound is a PRE-SPEND slice of the platform's
// generation-entitlement gate (`resolveCanGenerateForVersions` →
// `getResourceCanGenerate`): the REAL viewer must clear availability,
// generationCoverage, status, members-only usageControl, the hidden-gates set,
// and base-model-supported. Without this, "any public model" would silently
// bypass those per-model gates before we ever cost/reserve.
//
// SCOPE — what this gate does NOT cover: early-access `hasAccess` and the
// availability=Private subscription requirement are NOT checked here.
// `resolveCanGenerateForVersions` deliberately omits both.
//
// 🔴 NAMES CORRECTED. This paragraph used to point at "the orchestrator resource
// belt in `getGenerationResourceData` (server/services/orchestrator/common.ts)".
// MEASURED: that file does not exist and that function does not exist anywhere
// in `src` — the name appeared only in this comment and two copies of it. The
// belt IS real, so the instruction below still stands; only the address was
// wrong, and a wrong address on a "DO NOT remove that belt" note is how a
// maintainer concludes there is no belt to preserve.
//
// The belt, by its real names: `validateAndEnrichResources`
// (server/services/orchestrator/orchestration-new.service) calls
// `getResourceData` (server/services/generation/generation.service), which folds
// `applyPaidAccessGating` internally — and that sets
// `canGenerate = hasAccess && canGenerate` — then throws without an active
// subscription for a Private/epoch resource. BOTH the whatIf (estimate) and the
// real (submit) steps run through it BEFORE any Buzz reservation.
//
// 🔴 THAT BELT IS ON THE GENERATION-GRAPH PATH ONLY. It runs for `textToImage`,
// which is what this gate serves. It does NOT run for a raw `customComfy` step,
// whose `resources` AIR array goes to the orchestrator directly — see
// `services/blocks/inline-comfy.service`, which is the equivalent belt for the
// inline arm, and `services/blocks/recipes/index.ts` for the recipe arm.
//
// DO NOT remove that belt assuming this pre-spend gate already covers
// early-access / Private — it does not.
//
// Pass the REAL viewer id and the request's sfwOnly/wildcards flags — never an
// elevated context. The viewer is checked without moderator rights.
//
// 🔴 THE VIEWER IS NO LONGER ALWAYS AN APP AUTHOR. This comment used to say they
// were, and leaned on it ("so they see the appropriate access"); the author gate
// has since been removed from every runtime proc, so an ORDINARY consented viewer
// reaches here. That is exactly why the gate must be passed the real viewer
// context and must stay fail-closed — it is now the only thing standing between a
// non-author viewer and an early-access / Private version. Fail-closed: a version
// missing from the result Map → FORBIDDEN.
//
// Page-LoRA (Increment 1): generalized from 1→N versions. The checkpoint AND
// every picked LoRA are gated in ONE `resolveCanGenerateForVersions` call (it
// already takes an array and returns a Map keyed by version id). FAIL CLOSED if
// ANY gate's canGenerate is false OR the version is missing from the result Map
// — a missed entry must deny, never default-allow.
async function assertViewerCanGeneratePageResources(opts: {
  gates: ReturnType<typeof buildGateVersion>[];
  viewer: { id: number };
  sfwOnly: boolean;
  wildcardsEnabled: boolean;
}): Promise<void> {
  const { gates, viewer, sfwOnly, wildcardsEnabled } = opts;
  const { resolveCanGenerateForVersions } = await import(
    '~/server/services/generation/generation.service'
  );
  const states = await resolveCanGenerateForVersions(gates, {
    // An app names these resources, so the viewer's moderator rights do not apply, as on the
    // step arms (`checkAppStepResources`).
    user: { id: viewer.id, isModerator: false },
    sfwOnly,
    wildcardsEnabled,
  });
  for (const gate of gates) {
    const canGenerate = states.get(gate.id)?.canGenerate ?? false;
    if (!canGenerate) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'a selected resource is not available for generation',
      });
    }
  }
}

// Narrow the `gate` bag `resolveBlockVersionContext` returns into the exact
// `ResolveCanGenerateVersion` shape (the DB column types are wider than the
// gate's string enums). Centralised so estimate + submit can't drift.
function buildGateVersion(gate: {
  id: number;
  status: string;
  availability: string;
  usageControl: string;
  baseModel: string;
  covered: boolean | null | undefined;
  // The cast below erases every absence, so each field `ResolveCanGenerateVersion` gains has to be
  // added here by hand or it arrives `undefined` at runtime and typechecks. `coveredLive` reaching
  // `isGenerationEligible` unset refuses a locked ecosystem's own checkpoints; `flags` unset reads
  // as no GenerationDisabled bit.
  coveredLive: boolean | null | undefined;
  flags: number;
  modelUserId: number;
  modelType: string;
  modelVersionAlias: unknown;
}): ResolveCanGenerateVersion {
  return gate as unknown as ResolveCanGenerateVersion;
}

// Page-LoRA (Increment 1; GA): resolve + validate the page's additional-
// resource (LoRA) stack from `body.additionalResources`. For each entry it:
//   1. resolves the version statelessly (NO modelId binding — pages have none),
//   2. enforces LoRA-only v1 (rejects any non-LoRA additional resource), and
//   3. enforces the platform's REAL generation-compatibility check against the
//      checkpoint.
// The compatibility check is the correctness boundary: the orchestrator belt
// filters by resource TYPE (the belt keeps a LoRA-typed resource), NOT by
// generation compatibility — so an incompatible LoRA of type LORA is PASSED
// downstream and billed for, producing a gen the viewer paid for that quietly
// ignored (or degraded) their LoRA. This explicit check is what prevents such a
// LoRA from being sent (and charged) at all.
//
// GA change: this previously collapsed both sides to a coarse base-model FAMILY
// (getBaseModelSetType, e.g. all SDXL variants → 'SDXL') and required exact
// equality — which rejected platform-VALID cross-ecosystem LoRAs (e.g. a Pony
// LoRA on an SDXL checkpoint). It now defers to the platform's own
// generation-compatibility model via `getResourceGenerationSupport`, the SAME
// function the generation form / orchestrator pipeline uses
// (getResourceEcosystemCompatibility, areResourcesCompatible). A non-null
// SupportLevel ('full' | 'partial') = the platform considers this LoRA
// generatable against this checkpoint (same-ecosystem OR an explicit
// cross-ecosystem rule); `null` = NOT compatible → reject. This widens what's
// accepted to exactly the platform's definition while staying FAIL-CLOSED.
//
// FAIL-CLOSED on unknown: `getResourceGenerationSupport` does
// `baseModelByName.get(...)` for BOTH the checkpoint and the LoRA baseModel and
// returns `null` when either is unrecognized (an UNKNOWN baseModel STRING) — so
// an unknown checkpoint baseModel OR an unknown LoRA baseModel → null → reject.
//
// BUT the null check ALONE does NOT cover one case the old family collapse did:
// the platform's RECOGNIZED baseModel record literally named 'Other'
// (basemodel.constants.ts BM.Other → ecosystemId ECO.Other). For that record
// `baseModelByName.get('Other')` SUCCEEDS, so a ('Other' checkpoint, 'Other'
// LoRA) pair resolves both sides to the SAME ECO.Other ecosystem and
// getGenerationSupport returns 'full' at its same-ecosystem short-circuit
// (BEFORE the disabled/coverage checks) → non-null → ACCEPT. That is a
// fail-OPEN on a billing boundary against the platform's "unclassified" bucket.
// The old `getBaseModelSetType(...) === 'Other'` guard caught it because that
// helper maps BOTH unknown strings AND the literal-'Other' record to the
// 'Other' ecosystem key. We therefore RE-ADD an explicit 'Other'-group reject
// (below, before/independent of the support call) so BOTH the literal-'Other'
// and unrecognized-string cases stay FAIL-CLOSED — fail-closed is mandatory on
// this gate.
//
// `checkpointBaseModel` MUST be the baseModel of the ACTUAL checkpoint
// resolveBlockCheckpoint resolves (the anchor buildTextToImageInput uses), NOT
// the page body model — for a non-Checkpoint page body those differ.
//
// Returns the per-LoRA gate bags so the caller can pass checkpoint + every LoRA
// through the entitlement gate in ONE call, AND the resolved `modelVersionId →
// ModelType` map. The map is not a second lookup: it is the `model.type` this
// function has already read off each version, handed to `buildTextToImageInput`
// so the graph input satisfies the resources node's OUTPUT schema
// (`resourceSchema` requires `model:{type}` — issue #4159). Throws BAD_REQUEST
// (non-LoRA / not platform-compatible incl. unknown baseModel), NOT_FOUND
// (missing/unpublished version) — all BEFORE any cost/spend.
async function resolvePageLoraGates(opts: {
  additionalResources: { modelVersionId: number; strength: number }[] | undefined;
  checkpointBaseModel: string;
}): Promise<{
  gates: ReturnType<typeof buildGateVersion>[];
  resourceTypes: ReadonlyMap<number, string>;
}> {
  const { additionalResources, checkpointBaseModel } = opts;
  const resourceTypes = new Map<number, string>();
  if (!additionalResources?.length) return { gates: [], resourceTypes };
  // FAIL-CLOSED on the 'Other' ecosystem group. getResourceGenerationSupport's
  // null check does NOT catch the platform's recognized 'Other' baseModel
  // record (it resolves to a real ECO.Other ecosystem and short-circuits to
  // 'full' same-ecosystem), so a ('Other', 'Other') pair would fail OPEN. If
  // the resolved CHECKPOINT baseModel is in the 'Other' group we can't
  // establish compatibility for ANY LoRA — reject up front, before/independent
  // of the support call. getBaseModelSetType maps BOTH unknown strings and the
  // literal-'Other' record to 'Other', closing both holes.
  if (getBaseModelSetType(checkpointBaseModel) === 'Other') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'a selected LoRA is not compatible with the checkpoint base model',
    });
  }
  const gates: ReturnType<typeof buildGateVersion>[] = [];
  for (const r of additionalResources) {
    const lora = await resolvePageResourceContext(r.modelVersionId);
    // LoRA-only v1. A non-LoRA additional resource (Checkpoint, VAE, embedding,
    // etc.) is rejected at the boundary rather than silently passed downstream.
    if (!isPageLoraResource(lora.modelType)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'additional resources must be LoRA models',
      });
    }
    // Platform generation-compatibility check (correctness boundary; the belt
    // filters by type, not compatibility, so it would PASS an incompatible LoRA
    // and bill for it). `null` = NOT generatable against this checkpoint per the
    // platform's own model — including when EITHER baseModel is unrecognized
    // (fail-closed on unknown). A non-null SupportLevel ('full'|'partial') means
    // the platform permits it, which now allows same-ecosystem AND platform-
    // defined cross-ecosystem LoRAs (e.g. a Pony LoRA on an SDXL checkpoint).
    // FAIL-CLOSED on the 'Other' ecosystem group for the LoRA side too — same
    // reasoning as the checkpoint guard above: the support call would return
    // 'full' for a literal-'Other' LoRA against an 'Other' checkpoint, so reject
    // an 'Other'-group LoRA before/independent of the support call.
    if (getBaseModelSetType(lora.baseModel) === 'Other') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'a selected LoRA is not compatible with the checkpoint base model',
      });
    }
    const support = getResourceGenerationSupport(
      checkpointBaseModel,
      lora.baseModel,
      lora.modelType as ModelType
    );
    if (support === null) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'a selected LoRA is not compatible with the checkpoint base model',
      });
    }
    gates.push(buildGateVersion(lora.gate));
    // ORDERING, not a guard — do not read this as one. Every reject above
    // THROWS, so the builder never runs on a refused resource whatever order
    // this line sits in (moving it above the rejects survives the suite). It is
    // placed here because that is where the value is unambiguously final.
    resourceTypes.set(lora.modelVersionId, lora.modelType);
  }
  return { gates, resourceTypes };
}

// ---- Cumulative Buzz-spend cap (audit A7 / design-gaps H1) -----------------
//
// `claims.buzzBudget` is a PER-CALL ceiling only. Without an aggregate cap, a
// block holding a valid token (15-min lifetime, freely re-minted) can issue
// unlimited sequential `submitWorkflow` calls each ≤ budget and drain the
// viewer's entire Buzz balance. This adds a per-(USER, UTC-day) cumulative
// ceiling enforced server-side in submitWorkflow, backed by a Redis counter
// that self-expires at the end of its window.
//
// PER-USER aggregate (NOT per-(user, app_block)): the key intentionally omits
// appBlockId so EVERY block a user has installed spends against ONE shared
// daily ceiling. A per-block key let a publisher multiply the effective cap by
// spinning up N blocks (N × 50,000/day). One key per user closes that.
//
// Enforcement is an atomic RESERVE-AND-REFUND rather than read→check→record:
//   - reserveBlockBuzzSpend INCRBYs the cost FIRST and returns the new running
//     total. INCRBY is atomic, so two concurrent submits can't both read a
//     stale total and both pass — the TOCTOU in the old read+record shape.
//   - if the reservation pushes the total over the cap we REFUND (DECRBY) and
//     reject; otherwise the reservation stands as the spend record (no separate
//     fire-and-forget incr that could silently drop and under-count).
//   - on a throw anywhere between reserve and a resolved submitWorkflow we
//     refund, matching the old semantics (which only recorded after a resolved
//     submit). A resolved submit KEEPS the reservation regardless of snapshot
//     status (the old code recorded after submitWorkflow resolved, including a
//     returned `failed` snapshot).
// A failed refund slightly OVER-counts (the reservation lingers), which makes
// the cap STRICTER, not looser — the safe direction for an abuse cap. A Redis
// error on the reserve throws and fails the submit CLOSED, identical to the old
// read path's fail-closed posture.
//
// The aggregate ceiling is a fixed PLATFORM default and stays one. The W5 consent
// layer (app_user_scope_grants) has since landed, and its per-(user, app) budget
// does NOT override this — it is a SECOND, strictly-narrower reservation on top of
// it (see `reserveBlockBuzzSpendForClaims`). The earlier plan to have consent
// REPLACE the platform ceiling would have let a user consent their way OUT of the
// abuse cap, so the two stack instead and the tighter one binds.
//
// The value itself now lives in `~/shared/constants/block-scope.constants` because
// three places must agree on it: this enforcement, the zod bound on a user-set
// consent budget, and the consent dialog that shows the user the ceiling.
// 25h TTL: comfortably covers a UTC-day window plus clock skew; the key is
// re-derived per day so a stale counter never bleeds into the next window.
const BLOCK_BUZZ_CAP_TTL_SECONDS = 25 * 60 * 60;

/**
 * THE ONE reserve primitive behind every cumulative Buzz counter in this router
 * (per-user daily, run-for-real session, consent budget). Atomic INCRBY, then arm
 * the window's TTL on the (effectively) first write, with a `ttl < 0` re-arm for a
 * key that somehow lost it.
 *
 * 🔴 IT SELF-UNWINDS ITS OWN INCRBY, AND THAT IS THE REASON IT IS ONE FUNCTION.
 * Everything after the INCRBY is a SEPARATE Redis round-trip that can throw on its
 * own, and by then `cost` is already ON the counter. The caller cannot clean that up
 * — it never learns the key, because the throw happens before the return — so the
 * reservation would leak for the rest of the window with nothing left holding a
 * reference to it. Worse on the FIRST write of a window: the call that throws is the
 * `expire` that would have armed the TTL, so the leaked counter has NO expiry at all
 * until some later submit's `ttl < 0` branch re-arms it and extends the burn another
 * ~25h.
 *
 * MEASURED on this branch (adversarial audit round 1) against the CONSENT leg: with
 * `sysRedis.expire` made to reject for consent keys, the platform counter came back to
 * its pre-attempt value and the consent counter stayed charged 25 for a submit that
 * never happened — the two diverging is precisely what `refundBlockBuzzReservation`
 * exists to prevent. The platform and run-for-real legs
 * had the identical shape, so all three are fixed here rather than at one call site:
 * open-coding this three times is what let the same defect sit in three places.
 *
 * Still fails CLOSED — the error is rethrown after the unwind, so the submit aborts.
 * The unwind is best-effort (`refundBlockBuzzSpend` never throws); a lost unwind
 * over-counts, which only makes the cap STRICTER.
 */
async function reserveCumulativeBuzzKey(
  key: RedisKeyTemplateSys,
  cost: number,
  ttlSeconds: number
): Promise<number> {
  const amount = Math.ceil(cost);
  const total = await sysRedis.incrBy(key, amount);
  try {
    if (total <= amount) {
      await sysRedis.expire(key, ttlSeconds);
    } else {
      const ttl = await sysRedis.ttl(key);
      if (ttl < 0) await sysRedis.expire(key, ttlSeconds);
    }
  } catch (e) {
    await refundBlockBuzzSpend(key, amount);
    throw e;
  }
  return total;
}

/**
 * Atomically reserves `cost` against this user's cumulative UTC-day counter and
 * returns the new running total. INCRBY is atomic, so concurrent submits
 * accumulate correctly with no read→check→record TOCTOU. A Redis error throws and
 * fails the submit CLOSED, identical to the old read path — see
 * `reserveCumulativeBuzzKey` for the TTL arming and the self-unwind.
 */
async function reserveBlockBuzzSpend(
  userId: number,
  cost: number
): Promise<{ total: number; key: ReturnType<typeof buzzCapRedisKey> }> {
  const key = buzzCapRedisKey(userId);
  const total = await reserveCumulativeBuzzKey(key, cost, BLOCK_BUZZ_CAP_TTL_SECONDS);
  // Return the resolved key so the caller refunds against the EXACT same key it
  // reserved — see refundBlockBuzzSpend for why re-deriving is unsafe.
  return { total, key };
}

/**
 * Refunds a previously-reserved `cost` (best-effort DECRBY) against the EXACT
 * key returned by reserveBlockBuzzSpend. Used when the reservation pushed the
 * total over the cap, or when the submit path throws before a resolved
 * submitWorkflow. Best-effort: a failed refund leaves the reservation in place,
 * which OVER-counts and so only makes the cap STRICTER — the safe direction for
 * an abuse cap. Never throws into the caller.
 *
 * Takes the reserved key rather than re-deriving it from userId: the key embeds
 * the UTC-day window, and the throw-path refund runs AFTER the (multi-second)
 * submitWorkflow, so re-deriving could land on the NEXT day's key if the request
 * straddled midnight UTC — decrementing an empty key to a negative, TTL-less
 * value and handing the user a window of extra cap headroom. Pinning the key
 * eliminates that race.
 */
async function refundBlockBuzzSpend(key: string, cost: number): Promise<void> {
  await sysRedis.decrBy(key, Math.ceil(cost)).catch(() => {
    /* best-effort — see note above; a lost refund over-counts (stricter cap) */
  });
}

// ---- MOD REVIEW SANDBOX "run for real" AGGREGATE Buzz cap (#2831) ----------
//
// When a moderator opts IN (consent-gated) to run an UNAPPROVED review app FOR
// REAL against their OWN account, the token's per-call `buzzBudget` bounds ONE
// submit — but a hostile app can loop many ≤budget submits (the exact hole the
// per-user daily cap comment above describes). This is the run-for-real analog:
// a per-(mod, publishRequestId) CUMULATIVE ceiling (REVIEW_RUN_FOR_REAL_BUZZ_CAP),
// swapped IN PLACE OF the ordinary per-user daily cap for a run-for-real token so
// there is still exactly ONE reserve/refund path per submit (the whole refund
// choreography below keys off the returned `key`, so it works unchanged).
//
// The key binds to (mod, publishRequestId) — NOT the token jti — so re-minting /
// re-confirming the consent CANNOT reset the ceiling within the window. Window =
// the key's 25h TTL (re-armed on first write): the ceiling is cumulative per
// (mod, publishRequestId) over a rolling ~25h, NOT reset per submit or per mint.
// It is STRICTLY TIGHTER than every tier's per-user daily cap (`resolveUserAppCaps`), so it binds;
// the mod's OWN non-review block usage still counts against the daily key separately.
const REVIEW_RUN_FOR_REAL_BUZZ_CAP_TTL_SECONDS = 25 * 60 * 60;

function reviewRunForRealBuzzCapKey(
  userId: number,
  publishRequestId: string
): `${typeof REDIS_SYS_KEYS.BLOCKS.REVIEW_RUN_FOR_REAL_BUZZ_CAP}:${string}` {
  return `${REDIS_SYS_KEYS.BLOCKS.REVIEW_RUN_FOR_REAL_BUZZ_CAP}:${userId}:${publishRequestId}`;
}

/**
 * Atomically reserves `cost` against the (mod, publishRequestId) run-for-real
 * cumulative counter. Same shared `reserveCumulativeBuzzKey` primitive as
 * `reserveBlockBuzzSpend` (atomic INCRBY + first-write-EX + ttl<0 re-arm +
 * self-unwind); fails CLOSED on a Redis error (throws).
 */
async function reserveReviewRunForRealBuzzSpend(
  userId: number,
  publishRequestId: string,
  cost: number
): Promise<{ total: number; key: ReturnType<typeof reviewRunForRealBuzzCapKey> }> {
  const key = reviewRunForRealBuzzCapKey(userId, publishRequestId);
  const total = await reserveCumulativeBuzzKey(key, cost, REVIEW_RUN_FOR_REAL_BUZZ_CAP_TTL_SECONDS);
  return { total, key };
}

// ---- PRIVATE RUN AGGREGATE Buzz cap -----------------------------------------
//
// The private-run analog of the run-for-real ceiling above: when the owner of a
// DELISTED app, or a moderator, runs its deployed bundle privately against their OWN
// account, the token's per-call `buzzBudget` bounds ONE submit but not a loop of
// sub-budget submits. This is the cumulative bound: per-(viewer, appBlockId), swapped
// IN PLACE OF the ordinary per-user daily cap so there is still exactly ONE
// reserve/refund path per submit and the whole existing refund choreography (which
// keys off the returned `key`) works unchanged.
//
// 🔴 KEYED ON (viewer, appBlockId) — NOT (viewer) AND NOT (app). Per-viewer alone
// would let one moderator's ceiling be consumed across every delisted app they touch,
// so reviewing app N would refuse generations on app N+1 for reasons the reviewer
// cannot see. Per-app alone would let two collaborators draw down one another's
// allowance on an app neither of them can publish. The pair is the only shape where
// the number means what the operator would expect it to mean.
//
// 🔴 A DIFFERENT REDIS PREFIX FROM THE REVIEW CEILING, and the reservation ids are not
// even the same KIND: run-for-real reserves against a `pubreq_<ULID>` publish-request
// id, this against a real `apb_<…>` AppBlock id. Sharing a prefix would let a
// moderator's review-sandbox session and their private run of the same app consume one
// another's ceiling.
//
// 🔴 THE CONSENT LEG IS DELIBERATELY SKIPPED, exactly as the run-for-real arm skips it.
// `app_user_scope_grants.buzz_budget_per_day` is the VIEWER'S OWN grant for an app they
// chose to install; a majority of live grant rows now carry a non-null `revoked_at`, so
// requiring a consent budget would make this feature dead for most reviewers for
// reasons entirely unrelated to it — a moderator has no reason to have ever consented
// to an app they are reviewing the takedown of. The platform ceiling below is the
// bound, and it is STRICTLY TIGHTER than every tier's per-user daily cap it replaces.
const PRIVATE_RUN_BUZZ_CAP_TTL_SECONDS = 25 * 60 * 60;

function privateRunBuzzCapKey(
  userId: number,
  appBlockId: string
): `${typeof REDIS_SYS_KEYS.BLOCKS.PRIVATE_RUN_BUZZ_CAP}:${string}` {
  return `${REDIS_SYS_KEYS.BLOCKS.PRIVATE_RUN_BUZZ_CAP}:${userId}:${appBlockId}`;
}

/** One ceiling per moderator acting as staff accounts, across every account and app. */
function staffActAsCapKey(
  moderatorId: number
): `${typeof REDIS_SYS_KEYS.BLOCKS.PRIVATE_RUN_BUZZ_CAP}:mod:${number}` {
  return `${REDIS_SYS_KEYS.BLOCKS.PRIVATE_RUN_BUZZ_CAP}:mod:${moderatorId}`;
}

/** The daily budget a moderator granted an app while acting as `userId`. */
function staffActAsBudgetKey(
  moderatorId: number,
  userId: number,
  appBlockId: string
): `${typeof REDIS_SYS_KEYS.BLOCKS.PRIVATE_RUN_BUZZ_CAP}:mod:${number}:${number}:${string}` {
  return `${REDIS_SYS_KEYS.BLOCKS.PRIVATE_RUN_BUZZ_CAP}:mod:${moderatorId}:${userId}:${appBlockId}`;
}

const STAFF_ACT_AS_SPEND_REFUSED = 'staff_act_as_cap: this session cannot spend on this app';

// The app token learns only that it was refused; which gate fired goes to the server log.
function refuseStaffActAsSpend(gate: string, claims: BlockTokenClaims): never {
  logToAxiom({
    name: 'staff-act-as-spend-refused',
    type: 'warning',
    payload: {
      gate,
      impersonatedBy: claims.impersonatedBy,
      sub: claims.sub,
      appBlockId: claims.appBlockId,
    },
  });
  throw new TRPCError({ code: 'FORBIDDEN', message: STAFF_ACT_AS_SPEND_REFUSED });
}

/**
 * An impersonated token's write or spend, re-checked at use: a staff act-as token, its pair still
 * allowlisted, the brake still on, and the app still the account's. The signed scope alone would
 * outlive a revoke by the token's lifetime.
 */
async function assertStaffActAsStillAdmitted(
  claims: BlockTokenClaims,
  userId: number
): Promise<{ impersonatedBy: number; impExp: number; impId: string } | null> {
  const { impersonatedBy: moderatorId, impExp, impId } = claims;
  if (moderatorId === undefined) return null;
  if (claims.staffActAs !== true || impExp === undefined || impId === undefined) {
    refuseStaffActAsSpend('not a staff act-as token', claims);
  }
  const { isImpersonationBrakeOn, isStaffActAsPair, isStaffOwnedApp } = await import(
    '~/server/services/blocks/staff-act-as.service'
  );
  if (!isStaffActAsPair(moderatorId, userId)) refuseStaffActAsSpend('pair', claims);
  if (!(await isImpersonationBrakeOn(moderatorId))) refuseStaffActAsSpend('brake', claims);
  if (!(await isStaffOwnedApp(claims.appBlockId, userId))) refuseStaffActAsSpend('owner', claims);
  return { impersonatedBy: moderatorId, impExp, impId };
}

/**
 * Charges an overage the orchestrator already billed to the moderator's ceiling and the grant's
 * budget. No admission check, refund or deny: the money is spent, so a counter pushed over its
 * cap binds on the next submit instead.
 */
async function chargeStaffActAsOverage(
  claims: BlockTokenClaims,
  userId: number,
  cost: number
): Promise<BlockBuzzReservation> {
  const moderatorId = claims.impersonatedBy;
  if (moderatorId === undefined) refuseStaffActAsSpend('not a staff act-as token', claims);
  const capKey = staffActAsCapKey(moderatorId);
  const budgetKey = staffActAsBudgetKey(moderatorId, userId, claims.appBlockId);
  const [cap, budget] = await Promise.allSettled([
    reserveCumulativeBuzzKey(capKey, cost, PRIVATE_RUN_BUZZ_CAP_TTL_SECONDS),
    reserveCumulativeBuzzKey(budgetKey, cost, PRIVATE_RUN_BUZZ_CAP_TTL_SECONDS),
  ]);
  if (cap.status === 'rejected') throw cap.reason;
  if (budget.status === 'rejected') throw budget.reason;
  return { total: cap.value, key: capKey, cap: PRIVATE_RUN_BUZZ_CAP, consent: null };
}

/**
 * Reserves on the moderator's ceiling and the grant's daily budget. A refusal unwinds both and
 * never marks the account's consent-limit state.
 */
async function reserveStaffActAsLegs(
  claims: BlockTokenClaims,
  userId: number,
  cost: number,
  mode: SpendLegMode
): Promise<BlockBuzzReservation> {
  if (mode === 'correction') return chargeStaffActAsOverage(claims, userId, cost);
  const staff = await assertStaffActAsStillAdmitted(claims, userId);
  if (!staff) refuseStaffActAsSpend('not a staff act-as token', claims);
  const moderatorId = staff.impersonatedBy;
  const { readStaffActAsGrant } = await import('~/server/services/blocks/staff-act-as.service');
  const grant = await readStaffActAsGrant({ ...staff, userId }, claims.appBlockId);
  if (!grant || !grant.scopes.includes('ai:write:budgeted')) {
    refuseStaffActAsSpend('grant', claims);
  }

  const capKey = staffActAsCapKey(moderatorId);
  const budgetKey = staffActAsBudgetKey(moderatorId, userId, claims.appBlockId);
  const total = await reserveCumulativeBuzzKey(capKey, cost, PRIVATE_RUN_BUZZ_CAP_TTL_SECONDS);
  let budgetTotal: number;
  try {
    budgetTotal = await reserveCumulativeBuzzKey(budgetKey, cost, PRIVATE_RUN_BUZZ_CAP_TTL_SECONDS);
  } catch (e) {
    await refundBlockBuzzSpend(capKey, cost);
    throw e;
  }
  if (total > PRIVATE_RUN_BUZZ_CAP || budgetTotal > grant.budget) {
    await refundBlockBuzzSpend(capKey, cost);
    await refundBlockBuzzSpend(budgetKey, cost);
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        total > PRIVATE_RUN_BUZZ_CAP
          ? `staff_act_as_cap: the ${PRIVATE_RUN_BUZZ_CAP} Buzz ceiling for acting as staff accounts is reached`
          : `staff_act_as_cap: the ${grant.budget} Buzz daily budget granted to this app is reached`,
    });
  }
  return {
    total,
    key: capKey,
    cap: PRIVATE_RUN_BUZZ_CAP,
    consent: {
      total: budgetTotal,
      key: budgetKey,
      cap: grant.budget,
      userId,
      appBlockId: claims.appBlockId,
    },
  };
}

/**
 * Atomically reserves `cost` against the (viewer, appBlockId) private-run cumulative
 * counter. Same shared `reserveCumulativeBuzzKey` primitive as every sibling cap
 * (atomic INCRBY + first-write-EX + ttl<0 re-arm + self-unwind); fails CLOSED on a
 * Redis error (throws).
 */
async function reservePrivateRunBuzzSpend(
  userId: number,
  appBlockId: string,
  cost: number
): Promise<{ total: number; key: ReturnType<typeof privateRunBuzzCapKey> }> {
  const key = privateRunBuzzCapKey(userId, appBlockId);
  const total = await reserveCumulativeBuzzKey(key, cost, PRIVATE_RUN_BUZZ_CAP_TTL_SECONDS);
  return { total, key };
}

// ---- CONSENT BUDGET — the per-(USER, APP BLOCK, UTC-day) ceiling the VIEWER set
//      for THIS app at consent time (`app_user_scope_grants.buzz_budget_per_day`).
//
// The two caps above are PLATFORM caps: the daily cap (`resolveUserAppCaps`) bounds one user
// across ALL their apps (deliberately no appBlockId in the key), and the G8
// per-app cap bounds one app across ALL users. Neither can express "I am happy for
// THIS app to spend 500 of my Buzz a day and no more" — which is the thing a user
// actually consents to. This is that third axis, and it is the ONLY one of the
// three the user chooses.
//
// BOTH CAPS APPLY; THE TIGHTER ONE BINDS. The consent budget does not replace the
// platform ceiling — it is bounded ABOVE by it (see BLOCK_CONSENT_BUDGET_MAX_PER_DAY),
// so it can only ever narrow.
//
// A NULL budget writes NO key and takes NO reservation: behaviour is byte-identical
// to before this existed, which is what makes shipping it without a backfill safe.
const CONSENT_BUDGET_TTL_SECONDS = 25 * 60 * 60;

/**
 * Atomically reserves `cost` against the (user, app, UTC-day) consent-budget
 * counter. Same shared `reserveCumulativeBuzzKey` primitive as
 * `reserveBlockBuzzSpend` (atomic INCRBY + first-write-EX + ttl<0 re-arm +
 * self-unwind); fails CLOSED on a Redis error (throws).
 *
 * The self-unwind matters MOST here: this is the SECOND leg, so a throw after its
 * INCRBY is caught by the caller, which refunds the PLATFORM key and rethrows. The
 * caller has no handle on this key — it is created inside this function — so without
 * the unwind the consent counter alone stays charged for a submit that never
 * happened.
 */
async function reserveConsentBudgetSpend(
  userId: number,
  appBlockId: string,
  cost: number
): Promise<{ total: number; key: ReturnType<typeof consentBudgetRedisKey> }> {
  const key = consentBudgetRedisKey(userId, appBlockId);
  const total = await reserveCumulativeBuzzKey(key, cost, CONSENT_BUDGET_TTL_SECONDS);
  return { total, key };
}

/**
 * The reservation a spend path holds. `key`/`total`/`cap` are the PLATFORM
 * cumulative reservation (daily per-user, or the run-for-real session ceiling) —
 * unchanged names so every existing destructure still reads the same thing.
 * `consent` is the SECOND reservation, present only when the viewer set a budget
 * for this app; `null` means no consent budget applies and nothing extra was
 * written.
 */
type BlockBuzzReservation = {
  total: number;
  key: string;
  cap: number;
  consent: { total: number; key: string; cap: number; userId: number; appBlockId: string } | null;
  /** A recipe runner's attempt in the ledger; `state` is where this submit last moved it. */
  runner?: RunnerLeg;
  /** A delegate agent's attempt in its ledger, still `reserved` until the submit resolves. */
  delegate?: { attemptId: string };
};
type RunnerLeg = {
  attemptId: string;
  state: Extract<RunnerAttemptState, 'reserved' | 'submitting'>;
};

/**
 * Picks the correct cumulative Buzz reservation(s) for a submit given its verified
 * token claims.
 *
 * PLATFORM leg (unchanged): a RUN-FOR-REAL token (signed `reviewRunForReal:true`)
 * reserves against the tight per-(mod, publishRequestId) cumulative ceiling
 * (rolling ~25h window); every other token keeps the ordinary per-user daily cap.
 * Returns the reserved `key` (all refund sites key off it) plus the `cap` to
 * compare the running `total` against. The run-for-real reservation id is the
 * token's `appBlockId` claim (the `pubreq_<ULID>` request id the mint stamps).
 *
 * CONSENT leg (new): when the grant row for (userId, `claims.appBlockId`) carries a
 * non-null `buzzBudgetPerDay`, ALSO reserve `cost` against a per-(user, app,
 * UTC-day) counter capped at that value.
 *
 * 🔴 TWO SKIPS, EACH FOR ITS OWN REASON — they are not one condition wearing two
 * hats:
 *   - `claims.dev === true` — a dev/live-harness token is SELF-BOUND (only the
 *     owner can spend, and only their own Buzz) and carries an appBlockId that is
 *     frequently SYNTHETIC (`ephemeral-…`, `page_local_…`, `pubreq_…`) and joins to
 *     no grant row at all. It is the same exclusion `reserveAppSpend` already
 *     takes, for the same reason: an author iterating locally is not the audience a
 *     consent budget exists to protect, and there is no consent to read.
 *   - `claims.reviewRunForReal === true` — that arm deliberately SWAPS IN its own,
 *     strictly tighter ceiling in place of the daily cap, and its `appBlockId` is a
 *     `pubreq_<ULID>` publish-request id, not an AppBlock id. Layering a consent
 *     budget on top would be reading a grant for an app that is not yet approved.
 *
 * REVOKED CONSENT REFUSES — it does NOT fall through to the platform ceiling.
 *
 * 🔴 THIS USED TO BE THE INVERSION, AND IT WAS THE EXACT OPPOSITE OF WHAT A REVOKE
 * SHOULD DO. The consent leg read `getConsentBuzzBudget`, which returns `null` for a
 * revoked grant just as it does for "no budget set", and the next line was
 * `if (budget == null) return { ...platform, consent: null }`. So a viewer who revoked
 * spend consent had their OWN per-app ceiling REMOVED — the app carried on under the
 * platform's 50,000/day alone for the rest of an already-minted token's life. The
 * ordering was: the revoke dropped the user's ceiling BEFORE it dropped the scope.
 * `resolveConsentSpendPosture` exists so the two states are distinguishable, and this
 * function now throws on `revoked`. Do not "simplify" it back to reading a nullable
 * number — the null is what could not say "revoked".
 *
 * FAIL-CLOSED, IN EVERY DIRECTION THAT MATTERS. A Redis error on the consent leg
 * refunds the platform leg and rethrows, so a failed reservation never leaves the
 * user's daily allowance burned. A DB error reading the budget likewise throws
 * rather than being treated as "no budget": absent means unbounded within the per-user daily cap, so
 * swallowing the error would silently widen the ceiling the user consented to. And a
 * REVOKED grant refuses — with the same refund.
 */
async function reserveBlockBuzzSpendForClaims(
  claims: BlockTokenClaims,
  userId: number,
  cost: number,
  runner?: RunnerSubmit,
  /** A delegate submit's orchestrator external id: a same-key retry replaces its `unknown` attempt. */
  delegateExternalId?: string
): Promise<BlockBuzzReservation> {
  if (claims.mintOrigin === 'delegate') {
    const leg = await reserveDelegateLeg(claims, userId, cost, delegateExternalId);
    try {
      return { ...(await reservePlatformAndConsentLegs(claims, userId, cost)), delegate: leg };
    } catch (e) {
      await moveDelegateLeg(leg, 'refunded');
      throw e;
    }
  }
  if (claims.mintOrigin !== 'runner') return reservePlatformAndConsentLegs(claims, userId, cost);
  if (!runner) refuseRunnerSubmit(claims.runId, 'kind');
  const leg = await reserveRunnerLeg(claims, userId, cost, runner);
  try {
    return { ...(await reservePlatformAndConsentLegs(claims, userId, cost)), runner: leg };
  } catch (e) {
    await refundRunnerLeg(leg);
    throw e;
  }
}

/**
 * A runner submit answers with its attempt's ledger state: `runner.state` is authoritative, the
 * snapshot only informational. A throw before any attempt exists is rethrown. A retry after
 * `refunded` needs a freshly minted token.
 */
async function withRunnerAttempt<T extends object>(runner: RunnerSubmit, submit: () => Promise<T>) {
  const attempt = async () => {
    if (!runner.attemptId) return null;
    const state = await ledgerDb()
      .then((db) => readRunnerAttemptState(db, runner.attemptId!))
      .catch(() => null);
    return { attemptId: runner.attemptId, state };
  };
  try {
    const result = await submit();
    return { ...result, runner: await attempt() };
  } catch (e) {
    if (!runner.attemptId) throw e;
    // A reason code only: the detail goes to the log, never to the caller.
    logToAxiom({
      name: 'runner-submit',
      type: 'error',
      payload: { outcome: 'failed', runId: runner.runId, attemptId: runner.attemptId },
      error: safeError(e),
    });
    return {
      snapshot: { workflowId: 'failed', status: 'failed' as const, error: runnerFailureCode(e) },
      runner: await attempt(),
    };
  }
}

function runnerFailureCode(e: unknown): string {
  return e instanceof TRPCError && e.code === 'BAD_REQUEST'
    ? 'validation failed: the orchestrator refused the workflow'
    : 'runner submit temporarily unavailable';
}

/** The primary: the ledger is read and written there only. */
async function ledgerDb() {
  return (await import('~/server/db/kyselyDb')).kyselyWrite;
}

function logRunnerLedgerError(step: string, attemptId: string, error: unknown) {
  logToAxiom({
    name: 'runner-ledger',
    type: 'error',
    payload: { step, attemptId },
    error: safeError(error),
  });
}

/**
 * Move the attempt from where this submit left it to `refunded`. True only when this call moved
 * it; never throws (a failed move leaves the attempt counting against the cap, the safe side).
 */
async function refundRunnerLeg(leg: RunnerLeg): Promise<boolean> {
  try {
    return await transitionRunnerAttempt(await ledgerDb(), leg.attemptId, leg.state, 'refunded');
  } catch (error) {
    logRunnerLedgerError('refund', leg.attemptId, error);
    return false;
  }
}

/**
 * Reserve the delegate agent's spend in its ledger, the authority for the user's offline cap on
 * that client, under the consent row lock so parallel submits sum. Refuses FORBIDDEN with a reason
 * code; a database error throws SERVICE_UNAVAILABLE.
 */
async function reserveDelegateLeg(
  claims: BlockTokenClaims,
  userId: number,
  cost: number,
  externalId: string | undefined
): Promise<{ attemptId: string }> {
  const clientId = claims.delegateClientId;
  if (!clientId) throw new TRPCError({ code: 'FORBIDDEN', message: 'delegate submit refused' });
  let result: Awaited<ReturnType<typeof reserveDelegateAttempt>>;
  try {
    result = await reserveDelegateAttempt(await ledgerDb(), {
      userId,
      clientId,
      appBlockId: claims.appBlockId,
      amount: Math.ceil(cost),
      now: new Date(),
      externalId,
    });
  } catch (error) {
    logToAxiom({
      name: 'block-delegate-ledger',
      type: 'error',
      payload: { step: 'reserve', clientId },
      error: safeError(error),
    });
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'delegate ledger unavailable' });
  }
  if (!result.ok) {
    logToAxiom({
      name: 'block-delegate-request',
      type: 'info',
      payload: {
        outcome: 'refused',
        reason: result.refusal,
        clientId,
        appBlockId: claims.appBlockId,
        jti: claims.jti,
      },
    });
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `delegate submit refused: ${result.refusal}`,
    });
  }
  return { attemptId: result.attemptId };
}

/**
 * Move a still-`reserved` delegate attempt. True only when this call moved it; never throws (a
 * failed move leaves the attempt counting against the cap, the safe side, and the reconciler
 * alarms on it).
 */
async function moveDelegateLeg(
  leg: { attemptId: string },
  to: 'refunded' | 'unknown' | 'submitted',
  patch: { workflowId?: string; externalId?: string } = {}
): Promise<boolean> {
  try {
    return await transitionDelegateAttempt(await ledgerDb(), leg.attemptId, 'reserved', to, patch);
  } catch (error) {
    logToAxiom({
      name: 'block-delegate-ledger',
      type: 'error',
      payload: { step: to, attemptId: leg.attemptId },
      error: safeError(error),
    });
    return false;
  }
}

/**
 * A delegate submit makes one orchestrator attempt: the ledger counts the one workflow a call
 * returns, and a retried 5xx could create a second it never sees. The agent's own keyed retry
 * reserves again in full.
 */
function delegateSubmitAttempts(reservation: BlockBuzzReservation): { maxAttempts?: number } {
  return reservation.delegate ? { maxAttempts: 1 } : {};
}

/** After a resolved submit: the delegate attempt names its workflow, for the reconciler. */
async function markDelegateSubmitted(
  reservation: BlockBuzzReservation,
  workflowId: string | null | undefined,
  externalId: string
): Promise<void> {
  // No id: the attempt stays `reserved`, still counted, and the reconciler alarms on it.
  if (!reservation.delegate || !workflowId) return;
  const { attemptId } = reservation.delegate;
  if (!(await moveDelegateLeg(reservation.delegate, 'submitted', { workflowId, externalId })))
    return;
  try {
    await alarmDuplicateDelegateWorkflow(await ledgerDb(), { attemptId, workflowId });
  } catch (error) {
    logToAxiom({
      name: 'block-delegate-ledger',
      type: 'error',
      payload: { step: 'duplicate_check', attemptId },
      error: safeError(error),
    });
  }
}

type DelegateRefundOutcome = { outcome: 'ambiguous'; externalId: string };

/**
 * A delegate agent submits only what an app's own page flow submits without a viewer's click:
 * text-to-image and an unconfirmed step. A confirmed quote, a training run, a custom Comfy graph or
 * a multi-step workflow is refused before anything is priced or reserved. The idempotency key is
 * required, so a retried submit collapses onto its workflow instead of charging again.
 */
function assertDelegateSubmitAllowed(body: BlockWorkflowBody, idempotencyKey: string | undefined) {
  const allowed =
    body.kind === 'textToImage' ||
    (body.kind === 'step' && !(isPassThroughStepBody(body) && body.quoteId !== undefined));
  if (!allowed) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `delegate submit refused: kind ${body.kind} is not available to an agent`,
    });
  }
  if (!idempotencyKey) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'delegate submit refused: idempotencyKey is required',
    });
  }
}

/**
 * How a failed submit leaves the delegate attempt: a throw after the orchestrator call started that
 * is not a definite refusal may have created a workflow, so the attempt stays counted (`unknown`).
 * A 408 is a timeout, not a refusal, so it stays counted too.
 */
function delegateSubmitOutcome(
  e: unknown,
  sent: boolean,
  externalId: string
): DelegateRefundOutcome | undefined {
  const definite =
    isDefiniteOrchestratorSubmitRefusal(e) && getOrchestratorSubmitFailure(e)?.status !== 408;
  return sent && !definite ? { outcome: 'ambiguous', externalId } : undefined;
}

/**
 * Reserve the run's attempt in the ledger, the budget authority for runner spend: the offline cap,
 * the authorization's per-run and per-period limits and one live attempt per run, all under the
 * consent row lock. Refuses FORBIDDEN; a database error throws SERVICE_UNAVAILABLE.
 */
async function reserveRunnerLeg(
  claims: BlockTokenClaims,
  userId: number,
  cost: number,
  runner: RunnerSubmit
): Promise<RunnerLeg> {
  let result: Awaited<ReturnType<typeof reserveRunnerAttempt>>;
  try {
    result = await reserveRunnerAttempt(await ledgerDb(), {
      userId,
      clientId: runner.clientId,
      authorizationId: runner.authorizationId,
      runKey: runner.runKey,
      runId: runner.runId,
      appBlockId: claims.appBlockId,
      amount: Math.ceil(cost),
      externalId: composeBlockExternalId(claims.appBlockId, runner.runId),
      now: new Date(),
    });
  } catch (error) {
    logRunnerLedgerError('reserve', runner.runId, error);
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'runner ledger unavailable' });
  }
  if (!result.ok) refuseRunnerSubmit(runner.runId, result.refusal);
  runner.attemptId = result.attemptId;
  return { attemptId: result.attemptId, state: 'reserved' };
}

/** `correction` charges an overage already billed: the staff arm then skips its deny and refund. */
type SpendLegMode = 'reserve' | 'correction';

async function reservePlatformAndConsentLegs(
  claims: BlockTokenClaims,
  userId: number,
  cost: number,
  mode: SpendLegMode = 'reserve'
): Promise<BlockBuzzReservation> {
  // Must stay first: an impersonated token must never reach the account's own caps.
  if (claims.impersonatedBy !== undefined) {
    return reserveStaffActAsLegs(claims, userId, cost, mode);
  }
  if (claims.reviewRunForReal === true) {
    const { total, key } = await reserveReviewRunForRealBuzzSpend(userId, claims.appBlockId, cost);
    return { total, key, cap: REVIEW_RUN_FOR_REAL_BUZZ_CAP, consent: null };
  }
  // PRIVATE RUN — the THIRD arm, and the one that CANNOT rely on the `dev` skip below.
  //
  // 🔴 A PRIVATE-RUN TOKEN NEVER CARRIES `dev: true` (the signer throws on the pair and
  // the verifier rejects it), precisely so that it does NOT take the `claims.dev` early
  // return further down — which skips the per-app velocity reservation and would leave a
  // taken-down app's private surface uncapped per app. So this arm exists to give it a
  // ceiling of its own rather than letting it fall through to the ordinary per-user
  // daily cap, which is 20× looser and shared with the viewer's legitimate app usage.
  //
  // Placed after `reviewRunForReal` and before the default: the two are mutually
  // exclusive in practice (a review token is `dev`, which a private-run token cannot
  // be), and the order is stated rather than relied on so a future third marker does
  // not silently land between them.
  //
  // 🔴 IT MUST STAY *ABOVE* THE `claims.dev` EARLY RETURN, AND THAT ORDERING IS THE
  // GUARD. Below it, a token that somehow carried both markers would take the `dev`
  // skip and get NO cumulative ceiling at all. The pair is refused at the signer and
  // again at the verifier, so this is the third layer — and the cheapest, because it is
  // just a line number. `no-unthreaded-private-run-claim` asserts this order.
  //
  // ⚠️ THE RESIDUAL, STATED RATHER THAN DISCOVERED LATER: replacing the daily cap means
  // a private run no longer counts against the viewer's daily platform key, so ONE
  // viewer's spend summed across MANY delisted apps is bounded by
  // (spend-capable delisted apps × PRIVATE_RUN_BUZZ_CAP) rather than by the per-user daily cap.
  //
  // 🔴 NO FIGURE IS QUOTED FOR THAT PRODUCT, AND THAT IS DELIBERATE TWICE OVER. It is a
  // count of a population MODERATORS MOVE — every delist, relist and approval changes it
  // — so a number written here is a snapshot that reads as a bound, which is the exact
  // shape of stale claim this subsystem keeps being bitten by. And this repo is public: an
  // inventory count of which taken-down apps can still spend is not something to publish
  // for the sake of a comment. DERIVE IT instead, at the moment you need it: the apps
  // whose `status` is not `approved` and whose `approvedScopes` survive
  // `clampPrivateRunScopes` with the spend scope intact, times PRIVATE_RUN_BUZZ_CAP.
  //
  // It was measured once, before this landed, and came out BELOW the ceiling it replaces
  // — which is why the trade is accepted rather than merely noted. The durable half of
  // the argument does not depend on that measurement at all: the per-APP dimension is
  // separately bounded by the G8 velocity cap (`reserveAppSpend`), which a private-run
  // token does NOT skip precisely because it is never `dev`. Re-derive before widening
  // the flag past `false`.
  //
  // Consent leg skipped — see the note on `reservePrivateRunBuzzSpend`.
  if (claims.privateRun === true) {
    const { total, key } = await reservePrivateRunBuzzSpend(userId, claims.appBlockId, cost);
    return { total, key, cap: PRIVATE_RUN_BUZZ_CAP, consent: null };
  }
  // The per-user daily cap is the viewer's plan cap from `resolveUserAppCaps` — THE source the
  // account Limits section reads too, so the cap shown is the cap enforced. It never throws (a
  // failed read serves the strictest tier's cap), and it is read before the reservation so a
  // read cannot strand one.
  const { buzzPerDay } = await resolveUserAppCaps(userId);
  const { total, key } = await reserveBlockBuzzSpend(userId, cost);
  const platform = { total, key, cap: buzzPerDay };
  // Every spend caller refuses exactly when `total > cap` on this leg (and refunds), so this is
  // the one place that sees every daily-cap refusal: record it for the paused notice. The
  // post-paid overage correction has no deny path, but a total over the cap there means the
  // NEXT spend is refused, so marking is right for it too.
  // A check that passes clears it: "paused" means the LAST daily-cap check refused. Not awaited:
  // it is off the spend's critical path, and the helper never throws.
  if (total > buzzPerDay) await markDailyCapRefused(userId, buzzPerDay);
  else void clearDailyCapRefusal(userId);
  if (claims.dev === true) return { ...platform, consent: null };

  // From here any throw must undo the platform reservation just taken — otherwise a
  // failed attempt permanently burns the viewer's daily allowance for a spend that
  // never happened. Same rule the consent-DENY path below obeys, and the REVOKED exit
  // immediately after this read obeys it too: a refusal is a non-committed exit like any
  // other, and it is the one most likely to be repeated by a client that keeps retrying.
  let posture: ConsentSpendPosture;
  try {
    const { resolveConsentSpendPosture } = await import(
      '~/server/services/blocks/scope-grant.service'
    );
    posture = await resolveConsentSpendPosture({ userId, appBlockId: claims.appBlockId });
  } catch (e) {
    await refundBlockBuzzSpend(key, cost);
    throw e;
  }

  if (posture.kind === 'revoked') {
    await refundBlockBuzzSpend(key, cost);
    // FORBIDDEN, not a failed-snapshot return: this is an authorization outcome, not a
    // ceiling being hit. The message names the remedy because the viewer is the one who
    // caused it and re-consenting is entirely in their hands.
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        posture.reason === 'grant_revoked'
          ? 'you have revoked this app’s permissions — re-authorize it to let it spend Buzz on your behalf'
          : 'you have revoked this app’s permission to spend your Buzz — re-authorize it to allow this',
    });
  }

  if (posture.kind === 'no-budget') return { ...platform, consent: null };
  const budget = posture.budget;

  try {
    const consent = await reserveConsentBudgetSpend(userId, claims.appBlockId, cost);
    return {
      ...platform,
      consent: { ...consent, cap: budget, userId, appBlockId: claims.appBlockId },
    };
  } catch (e) {
    await refundBlockBuzzSpend(key, cost);
    throw e;
  }
}

/**
 * Refunds a reservation on EVERY key it holds — the platform cumulative counter
 * and, when present, the consent budget.
 *
 * 🔴 THIS EXISTS SO THE TWO CAN NEVER DIVERGE. Every non-committed exit already had
 * to refund the platform key; adding a second key meant either this helper or a
 * second `refundBlockBuzzSpend(...)` line at each of the ~12 refund sites, and the
 * second shape regenerates the same omission bug at every site (one such site would
 * be enough: a denied attempt that refunds only one of two counters burns the other
 * for the rest of the day). Callers pass the whole reservation, not a key.
 *
 * Best-effort per key, like `refundBlockBuzzSpend`: a lost refund OVER-counts, which
 * makes a cap stricter — the safe direction. Never throws into the caller.
 *
 * False when this call did not move the runner attempt to `refunded` (another writer moved it, or
 * the ledger failed): no Redis leg is refunded then, and the caller refunds no other leg either.
 */
async function refundBlockBuzzReservation(
  reservation: BlockBuzzReservation,
  cost: number,
  delegateOutcome?: DelegateRefundOutcome
): Promise<boolean> {
  if (reservation.runner) {
    // Only the writer that moves the attempt to refunded refunds the Redis legs; a failed move
    // leaves both counting (the safe side).
    if (!(await refundRunnerLeg(reservation.runner))) return false;
  }
  if (reservation.delegate) {
    if (delegateOutcome) {
      // Possibly charged: keeps counting against the offline cap until the reconciler settles it.
      // The Redis legs refund as for any page token.
      await moveDelegateLeg(reservation.delegate, 'unknown', {
        externalId: delegateOutcome.externalId,
      });
    } else if (!(await moveDelegateLeg(reservation.delegate, 'refunded'))) {
      return false;
    }
  }
  await refundBlockBuzzSpend(reservation.key, cost);
  if (reservation.consent) await refundBlockBuzzSpend(reservation.consent.key, cost);
  return true;
}

/** True when the reservation's CONSENT leg exists and its running total is over the
 *  user's chosen budget. Separate from the platform check because the two produce
 *  different messages and the platform one must be evaluated first (see below). */
function consentBudgetExceeded(
  reservation: BlockBuzzReservation
): reservation is BlockBuzzReservation & {
  consent: NonNullable<BlockBuzzReservation['consent']>;
} {
  return (
    !!reservation.consent && consentCapExceeded(reservation.consent.total, reservation.consent.cap)
  );
}

/**
 * Rejection copy for a consent-budget breach. Deliberately NUMBER-BEARING, unlike
 * the per-app aggregate cap's message: that ceiling is a platform secret an app
 * must not learn, while THIS one is the user's own setting — they chose it, they
 * are the one being told, and hiding it would make the rejection unactionable.
 * `costClause` differs per path (a fixed estimate vs a post-paid ceiling). Also marks the
 * refusal so the host may offer the raise dialog (`markConsentLimitRefused`).
 */
function consentBudgetRejection(
  consent: NonNullable<BlockBuzzReservation['consent']>,
  cost: number,
  costClause: string
): string {
  void markConsentLimitRefused(consent.userId, consent.appBlockId, consent.cap);
  return (
    `app Buzz limit reached: ${consent.total - Math.ceil(cost)} already spent today by ` +
    `this app on your behalf, ${costClause}, your limit for this app is ${consent.cap}`
  );
}

const DAILY_LIMIT_READ_RATE_LIMIT = { max: 30, windowSeconds: 60 } as const;

/** Fails closed: a Redis error reads as over the limit, which only keeps the dialog shut. */
/**
 * For the raise dialog's "run without asking" line; `null` on any error. Not flag-gated, like
 * `getMyConfirmWithinLimit`: an opt-in kept through a flag rollback is still the viewer's, and
 * re-arms with the flag, so raising the limit is still told what it means for those jobs.
 */
async function readMyConfirmWithinLimit(
  user: SessionUser,
  appBlockId: string
): Promise<number | null> {
  try {
    const { readConfirmWithinLimit } = await import('~/server/services/blocks/scope-grant.service');
    return await readConfirmWithinLimit(user.id, appBlockId, 'read');
  } catch {
    return null;
  }
}

async function checkDailyLimitReadRateLimit(userId: number): Promise<boolean> {
  const key = `${REDIS_KEYS.BLOCKS.DAILY_LIMIT_READ_RATE}:${userId}` as const;
  try {
    const count = await takeClusterWindowCount(
      'checkDailyLimitReadRateLimit',
      key,
      DAILY_LIMIT_READ_RATE_LIMIT.windowSeconds
    );
    return count <= DAILY_LIMIT_READ_RATE_LIMIT.max;
  } catch {
    return false;
  }
}

// RUN-FOR-REAL mint rate limit — per-mod fixed window. A privileged,
// money-touching opt-in (each accept re-mints a spend-capable token), so bound
// the mint rate to blunt an account-compromise / runaway-client storm. Same
// INCR + first-hit EX (+ ttl<0 self-heal) shape as the other BLOCKS limiters;
// fails CLOSED (returns false) on a Redis error.
const REVIEW_RUN_FOR_REAL_MINT_RATE_LIMIT = { max: 30, windowSeconds: 3600 } as const;

/** Seconds a run-for-real refusal on a store error asks for: the store is down, not the window. */
const REVIEW_RUN_FOR_REAL_STORE_ERROR_RETRY_SECONDS = 60;

async function checkReviewRunForRealMintRateLimit(
  userId: number
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  const key = `${REDIS_SYS_KEYS.BLOCKS.REVIEW_RUN_FOR_REAL_BUZZ_CAP}:mint-rate:${userId}` as const;
  const { max, windowSeconds } = REVIEW_RUN_FOR_REAL_MINT_RATE_LIMIT;
  try {
    const count = await sysRedis.incrBy(key, 1);
    if (count === 1) {
      await sysRedis.expire(key, windowSeconds);
    } else {
      const ttl = await sysRedis.ttl(key);
      if (ttl < 0) await sysRedis.expire(key, windowSeconds);
    }
    if (count <= max) return { allowed: true };
    const ttl = await sysRedis.ttl(key).catch(() => windowSeconds);
    return { allowed: false, retryAfterSeconds: ttl > 0 ? ttl : windowSeconds };
  } catch {
    return { allowed: false, retryAfterSeconds: REVIEW_RUN_FOR_REAL_STORE_ERROR_RETRY_SECONDS };
  }
}

// Free-form slot strings are a cache-busting surface for anon callers. Bound
// to the explicit model-slot set; the canonical source is now the slot registry
// (src/shared/constants/slot-registry.ts) — re-exported under the SAME name so
// the reuse sites below (listForModel/installOnModel/getEffectiveCheckpoint
// inputs) are untouched and the model contract stays byte-identical. The page
// slot is intentionally NOT in this enum: page tokens never flow through the
// model slotContext / install procs.
const KNOWN_SLOT_IDS = SLOT_KNOWN_SLOT_IDS;

// JSON settings get echoed back to every BlockSlot consumer and stamped on the
// JWT issuance side. Cap size to keep both budgets bounded.
//
// H5: cap is in BYTES, not UTF-16 code units. The previous `.length` count
// let a settings blob double its real byte size via 4-byte UTF-8 sequences
// (emoji, certain CJK ranges). Buffer.byteLength is the right unit.
const settingsSchema = z.record(z.string(), z.unknown()).refine(blockSettingsWithinCap, {
  message: 'settings exceeds 4KB',
});

/**
 * Asserts that the current user owns the model or is a moderator. Throws
 * UNAUTHORIZED otherwise. Used by every mutating block procedure.
 */
async function assertCanManageBlocks(
  ctx: { user?: { id: number; isModerator?: boolean } },
  modelId: number
) {
  if (!ctx.user) throw throwAuthorizationError('Not authenticated');
  if (ctx.user.isModerator) return;
  // B2: read from the primary, not the replica. Former-owner-during-
  // replication-lag and just-transferred-model windows otherwise leave the
  // attacker with a small TOCTOU window between the auth check (replica)
  // and the mutation (primary).
  const row = await dbWrite.model.findUnique({
    where: { id: modelId },
    select: { userId: true },
  });
  if (!row) throw throwNotFoundError('Model not found');
  if (row.userId !== ctx.user.id) throw throwAuthorizationError('Not the model owner');
}

/**
 * PAGE-ONLY LAUNCH GATE (install path). Rejects a non-launch slot for the
 * public (non-moderator) audience; moderators are grandfathered (the live
 * mod-only model-slot apps keep installing). Mod status is the server-stamped
 * session flag (`ctx.user?.isModerator`), the same source every other belt in
 * this router uses. `isLaunchSlot` is the single source of truth for "in the
 * launch surface" — no hardcoded slot id here.
 */
function assertLaunchSlotForCaller(
  ctx: { user?: { id: number; isModerator?: boolean } },
  slotId: string
) {
  if (ctx.user?.isModerator) return; // grandfather mods
  if (isLaunchSlot(slotId)) return; // launch (page) slots are public-OK
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'This app type isn’t available yet.',
  });
}

/**
 * NSFW-APP-RED-ONLY: true when the request is on a red-capable host
 * (civitai.red or a red alias). Drives whether mature (r/x) apps appear in the
 * marketplace listing / featured rail / detail / model-slot reads. Uses
 * `isRedCapableHost` — `isHostForColor(host, 'red')` (NOT `getRequestDomainColor`, which returns
 * `blue` for civitai.red). Maturity is a HOST property — independent of
 * moderator status — so even a mod on civitai.com does not see mature apps in
 * these viewer-facing surfaces. Fail-closed: a missing host → false (SFW only).
 */
function isRedCapableRequest(ctx: { req?: { headers?: { host?: string } } }): boolean {
  return isRedCapableHost(ctx.req?.headers?.host);
}

/**
 * Manifest-level variant of {@link assertLaunchSlotForCaller} for the
 * subscription path, where the slot isn't an input — it's implied by the app's
 * manifest. A moderator is grandfathered. Everyone else passes iff the app is
 * launch-eligible: it declares a page AND `app.page` is a launch slot (mirrors
 * the service's isAppLaunchEligible / the public-read filter, keeping the
 * allowlist the single source of truth).
 *
 * 🔴 WHAT THIS DOES NOT DO — read before relying on it. An earlier version of
 * this comment claimed a non-mod is "always rejected" here, on the reasoning
 * that only a MODEL-slot app takes a subscription and model slots are
 * non-launch. That is not what the code does. `app.page` IS in
 * `LAUNCH_SLOT_IDS`, so `isLaunchSlot(PAGE_SLOT_ID)` is a compile-time-constant
 * `true` and the predicate below reduces to `if (declaresPage) return`. Every
 * approved app in production declares `page.path`, so this gate ADMITS all of
 * them for a non-mod caller.
 *
 * This gate is therefore NOT what stops a `block_user_subscriptions` row being
 * written against a PAGE-only app, which is stateless by decision
 * (`src/pages/apps/run/[slug]/[[...path]].tsx` — "STATELESS (Decision 2): no
 * `block_user_subscriptions` row, no migration"). That refusal lives in
 * `BlockRegistry.upsertSubscription`, which rejects (BAD_REQUEST) any app with
 * no install slot (`hasInstallSlot(manifest)`, the predicate the card and the
 * detail page use for their Install CTA), for every caller including mods. It
 * is pinned in `block-registry.subscriptions.write.test.ts`. The router test
 * "non-mod + PAGE app → ADMITTED" pins only that THIS gate lets the call
 * through to the service.
 */
function assertLaunchAppForCaller(
  ctx: { user?: { id: number; isModerator?: boolean } },
  manifest: unknown
) {
  if (ctx.user?.isModerator) return; // grandfather mods
  const declaresPage =
    !!manifest &&
    typeof (manifest as { page?: unknown }).page === 'object' &&
    (manifest as { page?: unknown }).page !== null &&
    typeof (manifest as { page?: { path?: unknown } }).page?.path === 'string' &&
    ((manifest as { page: { path: string } }).page.path?.length ?? 0) > 0;
  if (isLaunchSlot(PAGE_SLOT_ID) && declaresPage) return; // a launch page app
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'This app type isn’t available yet.',
  });
}

async function resolveModelIdFromBlockInstance(blockInstanceId: string): Promise<number> {
  // B2 (same posture as above): dbWrite for the ownership-relevant lookup.
  // updateSettings is publisher-only and only ever operates on pinned
  // subscription rows (the per-model-install shape, post kill_per_model
  // _installs). Synthetic ids (pdb_*, bus_pub_*, bus_view_*) don't have
  // settings writable via this route — blanket subscription settings use
  // blocks.upsertSubscription, platform defaults aren't settings-writable.
  // A synthetic id reaching this path is a client bug; the findUnique
  // below returns null and we 404.
  const row = await dbWrite.blockUserSubscription.findUnique({
    where: { blockInstanceId },
    select: { targetModelIds: true },
  });
  if (!row) throw throwNotFoundError('Block install not found');
  // Pinned subscriptions always have exactly one modelId in target_model
  // _ids; defensive .at(0) so a bad data shape doesn't NaN downstream.
  const modelId = row.targetModelIds?.[0];
  if (!modelId) throw throwNotFoundError('Block install not found');
  return modelId;
}

// Replacement for the deleted legacy `createTextToImageStep`. Builds the single
// txt2img workflow step from the block's generation-graph `input` (produced by
// `buildTextToImageInput`) via the new generation-graph pipeline, WITHOUT
// submitting — the router keeps driving its own `submitWorkflow` calls so the
// App-Blocks belts (per-call buzz budget, cumulative daily Buzz cap, token-
// derived maturity clamp, daily-boost autoclaim) wrap submit unchanged.
//
// Flags are intentionally NOT threaded into `buildGenerationContext` (passed
// `undefined`): the legacy step never applied flag-driven adjustments (e.g. the
// SDCPP 2-for-1 quantity bonus) either, so omitting them keeps the block's cost
// profile identical to before. The resource entitlement belt still runs.
async function createBlockTextToImageStep(opts: {
  input: Record<string, unknown>;
  user: SessionUser;
  /** The block token's `appBlockId` claim: the app the source gate reads its flags for. */
  appBlockId: string;
  whatIf?: boolean;
  isGreen?: boolean;
}) {
  const { externalCtx } = await buildGenerationContext(
    opts.user.tier ?? 'free',
    undefined,
    { id: opts.user.id, isModerator: opts.user.isModerator },
    // #3520: the App Blocks bridge — the surface the issue is actually about.
    // Here the checkpoint version id was written by an app author (deliberate),
    // and until this PR the correction was undetectable by the caller. This is
    // the population phase 3's reject/degrade decision has to be measured on.
    'block'
  );
  const { steps, workflowMetadata, capOutput } = await createWorkflowStepsFromGraphInput({
    input: opts.input,
    externalCtx,
    user: { id: opts.user.id, isModerator: opts.user.isModerator },
    isWhatIf: opts.whatIf,
    isGreen: opts.isGreen,
    inputGate: {
      entry: 'appBlocks',
      isApiCaller: false,
      appBlockLog: { appBlockId: opts.appBlockId, stepTypes: 'textToImage' },
    },
  });
  // The block path is plain txt2img with no snippet fan-out, so the graph
  // always yields exactly one step. Fail closed if that invariant breaks rather
  // than silently submitting a partial / multi-step workflow.
  const step = steps[0];
  if (!step || steps.length !== 1) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'expected a single generation step',
    });
  }
  // `workflowMetadata` (params/resources/remixOfId/isPrivateGeneration, already
  // `removeEmpty`-cleaned) is what populates the orchestrator queue/remix view
  // (`WorkflowData.params/resources/remixOfId`). The normal generation form
  // attaches it on submit; the block path historically dropped it, leaving
  // block-generated images with blank queue metadata (no prompt/seed/sampler/
  // resources). It is `undefined` on whatIf calls (the graph omits it then), so
  // callers can attach it to the REAL submit body only — mirroring the normal
  // path's `isWhatIf ? undefined : metadata` semantics — without a separate flag.
  //
  // `modelSubstitutions` (issue #3520): checkpoint versions the graph SILENTLY
  // replaced during the validation just performed. Read from the per-request
  // collector on the `externalCtx` built two lines above — never a shared/cached
  // object — so it describes THIS submit and no one else's. Behaviour is
  // unchanged; the caller folds this into the snapshot so the block can detect
  // that it was billed for a model it did not ask for.
  const modelSubstitutions = projectModelSubstitutions(externalCtx.modelSubstitutions);

  // 🔴 PERSIST it on the workflow's own metadata, not only on the submit reply.
  // A block renders from the TERMINAL POLL (the only snapshot carrying
  // `imageUrls`), and `pollWorkflow` rebuilds its snapshot from a freshly
  // fetched Workflow with none of this request's context — so a reply-only field
  // is gone before there is anything to show beside it, and `block_workflows`
  // does not retain the submitted body to recover it from. Riding on the
  // orchestrator metadata the submit body already carries makes it readable on
  // EVERY later read, with no schema/DB change. See
  // `WORKFLOW_METADATA_MODEL_SUBSTITUTIONS_KEY`.
  //
  // Byte-identical when nothing was substituted (the overwhelmingly common
  // case): the key is only added when there is something to add, and
  // `workflowMetadata` is `undefined` on whatIf — where there is no persisted
  // workflow to read back from anyway, so the estimate reply carries the record
  // directly instead.
  return {
    step,
    workflowMetadata:
      workflowMetadata && modelSubstitutions?.length
        ? { ...workflowMetadata, [WORKFLOW_METADATA_MODEL_SUBSTITUTIONS_KEY]: modelSubstitutions }
        : workflowMetadata,
    modelSubstitutions,
    capOutput,
  };
}

/**
 * May this viewer read `blocks.getAppDetail` for this app block, as far as the backing
 * LISTING's visibility level is concerned?
 *
 * 🔴 WHY IT EXISTS: `getAppDetail` reads `app_blocks` by id and never consulted the
 * listing's level. Its only audience gate was `app-blocks-enabled`, which stood in for
 * "the tester cohort" only while that flag was cohort-segmented; civitai/flipt-state#263
 * widens it to everyone, after which any id-holder could read a testers-only or private
 * app's detail.
 *
 * THE RULE, in order:
 *   1. A MODERATOR is admitted (unchanged; server-stamped session flag).
 *   2. The app's OWNER or an accepted COLLABORATOR is admitted, whatever the level — they
 *      must be able to inspect their own app. ⚠️ This is WIDER than the store's own detail
 *      read (`appListings.getAppDetail`), which applies the level to owners too. Deliberate:
 *      this procedure backs `AppDetailsModal`, which an owner opens on their own app.
 *   3. Everyone else: the block's canonical listing must be visible to their audience floor
 *      under EXACTLY the predicate the store detail uses (`listingVisibleInStore`, the
 *      app-layer twin of `listingLevelVisibilityFilter`). So `private` is refused to every
 *      non-owner, as the store detail and the run route (`pageAppRunVisibleTo`) refuse it.
 *   4. No listing at all → refused (fail closed: there is no level to admit anyone by).
 *
 * A refusal is surfaced by the caller as the SAME `NOT_FOUND` a missing app produces.
 */
async function appBlockDetailVisibleTo(
  appBlockId: string,
  user: SessionUser | undefined
): Promise<boolean> {
  if (user?.isModerator === true) return true;
  if (user) {
    const { resolveAppAccess } = await import('~/server/services/blocks/app-access.service');
    const access = await resolveAppAccess(appBlockId, user.id);
    if (access?.role) return true;
  }
  const listing = await dbRead.appListing.findFirst({
    where: { appBlockId, revisionOfId: null },
    select: { id: true, status: true },
  });
  if (!listing) return false;
  const { readListingVisibility } = await import(
    '~/server/services/blocks/app-listing-visibility.service'
  );
  const [level, floor] = await Promise.all([
    readListingVisibility(listing.id, dbRead),
    resolveViewerAudienceFloor({ user }),
  ]);
  return listingVisibleInStore({ status: listing.status, visibility: level.visibility, floor });
}

/**
 * What follows a PROMPTED scope grant (`blocks.grantScopes`) recorded for `appBlockId`: the app
 * the viewer consented to, which with `from` is the import's SOURCE app rather than the caller.
 */
async function afterPromptedGrant(
  userId: number,
  appBlockId: string,
  manifest: unknown,
  revokedScopesAfterClear: string[] | null,
  /** This grant wrote the block's Buzz budget; only then may the mirror replace the consent's limit. */
  writesBudget: boolean
): Promise<void> {
  // ── RE-PUBLISH THE IN-FLIGHT SUPPRESSION MARKER, but only if this consent actually
  // lifted something.
  //
  // 🔴 `null` AND `[]` ARE DIFFERENT AND THE GUARD IS LOAD-BEARING. `null` means this
  // write did not touch revocations — an ordinary consent with nothing suppressed — and
  // calling `publish` with an empty list there would DELETE a live marker, reopening in
  // Redis the resurrection hole `clearRevocations` closes in Postgres. `[]` means the last
  // suppression really was lifted, and the marker should go so the app stops being refused
  // before the TTL elapses.
  //
  // A pre-migration database has three outcomes:
  //   * `revoked_at` was never set (the common row) → `unrevokeData` returns early and
  //     `revocationData` has nothing to subtract, so this is reached with `null`.
  //   * `revoked_at` set and the re-consent covers everything granted → `[]`: nothing is
  //     withheld afterwards, so a stale marker must go.
  //   * `revoked_at` set and it does not → `PRECONDITION_FAILED`, so this is never reached.
  //
  // 🔴 BEST-EFFORT, UNLIKE THE REVOKE PATH'S PUBLISH, AND THE ASYMMETRY IS THE SAFE
  // DIRECTION. Failing to WIDEN access on a Redis blip costs the viewer at most one
  // token lifetime of refusals on a permission they just re-granted — annoying, and it
  // self-heals when the marker expires. Failing to NARROW it (the revoke path) leaves a
  // permission the user withdrew in force, which does not self-correct in any sense the
  // user can see. So a failure here must not 500 a successful consent write.
  if (revokedScopesAfterClear !== null) {
    await ConsentRevocation.publish({
      userId,
      appBlockId,
      revokedScopes: revokedScopesAfterClear,
    }).catch(() => {
      /* see above — widening access is the direction that may safely fail */
    });
  }
  // A grant that left the budget alone (a new scope, an import source) only lowers the limit, as a mint does.
  await mirrorBlockConsent(userId, appBlockId, manifest, writesBudget ? 'grant' : 'mint');
}

/** Rewrites an OAuth app's consent mirror after the viewer's block grant changed. */
async function mirrorBlockConsent(
  userId: number,
  appBlockId: string,
  manifest: unknown,
  origin: ConsentMirrorOrigin
): Promise<void> {
  if (!env.APP_BLOCK_OAUTH_TOKENS_ENABLED) return;
  if ((manifest as { auth?: unknown } | null)?.auth !== 'oauth') return;
  const { syncOauthConsentFromGrant } = await import(
    '~/server/services/blocks/oauth-consent-sync.service'
  );
  await syncOauthConsentFromGrant({ userId, appBlockId, origin });
}

/**
 * `blocks.persistGenerationSource`'s concurrency cap: 2 calls in flight per token subject. The TTL
 * outlasts the 30 s request deadline (`GENERATION_SOURCE_DEADLINE_MS`) with room for the fetch of
 * the workflow before it starts, so a slot never lapses under a live call.
 */
const GENERATION_SOURCE_IN_FLIGHT = {
  bucket: 'block-generation-source',
  limit: 2,
  ttlMs: 120_000,
  acquireTimeoutMs: 500,
  errorMessage: 'A generation source is already being saved — wait for it to finish.',
};

/**
 * `blocks.persistUploadedGenerationSource`'s concurrency cap: the same size and TTL as
 * {@link GENERATION_SOURCE_IN_FLIGHT}, in a pool of its own, so an app saving its outputs and a
 * viewer picking sources cannot hold each other's slots.
 */
const UPLOADED_GENERATION_SOURCE_IN_FLIGHT = {
  ...GENERATION_SOURCE_IN_FLIGHT,
  bucket: 'block-uploaded-generation-source',
};

/**
 * One generation-source save's bounds, keyed on the token subject: at most `inFlight` calls in
 * flight (checked first, so a call it refuses spends nothing), then `charge` (an hourly bucket
 * with no exemption), then `run`. A refusal by the pool is recorded here (bucket `in-flight`); a
 * refusal by the bucket is recorded by `charge`, beside the limiter call it belongs to.
 */
async function withSourceSaveBounds<T>(
  inFlight: typeof GENERATION_SOURCE_IN_FLIGHT,
  who: { procedure: string; claims: BlockTokenClaims; userId: number },
  charge: () => Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>,
  run: () => Promise<T>
): Promise<T> {
  return withInFlightLimit(
    {
      ...inFlight,
      userId: who.userId,
      // A slot frees when a save in flight finishes, so the retry is a short one.
      refusalMeta: () => appRateLimitMeta('apps.in-flight', 1),
    },
    async () => {
      const rate = await charge();
      if (!rate.allowed) {
        throwAppRateLimited(
          'apps.generation-source',
          rate.retryAfterSeconds,
          'Too many generation sources saved — slow down.'
        );
      }
      return run();
    },
    () => recordBridgeRateLimitRefusal(who.procedure, 'in-flight', who.claims)
  );
}

/** `persistGenerationSource`'s bounds: its in-flight pool and its hourly bucket. */
async function withGenerationSourceBounds<T>(
  claims: BlockTokenClaims,
  userId: number,
  run: () => Promise<T>
): Promise<T> {
  const procedure = 'persistGenerationSource';
  return withSourceSaveBounds(
    GENERATION_SOURCE_IN_FLIGHT,
    { procedure, claims, userId },
    async () => {
      const rate = await checkBlockGenerationSourceUserRateLimit(userId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(procedure, 'gen-source-user', claims, rate.retryAfterSeconds);
      }
      return rate;
    },
    run
  );
}

/**
 * The body of `persistGenerationSource`, shared with the delegate REST route
 * (`/api/v1/blocks/generation-sources/persist`), which has no session: the caller has verified the
 * token and bound `userId` to its subject. A delegate token's client is recorded on the row.
 */
export async function persistGenerationSourceForToken(
  claims: BlockTokenClaims,
  userId: number,
  input: { workflowId: string; imageIndex: number },
  ctx?: Context
) {
  await assertAppBlocksEnabledForTokenUser(userId);
  await assertStaffActAsStillAdmitted(claims, userId);
  return withGenerationSourceBounds(claims, userId, async () => {
    const { persistBlockGenerationSource } = await import(
      '~/server/services/blocks/block-generation-source.service'
    );
    return persistBlockGenerationSource({
      userId,
      appId: claims.appId,
      appBlockId: claims.appBlockId,
      workflowId: input.workflowId,
      imageIndex: input.imageIndex,
      ceiling: await resolveBlockOutputRules(claims),
      // Lazily, so the durable ownership row is checked before an orchestrator token is minted.
      getWorkflow: async (workflowId) =>
        getWorkflow({ token: await getOrchestratorToken(userId, ctx), path: { workflowId } }),
      delegateClientId: claims.mintOrigin === 'delegate' ? claims.delegateClientId : undefined,
    });
  });
}

/**
 * `persistUploadedGenerationSource`'s bounds: a pool and an hourly bucket of its own, the same
 * sizes as `persistGenerationSource`'s and separate from them.
 */
async function withUploadedGenerationSourceBounds<T>(
  claims: BlockTokenClaims,
  userId: number,
  run: () => Promise<T>
): Promise<T> {
  const procedure = 'persistUploadedGenerationSource';
  return withSourceSaveBounds(
    UPLOADED_GENERATION_SOURCE_IN_FLIGHT,
    { procedure, claims, userId },
    async () => {
      const rate = await checkBlockUploadedGenerationSourceUserRateLimit(userId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(
          procedure,
          'uploaded-gen-source-user',
          claims,
          rate.retryAfterSeconds
        );
      }
      return rate;
    },
    run
  );
}

export const blocksRouter = router({
  /**
   * Lists enabled block installs for a (modelId, slotId). Public — anon users
   * see the same blocks as authenticated users; the host stamps the viewer
   * context on the iframe at token-issuance time.
   */
  listForModel: publicProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        modelId: z.number().int().positive(),
        slotId: KNOWN_SLOT_IDS,
        modelType: z.string().min(1).max(64).optional(),
        modelNsfwLevel: z.number().int().nonnegative().optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) return [];
      // Gated by feature flags, NOT a hardcoded moderator check: an
      // `!ctx.user?.isModerator` gate would return [] to every anon / non-mod
      // viewer even where the flags admit them, so the slot would render but
      // never receive installs.
      //
      // The model-page slot has its OWN flag on top (`canMountModelSlot` =
      // `appBlocks && appBlocksModelSlots`, the same predicate `BlockSlot` and the
      // mint's model branch read), so widening the block runtime does not add this
      // lookup to every model-page view. Off → [] before any registry read.
      if (!canMountModelSlot(ctx.features)) return [];
      return BlockRegistry.listForModel({
        ...input,
        viewerUserId: ctx.user?.id ?? null,
        // NSFW-APP-RED-ONLY: mature (r/x) apps render in a model slot only on a
        // red-capable host. Threaded from the request host.
        redCapable: isRedCapableRequest(ctx),
        // …and only for a viewer whose browsing level includes that rating (else omitted).
        viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
      });
    }),

  installOnModel: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        modelId: z.number().int().positive(),
        appBlockId: z.string().min(1).max(64),
        slotId: KNOWN_SLOT_IDS,
        settings: settingsSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_PERMISSIONS_REFUSED);
      await assertCanManageBlocks(ctx, input.modelId);
      // PAGE-ONLY LAUNCH GATE: installOnModel only ever targets a MODEL slot
      // (KNOWN_SLOT_IDS is the 3 model slots; the page slot never flows here),
      // so every model-slot install is a non-launch slot. Reject it for the
      // public (non-mod) audience; moderators are grandfathered so the live
      // mod-only generate-from-model install path is untouched. `isLaunchSlot`
      // is the single source of truth (not a hardcoded check on the slot id).
      assertLaunchSlotForCaller(ctx, input.slotId);
      return BlockRegistry.installOnModel({
        ...input,
        installedByUserId: ctx.user!.id,
      });
    }),

  updateSettings: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        blockInstanceId: z.string().min(1).max(64),
        settings: settingsSchema,
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_SETTINGS_REFUSED);
      const modelId = await resolveModelIdFromBlockInstance(input.blockInstanceId);
      await assertCanManageBlocks(ctx, modelId);
      // B3: forward modelId so the write pins on (blockInstanceId, modelId).
      await BlockRegistry.updateSettings({ ...input, modelId });
      return { ok: true };
    }),

  /**
   * Publisher opt-out path. `enabled=false` keeps the install row in place
   * so the NOT EXISTS subquery in listForModel suppresses platform defaults
   * for the same app_block_id. See plan §4 invariant.
   */
  toggleEnabled: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        blockInstanceId: z.string().min(1).max(64),
        enabled: z.boolean(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_SETTINGS_REFUSED);
      // Post kill_per_model_installs: the per-model-pinned shape lives on
      // block_user_subscriptions (block_instance_id is UNIQUE there for
      // pinned rows).
      const sub = await dbWrite.blockUserSubscription.findUnique({
        where: { blockInstanceId: input.blockInstanceId },
        select: { appBlockId: true, slotId: true, targetModelIds: true },
      });
      if (!sub) throw throwNotFoundError('Block install not found');
      const modelId = sub.targetModelIds?.[0];
      if (!modelId || !sub.slotId) throw throwNotFoundError('Block install not found');
      await assertCanManageBlocks(ctx, modelId);
      await BlockRegistry.toggleEnabled({
        modelId,
        appBlockId: sub.appBlockId,
        slotId: sub.slotId,
        enabled: input.enabled,
      });
      return { ok: true };
    }),

  /**
   * Removes the install row entirely. Different from toggleEnabled(false):
   * uninstall re-enables platform defaults for this (model, slot) pair;
   * toggleEnabled(false) keeps the opt-out row in place.
   */
  // GA-relax (gotcha #66): own-data management action. moderator→protected +
  // flag below; ownership is still enforced by assertCanManageBlocks (the
  // caller must be the model owner or a mod), so a non-mod can only uninstall
  // a block from a model they own.
  uninstallFromModel: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(z.object({ blockInstanceId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_SETTINGS_REFUSED);
      const sub = await dbWrite.blockUserSubscription.findUnique({
        where: { blockInstanceId: input.blockInstanceId },
        select: { appBlockId: true, slotId: true, targetModelIds: true },
      });
      if (!sub) throw throwNotFoundError('Block install not found');
      const modelId = sub.targetModelIds?.[0];
      if (!modelId || !sub.slotId) throw throwNotFoundError('Block install not found');
      await assertCanManageBlocks(ctx, modelId);
      await BlockRegistry.uninstallFromModel({
        modelId,
        appBlockId: sub.appBlockId,
        slotId: sub.slotId,
      });
      return { ok: true };
    }),

  /**
   * NOTE: the W1 publish-request bundle upload (`submitVersion`) lives at the
   * dedicated route `POST /api/blocks/submit-version`, NOT here. The bundle is
   * a base64 ZIP (~67 MiB encoded) that exceeds the shared tRPC body limit;
   * keeping it off tRPC lets `/api/trpc/[trpc]` stay at 17 MiB instead of
   * lifting the cap for every tRPC call app-wide. That route takes the
   * session, the `appBlocksAuthor` capability + appBlocks flag (the CLI route's
   * gates) and calls the same `submitVersion` service.
   */

  /**
   * Developer-facing: withdraw your own pending publish request.
   * Idempotent. Allows resubmitting against the same slug without
   * accumulating dead pending rows.
   */
  withdrawPublishRequest: appDeveloperProcedure
    .use(enforceAppBlocksFlag)
    .input(withdrawRequestSchema)
    .mutation(async ({ ctx, input }) => {
      const { withdrawRequest } = await import('~/server/services/blocks/publish-request.service');
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      assertNotImpersonating(ctx, APP_SETTINGS_REFUSED);
      try {
        await withdrawRequest({
          publishRequestId: input.publishRequestId,
          userId: ctx.user.id,
        });
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
      return { ok: true };
    }),

  /**
   * Pre-flight check for /apps/submit: does the current user already have
   * a pending publish request for this slug? Returns the id + version +
   * submittedAt so the form can show a "withdraw and resubmit" affordance
   * instead of letting the user hit the same-slug error on submit.
   * Scoped to the caller's own rows by design.
   */
  getMyPendingForSlug: appDeveloperProcedure
    .use(enforceAppBlocksFlag)
    .input(getMyPendingForSlugSchema)
    .query(async ({ ctx, input }) => {
      const { getMyPendingForSlug } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      if (!ctx.user) return { pending: null };
      const pending = await getMyPendingForSlug({
        slug: input.slug,
        userId: ctx.user.id,
      });
      return { pending };
    }),

  /**
   * The caller's remaining AUTOMATIC review builds today for `slug`, without spending one
   * (review-autodeploy.service `readAutoBuildBudget`). `remaining: 0` means the next submission's
   * review preview waits for a moderator instead of building on its own. Only the caller's own
   * budget is readable.
   */
  getMyAutoReviewBuildBudget: appDeveloperProcedure
    .use(enforceAppBlocksFlag)
    .input(getMyPendingForSlugSchema)
    .query(async ({ ctx, input }) => {
      const { readAutoBuildBudget } = await import(
        '~/server/services/blocks/review-autodeploy.service'
      );
      if (!ctx.user) throw throwAuthorizationError();
      return readAutoBuildBudget(ctx.user.id, input.slug);
    }),

  /**
   * APP DEV TUNNEL — start an on-site dev tunnel for one of the caller's OWN
   * apps. Mints a pubkey-bound tunnel credential + an unguessable
   * `dev-<16hex>.<APPS_DOMAIN>` host, and renders the ephemeral Traefik route.
   *
   * GATES (all server-side, fail-closed): `appDeveloperProcedure` (author cap) +
   * `enforceAppBlocksFlag` (app-blocks-enabled) — the dual-flag — PLUS the
   * `app-blocks-dev-tunnel` kill-switch (base off → dark) PLUS the caller must OWN
   * `blockId` (resolveDevPageBlockForAuthor → null for a foreign/absent app → the
   * SAME bare NOT_FOUND, no ownership oracle). DARK until the flag is on.
   */
  startDevTunnel: appDeveloperProcedure
    // Scope gate: an OAuth token (the `civitai login` token the civitai-cli mints)
    // may open a dev tunnel ONLY if it carries the opt-in AppBlocksDevTunnel bit.
    // NOTE: enforceTokenScope skips the scope check for a session or a Full-scope PERSONAL
    // API key, so those still pass regardless of this meta — this is the no-regression
    // guarantee. A Full OAuth token or system key must carry the bit like any scoped token.
    .meta({ requiredScope: TokenScope.AppBlocksDevTunnel })
    .use(enforceAppBlocksFlag)
    // Shared with the server runner's start endpoint, so the two accept the same input.
    .input(devTunnelStartSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      assertNotImpersonating(ctx);
      // The dev-tunnel flag, ownership, and the unsubmitted-app start limit: shared with the
      // server runner's start endpoint (`dev-tunnel-access.service.ts`), one predicate for both.
      const { authorizeDevTunnelStart, devTunnelRefusalError } = await import(
        '~/server/services/blocks/dev-tunnel-access.service'
      );
      const gate = await authorizeDevTunnelStart(flagAccount(ctx), input.blockId);
      if (!gate.ok) throw devTunnelRefusalError(gate.refusal);
      const { startDevTunnel } = await import('~/server/services/blocks/dev-tunnel.service');
      try {
        return await startDevTunnel({
          userId: ctx.user.id,
          // Belt-and-suspenders: key the tunnel state off the RESOLVED, canonical
          // block_id (gate.blockId), never the raw client input. Safe today only
          // because the ownership resolve above ran first — using the resolved
          // value makes that independent of input normalization.
          blockId: gate.blockId,
          sshPublicKey: input.sshPublicKey,
          // Self-declared local-manifest scopes (bounded above). Clamped to the
          // tunnel allowlist at write; the mint re-gates spend behind the dedicated
          // unsubmitted-spend flag. An old CLI omits this → read-only session.
          declaredScopes: input.declaredScopes,
          ...(input.declaredAuth ? { declaredAuth: input.declaredAuth } : {}),
          // The local manifest's `page.buzzBudgetPerGen`: the unsubmitted app's dev-token
          // DEFAULT budget, dropped at write unless a positive integer, clamped at the mint.
          declaredBuzzBudget: input.declaredBuzzBudget,
        });
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
    }),

  /**
   * APP DEV TUNNEL — stop the caller's dev tunnel (revokes the credential +
   * entry-token binding + deletes the Traefik route). Idempotent. By `sessionId`
   * (from startDevTunnel) OR `blockId`. Ownership-checked server-side: a caller
   * can never tear down another author's tunnel. Same gates as startDevTunnel.
   */
  stopDevTunnel: appDeveloperProcedure
    // Same AppBlocksDevTunnel scope gate as startDevTunnel. A Full personal API key
    // still passes (enforceTokenScope skips the check for it) — no regression.
    .meta({ requiredScope: TokenScope.AppBlocksDevTunnel })
    .use(enforceAppBlocksFlag)
    .input(
      z
        .object({
          sessionId: z.string().min(1).max(128).optional(),
          blockId: z.string().min(1).max(64).optional(),
        })
        .refine((v) => !!v.sessionId || !!v.blockId, {
          message: 'one of sessionId or blockId is required',
        })
    )
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      assertNotImpersonating(ctx);
      const { isAppBlocksDevTunnelEnabled } = await import('~/server/services/app-blocks-flag');
      if (!(await isAppBlocksDevTunnelEnabled({ user: flagAccount(ctx) }))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Dev tunnels are not available' });
      }
      const { stopDevTunnel, stopDevTunnelForUserBlock } = await import(
        '~/server/services/blocks/dev-tunnel.service'
      );
      const stopped = input.sessionId
        ? await stopDevTunnel(ctx.user.id, input.sessionId)
        : await stopDevTunnelForUserBlock(ctx.user.id, input.blockId!);
      return { ok: true, stopped };
    }),

  /**
   * APP DEV TUNNEL — status of the caller's active tunnel for a block (host,
   * expiry, spend ceiling), or null when none is active. Same gates.
   */
  devTunnelStatus: appDeveloperProcedure
    // Same AppBlocksDevTunnel scope gate as startDevTunnel. A Full personal API key
    // still passes (enforceTokenScope skips the check for it) — no regression.
    .meta({ requiredScope: TokenScope.AppBlocksDevTunnel })
    .use(enforceAppBlocksFlag)
    .input(z.object({ blockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { isAppBlocksDevTunnelEnabled } = await import('~/server/services/app-blocks-flag');
      if (!(await isAppBlocksDevTunnelEnabled({ user: flagAccount(ctx) }))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Dev tunnels are not available' });
      }
      const { getActiveDevTunnel } = await import('~/server/services/blocks/dev-tunnel.service');
      const session = await getActiveDevTunnel(ctx.user.id, input.blockId);
      if (!session) return { active: false as const };
      return {
        active: true as const,
        sessionId: session.sessionId,
        host: session.host,
        expiresAt: session.hardExpiresAt,
        spendCapBuzz: session.spendCapBuzz,
      };
    }),

  /**
   * APP DEV TUNNEL — whether the DNS record for the caller's active tunnel host is published
   * yet. Takes a blockId, never a hostname: the host comes from the caller's own session record.
   */
  devTunnelDnsReady: appDeveloperProcedure
    .meta({ requiredScope: TokenScope.AppBlocksDevTunnel })
    .use(enforceAppBlocksFlag)
    .input(z.object({ blockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      if (!ctx.user) throw throwAuthorizationError('Not authenticated');
      const { isAppBlocksDevTunnelEnabled } = await import('~/server/services/app-blocks-flag');
      if (!(await isAppBlocksDevTunnelEnabled({ user: flagAccount(ctx) }))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Dev tunnels are not available' });
      }
      const { getDevTunnelDnsReadiness } = await import(
        '~/server/services/blocks/dev-tunnel-dns.service'
      );
      return getDevTunnelDnsReadiness(ctx.user.id, input.blockId);
    }),

  /**
   * Mod queue: paginated list of publish requests waiting for review,
   * oldest first. Powers /apps/review.
   */
  listPendingRequests: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(listPendingRequestsSchema)
    .query(async ({ ctx, input }) => {
      const { listPendingRequests } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review queue is restricted to civitai team');
      }
      // The AI chip's data rides on the same gate as the report itself: a reviewer without
      // the agentic surface gets no `agentReview` field at all (never a "not run" chip).
      const { isAppBlocksAgenticReviewEnabled } = await import('~/server/services/app-blocks-flag');
      const includeAgentReview = await isAppBlocksAgenticReviewEnabled({ user: ctx.user }).catch(
        () => false
      );
      return listPendingRequests({
        limit: input.limit,
        cursor: input.cursor,
        includeAgentReview,
        view: input.view,
      });
    }),

  /**
   * Mod queue: how many submissions are waiting for review across BOTH queues (on-site
   * publish requests + listing requests) — the `/apps/review` Pending tab's count badge.
   * Counts only, so the badge's poll fetches two numbers rather than two pages of rows.
   */
  countReviewQueue: moderatorProcedure.use(enforceAppBlocksFlag).query(async ({ ctx }) => {
    if (!ctx.user?.isModerator) {
      throw throwAuthorizationError('Mod review queue is restricted to civitai team');
    }
    const [{ countPendingRequests }, { countPendingOffsiteRequests }] = await Promise.all([
      import('~/server/services/blocks/publish-request.service'),
      import('~/server/services/blocks/offsite-listing.service'),
    ]);
    const [onsite, offsite, onsiteUnverified] = await Promise.all([
      countPendingRequests(),
      countPendingOffsiteRequests(),
      // Not in the badge (the build gate keeps them out of the queue): the queue's filter count.
      countPendingRequests('unverified'),
    ]);
    return { onsite, offsite, total: onsite + offsite, onsiteUnverified };
  }),

  /**
   * Mod history: paginated list of publish requests that were approved,
   * newest-first. Powers the Approved tab on /apps/review.
   */
  listApprovedRequests: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(listApprovedRequestsSchema)
    .query(async ({ ctx, input }) => {
      const { listApprovedRequests } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review history is restricted to civitai team');
      }
      return listApprovedRequests({ limit: input.limit, cursor: input.cursor });
    }),

  /**
   * Mod history: paginated list of publish requests that were rejected,
   * newest-first. Powers the Rejected tab on /apps/review.
   */
  listRejectedRequests: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(listRejectedRequestsSchema)
    .query(async ({ ctx, input }) => {
      const { listRejectedRequests } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review history is restricted to civitai team');
      }
      return listRejectedRequests({ limit: input.limit, cursor: input.cursor });
    }),

  /**
   * Mod-only: every publish request for ONE app, newest-first. Powers the prior-versions
   * modal on the `/apps/review` queue's Version column.
   *
   * slug-keyed, not `appBlockId` — see `~/server/services/blocks/publish-request.service`.
   *
   * 🔴 DO NOT COUNT `enforceAppBlocksFlag` AS A GATE HERE — for a `query` it falls through
   * with `_appBlocksDisabled` rather than throwing, and this proc does not read that
   * marker. Pinned in `__tests__/blocks.router.listVersionHistory.test.ts`.
   */
  listVersionHistory: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(listVersionHistorySchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review history is restricted to civitai team');
      }
      const { listVersionHistory } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      return listVersionHistory({ slug: input.slug });
    }),

  /**
   * MOD-ONLY (F-E E5): derive the submitted bundle's screenshots for ONE publish
   * request so the reviewer can SEE the publisher-supplied images before
   * approving (publisher images = an abuse vector → must be reviewed with the
   * bundle). Returns base64 data URLs (the pending app has no public screenshot
   * URL yet — it isn't approved). Re-runs the SAME caps / magic-byte / name
   * validation as submit, so a malformed screenshot surfaces here too.
   *
   * `moderatorProcedure` + the `isModerator` belt + `enforceAppBlocksFlag`: a
   * non-mod / anon caller is denied before any bundle is read. No public path.
   */
  getPublishRequestScreenshots: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(getPublishRequestScreenshotsSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review is restricted to civitai team');
      }
      const { getPublishRequestScreenshots } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      const items = await getPublishRequestScreenshots({
        publishRequestId: input.publishRequestId,
      });
      return { items };
    }),

  /**
   * MOD-ONLY: what approving this pending version does to the rating of the app's existing
   * on-site store listing (`previewVersionListingRating`), so the approve bar can say so before
   * the moderator approves. Same auth shape as getPublishRequestScreenshots.
   */
  getVersionListingRatingPreview: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(getPublishRequestScreenshotsSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review is restricted to civitai team');
      }
      const { previewVersionListingRating } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      return previewVersionListingRating(input.publishRequestId);
    }),

  /**
   * MOD-ONLY: what `resyncListingRating` would do to an approved app's on-site listing rating
   * (`{ listingId, from, to }`, or `null` when there is no such listing). Read-only.
   */
  getListingRatingResyncPreview: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(listingRatingResyncSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review is restricted to civitai team');
      }
      const { previewListingRatingResync } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      return previewListingRatingResync(input.appBlockId);
    }),

  /**
   * MOD-ONLY: re-run the new-version rating sync for ONE approved app's on-site listing without
   * approving anything (the rule `approveRequest` applies: the declared rating floored at the
   * store media, keeping a moderator's raise). Records a `rating-change` event by the session
   * moderator. NOT_FOUND for no approved app / listing; CONFLICT when the rating moved between
   * the read and the write.
   */
  resyncListingRating: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(listingRatingResyncSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Re-rating listings is restricted to civitai team');
      }
      const { resyncListingRating } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      try {
        return await resyncListingRating({
          appBlockId: input.appBlockId,
          actorUserId: ctx.user.id,
        });
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        const serviceCode = err instanceof Error ? (err as { code?: unknown }).code : undefined;
        const code =
          serviceCode === 'NOT_FOUND'
            ? 'NOT_FOUND'
            : serviceCode === 'CONFLICT'
            ? 'CONFLICT'
            : 'INTERNAL_SERVER_ERROR';
        throw new TRPCError({ code, message: (err as Error).message, cause: err });
      }
    }),

  /**
   * MOD-ONLY line-level code diff for a publish request. Computes the per-file
   * UNIFIED diff between the pending bundle and the previous approved version so
   * a reviewer can read the actual code change in the modal instead of clicking
   * out to Forgejo per file. Bounded server-side (text-only, per-file byte +
   * line caps, total file cap) — elided files are explicitly marked so the UI
   * shows the "diff too large / binary — view in Forgejo" fallback.
   *
   * Same auth shape as getPublishRequestScreenshots: `moderatorProcedure` +
   * `isModerator` belt + `enforceAppBlocksFlag` — no public path.
   */
  getPublishRequestDiff: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(getPublishRequestDiffSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review is restricted to civitai team');
      }
      const { getPublishRequestDiff } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      return getPublishRequestDiff({ publishRequestId: input.publishRequestId });
    }),

  /**
   * MOD-ONLY single-request fetch — powers the per-submission review PAGE
   * (`/apps/review/<publishRequestId>`, `appReviewPage` flag). Returns the SAME
   * hydrated request shape one item of `listPending/Approved/RejectedRequests`
   * returns, plus the derived `mode`, so the extracted `OnsiteReviewModalBody`
   * renders on the page identically to the modal path. A missing / withdrawn /
   * superseded id → NOT_FOUND (fail-closed; never leaks which).
   *
   * Same auth shape as the other review reads: `moderatorProcedure` +
   * `isModerator` belt + `enforceAppBlocksFlag` — no public path.
   */
  getPublishRequest: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(getPublishRequestSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Mod review is restricted to civitai team');
      }
      const { getReviewRequestById } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      const result = await getReviewRequestById(input.publishRequestId);
      if (!result) {
        throw throwNotFoundError(`Publish request ${input.publishRequestId} not found`);
      }
      return result;
    }),

  /**
   * MOD REVIEW SANDBOX (#2831) — start a temporary, mod-gated preview of a
   * PENDING version so the mod can run the actual block before approving.
   * Triggers a SEPARATE review build (distinct image + host from production)
   * and returns the review URL the UI polls toward. Torn down on the
   * approve/reject decision.
   *
   * DORMANT until the mod-only `app-blocks-review-sandbox` flag is enabled: the
   * extra flag check (on top of moderatorProcedure + the isModerator belt +
   * enforceAppBlocksFlag) makes the whole feature ship dark.
   */
  previewRequest: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(previewRequestSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Review previews are restricted to civitai team');
      }
      const { isAppBlocksReviewSandboxEnabled } = await import('~/server/services/app-blocks-flag');
      if (!(await isAppBlocksReviewSandboxEnabled({ user: ctx.user }))) {
        throw throwAuthorizationError('The review sandbox is not enabled');
      }
      const { previewRequest } = await import('~/server/services/blocks/publish-request.service');
      try {
        return await previewRequest({
          publishRequestId: input.publishRequestId,
          actor: { kind: 'moderator', userId: ctx.user.id },
        });
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
    }),

  /**
   * MOD REVIEW SANDBOX (#2831) — poll target for the preview lifecycle state
   * (preview-building → deploying → live | failed) + the review URL. Same
   * mod-only flag gate as previewRequest.
   */
  getReviewStatus: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(getReviewStatusSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Review previews are restricted to civitai team');
      }
      const { isAppBlocksReviewSandboxEnabled } = await import('~/server/services/app-blocks-flag');
      if (!(await isAppBlocksReviewSandboxEnabled({ user: ctx.user }))) {
        throw throwAuthorizationError('The review sandbox is not enabled');
      }
      const { getReviewStatus } = await import('~/server/services/blocks/publish-request.service');
      try {
        // Pass the calling mod's id so getReviewStatus mints a FRESH, mod-bound,
        // short-TTL tokened previewUrl when the preview is live — the cross-origin
        // access bridge the `*.civit.ai` mod-gate forwardAuth verifies.
        return await getReviewStatus({
          publishRequestId: input.publishRequestId,
          modUserId: ctx.user.id,
        });
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
    }),

  /**
   * MOD REVIEW SANDBOX (#2831) — mint the SELF-BOUND, SCOPE-STRIPPED block token
   * the on-site review preview host (`PageBlockHost` in `ReviewPreviewPanel`)
   * handshakes with, so a PENDING un-approved block actually renders. The `?mr=`
   * URL token is only the mod-gate ENTRY token (not a block token); this is the
   * missing block-token half of the handshake.
   *
   * Gated IDENTICALLY to previewRequest/getReviewStatus (moderator + the
   * isModerator belt + enforceAppBlocksFlag + the mod-only `app-blocks-review-
   * sandbox` flag) so it ships dark. The service self-binds the token to the
   * calling mod's id, clamps the pending manifest's scopes through the render-only
   * belt, forces SFW + synthetic non-resolving ids, and audits the mint.
   */
  mintReviewBlockToken: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(mintReviewBlockTokenSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Review previews are restricted to civitai team');
      }
      const { isAppBlocksReviewSandboxEnabled } = await import('~/server/services/app-blocks-flag');
      if (!(await isAppBlocksReviewSandboxEnabled({ user: ctx.user }))) {
        throw throwAuthorizationError('The review sandbox is not enabled');
      }
      // RUN-FOR-REAL rate limit — a privileged, money-touching opt-in. Bound how
      // many run-for-real re-mints one mod can trigger per window (blunts an
      // account-compromise / runaway-client mint storm). Only the run-for-real
      // path is limited; the ordinary render-only mint is unaffected.
      if (input.runForReal) {
        const mintRate = await checkReviewRunForRealMintRateLimit(ctx.user.id);
        if (!mintRate.allowed) {
          throwAppRateLimited(
            'apps.review-token-run-for-real',
            mintRate.retryAfterSeconds,
            'run-for-real mint rate limit reached — please wait a moment and retry'
          );
        }
      }
      const { mintReviewBlockToken } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      try {
        // The mod id is SERVER-derived (never client-supplied) so the token can
        // only ever be self-bound to the calling moderator. `runForReal` is the
        // mod's explicit, consent-gated opt-in (default false → render-only).
        return await mintReviewBlockToken({
          publishRequestId: input.publishRequestId,
          modUserId: ctx.user.id,
          runForReal: input.runForReal,
        });
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
    }),

  /**
   * AGENTIC MOD CODE-REVIEW (App Blocks P1) — dispatch an ephemeral, sandboxed
   * review agent for a pending or approved on-site publish request. Provisions the agent pod (pulls
   * the reviewed bundle, produces a structured report, posts it back), torn down
   * on the approve/reject decision, or when the report lands if the request was already decided.
   *
   * GATING: moderatorProcedure, NOT appDeveloperProcedure. The agent analyses an
   * ADVERSARIAL bundle and produces mod decision-support; letting authors trigger
   * reviews of their own apps is the wrong trust boundary, and every sibling
   * review op (previewRequest / getReviewStatus / getPublishRequestDiff) is
   * moderator-gated. The extra `app-blocks-agentic-review` flag check (on top of
   * moderatorProcedure + the isModerator belt + enforceAppBlocksFlag) makes the
   * whole feature ship DARK — the flag does not exist in Flipt yet, so
   * isAppBlocksAgenticReviewEnabled fail-closes to false and this rejects.
   *
   * CONNECT LANE: an `alpr_` id is an OAuth-connect listing request, gated instead on its own
   * `app-listings-agentic-review` flag (`isAgentReviewLaneEnabled`), here and on the read
   * procedures below and the review agent chat endpoint
   * (`/api/mod/apps/review-agent/v1/chat/completions`). Advisory only: none of them approves or
   * rejects.
   */
  startAgentReview: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(startAgentReviewSchema)
    .mutation(async ({ ctx, input }) => {
      // Moderator, then the request's lane flag (on-site or connect): one gate for every
      // agent-review procedure.
      const { assertAgentReviewAccess } = await import(
        '~/server/services/blocks/agent-review-lane'
      );
      await assertAgentReviewAccess(ctx.user, input.publishRequestId);
      const { startAgentReview } = await import('~/server/services/blocks/agent-review.service');
      try {
        return await startAgentReview({
          publishRequestId: input.publishRequestId,
          modUserId: ctx.user.id,
          // Optional targeted re-run (one failed analysis instead of all three).
          // `undefined` ⇒ a full run, exactly as before this field existed.
          sections: input.sections,
          // Optional OpenRouter model for this run. `undefined` ⇒ the agent's default model.
          model: input.model,
        });
      } catch (err) {
        // Preserve a typed TRPCError's CODE (the service raises CONFLICT — "a
        // review is already running" — which the P2 panel keys on to fall into
        // the running state); only opaque errors collapse to BAD_REQUEST.
        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
    }),

  /**
   * AGENTIC MOD CODE-REVIEW (App Blocks P2) — READ path. Returns the latest agent
   * report row for a publish request (or null). This is the poll + render
   * source for the `AgentReviewPanel` in the on-site review modal.
   *
   * Gated IDENTICALLY to startAgentReview (moderatorProcedure + the isModerator
   * belt + enforceAppBlocksFlag + the dedicated mod-only `app-blocks-agentic-
   * review` flag) so it ships DARK — the flag does not exist in Flipt yet, so
   * isAppBlocksAgenticReviewEnabled fail-closes to false and this rejects.
   */
  getAgentReview: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(getAgentReviewSchema)
    .query(async ({ ctx, input }) => {
      // Moderator, then the request's lane flag (on-site or connect): one gate for every
      // agent-review procedure.
      const { assertAgentReviewAccess } = await import(
        '~/server/services/blocks/agent-review-lane'
      );
      await assertAgentReviewAccess(ctx.user, input.publishRequestId);
      const { getAgentReport } = await import('~/server/services/blocks/app-review-report.service');
      // `reportId` (the report picker) is looked up WITHIN this request, so the per-request
      // gate above still covers it.
      return getAgentReport(input.publishRequestId, input.reportId);
    }),

  /**
   * AGENTIC MOD CODE-REVIEW — every run of a request, newest first (model, status, times, cost),
   * for the panel's report picker. Gated IDENTICALLY to getAgentReview.
   */
  listAgentReviews: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(agentReviewRequestSchema)
    .query(async ({ ctx, input }) => {
      // Moderator, then the request's lane flag (on-site or connect): one gate for every
      // agent-review procedure.
      const { assertAgentReviewAccess } = await import(
        '~/server/services/blocks/agent-review-lane'
      );
      await assertAgentReviewAccess(ctx.user, input.publishRequestId);
      const { listAgentReports } = await import(
        '~/server/services/blocks/app-review-report.service'
      );
      return listAgentReports(input.publishRequestId);
    }),

  /**
   * AGENTIC MOD CODE-REVIEW — the models a re-run can be dispatched on: OpenRouter's
   * tool-capable models within the input-price ceiling, with their prices (cached server-side). Gated IDENTICALLY to
   * startAgentReview, on the request the moderator is reviewing. When OpenRouter cannot be
   * reached this answers `available: false` rather than failing, so the picker can say so; a
   * chosen model cannot be priced then, and startAgentReview refuses it (the default still runs).
   */
  getAgentReviewModels: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(agentReviewRequestSchema)
    .query(async ({ ctx, input }) => {
      // Moderator, then the request's lane flag (on-site or connect): one gate for every
      // agent-review procedure.
      const { assertAgentReviewAccess } = await import(
        '~/server/services/blocks/agent-review-lane'
      );
      await assertAgentReviewAccess(ctx.user, input.publishRequestId);
      const { getPickableAgentReviewModels } = await import(
        '~/server/services/blocks/agent-review-models.service'
      );
      try {
        // Only models within the input-price ceiling (the start refuses the rest anyway).
        return { available: true, models: await getPickableAgentReviewModels() };
      } catch (err) {
        logToAxiom({
          name: 'app-blocks.review.agent-models',
          type: 'warning',
          message: 'could not load the OpenRouter model list',
          error: safeError(err),
        });
        return { available: false, models: [] };
      }
    }),

  /**
   * MOD REVIEW SANDBOX — MANUAL teardown of a single review preview (also how a
   * queued automatic preview is dropped from the queue). Deletes the
   * per-request review k8s resources (label-scoped) AND clears the DB preview
   * state so the request reverts to "no preview". Same mod-only flag gate as
   * previewRequest.
   */
  teardownPreview: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(teardownPreviewSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Review previews are restricted to civitai team');
      }
      const { isAppBlocksReviewSandboxEnabled } = await import('~/server/services/app-blocks-flag');
      if (!(await isAppBlocksReviewSandboxEnabled({ user: ctx.user }))) {
        throw throwAuthorizationError('The review sandbox is not enabled');
      }
      const { teardownPreview } = await import('~/server/services/blocks/publish-request.service');
      try {
        return await teardownPreview({ publishRequestId: input.publishRequestId });
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
    }),

  /**
   * MOD REVIEW SANDBOX — list the currently-active (and queued) review previews
   * (global across all mods) + the build cap and slots held, for the "Active
   * previews" panel. Same mod-only
   * flag gate as previewRequest; no input.
   */
  listActivePreviews: moderatorProcedure.use(enforceAppBlocksFlag).query(async ({ ctx }) => {
    if (!ctx.user?.isModerator) {
      throw throwAuthorizationError('Review previews are restricted to civitai team');
    }
    const { isAppBlocksReviewSandboxEnabled } = await import('~/server/services/app-blocks-flag');
    if (!(await isAppBlocksReviewSandboxEnabled({ user: ctx.user }))) {
      throw throwAuthorizationError('The review sandbox is not enabled');
    }
    const { listActiveReviewPreviews } = await import(
      '~/server/services/blocks/publish-request.service'
    );
    try {
      return await listActiveReviewPreviews();
    } catch (err) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: (err as Error).message,
        cause: err,
      });
    }
  }),

  /**
   * Approve a pending publish request: pre-creates the OauthClient +
   * app_blocks row (first version), commits the bundle to Forgejo in a
   * single atomic commit, and lets the existing git-push webhook fire
   * the Tekton build chain.
   */
  approveRequest: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(approveRequestSchema)
    .mutation(async ({ ctx, input }) => {
      const { approveRequest } = await import('~/server/services/blocks/publish-request.service');
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Approving publish requests is restricted to civitai team');
      }
      const { isAgentReviewLaneEnabled } = await import(
        '~/server/services/blocks/agent-review-lane'
      );
      const agentReviewRequired = await isAgentReviewLaneEnabled(input.publishRequestId, {
        user: ctx.user,
      });
      try {
        return await approveRequest({
          publishRequestId: input.publishRequestId,
          reviewerUserId: ctx.user.id,
          approvalNotes: input.approvalNotes,
          mediaSplit: input.mediaSplit,
          holdOverrideReason: input.holdOverrideReason,
          holdOverrideIds: input.holdOverrideIds,
          agentReviewRequired,
          agentReviewOverrideReason: input.agentReviewOverrideReason,
        });
      } catch (err) {
        throw new TRPCError({
          code:
            (err as Error).name === 'PublishRequestHeldError' ||
            (err as Error).name === 'ReviewBuildNotVerifiedError'
              ? 'PRECONDITION_FAILED'
              : 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
    }),

  /**
   * Review holds: a moderator's or agent's open check on an app. While one is open, approving any
   * pending request for the app is refused unless the approve carries an override reason.
   */
  placePublishRequestHold: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(placePublishRequestHoldSchema)
    .mutation(async ({ ctx, input }) => {
      const { dbWrite } = await import('~/server/db/client');
      const { placeHold } = await import('~/server/services/blocks/publish-request-holds.service');
      try {
        return await dbWrite.$transaction((tx) =>
          placeHold(tx, { ...input, actorUserId: ctx.user.id })
        );
      } catch (err) {
        throw mapHoldError(err);
      }
    }),

  clearPublishRequestHold: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(clearPublishRequestHoldSchema)
    .mutation(async ({ ctx, input }) => {
      const { dbWrite } = await import('~/server/db/client');
      const { clearHold } = await import('~/server/services/blocks/publish-request-holds.service');
      try {
        await clearHold(dbWrite, { ...input, actorUserId: ctx.user.id });
        return { ok: true as const };
      } catch (err) {
        throw mapHoldError(err);
      }
    }),

  listPublishRequestHolds: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(listPublishRequestHoldsSchema)
    .query(async ({ input }) => {
      const { dbWrite } = await import('~/server/db/client');
      const { listHoldsBySlug } = await import(
        '~/server/services/blocks/publish-request-holds.service'
      );
      return listHoldsBySlug(dbWrite, input.slugs, { includeCleared: input.includeCleared });
    }),

  /**
   * One-shot W1 migration: backfill a publish_request row for an existing
   * live app whose first version predates this flow. Pulls the current
   * Forgejo state into a fresh ZIP, uploads to MinIO, inserts a
   * status='approved' row linked to the existing app_blocks entry.
   * Idempotent at the (slug, bundleSha256) level.
   */
  backfillPublishRequest: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(backfillPublishRequestSchema)
    .mutation(async ({ ctx, input }) => {
      const { backfillPublishRequest } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Backfill is restricted to civitai team');
      }
      try {
        return await backfillPublishRequest({
          slug: input.slug,
          reviewerUserId: ctx.user.id,
          approvalNotes: input.approvalNotes,
        });
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
    }),

  /**
   * F-E E5 autogen — moderator-only backfill of autogenerated marketplace
   * screenshots for EXISTING approved apps that lack any. The deploy-success
   * hook only fires autogen on a NEW deploy; this lets a mod populate the
   * CURRENT catalog without waiting for each app to redeploy.
   *
   * Best-effort + serialised (verify-runner is single-replica). Returns a
   * per-app summary. Gated like the other mod management procs: moderatorProcedure
   * + the isModerator belt + enforceAppBlocksFlag (dark behind the flag).
   */
  backfillScreenshots: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(z.object({ limit: z.number().int().min(1).max(200).optional() }))
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Screenshot backfill is restricted to civitai team');
      }
      // DISABLED (no-op) — `backfillMissingScreenshots` short-circuits while
      // `BLOCK_SCREENSHOT_AUTOGEN_ENABLED` is false. It captured the standalone
      // `<slug>.<APPS_DOMAIN>` URL, which only renders a waiting-for-host
      // skeleton (blocks need the host `BLOCK_INIT` postMessage), so it only ever
      // produced useless skeleton screenshots. Real screenshots come from
      // creator/dev upload (or a future in-host `/apps/run/<slug>` capture). Proc
      // retained so re-enabling is a one-line flip of the const.
      const { backfillMissingScreenshots } = await import(
        '~/server/services/blocks/autogenerate-screenshot.service'
      );
      return backfillMissingScreenshots({ limit: input.limit });
    }),

  /**
   * App Store Listings (W13 P0) — moderator-only backfill. Creates one
   * store-facing AppListing per existing approved AppBlock (on-site + the #2821
   * external-link off-site rows). Idempotent on appBlockId; DARK (writes only
   * app_listings, read by nothing in the running image). `dryRun` previews the
   * counts without writing. Gated like the other mod-management procs.
   */
  backfillAppListings: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        limit: z.number().int().min(1).max(1000).optional(),
        dryRun: z.boolean().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Listing backfill is restricted to civitai team');
      }
      const { backfillAppListings } = await import(
        '~/server/services/blocks/app-listing-backfill.service'
      );
      return backfillAppListings({ limit: input.limit, dryRun: input.dryRun });
    }),

  /**
   * ONE-OFF moderator-only backfill — flip every EXISTING in-review snapshot
   * repo to private (#3498). New snapshots are created private, but the create
   * call is idempotent on an existing repo, so pre-change snapshots keep their
   * original visibility until this walks the org and patches them.
   *
   * 🔴 A human must run this ONCE for the privacy fix to be complete. Safe to
   * re-run: already-private repos are skipped, a vanished repo counts `missing`,
   * and per-repo failures are collected rather than thrown. `dryRun` reports
   * exactly which slugs a real run would touch without changing anything.
   */
  backfillReviewRepoPrivacy: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        limit: z.number().int().min(1).max(1000).optional(),
        dryRun: z.boolean().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError(
          'Review snapshot privacy backfill is restricted to civitai team'
        );
      }
      const { backfillReviewRepoPrivacy } = await import(
        '~/server/services/blocks/review-repo-privacy.service'
      );
      return backfillReviewRepoPrivacy({ limit: input.limit, dryRun: input.dryRun });
    }),

  /**
   * ONE-OFF, RE-RUNNABLE moderator-only backfill — give every fork (approved, or still being built
   * in App Assistant) a source repo (`civitai-apps-src/<slug>`), seeded from its latest approved
   * snapshot (or, for a fork with no version yet, from the parent's approved commit its sandbox was
   * seeded from). A slug that has one is skipped before any write, so a second run writes nothing.
   * `dryRun` lists what a real run would create, reading only the database and the fork sessions.
   * See `backfillAppSourceRepos`.
   */
  backfillAppSourceRepos: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        limit: z.number().int().min(1).max(1000).optional(),
        dryRun: z.boolean().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Source repo backfill is restricted to civitai team');
      }
      const { backfillAppSourceRepos } = await import(
        '~/server/services/blocks/app-source-repo.service'
      );
      return backfillAppSourceRepos({ limit: input.limit, dryRun: input.dryRun });
    }),

  /**
   * Reject a pending publish request. Reason is required
   * (≥`PUBLISH_REJECTION_REASON_MIN` — the shared `OFFSITE_MOD_REASON_MIN`, 3 —
   * chars) and shown to the dev inline on /apps/my-submissions.
   */
  rejectRequest: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(rejectRequestSchema)
    .mutation(async ({ ctx, input }) => {
      const { rejectRequest } = await import('~/server/services/blocks/publish-request.service');
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Rejecting publish requests is restricted to civitai team');
      }
      try {
        await rejectRequest({
          publishRequestId: input.publishRequestId,
          reviewerUserId: ctx.user.id,
          rejectionReason: input.rejectionReason,
        });
      } catch (err) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: (err as Error).message,
          cause: err,
        });
      }
      return { ok: true };
    }),

  /**
   * MOD-ONLY: re-fire the Tekton build for an ALREADY-APPROVED publish request
   * whose build never started (the STRANDED case: `approveRequest` committed the
   * approval and then threw inside `triggerBuild`, leaving `deploy_state` null
   * forever) or whose build/deploy failed.
   *
   * 🔴 The commit sha is read from the DB row — the input carries NO sha, so a
   * caller cannot name an arbitrary/unreviewed commit to build and deploy. See
   * `retriggerBuildSchema` and the service's supersede guard.
   *
   * MOD-ONLY IS A DELIBERATE CHOICE, not an oversight: owner self-service would
   * need its own abuse controls and a build-capacity budget. The app's team instead
   * sees the failure on the listing's History tab (`ListingHistoryPanel`): a
   * headline, a best-effort cause, the build-log excerpt, and — for anything that
   * is not their code to fix — guidance to contact us rather than resubmit.
   */
  retriggerBuild: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(retriggerBuildSchema)
    .mutation(async ({ ctx, input }) => {
      const { retriggerBuild } = await import('~/server/services/blocks/publish-request.service');
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Re-triggering builds is restricted to civitai team');
      }
      try {
        return await retriggerBuild({
          publishRequestId: input.publishRequestId,
          // Bound to the SESSION user — never client-supplied. Also the rate-limit
          // subject, so a mod cannot spend another mod's quota.
          reviewerUserId: ctx.user.id,
        });
      } catch (err) {
        if (err instanceof TRPCError) throw err;
        const serviceCode = err instanceof Error ? (err as { code?: unknown }).code : undefined;
        if (serviceCode === 'RATE_LIMITED') {
          throwRateLimited(
            rateLimitMetaOfServiceError(err) ?? appRateLimitMeta('apps.build-retrigger', 60),
            (err as Error).message
          );
        }
        const code =
          serviceCode === 'NOT_FOUND'
            ? 'NOT_FOUND'
            : // A build-service outage is OUR fault, not a malformed request —
            // reporting it as a 400 mislabels an incident as user error (and
            // keeps it off the server-fault error board).
            serviceCode === 'TRIGGER_FAILED'
            ? 'INTERNAL_SERVER_ERROR'
            : 'BAD_REQUEST';
        throw new TRPCError({ code, message: (err as Error).message, cause: err });
      }
    }),

  /**
   * Developer-facing list: every publish request submitted by the current
   * viewer, plus every staff submit made on their behalf for an app they own
   * (labelled by `staffSubmission`), newest first. No in-repo client calls this procedure since
   * /apps/my-submissions merged into the My apps list (it now redirects); the REST mirror
   * `/api/v1/blocks/submissions` serves the list. Returns the rejection reason inline so the dev
   * sees mod feedback without a second round-trip.
   */
  listMyPublishRequests: appDeveloperProcedure.use(enforceAppBlocksFlag).query(async ({ ctx }) => {
    if (!ctx.user) return [];
    const viewerId = ctx.user.id;
    const select = {
      id: true,
      appBlockId: true,
      slug: true,
      version: true,
      status: true,
      submittedAt: true,
      reviewedAt: true,
      rejectionReason: true,
      approvalNotes: true,
      // Phase 2 build/deploy lifecycle, surfaced on /apps/my-submissions.
      deployState: true,
      deployDetail: true,
      deployUpdatedAt: true,
      fileSummary: true,
      manifestDiffSummary: true,
      appBlock: {
        select: {
          id: true,
          // W13 P4: `hasPage` for the Open-live run-page link (does the manifest
          // declare a launchable page). PUBLIC subset only — never the raw manifest.
          manifest: true,
          contentRating: true,
          _count: { select: { userSubscriptions: true } },
        },
      },
    } as const;
    // A STAFF SUBMIT ON THE VIEWER'S BEHALF (`fileSummary.onBehalf`): its submitter is the
    // moderator, but the version is the viewer's app's, so it is listed for them too.
    // 🔴 Gated on BOTH the app's current owner (the block's OAuth client) and the owner the
    // request recorded, in the query and again on the rows, so no other app's request can reach
    // this list.
    const onBehalfForViewer = async () => {
      const ownApps = await dbRead.appBlock.findMany({
        where: { app: { userId: viewerId } },
        select: { id: true },
      });
      const ownAppIds = ownApps.map((b: { id: string }) => b.id);
      if (ownAppIds.length === 0) return { ownAppIds, rows: [] };
      const rows = await dbRead.appBlockPublishRequest.findMany({
        where: {
          appBlockId: { in: ownAppIds },
          submittedByUserId: { not: viewerId },
          fileSummary: { path: ['onBehalf', 'ownerUserId'], equals: viewerId },
        },
        orderBy: { submittedAt: 'desc' },
        take: 100,
        select,
      });
      return { ownAppIds, rows };
    };
    const [submitted, onBehalfOfViewer] = await Promise.all([
      dbRead.appBlockPublishRequest.findMany({
        where: { submittedByUserId: viewerId },
        orderBy: { submittedAt: 'desc' },
        take: 100,
        select,
      }),
      onBehalfForViewer(),
    ]);
    const seen = new Set(submitted.map((r: { id: string }) => r.id));
    const ownAppIds = new Set(onBehalfOfViewer.ownAppIds);
    const rows = [
      ...submitted,
      ...onBehalfOfViewer.rows.filter(
        (r: { id: string; appBlockId: string | null; fileSummary: unknown }) =>
          !seen.has(r.id) &&
          r.appBlockId !== null &&
          ownAppIds.has(r.appBlockId) &&
          readOnBehalf(r.fileSummary)?.ownerUserId === viewerId
      ),
    ]
      .sort(
        (a: { submittedAt: Date }, b: { submittedAt: Date }) =>
          new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime()
      )
      .slice(0, 100);
    // Flatten _count onto each row so the UI doesn't have to dig through
    // the relation. Pending-first-version + withdrawn-first-version rows
    // have no appBlock (FK is set on approve) — surface null so the UI
    // can render "—".
    //
    // Post kill_per_model_installs: model installs are subscription rows
    // with target_model_ids populated. Compute the pinned-install count
    // via a second targeted query rather than over-fetching subs.
    type RawRow = (typeof rows)[number];
    const appBlockIds = rows
      .map((r: RawRow) => r.appBlock?.id)
      .filter((id: string | undefined): id is string => !!id);
    const pinnedCounts = appBlockIds.length
      ? (
          (await dbRead.blockUserSubscription.groupBy({
            by: ['appBlockId'],
            where: {
              appBlockId: { in: appBlockIds },
              scope: 'publisher_all_my_models',
              slotId: { not: null },
            },
            _count: { _all: true },
          })) as unknown as Array<{ appBlockId: string; _count: { _all: number } }>
        ).reduce<Record<string, number>>((acc, row) => {
          acc[row.appBlockId] = row._count._all;
          return acc;
        }, {})
      : {};

    // W13 P4 (owner controls): resolve the backing on-site `AppListing` (1:1 with
    // the AppBlock — `AppListing.appBlockId`) for each row so the UI reads the TRUE
    // live/removed listing state. A publish request stays `approved` after an owner
    // unpublish, so the request status alone can't tell live from owner-hidden. One
    // batched findMany (NOT per-row) keyed by appBlockId.
    // The listing projection both queries below select — the keyed backing listing and the
    // pre-approval draft — so the two feed `computeListingProblems` identically.
    const listingSelect = {
      id: true,
      appBlockId: true,
      slug: true,
      status: true,
      kind: true,
      iconId: true,
      coverId: true,
      description: true,
      tagline: true,
      category: true,
      contentRating: true,
      // Filtered COUNT — only screenshots whose Image is still live. A row
      // whose Image was deleted (imageId → null via onDelete: SetNull) has
      // no displayable asset, so it must not inflate the count, else the
      // `no-screenshots` warning is a false-negative. Matches the
      // authoritative asset gate: `screenshots.filter(s => s.imageId != null)`
      // in app-listing-assets.service.ts (buildAssetStatus).
      _count: { select: { screenshots: { where: { imageId: { not: null } } } } },
    } as const;
    type ProjectedListing = {
      id: string;
      appBlockId: string | null;
      slug?: string;
      status: string;
      kind: ListingProblemKind;
      iconId: number | null;
      coverId: number | null;
      description: string | null;
      tagline: string | null;
      category: string | null;
      contentRating?: string | null;
      _count: { screenshots: number };
    };
    const listingByBlockId = new Map<string, ProjectedListing>();

    // Pre-approval draft of an unkeyed pending/rejected first version (no AppBlock until
    // approve). Uses approveRequest's draftTransitionWhere so we flag the listing approve
    // will transition, never another user's draft on a released slug. Read only for
    // pending/rejected rows (a withdrawn first version keeps its draft too; this read does not
    // cover it). Feeds `problems` ONLY:
    // appListingId/listingStatus drive owner unpublish/republish, which a draft is not
    // eligible for.
    const readsDraft = (r: RawRow) =>
      !r.appBlock?.id && (r.status === 'pending' || r.status === 'rejected');
    const draftSlugs = [...new Set(rows.filter(readsDraft).map((r: RawRow) => r.slug))];
    const draftBySlug = new Map<string, ProjectedListing>();
    if (draftSlugs.length) {
      const { draftTransitionWhere } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      const userId = ctx.user.id;
      const drafts = (await dbRead.appListing.findMany({
        where: {
          OR: draftSlugs.map((slug) => draftTransitionWhere({ slug, submittedByUserId: userId })),
        },
        select: listingSelect,
      })) as ProjectedListing[];
      for (const d of drafts) if (d.slug) draftBySlug.set(d.slug, d);
    }

    if (appBlockIds.length) {
      const listings = (await dbRead.appListing.findMany({
        where: { appBlockId: { in: appBlockIds }, kind: 'onsite' },
        select: listingSelect,
      })) as ProjectedListing[];
      for (const l of listings) {
        if (l.appBlockId) listingByBlockId.set(l.appBlockId, l);
      }
    }
    // The scan dimension of `problems` (blocked / still-scanning media), batched over every
    // listing the page reports on, as /apps/mine reads it.
    const { loadListingAssetScansBatch } = await import(
      '~/server/services/blocks/listing-asset-scans'
    );
    const problemListings = [
      ...new Map(
        [...listingByBlockId.values(), ...draftBySlug.values()].map((l) => [l.id, l])
      ).values(),
    ];
    const scansByListingId = await loadListingAssetScansBatch(
      problemListings.map((l) => ({ id: l.id, iconId: l.iconId, coverId: l.coverId }))
    );
    // The trust-link nudge's inputs, for the KEYED listings only: their columns are what the
    // store shows (synced from the approved manifest). A pre-approval draft carries no links
    // until approve copies them from the manifest, so its links are reported as unknown rather
    // than as missing — the submit's own readiness reads the submitted manifest instead.
    const { readListingProblemLinkMaps } = await import(
      '~/server/services/blocks/app-listing-issue-tracker.service'
    );
    const linkMaps = await readListingProblemLinkMaps(
      [...listingByBlockId.values()].map((l) => l.id),
      dbRead
    );

    // For every REMOVED backing listing, its MOST-RECENT STATUS-CHANGING moderation-event
    // action — so the UI distinguishes an owner-hidden listing (last event
    // `owner-unpublish` → Republish-eligible) from a moderator takedown (last event
    // `delist`/`purge` → Republish FORBIDDEN, shown as "removed by a moderator"). Batched
    // `distinct` + `orderBy desc` (ONE query, latest per listing), only over removed
    // listings — mirrors the off-site `listMySubmissions` approach.
    //
    // 🔴 FILTERED TO THE STATUS-CHANGING SET, FROM THE SHARED CONSTANT. An unfiltered read
    // here answers a DIFFERENT question from the server gate (`republishOwnListing` and the
    // author edit paths, which all route through `readLastModerationAction`), and the two
    // disagree the moment a state-neutral event lands on top: a moderator's `message-owner`
    // ("fix X and republish") is newest, the client maps "not owner-unpublish" to
    // `mod-removed`, and /apps/mine tells the owner a moderator removed a listing the server
    // would happily republish — killing the repair loop this feature exists for. `claim`,
    // `report-resolve` and `report-dismiss` do the same. One spelling of the set.
    const removedListingIds = [...listingByBlockId.values()]
      .filter((l) => l.status === 'removed')
      .map((l) => l.id);
    const lastEvents = removedListingIds.length
      ? await dbRead.appListingModerationEvent.findMany({
          where: {
            appListingId: { in: removedListingIds },
            action: { in: [...LISTING_STATUS_CHANGING_MODERATION_ACTIONS] },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          distinct: ['appListingId'],
          select: { appListingId: true, action: true },
        })
      : [];
    const lastActionByListingId = new Map(
      lastEvents
        .filter((e): e is { appListingId: string; action: string } => e.appListingId != null)
        .map((e) => [e.appListingId, e.action])
    );

    type RowWithCount = (typeof rows)[number];
    return rows.map((r: RowWithCount) => {
      const counts = r.appBlock?._count;
      const appBlockId = r.appBlock?.id;
      const manifest = r.appBlock?.manifest;
      const { appBlock: _drop, ...rest } = r;
      // userSubscriptionCount keeps the historical meaning ("blanket +
      // pinned subscriptions for this app"); modelInstallCount is the
      // pinned-subscription subset, mirroring what the pre-migration
      // model_block_installs row count meant.
      const totalSubs = counts?.userSubscriptions ?? null;
      const pinnedCount = appBlockId ? pinnedCounts[appBlockId] ?? 0 : null;
      const listing = appBlockId ? listingByBlockId.get(appBlockId) : undefined;
      // The listing the completeness advisory describes: the keyed backing listing, or —
      // for an unkeyed pending/rejected first version — its pre-approval draft (see the
      // `draftBySlug` note above).
      const problemsListing = listing ?? (readsDraft(r) ? draftBySlug.get(r.slug) : undefined);
      return {
        ...rest,
        // 🔴 The author's own view: a review boot check is reduced to a fixed reason, never the
        // app's own output (`redactDeployDetailForAuthor`, the one author-facing redaction).
        deployDetail: redactDeployDetailForAuthor(rest.deployDetail),
        modelInstallCount: pinnedCount,
        userSubscriptionCount: totalSubs,
        // The backing on-site listing id (owner unpublish/republish/history target)
        // + its TRUE lifecycle status, and — for a removed listing — the last mod
        // action (owner-hidden vs mod-removed). Null when no backing listing exists
        // (e.g. a pending first-version request, or a pre-W13 backfill gap).
        appListingId: listing?.id ?? null,
        listingStatus: listing?.status ?? null,
        lastModerationAction: listing ? lastActionByListingId.get(listing.id) ?? null : null,
        // Advisory listing-completeness problems (missing assets + empty key
        // fields) — the same `computeListingProblems` /apps/mine runs over the same
        // listing. Empty only when there is no listing row at all (a legacy pending
        // request from before draft-at-submit, or a draft create that failed).
        problems: problemsListing
          ? computeListingProblems(
              listingProblemInput(problemsListing, {
                kind: problemsListing.kind,
                appRating: r.appBlock?.contentRating,
                assetScans: scansByListingId.get(problemsListing.id) ?? [],
                links: listing ? listingProblemLinksFrom(listing.id, linkMaps) : {},
              })
            ).problems
          : [],
        // Whether the manifest declares a launchable page (drives the Open-live →
        // /apps/run/<slug> vs standalone-origin vs model-slot branching). PUBLIC
        // subset only.
        hasPage: !!toPublicBlockManifest(manifest).hasPage,
        // A staff submit on the owner's behalf: who filed it, for the "Staff submission" label.
        staffSubmission: staffSubmissionOf(rest.fileSummary),
      };
    });
  }),

  /**
   * W5 v0 — reflection surface for /apps/activity. One row per app the
   * current user has either installed on a model OR subscribed to. Counts
   * + scope intersections derived from existing tables (no grant schema
   * yet — that's W5 v1). See user-app-surface.service.ts for shape.
   */
  // GA-relax (gotcha #66, manage-page half): own-data reflection query scoped
  // to ctx.user.id. moderator→protected + the appBlocks flag below. The
  // /apps/activity page already gates per-user on features.appBlocks, so the
  // old moderator gate just broke this tab for non-mods on flag-public surfaces.
  listMyScopeGrants: protectedProcedure.use(enforceAppBlocksFlag).query(async ({ ctx }) => {
    if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) return [];
    if (!ctx.user) return [];
    const { listMyScopeGrants } = await import('~/server/services/blocks/user-app-surface.service');
    return listMyScopeGrants(ctx.user.id);
  }),

  /**
   * W5 v0 — chronological feed of `block_buzz_attribution` rows where the
   * current user is the spender (NOT the app owner). Powers the activity
   * panel on /apps/activity so users can audit what apps have spent
   * Buzz on their behalf.
   *
   * Cursor pagination by id (createdAt desc, id desc tiebreak); cap 100
   * to keep the payload bounded.
   */
  // GA-relax (gotcha #66): own-data activity feed scoped to ctx.user.id below.
  listMyAppActivity: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().max(64).optional(),
        // Optional per-app drill-down ("what has THIS app spent on my behalf")
        // for the run-frame Permissions & activity drawer. Mirrors
        // listMyScopeInvocations so the per-app Buzz feed paginates server-side.
        appBlockId: z.string().min(1).max(64).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        return { items: [], nextCursor: null };
      }
      if (!ctx.user) return { items: [], nextCursor: null };
      const { listMyAppActivity } = await import(
        '~/server/services/blocks/user-app-surface.service'
      );
      return listMyAppActivity({
        userId: ctx.user.id,
        limit: input.limit,
        cursor: input.cursor,
        appBlockId: input.appBlockId,
      });
    }),

  /**
   * Set or clear the version pin on a single subscription. NULL version
   * reverts to "latest" (host loads the AppBlock's current manifest); a
   * semver string pins to that version's manifest from `app_block
   * _publish_requests`. Service validates ownership + version existence;
   * this proc is the thin tRPC wrapper.
   *
   * Identifying the target row by the subscription's `id` (not the
   * blockInstanceId) — blanket subscriptions don't have a blockInstance
   * Id, and the management UI on /apps/activity reads `id` off the
   * SubscriptionRecord directly.
   */
  // GA-relax (gotcha #66): own-data management action. moderator→protected +
  // flag below; the service throws 'not the subscription owner' when
  // sub.userId !== caller, so a non-mod can only pin a version on their own sub.
  setSubscriptionPinnedVersion: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        subscriptionId: z.string().min(1).max(64),
        version: z.string().min(1).max(64).nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_SETTINGS_REFUSED);
      const { setSubscriptionPinnedVersion } = await import(
        '~/server/services/blocks/user-app-surface.service'
      );
      return setSubscriptionPinnedVersion({
        userId: ctx.user!.id,
        subscriptionId: input.subscriptionId,
        version: input.version,
      });
    }),

  /**
   * A6 — re-consent. The host surfaces `needs_consent` (from the block-token
   * response) with the scopes the app's approved manifest declares but the user
   * hasn't granted; on user accept, this records the grant so the next minted
   * token carries those scopes.
   *
   * The granted set is intersected server-side with the app's CURRENT approved
   * manifest∩approvedScopes — the client can only consent to scopes the app
   * actually declares + the mod approved (a malicious host can't grant itself
   * scopes the manifest never asked for). Additive: prior grants persist.
   */
  // Un-gated from moderatorProcedure → protectedProcedure (authenticated, not
  // moderator) + the appBlocks feature-flag check below. Consent is the
  // VIEWER's OWN action, so a logged-in non-mod viewer must be able to grant the
  // scopes their block needs (e.g. ai:write:budgeted) once the flag is public —
  // the old moderator gate meant a non-mod could never consent, so the block
  // could never spend their buzz. The grant stays bounded to the app's approved
  // manifest ∩ approvedScopes ceiling below, and writes only the caller's own
  // grant row.
  grantScopes: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64),
        scopes: z.array(z.string().min(1).max(64)).min(1).max(32),
        /**
         * The per-UTC-day Buzz ceiling the viewer sets for THIS app, captured at
         * consent time. Bounded above by the platform's own per-user daily cap: a
         * larger number could never bind, so accepting one would be storing a value
         * that means nothing.
         *
         * THREE STATES, and they are all distinct:
         *   - a number → set/replace the budget
         *   - `null`   → explicitly clear it (back to platform-cap-only)
         *   - OMITTED  → leave any stored budget untouched
         * The last is what keeps a re-consent for an unrelated scope from silently
         * wiping a limit the user set. See `recordScopeGrant`.
         */
        buzzBudgetPerDay: z
          .number()
          .int()
          .min(BLOCK_CONSENT_BUDGET_MIN_PER_DAY)
          .max(BLOCK_CONSENT_BUDGET_MAX_PER_DAY)
          .nullable()
          .optional(),
        /**
         * With `apps:storage:import`: the imports the consent modal DISPLAYED (from
         * `getStorageImports`). The grant records exactly these, and only when they equal the
         * approved manifest's current imports — a version approved while the prompt was open
         * is refused, never recorded as consented to.
         */
        storageImports: z
          .array(
            z.object({
              from: z.string().regex(APP_STORAGE_IMPORT_FROM_RE),
              collections: z
                .array(z.string().regex(APP_STORAGE_COLLECTION_NAME_RE))
                .min(1)
                .max(APP_STORAGE_MAX_IMPORT_COLLECTIONS),
              access: z.enum(APP_STORAGE_IMPORT_ACCESS),
            })
          )
          .max(APP_STORAGE_MAX_IMPORTS)
          .optional(),
        /**
         * The blockId of a SOURCE app `appBlockId` imports from: the viewer grants
         * `apps:storage:publish` to that source, for this app's writes there (the block asked with
         * `REQUEST_CONSENT { scopes: ['apps:storage:publish'], from }`). `scopes` must then be
         * exactly that scope, with no budget or imports; see `grantImportSourcePublish` for which
         * sources qualify.
         */
        from: z.string().regex(APP_STORAGE_IMPORT_FROM_RE).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const staff =
        ctx.impersonatedBy != null
          ? await (
              await import('~/server/services/blocks/staff-act-as.service')
            ).admitStaffActAsGrant(ctx, input, APP_PERMISSIONS_REFUSED)
          : null;
      if (!ctx.features.appBlocks) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Apps are not available to this account',
        });
      }
      if (
        input.from !== undefined &&
        (input.scopes.some((s) => s !== APP_STORAGE_PUBLISH_SCOPE) ||
          input.buzzBudgetPerDay !== undefined ||
          input.storageImports !== undefined)
      ) {
        const { SOURCE_PUBLISH_ONLY_MESSAGE } = await import(
          '~/server/services/apps/storage-import-grant.service'
        );
        throw new TRPCError({ code: 'BAD_REQUEST', message: SOURCE_PUBLISH_ONLY_MESSAGE });
      }
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: { status: true, manifest: true, approvedScopes: true, version: true },
      });
      if (!block) throw throwNotFoundError('App block not found');
      if (block.status !== 'approved') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'App block is not approved' });
      }
      if (input.from !== undefined) {
        const { grantImportSourcePublish } = await import(
          '~/server/services/apps/storage-import-grant.service'
        );
        const { source, revokedScopesAfterClear } = await grantImportSourcePublish({
          userId: ctx.user!.id,
          consumer: {
            id: input.appBlockId,
            manifest: block.manifest,
            approvedScopes: block.approvedScopes,
          },
          from: input.from,
          host: ctx.req?.headers?.host ?? '',
        });
        await afterPromptedGrant(
          ctx.user!.id,
          source.id,
          source.manifest,
          revokedScopesAfterClear,
          false
        );
        return { ok: true, granted: [APP_STORAGE_PUBLISH_SCOPE], buzzBudgetPerDay: undefined };
      }
      // Ceiling = manifest.scopes ∩ approvedScopes, via the SHARED `effectiveBlockScopes`
      // helper — the same rule, from the same module, as `getInstallConfig`'s install-time
      // disclosure, `BlockRegistry.recordInstallConsent`'s grant set, and the permissions tab
      // (`listMyScopeGrants`). The user may only consent to scopes inside that ceiling;
      // anything else is dropped. Membership is all this site needs, so the helper's order and
      // de-duplication are not observable here.
      const ceiling = new Set(
        effectiveBlockScopes(block.manifest as { scopes?: unknown }, block.approvedScopes)
      );
      const toGrant = input.scopes.filter((s) => ceiling.has(s));
      if (toGrant.length === 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'none of the requested scopes are within the app’s approved manifest',
        });
      }
      if (staff) {
        const { grantStaffActAs } = await import('~/server/services/blocks/staff-act-as.service');
        return grantStaffActAs(staff, input.appBlockId, toGrant);
      }
      // ── The consent budget only means anything alongside `ai:write:budgeted`:
      // that is the ONLY scope in the vocabulary that can spend Buzz, so a budget
      // without it bounds nothing. When it is sent without that scope being GRANTED
      // (neither in this call nor already on the row) we IGNORE it rather than
      // erroring.
      //
      // WHY IGNORE AND NOT REJECT. The natural client shape is one consent dialog
      // that always sends its budget field, and the scopes vary by what the app
      // asked for. Erroring would make a perfectly reasonable client fail on a
      // request that asks for nothing improper, and the failure mode of ignoring is
      // benign: nothing is stored, so nothing later reads a budget that bounds
      // nothing. It is NOT silently dropped from the user's point of view either —
      // `listMyScopeGrants` reports the stored value, so a budget that was ignored
      // simply does not appear.
      //
      // NOTE the ORDER: this reads the CURRENT grant, so consenting to a budget in
      // the same call that grants `ai:write:budgeted` works (the scope is in
      // `toGrant`), and so does raising a budget on an app that already holds it.
      const { recordScopeGrant, getGrantedScopes, getConsentBuzzBudget, recordConsentLimitChange } =
        await import('~/server/services/blocks/scope-grant.service');
      // A budget above the user's plan default is stored as the plan default: that cap applies
      // anyway (the daily Buzz cap across apps, and an OAuth app's consent mirror).
      const buzzBudgetPerDay =
        input.buzzBudgetPerDay == null
          ? input.buzzBudgetPerDay
          : Math.min(
              input.buzzBudgetPerDay,
              await oauthDefaultBuzzPerDay(ctx.user!.id, { user: ctx.user })
            );
      // `CONSENT_SPEND_SCOPE`, not the literal — along with the ELEVEN identical
      // `claims.scopes.includes(...)` spend gates elsewhere in this file.
      //
      // ⚠️ THIS COMMENT ONCE SAID "these two were the copies it was written to absorb", and
      // review counted 15 live literals still in this file against 4 uses of the constant. A
      // docblock that reads as an enumeration while covering 4 of 19 sites is worse than none,
      // because it stops the next person looking. The sweep is now done for this file's spend
      // gates; the remaining literals here are not that predicate (a tag string, a manifest
      // key, a scope LIST member), which is why they are still spelled.
      const grantsSpend = toGrant.includes(CONSENT_SPEND_SCOPE);
      const alreadyGrantsSpend =
        !grantsSpend &&
        buzzBudgetPerDay !== undefined &&
        // 🔴 `db: 'write'` — READ THE PRIMARY, because the write below goes to the
        // primary. Off the replica this decision lags the grant it is asking about: a
        // user who consents to `ai:write:budgeted` and then raises their limit lands
        // inside the replication window, the check answers "no spend scope", and the
        // budget they just set is silently ignored. Found by the seam test in
        // blocks.router.getInstallConfig.test.ts — the scopes merged correctly (that
        // path already used the primary) while the budget alone went missing, which is
        // exactly how this would have presented in production.
        (
          await getGrantedScopes({
            userId: ctx.user!.id,
            appBlockId: input.appBlockId,
            db: 'write',
          })
        ).has(CONSENT_SPEND_SCOPE);
      const budgetIsMeaningful = grantsSpend || alreadyGrantsSpend;
      const writesBudget = buzzBudgetPerDay !== undefined && budgetIsMeaningful;
      const previousLimit = writesBudget
        ? await getConsentBuzzBudget({
            userId: ctx.user!.id,
            appBlockId: input.appBlockId,
            db: 'write',
          })
        : null;
      // `apps:storage:import`: the consent covers exactly what the prompt DISPLAYED — each source
      // app with its collections and access, one row per source. The client sends what it
      // showed; it must equal the approved manifest's imports now, or nothing is recorded.
      // Written BEFORE the scope ledger, so a refusal here (or a database without the table)
      // refuses the whole consent rather than recording a scope no source is granted for.
      if (toGrant.includes(APP_STORAGE_IMPORT_SCOPE)) {
        if (input.storageImports === undefined) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `storageImports is required to grant ${APP_STORAGE_IMPORT_SCOPE}`,
          });
        }
        const { canonicalImports, recordStorageImportGrants, resolveDeclaredImports } =
          await import('~/server/services/apps/storage-import-grant.service');
        const imports = await resolveDeclaredImports(block.manifest, {
          host: ctx.req?.headers?.host ?? '',
        });
        if (canonicalImports(input.storageImports) !== canonicalImports(imports)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message:
              'What this app can reach in other apps changed while the prompt was open. Close it and try again.',
          });
        }
        await recordStorageImportGrants({
          userId: ctx.user!.id,
          consumerAppBlockId: input.appBlockId,
          keepUnshown: imports.flatMap((i) => (i.unshownAppBlockId ? [i.unshownAppBlockId] : [])),
          grants: imports.flatMap((i) =>
            i.source
              ? [
                  {
                    sourceAppBlockId: i.source.appBlockId,
                    collections: i.collections,
                    access: i.access,
                  },
                ]
              : []
          ),
        });
      }
      const cleared = await recordScopeGrant({
        userId: ctx.user!.id,
        appBlockId: input.appBlockId,
        version: block.version ?? '',
        scopes: toGrant,
        // 🔴 A PROMPTED PATH: ONE OF THE ONLY TWO CALLERS THAT MAY PASS THIS. This one, and
        // `grantImportSourcePublish` (reached from this mutation with `from`), which passes it
        // for exactly `apps:storage:publish` in the SOURCE app the prompt named. A user who just
        // accepted a consent dialog naming these scopes is re-consenting to them, so any
        // prior per-scope revocation of exactly those scopes is lifted — and ONLY those
        // (the service computes `revoked_scopes ∖ scopes`; re-consenting to A must not
        // resurrect a revoked B). `BlockRegistry.recordInstallConsent` must NEVER pass it:
        // its scope set is the app's whole consent-gated ceiling, supplied with no prompt,
        // so honouring a clear there would let an ordinary install silently undo a revoke.
        // That asymmetry is the defect the suppression list exists to close — see
        // `revokeScopes` in scope-grant.service.ts.
        clearRevocations: true,
        // Spread, NOT `buzzBudgetPerDay: input.buzzBudgetPerDay` — the service
        // distinguishes an omitted key (leave the stored value alone) from an
        // explicit `null` (clear it), and passing `undefined` through would collapse
        // that distinction at the `in` test.
        ...(writesBudget ? { buzzBudgetPerDay } : {}),
      });
      await afterPromptedGrant(
        ctx.user!.id,
        input.appBlockId,
        block.manifest,
        cleared.revokedScopesAfterClear,
        writesBudget
      );
      if (writesBudget) {
        await recordConsentLimitChange({
          userId: ctx.user!.id,
          appBlockId: input.appBlockId,
          previousLimit,
          limit: buzzBudgetPerDay ?? null,
        });
      }
      return {
        ok: true,
        granted: toGrant,
        // Echo what was actually stored so a client can tell an ignored budget from
        // an applied one without a second round-trip.
        buzzBudgetPerDay: writesBudget ? buzzBudgetPerDay : undefined,
      };
    }),

  /**
   * The viewer's own daily Buzz limit for one app and what they have spent against it today, for
   * the host's raise dialog. `null` when there is nothing to raise: the flag is off, the app is
   * not approved, no limit is set, spending is revoked, or this viewer has read it too often.
   * `refusedRecently`: a spend was refused at the current limit in the last few minutes
   * (`markConsentLimitRefused`). It lets an app's own request open the dialog when the host did
   * not relay a refusal itself, as for a REST submitter.
   * Session only, so an app holding a block token cannot call it.
   */
  getMyAppDailyLimit: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.user!.id;
      const { isAppDailyLimitRaiseEnabled } = await import('~/server/services/app-blocks-flag');
      if (!ctx.features.appBlocks || !(await isAppDailyLimitRaiseEnabled({ user: ctx.user })))
        return null;
      if (!(await checkDailyLimitReadRateLimit(userId))) return null;
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: { status: true },
      });
      if (block?.status !== 'approved') return null;
      const [{ readConsentDailyLimit }, { wasConsentLimitRefusedRecently }] = await Promise.all([
        import('~/server/services/blocks/scope-grant.service'),
        import('~/server/services/blocks/block-buzz-cap'),
      ]);
      const limit = await readConsentDailyLimit(userId, input.appBlockId, 0);
      if (!limit) return null;
      return {
        limit: limit.limit,
        spentToday: limit.spentToday,
        refusedRecently: await wasConsentLimitRefusedRecently(
          userId,
          input.appBlockId,
          limit.limit
        ),
        confirmWithinLimitMaxJob: await readMyConfirmWithinLimit(ctx.user, input.appBlockId),
      };
    }),

  /**
   * The viewer opts in, from the confirmed-step confirm, to running this app's above-budget jobs
   * without asking while each fits what is left of their daily limit. With `buzzBudgetPerDay`, a
   * viewer who has no limit sets one in the same write. Session only; never grants a scope.
   */
  optInConfirmWithinLimit: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(enforceAppBlocksFlag)
    .input(
      z
        .object({
          appBlockId: z.string().min(1).max(64),
          // The price of the job the viewer is confirming: pricier jobs keep asking.
          maxJobBuzz: z.number().int().min(1),
          buzzBudgetPerDay: z
            .number()
            .int()
            .min(BLOCK_CONSENT_BUDGET_MIN_PER_DAY)
            .max(BLOCK_CONSENT_BUDGET_MAX_PER_DAY)
            .optional(),
        })
        .refine((v) => v.buzzBudgetPerDay === undefined || v.buzzBudgetPerDay >= v.maxJobBuzz, {
          message: 'the daily limit must cover the job',
        })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_PERMISSIONS_REFUSED);
      const userId = ctx.user!.id;
      const { isAppConfirmedStepWithinLimitEnabled } = await import(
        '~/server/services/app-blocks-flag'
      );
      if (
        !ctx.features.appBlocks ||
        !(await isAppConfirmedStepWithinLimitEnabled({ user: ctx.user }))
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'This is not available' });
      }
      if (input.maxJobBuzz > BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'above the per-job maximum' });
      }
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: { status: true, manifest: true },
      });
      if (!block) throw throwNotFoundError('App block not found');
      if (block.status !== 'approved') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'App block is not approved' });
      }
      const { optInConfirmWithinLimit, recordConsentLimitChange } = await import(
        '~/server/services/blocks/scope-grant.service'
      );
      const optedIn = await optInConfirmWithinLimit({
        userId,
        appBlockId: input.appBlockId,
        maxJob: input.maxJobBuzz,
        newLimit: input.buzzBudgetPerDay,
      });
      if (!optedIn) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Your limit for this app changed. Close this and try again.',
        });
      }
      if (input.buzzBudgetPerDay !== undefined) {
        await recordConsentLimitChange({
          userId,
          appBlockId: input.appBlockId,
          previousLimit: null,
          limit: optedIn.limit,
        });
        await mirrorBlockConsent(userId, input.appBlockId, block.manifest, 'grant');
      }
      return { limit: optedIn.limit };
    }),

  /**
   * The viewer's opt-in for one app on /apps/activity, with today's spend against the limit it
   * runs within; `null` when not opted in. Not flag-gated, so an opt-in kept through a flag
   * rollback stays visible and can be turned off.
   */
  getMyConfirmWithinLimit: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      const { readConfirmWithinLimit, readConsentDailyLimit } = await import(
        '~/server/services/blocks/scope-grant.service'
      );
      const maxJob = await readConfirmWithinLimit(ctx.user!.id, input.appBlockId, 'read');
      if (maxJob == null) return null;
      const limit = await readConsentDailyLimit(ctx.user!.id, input.appBlockId, 0);
      if (!limit) return null;
      return { maxJob, limit: limit.limit, spentToday: limit.spentToday };
    }),

  /**
   * Turns the opt-in off: from the next job on, every above-budget job asks again. Not gated on
   * any flag, so a viewer can always undo it.
   */
  optOutConfirmWithinLimit: protectedProcedure
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const { optOutConfirmWithinLimit } = await import(
        '~/server/services/blocks/scope-grant.service'
      );
      await optOutConfirmWithinLimit(ctx.user!.id, input.appBlockId);
      return { ok: true as const };
    }),

  /**
   * Raises the viewer's own daily Buzz limit for one app, from the host's dialog. Raise only, and
   * never a scope change: it refuses unless spending is granted and unrevoked right now, a limit
   * is set, and the new value is higher (`raiseConsentDailyLimit`).
   */
  raiseAppDailyLimit: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64),
        buzzBudgetPerDay: z
          .number()
          .int()
          .min(BLOCK_CONSENT_BUDGET_MIN_PER_DAY)
          .max(BLOCK_CONSENT_BUDGET_MAX_PER_DAY),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_PERMISSIONS_REFUSED);
      const userId = ctx.user!.id;
      const { isAppDailyLimitRaiseEnabled } = await import('~/server/services/app-blocks-flag');
      if (!ctx.features.appBlocks || !(await isAppDailyLimitRaiseEnabled({ user: ctx.user }))) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Raising a limit here is not available',
        });
      }
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: { status: true, manifest: true },
      });
      if (!block) throw throwNotFoundError('App block not found');
      if (block.status !== 'approved') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'App block is not approved' });
      }
      const { raiseConsentDailyLimit, recordConsentLimitChange } = await import(
        '~/server/services/blocks/scope-grant.service'
      );
      const raised = await raiseConsentDailyLimit({
        userId,
        appBlockId: input.appBlockId,
        buzzBudgetPerDay: input.buzzBudgetPerDay,
      });
      if (!raised) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Your limit for this app changed. Close this and try again.',
        });
      }
      await recordConsentLimitChange({
        userId,
        appBlockId: input.appBlockId,
        previousLimit: raised.previousLimit,
        limit: input.buzzBudgetPerDay,
      });
      // A mint only lowers the consent's limit, so the raise reaches an OAuth token only here.
      await mirrorBlockConsent(userId, input.appBlockId, block.manifest, 'grant');
      return { previousLimit: raised.previousLimit, limit: input.buzzBudgetPerDay };
    }),

  /**
   * PER-SCOPE REVOKE — the viewer withdraws one permission from one app.
   *
   * The mirror image of `grantScopes` above, and deliberately NOT a copy of it: three of
   * that procedure's gates are absent here, each for a reason that matters.
   *
   * 🔴 NO `status === 'approved'` GATE. `grantScopes` has one because granting a scope to
   * a suspended or deprecated app would be consenting to something that must not run.
   * REVOKING from one is the opposite action, and `listMyScopeGrants` — the surface this
   * button lives on — has no status filter, so suspended and deprecated apps are exactly
   * what a viewer sees listed. Inheriting the gate would have made the apps most worth
   * withdrawing consent from the only ones you could not withdraw it from. The AppBlock is
   * still looked up, because the grant row's FK requires it to exist.
   *
   * 🔴 NO MANIFEST-CEILING FILTER. `grantScopes` intersects with
   * `manifest.scopes ∩ approved_scopes` so a host cannot grant itself something the app
   * never declared. That argument does not transfer: narrowing is always safe, and the
   * ceiling MOVES — a publisher push replaces `manifest` without re-approval, so a scope
   * the viewer really granted last month can be outside today's intersection. Filtering
   * would refuse to revoke exactly those.
   *
   * 🔴 REFUSES CONSENT-EXEMPT SCOPES, WITH A SPECIFIC ERROR. `partitionByConsent` signs a
   * `CONSENT_EXEMPT_SCOPES` member on the exempt test ALONE, before it looks at the grant,
   * so a suppression entry for one would be stored and enforce NOTHING — the UI would
   * report success and the app would keep the permission. Accepting-and-no-op'ing is the
   * worst available outcome on a consent surface, so this refuses instead and names the
   * scope. (The fix is NOT to make revocation override exemption: those seven have their
   * own server-side gates and the exemption is the #3090 page-token fix.)
   *
   * 🔴 REFUSES A SCOPE THE VIEWER DOES NOT CURRENTLY HOLD. ⚠️ THIS USED TO READ *"A scope the
   * viewer does not currently hold is ACCEPTED, not refused: recording a suppression for a
   * permission they have never been asked about is a legitimate pre-emptive 'no', and it is
   * fail-closed — the next install cannot union it in."* RETRACTED. The requirement was
   * unattributed — it appears in no ask and no review round's subject — and the pre-emptive-no
   * story is not what the surface in front of it does. `revokableScopes` is computed from the
   * APP-SIDE set (`consentGatedScopes(displayedScopes).filter(isKnownBlockScope)`) with no
   * reference to what the viewer granted, so an app could declare `posts:write:self`, the viewer
   * never consent, and the row still render a live Remove button whose click wrote a durable
   * suppression for a permission never given. "Fail-closed" is the wrong frame for that: a
   * suppression is not a neutral no-op, it survives every later install, so a mis-click
   * silently makes a future consent prompt's grant inert. Withdrawing is now exactly the
   * inverse of granting — it needs something to withdraw.
   *
   * 🔴 THE ORDER OF THE THREE REFUSALS IS LOAD-BEARING: unknown → exempt → not-held. An exempt
   * scope is not in the granted set (`partitionByConsent` signs it on the exempt test alone, before
   * it looks at the grant), so testing not-held first would answer every exempt request with the
   * generic "you do not currently grant this" instead of the specific sentence naming what governs
   * it — which is the one place the viewer learns why that row has no control.
   *
   * ⚠️ AND THAT PREMISE IS NOT ENFORCED BY ANY WRITER — recorded because it is the sentence a future
   * reader would cite when reordering these blocks. `BlockRegistry.recordInstallConsent` does filter
   * (`consentGatedScopes(effective)`), but `blocks.grantScopes` does NOT: its `toGrant` is
   * `input.scopes ∩ (manifest.scopes ∩ approvedScopes)` with no exempt filter, so a viewer calling
   * that `protectedProcedure` directly with a declared exempt scope writes it into
   * `granted_scopes`. Behaviour is still correct in both directions today — `revokableScopes`
   * excludes exempt so the row stays `fixed`, and the exempt refusal fires before `notHeld`
   * regardless — so this is a HAZARD, not a defect. The order is what makes it inert; do not read
   * the premise as a guarantee. Reported by the correctness lane.
   *
   * 🔴 AND THE UI HALF IS NOT OPTIONAL — tightening the server alone converts a confusing
   * button into a broken one. `buildScopeConsentRows` (`src/components/Apps/scopeConsentRows.ts`)
   * takes the viewer's `grantedScopes` and renders a declared-but-not-granted scope in its own
   * `not-granted` state, with no control. Deliberately NOT done by narrowing `revokableScopes`
   * server-side to the granted set: that collapses "not granted" into the client's `fixed` state,
   * whose note asserts the permission is granted by platform policy and bounded by server-side
   * checks — false for a scope the viewer simply never agreed to, and the exact
   * true-control/false-copy combination `ScopeConsentState`'s docblock records as the defect
   * `unknown` was introduced to avoid.
   */
  revokeScopes: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64),
        // Same bounds as `grantScopes`, deliberately: the two procedures describe the same
        // vocabulary and a viewer toggling a row off should not hit a different limit from
        // the one that turned it on.
        scopes: z.array(z.string().min(1).max(64)).min(1).max(REVOKE_SCOPES_MAX_PER_CALL),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!ctx.features.appBlocks) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Apps are not available to this account',
        });
      }
      // NO `status` in the select and no status check — see the docblock. The row is read ONLY
      // to confirm the app exists, because the grant row's FK requires it.
      //
      // ⚠️ IT NO LONGER SELECTS `manifest`, AND THE COMMENT THAT SAID IT DID WAS STALE THE MOMENT
      // THE TEARDOWN STOPPED BRANCHING ON `manifest.auth`. Selecting a JSONB column nothing reads
      // is the kind of leftover that later reads as a dependency.
      // `appId` is selected HERE and reused by the teardown gate below — the OAuth client id for
      // this app. Three reads of this one row is what the previous shape cost (this one, the
      // gate's, and the callee's own); selecting it once removes one of them. Replica is correct
      // for THIS read: an `app_blocks` row is not newly written by anything on this path — unlike
      // the `OauthConsent` row, which the mint writes on the primary and which the gate therefore
      // must read there.
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: { id: true, appId: true },
      });
      if (!block) throw throwNotFoundError('App block not found');

      const {
        revokeScopes: revokeScopesForUser,
        isConsentExemptScope,
        getGrantedScopes: getLiveGrantedScopes,
      } = await import('~/server/services/blocks/scope-grant.service');

      // 🔴 KNOWN SCOPES ONLY, AND THIS IS A HOT-PATH BOUND RATHER THAN TIDINESS. Whatever
      // lands in `revoked_scopes` is what `ConsentRevocation.publish` writes into the marker,
      // and `ConsentRevocation.lookup` then GETs and `JSON.parse`s that value on EVERY authed
      // block request for this (user, app) pair. 32 arbitrary 1–64-char strings per call, with
      // the array unioned and never pruned, grows both the row and that per-request payload
      // without bound — self-targeted, but paid on a hot path and parsed under a fail-closed
      // catch. An unknown string could also never suppress anything: `partitionByConsent`
      // only ever consults scopes the mint signs.
      const unknown = input.scopes.filter((s) => !isKnownBlockScope(s));
      if (unknown.length > 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `unknown scope(s): ${unknown.join(', ')}`,
        });
      }
      const exempt = input.scopes.filter((s) => isConsentExemptScope(s));
      if (exempt.length > 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            `cannot revoke ${exempt.join(', ')}: ${
              exempt.length === 1 ? 'that scope is' : 'those scopes are'
            } granted by platform policy rather than by your consent, and ` +
            `${exempt.length === 1 ? 'is' : 'are'} governed by server-side checks on every ` +
            `request instead. Revoking ${
              exempt.length === 1 ? 'it' : 'them'
            } would record a preference that nothing enforces.`,
        });
      }

      // 🔴 THE VIEWER MUST CURRENTLY HOLD EVERY SCOPE THEY ARE WITHDRAWING — see the docblock for
      // why accepting a non-held one was retracted, and for why this test comes THIRD.
      //
      // 🔴 `db: 'write'` — THE PRIMARY, for the same reason `grantScopes`' `alreadyGrantsSpend`
      // check reads it: the write below goes to the primary, so deciding off the replica puts a
      // viewer who consents and then immediately withdraws inside the replication window, where
      // this check answers "you never granted that" about a scope they granted seconds ago.
      //
      // `getGrantedScopes` is the SHARED projection (`granted_scopes ∖ revoked_scopes`, empty for
      // a non-null `revoked_at`), not a re-spelling of it — the same function the mint, the
      // permissions surface and the OAuth mirror all read, so this refusal cannot disagree with
      // what the page showed. A scope already in `revoked_scopes` is therefore not held, and
      // re-revoking it is refused rather than being a silent no-op write.
      //
      // ⚠️ THIS READ IS P2022-TOLERANT AND THE SERVICE'S IS NOT, WHICH CHANGES WHICH REFUSAL A
      // PRE-MIGRATION DATABASE PRODUCES. `readGrantRow` retries with a narrow select and answers
      // `revokedScopes: []` where the service's read rethrows as `PRECONDITION_FAILED`
      // (`CONSENT_REVOKE_UNAVAILABLE_MESSAGE`). So on such a database a HELD scope still gets the
      // 412 — pinned by an arm in `blocks.router.revokeScopes.test.ts` — while a NOT-HELD one now
      // gets this `BAD_REQUEST` instead. That is the more accurate answer of the two (the scope
      // genuinely is not conveyed) and the unknown/exempt refusals already pre-empt the 412 the same
      // way, so it is not new in kind. Named rather than left to be discovered. The degrade is also
      // the only thing between a P2022 and an unhandled error here: there is no catch around this
      // call, deliberately, because a masked failure would refuse a legitimate revoke silently.
      //
      // ⚠️ IT IS A SNAPSHOT, AND THE SERVICE RE-READS THE ROW. Another write by the same viewer
      // between the two reads can make this decision stale — but only by one of their own
      // actions, and the WRITE is still computed from the service's own fresher read, so the
      // ledger cannot end up wrong. Not worth a transaction on a user-initiated mutation.
      const held = await getLiveGrantedScopes({
        userId: ctx.user!.id,
        appBlockId: input.appBlockId,
        db: 'write',
      });
      const notHeld = input.scopes.filter((s) => !held.has(s));
      if (notHeld.length > 0) {
        // ALL-OR-NOTHING, like the unknown and exempt refusals above: a partial write would
        // leave the caller unable to say which half landed.
        // 🔴 "do not CURRENTLY grant", NOT "have not granted" — AND THE DIFFERENCE IS A FALSE
        // STATEMENT ABOUT THE VIEWER'S OWN HISTORY. This message renders VERBATIM to the viewer
        // (a 400, so `client-safe-error.ts` does not rewrite it, and `ScopeRevokeFailureNotice`
        // prints `failure.message`), and `notHeld` deliberately folds in the ALREADY-REVOKED case
        // — `getGrantedScopes` subtracts `revoked_scopes`, which is what makes a double-submit a
        // refusal rather than a no-op write that moves `revoked_scopes_at`. For that arm "you have
        // not granted that permission" is exactly backwards: they granted it and withdrew it. The
        // present-tense form is true of every arm this refusal covers — never granted, already
        // revoked, and a whole-grant `revoked_at`. Reported by the intent lane.
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            `cannot revoke ${notHeld.join(', ')}: you do not currently grant ` +
            `${notHeld.length === 1 ? 'that permission' : 'those permissions'} to this app, so ` +
            `there is nothing to withdraw.`,
        });
      }

      // POSTGRES FIRST, then the in-flight marker, then the OAuth teardown. The row is the
      // authority — it governs every FUTURE mint, permanently — while the marker only closes
      // the window on tokens already in flight and expires by itself within one token
      // lifetime. So a failure after the row is written leaves the revoke DURABLE but not
      // immediate, which is recoverable; the reverse order would leave a marker refusing a
      // permission the ledger still grants, which self-heals into the permission coming back.
      const result = await revokeScopesForUser({
        userId: ctx.user!.id,
        appBlockId: input.appBlockId,
        scopes: input.scopes,
      });

      // ── THE IN-FLIGHT MARKER, THEN THE OAUTH MIRROR.
      //
      // ⚠️ THE COMMENT ABOVE `revokeScopesForUser` STILL SAID "POSTGRES FIRST, then the durable
      // OAuth teardown, then Redis" — the round-2 order, which this block then changed. Corrected
      // there; the real order is Postgres → Redis publish → teardown in a `finally`.
      //
      // 🔴 PUBLISH FIRST, TEARDOWN IN A `finally` — and the previous order put an UNTIMED
      // EXTERNAL CALL IN FRONT OF THE MARKER. Moving the teardown before the publish did fix a
      // real hole (a Redis failure threw past it, so the mirror was never touched), but
      // `revokeOauthConsentForBlock` awaits `revokeCivitaiUserTokens`, an outbound orchestrator
      // `DELETE` with NO timeout — so a slow orchestrator delayed the "immediate" half of the
      // revoke for exactly as long as it was slow. That window is the one the 503 below
      // apologises for. A `finally` gets both: the marker goes out first, and the teardown runs
      // whether or not it succeeded.
      //
      // 🔴 THE ORDER *WITHIN* THE TEARDOWN IS ALSO LOAD-BEARING and lives in the callee: it
      // deletes the Access/Refresh keys BEFORE the consent row, because a key with no consent row
      // resolves a null `buzzLimit` — i.e. no cap — in `bearer-token.ts`.
      let publishFailed = false;
      try {
        await ConsentRevocation.publish({
          userId: ctx.user!.id,
          appBlockId: input.appBlockId,
          revokedScopes: result.revokedScopes,
        });
      } catch {
        publishFailed = true;
      } finally {
        // 🔴 THE `OauthConsent` ROW IS A SECOND ENFORCEMENT SURFACE. It mirrors the grant into a
        // bitmask the auth hub mints real OAuth access tokens against, and those tokens outlive
        // this mutation. Deleting it — and the `Access`/`Refresh` keys alongside it — is what
        // stops them.
        //
        // 🔴 GATED ON A MIRROR ACTUALLY EXISTING, NOT ON `manifest.auth` OR AN ENV FLAG, AND NOT
        // UNCONDITIONAL EITHER. Three stale gates each let a live mirror row survive a revoke:
        // today's `manifest.auth`, which a publisher push replaces without re-approval (the very
        // reason this procedure applies no manifest ceiling); `APP_BLOCK_OAUTH_TOKENS_ENABLED`,
        // which can be switched off after rows exist; and position after the publish. Dropping
        // all gates closed those but overcorrected — the callee is NOT a no-op without a row (an
        // earlier comment here claimed it was, and that was false): it does two primary
        // `deleteMany`s plus `deleteAuthSubject` plus the awaited `revokeCivitaiUserTokens`,
        // regardless. One cheap existence read gates all of it on the only condition that
        // matters.
        await (async () => {
          // 🔴 THE `await import` IS INSIDE THE IIFE, so a chunk-load failure is caught by the
          // `.catch` below. Outside it, an import rejection turned a SUCCESSFUL revoke into a
          // generic 500 and — when the publish had failed — discarded the carefully-worded 503.
          const { revokeOauthConsentForBlock } = await import(
            '~/server/services/blocks/oauth-consent-sync.service'
          );
          // 🔴 `dbWrite` FOR THE GATE READS — AND THE REPLICA VERSION REINTRODUCED THE HOLE THIS
          // GATE EXISTS TO CLOSE. The mirror is written on the PRIMARY by
          // `syncOauthConsentFromGrant` at mint time, so a viewer who opens an `auth:"oauth"` app
          // and withdraws a permission moments later lands inside replication lag: the gate reads
          // `null`, the teardown is skipped, and the `OauthConsent` bitmask plus the hub's
          // `Access`/`Refresh` keys SURVIVE the revoke. `grantScopes` makes this exact argument
          // 230 lines above for the structurally identical decision ("Off the replica this
          // decision lags the grant it is asking about").
          //
          // The app's `appId` comes from the read at the top of the procedure — no second lookup.
          // 🔴 GATED ON **EITHER** ARTEFACT, NOT ONLY THE CONSENT ROW — because the callee deletes
          // the api keys FIRST, deliberately (a key with no consent row resolves a null
          // `buzzLimit`, i.e. NO CAP, in `bearer-token.ts`). So a teardown that dies between its
          // two writes leaves "keys present, consent gone" = full scope, uncapped — and a gate
          // that looked only at the consent row would then read `null` on every retry and never
          // clean them. Checking both makes the teardown idempotent against its own partial
          // failure.
          const [mirror, key] = await Promise.all([
            dbWrite.oauthConsent.findFirst({
              where: { userId: ctx.user!.id, clientId: block.appId },
              select: { id: true },
            }),
            dbWrite.apiKey.findFirst({
              where: {
                userId: ctx.user!.id,
                clientId: block.appId,
                type: { in: ['Access', 'Refresh'] },
              },
              select: { id: true },
            }),
          ]);
          if (!mirror && !key) return;
          await revokeOauthConsentForBlock({
            userId: ctx.user!.id,
            appBlockId: input.appBlockId,
          });
        })().catch(() => {
          // Best-effort: the durable row is written and the marker has already gone out, so the
          // block-token surface is closed either way. Failing the mutation here would tell the
          // viewer nothing was recorded when the half that governs every future mint was.
        });
      }

      // 🔴 PUBLISH FAILURES ARE SURFACED, NOT SWALLOWED — the opposite of the re-publish in
      // `grantScopes`. This is the NARROWING direction: if the marker is not written, an
      // already-minted token keeps the revoked scope for up to its remaining life (4h for a dev
      // token), and the viewer has just been told the permission was removed. Telling them
      // "recorded, but an in-flight session may keep it for a few minutes" is honest; a silent
      // success is not.
      //
      // 🔴 `SERVICE_UNAVAILABLE` (503), NOT `INTERNAL_SERVER_ERROR`. `client-safe-error.ts`
      // replaces the message of every `status >= 500 && status !== 503`, so under the 500 this
      // first threw, the careful wording was discarded one layer below the test that asserted it
      // and the viewer saw a generic "something went wrong (ref: …)". 503 is that formatter's own
      // carve-out. Thrown AFTER the `finally`, so the teardown has already run.
      //
      // 🔴 `cause.consentRevokeRecorded` IS WHAT THE CLIENT BRANCHES ON, NOT THE 503 CODE. The
      // `mapDbUnavailable` middleware in `src/server/trpc.ts` answers ANY unreachable-database error
      // with a 503 — including one from the reads above, before anything was written. A client that
      // read every 503 as "recorded" told the viewer "Permission removed" while the grant stayed
      // live. `errorFormatter` lifts this flag onto `data.consentRevokeRecorded`, and only this
      // throw sets it.
      if (publishFailed) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: CONSENT_REVOKE_MARKER_DEGRADED_MESSAGE,
          cause: { consentRevokeRecorded: true },
        });
      }

      return {
        ok: true,
        // `revoked` is what THIS call newly suppressed; `revokedScopes` is the whole list.
        // A client re-rendering a permissions row wants the second — echoing only the delta
        // would make it re-fetch to know the row's real state.
        revoked: result.revoked,
        revokedScopes: result.revokedScopes,
        grantedScopes: result.grantedScopes,
        fullyRevoked: result.fullyRevoked,
        budgetCleared: result.budgetCleared,
      };
    }),

  /**
   * CROSS-APP STORAGE IMPORTS — what an app reaches in other apps through `storage.imports`, for
   * the consent modal (which names each source app and its collections) and the per-source
   * revoke on the permissions surfaces. The approved manifest is the only input; `granted` is the
   * VIEWER's own per-source grant.
   */
  getStorageImports: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: { status: true, manifest: true },
      });
      if (!block) throw throwNotFoundError('App block not found');
      const { importGrantCovers, listStorageImportGrants, resolveDeclaredImports } = await import(
        '~/server/services/apps/storage-import-grant.service'
      );
      const [imports, granted] = await Promise.all([
        block.status === 'approved'
          ? resolveDeclaredImports(block.manifest, { host: ctx.req?.headers?.host ?? '' })
          : Promise.resolve([]),
        listStorageImportGrants({
          userId: ctx.user!.id,
          consumerAppBlockId: input.appBlockId,
        }),
      ]);
      return {
        imports: imports.map((i) => ({
          from: i.from,
          sourceAppBlockId: i.source?.appBlockId ?? null,
          sourceName: i.source?.name ?? null,
          collections: i.collections,
          access: i.access,
          granted: i.source ? importGrantCovers(granted.get(i.source.appBlockId), i) : false,
          hasGrant: i.source ? granted.has(i.source.appBlockId) : false,
          // The source exists but this host may not show it (its rating): offered nowhere here.
          unavailable: i.unavailable ?? null,
        })),
      };
    }),

  /**
   * Withdraw the viewer's grant for ONE source app. Takes effect on the next storage request (the
   * route reads the grant on every import call); the next token mint then withholds
   * `apps:storage:import`, so the host offers the consent again. No status gate: narrowing is
   * always allowed.
   */
  revokeStorageImport: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64),
        sourceAppBlockId: z.string().min(1).max(64),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_SETTINGS_REFUSED);
      const { revokeStorageImportGrant } = await import(
        '~/server/services/apps/storage-import-grant.service'
      );
      const revoked = await revokeStorageImportGrant({
        userId: ctx.user!.id,
        consumerAppBlockId: input.appBlockId,
        sourceAppBlockId: input.sourceAppBlockId,
      });
      return { ok: true, revoked };
    }),

  /**
   * W5 v0.5 — cursor-paginated feed of `block_scope_invocations` rows
   * scoped to the current viewer. Optional `appBlockId` filter for a
   * "show me what just this app did" drill-down. Cursor is the BigSerial
   * row id as a string (JSON can't carry int64 losslessly).
   */
  // GA-relax (gotcha #66): own-data scope-invocation feed scoped to ctx.user.id.
  listMyScopeInvocations: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().max(64).optional(),
        appBlockId: z.string().min(1).max(64).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        return { items: [], nextCursor: null };
      }
      if (!ctx.user) return { items: [], nextCursor: null };
      const { listMyScopeInvocations } = await import(
        '~/server/services/blocks/user-app-surface.service'
      );
      return listMyScopeInvocations({
        userId: ctx.user.id,
        limit: input.limit,
        cursor: input.cursor,
        appBlockId: input.appBlockId,
      });
    }),

  /**
   * Lists every user-subscription row (both scopes) for the current viewer.
   * Used by the management UI at /apps/activity. The app_block row is
   * denormalised onto each subscription so the UI can render block name,
   * icon, and target slot without a second round-trip.
   */
  // GA-relax (gotcha #66): returns only the caller's own subscriptions
  // (listUserSubscriptions(ctx.user.id)). moderator→protected + flag below.
  listMySubscriptions: protectedProcedure.use(enforceAppBlocksFlag).query(async ({ ctx }) => {
    if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) return [];
    return BlockRegistry.listUserSubscriptions(ctx.user!.id);
  }),

  /**
   * Lightweight booleans that drive the conditional links in the apps
   * nav (`useAppsNavSections`). One round-trip instead of fanning out to
   * `listMySubscriptions` + `listMyPublishRequests` + `getMyApps` (the
   * heavyweight per-page queries) just to decide which rail entries to show.
   *
   * Booleans ONLY — no rows, no manifests, no per-app data. Each check is a
   * `findFirst({ select: { id } })` so Prisma pushes `LIMIT 1` into SQL and
   * stops at the first matching row (a `count({ take: 1 })` would NOT — Prisma
   * ignores `take` for `count` and runs a full `COUNT(*)`). Stays cheap even
   * for a user with many installs/submissions.
   *
   * `protectedProcedure` + `enforceAppBlocksFlag`: own-data scoped to
   * `ctx.user.id`; returns the all-false shape when the flag is dark so
   * the sub-nav degrades to just the always-on tabs.
   */
  getNavSummary: protectedProcedure.use(enforceAppBlocksFlag).query(async ({ ctx }) => {
    const allFalse = {
      hasInstalls: false,
      hasActivity: false,
      hasSubmissions: false,
      hasApprovedApps: false,
      isReviewer: false,
      hasEditableApps: false,
      hasPendingInvites: false,
    };
    if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) return allFalse;
    const user = ctx.user;
    if (!user) return allFalse;

    // 🔴 The two COLLABORATOR-AWARE flags are resolved by `resolveAppsNavAccess`, NOT
    // open-coded here. Writing the seat probes inline put a third copy of the
    // `status: 'accepted'` consent filter in the codebase and failed
    // `app-access.call-site-ledger.test.ts` on the growth — one home, one filter.
    const { resolveAppsNavAccess } = await import('~/server/services/blocks/app-access.service');
    const [install, buzzActivity, scopeActivity, submission, approvedApp, navAccess] =
      await Promise.all([
        dbRead.blockUserSubscription.findFirst({
          where: { userId: user.id },
          select: { id: true },
        }),
        // 🔴 THE TWO ACTIVITY PROBES BELOW ARE THE TWO TABLES `/apps/activity` ACTUALLY
        // WALKS — `listMyAppActivity` reads `block_buzz_attribution` filtered on the
        // SPENDER's `userId`, and `listMyScopeInvocations` reads
        // `block_scope_invocations` on the same column (both in
        // `~/server/services/blocks/user-app-surface.service`). They are NOT a proxy for
        // "the user did something app-ish": a probe on a table the feed does not read
        // would light a tab over an empty page, which is the mirror of the defect this
        // whole row exists to close.
        dbRead.blockBuzzAttribution.findFirst({
          where: { userId: user.id },
          select: { id: true },
        }),
        // The scope-invocation half MIRRORS the feed's own WHERE clause, including the
        // external-OAuth exclusion: the global feed keeps `app-block` and synthetic
        // dev-tunnel rows (`appBlockId IS NOT NULL OR syntheticAppId IS NOT NULL`) and
        // drops external-OAuth rows, which carry BOTH columns null. Without that term an
        // external-OAuth-only viewer would be shown an Activity tab whose feed renders
        // "No activity yet". Both columns are PRE-EXISTING, so this read is safe whether
        // or not the `source`/`oauth_client_id` migration has been applied.
        dbRead.blockScopeInvocation.findFirst({
          where: {
            userId: user.id,
            // 🔴 IMPORTED, NEVER RE-SPELLED — see GLOBAL_SCOPE_ACTIVITY_OR. A second copy of
            // this OR is the exact drift an audit demonstrated: tighten the feed, update the
            // feed's own literal, and both suites stay green while this probe over-matches.
            ...GLOBAL_SCOPE_ACTIVITY_OR,
          },
          select: { id: true },
        }),
        dbRead.appBlockPublishRequest.findFirst({
          where: { submittedByUserId: user.id },
          select: { id: true },
        }),
        dbRead.appBlock.findFirst({
          where: { app: { userId: user.id }, status: 'approved' },
          select: { id: true },
        }),
        resolveAppsNavAccess(user.id),
      ]);

    return {
      hasInstalls: install !== null,
      /**
       * 🔴 ACTIVITY IS NOT INSTALLS, AND THAT IS THE WHOLE REASON THIS FIELD EXISTS.
       * `hasInstalls` is a `block_user_subscriptions` row — a SLOT subscription. A
       * FULL-PAGE app (`/apps/run/<slug>`) is stateless by design and writes no such row
       * ("no `block_user_subscriptions` row, no migration" — the run route's own header),
       * so a viewer who only ever runs page apps has a populated activity feed and
       * `hasInstalls: false`. Keying the Activity tab on installs alone hid the page from
       * exactly the cohort the `/apps/installed` → `/apps/activity` rename widened it for.
       */
      hasActivity: buzzActivity !== null || scopeActivity !== null,
      hasSubmissions: submission !== null,
      hasApprovedApps: approvedApp !== null,
      isReviewer: isAppReviewer(user),
      /**
       * 🔴 The seat disjunct inside `hasEditableApps` is the load-bearing half, and is
       * why this cannot reuse `hasSubmissions`: a collaborator has submitted nothing, so
       * every pre-existing flag on this summary is `false` for them and there would be no
       * nav entry to any app they can actually edit. `hasPendingInvites` is
       * owner-independent for the same reason.
       */
      hasEditableApps: navAccess.hasEditableApps,
      hasPendingInvites: navAccess.hasPendingInvites,
    };
  }),

  /**
   * Marketplace listing — approved app blocks, optionally filtered by slot
   * and/or a free-text query. Cursor-paginated. LEGACY: backs only the retired
   * `MarketplaceBody` (no importer); the store reads `appListings.listAvailable`.
   *
   * GATING: `enforceAppBlocksFlag` runs first (flag off → empty), THEN a
   * moderator check (non-moderator → empty). The procedure was once designed to
   * open to anon by widening the flag alone; that design is retired — see the
   * 🔴 paragraph at the end of this block.
   *
   * EXPOSURE / SECURITY (what the moderator caller receives):
   *   - ONLY `status='approved'` rows (the service WHERE-clause filters
   *     pending/rejected/withdrawn apps out — never returned).
   *   - ONLY an explicit PUBLIC-FIELD ALLOWLIST projection of each row
   *     (id, blockId, appId, appName, installCount + a vetted manifest subset:
   *     name/description/targets[].slotId). The full publisher-supplied
   *     `manifest` jsonb is NOT returned — it can carry arbitrary publisher
   *     fields plus server-set internal fields (e.g. `trustTier`, the internal
   *     `iframe.src` host) that must not leak to anon. See
   *     `BlockRegistry.listAvailable` for the allowlist.
   *   - No per-user data (subscriptions / earnings / grants stay on their own
   *     session-gated procedures).
   *
   * Anon rate-limiting: keyed on IP for anon (ctx.user?.id ?? ctx.ip in the
   * rateLimit middleware), consistent with other public procedures. Mods/dev/
   * test are exempt by the middleware itself.
   *
   * 🔴 MODERATOR-ONLY, AND NOT BECAUSE OF THE FLAG. The service SQL reads `app_blocks`
   * with no join to `app_listings`, so per-listing visibility (testers-only, private) is
   * never applied. While `app-blocks-enabled` was cohort-segmented that was masked; once
   * it widens to every user (civitai/flipt-state#263) a flag-only gate would let any
   * caller, signed out included, enumerate testers-only and private apps. Nothing in the
   * product calls this for a non-moderator any more: the store reads
   * `appListings.listAvailable`, which does apply visibility. So a non-moderator gets the
   * same empty answer a disabled flag gives. Teach it visibility before reopening it.
   */
  listAvailable: publicProcedure
    .use(enforceAppBlocksFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(listAvailableSchema)
    .query(async ({ ctx, input }) => {
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        return { items: [], nextCursor: undefined };
      }
      // MODERATOR-ONLY (see the docblock): the SQL applies no listing visibility.
      // Server-stamped session flag, never client-supplied.
      if (ctx.user?.isModerator !== true) return { items: [], nextCursor: undefined };
      // `launchOnly` = false: only moderators reach here, and they see every app.
      return BlockRegistry.listAvailable(
        input,
        false,
        // NSFW-APP-RED-ONLY: hide mature (r/x) apps from the listing off .red.
        isRedCapableRequest(ctx)
      );
    }),

  /**
   * Per-app marketplace DETAIL — one approved app block, keyed on appBlockId.
   * Public, ANON-CAPABLE (F-E E2): backs the `/apps/<appBlockId>` detail page so
   * a viewer can evaluate an app (description, requested scopes, slots, content
   * rating, install count, version, live preview) before installing.
   *
   * GATING INVARIANT (E2) — anon-capable but DARK until launch (same as E1):
   *   - `enforceAppBlocksFlag` runs FIRST. For a real anon / non-mod viewer the
   *     mod-segmented `app-blocks-enabled` flag never matches → the middleware
   *     marks `_appBlocksDisabled` → this query returns NOT_FOUND (so a dark
   *     viewer sees the same 404 the page's SSR gate produces; no detail leaks).
   *     The procedure only serves real anon callers once the SEGMENT is widened
   *     at launch (a deliberate, separate Flipt change). There is intentionally
   *     NO hardcoded isModerator belt — the flag is the gate by design, so the
   *     eventual public launch is a pure segment-widen.
   *
   * EXPOSURE / SECURITY (what an anon caller can fetch once the segment widens):
   *   - ONLY a `status='approved'` app — a missing OR non-approved (pending/
   *     rejected/withdrawn) id returns NOT_FOUND, never its data. This blocks
   *     id-enumeration of unapproved apps.
   *   - ONLY the PublicAppDetail allowlist (see the type): the manifest is the
   *     same `toPublicBlockManifest` subset as the listing (name/description/
   *     targets[].slotId) — the raw manifest's internal fields (trustTier,
   *     internal iframe.src, renderMode, settings internals, raw scopes) are
   *     NEVER shipped. `scopes` are the approved scope ids (the permission
   *     disclosure); `liveUrl` is the already-public standalone block origin
   *     (no token / scope attached).
   *   - No per-user data.
   *
   * Anon rate-limiting: same posture as `listAvailable` (keyed on IP for anon;
   * mods/dev/test exempt by the middleware).
   */
  getAppDetail: publicProcedure
    .use(enforceAppBlocksFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(getAppDetailSchema)
    .query(async ({ ctx, input }) => {
      // Dark-flag fail-closed: while the appBlocks flag is off the middleware
      // marks the ctx and we surface NOT_FOUND (matching the page SSR gate),
      // never the app's data.
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        throw throwNotFoundError('App block not found');
      }
      // PAGE-ONLY LAUNCH GATE: a non-mod hitting a non-launch (model-slot) app
      // gets the SAME NOT_FOUND posture as a missing/unapproved app — the
      // service returns null for it under launchOnly, so no model-app detail
      // leaks to the public. Mods (grandfathered) see every app. Mod status is
      // the server-stamped session flag.
      const detail = await BlockRegistry.getAppDetail(
        input.appBlockId,
        !ctx.user?.isModerator,
        // NSFW-APP-RED-ONLY: a mature (r/x) app's detail resolves to NOT_FOUND
        // off a red-capable host (mirrors the run-page SSR 404).
        isRedCapableRequest(ctx),
        // …and on one, an r/x app the viewer's browsing level excludes is NOT_FOUND too.
        getRequestBrowsingLevel(ctx)
      );
      if (!detail) throw throwNotFoundError('App block not found');
      // LISTING-VISIBILITY GATE: a testers-only / private app the viewer may not see is
      // indistinguishable from a missing one. See `appBlockDetailVisibleTo`.
      if (!(await appBlockDetailVisibleTo(input.appBlockId, ctx.user))) {
        throw throwNotFoundError('App block not found');
      }
      return detail;
    }),

  /**
   * Featured rail — the curated, approved staff-picks (F-E E4). LEGACY: backs
   * only the retired `MarketplaceBody` rail (no importer).
   *
   * GATING: `enforceAppBlocksFlag` runs first (flag off → empty rail), THEN a
   * moderator check (non-moderator → empty rail), same as `listAvailable`. See
   * the 🔴 paragraph at the end of this block.
   *
   * EXPOSURE / SECURITY — returns the SAME public `AvailableBlock` allowlist the
   * marketplace LISTING uses (no widening): the service hard-filters
   * `status='approved' AND featured=true`, so ONLY curated approved apps reach
   * the caller, and each row is the `toPublicBlockManifest` subset +
   * installCount + category + scopesSummary. No private/internal fields, no
   * per-user data.
   *
   * Anon rate-limiting: same posture as `listAvailable`.
   *
   * 🔴 MODERATOR-ONLY, AND NOT BECAUSE OF THE FLAG. The service SQL reads `app_blocks`
   * with no join to `app_listings`, so per-listing visibility (testers-only, private) is
   * never applied. While `app-blocks-enabled` was cohort-segmented that was masked; once
   * it widens to every user (civitai/flipt-state#263) a flag-only gate would let any
   * caller, signed out included, enumerate testers-only and private apps. Nothing in the
   * product calls this for a non-moderator any more: the store reads
   * `appListings.listAvailable`, which does apply visibility. So a non-moderator gets the
   * same empty answer a disabled flag gives. Teach it visibility before reopening it.
   */
  getFeaturedBlocks: publicProcedure
    .use(enforceAppBlocksFlag)
    .use(rateLimit(usageLimits('apps.marketplace-reads')))
    .input(getFeaturedBlocksSchema)
    .query(async ({ ctx, input }) => {
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        return { items: [] };
      }
      // MODERATOR-ONLY (see the docblock): the SQL applies no listing visibility.
      if (ctx.user?.isModerator !== true) return { items: [] };
      // `launchOnly` = false: only moderators reach here, and they see every app.
      const items = await BlockRegistry.getFeaturedBlocks(
        input.limit,
        false,
        // NSFW-APP-RED-ONLY: hide mature (r/x) apps from the featured rail off .red.
        isRedCapableRequest(ctx)
      );
      return { items };
    }),

  /**
   * MOD-ONLY: read the current marketplace metadata (category/featured/order)
   * for one app_block — seeds the review-page curation form (F-E E4).
   *
   * `moderatorProcedure` + the `isModerator` belt: a non-mod / anon caller is
   * rejected before any data is read. This is a moderator surface (carries the
   * internal `status`), NOT the anon `getAppDetail` allowlist.
   */
  getMarketplaceMeta: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(getMarketplaceMetaSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Apps curation is restricted to the Civitai team');
      }
      const meta = await BlockRegistry.getMarketplaceMeta(input.appBlockId);
      if (!meta) throw throwNotFoundError('App block not found');
      return meta;
    }),

  /**
   * MOD-ONLY curation write — set category / featured / featured_order on one
   * app_block (F-E E4). This is the curation surface backing /apps/review.
   *
   * GATING / SECURITY:
   *   - `moderatorProcedure` checks the tRPC session user is a moderator, AND we
   *     re-assert `ctx.user?.isModerator` (defense-in-depth, mirroring the other
   *     mod mutations) — a non-mod / anon caller is DENIED (UNAUTHORIZED /
   *     FORBIDDEN) before any write. There is intentionally NO public path here.
   *   - `enforceAppBlocksFlag` keeps it behind the dark mod segment.
   *   - Validation lives in the service (`setMarketplaceMeta`): the category must
   *     be in the taxonomy const, and featuring is refused for a non-approved
   *     app — so an unapproved app can never be surfaced in the anon featured
   *     rail via this write.
   */
  setMarketplaceMeta: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(setMarketplaceMetaSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('Apps curation is restricted to the Civitai team');
      }
      return BlockRegistry.setMarketplaceMeta(input);
    }),

  /**
   * MOD-ONLY read of one app's generation-cap configuration — its SPEND tier,
   * any per-app override, and the RESOLVED ceilings the submit path enforces.
   * Seeds the moderator form and lets an operator confirm the effective number
   * after a write (including when a deploy-time BLOCK_APP_SPEND_* clamp binds
   * below what they set).
   *
   * 🔴 MOD-ONLY ON PURPOSE. The exact ceiling is withheld from apps themselves
   * (the submit rejection above is deliberately number-free) so a hostile app
   * cannot probe where its limit sits and tune a Sybil ring just under it.
   */
  getAppSpendCapConfig: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(getAppSpendCapConfigSchema)
    .query(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('App cap configuration is restricted to the Civitai team');
      }
      const config = await BlockRegistry.getAppSpendCapConfig(input.appBlockId);
      if (!config) throw throwNotFoundError('App block not found');
      return config;
    }),

  /**
   * MOD-ONLY write of the per-app generation SPEND TIER and the cap OVERRIDE on
   * top of it.
   *
   * 🔴 SPEND IS A SEPARATE AXIS FROM `trustTier`. This procedure never touches
   * `trustTier`, and the tier-setting mod surfaces never touch these fields.
   * `trustTier` decides iframe-sandbox / renderMode privileges (browser
   * isolation); `spendTier` decides money. Granting one must not grant the
   * other — an earlier revision derived the ceilings from `trustTier`, which
   * would have silently handed a 5x money ceiling to every app a moderator had
   * tiered `internal` for RENDERING.
   *
   * GATING / SECURITY (mirrors setMarketplaceMeta):
   *   - `moderatorProcedure` + a re-asserted `ctx.user?.isModerator` belt. There
   *     is intentionally NO publisher path: an app must never be able to raise
   *     its own abuse ceiling, which is also why none of these fields exist in
   *     the manifest or in any developer-reachable input.
   *   - `enforceAppBlocksFlag` keeps it behind the dark mod segment.
   *   - Bounds/normalisation live in the schema AND are re-applied in the
   *     service with the reader's own rules, so a stored value can never mean
   *     something different from what the reserve path will enforce.
   */
  setAppSpendCapConfig: moderatorProcedure
    .use(enforceAppBlocksFlag)
    .input(setAppSpendCapConfigSchema)
    .mutation(async ({ ctx, input }) => {
      if (!ctx.user?.isModerator) {
        throw throwAuthorizationError('App cap configuration is restricted to the Civitai team');
      }
      return BlockRegistry.setAppSpendCapConfig(input);
    }),

  /**
   * Install-time config for ONE approved app block, keyed on appBlockId.
   *
   * Why this exists (F-E E1 regression fix): the marketplace listing
   * (`listAvailable`) is anon-capable and so projects each manifest down to a
   * PUBLIC allowlist (name/description/targets only) via `toPublicBlockManifest`
   * — it deliberately drops `settings` and `scopes`. But the install modal
   * (`AppSettingsModal`) builds its publisher-settings form from
   * `manifest.settings` and reads `manifest.scopes`. Sourcing those from the
   * stripped public listing meant the settings form silently vanished when a
   * user installed a settings-declaring app FROM A MARKETPLACE CARD. This proc
   * is the AUTHENTICATED source for ONLY those two install-needed bits, so the
   * public listing can stay narrow (no widening of the anon-exposure allowlist).
   *
   * Gate: `moderatorProcedure` + appBlocks flag — the SAME audience that can
   * actually install (`installOnModel` / `upsertSubscription` are both
   * `moderatorProcedure`). A non-mod / anon caller is denied, so this can't be
   * used to enumerate manifest internals ahead of the public launch. It returns
   * ONLY for `status='approved'` apps (404 otherwise), matching the install
   * mutations' own approved gate.
   *
   * This is a DISPLAY fix only: `upsertSubscription` / `installOnModel` still
   * re-resolve settings + scopes server-side from the stored manifest by id and
   * validate them (see upsertSubscription's `dbRead.appBlock.findUnique` +
   * `validateBlockSettings`). The client never becomes the source of truth for
   * what gets persisted.
   */
  getInstallConfig: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      // Dark-flag fail-soft, consistent with the other query procs: when the
      // appBlocks flag is off the middleware marks the ctx and we surface no
      // manifest data (the modal renders no settings form rather than erroring).
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        return { settings: {}, scopes: [] as string[] };
      }
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: { status: true, manifest: true, approvedScopes: true },
      });
      if (!block || block.status !== 'approved') {
        throw throwNotFoundError('App block not found');
      }
      const manifest = (block.manifest ?? {}) as Record<string, unknown>;
      // Project ONLY the install-form inputs. `settings` is validated against
      // manifestSettingsSchema so a malformed/absent declaration yields {} (the
      // form renders no fields rather than throwing).
      const parsedSettings = manifestSettingsSchema.safeParse(manifest.settings ?? {});
      // `scopes` = manifest.scopes ∩ approvedScopes, via the SHARED `effectiveBlockScopes`
      // helper — the same rule `grantScopes` (above) enforces as its consent ceiling,
      // `BlockRegistry.recordInstallConsent` uses to pick a grant set, and the permissions tab
      // (`listMyScopeGrants`) displays. The disclosure must match what the app can actually be
      // granted: surfacing raw `manifest.scopes` would over-state (list scopes outside the
      // approved snapshot, which `grantScopes` would refuse) and could leak an
      // unapproved/internal scope id the manifest declares but the approval does not carry.
      //
      // ⚠️ AN EARLIER REVISION OF THIS COMMENT CALLED THE CEILING "mod-narrowed" AND CLAIMED
      // `getAppDetail`/`scopesSummary` EXPOSE THE SAME SET. BOTH HALVES WERE FALSE. There is no
      // per-scope narrowing mechanism — the approve paths write `approvedScopes =
      // manifestScopes` verbatim (`publish-request.service.ts`), so the skew comes from the
      // publisher-push path instead. And `getAppDetail`/`scopesSummary`/the app-listing detail
      // DTO all project RAW `approved_scopes` with NO intersection; that is deliberate for a
      // public pre-launch disclosure and is reasoned about at
      // `src/server/services/blocks/app-listing.service.ts`. Do not "align" them here.
      const scopes = effectiveBlockScopes(manifest, block.approvedScopes);
      return {
        settings: parsedSettings.success ? parsedSettings.data : {},
        scopes,
      };
    }),

  /**
   * Create or update the user's subscription for a (appBlockId, scope)
   * pair. Toggling a scope on writes a row; toggling off uses
   * deleteSubscription instead. Settings are validated against the app's
   * manifest-declared settings (W3 generic validator) so the subscription
   * row carries the same shape as a per-model install — and third-party
   * apps don't need civitai-side TypeScript to add new fields.
   *
   * Subscription scope drives which side of the publisher/viewer split the
   * settings write targets: `publisher_all_my_models` is a publisher write
   * (mirrors per-model install row shape); `viewer_personal` is a viewer
   * write (mirrors per-viewer override row shape).
   */
  upsertSubscription: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64),
        scope: subscriptionScopeSchema,
        targetModelTypes: z.array(z.string().min(1).max(32)).max(16).nullable(),
        targetBaseModels: z.array(z.string().min(1).max(64)).max(32).nullable(),
        settings: settingsSchema.default({}),
        enabled: z.boolean().default(true),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_PERMISSIONS_REFUSED);
      // Resolve the appBlock once for both status check and manifest-driven
      // settings validation. Need the manifest + approvedScopes here.
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: { blockId: true, status: true, manifest: true, approvedScopes: true },
      });
      if (!block) throw throwNotFoundError('App block not found');
      if (block.status !== 'approved') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'App block is not approved' });
      }
      // PAGE-ONLY LAUNCH GATE: resolves launch-eligibility from the app's
      // manifest (declares a page) since the slot isn't an input here.
      // Moderators are grandfathered; a non-mod is rejected for a MODEL-slot
      // app. It does NOT reject a non-mod for a page app — see the 🔴 note on
      // assertLaunchAppForCaller. A page-only app (no install slot) is refused
      // by `BlockRegistry.upsertSubscription` itself, so no row is written for
      // a stateless app whoever the caller is.
      assertLaunchAppForCaller(ctx, block.manifest);
      // Manifest-driven settings validation. The 4KB cap from the router-
      // level settingsSchema has already fired; this pass enforces the
      // per-field shape declared in the manifest. Manifests without a
      // settings declaration (or malformed ones — should have been caught
      // at submission time) forward the input through unchanged so that
      // a manifest schema drift doesn't break previously-accepted apps.
      const parsedManifestSettings = manifestSettingsSchema.safeParse(
        ((block.manifest ?? {}) as Record<string, unknown>).settings ?? {}
      );
      const forScope: 'publisher' | 'viewer' =
        input.scope === 'viewer_personal' ? 'viewer' : 'publisher';
      const validatedSettings = parsedManifestSettings.success
        ? validateBlockSettings({
            manifestSettings: parsedManifestSettings.data,
            inputSettings: input.settings,
            declaredScopes: block.approvedScopes ?? [],
            forScope,
          })
        : input.settings;
      return BlockRegistry.upsertSubscription({
        userId: ctx.user!.id,
        appBlockId: input.appBlockId,
        scope: input.scope,
        targetModelTypes: input.targetModelTypes,
        targetBaseModels: input.targetBaseModels,
        settings: validatedSettings,
        enabled: input.enabled,
      });
    }),

  /**
   * Idempotent + ownership-checking delete. Missing rows return ok:true
   * (already deleted is a success); rows owned by another user raise
   * authorization at the service layer.
   */
  deleteSubscription: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(z.object({ subscriptionId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, APP_SETTINGS_REFUSED);
      await BlockRegistry.deleteSubscription({
        subscriptionId: input.subscriptionId,
        userId: ctx.user!.id,
      });
      return { ok: true };
    }),

  /**
   * Read a workflow's current status. Returns a `BlockWorkflowSnapshot` —
   * a flattened, public-safe subset of the orchestrator's Workflow shape.
   *
   * SCOPE — `workflowId` arrives as request input rather than as a token claim, so it is scoped
   * explicitly, FAIL-CLOSED, by the two assertions in `block-workflow-access.ts`: the id must name
   * the CALLING VIEWER as its owner (checked BEFORE any orchestrator call), and the orchestrator's
   * record must carry the CALLING APP's `app-block:<appId>` provenance tag (checked on the fetched
   * workflow, before anything is published back to the block).
   *
   * 🔴 THAT IS NOT THE SAME PAIR `cancelAppWorkflow` / `publishGenerationOutputs` USE, and reading
   * it as interchangeable is the trap worth naming. They share the app-tag half; their viewer half
   * is the `block_workflows` read-model row, which binds per-APP-BLOCK rather than per-user. The
   * row is deliberately not used here — it is written best-effort and never written at all for
   * `dev:live` tokens — and the id-prefix check is NOT a drop-in replacement for it there. (The
   * one exception, `publishGenerationOutputs` for an ephemeral dev-tunnel token with no row,
   * adds the per-INSTANCE tag to the id-prefix check precisely so it is not a widening; see
   * that procedure.)
   *
   * OPTIONALLY A LONG POLL. With `waitSeconds`, the orchestrator holds the read
   * open until the workflow CHANGES — its status, or one of its steps (`?wait=` +
   * `?until=change`) — instead of answering with whatever it is right now; see
   * `resolveBlockPollWaitSeconds` for the bound and why the DEFAULT is no hold.
   * It used to hold until a terminal status (`until=completion`, the
   * orchestrator's default); returning on change is what keeps the snapshot's
   * queue position, ETA and progress current while the block waits.
   * Omitted → byte-identical to the pre-existing request.
   *
   * 🔴 A 202 IS A NORMAL OUTCOME, NOT AN ERROR. When the hold elapses first the
   * orchestrator answers 202 with the current, still-running workflow — which
   * the generated client surfaces as an ordinary `data` result, so it flows
   * through the exact same mapping below and reaches the block as a
   * non-terminal snapshot. The caller re-arms. Nothing here needs to branch on
   * the status code, and adding a branch that treated 202 as a failure would
   * turn the normal timeout into a broken generation.
   *
   * 🔴 RATE LIMIT — THE `:poll:` BUCKET, weight 1, per `blockInstanceId`
   * (`checkBlockPollRateLimit`, 1200 / 60 s). It is its OWN bucket, not the
   * catalog one; the three-part argument for that, and how the number was
   * chosen, are at the constants in `~/server/utils/block-catalog-rate-limit`.
   *
   * 🔴 WHY THERE IS A SERVER-SIDE LIMIT HERE AT ALL, since the docblock below
   * used to close by saying the SDK "only requests it from a sequential,
   * non-overlapping loop". That sentence is TRUE and it is NOT a bound. It
   * describes how the FIRST-PARTY client behaves, and the callers of this
   * procedure are sandboxed third-party code that can issue whatever it likes —
   * so what it actually documents is the HONEST client's rate, not a ceiling
   * anything enforces. Before this limit the answer to "what stops a block
   * polling in a tight loop" was: the viewer-scope and app-tag assertions (which
   * bound WHOSE workflow, not how often), and nothing else. Now it is this
   * bucket. Keep the sentence — it is still the right thing to say about the
   * SDK — but do not let it be read as the bound.
   *
   * ⚠️ AND READ THE BOUND FOR WHAT IT IS: the limiter FAILS OPEN on a Redis
   * error, by the convention every blocks limiter here follows. It bounds abuse;
   * it does not guarantee a ceiling.
   *
   * 🔴 WHAT THIS DOES TO SCAN COST — the direction is FAVOURABLE, and it is
   * worth stating because the moderation wrapper below runs on EVERY poll.
   * `screenGeneratedText` memoizes a decided CONTENT verdict for 5 minutes but
   * deliberately does NOT memoize an operational fault (scanner error, timeout,
   * label drift, per-label error), so during such a fault the same text is
   * re-scanned once per poll. A long poll REDUCES the poll rate below the ~1 per
   * 2s short poll while a workflow is quiet — up to ~1 per 15s — so it shrinks
   * that blast radius rather than enlarging it. ⚠️ Since the hold returns on
   * CHANGE, a workflow whose step emits frequent job events can be read more
   * often than that, up to whatever the event rate is; the `:poll:` bucket is
   * the ceiling, not the hold. The trade it makes is the other way round: a held
   * request occupies an in-flight request slot for its whole duration, so
   * concurrent in-flight polls rise even as total polls fall. That is why the
   * hold is opt-in and capped, and why the SDK only requests it from a
   * sequential, non-overlapping loop.
   */
  pollWorkflow: publicProcedure
    // No `enforceAppBlocksFlag` middleware here: block-token procs are
    // block-JWT-authed (no session for dev:live/localhost), so the flag must be
    // evaluated against the TOKEN subject — see assertAppBlocksEnabledForTokenUser.
    .input(
      z.object({
        blockToken: z.string().min(1),
        workflowId: z.string().min(1).max(64),
        /** Orchestrator-side hold, in SECONDS. Untrusted; `resolveBlockPollWaitSeconds` owns the policy. */
        waitSeconds: blockPollWaitSecondsInput,
      })
    )
    .mutation(async ({ ctx, input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken, { admitDelegate: true });
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      const userId = parseSubjectUserId(claims.sub);
      if (userId == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'workflow poll requires authenticated viewer',
        });
      }
      // App-Blocks flag gate, evaluated against the TOKEN subject (not ctx.user).
      await assertAppBlocksEnabledForTokenUser(userId);
      // POLL rate limit — the DEDICATED `:poll:` bucket, not the catalog one, so a
      // generation in flight can never exhaust a catalog read's allowance (and vice
      // versa). Keyed on the install AND the self-bound viewer; see the constants in
      // `~/server/utils/block-catalog-rate-limit` for why the viewer half is
      // load-bearing rather than decorative. Placed after the guard and the flag
      // gate, ahead of the orchestrator token fetch, the orchestrator GET and the
      // inline moderation scan.
      //
      // ⚠️ NOT "ahead of everything this procedure spends", which an earlier revision
      // of this comment claimed. Three awaits precede it and a refused poll still pays
      // them: the ES256 verify, the revocation Redis read, an UNCACHED
      // `dbRead.appBlock.findUnique` on the replica (inside the guard's approval
      // check), and the session-user resolve plus Flipt eval in the flag gate. It
      // cannot be hoisted above the guard — it needs `claims.blockInstanceId`, which
      // does not exist until the token is verified — and it is deliberately NOT
      // hoisted above the flag gate either: this limiter RETURNS rather than throws
      // (below), so hoisting it would answer a viewer whose App Blocks access is
      // switched off with a bland "still processing" instead of the refusal they
      // should get. Fail-open on a redis incident.
      const pollRate = await checkBlockPollRateLimit(claims.blockInstanceId, userId);
      if (!pollRate.allowed) {
        recordBridgeRateLimitRefusal(
          'pollWorkflow',
          'poll',
          claims,
          pollRate.retryAfterSeconds,
          200
        );
        // 🔴 IT RETURNS A NON-TERMINAL SNAPSHOT. IT DOES NOT THROW.
        //
        // What a throw from this procedure does depends on its code. The hosts reply
        // via `pollFailureSnapshot` (`components/AppBlocks/failureSnapshot.ts`): no
        // tRPC code, a 5xx-class code, TIMEOUT, TOO_MANY_REQUESTS or
        // CLIENT_CLOSED_REQUEST reaches the block as `processing` and it polls again;
        // any other code reaches it as `failed`, which is TERMINAL for its watch loop.
        // So with the current hosts a thrown TOO_MANY_REQUESTS would no longer end the
        // loop. Returning still matters for two callers that do not go through them:
        //   - a host bundle loaded before that change, still open in a browser after
        //     this server deploys, turns ANY throw into `failed`;
        //   - the REST twin (`/api/v1/blocks/workflows/poll`) would answer a 429
        //     instead of a 200 non-terminal snapshot.
        // For either, a refused poll would make the block render a paid, still-running
        // generation as failed and stop looking. Nothing then refunds it —
        // `reverseBlockAuthorFee` and `settleCustomComfySpend` fire only on an
        // OBSERVED terminal status, and after the loop stops there is no observer.
        //
        // SHED THE WORK, NOT THE REQUEST. Returning here still skips everything the
        // bucket exists to bound — the orchestrator token fetch, the held GET, the
        // inline `screenGeneratedText` scan, the read-model write and both money
        // observers — at the cost of one Redis INCR and a small reply. The block sees
        // "no new information yet", keeps its loop, and converges on the next poll
        // that gets through.
        //
        // PRECEDENT, not invention: `submitWorkflow` below already returns a
        // snapshot rather than throwing for an over-budget submit, for the same
        // reason in the opposite direction — "the SDK treats throws as block
        // lifecycle errors but expects budget rejections as workflow outcomes the
        // block can recover from".
        //
        // ⚠️ WHAT THE RETURNED SNAPSHOT IS AND IS NOT. `status: 'processing'` is a
        // PLACEHOLDER meaning "not read this time", not an observation: the contract
        // has no `unknown` member, and both non-terminal values (`pending`,
        // `processing`) are equally uninformed about a workflow we deliberately did
        // not fetch. `workflowId` echoes the caller's own id because the SDK's
        // inbound validator DROPS a snapshot with an empty one (see
        // `components/AppBlocks/failureSnapshot.ts`), which would hang the block to
        // its 120s transport timeout instead of letting it re-poll. `throttled: true`
        // is what tells the block so: without it this reply is indistinguishable from
        // a real non-terminal snapshot, and the block's queue/ETA/progress display
        // would blank on every shed poll. A real snapshot never carries it.
        //
        // ⚠️ STATED COST: while a viewer is over this ceiling, a workflow that has
        // ALREADY gone terminal has its settle and its fee reversal DEFERRED, because
        // both observers live behind the read this skips. Bounded by the window, and
        // strictly smaller than the 25h stranded-reservation window clawgate #572
        // already accepted on this path — but it is a real deferral, not zero.
        return {
          snapshot: {
            workflowId: input.workflowId,
            status: 'processing' as const,
            // Not an observation: a block keeps its previous snapshot's values.
            throttled: true as const,
            // The meta a thrown refusal by this limit would carry, so the block can wait it out.
            rateLimit: appRateLimitMeta('apps.poll', pollRate.retryAfterSeconds),
          },
        };
      }
      // VIEWER SCOPE, before any orchestrator call: the id must name this viewer as its owner.
      assertBlockWorkflowMintedForViewer({ workflowId: input.workflowId, userId });
      const token = await getOrchestratorToken(userId, ctx);
      const requestedWait = resolveBlockPollWaitSeconds(input.waitSeconds);
      const releaseHoldSlot =
        requestedWait !== undefined
          ? await acquireBlockPollHoldSlot(
              claims.blockInstanceId,
              userId,
              MAX_BLOCK_POLL_CONCURRENT_HOLDS
            )
          : null;
      const waitSeconds = releaseHoldSlot ? requestedWait : undefined;
      let workflow: Awaited<ReturnType<typeof getWorkflow>>;
      try {
        workflow = await getWorkflow({
          token,
          path: { workflowId: input.workflowId },
          // `undefined` when there is no hold, so the request is byte-identical
          // to the pre-long-poll one rather than carrying a `?wait=0`.
          //
          // `until: 'change'`: a held read returns as soon as the workflow or one
          // of its steps moves (a status change, or a job event while a step is
          // processing — which is what refreshes its progress), not only at
          // completion, so the block's queue position / ETA / progress is fresh
          // instead of up to a whole hold stale. A workflow that is already
          // terminal is answered at once either way (the orchestrator skips the
          // hold for a final status). Sent only with a hold: without `wait` it
          // means nothing. More round trips per running workflow, bounded by the
          // `:poll:` bucket above and the hold-slot cap.
          ...(waitSeconds !== undefined
            ? { query: { wait: waitSeconds, until: 'change' as const } }
            : {}),
        });
      } finally {
        await releaseHoldSlot?.();
      }
      // APP SCOPE — the orchestrator's own record must agree this is the calling app's workflow.
      // It runs here, on the fetched record, because the tag lives on the record; it is still
      // ahead of every line below that publishes anything derived from it back to the block.
      assertBlockWorkflowTaggedForApp({ tags: workflow.tags, appId: claims.appId });
      // 🔴 THE OUTPUT-MODERATION BOUNDARY. `snapshotFromWorkflow` cannot emit
      // generated text: it publishes `imageUrls` off `extractOutput`, which a
      // text-posture entry may not declare (`TextOutputSurface.extractOutput?:
      // never`, registry clause 8-ii, and the posture gate on the extractor call
      // itself). So this wrapper is the only producer of `textOutputs`, and it
      // scans before it produces.
      //
      // 🔴 IT IS NOT THE ONLY BLOCK-REACHABLE READ OF A WORKFLOW, and an earlier
      // revision of this comment said "the poll is the surface that matters",
      // which is an overclaim a reviewer would stop checking at. THREE other
      // procedures reach `projectAppWorkflow` unwrapped:
      //   - `queryAppWorkflows` — returns up to 50 projections per call.
      //   - `cancelAppWorkflow` — returns one.
      //   - `publishGenerationOutputs` — the SHARPEST of the three, and the one
      //     an enumeration is most likely to miss because it returns no
      //     projection to the block at all: it reads `projectAppWorkflow(...)
      //     .images`, then FETCHES each selected `url` server-side and uploads
      //     it into a public civitai `Image` row. A smuggled url would not just
      //     be displayed, it would be ingested.
      // What makes all three safe is stated at each of them (`AppWorkflow`
      // carries no text field and its `images` are posture-gated, so a text step
      // contributes nothing — not even a url), not this sentence.
      const snapshot = await attachModeratedStepTextOutputs(
        snapshotFromWorkflow(workflow, await resolveBlockOutputView(claims)),
        workflow,
        {
          userId,
          // 🔴 The token's server-minted maturity ceiling — same source the
          // submit-phase prompt audit uses. Never a request-body field.
          isGreen: resolveBlockMaturity(claims).isGreen,
          appId: claims.appId,
          // 🔴 `claims.appBlockId` (`AppBlock.id`, `apb_<ulid>`), NOT
          // `claims.blockId` — which is `AppBlock.blockId`, the publish request's
          // SLUG, and joins to nothing. The value is telemetry-only (no column, no
          // FK), so the wrong claim fails silently. See the field's doc on
          // `StepOutputModerationRequest`.
          appBlockId: claims.appBlockId,
        }
      );
      // G6 — mirror an observed TERMINAL status into the durable read-model.
      // There is no orchestrator completion callback, so without an observed
      // terminal status `block_workflows` rows can stay `pending`. Page apps
      // already poll this proc to terminal, so the queue that
      // `listMyWorkflows` rebuilds on reload converges as a side effect of the
      // poll. Fires ~once (only on a terminal status, not on 2s intermediate
      // polls), page-shape-agnostic (keyed on workflowId), and BEST-EFFORT: a
      // read-model write failure must NEVER fail the poll (its contract is to
      // return the snapshot). `updateBlockWorkflowStatus` is an indexed UPDATE
      // that no-ops (0 rows) when the row was never recorded (dev:live tokens).
      //
      // The write is TRANSITION-ONLY (1 only when the row's status changed), and
      // that 1 is what makes the succeeded-without-media counter once-per-
      // workflow: this branch runs on EVERY poll of a finished workflow.
      //
      // Keyed on the workflow's REAL status, not `snapshot.status`: the app is told
      // `processing` while an output waits for its rating (`appWorkflowStatus`), and
      // the read model, the counter and settle must not wait on that.
      const finishedStatus = orchestratorBlockStatus(workflow);
      if (TERMINAL_BLOCK_WORKFLOW_STATUSES.has(finishedStatus)) {
        try {
          const { updateBlockWorkflowStatus } = await import(
            '~/server/services/blocks/block-workflows.service'
          );
          const transitioned = await updateBlockWorkflowStatus({
            workflowId: input.workflowId,
            status: finishedStatus,
          });
          if (transitioned === 1) {
            const noMedia = classifySucceededWithoutMedia(workflow, { status: finishedStatus });
            if (noMedia) recordSucceededWithoutMedia(noMedia.stepType, noMedia.reason);
          }
        } catch {
          /* best-effort: a read-model write failure never breaks the poll */
        }
        // Post-paid SETTLE-TO-ACTUAL (plan §5.3): refund the reserved CEILING
        // down to the workflow's REAL accrued cost on every reservation key.
        // Self-scoping + idempotent (a settle record is written only by a submit
        // that reserved a ceiling — customComfy, a post-paid registry step, or a
        // pass-through step — and is consumed once via GET+DEL), and best-effort
        // (never throws) — so it is safe to call for ANY terminal workflow; a
        // txt2img / already-settled workflow simply no-ops.
        await settleCustomComfySpend({
          workflowId: input.workflowId,
          actualCost: snapshot.cost?.total ?? 0,
        });
      }
      // 🔴 THE AUTHOR FEE FOLLOWS THE GENERATION'S OWN REFUND. A workflow that
      // failed, expired or was cancelled is refunded by the orchestrator — in
      // full when it delivered nothing, prorated by undelivered output
      // otherwise — so a fee left standing on it charges the viewer for an
      // app's contribution to work they never received, and pays the author out
      // of it on the next settlement run. Reverses the debit and deletes the
      // unsettled accrual; a row whose accrual day is already settleable is
      // refused, not clawed back.
      //
      // 🔴 OUTSIDE THE READ-MODEL BLOCK ABOVE, AND CARRYING ITS OWN TERMINAL
      // CHECK, DELIBERATELY. All three fee-reversal observers in this file —
      // this one, `cancelWorkflow` and `cancelAppWorkflow` — now spell the same
      // compound guard, so the rule is one shape a source guard can enumerate
      // rather than "terminal by enclosure here, by condition there". The
      // enclosure was correct; it was not CHECKABLE, and the cancel paths got it
      // wrong precisely because there was nothing to copy.
      //
      // Self-scoping and idempotent, for the same reasons `settleCustomComfySpend`
      // above is: the reversal claims its row with a guarded DELETE, so only one
      // of the many terminal polls this proc serves can ever refund, and a
      // workflow that never accrued a fee no-ops. Never throws — this proc's
      // contract is to return the snapshot.
      if (
        TERMINAL_BLOCK_WORKFLOW_STATUSES.has(snapshot.status) &&
        snapshot.status !== 'succeeded'
      ) {
        await reverseBlockAuthorFee({
          workflowId: input.workflowId,
          terminalStatus: snapshot.status,
        });
      }
      return { snapshot };
    }),

  /**
   * G6 — persistent block output queue read. Returns the CALLING VIEWER's OWN
   * recent workflows for the CALLING app block, newest first, keyset-paginated
   * + bounded. Lets a block rebuild its in-flight+done generation queue on load
   * (today the queue is client-side only, held in the iframe's memory, and lost
   * on reload / device switch).
   *
   * SERVER-SCOPED: both the viewer (`userId` from the token `sub`) and the app
   * block (`claims.appBlockId` from the JWT) are derived from the VERIFIED block
   * token — NEVER from client input — so a block can only ever read the queue of
   * the exact viewer whose session minted the token, scoped to that one app
   * block. Auth model is IDENTICAL to pollWorkflow's block-token gate. A `.query`
   * (read): returns the PERSISTED status per item; the block polls the
   * orchestrator for live details/images via `pollWorkflow`.
   */
  listMyWorkflows: publicProcedure
    // Block-JWT-authed (no session for dev:live) — flag evaluated against the
    // TOKEN subject below, not the `enforceAppBlocksFlag` middleware's ctx.user.
    .input(
      z.object({
        blockToken: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional(),
        cursor: z.string().min(1).max(128).nullish(),
      })
    )
    .query(async ({ input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      const userId = parseSubjectUserId(claims.sub);
      if (userId == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'workflow list requires authenticated viewer',
        });
      }
      // App-Blocks flag gate, evaluated against the TOKEN subject (not ctx.user).
      await assertAppBlocksEnabledForTokenUser(userId);
      // RATE LIMIT: NONE, DELIBERATELY — and this is a REVERSAL, recorded as one.
      //
      // clawgate #569 added a catalog-bucket limit here and the round-0 audit asked for
      // it back out. The audit is right, and the tell was in the limit's own written
      // justification: it argued that this is "a ≤50-row keyset read whose cadence is a
      // page reload" — i.e. it conceded, in the sentence meant to justify the ceiling,
      // that the ceiling is four orders of magnitude above the traffic. **A limit whose
      // rationale is its own enormous margin bounds nothing.** What it does do is real:
      // it adds a throw path to a read, on a bucket whose key is `page_<appBlockId>` for
      // a page app — shared platform-wide by every viewer of that app — so this
      // procedure's only measurable effect was to spend another viewer's allowance.
      //
      // WHAT BOUNDS IT INSTEAD: the work is one indexed keyset query capped at 50 rows
      // by the input schema, server-scoped to (viewer, appBlockId) off the verified
      // token. Cost per call is flat and small, and a block cannot widen it.
      //
      // 🔴 THE GENERAL RULE THIS IS AN INSTANCE OF, because #569's own non-goals say it
      // and it still happened: do not add a limit reflexively. This one was named by
      // neither the card nor any review lane — it arrived because the procedure was in
      // the population and everything else in the population had one.
      const { listMyBlockWorkflows } = await import(
        '~/server/services/blocks/block-workflows.service'
      );
      // appBlockId is bound from the token (server-scoped) — a block cannot ask
      // for another app's queue.
      return listMyBlockWorkflows({
        userId,
        appBlockId: claims.appBlockId,
        limit: input.limit,
        cursor: input.cursor,
      });
    }),

  /**
   * Cancel a running workflow on the orchestrator (a real server-side stop).
   *
   * SCOPE — the same two assertions `pollWorkflow` makes, and FAIL-CLOSED ahead of the side effect.
   * `workflowId` is request input, so `block-workflow-access.ts` is what binds it: the id must name
   * the CALLING VIEWER as its owner, and the orchestrator's own record for it must carry the
   * CALLING APP's `app-block:<appId>` provenance tag. Both hold BEFORE the cancel is issued — which
   * is why this reads the workflow first (the tag lives on that record) rather than only
   * afterwards. See `pollWorkflow` for why this is NOT the same pair `cancelAppWorkflow` uses.
   *
   * COST + THE FAILURE MODE THAT BUYS, stated because the read-first order is what introduces it.
   * Cancel is now GET + PATCH + GET. The pre-read is bounded by the module's 20s orchestrator read
   * backstop, so a parked read refuses the cancel rather than issuing one it could not authorize —
   * the deliberate trade: a scope check that runs after the stop has not scoped anything. A refused
   * cancel reaches the block as a failure snapshot and is retryable.
   *
   * After the cancel PATCH lands we re-read the workflow and return its (now-canceled) snapshot so
   * the block can render the terminal state. 🔴 A cancel of an ALREADY-TERMINAL workflow does NOT
   * throw: `cancelWorkflow` passes no `throwOnError`, so a non-2xx PATCH resolves silently and the
   * re-read returns the workflow's real terminal status. (An earlier revision of this docblock said
   * such a cancel "surfaces as the mutation throwing"; it does not, and never did.)
   */
  cancelWorkflow: publicProcedure
    // Block-JWT-authed (no session for dev:live) — flag evaluated against the
    // TOKEN subject below, not the `enforceAppBlocksFlag` middleware's ctx.user.
    .input(
      z.object({
        blockToken: z.string().min(1),
        workflowId: z.string().min(1).max(64),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      const userId = parseSubjectUserId(claims.sub);
      if (userId == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'workflow cancel requires authenticated viewer',
        });
      }
      // App-Blocks flag gate, evaluated against the TOKEN subject (not ctx.user).
      await assertAppBlocksEnabledForTokenUser(userId);
      // 🔴 RATE LIMIT — the CATALOG bucket, weight 1, per `blockInstanceId`. THIS
      // RESOLVES THE cancelWorkflow / cancelAppWorkflow ASYMMETRY (clawgate #569,
      // criterion 3) IN THE DIRECTION OF LIMITING, and the reason is that the
      // asymmetry was backwards: `cancelAppWorkflow` already carries this exact
      // limiter, and its comment justifies it by saying "cancel is the HEAVIER
      // path (2 orchestrator GETs + 1 DELETE + 1 DB lookup per call), so it MUST
      // be bounded exactly like the sibling queryAppWorkflows". Every word of
      // that applies here and then some: this procedure is GET + PATCH + GET, and
      // it additionally runs the inline output-moderation scan on the re-read
      // snapshot, which `cancelAppWorkflow` does not. So the limited sibling was
      // the cheaper of the two. The other direction — removing the limit from
      // `cancelAppWorkflow` — would have meant deleting a bound from a path whose
      // own comment argues for it, on the strength of nothing.
      //
      // Fail-open on a redis incident, like every sibling; it bounds abuse, it
      // does not guarantee a ceiling.
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(
          'cancelWorkflow',
          'catalog',
          claims,
          rate.retryAfterSeconds,
          200
        );
        // 🔴 IT RETURNS A NON-TERMINAL SNAPSHOT, FOR EXACTLY THE REASON `pollWorkflow`
        // DOES — AND THIS SITE IS WHERE THAT INSIGHT WAS NEARLY MISSED. An earlier
        // revision of this change threw `TOO_MANY_REQUESTS` here while carefully
        // returning from the poll, as though the hazard were a property of polling. It
        // is not: it is a property of the HOST WRAPPER, and both cancel hosts have the
        // identical one. `PageBlockHost.tsx` and `IframeHost.tsx` wrap
        // `cancelWorkflowMutation` in `catch (err) { send('WORKFLOW_CANCELED', {
        // snapshot: failureSnapshot(err) }) }`, and `failureSnapshot` returns
        // `status: 'failed'` — terminal.
        //
        // WHAT THAT DID: a block cancels a RUNNING, PAID workflow while the shared
        // catalog bucket is exhausted → the 429 throws → the host converts it to a
        // failed snapshot → the block stops watching. The workflow is still running on
        // the orchestrator, the Buzz is still spent, and the cancel never happened. The
        // block has been told the opposite of the truth in both directions at once.
        //
        // Returning still sheds everything the bucket exists to bound — the orchestrator
        // token fetch, the scope read, the PATCH, the re-read, the moderation scan and
        // both money observers — for one Redis INCR.
        //
        // ⚠️ `status: 'processing'` is the HONEST answer here, more so than at the poll:
        // we did not issue the cancel, so the workflow IS still running. The caller can
        // retry the cancel, which is the correct next action and the one a terminal
        // `failed` forecloses.
        return {
          snapshot: {
            workflowId: input.workflowId,
            status: 'processing' as const,
            // Not an observation: a block keeps its previous snapshot's values.
            throttled: true as const,
            // The meta a thrown refusal by this limit would carry, so the block can wait it out.
            rateLimit: appRateLimitMeta('apps.catalog', rate.retryAfterSeconds),
          },
        };
      }
      // VIEWER SCOPE, before any orchestrator call: the id must name this viewer as its owner.
      assertBlockWorkflowMintedForViewer({ workflowId: input.workflowId, userId });
      const token = await getOrchestratorToken(userId, ctx);
      // APP SCOPE — read the record FIRST so the provenance tag can be asserted while the cancel
      // is still un-issued. Both scopes hold before anything is stopped.
      const existing = await getWorkflow({ token, path: { workflowId: input.workflowId } });
      assertBlockWorkflowTaggedForApp({ tags: existing.tags, appId: claims.appId });
      await cancelWorkflow({ workflowId: input.workflowId, token });
      const workflow = await getWorkflow({ token, path: { workflowId: input.workflowId } });
      // Same output-moderation boundary as `pollWorkflow`. A CANCEL still
      // returns a snapshot of whatever the orchestrator had produced, so it is a
      // real text-publishing surface and not a formality.
      const snapshot = await attachModeratedStepTextOutputs(
        snapshotFromWorkflow(workflow, await resolveBlockOutputView(claims)),
        workflow,
        {
          userId,
          isGreen: resolveBlockMaturity(claims).isGreen,
          appId: claims.appId,
          // Same as `pollWorkflow`: the `apb_<ulid>` PK, never the slug.
          appBlockId: claims.appBlockId,
        }
      );
      // customComfy post-paid SETTLE (plan §5.3): a mid-run cancel BILLS the
      // accrued cost, and that accrued portion is non-refundable — post-billing
      // handlers recompute the authoritative cost from measured RUNTIME, so the
      // orchestrator exempts them from the blob-delivery proration below
      // (WorkflowStepManager.GetUndeliveredFractionAsync) to avoid double-refunding.
      // Settle therefore refunds the reserved CEILING down to that accrued
      // `cost.total` on BOTH reservation keys. Self-scoping + idempotent +
      // best-effort — a txt2img / non-customComfy cancel has no settle record and
      // no-ops here.
      //
      // 🔴 DO NOT QUOTE THE "non-refundable" CLAUSE AS A GENERAL CANCEL RULE.
      // It scopes to customComfy post-paid only. A NON-customComfy cancel IS
      // prorated by the orchestrator: the workflow is re-priced by the share of
      // each job's output blobs that never landed and the difference is refunded
      // (a job that delivered nothing refunds in full). civitai/cli read this
      // comment as universal and shipped "cancel does not undo the charge" to
      // users for months — wrong, and wrong in the direction that costs them.
      // Retracted in civitai/cli#336; see civitai/cli#307 for the trace.
      await settleCustomComfySpend({
        workflowId: input.workflowId,
        actualCost: snapshot.cost?.total ?? 0,
      });
      // 🔴 THE AUTHOR FEE FOLLOWS THE GENERATION — see `pollWorkflow`. A cancel is
      // the same question as a terminal poll: the orchestrator prorates a
      // non-customComfy cancel by undelivered output (a job that delivered nothing
      // refunds in full), so the fee goes back whole. It is the conservative
      // direction, chosen deliberately: this path has no settled-cost number to
      // prorate a fee against, and over-refunding a ≤100 ⚡ fee is the error to
      // make. Self-scoping, idempotent (status-guarded DELETE) and non-throwing.
      //
      // 🔴 THE `succeeded` GUARD IS NOT COPY-PASTE FROM THE POLL — THIS PATH IS
      // WHERE IT EARNS ITS KEEP. A cancel RACES completion: the workflow can
      // finish between the scope read and `cancelWorkflow`, and the re-read below
      // then reports `succeeded`. The viewer got their generation and the
      // orchestrator refunds nothing, so reversing the fee there would hand back
      // money for work that was delivered — the only direction of this reversal
      // that costs the author rather than protecting the viewer.
      //
      // 🔴 AND TERMINAL-NESS IS THE OTHER HALF, WHICH `!== 'succeeded'` ALONE DOES
      // NOT GIVE. `cancelWorkflow` passes no `throwOnError`, so a non-2xx PATCH
      // RESOLVES (the docblock above says so) and the re-read then returns the
      // workflow's real, still-RUNNING status. `'processing' !== 'succeeded'` is
      // true, so a cancel that did not take would have deleted the accrual and
      // refunded the viewer on a workflow that goes on to succeed: the viewer
      // keeps the generation AND the fee, and the author is paid nothing. The poll
      // site is already inside a terminal check; this one has to say it.
      if (
        TERMINAL_BLOCK_WORKFLOW_STATUSES.has(snapshot.status) &&
        snapshot.status !== 'succeeded'
      ) {
        await reverseBlockAuthorFee({
          workflowId: input.workflowId,
          terminalStatus: snapshot.status,
        });
      }
      return { snapshot };
    }),

  /**
   * App generator SUBQUEUE read — the calling app's OWN tag-scoped slice of the
   * viewer's generation workflows, projected to the clean `AppWorkflow` wire
   * shape (see projectAppWorkflow). Backs an app rebuilding its in-flight+done
   * generation queue WITH live image results (distinct from `listMyWorkflows`,
   * which reads only the persisted status read-model, and `pollWorkflow`, which
   * reads ONE workflow).
   *
   * TWO independent scoping boundaries, both server-derived from the VERIFIED
   * token — NEVER client input:
   *   1. USER scope — the orchestrator LIST is called with the viewer's OWN
   *      per-user orchestrator token, so it only ever returns that user's
   *      workflows (the personal-queue read works the same way).
   *   2. APP scope — a HOST-FORCED positive `tags:['app-block:<appId>']` filter
   *      (`appBlockTag(claims.appId)`). This is the SECURITY BOUNDARY that keeps
   *      the read to the app's OWN subqueue and OUT of the user's personal gens.
   *      The input schema exposes NO `tags` field, so a block CANNOT pass/override
   *      tags to widen the filter — the host tag is the only tag, always applied.
   *
   * MUTATION (not query) DELIBERATELY, for the same bearer-token-in-URL reason as
   * every other block-token proc (a `.query` leaks the JWT into `?input=…` /
   * logs / Referer where it is replayable within its TTL).
   *
   * Order (each step fail-closed): verify token → require `ai:write:budgeted`
   * (same trust boundary as submit — an app that can submit gens can read its own
   * subqueue) → self-bind userId off `claims.sub` (UNAUTHORIZED for anon) →
   * App-Blocks kill-switch against the TOKEN subject → per-instance rate limit →
   * orchestrator LIST with the host-forced tag → project + return. (The consent
   * scope above is the authority; the author capability no longer gates runtime.)
   */
  queryAppWorkflows: publicProcedure
    // Block-JWT-authed (no session for dev:live) — flag evaluated against the
    // TOKEN subject below, not the `enforceAppBlocksFlag` middleware's ctx.user.
    .input(
      z.object({
        blockToken: z.string().min(1),
        cursor: z.string().min(1).max(256).nullish(),
        limit: z.number().int().min(1).max(50).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      // Same trust boundary as submit: an app authorized to spend the viewer's
      // Buzz on generation can read the subqueue of gens it produced.
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      const userId = parseSubjectUserId(claims.sub);
      if (userId == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'workflow query requires authenticated viewer',
        });
      }
      // App-Blocks flag gate, evaluated against the TOKEN subject (not ctx.user).
      await assertAppBlocksEnabledForTokenUser(userId);
      // Per-instance rate limit (shared blocks limiter), BEFORE the orchestrator
      // call. Bounds a block hammering the LIST onto the origin. Fail-open on a
      // redis incident (same posture as the buzz self-read bridges).
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(
          'queryAppWorkflows',
          'catalog',
          claims,
          rate.retryAfterSeconds
        );
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }
      const token = await getOrchestratorToken(userId, ctx);
      // HOST-FORCED per-app tag — the ONLY tag passed (the input has no `tags`
      // field), so a block can never remove/override/widen it. queryWorkflows
      // itself prepends 'civitai', yielding a positive AND-match of
      // ['civitai', 'app-block:<appId>'] scoped to the viewer's own workflows.
      const { nextCursor, items } = await queryWorkflows({
        token,
        tags: [appBlockTag(claims.appId)],
        take: input.limit ?? 20,
        cursor: input.cursor ?? undefined,
        hideMatureContent: false,
      });
      // 🔴 DELIBERATELY *NOT* WRAPPED IN `attachModeratedStepTextOutputs`, and
      // here is exactly what makes that safe — stated as what it is, so nobody
      // reads a structural guarantee where there is a narrower one.
      //
      //   1. `AppWorkflow` HAS NO TEXT FIELD. The projection's return type is
      //      `{ workflowId, status, images, cost, createdAt }` — there is no
      //      `textOutputs`/`textOutputWithheld` to populate, so wrapping would
      //      have nowhere to put a verdict. A block that wants a text step's
      //      output polls `pollWorkflow`, which is wrapped.
      //   2. `images` IS POSTURE-GATED FOR A REGISTERED STEP. `projectAppWorkflow`
      //      calls a registered entry's `extractOutput` only when
      //      `postureProducesMedia(...)`, and a text-posture entry cannot declare
      //      one at all (`TextOutputSurface.extractOutput?: never`, registry
      //      clause 8-ii). So a registered text step contributes NOTHING here —
      //      not even a url.
      //
      //      ⚠️ THAT NO LONGER COVERS THE WHOLE ARRAY, and saying so is the point
      //      of restating it: the PASS-THROUGH arm's branch pushes media into
      //      `images` with no registry entry and no posture at all. What bounds
      //      that branch is different and narrower — it fires only for a step
      //      carrying the server-stamped `BLOCK_STEP_NAME`, and it lifts only
      //      values with the orchestrator `Blob` shape. Do not read "posture-
      //      gated" as a property of `images`.
      //
      // 🔴 AND THE COST ARGUMENT, because it is the reason not to "just wrap it
      // for symmetry": this returns up to 50 workflows per call, so wrapping
      // would mean up to 50 inline xGuard scans on a rate-limited read path.
      // If `AppWorkflow` ever GAINS a text field, wrapping stops being optional
      // and the per-page fan-out has to be solved, not skipped.
      const outputView = await resolveBlockOutputView(claims);
      return {
        workflows: items.map((item) => projectAppWorkflow(item, outputView)),
        cursor: nextCursor ?? null,
      };
    }),

  /**
   * Cancel ONE workflow in the calling app's OWN subqueue — FAIL-CLOSED.
   *
   * The orchestrator's by-id GET/PATCH/DELETE `/{workflowId}` endpoints do NOT
   * verify caller-vs-workflow ownership, so canceling with the viewer's token is
   * NOT by itself a gate — a guessed/forged id belonging to another user (or a
   * non-app personal generation) could otherwise be canceled. This procedure
   * COMPENSATES with a two-part guard BEFORE the cancel:
   *   (a) OWNERSHIP+ATTRIBUTION — the `block_workflows` read-model must carry a
   *       row for the exact (userId from token `sub`, appBlockId from token,
   *       workflowId) tuple (`blockWorkflowOwnedByAppUser`). This is the durable
   *       USER binding the orchestrator lacks — the load-bearing check.
   *   (b) APP TAG — the orchestrator's OWN record for the workflow must carry the
   *       `app-block:<appId>` tag (defense-in-depth: the two systems must agree it
   *       is this app's workflow).
   * If EITHER fails → FORBIDDEN and the orchestrator cancel is NEVER called.
   *
   * MUTATION for the bearer-token-in-URL reason (see queryAppWorkflows). Scope +
   * gate order identical to queryAppWorkflows/cancelWorkflow.
   */
  cancelAppWorkflow: publicProcedure
    // Block-JWT-authed (no session for dev:live) — flag evaluated against the
    // TOKEN subject below, not the `enforceAppBlocksFlag` middleware's ctx.user.
    .input(
      z.object({
        blockToken: z.string().min(1),
        workflowId: z.string().min(1).max(64),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      const userId = parseSubjectUserId(claims.sub);
      if (userId == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'workflow cancel requires authenticated viewer',
        });
      }
      // App-Blocks flag gate, evaluated against the TOKEN subject (not ctx.user).
      await assertAppBlocksEnabledForTokenUser(userId);
      // Per-instance rate limit (shared blocks limiter), BEFORE any orchestrator
      // read/DELETE and before this resolver's own DB lookups. It is NOT before
      // every DB query on the request: `authorizeBlockBridgeToken` above already
      // spent a Redis GET and an indexed `appBlock.findUnique` on the replica, and
      // the limiter cannot be hoisted above them because it is keyed on
      // `claims.blockInstanceId`. Cancel is the HEAVIER path (2 orchestrator GETs +
      // 1 DELETE + 1 DB lookup per call), so it MUST be bounded exactly like the
      // sibling queryAppWorkflows — same key (blockInstanceId) + scope. Fail-open
      // on a redis incident (matches the buzz self-read bridges / query proc).
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(
          'cancelAppWorkflow',
          'catalog',
          claims,
          rate.retryAfterSeconds
        );
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }
      // GUARD (a): the durable user+app-block-bound ownership proof. Bound
      // entirely from the verified token — a block can only ever authorize a
      // workflow it actually submitted for THIS viewer. Fail-closed.
      const { blockWorkflowOwnedByAppUser } = await import(
        '~/server/services/blocks/block-workflows.service'
      );
      const owned = await blockWorkflowOwnedByAppUser({
        userId,
        appBlockId: claims.appBlockId,
        workflowId: input.workflowId,
      });
      if (!owned) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'workflow is not in this app subqueue',
        });
      }
      const token = await getOrchestratorToken(userId, ctx);
      // GUARD (b): re-read the workflow and assert the orchestrator's OWN record
      // carries the per-app tag — defense-in-depth over (a). Done with the
      // viewer's token (which does NOT itself gate ownership per the note above).
      const workflow = await getWorkflow({ token, path: { workflowId: input.workflowId } });
      assertBlockWorkflowTaggedForApp({ tags: workflow.tags, appId: claims.appId });
      // Both guards passed — cancel, then re-read + project the terminal state.
      await cancelWorkflow({ workflowId: input.workflowId, token });
      const canceled = await getWorkflow({ token, path: { workflowId: input.workflowId } });
      const canceledWorkflow = projectAppWorkflow(canceled, await resolveBlockOutputView(claims));
      // 🔴 THE AUTHOR FEE FOLLOWS THE GENERATION — the THIRD observer, and the one
      // slice 2b originally missed. This procedure issues a real orchestrator
      // cancel (the sibling `blocks.cancelWorkflow` above does the same thing for
      // a different caller shape), so a block cancelling a queued generation
      // through it gets the generation refunded by the orchestrator while the
      // accrual row stands — and the nightly settlement then mints that fee to the
      // author. Viewer refunded for the generation, still charged the fee, author
      // paid for work nobody received.
      //
      // The compound guard is the same one `pollWorkflow` and `cancelWorkflow`
      // carry, for the same two reasons: `cancelWorkflow` resolves even on a
      // non-2xx PATCH, so a cancel that did not take re-reads as still RUNNING and
      // must not reverse; and a cancel RACES completion, so a re-read reporting
      // `succeeded` means the viewer got their generation and the orchestrator
      // refunds nothing. Self-scoping, idempotent and non-throwing.
      if (
        TERMINAL_BLOCK_WORKFLOW_STATUSES.has(canceledWorkflow.status) &&
        canceledWorkflow.status !== 'succeeded'
      ) {
        await reverseBlockAuthorFee({
          workflowId: input.workflowId,
          terminalStatus: canceledWorkflow.status,
        });
      }
      // 🔴 UNWRAPPED, for the SAME two reasons `queryAppWorkflows` is (see the
      // note there): `AppWorkflow` carries no text field, and its `images` are
      // posture-gated so a text step contributes nothing. The cost argument does
      // NOT apply here — this is one workflow, not a page — so if `AppWorkflow`
      // ever gains a text field, THIS is the cheap one to wrap first. (The
      // sibling `blocks.cancelWorkflow`, which returns a full snapshot rather
      // than this projection, IS wrapped.)
      return { workflow: canceledWorkflow };
    }),

  /**
   * PUBLISH selected outputs of ONE of the calling app's OWN workflows as bare,
   * REAL-SCANNED public `Image` rows — the write half of the Model-Benchmarking
   * shared-grid seam. FAIL-CLOSED, and the same gate order as
   * queryAppWorkflows/cancelAppWorkflow up to the ownership guard, plus one gate
   * those two do not carry: the request must arrive with the viewer's signed-in
   * session (`protectedProcedure`, API-key and OAuth-token requests refused), and
   * the token's subject must be that session's user. That comparison runs right
   * after the non-anon subject check, before any flag read, rate bucket or
   * orchestrator call.
   *
   * The block sends `workflowId` + optional `imageIndexes` (POSITIONS in the
   * `outputs` list queryAppWorkflows exposes; a restricted position is refused) —
   * NEVER urls: the HOST
   * resolves the orchestrator urls SERVER-SIDE from the ownership-verified
   * workflow, fetches + re-uploads each selected output to civitai storage, and
   * creates each `Image` with DEFAULT ingestion (real NSFW scan; NO skipIngestion)
   * and NO postId — a bare row, no Post / gallery / feed / reward / notification.
   * So a sandboxed iframe can never inject an arbitrary blob NOR publish someone
   * else's workflow.
   *
   * Two fail-closed ownership guards BEFORE any byte is fetched (mirrors
   * cancelAppWorkflow): (a) `blockWorkflowOwnedByAppUser` — the durable
   * (userId-from-token, appBlockId-from-token, workflowId) binding the
   * orchestrator lacks; (b) the orchestrator's own record must carry the
   * `app-block:<appId>` tag. Either fails → FORBIDDEN, nothing is published.
   * An ephemeral dev-tunnel token never gets a row (the FK rejects its synthetic
   * app id), so when the row is absent that token class (only that class) proves
   * (a) instead from the viewer-minted workflow id plus the server-stamped
   * per-instance tag — see the comment at guard (a).
   *
   * MUTATION for the bearer-token-in-URL reason (see queryAppWorkflows).
   */
  publishGenerationOutputs: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(publishGenerationOutputsInput)
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizePublishRequest(input.blockToken, ctx.user.id);
      const flagOn = await isAppPublishStandingConsentEnabledFor(ctx.user);
      const { result, items } = await publishOutputsForBlock({ ctx, claims, userId, input });
      if (flagOn) {
        void recordPublishInvocation({ claims, userId, items, consentKind: 'click' });
      }
      // The opt-in is a preference saved after the click it rode on: if it does not save, this
      // publish still stands and the next one asks again.
      if (
        flagOn &&
        input.rememberConsent === true &&
        input.runningVersionSha !== undefined &&
        mayHoldPublishStanding(ctx, claims)
      ) {
        await rememberPublishStanding(userId, claims.appBlockId, input.runningVersionSha).catch(
          () => undefined
        );
      }
      return result;
    }),

  /**
   * Publish WITHOUT the host's confirm, on the viewer's standing opt-in for this app. The host
   * calls it only for a publish that follows a real click inside the app, naming only outputs
   * of workflows this page submitted. Any refusal here but a BAD_REQUEST sends the host back to
   * the confirm; a BAD_REQUEST (a malformed request, or from the shared publish body) is replied
   * to the block as-is.
   *
   * The procedure requires the flag, a real session on an ordinary token, the opt-in for exactly
   * this app, viewer and approved version on a live spend grant, a token minted for a page
   * running that version, and workflows created under the calling token, then a
   * fail-closed per-window cap on calls and, once the outputs are known, on images. The publish
   * itself is the SAME body as the confirmed publish, so every per-item gate runs unchanged. Its
   * Activity row is written through the shared audit writer and awaited before any image is
   * minted: a publish without asking is never unrecorded.
   */
  publishGenerationOutputsStanding: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(publishGenerationOutputsInput)
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizePublishRequest(input.blockToken, ctx.user.id);
      const refuse = (message: string): never => {
        throw new TRPCError({ code: 'FORBIDDEN', message });
      };
      if (!(await isAppPublishStandingConsentEnabledFor(ctx.user))) {
        refuse('publishing without asking is not enabled');
      }
      if (!mayHoldPublishStanding(ctx, claims)) refuse('this session asks for each publish');
      const [scopeGrant, rateLimit] = await Promise.all([
        import('~/server/services/blocks/scope-grant.service'),
        import('~/server/utils/block-catalog-rate-limit'),
      ]);
      // Keyed on the version this page loaded: a tab still on an older bundle asks.
      const versionKey =
        claims.runningVersionSha === undefined
          ? null
          : await scopeGrant.readAppPublishStandingVersionKey(claims.appBlockId, {
              runningSha: claims.runningVersionSha,
            });
      if (
        versionKey == null ||
        !(await scopeGrant.readPublishStanding(userId, claims.appBlockId, versionKey))
      ) {
        refuse("you have not chosen to publish this app's outputs without asking");
      }
      // Only outputs of workflows created under the calling token; older outputs of the
      // same viewer and app publish through the confirm.
      const requested = (
        input.items ? input.items.map((item) => item.workflowId) : [input.workflowId]
      ).filter((id): id is string => typeof id === 'string');
      const { allSubmittedOnMount } = await import(
        '~/server/services/blocks/standing-mount-workflows'
      );
      if (
        !(await allSubmittedOnMount(claims, [...new Set(requested)], {
          userId,
          appBlockId: claims.appBlockId,
        }))
      ) {
        refuse('only outputs this page made can publish without asking');
      }
      if (!(await rateLimit.claimBlockStandingPublishSlot(userId, claims.appBlockId))) {
        throwAppRateLimited(
          'apps.standing-publish',
          BLOCK_STANDING_CONSENT_RATE_LIMIT_WINDOW_SECONDS,
          'too many publishes without asking in the last minute'
        );
      }
      const audit: { row: { id: bigint; asked: PublishedItem[] } | null } = { row: null };
      try {
        const { result, items } = await publishOutputsForBlock({
          ctx,
          claims,
          userId,
          input,
          beforeMint: async (asked) => {
            if (
              !(await rateLimit.claimBlockStandingPublishImages(
                userId,
                claims.appBlockId,
                asked.length
              ))
            ) {
              throwAppRateLimited(
                'apps.standing-publish',
                BLOCK_STANDING_CONSENT_RATE_LIMIT_WINDOW_SECONDS,
                'too many images published without asking in the last minute'
              );
            }
            const id = await insertStandingPublishInvocation({ claims, userId, asked });
            audit.row = { id, asked: asked.map((item) => ({ ...item, imageId: null })) };
          },
        });
        if (audit.row) await stampStandingPublishInvocation(audit.row.id, items);
        return result;
      } catch (err) {
        // Every output failed after the row was written: say so on it.
        if (audit.row) await stampStandingPublishInvocation(audit.row.id, audit.row.asked);
        throw err;
      }
    }),

  /** The viewer turns publishing without asking off for one app (Activity page or the notice). */
  optOutPublishStanding: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      refuseImpersonatedPublishStanding(ctx);
      const { optOutPublishStanding, recordPublishStandingChange } = await import(
        '~/server/services/blocks/scope-grant.service'
      );
      // Only a real switch-off goes on the Activity feed, so repeated calls write nothing.
      if (await optOutPublishStanding(ctx.user.id, input.appBlockId)) {
        await recordPublishStandingChange({
          userId: ctx.user.id,
          appBlockId: input.appBlockId,
          on: false,
        }).catch(() => undefined);
      }
      return { ok: true as const };
    }),

  /** The viewer's apps that publish to their shared grid without asking (Activity page). */
  listMyPublishStanding: protectedProcedure.meta({ blockApiKeys: true }).query(async ({ ctx }) => {
    refuseImpersonatedPublishStanding(ctx);
    const { listPublishStandingAppBlockIds } = await import(
      '~/server/services/blocks/scope-grant.service'
    );
    return { appBlockIds: await listPublishStandingAppBlockIds(ctx.user.id) };
  }),

  /**
   * `OPEN_IMAGE_UPLOAD { bytes }`: persist an app's own uploaded image exactly as
   * `blockImageUpload.persist` does, except the row is stamped `blockUploadedAppId` = the verified
   * token appId, which lets this app post it as a `{ kind: 'published' }` source.
   *
   * Gated as a post, because posting is the only thing the stamp unlocks: the shared post
   * preamble (`posts:write:self`, subject = session user, runtime flag, subject hydration,
   * post-creation flag) and page tokens only. Then the upload's ONE rate-limit charge,
   * BEFORE the persist, so a refusal creates no Image row and starts no scan. The bytes
   * are already in the store by then; a refused upload leaves that object unreferenced, as a
   * picked upload refused at `blockImageUpload.persist` does.
   *
   * RATE LIMIT: one app-wide upload bucket, keyed on `appId`, which bounds the app across all
   * of its viewers and installs. NOT the per-install publish bucket: a page app's install id is
   * shared by every viewer, so charging it would let one viewer's uploads use up the allowance
   * `publishGenerationOutputs` and post creation draw on for everyone.
   *
   * No per-viewer upload bucket, deliberately. The 60/h per-user `rateLimit` below is strictly
   * tighter than any 60-per-300-s viewer bucket for every prod non-moderator, and the host's
   * 8-per-60-s bytes window (`imageUploadBytes.ts`) holds a single-page moderator to 40 per
   * 300 s. Accepted cost: a moderator calling this procedure directly, or with many pages
   * open, is bounded only by the app-wide bucket (600 per 300 s).
   *
   * ⚠️ The 60/h `rateLimit` below does NOT bind every caller: the middleware skips moderators
   * (the current flag audience) and dev/test/preview envs. For them the binding server bound is
   * the app-wide upload bucket, plus the host's 8-per-60-s window per page.
   */
  persistAppUploadImage: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(rateLimit(usageLimits('apps.image-uploads')))
    .input(
      persistBlockUploadImageSchema
        .pick({ url: true, name: true })
        .extend({ blockToken: z.string().min(1) })
    )
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizeBlockPostRequest(
        input.blockToken,
        'upload',
        ctx.user.id
      );
      if (!isPageToken(claims)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'image byte uploads are available to page apps only',
        });
      }
      const rate = await checkBlockUploadAppRateLimit(claims.appId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(
          'persistAppUploadImage',
          'upload-app',
          claims,
          rate.retryAfterSeconds
        );
        throwAppRateLimited(
          'apps.upload-app',
          rate.retryAfterSeconds,
          'This app is handling too many uploads right now, please retry shortly.'
        );
      }
      const { persistBlockUploadImage } = await import(
        '~/server/services/blocks/block-image-upload.service'
      );
      return persistBlockUploadImage({
        input: { url: input.url, name: input.name },
        userId,
        uploadedByAppId: claims.appId,
      });
    }),

  /**
   * `PERSIST_GENERATION_SOURCE { workflowId, imageIndex }`: keep ONE of the app's own finished
   * workflow outputs as a PRIVATE, scanned generation source and return it in the
   * `{ url, width, height }` shape a workflow's source image takes, plus `imageId` and `ready`.
   * See `block-generation-source.service.ts`.
   *
   * No host dialog, because nothing is shared: the row is the viewer's, has no post, and carries
   * `blockGenerationSourceAppId`, which no shared-grid, post or attribution read accepts.
   *
   * GATES. The token checks match `publishGenerationOutputs`'s first three (`ai:write:budgeted`,
   * subject = session user, the runtime flag). Two things differ from publish, on purpose:
   *   - NO per-install publish bucket (below);
   *   - NO dev-token stand-in for the `block_workflows` row. Ownership is
   *     `resolveOwnedWorkflowOutputs` (row + app tag + finished workflow), which has no
   *     ephemeral dev-tunnel branch, so an App Assistant preview with no row is refused.
   *
   * BOUNDS, in order, all keyed on the token subject:
   *   1. the per-user 60/h `rateLimit` middleware. It skips moderators (the current flag
   *      audience) and dev, test and preview, so it is not the binding bound for them;
   *   2. `withInFlightLimit`: at most 2 calls in flight per user, so a burst cannot hold many
   *      30 s scan waits. Checked before the bucket, so a call it refuses spends nothing;
   *   3. `checkBlockGenerationSourceUserRateLimit`: 60 per hour with NO exemption.
   * NOT the per-install publish bucket: a page app's install id is shared by every viewer. A
   * repeat call for an output already kept returns that row and writes nothing.
   *
   * MUTATION for the bearer-token-in-URL reason (see queryAppWorkflows).
   */
  persistGenerationSource: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(rateLimit(usageLimits('apps.generation-source-saves')))
    .input(
      z.object({
        blockToken: z.string().min(1),
        workflowId: z.string().min(1).max(64),
        imageIndex: z.number().int().nonnegative(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      const userId = parseSubjectUserId(claims.sub);
      if (userId == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'saving a generation source requires an authenticated viewer',
        });
      }
      assertBlockSubjectIsSessionUser(userId, ctx.user.id);
      return persistGenerationSourceForToken(claims, userId, input, ctx);
    }),

  /**
   * A generation source the viewer PICKED (`OPEN_IMAGE_UPLOAD { purpose: 'generationSource' }`,
   * or a single `OPEN_MEDIA_UPLOAD` image), already uploaded by the host as a consumer blob, kept
   * as a PRIVATE, scanned row and returned as `persistGenerationSource` returns one. The host calls
   * it while `app-block-source-scanned-rows` is on (`blockImageUpload.
   * generationSourceUsesScannedRows`): the gate then refuses the blob, and accepts this row once it
   * is scanned. It also calls it when that query FAILS, so a FORBIDDEN here can be a host that
   * could not read the flag, not a misbehaving one (`toGenerationSource`). See `persistUploadedGenerationSource` in `block-generation-source.service.ts`.
   *
   * GATES: `persistGenerationSource`'s preamble: `ai:write:budgeted`, subject = session user, the
   * runtime flag. Then `app-block-source-scanned-rows` must be on for the token's app (FORBIDDEN
   * otherwise), read as the generation gate reads it (`appUsesScannedSourceRows`). Identity comes
   * from the token, never the body; the url is the only thing the caller supplies, and the service
   * accepts only a consumer blob on a trusted orchestrator host.
   *
   * BOUNDS: the per-user 60/h `rateLimit` (keyed on this path), then
   * `withUploadedGenerationSourceBounds`: an in-flight pool and an hourly bucket of its own, the
   * same sizes as `persistGenerationSource`'s and not shared with it.
   */
  persistUploadedGenerationSource: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(rateLimit(usageLimits('apps.generation-source-saves')))
    .input(
      z.object({
        blockToken: z.string().min(1),
        url: z.string().min(1).max(2048),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      const userId = parseSubjectUserId(claims.sub);
      if (userId == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'saving a generation source requires an authenticated viewer',
        });
      }
      assertBlockSubjectIsSessionUser(userId, ctx.user.id);
      await assertAppBlocksEnabledForTokenUser(userId);
      await assertStaffActAsStillAdmitted(claims, userId);
      // Only while the gate refuses this app's blobs: the gate's own read, for the token's app.
      if (!(await appUsesScannedSourceRows(claims.appBlockId))) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'picked generation sources are not enabled',
        });
      }
      return withUploadedGenerationSourceBounds(claims, userId, async () => {
        const { persistUploadedGenerationSource } = await import(
          '~/server/services/blocks/block-generation-source.service'
        );
        return persistUploadedGenerationSource({
          userId,
          appId: claims.appId,
          appBlockId: claims.appBlockId,
          url: input.url,
        });
      });
    }),

  /**
   * `OPEN_MEDIA_UPLOAD_BATCH`, step 1 of 3: the viewer confirmed a batch in host chrome. Charges
   * their UTC-day batch quota for every file and writes the audit row; returns the batch id the
   * two steps below name. A refusal here uploads nothing. See `media-upload-batch.service.ts`.
   *
   * RATE LIMIT: none of the bridge buckets. The daily quota charged here (files and bytes per
   * viewer, across all apps) is the bound, and it fails closed. The per-install catalog bucket
   * would be the wrong one: a page app's install id is shared by every viewer.
   */
  startMediaUploadBatch: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(
      z.object({
        blockToken: z.string().min(1),
        items: z
          .array(
            z.object({
              kind: z.enum(['image', 'video', 'audio']),
              sizeBytes: z.number().int().positive(),
            })
          )
          .min(1)
          .max(MEDIA_UPLOAD_BATCH_MAX_ITEMS)
          .refine(
            (items) =>
              items.reduce((sum, i) => sum + i.sizeBytes, 0) <= MEDIA_UPLOAD_BATCH_MAX_BYTES,
            { message: MEDIA_UPLOAD_BATCH_TOO_LARGE_ERROR }
          ),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizeMediaUploadBatchRequest(
        input.blockToken,
        ctx.user.id
      );
      const { startMediaUploadBatch } = await import(
        '~/server/services/blocks/media-upload-batch.service'
      );
      const { batchId, expiresAt } = await startMediaUploadBatch({
        actor: {
          userId,
          appBlockId: claims.appBlockId,
          appId: claims.appId,
          blockId: claims.blockId,
        },
        items: input.items,
      });
      return { batchId, expiresAt: expiresAt.toISOString() };
    }),

  /**
   * `OPEN_MEDIA_UPLOAD_BATCH`, step 2 of 3: one upload URL for one attempt at one file. 🔴 Minted
   * with the VIEWER's orchestrator token (`getOrchestratorToken`), never a system client: these
   * are the viewer's files, uploaded and checked as theirs.
   *
   * RATE LIMIT: none of the bridge buckets. Bounded by the batch instead: only for an open batch of
   * this viewer and app, and at most three URLs per declared file, counted by its position.
   */
  presignMediaUploadBatchItem: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(
      z.object({
        blockToken: z.string().min(1),
        batchId: z.number().int().positive(),
        // The file's position among the files `startMediaUploadBatch` was told about.
        index: z
          .number()
          .int()
          .min(0)
          .max(MEDIA_UPLOAD_BATCH_MAX_ITEMS - 1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizeMediaUploadBatchRequest(
        input.blockToken,
        ctx.user.id
      );
      const { presignMediaUploadBatchItem } = await import(
        '~/server/services/blocks/media-upload-batch.service'
      );
      const token = await getOrchestratorToken(userId, ctx);
      const { uploadUrl, expiresAt } = await presignMediaUploadBatchItem({
        actor: { userId, appBlockId: claims.appBlockId },
        batchId: input.batchId,
        index: input.index,
        token,
      });
      return { uploadUrl, expiresAt };
    }),

  /**
   * `OPEN_MEDIA_UPLOAD_BATCH`, step 3 of 3: records one uploaded file's blob key on the batch's
   * audit row, for the moderator view.
   *
   * RATE LIMIT: none of the bridge buckets. Bounded by the batch: one key per file it declared,
   * no repeats, while it is open.
   */
  recordMediaUploadBatchItem: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(
      z.object({
        blockToken: z.string().min(1),
        batchId: z.number().int().positive(),
        blobKey: z.string().min(1).max(128),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizeMediaUploadBatchRequest(
        input.blockToken,
        ctx.user.id
      );
      const { recordMediaUploadBatchItem } = await import(
        '~/server/services/blocks/media-upload-batch.service'
      );
      const { expiresAt } = await recordMediaUploadBatchItem({
        actor: { userId, appBlockId: claims.appBlockId },
        batchId: input.batchId,
        blobKey: input.blobKey,
      });
      return { expiresAt: expiresAt.toISOString() };
    }),

  /**
   * ── CREATE_POST_FROM_APP, part 1 of 2: the READ-ONLY preview. ───────────────
   *
   * Resolves EVERYTHING the host-chrome consent dialog renders — the exact title
   * and detail that will be written, the tag names that will ACTUALLY be applied
   * (existing tags only; the requested-but-unresolvable ones come back in
   * `droppedTags`), the HOST-FETCHED model + version names for a gallery attach,
   * and real image thumbnails resolved from the app's own workflow outputs and
   * previously-published images.
   *
   * 🔴 THIS EXISTS BECAUSE A SANDBOXED BLOCK CANNOT BE TRUSTED TO DISPLAY
   * TRUTHFULLY, AND THE DIALOG IS THE SECURITY CONTROL. A confirm that renders
   * block-supplied copy, block-supplied tag names or block-supplied thumbnails
   * lets the block show one thing and publish another — the exact failure the
   * collection-follow bridge documents ("IT MUST STAY HOST-FETCHED. Do NOT add a
   * block-supplied `name` to the wire and render it", `collectionFollowGate.ts`).
   * Every field this returns is derived server-side from ids the server verified.
   *
   * It CONFERS NOTHING. `createPostFromApp` re-runs every guard from scratch, so
   * a caller that skips the preview gets the identical refusals and a
   * preview/commit divergence is a UX bug, never an authorization hole.
   *
   * Bound the same way as the write: a signed-in browser session whose user is
   * the token subject (API-key and OAuth-token requests refused), so the preview
   * and the write cannot disagree about who is asking.
   *
   * MUTATION for the bearer-token-in-URL reason (see queryAppWorkflows), despite
   * being a pure read.
   */
  previewPostFromApp: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(z.object({ blockToken: z.string().min(1), ...blockPostPayloadShape }))
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizeBlockPostRequest(
        input.blockToken,
        'preview',
        ctx.user.id
      );
      // NOTE: the CATALOG bucket, not the post bucket. The preview writes
      // nothing, so charging it against the 3-posts/hour ceiling would let a
      // block exhaust its own posting budget by rendering dialogs — and the
      // viewer would see a rate-limit error for an action they never took.
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(
          'previewPostFromApp',
          'catalog',
          claims,
          rate.retryAfterSeconds
        );
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }
      const { previewBlockPost } = await import('~/server/services/blocks/block-post.service');
      const { resolveViewerBrowsingLevel } = await import(
        '~/server/services/blocks/block-gated-images.service'
      );
      const token = await getOrchestratorToken(userId, ctx);
      return previewBlockPost({
        actor: {
          userId,
          appId: claims.appId,
          appBlockId: claims.appBlockId,
          browsingLevel: resolveViewerBrowsingLevel(claims),
          outputCeiling: await resolveBlockOutputRules(claims),
        },
        sources: input.sources,
        title: input.title,
        detail: input.detail,
        tags: input.tags,
        modelVersionId: input.modelVersionId,
        getWorkflow: (workflowId) => getWorkflow({ token, path: { workflowId } }),
      });
    }),

  /**
   * ── CREATE_POST_FROM_APP, part 2 of 2: the WRITE. ──────────────────────────
   *
   * Creates a REAL, PUBLISHED `Post` on the VIEWER'S profile from the calling
   * app's OWN generation outputs, optionally attached to a model version's
   * gallery. The strictly-more-consequential sibling of
   * `publishGenerationOutputs`: that op makes a bare `Image` row with no post, no
   * feed presence, no reward and no notification; this one makes public,
   * feed-visible, reward-earning content under the viewer's byline.
   *
   * It is a SIBLING and not a flag on that op for six reasons, of which two are
   * decisive: `PUBLISH_GENERATION_OUTPUTS`' payload names only workflows and
   * cannot express previously-published images at all; and its consent
   * copy ("Publish to the shared grid? … become visible to other viewers of this
   * app") is FALSE for a profile post, and that sentence is the security control.
   *
   * GUARDS, in order — those marked ✚ are additions over the publish path:
   *   0. a signed-in browser session (`protectedProcedure`, with API-key and
   *      OAuth-token requests refused) — the publish path carries this too.
   *   1. `authorizeBlockBridgeToken` — token validity, instance revocation, and
   *      the backing app still `approved`. All three, in one call, because that
   *      helper is the single gate for every bridge proc.
   *   2. ✚ scope `posts:write:self` — consent-GATED and sensitive, NOT
   *      `ai:write:budgeted`. An app authorised to spend the viewer's Buzz on a
   *      generation has NOT thereby been authorised to publish under their name.
   *   3. non-anon subject — there is no anonymous profile to post to — and
   *      that subject is the signed-in user from (0); anything else is refused.
   *      The publish path makes the same subject/session check.
   *   4. `assertAppBlocksEnabledForTokenUser` — the runtime flag, on the SUBJECT.
   *   5. ✚ `isAppBlocksPostCreationEnabled` — the DEDICATED fail-closed flag, so
   *      a GA widening of the runtime flag does not arm public post creation on
   *      the same day.
   *   6. ✚ `assertSharedWriteTrust` — not banned / not muted / onboarded /
   *      email-or-OAuth verified / account ≥ 7 days. Reused verbatim from the
   *      shared-storage path: it is the platform's existing answer to "may this
   *      human write something other users see", and a public post is strictly
   *      more consequential than a 64 KB shared-storage row.
   *   7. ✚ TWO dedicated post rate buckets — per VIEWER OF AN INSTALL
   *      (3/hour/(instance, viewer)) and per APP (300/hour/appId, the aggregate
   *      a viewer-and-install-keyed bucket cannot express) — plus the image count
   *      charged to the existing publish bucket so
   *      this path cannot be used to bypass the per-image origin-cost ceiling.
   *      All three FAIL OPEN on a Redis error; they are cost ceilings, not
   *      authorization.
   *   8. per-source ownership: a `workflow` source needs the durable
   *      (user, app, workflow) binding AND the orchestrator's own app tag; a
   *      `published` source needs owner + provenance marker + `postId IS NULL` +
   *      the viewer's maturity clamp.
   *   9. ✚ text bounds + link refusal + `throwOnBlockedUserContent` over title,
   *      detail AND the resolved tag names (native screens title/detail only).
   *  10. ✚ existing-tags-only resolution — a block may never mint a site tag.
   *  11. ✚ the `modelVersionId` gate incl. the SELF-DEALING guard.
   *  12. ✚ an atomic create → adopt → publish transaction.
   *
   * 🔴 THE HOST CONFIRM IS NOT ONE OF THESE GUARDS AND MUST NOT BE READ AS ONE.
   * It is the CONSENT boundary and it lives in host chrome, outside this proc's
   * reach. The server cannot see whether a dialog was rendered; what it enforces
   * is that the request carries the viewer's own signed-in session (0, 3) and
   * passes every check above.
   *
   * MUTATION for the bearer-token-in-URL reason (see queryAppWorkflows).
   */
  createPostFromApp: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(
      z.object({
        blockToken: z.string().min(1),
        ...blockPostPayloadShape,
        // Write-only, and REQUIRED. See `confirmedImageCountInput` for why it is
        // not part of the shared payload shape.
        confirmedImageCount: confirmedImageCountInput,
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { claims, userId, subjectUser } = await authorizeBlockPostRequest(
        input.blockToken,
        'create',
        ctx.user.id
      );

      // WRITE TRUST. Reused from the shared-storage path. No `subjectUser &&` guard: the
      // preamble refuses an unhydratable subject outright, so this is a real `SessionUser`.
      const hasLinkedOAuth = await hasLinkedOAuthAccount(subjectUser);
      assertSharedWriteTrust(subjectUser, hasLinkedOAuth);

      // ── THE TWO POST BUCKETS. One token per POST in each, regardless of image
      // count; the per-image origin cost is charged separately below, once the
      // selection is known, so a block cannot route around the publish ceiling by
      // posting.
      //
      // 🔴 BOTH, AND NEITHER SUBSUMES THE OTHER. The first bucket bounds ONE
      // VIEWER of one install: it is keyed on (instance, viewer), because a page
      // app's instance id is shared by every viewer of that app and an
      // instance-only key would make them share one allowance. `userId` here is
      // the verified token subject from the preamble, never client input. An app
      // has many viewers and installs, so on its own that bucket bounds the app at
      // N × its ceiling and no ceiling anywhere sees the total — the
      // APP bucket is that total. A popular legitimate app never reaches it (see
      // `BLOCK_POST_APP_RATE_LIMIT_MAX` for how the number was picked, and for the
      // plain statement that it is not derived from data).
      //
      // ⚠️ BOTH FAIL OPEN on a Redis error, by the convention every blocks
      // limiter follows. Do not read either as a hard cap or a security control:
      // what actually bounds abuse on this path is the self-dealing guard, the
      // per-source ownership proofs and the per-post consent confirm.
      const postRate = await checkBlockPostRateLimit(claims.blockInstanceId, userId);
      if (!postRate.allowed) {
        recordBridgeRateLimitRefusal(
          'createPostFromApp',
          'post',
          claims,
          postRate.retryAfterSeconds
        );
        throwAppRateLimited('apps.post', postRate.retryAfterSeconds);
      }
      const appPostRate = await checkBlockPostAppRateLimit(claims.appId);
      if (!appPostRate.allowed) {
        recordBridgeRateLimitRefusal(
          'createPostFromApp',
          'post-app',
          claims,
          appPostRate.retryAfterSeconds
        );
        throwAppRateLimited('apps.post-app', appPostRate.retryAfterSeconds);
      }

      const {
        resolveBlockPostSources,
        resolveExistingPostTags,
        resolveGalleryTarget,
        writeBlockPost,
        applyBlockPostPublishEffects,
      } = await import('~/server/services/blocks/block-post.service');
      const { validateBlockPostText } = await import('~/server/services/blocks/block-post.logic');
      const { resolveViewerBrowsingLevel } = await import(
        '~/server/services/blocks/block-gated-images.service'
      );
      const { throwOnBlockedUserContent } = await import('~/server/services/blocklist.service');

      const actor = {
        userId,
        appId: claims.appId,
        appBlockId: claims.appBlockId,
        browsingLevel: resolveViewerBrowsingLevel(claims),
        outputCeiling: await resolveBlockOutputRules(claims),
      };

      // ── AUDIT SCOPE. Everything below runs INSIDE `recordOutcome`, so a
      // `block_scope_invocations` row is written for EVERY outcome from here on —
      // a refused gallery attach, a provenance failure, a blocked title, a
      // mid-transaction conflict — not only for a successful post.
      //
      // 🔴 IT STARTS HERE AND NOT AT THE TOP OF THE PROCEDURE, DELIBERATELY. The
      // preamble refusals above (no scope, anon, flags off, untrusted account,
      // over the rate ceiling) are NOT audited, because an audit row is itself a
      // write and rows written before the rate bucket admits the call would be
      // unbounded — a refused app could fill the viewer's activity feed with
      // rows describing actions that never happened. Past the bucket the count is
      // bounded by the bucket itself, which is what makes auditing every outcome
      // affordable. The refused-before-admission cases are visible in the
      // platform's own error telemetry instead.
      let auditImageCount = 0;
      let auditModelVersionId: number | null = null;
      let auditPostId: number | undefined;
      const recordOutcome = async (outcome: 'ok' | 'failed') =>
        recordBlockPostInvocation({
          claims,
          userId,
          outcome,
          imageCount: auditImageCount,
          modelVersionId: auditModelVersionId,
          ...(auditPostId != null ? { postId: auditPostId } : {}),
        });

      try {
        // ── Re-derive EVERYTHING. The preview is a rendering aid; nothing it
        // returned is trusted or carried forward, so this block repeats the same
        // validations rather than accepting a token or a cached decision.
        const text = validateBlockPostText({ title: input.title, detail: input.detail });
        if (!text.ok) throw new TRPCError({ code: 'BAD_REQUEST', message: text.reason });
        const tags = await resolveExistingPostTags(input.tags ?? []);
        // Resolved AND dropped names, matching `previewBlockPost` exactly — the
        // dropped ones are what the consent dialog renders verbatim. See the
        // screen call in `block-post.service.ts` for why display, not
        // application, is what makes them in scope.
        await throwOnBlockedUserContent([text.title, text.detail, ...tags.names, ...tags.dropped], {
          surface: 'post',
        });
        const gallery =
          input.modelVersionId != null
            ? await resolveGalleryTarget({
                modelVersionId: input.modelVersionId,
                posterUserId: userId,
                appId: claims.appId,
              })
            : null;
        auditModelVersionId = gallery?.modelVersionId ?? null;

        const token = await getOrchestratorToken(userId, ctx);
        const resolved = await resolveBlockPostSources({
          sources: input.sources,
          actor,
          getWorkflow: (workflowId) => getWorkflow({ token, path: { workflowId } }),
        });

        // CONFIRM INTEGRITY — DEFENCE IN DEPTH; see `confirmedImageCountInput`.
        // The viewer agreed to a specific SET of thumbnails; publishing a
        // different number of images than were shown would make the consent
        // screen wrong even though every authorization check passed.
        //
        // The known generator of that divergence — a still-running workflow
        // gaining an output between preview and write — is refused upstream by
        // the terminality gate in `resolveOwnedWorkflowOutputs`, so on today's
        // code this branch should be unreachable. It is kept, and the field made
        // REQUIRED, because it pins the whole resolved set rather than one race:
        // a future source arm, or a blob that expires out of a terminal
        // workflow's projection, would diverge without tripping any gate above.
        if (input.confirmedImageCount !== resolved.length) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'the images changed since you confirmed — please try again',
          });
        }

        // Charge the per-image origin cost to the PUBLISH bucket. Fresh workflow
        // outputs each cost a fetch + S3 upload + scan, exactly as a publish does;
        // already-published images cost nothing new but are charged anyway so the
        // two paths cannot be arbitraged against each other.
        const imageRate = await checkBlockPublishRateLimit(claims.blockInstanceId, resolved.length);
        if (!imageRate.allowed) {
          recordBridgeRateLimitRefusal(
            'createPostFromApp',
            'publish',
            claims,
            imageRate.retryAfterSeconds
          );
          throwAppRateLimited('apps.publish', imageRate.retryAfterSeconds);
        }

        // ── MATERIALISE fresh workflow outputs OUTSIDE the transaction: each is a
        // network fetch + S3 upload and must never hold one open. These are the
        // same bare, real-scanned rows `publishGenerationOutputs` creates.
        //
        // ⚠️ A FRESH OUTPUT IS `Pending` INGESTION AT THIS MOMENT AND THAT IS
        // UNAVOIDABLE — the row is created in this very call, so there is no scan
        // to have completed. This MATCHES native behaviour: nothing in
        // `addPostImage` / `updatePost` / the publish handler inspects `ingestion`,
        // `scannedAt`, `nsfwLevel` or `needsReview` before setting `publishedAt`,
        // and visibility is enforced DOWNSTREAM instead (`getPostDetail` requires
        // `nsfwLevel != 0` for non-owners, and the search index only picks an image
        // up after the scan webhook). The stated intent when this path was
        // designed was that every image in an app-created post be terminally
        // `Scanned` before publish; for a FRESH output that is unimplementable —
        // the row is created in this very call — so it is honoured where it IS
        // implementable: an ALREADY-PUBLISHED image must pass the full
        // `classifyGatedImageForViewer` gate before it can be adopted. The
        // asymmetry is deliberate and it is the accepted position, not an
        // oversight: matching native behaviour for fresh outputs was preferred
        // over blocking the post until a scan completed.
        const { persistBlockWorkflowOutputImage } = await import(
          '~/server/services/blocks/block-image-upload.service'
        );
        const imageIds: number[] = [];
        for (const item of resolved) {
          if (item.kind === 'published') {
            imageIds.push(item.imageId);
            continue;
          }
          const { imageId } = await persistBlockWorkflowOutputImage({
            imageUrl: item.url,
            width: item.width,
            height: item.height,
            // A post from an app holds images only.
            mediaType: 'image',
            userId,
            appId: claims.appId,
          });
          imageIds.push(imageId);
        }
        auditImageCount = imageIds.length;

        const created = await writeBlockPost({
          actor,
          materialisedImageIds: imageIds,
          title: text.title,
          detail: text.detail,
          tagIds: tags.tagIds,
          tagNames: tags.names,
          gallery,
        });
        auditPostId = created.postId;

        // ── Post-commit. Everything below is BEST-EFFORT: the post is already
        // public, so a failed cache bust or reward must never turn a successful
        // publish into an error the block sees (which would invite a retry and a
        // duplicate post).
        await applyBlockPostPublishEffects({
          postId: created.postId,
          userId,
          imageIds,
          modelVersionId: created.modelVersionId,
          modelId: gallery?.modelId ?? null,
          ip: ctx.ip,
        }).catch((error) =>
          logToAxiom({
            name: 'block-post-effects-failed',
            type: 'error',
            postId: created.postId,
            error: String(error),
          })
        );

        // ClickHouse tracking — the native create+publish pair. Issued here rather
        // than in the service because it needs the request-scoped tracker.
        // Optional-chained: `ctx.track` is always present on a real request, but a
        // missing tracker must never be the thing that fails an already-public
        // post. Same reasoning as the best-effort block above.
        //
        // 🔴 `nsfw` IS DERIVED, NOT HARDCODED — it used to be a literal `false`,
        // which put EVERY app-created post into ClickHouse as SFW regardless of
        // content. It cannot be derived the way native does it
        // (`!getIsSafeBrowsingLevel(updatedPost.nsfwLevel)`), because at this
        // instant `Post.nsfwLevel` is still its schema default 0: this path
        // INSERTs `publishedAt` rather than UPDATEing it, so the level is computed
        // asynchronously by the job queue `applyBlockPostPublishEffects` just
        // enqueued. So it is derived from the source the post is made of — the
        // `bit_or` over the adopted images' own levels, which is exactly what
        // `updatePostNsfwLevels` will compute for `Post.nsfwLevel` shortly.
        //
        // A `fresh` output contributes NOTHING and that is not a gap being papered
        // over: it is unscanned by construction, so it has no level yet and no
        // expression here could invent one.
        //
        // 🔴 SO ANY FRESH OUTPUT FORCES THE UNRATED VERDICT, RATHER THAN BEING
        // OMITTED FROM THE `bit_or`. A plain reduce is right for an ALL-fresh post
        // (it yields 0, and `getIsSafeBrowsingLevel(0)` is false by design — 0
        // means UNRATED, not safe — so it errs conservative) and WRONG for a MIXED
        // one: a post of one PG `published` image plus one fresh output would
        // reduce to the PG bit alone and be recorded `nsfw: false` PERMANENTLY,
        // even after that output scans X and `Post.nsfwLevel` becomes 9. This row
        // is written once and never revisited, so a permissive value here is not
        // eventually corrected the way `Post.nsfwLevel` is. Treating an unscanned
        // member as unrating the whole post makes both arms err in the same,
        // conservative direction.
        const hasUnscannedOutput = resolved.some((item) => item.kind === 'workflow');
        const postNsfwLevel = hasUnscannedOutput
          ? 0
          : resolved.reduce(
              (acc, item) => (item.kind === 'published' ? acc | item.nsfwLevel : acc),
              0
            );
        const nsfw = !getIsSafeBrowsingLevel(postNsfwLevel);
        await ctx.track
          ?.post({ type: 'Create', nsfw, postId: created.postId, tags: created.tagNames })
          ?.catch(() => undefined);
        await ctx.track
          ?.post({ type: 'Publish', nsfw, postId: created.postId, tags: created.tagNames })
          ?.catch(() => undefined);

        await recordOutcome('ok');

        return { postId: created.postId, url: created.url, imageIds };
      } catch (err) {
        await recordOutcome('failed');
        throw err;
      }
    }),

  /**
   * ── APP REACTIONS (image only, v1) ──────────────────────────────────────────
   *
   * A block sets the VIEWER'S reaction on an image a block endpoint served it. Design and
   * maintainer decisions: civitai-app-starters#669.
   *
   * 🔴 THE WRITE IS THE SITE'S OWN `toggleReactionHandler`, so rewards, metrics, milestone
   * notifications and the public reactors list behave exactly as a click on the site does.
   * What this wrapper adds is what a direct `reaction.toggle` call cannot carry:
   *
   *   - WHICH APP — the token, so every change is audited in `block_scope_invocations`
   *     (best-effort: a failed audit write does not fail the reaction);
   *   - PROVENANCE — a ticket the serving block endpoint signed for (image, app, viewer). An
   *     app cannot react to an image it was never shown, nor reuse another app's or another
   *     viewer's ticket;
   *   - SET SEMANTICS — `reacted` is the desired state; a request that already matches does
   *     nothing, so it pays nothing and moves nothing;
   *   - an image allowlist (no `Dislike` — invisible on the site, but rewarded);
   *   - a fail-closed kill switch, independent of the runtime flag.
   *
   * 🔴 ONE QUOTA, NOT TWO. Rate-limited with the site's own `reactionRateLimits` under the
   * site's own key (`SITE_REACTION_RATE_LIMIT_KEY`, which is what `reaction.toggle`'s path
   * derives to), so an app's reactions and the viewer's clicks draw on one per-user budget.
   * There is deliberately no extra per-app cap in v1 (maintainer decision); the audit trail is
   * how an abusive app is found, and per-app caps are the first follow-up if it shows one.
   * Like the site, a refused attempt still counts against the quota.
   *
   * `guardedProcedure` like `reaction.toggle` (muted / banned / unverified-email refused), plus
   * `blockApiKeys`, so only the viewer's own browser session can call it. MUTATION for the
   * bearer-token-in-URL reason (see queryAppWorkflows).
   */
  setReactionFromApp: guardedProcedure
    .meta({ blockApiKeys: true })
    .input(setReactionFromAppSchema)
    .use(rateLimit(reactionRateLimits, undefined, { sharedKey: SITE_REACTION_RATE_LIMIT_KEY }))
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizeBlockReactionRequest(input.blockToken, ctx.user.id);

      // The image allowlist, server-side. The host gate checks it too; this is the authority.
      if (!isAppImageReaction(input.reaction)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: APP_REACTION_SERVER_ERRORS.reactionNotAllowed,
        });
      }

      // PROVENANCE. The ticket must have been signed for exactly this image, this app and this
      // viewer, and be unexpired. Checked AFTER every identity gate so it cannot be probed by a
      // caller who could not react anyway.
      const verdict = verifyReactTicket(input.ticket, {
        entityType: input.entityType,
        entityId: input.entityId,
        appBlockId: claims.appBlockId,
        sub: claims.sub,
      });
      if (!verdict.ok) {
        throw new TRPCError({ code: 'FORBIDDEN', message: APP_REACTION_SERVER_ERRORS.ticket });
      }

      const [{ toggleReactionHandler }, { setImageReactionFromApp, readImageReactionStates }] =
        await Promise.all([
          import('~/server/controllers/reaction.controller'),
          import('~/server/services/blocks/block-reaction.service'),
        ]);

      let outcome;
      try {
        outcome = await setImageReactionFromApp({
          ctx,
          userId,
          imageId: input.entityId,
          reaction: input.reaction,
          reacted: input.reacted,
          toggle: toggleReactionHandler,
        });
      } catch (err) {
        await recordBlockReactionInvocation({
          claims,
          userId,
          imageId: input.entityId,
          reaction: input.reaction,
          reacted: input.reacted,
          outcome: 'failed',
        });
        throw err;
      }
      // Audited from what THIS REQUEST wrote, not from what was asked and not from a before/after
      // diff: a racing request can make the site toggle go the other way, and the audit trail
      // must name the direction this app actually caused.
      if (outcome.changed) {
        await recordBlockReactionInvocation({
          claims,
          userId,
          imageId: input.entityId,
          reaction: input.reaction,
          reacted: outcome.wroteReacted,
          outcome: 'ok',
        });
      }

      // Counts come from the metric store, which updates asynchronously, so right after a change
      // they can lag it. `reacted` / `viewerReactions` are the primary's truth: when `reacted`
      // differs from the request, a concurrent change won and the request did not apply.
      const states = await readImageReactionStates({ userId, imageIds: [input.entityId] });
      const state = states[input.entityId];
      return {
        entityType: input.entityType,
        entityId: input.entityId,
        reaction: input.reaction,
        reacted: outcome.reacted,
        changed: outcome.changed,
        counts: state.counts,
        viewerReactions: outcome.viewerReactions,
        statsUnknown: state.statsUnknown,
      };
    }),

  /**
   * The read half: counts and the viewer's own reactions for up to 100 images.
   *
   * 🔴 TICKETED, LIKE THE WRITE. Whether a viewer reacted to an image is visible on the site only
   * to that image's owner, so an unticketed read would let an app holding the scope probe the
   * viewer's reaction history across arbitrary ids. An id without a valid ticket is simply not
   * answered (listed in `unavailable`) — never answered with an empty `viewerReactions`, which
   * would read as "you have not reacted" and invite the viewer to react again.
   *
   * Same ladder as the write; the catalog bucket bounds it, since each call is a metric read.
   */
  getReactionsForApp: protectedProcedure
    .meta({ blockApiKeys: true })
    .input(getReactionsForAppSchema)
    .mutation(async ({ ctx, input }) => {
      const { claims, userId } = await authorizeBlockReactionRequest(input.blockToken, ctx.user.id);
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(
          'getReactionsForApp',
          'catalog',
          claims,
          rate.retryAfterSeconds
        );
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }

      const ids = [...new Set(input.ids)];
      const ticketed: number[] = [];
      const unavailable: number[] = [];
      for (const id of ids) {
        const verdict = verifyReactTicket(input.tickets?.[String(id)], {
          entityType: input.entityType,
          entityId: id,
          appBlockId: claims.appBlockId,
          sub: claims.sub,
        });
        (verdict.ok ? ticketed : unavailable).push(id);
      }

      const { readImageReactionStates } = await import(
        '~/server/services/blocks/block-reaction.service'
      );
      const byId = await readImageReactionStates({ userId, imageIds: ticketed });
      return { entityType: input.entityType, byId, unavailable };
    }),

  /**
   * Cross-user gated image read — the read half of the Model-Benchmarking
   * shared-grid seam. Given the image ids a benchmark grid stored, returns a
   * per-VIEWER gated projection with exactly two statuses:
   *
   *  - `visible` — the moderated projection incl. a gated edge url. TWO shapes
   *    now live under this one status. A RATED image carries `nsfwLevel` +
   *    `contentRating` exactly as before. An image NOTHING HAS RATED YET carries
   *    NEITHER, plus `ratingPending: true` — and is returned ONLY to the image's
   *    own author. 🔴 So `nsfwLevel`/`contentRating` are OPTIONAL on a `visible`
   *    entry: a consumer must not read a missing one as "rated G". That absence
   *    is the fix — a freshly-published image used to come back `hidden`, and
   *    the grid rendered its author's own unrated lighthouse as "rated mature".
   *  - `hidden` — NO url, for everything else: above their browsing ceiling,
   *    flagged, hard-blocked, scan-refused, AND (for every viewer who is not the
   *    author) not yet rated. 🔴 The last case is deliberately NOT given a
   *    status of its own on the wire. Distinguishing "unscanned" from "above
   *    your ceiling" for someone else's image would let a SFW viewer enumerate
   *    which cells of a shared grid are mature-or-flagged; the per-row verdict
   *    does draw that distinction (`classifyGatedImageForViewer`'s `pending`),
   *    and the service consumes it on the owner path alone.
   *
   * The clamp is the block token's `maxBrowsingLevel` (the platform-computed
   * viewer+domain ceiling), failed closed to the public floor — a block can NEVER
   * obtain an unclamped url for an image the viewer isn't allowed to see, and the
   * owner affordance above does not widen it: an author's RATED above-ceiling
   * image is still `hidden` from them.
   *
   * Which rows the read may return: see `getBlockGatedImagesByIds`.
   *
   * Like the block catalog reads (public, maturity-clamped data), it authorizes
   * ANY valid block token for the app — NOT the author capability
   * (`assertViewerIsAppDeveloper`), so the grid renders for the app's real
   * audience, not just developers. Auth is still required so the clamp +
   * blocked-users/tags bind to a real viewer.
   *
   * MUTATION for the bearer-token-in-URL reason (see queryAppWorkflows).
   *
   * 🔴 THE POST-AUTHORIZATION HALF OF THIS BODY NOW LIVES IN
   * `resolveGatedImagesForBlockClaims`, SHARED VERBATIM WITH THE REST TWIN
   * `GET /api/v1/blocks/gated-images` (added for apps porting onto
   * `@civitai/sdk`). Everything that decides WHAT A VIEWER MAY SEE — the anon
   * refusal, the App-Blocks kill-switch on the TOKEN SUBJECT, the
   * `maxBrowsingLevel` maturity clamp and the app-scoped read — is in that one
   * function, so the REST route cannot hold a second, drifting copy of it.
   *
   * 🔴 WHAT DELIBERATELY DID *NOT* MOVE, AND WHY IT LOOKS LIKE DUPLICATION.
   * `authorizeBlockBridgeToken` and `checkBlockCatalogRateLimit` stay spelled
   * HERE, and their counterparts stay spelled at the REST route, because those
   * two are TRANSPORT-ACQUISITION steps rather than policy: over REST the token
   * is verified by `withBlockScope` (which `no-unguarded-block-rest-token.test.ts`
   * requires — a page route must never call `verifyBlockToken` itself), and the
   * 429 needs a `Retry-After` header that has no meaning on a tRPC mutation.
   * Pushing them into the shared body would also make BOTH bridge guards read
   * this procedure as unguarded and unlimited: `no-unguarded-block-bridge-token`
   * and `no-unlimited-block-bridge-proc` compute reachability by walking THIS
   * FILE'S AST one helper level deep, so a call that leaves the router is invisible
   * to them — fail-closed by design, and not something to disarm for a refactor.
   * The rate limiter is a cost ceiling, not an authority control (see that
   * ledger's own note), which is what makes two call sites acceptable for it and
   * would NOT make two copies of the clamp acceptable.
   *
   * The `.max(100)` bound below stays an inline literal on purpose — it is the
   * AUTHORITATIVE copy of the batch cap, and `image-ids-batch-cap-parity.test.ts`
   * reads it out of this source to hold `IMAGE_IDS_BATCH_MAX` and
   * `BLOCK_GATED_IMAGES_MAX_IDS` equal to it.
   */
  getImagesByIds: publicProcedure
    .input(
      z.object({
        blockToken: z.string().min(1),
        imageIds: z.number().int().positive().array().min(1).max(100),
      })
    )
    .mutation(async ({ input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      // RATE LIMIT — the CATALOG bucket, weight 1, per `blockInstanceId`. Pre-existing;
      // a site comment was added in clawgate #569 only because that card's decision
      // ledger promises each entry's argument lives at its procedure, and this was the
      // one limited proc with nothing here to inherit. A by-id image read that forces
      // `no-store`, so the origin absorbs every call and Cloudflare absorbs none.
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal('getImagesByIds', 'catalog', claims, rate.retryAfterSeconds);
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }
      const { resolveGatedImagesForBlockClaims } = await import(
        '~/server/services/blocks/block-gated-images-read.service'
      );
      return resolveGatedImagesForBlockClaims({ claims, imageIds: input.imageIds });
    }),

  /**
   * `GET_WORKFLOW_MEDIA`: stored workflow media refs → viewer-bound media URLs,
   * judged for this token's viewer. Body shared with the REST twin
   * (`/api/v1/blocks/workflow-media`); token check and rate limit stay here for
   * the bridge guards, as for `getImagesByIds`.
   */
  getWorkflowMedia: publicProcedure
    .input(
      z.object({
        blockToken: z.string().min(1),
        refs: z.string().min(1).max(2048).array().min(1).max(WORKFLOW_MEDIA_MAX_REFS),
      })
    )
    .mutation(async ({ input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      // RATE LIMIT — the CATALOG bucket, weight 1, per `blockInstanceId`, as `getImagesByIds`.
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal('getWorkflowMedia', 'catalog', claims, rate.retryAfterSeconds);
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }
      const { resolveWorkflowMediaForBlockClaims } = await import(
        '~/server/services/blocks/block-media-serving'
      );
      return resolveWorkflowMediaForBlockClaims({ claims, refs: input.refs });
    }),

  /**
   * ── The viewer-confirmed quote CONSENT PAIR — one pair for both kinds. ───────
   *
   * `previewQuoteGrant` resolves everything a host confirm shows from the
   * server-stored quote, never from the block (a sandboxed block cannot be trusted to
   * display a price truthfully, and the dialog is where the viewer agrees to one). It
   * CONFERS NOTHING. `consentQuoteGrant` records that the signed-in viewer confirmed
   * that exact quote; the submit refuses a quote no one confirmed.
   *
   * Both are bound to a signed-in browser session whose user is the token subject
   * (API-key and OAuth-token requests refused).
   *
   * 🔴 THE CALLER NAMES THE KIND, AND THE ID MUST BE OF THAT KIND
   * (`blockQuoteGrantConsentInputSchema`). The kind is never inferred from the id: a
   * host showing the STEP dialog must not be able to confirm a TRAINING quote the
   * block handed it, behind a dialog that shows none of the training details.
   */
  previewQuoteGrant: guardedProcedure
    .meta({ blockApiKeys: true })
    .input(blockQuoteGrantConsentInputSchema)
    .mutation(async ({ ctx, input }) => {
      return previewQuoteGrantFor(input.kind, ctx, ctx.user.id, input);
    }),

  consentQuoteGrant: guardedProcedure
    .meta({ blockApiKeys: true })
    .input(blockQuoteGrantConsentInputSchema)
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "Buzz can't be spent while impersonating");
      return consentQuoteGrantFor(input.kind, ctx, ctx.user.id, input);
    }),

  /**
   * The host's consent to a step quote for a viewer who opted in to running this app's jobs
   * without asking (`previewQuoteGrant` reported `standing: true`). Any error means: draw the
   * per-job confirm. A server without this procedure answers NOT_FOUND, which hosts treat the
   * same way.
   */
  consentQuoteGrantStanding: guardedProcedure
    .meta({ blockApiKeys: true })
    .input(blockStepQuoteStandingConsentInputSchema)
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "Buzz can't be spent while impersonating");
      return consentQuoteGrantStandingFor(ctx, ctx.user.id, input);
    }),

  /**
   * ── OUTPUT UNLOCK: the host's own dialog for one restricted workflow output. ──
   *
   * `previewOutputUnlock` says what the host may offer for the output at `position`, judged
   * from the live workflow and the token (never from the block): `pay` (a `'pool'` restriction:
   * the orchestrator's yellow unlock, with no author share), `link-out` (the domain keeps it out and
   * civitai.red would show it; never charged), `unavailable` (with the reason), or
   * `not-restricted`. It confers nothing. `unlockOutput` runs the unlock the viewer confirmed at
   * `expectedTotal`. Both are bound to a signed-in session whose user is the token subject. See
   * `block-output-unlock.service` for the guards.
   */
  previewOutputUnlock: guardedProcedure
    .meta({ blockApiKeys: true })
    .input(blockOutputUnlockInputSchema)
    .mutation(async ({ ctx, input }) => {
      const auth = await authorizeOutputUnlockRequest(input.blockToken, ctx.user.id);
      const { deps, unlockService } = await outputUnlockDeps({
        ctx,
        ...auth,
        workflowId: input.workflowId,
      });
      return unlockService.previewBlockOutputUnlock(
        {
          workflowId: input.workflowId,
          position: input.position,
          viewerUserId: auth.userId,
          claims: auth.claims,
          view: { ...(await resolveBlockOutputRules(auth.claims)), mint: null },
        },
        deps
      );
    }),

  unlockOutput: guardedProcedure
    .meta({ blockApiKeys: true })
    .input(blockOutputUnlockConfirmInputSchema)
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "Buzz can't be spent while impersonating");
      const auth = await authorizeOutputUnlockRequest(input.blockToken, ctx.user.id);
      const { deps, unlockService } = await outputUnlockDeps({
        ctx,
        ...auth,
        workflowId: input.workflowId,
      });
      return unlockService.unlockBlockOutput(
        {
          workflowId: input.workflowId,
          position: input.position,
          viewerUserId: auth.userId,
          claims: auth.claims,
          view: await resolveBlockOutputView(auth.claims),
          expectedTotal: input.expectedTotal,
        },
        deps
      );
    }),

  /**
   * ── RUN_TRAINING's consent pair, under its ORIGINAL names. ─────────────────
   *
   * Thin delegates to the shared handlers for the training kind, kept because hosts
   * already call them.
   */
  previewTrainingQuote: guardedProcedure
    .meta({ blockApiKeys: true })
    .input(
      z.object({
        blockToken: z.string().min(1),
        quoteId: z.string().regex(BLOCK_TRAINING_QUOTE_ID_REGEX),
      })
    )
    .mutation(async ({ ctx, input }) => {
      return previewQuoteGrantFor('training', ctx, ctx.user.id, input);
    }),

  consentTrainingQuote: guardedProcedure
    .meta({ blockApiKeys: true })
    .input(
      z.object({
        blockToken: z.string().min(1),
        quoteId: z.string().regex(BLOCK_TRAINING_QUOTE_ID_REGEX),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertNotImpersonating(ctx, "Buzz can't be spent while impersonating");
      return consentQuoteGrantFor('training', ctx, ctx.user.id, input);
    }),

  /**
   * Cost-only preview. Builds the same orchestrator step `submitWorkflow`
   * would, then calls submit with `whatif:true` so the orchestrator computes
   * cost without queueing the job. No budget gate — estimate is how the block
   * discovers whether budget is sufficient.
   */
  estimateWorkflow: publicProcedure
    // Block-JWT-authed (no session for dev:live) — flag evaluated against the
    // TOKEN subject below, not the `enforceAppBlocksFlag` middleware's ctx.user.
    .input(z.object({ blockToken: z.string().min(1), body: blockWorkflowBodySchema }))
    .mutation(async ({ ctx, input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken, { admitDelegate: true });
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      // RATE LIMIT — the CATALOG bucket, weight 1, per `blockInstanceId`. An
      // estimate is a real origin cost with no spend attached to bound it: a
      // version-context read, a checkpoint resolve, the page entitlement gate,
      // and an orchestrator `whatif` submit, on every call. Its legitimate
      // cadence is a person adjusting parameters (debounced), so the catalog
      // ceiling is generous by a wide margin.
      //
      // 🔴 PLACED ABOVE THE `kind` BRANCH, DELIBERATELY, AND THAT IS WHY IT IS
      // NOT AT THE SAME LINE AS EVERY OTHER LIMITER IN THIS ROUTER. The
      // `customComfy` and `step` branches below RETURN before `parseSubjectUserId`
      // and `assertAppBlocksEnabledForTokenUser` — so a limiter at the house
      // position (after the flag gate) would bound ONE of the three branches and
      // leave the other two unlimited, while reading, to anyone scanning the file,
      // exactly like the sibling sites that bound everything. `blockInstanceId`
      // exists from `authorizeBlockBridgeToken` above, so nothing forces it lower.
      // Covered by `blocks.router.bridgeRateLimits.test.ts`, which drives a
      // customComfy body specifically for this.
      //
      // Fail-open on a redis incident, like every sibling.
      //
      // 🔴 THIS ONE STILL THROWS, AND THAT IS A DECISION RATHER THAN AN OMISSION —
      // stated because its two neighbours (`pollWorkflow`, `cancelWorkflow`) deliberately
      // do NOT, and a reader comparing them deserves to know which way this was settled.
      // The hazard there is that the host converts a throw into a TERMINAL snapshot, so
      // the block is told a running, paid workflow has finished. An estimate has no
      // workflow and no money behind it: the host surfaces a failed ESTIMATE_RESULT, the
      // SDK reports an error rather than a false completion, and the block's correct next
      // action — re-estimate — stays available. An error is the truthful answer to "what
      // does this cost?" when we declined to compute it; a non-terminal snapshot would
      // not be, because there is no in-flight thing for it to describe.
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal('estimateWorkflow', 'catalog', claims, rate.retryAfterSeconds);
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }
      // Everything below the limiter — the `kind` dispatch and the txt2img arm —
      // lives in `estimateBlockWorkflowCell`, which `estimateWorkflowBatch` calls
      // once per cell. One function, so a per-cell rule cannot hold here and be
      // missing there.
      // The SINGLE estimate is the only caller that may store a confirmable quote.
      return await estimateBlockWorkflowCell(ctx, claims, { body: input.body, storeQuotes: true });
    }),

  /**
   * Cost-only preview for a LIST of bodies — the batch twin of `estimateWorkflow`,
   * for an app that prices one generation per grid cell.
   *
   * `snapshots[i]` answers `bodies[i]`, and `aggregate` sums the cells that priced.
   * Nothing is submitted, reserved or charged, no workflow is created and no id is
   * issued for the list: each cell is still submitted later through
   * `submitWorkflow`, which runs every per-submit gate (budget, caps, rate
   * limits) on its own. The host shows no confirmation dialog for a submit; any
   * confirm step a viewer sees before one is the app's own UI.
   *
   * 🔴 IT CANNOT SUBMIT, BY CONSTRUCTION. The only thing it runs per cell is
   * `estimateBlockWorkflowCell` — the single estimate's own tail — and nothing in
   * this resolver names a submit, reserve or charge primitive.
   *
   * PER-CELL INDEPENDENCE. A cell that is malformed, refused or unpriceable
   * becomes that cell's failure snapshot and the others still price. What fails
   * the WHOLE call is what is wrong with the call: the token, the scope, the
   * viewer, the rate limits, or the list itself (not an array, empty, over
   * `BLOCK_ESTIMATE_BATCH_MAX_CELLS` — refused by the input schema).
   *
   * 🔴 RATE LIMIT — TWO BUCKETS, AND THE SECOND IS WHY THE FIRST CAN BE WEIGHT 1.
   *   1. The CATALOG bucket, weight 1, per `blockInstanceId` — exactly what one
   *      single estimate costs. A 16-cell grid used to take 16 of an allowance a
   *      page app shares between every viewer and every other read; it now takes 1.
   *   2. The ESTIMATE-CELLS bucket, weight = cell count, per `blockInstanceId`.
   *      Each cell is still an orchestrator `whatif`, so weight 1 alone would let
   *      a caller start `C × N` cost quotes per window for the price of `C`
   *      requests. Keyed per install like the catalog bucket (not per viewer), so
   *      the bound below does not grow with the number of viewers.
   *
   * Upstream cost quotes per window, per block instance (C = the catalog ceiling,
   * K = the cell ceiling, N = the cell cap; all in `block-catalog-rate-limit.ts`
   * and `block-estimate-batch.constants.ts`):
   *   - before this procedure: C (single estimates only);
   *   - after: (C - B) single estimates + min(B × N, K) batch cells for B batch
   *     calls, at most (C - ceil(K / N)) + K, whatever the number of viewers.
   * With weight 1 alone it would be C × N.
   *
   * Both fail open on a Redis incident and both THROW when they refuse, like
   * `estimateWorkflow` and for its reason: an estimate has no workflow and no money
   * behind it, so an error is the truthful answer.
   *
   * 🔴 `kind: 'training'` IS REFUSED PER CELL. A training estimate stores the quote
   * record the viewer later confirms, so it is the one arm of the single estimate
   * that writes state. A batch that created one record per cell would not be
   * "estimate only". Refusing it here is the conservative direction, and admitting
   * it later is not a wire change.
   *
   * Cells run with bounded concurrency so one call cannot open an unbounded number
   * of upstream requests at once.
   *
   * 🔴 THE CALL HAS A TIME BUDGET (`BLOCK_ESTIMATE_BATCH_BUDGET_MS`). A cell not
   * priced when it runs out — in flight or never started — is a failure snapshot
   * with `BLOCK_ESTIMATE_BATCH_TIMEOUT_ERROR`, and the cells that did price are
   * returned with it. No cell starts after the budget; a late result is discarded.
   */
  estimateWorkflowBatch: publicProcedure
    // Block-JWT-authed, like `estimateWorkflow`.
    .input(blockEstimateBatchInputSchema)
    .mutation(async ({ ctx, input }): Promise<BlockEstimateBatchResult> => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal(
          'estimateWorkflowBatch',
          'catalog',
          claims,
          rate.retryAfterSeconds
        );
        throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
      }
      // Every arm of the single estimate refuses an anonymous subject, so a batch
      // from one is refused whole, before any cell is charged.
      if (parseSubjectUserId(claims.sub) == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'estimate requires authenticated viewer',
        });
      }
      const cellRate = await checkBlockEstimateCellsRateLimit(
        claims.blockInstanceId,
        input.bodies.length
      );
      if (!cellRate.allowed) {
        recordBridgeRateLimitRefusal(
          'estimateWorkflowBatch',
          'estimate-cells',
          claims,
          cellRate.retryAfterSeconds
        );
        throwAppRateLimited('apps.estimate-cells', cellRate.retryAfterSeconds);
      }

      // 🔴 THE CALL HAS A BUDGET (`BLOCK_ESTIMATE_BATCH_BUDGET_MS`). When it runs out:
      //   - the reply is built from the cells that finished, and every other cell is
      //     `BLOCK_ESTIMATE_BATCH_TIMEOUT_ERROR`;
      //   - no further cell is started: a worker only ever waits INSIDE a cell, so the
      //     one `expired` check after that wait is what stops every worker;
      //   - a cell still in flight is not cancelled, but its result is DISCARDED: the
      //     worker drops it, and the reply is a copy taken at expiry anyway. Letting it
      //     finish is safe because the per-cell path only quotes — nothing it runs
      //     reserves, debits, persists a workflow or submits for real (see
      //     `estimateBlockWorkflowCell`); at most it warms a read cache or bumps a
      //     metric, exactly as a single estimate would.
      const finished = new Array<BlockWorkflowSnapshot | undefined>(input.bodies.length);
      let next = 0;
      let expired = false;
      const worker = async () => {
        while (next < input.bodies.length) {
          const index = next++;
          const snapshot = await estimateBatchCell(ctx, claims, input.bodies[index]);
          if (expired) return;
          finished[index] = snapshot;
        }
      };
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      const budget = new Promise<void>((resolve) => {
        budgetTimer = setTimeout(() => {
          expired = true;
          resolve();
        }, BLOCK_ESTIMATE_BATCH_BUDGET_MS);
      });
      try {
        await Promise.race([
          Promise.all(
            Array.from(
              { length: Math.min(BLOCK_ESTIMATE_BATCH_CONCURRENCY, input.bodies.length) },
              worker
            )
          ),
          budget,
        ]);
      } finally {
        expired = true;
        clearTimeout(budgetTimer);
      }
      const snapshots = Array.from(
        finished,
        (snapshot) => snapshot ?? failedEstimateCell(BLOCK_ESTIMATE_BATCH_TIMEOUT_ERROR)
      );

      let total = 0;
      let pricedCells = 0;
      for (const snapshot of snapshots) {
        const cellTotal = snapshot.cost?.total;
        if (snapshot.status === 'failed' || typeof cellTotal !== 'number') continue;
        total += cellTotal;
        pricedCells += 1;
      }
      return { snapshots, aggregate: { total, pricedCells, cellCount: snapshots.length } };
    }),

  /**
   * Submit a workflow for actual execution. Enforces the buzz budget the
   * JWT carries (`claims.buzzBudget`) — over-budget submits return a
   * failed-shape snapshot instead of throwing, since the SDK treats throws
   * as block lifecycle errors but expects budget rejections as workflow
   * outcomes the block can recover from (e.g. by opening BuyBuzzModal).
   *
   * RATE LIMIT: two buckets, charged above every `kind` branch: `:submit:` per (install,
   * token subject) and `:submit-user:` per subject across all installs, so a submit refused before
   * `reserveAppSpend` still counts. It fails open on a Redis error like every blocks
   * limiter; `reserveAppSpend` (per-app generation velocity, per-user and per-app daily
   * Buzz) fails closed and still bounds accepted generations.
   *
   * Open: the per-app velocity counter is never refunded (`refundAppSpend` takes only the
   * daily key), so a submit that fails after the reserve still spends one slot of the
   * app's shared allowance. **Closing condition: a PR that returns the velocity key
   * alongside `dailyKey` and refunds it on the same paths that refund the daily
   * reservation.**
   */
  submitWorkflow: publicProcedure
    .use(recordSubmitFailures)
    .use(promptRefusalAsSnapshot)
    // Block-JWT-authed (no session for dev:live) — flag evaluated against the
    // TOKEN subject below, not the `enforceAppBlocksFlag` middleware's ctx.user.
    .input(
      z.object({
        blockToken: z.string().min(1),
        body: blockWorkflowBodySchema,
        // OPTIONAL client idempotency key (item 2, gen half). Threaded to
        // `body.externalId` (namespaced `block:<appBlockId>:<key>`) so a
        // lost-response / timeout RETRY that re-submits with the SAME key collapses
        // to the existing workflow instead of a second orchestrator submit — the
        // orchestrator dedupes on `(userId, externalId)` and returns the ORIGINAL
        // transactions (no second Buzz charge). Absent → the server MINTS a
        // per-request `bls<uuid>` externalId instead (audit 🔴-1), which dedupes
        // `submitWorkflow`'s own 3× internal retry of THIS call but — being unique
        // per request — does NOT dedupe a CLIENT-level retry; that still needs a
        // client key. NOTE: the civitai-side Redis
        // spend-CAP counters (per-user daily / per-app) still INCR on a replay —
        // they are keyed on `(userId, day)`, not externalId — which over-counts the
        // ABUSE cap (stricter direction), never a real double-debit.
        // Charset-restricted (audit 🟢): a UUID-ish alphabet so no control chars /
        // newlines / colons flow into the orchestrator `externalId`.
        idempotencyKey: z.string().regex(BLOCK_IDEMPOTENCY_KEY_REGEX).optional(),
        /** A recipe runner's per-run values (binding v1); only with a runner token. */
        runnerSlots: runnerSlotsSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken, {
        admitRunner: true,
        admitDelegate: true,
      });
      let runner: RunnerSubmit | undefined;
      if (claims.mintOrigin === 'runner') {
        runner = await prepareRunnerSubmit({
          claims,
          bodyKind: input.body.kind,
          idempotencyKey: input.idempotencyKey,
          runnerSlots: input.runnerSlots,
        });
      } else if (input.runnerSlots !== undefined) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'runnerSlots needs a runner token' });
      }
      if (claims.mintOrigin === 'delegate') {
        assertDelegateSubmitAllowed(input.body, input.idempotencyKey);
      }
      ctx.blockSubmitTelemetry.appBlockIdLabel = submitFailureAppBlockLabel(claims);
      // Above every `kind` branch: each returns early, and nothing is resolved or reserved yet.
      const rate = await checkBlockSubmitRateLimit(claims.blockInstanceId, claims.sub);
      if (!rate.allowed) {
        recordBridgeRateLimitRefusal('submitWorkflow', 'submit', claims, rate.retryAfterSeconds);
        throwAppRateLimited('apps.submit', rate.retryAfterSeconds);
      }
      const userRate = await checkBlockSubmitUserRateLimit(claims.sub);
      if (!userRate.allowed) {
        recordBridgeRateLimitRefusal(
          'submitWorkflow',
          'submit-user',
          claims,
          userRate.retryAfterSeconds
        );
        throwAppRateLimited('apps.submit-user', userRate.retryAfterSeconds);
      }
      if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
      }
      if (typeof claims.buzzBudget !== 'number' || claims.buzzBudget <= 0) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'block token missing budget' });
      }
      // After the limiters, so a flood is turned away by Redis before it reaches the primary.
      // An anonymous subject is refused later, by each branch.
      const subjectId = parseSubjectUserId(claims.sub);
      if (subjectId != null) await assertAccountNotRestricted(subjectId);
      // The global generation kill switch, as onsite generation applies it, ahead of every
      // generation kind. Training is governed by its own status (checked on its arm), as onsite.
      // BLOCKS_ENFORCE_GENERATION_STATUS=off skips it (the previous behaviour).
      if (input.body.kind !== 'training' && env.BLOCKS_ENFORCE_GENERATION_STATUS) {
        await assertBlockGenerationAllowed(subjectId);
      }
      // Above every `kind` branch: a host media url is never an input, on any path.
      assertNoBlockMediaInputs(input.body, { appBlockId: claims.appBlockId, phase: 'submit' });
      // App Blocks customComfy bridge (v1) — the SECURITY-CRITICAL post-paid
      // path. Branch to the dedicated handler (page-only guard + entitlement +
      // prompt audit + the §5.3 timeout-cap budget belt). The textToImage path
      // below stays byte-identical (we only ADD a branch); after this early
      // return `input.body` narrows to the textToImage member for the rest.
      if (input.body.kind === 'customComfy') {
        const submit = () =>
          submitCustomComfyWorkflow({
            ctx,
            claims,
            body: input.body as CustomComfyBody,
            idempotencyKey: input.idempotencyKey,
            runner,
          });
        return runner ? await withRunnerAttempt(runner, submit) : await submit();
      }
      // App Blocks TRAINING kind — charged against the viewer-CONFIRMED quote the
      // body names, not the token's per-call budget. Its idempotency key is that
      // quote, so a client `idempotencyKey` is not used on this arm.
      if (input.body.kind === 'training') {
        return await submitTrainingWorkflow({ ctx, claims, body: input.body });
      }
      if (input.body.kind === 'workflow' || input.body.kind === 'step') {
        const pending = await assertStepOrWorkflowInputsUsable(input.body, claims, {
          phase: 'submit',
          confirmedSubmit:
            input.body.kind === 'step' &&
            isPassThroughStepBody(input.body) &&
            input.body.quoteId !== undefined,
        });
        if (pending) return pending;
      }
      if (input.body.kind === 'workflow') {
        return await submitMultiStepWorkflow({
          ctx,
          claims,
          body: input.body,
          idempotencyKey: input.idempotencyKey,
        });
      }
      // App Blocks STEP-TYPE bridge (RFC #3515 migration step 1) — a SPEND
      // path. Branch to the registry-backed handler, which runs the same
      // developer/page gates and the SAME cap belt (per-user daily +
      // `reserveAppSpend` per-app aggregate + dev-session) the other kinds use.
      // The textToImage path below stays byte-identical (we only ADD a branch).
      if (input.body.kind === 'step') {
        // A pass-through body naming a `quoteId` is a CONFIRMED job, charged against
        // the viewer-confirmed quote rather than the per-call budget. Its idempotency
        // key is that quote, so a client `idempotencyKey` is not used on it.
        if (isPassThroughStepBody(input.body) && input.body.quoteId !== undefined) {
          return await submitConfirmedPassThroughStepWorkflow({
            ctx,
            claims,
            body: { ...input.body, quoteId: input.body.quoteId },
          });
        }
        return isPassThroughStepBody(input.body)
          ? await submitPassThroughStepWorkflow({
              ctx,
              claims,
              body: input.body,
              idempotencyKey: input.idempotencyKey,
            })
          : await submitStepWorkflow({
              ctx,
              claims,
              body: input.body,
              idempotencyKey: input.idempotencyKey,
            });
      }
      // Namespaced idempotency externalId for the orchestrator dedupe (item 2, gen
      // half). Per-app + per-user-scoped (the orchestrator additionally prefixes
      // `userId-`), so a key can never collide across apps or users.
      //
      // 🔴 ALWAYS SET (audit 🔴-1). When the block sends no key we MINT one
      // server-side instead of leaving `externalId` undefined. The double-charge
      // this closes is server-side and unconditional: `submitWorkflow` retries the
      // real submit up to 3× (5xx, network failure, timed-out attempt), and a 502/504 AFTER the
      // orchestrator created + charged the workflow makes each retry create another
      // one. Gating `externalId` on a client key closed nothing in practice — NO
      // shipped client sends one. Minted ONCE here (not per attempt): the body built
      // below is the same object `submitWorkflowWithRetry` reuses on every attempt,
      // so all attempts of THIS request present the same id while a genuinely
      // different submit gets a different UUID. The `bls` origin tag keeps the
      // minted namespace disjoint from the client-key `blk` namespace.
      //
      // NOTE the civitai-side redis SET-NX claim below stays gated on the CLIENT key
      // — a server-minted id is unique per request, so claiming on it could never
      // dedupe anything (it would only add two redis round-trips and a stuck-sentinel
      // failure mode). Keyed clients therefore behave EXACTLY as before.
      const blockExternalId = input.idempotencyKey
        ? composeBlockExternalId(claims.appBlockId, input.idempotencyKey)
        : mintServerBlockExternalId();
      // `input.body` is now the textToImage member. Capture it so the narrowing
      // survives into the fire-and-forget spend-attribution CLOSURE below (TS
      // drops discriminated-union property narrowing at nested-function
      // boundaries — the synchronous txt2img code keeps using `input.body`
      // byte-identically; only the closure reads this alias).
      const textToImageBody = input.body;
      // Context binding. MODEL token → body.modelId must match ctx.modelId.
      // PAGE token (ctx.entityType==='none') → no model binding; skip the match
      // and enforce the pre-spend availability gate after the version read
      // instead (see estimateWorkflow for the same branch; that gate covers the
      // body version + LoRAs as fail-fast UX — the resolved checkpoint anchor
      // plus early-access + Private-sub entitlement are left to the orchestrator
      // resource belt over the full array). The buzzBudget claim + per-user
      // daily cap still bound spend identically for pages.
      const isPage = isPageToken(claims);
      if (!isPage) {
        const ctxModelId = Number(
          (claims.ctx as { modelId?: unknown } | undefined)?.modelId ?? NaN
        );
        if (!Number.isInteger(ctxModelId) || ctxModelId !== input.body.modelId) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'modelId mismatch with token' });
        }
        // Page-LoRA (Increment 1): additionalResources is PAGE-ONLY. The model
        // branch never runs the per-resource entitlement gate, so reject the
        // field fail-closed rather than fan un-gated LoRAs into the resources
        // array. (See estimateWorkflow for the same guard.)
        if (input.body.additionalResources?.length) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'additionalResources are not supported for model-bound blocks',
          });
        }
        // IMAGE bridge (Phase-2a): img2img via source images is PAGE-ONLY.
        // Reject it fail-closed on the model path (see estimateWorkflow for the
        // same guard). Custom Generators is a page app. BOTH wire shapes — the
        // deprecated singular `sourceImage` and the array `sourceImages` — are
        // gated identically; gating only one would leave a way in.
        if (input.body.sourceImage || input.body.sourceImages?.length) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'source image (img2img) is not supported for model-bound blocks',
          });
        }
      }
      const userId = parseSubjectUserId(claims.sub);
      // Anon submit is not just forbidden — there's no buzz account to charge.
      // Block tokens for anon viewers carry `sub: 'anon'`; the budget check
      // above doesn't catch this because the token issuer doesn't gate budget
      // on subject type. Belt-and-suspenders.
      if (userId == null) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'workflow submit requires authenticated viewer',
        });
      }
      // App-Blocks flag gate, evaluated against the TOKEN subject (not ctx.user).
      await assertAppBlocksEnabledForTokenUser(userId);
      const ctxSlotId = (claims.ctx as { slotId?: unknown } | undefined)?.slotId;
      if (typeof ctxSlotId !== 'string' || ctxSlotId.length === 0) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'block token lacks slotId context' });
      }
      const resolved = await resolveBlockVersionContext(
        input.body.modelVersionId,
        input.body.modelId
      );
      const user = await getBlockSessionUser(userId);
      // Resolve the effective checkpoint BEFORE the page gate so the page LoRA
      // family-match anchors on the ACTUAL checkpoint buildTextToImageInput
      // uses (see estimateWorkflow for the full rationale — for a
      // non-Checkpoint page body this differs from resolved.baseModel).
      // resolveBlockCheckpoint is a pure read with no gate-ordering side
      // effect, so resolving it ahead of the gate is safe.
      const checkpoint = await resolveBlockCheckpoint({
        blockInstanceId: claims.blockInstanceId,
        modelId: resolved.modelId,
        modelVersionId: resolved.modelVersionId,
        baseModel: resolved.baseModel,
        modelType: resolved.modelType,
        userId,
        slotId: ctxSlotId,
      });
      assertNoRestrictedBaseModels({ baseModels: [resolved.baseModel, checkpoint.baseModel] });
      // PAGE branch: pre-spend availability gate over the resources THIS gate
      // can see — the viewer-picked BODY version (`resolved.gate`) AND each
      // additional LoRA — a fail-fast UX layer in place of the skipped
      // model-binding check. It does NOT cover the resolved/billed checkpoint
      // ANCHOR: a non-Checkpoint page body resolves a DIFFERENT default
      // checkpoint (validated there only for Published + base-model family).
      // That anchor's entitlement, plus early-access + Private-sub entitlement
      // for the whole array, is enforced downstream by the orchestrator
      // resource belt over the FULL array (whatIf + real) — this gate is not
      // the sole boundary. Keep both belts.
      // Maturity clamp (authoritative, GA gate). Derived ONCE from the token's
      // server-minted ceiling claim and applied to: (a) the resource-selection
      // gate (`sfwOnly`, defense in depth — a SFW block can't even PICK a
      // mature resource), (b) the prompt audit (`isGreen` → SFW prompt audit on
      // SFW domains), (c) the whatIf cost step, and (d) the real submit. NEVER
      // from a client body field nor request-time `ctx.domain`, so a SFW-domain
      // (green/blue) block cannot widen to mature output. Fail closed: a
      // legacy/absent claim resolves to the SFW ceiling.
      const { allowMatureContent, isGreen } = resolveBlockMaturity(claims);
      // Currency parity (on-site `resolveGenerationCurrencies`): blue-first +
      // the domain currency, derived from the SAME authoritative ceiling as the
      // output clamp. SFW → blue/green; mature → blue/yellow. Used by BOTH the
      // whatIf cost-check and the real submit below so the estimate matches what
      // the real submit will actually drain.
      //
      // Money page blocks may pick a preferred `accountType` — honor it
      // PREFERRED-FIRST while keeping the maturity policy clamp: an in-set pick
      // is moved to the front (with the rest as fallback); an out-of-set pick is
      // rejected; absent → Auto (unchanged). See resolveBlockCurrenciesForAccount.
      const currencies = resolveBlockCurrenciesForAccount(isGreen, input.body.accountType);

      // #4159 — see estimateWorkflow above. submitWorkflow builds the SAME graph
      // input through the SAME builder, so it carried the identical defect and
      // takes the identical fix; keeping the two in step is the point.
      let additionalResourceTypes: ReadonlyMap<number, string> = new Map();
      if (isPage) {
        const { gates: loraGates, resourceTypes } = await resolvePageLoraGates({
          additionalResources: input.body.additionalResources,
          checkpointBaseModel: checkpoint.baseModel,
        });
        additionalResourceTypes = resourceTypes;
        assertNoRestrictedBaseModels({ baseModels: loraGates.map((g) => g.baseModel) });
        await assertViewerCanGeneratePageResources({
          gates: [buildGateVersion(resolved.gate), ...loraGates],
          viewer: { id: userId },
          // Unify resource selection with the output clamp: SFW-only iff the
          // authoritative token maturity is SFW (green/blue), not the request
          // domain. `allowMatureContent === false` ⇔ SFW ceiling.
          sfwOnly: allowMatureContent === false,
          wildcardsEnabled: !!ctx.features.wildcards,
        });
      }
      await countAppBlockHostSources({
        urls: textToImageSourceUrls(input.body),
        appBlockLog: { appBlockId: claims.appBlockId, stepTypes: 'textToImage', phase: 'submit' },
      });
      const token = await getOrchestratorToken(userId, ctx);

      // Prompt audit before any orchestrator interaction (mirrors what
      // generateFromGraph does). A block can't bypass moderation by submitting
      // through this path. `isGreen` (SFW prompt audit) is domain/ceiling-
      // derived so a SFW-domain block's prompts get the stricter audit.
      await auditAppBlockPrompt({
        prompt: input.body.params.prompt,
        negativePrompt: input.body.params.negativePrompt,
        userId,
        isGreen,
        isModerator: !!user.isModerator,
        appBlockId: claims.appBlockId,
        stepType: 'textToImage',
      });

      const generateInput = buildTextToImageInput(input.body, {
        ...resolved,
        checkpointVersionId: checkpoint.versionId,
        checkpointBaseModel: checkpoint.baseModel,
        additionalResourceTypes,
      });

      // Cost preflight. Build a whatIf step for the cost estimate, then a
      // separate real step for submit below. Seed defaulting differs between the
      // two (the graph fills a random seed when none is supplied), but that
      // doesn't affect cost — the estimate is computed against the same
      // resources/params the real submit uses.
      // whatIf cost preflight: `workflowMetadata` is undefined here (graph omits
      // it on whatIf), and the whatif body never carries `metadata` anyway.
      //
      // #3520 — the preflight's OWN substitutions. This validation is what
      // produces the cost the budget check below is made against, so if the graph
      // swapped the checkpoint here, the quote the block is judged on is priced
      // for a model it did not ask for. On the SUCCESS path the real submit
      // re-validates the same input and its record is what the snapshot carries
      // (identical by construction, and tied to a real workflow id), so a second
      // copy there would be redundant.
      //
      // THE RULE: every exit that quotes a cost WITHOUT submitting carries this
      // record. There are FOUR below, all returning this same whatIf `cost` and
      // no workflow id the caller could poll to learn the answer later:
      //
      //   1. insufficient per-call budget            (`cost > perCallBudget`)
      //   2. per-user daily / review-session Buzz cap (`total > buzzCap`)
      //   3. per-app aggregate spend + velocity cap   (G8, `!appSpend.allowed`)
      //   4. dev-tunnel per-session spend backstop    (F4, `!reserved.allowed`)
      //
      // 2–4 sit after the idempotency claim, but every one of them RELEASEs it
      // rather than finalizing, so none of these snapshots is ever cached and
      // replayed — each is produced fresh from this request's own preflight.
      // Adding the field leaks nothing the caller does not already own: it is
      // the caller's own requested id and the id that would have run, never any
      // cap value (exit 3's message stays deliberately number-free).
      // The graph build runs the source gate (`inputGate` entry `appBlocks`). An own source still
      // being scanned is the same failed snapshot the other kinds return, before anything is
      // claimed or reserved; every other refusal still throws.
      let preflight: Awaited<ReturnType<typeof createBlockTextToImageStep>>;
      try {
        preflight = await createBlockTextToImageStep({
          input: generateInput,
          user,
          appBlockId: claims.appBlockId,
          whatIf: true,
        });
      } catch (error) {
        const pending = sourceScanPendingSnapshot(error);
        if (!pending) throw error;
        return pending;
      }
      const { step: stepForCostCheck, modelSubstitutions: preflightSubstitutions } = preflight;
      const tags = buildWorkflowTags(claims, resolved.baseModel);
      const whatIfResult = await submitWorkflow({
        token,
        body: {
          steps: [stepForCostCheck],
          tags,
          currencies,
          ...(allowMatureContent === false ? { allowMatureContent: false } : {}),
        },
        query: { whatif: true },
      });
      // 🔴 THE AUTHOR FEE IS PRICED INTO `cost`, HERE, BEFORE ANY GATE OR ANY
      // RESERVATION READS IT. That placement is the safety property, not a
      // convenience: every guardrail below — the token's per-call `buzzBudget`,
      // the per-user daily cap, the viewer's OWN per-app CONSENT BUDGET, the
      // per-app aggregate cap and the dev-tunnel backstop — is taken against this
      // number. A fee debited after the submit instead would escape all five, and
      // the consent budget in particular would bound the part of the price the app
      // does NOT set while leaving the part it DOES set unbounded.
      //
      // Priced off the whatIf's `cost.base` / `cost.variable`, for the same reason
      // the realized ones below are read off the raw response: the block-facing
      // cost is `{ total, authorFee?, quoted? }` and never itemises the base (see the
      // disclosure boundary on `BlockWorkflowSnapshot.cost.authorFee`).
      // Fail-closed behind the flag and non-throwing — an unavailable quote is
      // simply no fee.
      //
      // 🔴 RESOLVED ONCE, HERE, AND READ BY ALL THREE CONSUMERS. The fee quote,
      // the fee charge and the spend-attribution row must agree on the generation
      // type or the fee is PRICED under one key and RECORDED under another — a
      // per-type override (`chat-completion` is 0/0 in the platform table) would
      // then apply to one and not the other, silently. It is pure and
      // non-throwing; see the long note at the attribution call site for why
      // `generateInput.workflow` is the authoritative image-workflow class and
      // why re-deriving it there would be wrong.
      const blockGenerationType = resolveBlockGenerationType(textToImageBody, {
        imageWorkflowType: generateInput.workflow,
      });
      const authorFeeQuote = await quoteBlockAuthorFee({
        baseGenerationBuzz: whatIfResult.cost?.base,
        priceIsCap: whatIfResult.cost?.variable,
        generationType: blockGenerationType,
        appId: claims.appId,
        viewerUserId: userId,
        workflowLabel: blockExternalId,
        privateRun: claims.privateRun === true,
      });
      const reservedAuthorFeeBuzz = authorFeeQuote.charge ? authorFeeQuote.feeBuzz : 0;
      // 🔴 KEPT SEPARATE FROM `cost`, AND THE SEPARATION IS LOAD-BEARING. `cost`
      // is now generation + fee, which is right for every gate and reservation.
      // The spend-attribution row's FALLBACK basis is a different question — it
      // records what the platform took for the GENERATION — so it must keep
      // reading the orchestrator's own number, not one this line inflated.
      const quotedGenerationBuzz = whatIfResult.cost?.total ?? 0;
      const cost = quotedGenerationBuzz + reservedAuthorFeeBuzz;
      // The price every refusal reply below reports. Not for the success reply:
      // that one's total is the realized generation cost and carries no fee.
      const refusalCost = { total: cost, authorFee: reservedAuthorFeeBuzz };
      // `pricesAuthorFee: true` — `cost` carries the author fee (line above).
      // The flag classifies the gate, it does not price it: the helper returns the
      // SAME number for both of its values, so this comparison is unchanged by it.
      // 🔴 That is a statement about the FLAG only — the helper is NOT a pass-through
      // for `claims.buzzBudget`; it returns 0 for an editor's private run whatever was
      // minted. Do not inline the claim. See `blockPerCallBudget`.
      const perCallBudget = blockPerCallBudget(claims, { pricesAuthorFee: true });
      if (cost > perCallBudget) {
        return {
          snapshot: {
            // Non-empty sentinel: the block SDK validator drops empty-workflowId
            // snapshots, which would silently swallow this insufficient-budget
            // reply and hang submit to its 120s timeout instead of surfacing the
            // top-up CTA. (Same class as failureSnapshot in IframeHost.tsx.)
            workflowId: 'failed',
            status: 'failed' as const,
            cost: refusalCost,
            // Quotes the ceiling that was actually compared, so the sentence
            // stays true if that ceiling ever stops being the raw claim.
            error: `insufficient buzz budget: estimate ${cost} exceeds budget ${perCallBudget}`,
            // Additive + omitted when empty, exactly like every other snapshot
            // site, so this reply is byte-identical whenever nothing was
            // substituted.
            ...(preflightSubstitutions?.length
              ? { modelSubstitutions: preflightSubstitutions }
              : {}),
          },
        };
      }

      // CUMULATIVE Buzz-spend cap (audit A7 / design-gaps H1). The per-call
      // check above only bounds THIS submit; reserve `cost` against the running
      // per-(USER, UTC-day) total so a block can't drain the balance via many
      // sequential ≤budget submits, and so multiple installed blocks can't
      // multiply the ceiling (the key is per-user, see buzzCapRedisKey).
      //
      // RESERVE FIRST (atomic INCRBY): this closes the read→check→record
      // TOCTOU — two concurrent submits can't both read a stale total and both
      // pass. If the reservation pushes the total over the cap, REFUND it and
      // reject without submitting; otherwise the reservation IS the spend
      // record (no separate fire-and-forget incr that could silently drop and
      // under-count). A Redis error on the reserve throws → fails CLOSED,
      // matching the old read path.
      // A RUN-FOR-REAL review token reserves against the tight per-(mod,
      // publishRequestId) cumulative ceiling (rolling ~25h window) instead of the
      // per-user daily cap (reserveBlockBuzzSpendForClaims picks the right one).
      // The same call ALSO takes the viewer's per-(user, app) CONSENT BUDGET
      // reservation when they set one, so a reservation can hold TWO keys — every
      // refund site below therefore passes the whole `reservation` to
      // `refundBlockBuzzReservation` rather than a single key.
      //
      // ── GEN IDEMPOTENCY CLAIM (audit 🔴-1). Taken BEFORE the cap reservation +
      //    orchestrator submit, so two CONCURRENT same-key submits (a double-click /
      //    SDK auto-retry) can't BOTH reserve + BOTH charge before the orchestrator's
      //    own (userId, externalId) dedupe engages. Placing it before the reservation
      //    ALSO stops a replay from double-INCRing the daily/per-app cap counters
      //    (audit 🟡-2 — they key on (userId|app, day), not externalId). Absent key →
      //    no claim → byte-identical to today. Fail-CLOSED on a redis error (matches
      //    the fail-closed reservation it fronts). A resolved submit FINALIZEs the
      //    cached snapshot; every non-committed exit (cap reject / throw) RELEASEs so
      //    a genuine retry can re-run. The orchestrator externalId dedupe stays as a
      //    SECOND defense layer for the cross-process / post-TTL case this can't cover.
      let genClaimKey: string | null = null;
      if (input.idempotencyKey) {
        let claim: BlockGenIdempotencyClaim<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>;
        try {
          claim = await claimGenIdempotency<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>(
            userId,
            claims.appBlockId,
            input.idempotencyKey
          );
        } catch {
          // Fail-CLOSED — a money path must not dedupe blind; surface a retryable
          // error (mirrors the fail-closed cap reservation below).
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'generation idempotency unavailable; please retry',
          });
        }
        if (claim.state === 'replay') {
          // A prior attempt already resolved — replay its cached snapshot VERBATIM.
          // No second reservation, no second orchestrator submit.
          return claim.result;
        }
        if (claim.state === 'in_progress') {
          // The first attempt is still in flight (or a lost/garbage record) — never
          // race a live first attempt into a 2nd reservation + charge.
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'a generation with this idempotency key is already in progress',
          });
        }
        genClaimKey = claim.key; // state === 'acquired' — we own the first attempt.
      }

      // The reservation THROWS fail-closed on a redis error; release the claim first
      // (no money moved → a genuine retry must be allowed to re-run) then re-throw.
      let reservation: Awaited<ReturnType<typeof reserveBlockBuzzSpendForClaims>>;
      try {
        reservation = await reserveBlockBuzzSpendForClaims(
          claims,
          userId,
          cost,
          undefined,
          blockExternalId
        );
      } catch (e) {
        if (genClaimKey) await releaseGenIdempotency(genClaimKey);
        throw e;
      }
      const { total, cap: buzzCap } = reservation;
      if (total > buzzCap) {
        // 🔴 REFUND THE WHOLE RESERVATION, NOT JUST THE KEY THAT BREACHED. Both legs
        // were INCRBY'd before either was checked, so refunding one leaves the other
        // permanently charged for a generation that never ran.
        await refundBlockBuzzReservation(reservation, cost);
        if (genClaimKey) await releaseGenIdempotency(genClaimKey);
        return {
          snapshot: {
            workflowId: 'failed',
            status: 'failed' as const,
            cost: refusalCost,
            // 🔴 ONE ARM PER CEILING, BECAUSE THE SENTENCE NAMES THE WINDOW AND THE
            // SCOPE. A private run reserves against a per-(viewer, app) counter on a
            // rolling ~25h key, so the `else` below — "already spent today across your
            // installed apps… daily cap" — described a cap that was not the one
            // enforced, on the one surface whose users are moderators who will file a
            // bug about it. `reviewRunForReal` already had its own arm for exactly this
            // reason; this adds the third.
            error:
              claims.reviewRunForReal === true
                ? `review run-for-real Buzz cap reached: ${total - Math.ceil(cost)} already ` +
                  `spent this review session, this generation costs ${cost}, ` +
                  `session cap is ${buzzCap}`
                : claims.privateRun === true
                ? `private-run Buzz cap reached: ${total - Math.ceil(cost)} already spent ` +
                  `on this app's private run, this generation costs ${cost}, ` +
                  `cap is ${buzzCap} per app`
                : `daily Buzz cap reached: ${total - Math.ceil(cost)} already spent today ` +
                  `across your installed apps, this generation costs ${cost}, ` +
                  `daily cap is ${buzzCap}`,
            // #3520 exit 2 — quotes `cost` with no workflow. Additive + omitted
            // when empty, so this reply is byte-identical whenever nothing was
            // substituted.
            ...(preflightSubstitutions?.length
              ? { modelSubstitutions: preflightSubstitutions }
              : {}),
          },
        };
      }

      // ── CONSENT BUDGET (the viewer's OWN per-app daily ceiling). Checked AFTER
      // the platform cap on purpose: the platform cap is the one the user did not
      // choose, so when both are breached at once the message that explains the
      // situation is the platform one. 🔴 The refund is the load-bearing half —
      // without it a denied attempt silently burns the user's daily platform
      // allowance for a generation the app was never allowed to run.
      if (consentBudgetExceeded(reservation)) {
        await refundBlockBuzzReservation(reservation, cost);
        if (genClaimKey) await releaseGenIdempotency(genClaimKey);
        return {
          snapshot: {
            workflowId: 'failed',
            status: 'failed' as const,
            cost: refusalCost,
            error: consentBudgetRejection(
              reservation.consent,
              cost,
              `this generation costs ${cost}`
            ),
            errorCode: CONFIRMED_STEP_DAILY_LIMIT_ERROR_CODE,
            ...(preflightSubstitutions?.length
              ? { modelSubstitutions: preflightSubstitutions }
              : {}),
          },
        };
      }

      // G8 — PER-APP aggregate SPEND + VELOCITY cap (generic safety). The
      // per-user cap above bounds ONE viewer's daily spend but is BLIND to MANY
      // viewers (a Sybil ring of sockpuppets, each under its own per-user
      // ceiling) funnelling aggregate spend through ONE app. This is the HARD
      // PREREQUISITE called out below at the spend-attribution "SYBIL CAP NOTE"
      // before shareable, spend-driving block apps open to non-mods. Reserve
      // this generation against the app's rolling DAILY Buzz total + short-window
      // generation VELOCITY (same atomic INCRBY reserve/refund as the per-user
      // cap). On breach → refund the per-user daily reservation just made and
      // reject fail-safe (NO spend).
      //
      // EXCLUSION: skipped for DEV/live-harness tokens (`claims.dev === true`),
      // which carry EITHER a synthetic non-FK appBlockId (ephemeral / pre-approval
      // apps) OR — since #3285 — a real `apb_` id for an owner dev-tunnelling their
      // OWN suspended/pending/deprecated app. The G8 skip is still safe in both
      // cases because a dev token is SELF-BOUND: only the owner can spend, and only
      // their own Buzz, still bounded by the per-user daily cap above + the
      // per-session dev-tunnel spend backstop below — so a dev iterating locally is
      // never clamped by the aggregate (anti-Sybil) cap, which exists to bound
      // MANY viewers funnelling through one PUBLIC app (impossible for a self-bound
      // dev token). For the synthetic-id case this also matches recordSpendAttribution
      // being inert for a non-FK appId.
      let appSpendReserve: { key: AppSpendDailyKey; cost: number } | null = null;
      if (claims.dev !== true) {
        const { reserveAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
        const appSpend = await reserveAppSpend(claims.appBlockId, cost);
        if (!appSpend.allowed) {
          // Roll back the per-user reservation made above so a rejected submit
          // doesn't burn the viewer's own daily ceiling for a spend that never
          // happened.
          await refundBlockBuzzReservation(reservation, cost);
          // No money moved → release the idempotency claim so a genuine retry can
          // re-run (the app cap may clear; the "retry shortly" messages are transient).
          if (genClaimKey) await releaseGenIdempotency(genClaimKey);
          return {
            snapshot: {
              workflowId: 'failed',
              status: 'failed' as const,
              cost: refusalCost,
              // Generic, no-number rejection — the exact aggregate ceiling is not
              // leaked to a (potentially hostile) app.
              error:
                appSpend.reason === 'velocity'
                  ? 'app generation rate limit reached: this app has run too many generations in a short window — please retry shortly'
                  : appSpend.reason === 'unavailable'
                  ? 'generation temporarily unavailable — please retry shortly'
                  : 'app daily spend cap reached: this app has hit its aggregate daily generation-spend ceiling — please try again later',
              // #3520 exit 3 — quotes `cost` with no workflow. Carries only the
              // caller's own requested/applied version ids, so it does NOT
              // weaken the deliberately number-free message above.
              ...(preflightSubstitutions?.length
                ? { modelSubstitutions: preflightSubstitutions }
                : {}),
            },
          };
        }
        // Keep the pinned key so a later throw can refund the reservation.
        if (appSpend.dailyKey) appSpendReserve = { key: appSpend.dailyKey, cost };
      }

      // APP DEV TUNNEL per-session spend backstop (F4). When the caller has an
      // ACTIVE dev tunnel for THIS block, bound cumulative spend within that ONE
      // dev session (a backstop OVER the per-call budget + the per-user daily cap
      // above) so a runaway LOCAL submit loop can't drain Buzz. The block token
      // carries no dev-session id (see the P4 audit / handoff note), so the
      // session is resolved SERVER-SIDE from (userId, blockId) — a single Redis
      // GET that misses (and no-ops) for every non-dev submit.
      //
      // Posture: the LOOKUP fails OPEN (a getActiveDevTunnel error → treat as
      // non-dev, so a Redis blip can't break ALL generation — the daily cap still
      // applies), but the ENFORCEMENT fails CLOSED (reserveDevSessionBuzz denies
      // on a Redis error once we know it IS a dev session). Mirrors the daily
      // cap's refund-on-throw so a failed submit doesn't permanently burn the
      // session ceiling. Why the fail-open is SAFE: the fail-CLOSED per-user daily
      // cap (reserveBlockBuzzSpend above, whose incrBy is NOT wrapped in a catch)
      // has ALREADY run and throws on any Redis error — so a real Redis outage
      // rejects the submit BEFORE this lookup even executes. The fail-open here
      // can therefore only degrade the finer session cap while the daily cap is
      // healthy, i.e. within an already-daily-capped bound — never an uncapped one.
      let devSessionReserve: { sessionId: string; cost: number } | null = null;
      {
        const { getActiveDevTunnel, reserveDevSessionBuzz } = await import(
          '~/server/services/blocks/dev-tunnel.service'
        );
        const devTunnel = await getActiveDevTunnel(userId, claims.blockId).catch(() => null);
        if (devTunnel) {
          const reserved = await reserveDevSessionBuzz(
            devTunnel.sessionId,
            cost,
            devTunnel.spendCapBuzz
          );
          if (!reserved.allowed) {
            // Over the session ceiling → refund the daily reservation made above
            // (the session reserve rolled ITSELF back on deny) and reject. Also
            // refund the G8 per-app reservation (present only for non-dev tokens;
            // a token with `dev !== true` can still have an active dev tunnel).
            await refundBlockBuzzReservation(reservation, cost);
            if (appSpendReserve) {
              const { refundAppSpend } = await import(
                '~/server/services/blocks/app-spend-cap.service'
              );
              await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
            }
            // No money moved → release the idempotency claim so a genuine retry runs.
            if (genClaimKey) await releaseGenIdempotency(genClaimKey);
            return {
              snapshot: {
                workflowId: 'failed',
                status: 'failed' as const,
                cost: refusalCost,
                error:
                  `dev tunnel session Buzz cap reached: ${reserved.total} already spent ` +
                  `this dev session, this generation costs ${Math.ceil(cost)}, ` +
                  `session cap is ${devTunnel.spendCapBuzz}`,
                // #3520 exit 4 — quotes `cost` with no workflow. This is the
                // path an app AUTHOR iterating locally hits, i.e. exactly the
                // audience that needs to see a substituted checkpoint.
                ...(preflightSubstitutions?.length
                  ? { modelSubstitutions: preflightSubstitutions }
                  : {}),
              },
            };
          }
          devSessionReserve = { sessionId: devTunnel.sessionId, cost: Math.ceil(cost) };
        }
      }

      // From here the reservation is live. If ANYTHING throws before a resolved
      // submitWorkflow, refund the reservation and re-throw — this matches the
      // original semantics exactly (the old code recorded the spend only after
      // submitWorkflow RESOLVED, so a throw meant no record). A resolved submit
      // KEEPS the reservation regardless of snapshot status (the old code
      // recorded after submitWorkflow resolved, including a returned `failed`
      // snapshot) — so we do NOT refund on a non-throwing failed snapshot.
      let snapshot: ReturnType<typeof snapshotFromWorkflow>;
      let autoClaim: Awaited<ReturnType<typeof maybeAutoClaimDailyBoost>>;
      // Hoisted out of the try so the post-submit spend-attribution closure
      // (which runs AFTER the try/catch) can read the REALIZED per-account
      // debit — `submitted` is a try-block `const` and is out of scope there.
      let realizedTransactions: Awaited<ReturnType<typeof submitWorkflow>>['transactions'];
      // Hoisted for the same reason as `realizedTransactions` above: the
      // per-generation author-fee observation needs the orchestrator's BASE cost,
      // and it is NOT reachable from `snapshot`. 🔴 The block-facing WIRE shape is
      // `{ total, authorFee?, quoted? }` — the author's own fee is itemised by decision, and
      // every other component, the base included, stays folded into `total`; no
      // further breakdown field without a new decision (see the disclosure
      // boundary on `BlockWorkflowSnapshot.cost.authorFee`). So the base is read
      // off the raw orchestrator response here and passed to the attribution
      // writer, never surfaced to the block.
      let realizedBaseCost: number | null = null;
      // `WorkflowCost.variable` — TRUE when the price is a CAP that may settle
      // lower. Hoisted and threaded for the SAME reason as the base: nothing
      // downstream of this response can tell a cap apart from a final price, and
      // the author fee must not be computed on one. See
      // `BLOCK_AUTHOR_FEE_PRICE_IS_CAP`.
      //
      // 🔴 AN ABSENT FIELD IS TREATED AS A FINAL PRICE, AND THAT IS THE
      // FAIL-OPEN DIRECTION. `WorkflowCost.variable` is `?: null | boolean`, so
      // `=== true` collapses a genuine tri-state — cap / not-a-cap / the
      // orchestrator did not say — into two, and the two it merges are
      // "not-a-cap" and "unknown". An orchestrator that stops sending the field
      // therefore silently resumes charging on every cap-priced generation
      // instead of skipping them; nothing errors and no skip counter moves.
      // Chosen deliberately over `!== false`, which fails the other way and
      // would suppress the fee on every path the moment the field went missing.
      //
      // 🔴 SLICE 2b IS THE SLICE THAT DECIDES, AND IT KEEPS THIS SHAPE — the
      // earlier text here said the tri-state was "SLICE 2'S TO DECIDE… Do not
      // quietly pick one", and this is that decision stated rather than inherited.
      // THE ANSWER IS: CHARGE ON UNKNOWN. `=== true` stands, so an absent or null
      // `variable` is a FINAL PRICE and the fee is computed, and this is no longer
      // an inert observation — the value flows into `chargeBlockAuthorFee` and
      // debits a real viewer.
      //
      // The reason it is not `!== false`: an orchestrator that stopped sending the
      // field would then suppress the fee on EVERY generation, silently and
      // globally, which is the failure nobody notices for weeks. Requiring the
      // field (the third option) makes a missing optional field a hard generation
      // failure, which trades a money risk for an availability one. So this
      // direction is chosen because it fails VISIBLY — a fee that is charged is
      // observable in the ledger and in the viewer's balance, a fee that silently
      // stops being charged is observable nowhere.
      //
      // 🔴 IT IS NOT CHOSEN BECAUSE THE MONEY COMES BACK, AND AN EARLIER VERSION
      // OF THIS COMMENT SAID IT DID — "a viewer charged for a cap-priced
      // generation is one reversal". That is false on exactly the case this
      // tri-state is about. A CAP price is what the orchestrator PRORATES, and it
      // prorates a workflow that SUCCEEDED; all three reversal observers gate on
      // `status !== 'succeeded'`, so that generation is never reversed at all —
      // `reverseBlockAuthorFee`'s own docblock states the same limit. And where a
      // reversal does apply it is time-bounded: a row stops being reversible at
      // 00:00 UTC of the day after it accrued, whatever the settlement job has or
      // has not done.
      //
      // 🔴 So the residue, stated to match the money: a cap-priced generation
      // whose `variable` goes missing IS charged a fee computed on a price the
      // viewer may be partly refunded, that fee is NOT reversible when the
      // generation succeeds, and no skip counter moves. What bounds it is the
      // reservation the viewer's own consent budget was measured against, and how
      // rare the case is — cap-priced generations were measured at 0.94% of App
      // Blocks traffic (5 of 532, all one app). It belongs in slice 3's sizing.
      let realizedPriceIsCap: boolean | null = null;
      // Set just before the orchestrator call: a throw after it may have created the workflow.
      let delegateSent = false;
      try {
        // Daily-boost autoclaim. Cost cleared the install's budget cap; check
        // whether the user's actual spendable Buzz can pay for it. If they're
        // short AND the 25-blue daily boost would close the gap, fire the
        // reward apply() before submitting — it's idempotent (Redis Lua dedup
        // per UTC day) so re-entering this code path twice on the same UTC
        // day is a no-op.
        //
        // Conservative rule: only claim when (current + awardAmount) >= cost.
        // Burning a one-per-day boost on a still-hopeless submit would be
        // worse UX than the existing "insufficient buzz" Top-Up CTA the
        // block already renders.
        autoClaim = await maybeAutoClaimDailyBoost({
          userId,
          cost,
          ip: ctx.ip,
        });

        // REAL submit: attach `workflowMetadata` so the orchestrator queue/remix
        // view shows the prompt/seed/sampler/cfg/steps/resources. This is the
        // non-whatIf call (no `whatIf` flag), so the graph builds metadata and
        // `createBlockTextToImageStep` returns it. Mirrors the normal form path
        // (`generateFromGraph` passes `metadata: workflowMetadata`). `removeEmpty`
        // already stripped fields the block context lacks (e.g. remixOfId).
        const { step, workflowMetadata, modelSubstitutions, capOutput } =
          await createBlockTextToImageStep({
            input: generateInput,
            user,
            appBlockId: claims.appBlockId,
            isGreen,
          });
        delegateSent = true;
        const submitted = await submitWorkflow({
          token,
          body: {
            steps: [step],
            tags,
            currencies,
            metadata: workflowMetadata,
            // Authoritative maturity clamp on the REAL submit — the orchestrator
            // rejects mature output when this is false. Token-claim derived, and a private
            // generation or a restricting base model holds it to PG-13 whatever the token allows.
            ...outputRestrictions(capOutput, allowMatureContent),
            // Idempotency: a retry — the CLIENT's (same key) or `submitWorkflow`'s
            // OWN internal 3× retry of THIS call — collapses to the existing
            // workflow on the orchestrator (dedupe on (userId, externalId)) → no
            // second Buzz charge. Always present (client-keyed or server-minted).
            // Only set on the REAL submit — the whatIf preflight stays keyless (it
            // never creates a workflow, and must never occupy a dedupe slot).
            externalId: blockExternalId,
          },
          ...delegateSubmitAttempts(reservation),
        });
        await markDelegateSubmitted(reservation, submitted.id, blockExternalId);
        // #3520: fold in any checkpoint the graph silently swapped during the
        // validation inside `createBlockTextToImageStep` above.
        snapshot = snapshotFromWorkflow(submitted, await resolveBlockOutputView(claims), {
          modelSubstitutions,
        });
        realizedTransactions = submitted.transactions;
        realizedBaseCost = typeof submitted.cost?.base === 'number' ? submitted.cost.base : null;
        realizedPriceIsCap = submitted.cost?.variable === true;
      } catch (e) {
        // No resolved submit → undo the reservation (net-equivalent to the old
        // "only record after a resolved submit" behavior) and propagate. Refund
        // against the pinned key, not a re-derived one (midnight-UTC race).
        await refundBlockBuzzReservation(
          reservation,
          cost,
          delegateSubmitOutcome(e, delegateSent, blockExternalId)
        );
        // G8 — mirror the daily refund for the per-app aggregate reservation so a
        // failed submit doesn't permanently burn the app's daily ceiling.
        // Best-effort; present only for non-dev tokens.
        if (appSpendReserve) {
          const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
          await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
        }
        // F4 — mirror the daily refund for the dev-session reservation so a failed
        // submit doesn't permanently burn the session ceiling. Best-effort.
        if (devSessionReserve) {
          const { refundDevSessionBuzz } = await import(
            '~/server/services/blocks/dev-tunnel.service'
          );
          await refundDevSessionBuzz(devSessionReserve.sessionId, devSessionReserve.cost);
        }
        // No resolved submit → NO money moved and NO reservation stands; release the
        // idempotency claim so a genuine retry with the same key can re-run (the
        // orchestrator externalId dedupe still protects a retry that DID create a
        // workflow server-side despite a lost response).
        if (genClaimKey) await releaseGenIdempotency(genClaimKey);
        throw e;
      }

      // A resolved submit is money-COMMITTED (the reservation is kept regardless of
      // snapshot status). Cache the terminal result under the idempotency key so a
      // lost-response retry replays it WITHOUT re-reserving or re-submitting. Done
      // immediately (before the best-effort attribution closures below) so even a
      // later throw on this path leaves a correct cached success. Best-effort — a
      // failed finalize just falls back to the orchestrator externalId dedupe.
      const genResult = { snapshot: autoClaim ? { ...snapshot, autoClaim } : snapshot };
      if (genClaimKey) await finalizeGenIdempotency(genClaimKey, genResult);

      // Log the workflow submission to the per-user activity feed so
      // /apps/activity → Activity shows "this app ran a workflow on
      // your behalf at time T". Without this, generations that spend
      // existing balance (the common case) leave NO trace anywhere —
      // block_buzz_attribution only covers Buzz PURCHASES from inside
      // the block (publisher revenue share), not vanilla spends. Fire-
      // and-forget; recordScopeInvocation has internal try/catch so a
      // failed audit insert can't poison the user-facing response.
      //
      // workflow:submit is a synthetic endpoint string (this path is
      // tRPC, not REST) — the UI's Activity panel humanises it via the
      // 'ai:write:budgeted' scope to "Generated an image".
      //
      // 🔴 The endpoint is a TEMPLATE, never `workflow:submit:<workflowId>`.
      // `endpoint` is the GROUP BY key of the `topEndpoints` rollup
      // (app-analytics.service), so a per-submit id makes the column unbounded
      // and every bucket count 1 — the rollup becomes pure noise. Same
      // cardinality reasoning as `boundAppBlockIdLabel`. The workflow id is the
      // per-ROW payload and goes in `detail.workflowId` instead.
      void (async () => {
        const { recordScopeInvocation } = await import(
          '~/server/services/blocks/user-app-surface.service'
        );
        await recordScopeInvocation({
          userId,
          appBlockId: claims.appBlockId,
          blockInstanceId: claims.blockInstanceId,
          scope: 'ai:write:budgeted',
          endpoint: 'workflow:submit',
          // Snapshot status is 'pending' / 'failed' / etc — map to an HTTP-
          // ish code so the existing UI badge colors are coherent.
          statusCode: snapshot.status === 'failed' ? 500 : 200,
          // W13 richer detail — the buzz SPEND (negative) + terminal outcome so
          // the activity row reads "Generated an image (spent N Buzz)". `cost`
          // is the reserved/charged budget for this submit. `workflowId` is the
          // per-row id the Activity panel's Detail column renders (it used to be
          // parsed back out of the endpoint string).
          detail: {
            action: 'workflow.submit',
            amount: typeof cost === 'number' ? -Math.abs(cost) : undefined,
            outcome: snapshot.status === 'failed' ? 'failed' : 'ok',
            ...(snapshot.workflowId ? { workflowId: snapshot.workflowId } : {}),
          },
          // Phase 2 — App Dev Tunnel: a PRE-APPROVAL dev-tunnel spend carries a
          // synthetic, non-FK appBlockId (`ephemeral-<slug>`). This is the durable
          // per-spend audit row for that case (recordSpendAttribution below is
          // inert for a synthetic appId, by design). `dev` routes it to the
          // nullable-appBlockId path so the row persists instead of FK-failing.
          dev: claims.dev === true,
          privateRun: claims.privateRun === true,
        });
      })().catch(() => {
        /* swallowed inside helper */
      });

      // G6 — persistent block output queue (generic read-model). Upsert a
      // `block_workflows` row so the block can rebuild its in-flight+done
      // generation queue on reload / device switch (today the queue is
      // client-side only, held in the iframe's memory, and lost on reload).
      // EVERYTHING is server-derived from the VERIFIED token claims
      // (appBlockId/blockInstanceId from the JWT, viewer from `sub`) + the
      // orchestrator workflow id + the submit-time status. Fire-and-forget with
      // the write's OWN try/catch (mirrors recordScopeInvocation /
      // recordSpendAttribution): a failed queue write must NEVER add latency to,
      // or break, the submit response.
      //
      // Only on a REAL workflow id, and NOT for dev/live-harness tokens — the dev/live queue
      // is ephemeral and held in the harness.
      //
      // 🔴 THE REASON IS THE EXCLUSION ITSELF, NOT THE ID SHAPE. An earlier revision of this
      // comment said dev tokens "carry a synthetic non-FK appBlockId — the FK would reject
      // them", and that is false: the approved and dev-tunnel mint paths both sign the app's
      // REAL `AppBlock.id` with `dev: true`. See `upsertBlockWorkflowOnSubmit`'s docblock.
      // Nothing downstream may infer from `claims.dev` that a row cannot match.
      if (
        claims.dev !== true &&
        snapshot.workflowId &&
        snapshot.workflowId !== 'failed' &&
        snapshot.workflowId !== 'whatif'
      ) {
        void (async () => {
          const { upsertBlockWorkflowOnSubmit } = await import(
            '~/server/services/blocks/block-workflows.service'
          );
          await upsertBlockWorkflowOnSubmit({
            workflowId: snapshot.workflowId,
            appBlockId: claims.appBlockId,
            blockInstanceId: claims.blockInstanceId,
            userId,
            status: snapshot.status,
            mountToken: mountTokenFor(claims, snapshotWorkflowCreatedAt(snapshot)),
          });
        })().catch(() => {
          /* best-effort: a failed queue write never breaks (or slows) submit */
        });
      }

      // W3 flow A — buzz SPEND attribution. The block burned the viewer's own
      // Buzz on this generation; record the event and its money basis.
      // EVERYTHING is server-derived
      // from the VERIFIED token claims (appId/appBlockId/blockInstanceId
      // from the JWT, spender from `sub`, author looked up from the app's
      // OauthClient) — there is NO client-supplied attribution, so spend is
      // inherently forge-safe. Idempotent on (workflowId, appBlockId), so a
      // re-poll / retry can't double-attribute. Fire-and-forget with its
      // own try/catch (mirrors recordScopeInvocation): a failed attribution
      // write must NEVER break the generation — the Buzz was already spent
      // and the snapshot is already the user-facing source of truth.
      //
      // Only fire on a REAL workflow id. A returned 'failed' sentinel
      // snapshot (the over-budget / insufficient-budget path above returns
      // early before we get here, but the orchestrator can also resolve to
      // a 'failed' status without queueing) has no generation to attribute.
      //
      // 🔴 `'whatif'` IS THE OTHER SENTINEL, AND IT IS THE ONE THAT MOVES MONEY
      // WRONGLY. `snapshotFromWorkflow` emits `workflow.id ?? 'whatif'`, so a real
      // submit whose response carries no id arrives here with that literal. Every
      // sibling guard in this file already excludes it; the fee path must too,
      // because its idempotency key is DERIVED FROM the workflow id and the
      // accrual's `workflow_id` is UNIQUE. Under `'whatif'` the first such
      // generation would take the key `block-author-fee-charge-whatif` and write
      // the one row, and every later one FROM ANY VIEWER would conflict on that
      // key — which the charge path counts as "the money moved", by design — then
      // hit the unique index and report `duplicate`, i.e. `charged: true` with
      // nothing debited. A later reversal keyed on `'whatif'` would then refund
      // whichever viewer happened to own the shared row. One shared key, one
      // shared row, cross-viewer.
      const spendWorkflowId = snapshot.workflowId;
      if (
        spendWorkflowId &&
        spendWorkflowId !== 'failed' &&
        spendWorkflowId !== 'whatif' &&
        snapshot.status !== 'failed'
      ) {
        // 🔴 ONE DERIVATION, TWO CONSUMERS. This used to be open-coded inside the
        // attribution closure below while `deriveBlockSpendBasis` held a second,
        // identical copy for the other three submit paths — and the closure's copy
        // is unreachable from here, where the fee needs the same answer. Two
        // spellings of one rule regenerate the same bug at both, so the inline
        // copy is gone and every path now asks the one helper. The FALLBACK is the
        // orchestrator's own quoted total, never `cost`, which now carries the fee.
        const spendBasis = deriveBlockSpendBasis(
          realizedTransactions,
          isGreen,
          snapshot.cost?.total ?? quotedGenerationBuzz
        );

        // 🔴 THE VIEWER-FACING DEBIT, AWAITED — not fire-and-forget like the
        // attribution below it. A viewer who was charged and whose accrual did not
        // land is a real loss to a real author, so the result has to be observed.
        // It is TOTAL: every arm inside it — the flag read, the payee query, the
        // debit, AND the accrual write, which reaches a read documented to
        // propagate — is wrapped, and a failure after the debit lands refunds the
        // viewer rather than escaping here. The submit has already succeeded and
        // the snapshot is owed to the block, so a fee failure must not become a
        // failed generation.
        //
        // 🔴 `reservedAuthorFeeBuzz` IS A CEILING. The charge re-prices off the
        // REALIZED base and takes `min(reserved, realized)`, so the viewer can
        // never be billed past the number every gate above was measured against.
        // D6: the fee is charged in the SAME currency the generation drained.
        await chargeBlockAuthorFee({
          workflowId: spendWorkflowId,
          appId: claims.appId,
          appBlockId: claims.appBlockId,
          viewerUserId: userId,
          buzzType: spendBasis.buzzType,
          baseGenerationBuzz: realizedBaseCost,
          priceIsCap: realizedPriceIsCap,
          generationType: blockGenerationType,
          reservedAuthorFeeBuzz,
          privateRun: claims.privateRun === true,
        });

        void (async () => {
          const { recordSpendAttribution } = await import(
            '~/server/services/blocks/buzz-attribution.service'
          );
          // Record the attribution off the REALIZED debit, not the whatif
          // preflight ESTIMATE (`cost`). ⚠️ This used to read "accrue the author
          // bounty off the realized debit" — that platform-funded percentage
          // rail is REMOVED and this row accrues nothing (`spend_share_pct = 0`,
          // `app_owner_share_cents = 0`). The realized-vs-estimate choice
          // survives the removal on its own terms: the row is the durable
          // MONEY BASIS (`gross_value_cents`) for reporting today and for
          // anything sized off it later, so a basis that overstates what the
          // platform took is simply wrong.
          //
          // `snapshotFromWorkflow` surfaces the REAL submit's
          // `workflow.cost.total` onto `snapshot.cost.total` (see
          // workflow.service.ts:~49,61), read from the SAME resolved
          // `submitted` snapshot this handler already holds (no re-fetch). The
          // realized value is what the platform actually took, so the recorded
          // basis matches the spend (the `share_le_gross` intent, still a live
          // CHECK constraint). This closes: (a) estimate > realized
          // overstatement; (b) a cache-hit / 0-realized that would otherwise
          // record a non-zero basis for a generation that cost nothing; (c)
          // queue/surge/tier drift inflating the recorded figure. Fall back to
          // the estimate ONLY when the realized value is absent on the
          // snapshot (e.g. a snapshot that carries no cost).
          //
          // SYBIL CAP NOTE (audit 🟡-2): the per-APP aggregate ceiling this
          // note used to ask for is `reserveAppSpend` (G8), taken above on
          // the submit path. The platform-funded bounty it was originally
          // written about no longer exists — nothing on this path accrues a
          // payable share.
          // Record a PAYOUT-SAFE currency basis for this spend off the REAL
          // per-account debit. The orchestrator drains the offered currencies
          // in spend order (blue-FIRST — blue is the free generation Buzz) and
          // surfaces the REALIZED per-account debit on the SAME `submitted`
          // workflow this handler already holds: `transactions.list` carries
          // one entry per charge with `type` (debit/credit), `amount`, and
          // `accountType` (blue | green | yellow). On-site generation earns at
          // parity off this exact signal, so block payout must too.
          //
          // Rule: a generation can split across FREE (blue) and PAID
          // (green/yellow) Buzz. ONLY the PAID portion earns — stamp the paid
          // account and the SUMMED paid debit amount, so any future payout is
          // based on what the user actually paid, never the free blue
          // portion. The offered currencies are ['blue', green|yellow] (never
          // both green and yellow), so at most ONE paid account is ever
          // drained; we NET that paid account's debits against any same-submit
          // credits (a partial refund / charge correction the orchestrator may
          // emit in the SAME transactions.list) so the recorded money basis is
          // what the user NET paid, not a gross debit that was partly refunded.
          //
          // When NO paid debit is present — a blue-only spend, OR a cache-hit /
          // 0-cost gen, OR a snapshot the orchestrator returned WITHOUT
          // transactions — we fall back to the conservative FREE floor (blue +
          // the realized/estimated cost), which `isPayoutEligibleBuzz`
          // EXCLUDES from payout eligibility. This preserves the anti-farming
          // guarantee: free-Buzz spend can never become payable, and an
          // absent/unknown debit signal never pays. Forge-safe:
          // `submitted` is the orchestrator's authoritative response, not
          // client input.
          // ALL paid-account (green/yellow) entries — debits AND credits — so we
          // can net them. Blue/fakeRed are excluded by isPayoutEligibleBuzz.
          // `spendBasis` is derived above, in the enclosing scope, by the shared
          // `deriveBlockSpendBasis` — see the note there for why the copy that
          // used to live on these lines is gone.
          await recordSpendAttribution({
            userId,
            buzzAmount: spendBasis.buzzAmount,
            buzzType: spendBasis.buzzType,
            workflowId: spendWorkflowId,
            appId: claims.appId,
            appBlockId: claims.appBlockId,
            blockInstanceId: claims.blockInstanceId,
            privateRun: claims.privateRun === true,
            modelId: resolved.modelId,
            // GENERIC published-content-author basis: the opaque shared-storage
            // key the app supplied for the content this generation runs on
            // behalf of. Passed through OPAQUE — the service resolves the author
            // SERVER-SIDE from the app's own shared storage (never trusts the
            // client). Omitted → unchanged app-owner-only attribution.
            sharedContentKey: textToImageBody.sharedContentKey ?? null,
            // APP-FACING generation type for this spend. Resolved from the
            // captured body (the same alias the sharedContentKey read uses, for
            // the same narrowing reason). Resolution is total and non-throwing —
            // an unresolvable body degrades to NULL, never an exception on this
            // fire-and-forget path.
            //
            // 🔴 `generateInput.workflow` IS THE AUTHORITATIVE IMAGE WORKFLOW
            // CLASS, AND IT IS NOT DERIVABLE FROM THE BODY. A body carrying a
            // source image maps to `img2img` on an SD-family ecosystem and to
            // `img2img:edit` on an edit-capable one — the discriminator is the
            // CHECKPOINT'S ECOSYSTEM, resolved inside `buildTextToImageInput`
            // (see `resolveBlockImageWorkflowType`). This reads back the value
            // that builder stamped onto the graph input at the top of this
            // handler, i.e. the class the generation was actually billed for,
            // rather than re-deriving it here — a re-derivation could disagree,
            // and it would also re-run a function that THROWS on an
            // edit-only/unsupported ecosystem, which is the one thing this
            // fire-and-forget closure must not do. Typed `unknown` on the way in
            // (the builder returns `Record<string, unknown>`); the resolver
            // bounds it and degrades to the bare `textToImage` key if it is
            // anything else.
            //
            // 🔴 RESOLVED ONCE, ABOVE THE WHATIF QUOTE, and read here. The fee
            // quote, the fee charge and this row must agree on the key or the fee
            // is priced under one generation type and recorded under another.
            generationType: blockGenerationType,
            // BASE generation cost, for the per-generation author-fee
            // observation only (never persisted). 🔴 `.base`, NOT `.total` and
            // NOT `buzzAmount` above: `total` already carries the per-resource
            // model licensing fees, the lineage fee and the viewer's tips, and
            // the author fee is additive ON TOP of the base and stacks alongside
            // those. Absent → the observation records a skip rather than
            // computing against a number that means something else.
            baseGenerationBuzz: realizedBaseCost,
            // …and whether that price is a CAP. True → no fee is computed, under
            // its own skip reason. Threaded from every submit path so the rule
            // lives in ONE place.
            generationPriceIsCap: realizedPriceIsCap,
          });
        })().catch(() => {
          /* best-effort: a failed attribution write never breaks submit */
        });
      }

      // Same object already cached under the idempotency key (see genResult above).
      return genResult;
    }),

  /**
   * HOST-MEDIATED balance read for the token-bound viewer (money page blocks).
   * Returns the viewer's OWN spendable buzz balances so a page can render an
   * account picker + "you have N buzz".
   *
   * NOTE: `buzz:read:self` is page-safe (PAGE_FORBIDDEN_SCOPES is empty — see
   * slot-registry.ts), and the richer self-reads (ledger / all-pool balances /
   * per-model earnings) live on the sibling `getMyBuzz{Transactions,Accounts}` /
   * `getMyDailyCompensation` bridges, which require that scope too.
   *
   * 🔴 THIS IS NO LONGER "the scope-free convenience path", AND THE CHANGE IS THE
   * POINT. It used to carry no scope check at all, relying on
   * `assertViewerIsAppDeveloper` — an AUTHORING capability — to keep it narrow.
   * Removing that gate (so the non-author cohort can use apps at all) would have
   * left this proc readable by ANY valid block token, i.e. a widening. The
   * platform enforces SCOPE GRANTS instead, so this now requires the same
   * `buzz:read:self` consent its sibling reads require. The self-binding is
   * unchanged and still absolute: `userId` comes from the token `sub`, NEVER from
   * client input, so a page can only read the balance of the exact user whose
   * session minted the token.
   *
   * ⚠️ CONSEQUENCE FOR EXISTING APPS: a token that does not carry
   * `buzz:read:self` now gets FORBIDDEN here where it previously got a balance.
   * That is the intended tightening — the scope is the user's own consent — but it
   * is a wire-visible behaviour change for any app that read the balance without
   * declaring the scope.
   *
   * Auth model is otherwise IDENTICAL to submitWorkflow's block-token gate: verify
   * the token, require the consent scope, require an authenticated (non-anon)
   * subject, then the App-Blocks enabled kill-switch evaluated against the TOKEN
   * subject. Only the three spendable types the UI needs are returned
   * (blue/green/yellow) — internal types (red / creatorProgram / cash) are omitted.
   */
  getMyBuzzBalance: publicProcedure
    // Block-JWT-authed (no session for dev:live) — flag evaluated against the
    // TOKEN subject below, not the `enforceAppBlocksFlag` middleware's ctx.user.
    //
    // MUTATION (not query) DELIBERATELY: the block JWT is a bearer credential
    // that ALSO authorizes submitWorkflow (spend). A tRPC .query sends small
    // inputs as HTTP GET with the input in the URL (?input=...), leaking the
    // token into CF/nginx/Traefik logs, browser history, and Referer where it
    // is replayable within its TTL. Every block-token-authed proc in this router
    // is a mutation for exactly this reason (token in the POST body). Keep it so.
    .input(z.object({ blockToken: z.string().min(1) }))
    .use(
      authorizeBlockBridgeViewer({
        scope: 'buzz:read:self',
        anonMessage: 'buzz balance requires an authenticated viewer',
        rateLimit: {
          // A balance read costs a buzz-service round trip per call. Fail-open on a redis
          // incident.
          bucket: 'catalog',
          // Block body kept: `no-unlimited-block-bridge-proc.test.ts` mutates this exact
          // `await` call in its controls. The refusal is counted by the middleware.
          check: async ({ claims }) => {
            const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
            return rate;
          },
        },
      })
    )
    .mutation(async ({ ctx }) => {
      const { userId } = ctx.blockViewer;
      // getUserBuzzAccounts returns every spend type; project to just the three
      // spendable types the UI needs (omit red / creator-program / cash).
      const accounts = await getUserBuzzAccounts({ userId });
      return {
        blue: accounts.blue ?? 0,
        green: accounts.green ?? 0,
        yellow: accounts.yellow ?? 0,
      };
    }),

  /**
   * HOST-MEDIATED buzz LEDGER read for the token-bound viewer (money page
   * blocks — a Buzz dashboard). Pages the SUBJECT's own transactions for ONE
   * pool per call. MUTATION (not query) for the same reason as getMyBuzzBalance:
   * a .query leaks the bearer block token into the ?input= URL / logs / Referer.
   *
   * CONSENT: requires the `buzz:read:self` scope (see buzzReadOptions) —
   * the ledger is more sensitive than the spendable-balance convenience read.
   *
   * Response rows carry the SECURITY-HARDENED projection
   * (projectBlockBuzzTransaction): `details` allowlisted to entity-attribution
   * only (no passthrough / no stripePaymentIntentId), `externalTransactionId`
   * nulled by default (default-deny — processor refs AND reward rows whose
   * ext-id embeds counterparty/IP identity), counterparties stripped to
   * `{ id, username }`, `type` serialized as its name.
   */
  getMyBuzzTransactions: publicProcedure
    .input(getMyBuzzTransactionsInput)
    .use(authorizeBlockBridgeViewer(buzzReadOptions()))
    .mutation(async ({ ctx, input }) => {
      const { userId } = ctx.blockViewer;
      const { accountType, type, cursor, start, end, limit } = input;
      const { cursor: nextCursor, transactions } = await getUserBuzzTransactions({
        accountId: userId, // SELF-BOUND — never client input.
        accountType,
        type: type ? TransactionType[type] : undefined,
        cursor,
        start,
        end,
        limit,
      });
      return { cursor: nextCursor, transactions: transactions.map(projectBlockBuzzTransaction) };
    }),

  /**
   * HOST-MEDIATED all-pool balance read for the token-bound viewer. Returns the
   * SUBJECT's balance for every pool in `blockBuzzAccountTypes` (the three
   * spendable types PLUS the creator payout pools the spendable-only
   * getMyBuzzBalance omits). MUTATION + `buzz:read:self` consent, self-bound.
   */
  getMyBuzzAccounts: publicProcedure
    .input(getMyBuzzAccountsInput)
    .use(authorizeBlockBridgeViewer(buzzReadOptions()))
    .mutation(async ({ ctx }) => {
      const { userId } = ctx.blockViewer;
      const accounts = await getUserBuzzAccount({
        accountId: userId, // SELF-BOUND — never client input.
        accountTypes: [...blockBuzzAccountTypes],
      });
      return { accounts: accounts.map(({ accountType, balance }) => ({ accountType, balance })) };
    }),

  /**
   * HOST-MEDIATED per-modelVersion generation-compensation read for the
   * token-bound viewer (the month containing `date`). MUTATION + `buzz:read:self`
   * consent, self-bound. Fans out to Postgres + ClickHouse — the middleware's rate
   * limit runs first. Cash amounts stay in tenths-of-a-penny as the service returns
   * them.
   */
  getMyDailyCompensation: publicProcedure
    .input(getMyDailyCompensationInput)
    .use(authorizeBlockBridgeViewer(buzzReadOptions()))
    .mutation(async ({ ctx, input }) => {
      const { userId } = ctx.blockViewer;
      return getDailyCompensationRewardByUser({
        userId, // SELF-BOUND — never client input.
        date: input.date,
        source: input.source,
        accountType: input.accountType,
      });
    }),

  /**
   * HOST-MEDIATED viewer self-read for the token-bound viewer (a page block
   * reading "who am I"). Backs the SDK `useViewer()` hook via the GET_VIEWER
   * page-host bridge, and is the host-mediated TWIN of the
   * `GET /api/v1/blocks/me` REST endpoint — NOT its successor. Both are
   * supported and both stay: a viewer read is plain DATA MOVEMENT, and the
   * current direction (decided 2026-09-21, confirmed 2026-09-23) is "default
   * API; the bridge only for what only the HOST can do", so /me is the default
   * surface and this bridge is the page-host affordance beside it. See
   * `docs/features/app-blocks.md` → Routes → "Direction", and
   * `civitai/civitai-app-starters#437`.
   *
   * ⚠️ RETRACTED: an earlier copy of this comment said this bridge would
   * supersede /me "once the SDK hook publishes + consumers migrate" and that a
   * later follow-up would retire /me. That plan is OFF — do not re-derive it.
   *
   * MUTATION (not query) DELIBERATELY, for the SAME reason as getMyBuzzBalance:
   * the block JWT is a bearer credential a `.query` would leak into the
   * `?input=…` URL / logs / Referer where it is replayable within its TTL. Keep
   * it a mutation (token rides the POST body).
   *
   * CONSENT: requires the `user:read:self` scope — the least-privileged scope
   * that conveys "viewer identity" (audit I3; mirrors how /blocks/me gates via
   * `withBlockScope({ requiredScope: 'user:read:self' })`). A block must
   * declare+be-granted this scope. (`getMyBuzzBalance` now requires
   * `buzz:read:self` for the same reason — it is no longer the scope-free path
   * this line used to contrast against.)
   *
   * Order (each step fail-closed): verify token → require the consent scope →
   * self-bind the userId off `claims.sub` (never client input; UNAUTHORIZED for
   * anon) → App-Blocks kill-switch against the TOKEN subject →
   * per-instance rate limit (keyed on the stable `blockInstanceId`, BEFORE the
   * db read — the ban/mute lookup hits the PRIMARY, so a hammering block must be
   * bounded) → the /blocks/me identity read.
   *
   * ## WHAT THIS SHARES WITH `src/pages/api/v1/blocks/me.ts`, AND WHAT IT DOES NOT
   *
   * 🔴 THIS BLOCK SAID THE TWO MIRRORED EACH OTHER "EXACTLY" AND THAT WAS FALSE FOR
   * MONTHS. `me.ts` carried a hardcoded `if (!user.isModerator) → 403` and NO
   * App-Blocks flag gate; this proc had the flag gate and no mod literal. So for a
   * hand-allowlisted NON-moderator inside the live `app-blocks-enabled` audience the
   * REST door 403'd while this one returned 200 — invisible only because the audience
   * was mostly moderators, and guaranteed to surface for every user admitted by the GA
   * widen. Resolved 2026-09-18 by DROPPING the literal (Flipt is the gate) and giving
   * `me.ts` this proc's flag gate and rate limiter. Both now run the SAME
   * `assertAppBlocksEnabledForTokenUser`, imported from
   * `~/server/services/blocks/block-token-access.service` rather than spelled twice,
   * and the same `checkBlockCatalogRateLimit` bucket.
   *
   * SHARED — and this list is exactly what `blocks.router.me-parity.test.ts` EXERCISES,
   * not a superset of it. Each item below is a case in that file, driving both doors with
   * one subject and comparing the whole verdict:
   *   - the App-Blocks kill-switch on the token subject (one shared implementation);
   *   - the catalog rate-limit bucket, same helper, same key, same position;
   *   - `dbWrite` (NOT the replica), so a banned/muted-during-replication-lag viewer
   *     cannot surface as active;
   *   - refusal on a vanished/deleted user, and on a banned viewer (a token minted just
   *     before a ban is valid for up to ~15min);
   *   - a muted viewer passing through with `status: 'muted'`;
   *   - the same `{ id, username, status, buzzBudget }` body.
   *
   * ⚠️ NOT SHARED. An earlier draft of this block listed the scope check and the non-anon
   * subject check under SHARED — they are NOT, and saying so re-made the same kind of
   * unbacked promise the "EXACTLY" claim was. Both doors REFUSE in every case below; what
   * differs is the status, the text, or where the belt lives. None is an allow/deny
   * inversion, and none is pinned by the parity test, which says so in its own header.
   *   - THE PRE-BELTS ARE NOT THE SAME SET. Token validity, revocation and
   *     approved-status are common (this proc via `authorizeBlockBridgeToken`; the REST
   *     door inside `withBlockScope`, before its handler is entered). But `withBlockScope`
   *     ALSO runs `enforceContextBinding`, which this proc has no equivalent of, so the
   *     REST door is still the stricter one — on a NARROWER margin than this paragraph
   *     claimed before #5063. That binding is TWO things, and only one is token-wide:
   *       (a) deny-by-default over EVERY scope on the token, for UNKNOWN scopes. Still
   *           token-wide and still asymmetric — an unknown scope string is refused on
   *           REST and admitted here.
   *       (b) the request-shape binding for the route's OWN `requiredScope` ONLY. Since
   *           #5063 it is NOT run for the other scopes the token carries, so
   *           `models:read:self` bound to a modelId the request does not name is refused
   *           only on a route that REQUIRES `models:read:self`. It no longer 403s this
   *           proc's REST twin (`/blocks/me`, `requiredScope: 'user:read:self'`) or any
   *           other unrelated route. Before #5063 it did, and that was the defect.
   *     So for `/blocks/me` specifically, what REST still adds over this proc is the
   *     unknown-scope sweep plus `user:read:self`'s own non-anon binding.
   *   - THE CONSENT SCOPE REFUSAL differs in text: REST answers 403
   *     `missing required scope: user:read:self` (from the wrapper), this proc 403
   *     `block lacks user:read:self scope`. Same code, same decision.
   *   - THE ANON-SUBJECT REFUSAL differs in status: REST 403, this proc 401. ⚠️ It does
   *     NOT differ in the way an earlier revision of this block claimed. That revision
   *     quoted `me.ts`'s handler literal (`Anonymous block tokens may not call
   *     /blocks/me`), which PRODUCTION NEVER EMITS: `me.ts` declares
   *     `requiredScope: 'user:read:self'`, so `withBlockScope` runs
   *     `enforceContextBinding` first, and that refuses an anon subject holding a `:self`
   *     scope with `user:read:self requires authenticated subject`. The handler's own
   *     branch is unreachable defence-in-depth. The 403-vs-401 difference is real; the
   *     text quoted for it was not.
   *   - 🔴 A MALFORMED `sub` DIVERGES ON NEITHER DOOR, and an earlier revision of this
   *     block asserted it did — that this proc let `parseSubjectUserId`'s bare
   *     `ForbiddenError` escape as a 500, called it "a pre-existing gap", and invited a
   *     fix. That was WRONG, and wrong in the more dangerous direction: it reported a
   *     live 500-leak that cannot occur, in the document a maintainer treats as
   *     authoritative. `verifyBlockToken` rejects any `sub` that is not `anon` or
   *     `user:<1-12 digits>` BEFORE returning claims (`isValidSubject`,
   *     `block-scope.middleware.ts`), and BOTH doors go through it — this proc via
   *     `authorizeBlockBridgeToken`, the REST door via the wrapper. So a malformed `sub`
   *     is a 401 `invalid block token` on both, and both handlers' malformed-`sub`
   *     branches are unreachable belt-and-braces. Do not "fix" either one.
   *   - HOW A REFUSAL IS SPELLED. This proc throws `TRPCError`; `me.ts` writes an HTTP
   *     status. For the kill-switch branch that status is DERIVED from this side's code
   *     via tRPC's own `getHTTPStatusCodeFromError`; every other status on that route is
   *     a literal that agrees with this one by inspection. `me.ts` deliberately does NOT
   *     echo the gate's message — see its comment for the two reasons — so the parity
   *     test compares STATUS, not text, on that one branch.
   *   - `me.ts` additionally answers 405 on a non-GET and 401 on absent claims. Neither
   *     is reachable through tRPC, which has no method and no claim-less call.
   */
  getMyViewer: publicProcedure
    // Block-JWT-authed (no session for dev:live) — flag evaluated against the
    // TOKEN subject, not the `enforceAppBlocksFlag` middleware's ctx.user.
    // MUTATION for the bearer-token-in-URL reason above (see getMyBuzzBalance).
    .input(z.object({ blockToken: z.string().min(1) }))
    .use(
      authorizeBlockBridgeViewer({
        scope: 'user:read:self',
        anonMessage: 'viewer read requires an authenticated viewer',
        rateLimit: {
          // Bounds a block hammering the PRIMARY: the ban/mute lookup below reads dbWrite.
          // Fail-open on a redis incident.
          bucket: 'catalog',
          check: ({ claims }) => checkBlockCatalogRateLimit(claims.blockInstanceId),
        },
      })
    )
    .mutation(async ({ ctx }) => {
      const { claims, userId } = ctx.blockViewer;
      // dbWrite (NOT the replica) for the ban/mute/deleted lookup — mirrors
      // /blocks/me: reading the replica lets a banned-during-replication-lag
      // viewer surface to the block as active.
      const user = await dbWrite.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          username: true,
          bannedAt: true,
          muted: true,
          deletedAt: true,
          ...blockViewerImageUserSelect,
        },
      });
      if (!user || user.deletedAt) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      // A banned user with a still-valid token must NOT surface as a real viewer.
      if (user.bannedAt) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'banned' });
      }
      return {
        id: user.id,
        username: user.username,
        // Muted viewers pass through so the block can suppress write UI.
        status: (user.muted ? 'muted' : 'active') as 'active' | 'muted',
        // The viewer's avatar against this token's output ceiling (mirrors /blocks/me).
        image: projectBlockViewerImage(user, blockOutputCeilingFromClaims(claims)),
        // Per-call spend cap the block was issued with — surfaced so the block
        // can clamp UI without a second call (mirrors /blocks/me).
        buzzBudget: claims.buzzBudget ?? null,
      };
    }),

  /**
   * Read up to N showcase images for a model version with their gen-meta
   * extracted. Used by the block UI to render a "click an image to copy
   * its params" carousel. Public — showcase images are already public on
   * the model page; this is the same data with a stable shape.
   */
  getShowcaseImages: publicProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        modelVersionId: z.number().int().positive(),
        // Viewer's requested browsing-level flags (bitwise NsfwLevel), as the
        // model-page gallery sends them. Optional; the service forces anon
        // viewers to public (PG) and never trusts this to widen an anon view.
        // Logged-in viewers with no value fall back to SFW server-side.
        browsingLevel: z.number().int().min(0).optional(),
      })
    )
    .query(({ input, ctx }) => {
      // Gated by the `appBlocks` feature flag (availability ['mod'] in prod
      // today, 'public' once GA'd / on the anon-conversion preview), mirroring
      // listForModel + the block-token mint gate. A hardcoded moderator check
      // here blocked anon / non-mod viewers' blocks from loading showcase
      // images (FORBIDDEN) even when the flag was public, breaking the
      // anonymous-conversion flow. Return an empty showcase (the block renders
      // a "no preview images" state) when the flag is off, so a non-eligible
      // caller leaks nothing and the slot degrades gracefully.
      if (!ctx.features.appBlocks) return [];
      // Thread the viewer's browsing context so NSFW image URLs + their full
      // gen-meta (prompt/seed) aren't leaked into the third-party publisher
      // iframe for NSFW-opted-out or logged-out viewers. Anon (no ctx.user)
      // is forced to public (PG) inside the service.
      //
      // The color domain carries the maturity CEILING: on a SFW domain
      // (green/blue) the service clamps the effective browsing level to SFW so a
      // logged-in viewer can't request `browsingLevel: 31` and pull mature
      // thumbnails + meta into the iframe. This is the display-surface analogue
      // of the authoritative generation clamp. This is a public read with no
      // block-token claim handy, so the request-time domain is the authority.
      //
      // LOW-1 hardening: derive the maturity domain from the RAW
      // `getRequestDomainColor(req)` — which returns `undefined` for an
      // UNRESOLVED host — NOT from `ctx.domain`, which is `?? 'blue'`-defaulted
      // in createContext for the convenience of code that wants a concrete
      // color. Routing the showcase clamp through that default would make an
      // unresolved host fail-CLOSED today only because `domainBrowsingCeiling`
      // happens to map 'blue' → SFW; the moment the platform flips blue→mature
      // there, the `?? 'blue'` default would silently turn this fail-closed read
      // into a fail-OPEN one for unresolved hosts. Passing the raw `undefined`
      // through makes `domainBrowsingCeiling(undefined)` fail closed to SFW
      // independent of blue's mapping — matching how the authoritative
      // generation belt clamps off the raw color (never the 'blue' default).
      const rawDomain = getRequestDomainColor(ctx.req);
      return getModelShowcaseImages(input.modelVersionId, {
        userId: ctx.user?.id ?? null,
        browsingLevel: input.browsingLevel,
        domain: rawDomain,
      });
    }),

  /**
   * Compute the effective checkpoint for a (blockInstanceId, viewer) pair.
   * Called by the IframeHost before BLOCK_INIT so the iframe receives the
   * merged publisher-default ∪ viewer-override value via
   * `BLOCK_INIT.context.checkpoint`.
   *
   * Public procedure (no session required) so anon viewers can also see
   * the publisher default. Authenticated viewers additionally see their
   * override if set.
   */
  getEffectiveCheckpoint: publicProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        blockInstanceId: z.string().min(1).max(64),
        // modelId + slotId are the resolver's auth pin for synthetic ids
        // (pdb_*, bus_*). Without them, those blockInstanceIds would 404
        // here even though they validly surface on the model page.
        modelId: z.number().int().positive(),
        slotId: KNOWN_SLOT_IDS,
      })
    )
    .query(async ({ ctx, input }) => {
      // Gated by the model-slot flags (`canMountModelSlot`, as listForModel and
      // the block-token mint's model branch are), NOT a hardcoded moderator
      // check — otherwise anon / non-mod viewers' blocks FORBIDDEN on
      // checkpoint resolution even when the flag is public, breaking the
      // anonymous-conversion flow. Return a null checkpoint when the flag is
      // off (the block falls back to the platform per-ecosystem default).
      // getEffectiveCheckpoint already accepts userId: number | null, so anon
      // (no viewer override) resolves to the publisher/platform default.
      if (!canMountModelSlot(ctx.features)) return { checkpoint: null };
      const checkpoint = await BlockRegistry.getEffectiveCheckpoint({
        blockInstanceId: input.blockInstanceId,
        modelId: input.modelId,
        slotId: input.slotId,
        userId: ctx.user?.id ?? null,
      });
      return { checkpoint };
    }),

  /**
   * Persist a viewer's per-block-instance settings (currently just the checkpoint
   * override) — the BRIDGE transport's entry point. `IframeHost` drives it from the
   * `SET_USER_CHECKPOINT` → `USER_CHECKPOINT_SET` message pair.
   *
   * 🔴 THE BODY LIVES IN `user-settings.service.ts` AND IS SHARED WITH REST. This
   * procedure parses the wire shape, takes the guard, and delegates. The REST twin
   * `POST /api/v1/blocks/user-checkpoint/set` reaches the SAME body, so the two
   * transports cannot disagree about the same viewer's setting — in particular about the
   * model-bound `(block_instance_id, user_id)` keying, both halves of which the shared
   * body takes from the VERIFIED TOKEN rather than from either wire format.
   *
   * Every gate that used to be spelled inline here — the anon refusal, the token-subject
   * flag gate, the `assertViewerIsAppDeveloper` authoring exception, the hard
   * modelId/slotId ctx requirement, the install re-resolution, the manifest filter, the
   * write-time ecosystem re-validation, the audit row, and the deliberate absence of a
   * rate limit — now lives there, once. Read that module's docblock before changing this.
   *
   * 🔴 THE `authorizeBlockBridgeToken` CALL STAYS IN THIS FILE ON PURPOSE, and passing
   * claims onward is not an accident of style. `no-unguarded-block-bridge-token.test.ts`
   * computes reachability TEXTUALLY within this router, so a proc that reached the guard
   * only through an imported helper would read as UNGUARDED. Do not "simplify" this into
   * a single `updateBlockUserSettings({ blockToken })` call — that turns the guard red.
   */
  updateUserSettings: publicProcedure
    // Block-JWT-authed — this is a `publicProcedure` and dev:live carries no session, so
    // its ctx has no user to evaluate a flag against. The App-Blocks flag is therefore
    // evaluated against the TOKEN SUBJECT inside the shared body rather than by the
    // `enforceAppBlocksFlag` middleware. Reason stated in full on that body; note it is
    // NOT the general claim "ctx.user is undefined on a block-token transport", which
    // #5087 records as refuted by `blockFliptUser`.
    .input(
      z.object({
        blockToken: z.string().min(1),
        // W3 v0 — accept any record; the manifest declaration is the
        // contract. Server-side validation is keyed on the appBlock's
        // manifest fetched in the shared body, not a per-block-id zod schema.
        // Generic settingsSchema enforces the 4KB / JSON-safety cap.
        //
        // The REST twin deliberately does NOT reuse this shape: it accepts one bounded
        // scalar (`versionId`), so it has no blob to cap and no second copy of this bound.
        settings: settingsSchema,
      })
    )
    .mutation(async ({ input }) => {
      const claims = await authorizeBlockBridgeToken(input.blockToken);
      return updateBlockUserSettingsFromClaims({ claims, settings: input.settings });
    }),

  /**
   * Publisher earnings: the per-generation author fee and digital-goods sales.
   * The card-purchase revenue share is recorded but never paid out, so it is not
   * returned here. Caller must be the app owner — the
   * service filters by `app_owner_user_id` so even if the request
   * carries a different appBlockId, the rows are scoped to the caller.
   * Auth is enforced by appDeveloperProcedure (the `appBlocksAuthor`
   * capability); no need to also assert ownership of the requested appBlockId
   * (the join filter does it).
   *
   * NO `.meta({ requiredScope })` — deliberate, and NOT an oversight left behind by
   * the getMyAppAnalytics annotation below. No CLI command calls this proc (nor
   * `getMyApps`), so it is reached only by the web panel, which is session-authed and
   * therefore skips enforceTokenScope's check regardless. Annotate it the
   * day something token-authed needs it — at which point AppBlocksSubmit is the
   * consistent choice, for the reasons spelled out on getMyAppAnalytics.
   *
   * 🔴 DELIBERATELY **NOT** WIDENED FOR COLLABORATORS. This proc answers "what have
   * *I* earned", keyed on the snapshotted `block_author_fee_accrual.app_owner_user_id`
   * and `block_good_purchase.app_owner_user_id`, both chosen for the identical reason.
   * Both arguments below therefore hold for both rails. That is exactly the right
   * question for it to keep answering:
   *   - an editor calling it sees THEIR OWN portfolio, and nothing of the owner's —
   *     no leak, no change;
   *   - an owner who TRANSFERRED an app away still sees the rows they accrued before
   *     the cut, which is required: those rows are still theirs to be paid for
   *     (`app-ownership-transfer.service` deliberately does not rewrite the column).
   * Widening it — or app-scoping it — would break that second property.
   *
   * The collaborator surface is the SEPARATE app-scoped `appCollaborators.getAppEarnings`,
   * read by the listing editor's Earnings tab, which accepted editors can open. It answers
   * the question an editor means (the whole app's figures) and returns an explicit
   * `notPermitted` rather than a zero. The one rough edge left alone on purpose: an editor
   * who opens `/apps/<appBlockId>/revenue` reaches THIS proc and sees zeros, because none
   * of those rows are attributed to them. Making that case throw would create the
   * ownership oracle this proc deliberately does not have (see `RevenueUnavailableReason`'s
   * note on why there is no `notOwned` value).
   */
  getMyRevenue: appDeveloperProcedure
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64).optional(),
        from: isoDatetimeCompat().optional(),
        to: isoDatetimeCompat().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      // Dark-flag fail-closed: while the appBlocks flag is off the middleware
      // marks the ctx → return the zeroed revenue shape WITHOUT running any
      // aggregate, so a flag-off moderator gets no live revenue data.
      //
      // `emptyRevenue()` carries `unavailable: 'notEntitled'`. It MUST, or the
      // all-zero buckets are indistinguishable from a publisher who has simply
      // earned nothing yet, and the dashboard renders fabricated zeros as
      // earnings. This is reachable even though both revenue pages also guard on
      // `features.appBlocks` client-side: that is a SEPARATE evaluation of the
      // flag from this middleware's, and the page-level author gate is a
      // DIFFERENT flag again (`appBlocksAuthor`) — so a caller can be entitled
      // to render the page while this proc short-circuits.
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        return emptyRevenue();
      }
      const user = ctx.user as SessionUser;
      const from = input.from ? new Date(input.from) : undefined;
      const to = input.to ? new Date(input.to) : undefined;
      // READS: up to SIX concurrent — three in `getAuthorFeeEarningsForOwner`, one for goods,
      // and two in `getMyAppRoles` (owned + seated apps) — then up to TWO sequential after it
      // (`getMyAppRoles`' own follow-up, then the one batched name/icon lookup, which needs the
      // ids the first reads return). Acceptable only because `appDeveloperProcedure` plus the
      // `appBlocks` flag keeps the audience tiny; measure the live read pool before widening
      // it. The pool size is deployment configuration, not set here.
      const { getMyAppRoles } = await import(
        '~/server/services/blocks/app-collaborator-earnings.service'
      );
      // 🔴 THE NAME LOOKUPS ARE DECORATION, SO THEY MUST NOT FAIL THE FIGURES. Only the money
      // reads may fail this payload. If either lookup throws, every earning app is reported
      // `transferred` — a neutral card, no link and nothing from any listing. That fails
      // CLOSED: a "transferred" card can never leak a listing; a guessed name could.
      const logLookupFailure = (step: string) => (error: unknown) => {
        logToAxiom(
          {
            name: 'apps-revenue-app-names',
            type: 'error',
            message: `getMyRevenue: ${step} failed; app cards shown as neutral`,
            error: error instanceof Error ? error.message : String(error),
          },
          'civitai-prod'
        );
        return null;
      };
      const [authorFees, goods, myApps] = await Promise.all([
        getAuthorFeeEarningsForOwner({
          ownerUserId: user.id,
          appBlockId: input.appBlockId,
          from,
          to,
        }),
        // The one branch that may degrade, and only for a missing `block_good_purchase`
        // table; see `unreadableIfGoodsTableMissing`.
        unreadableIfGoodsTableMissing(
          getGoodsSalesForOwner({ ownerUserId: user.id, appBlockId: input.appBlockId, from, to }),
          { ownerUserId: user.id }
        ),
        // The apps the caller owns or holds a seat on now — which of the apps above are
        // still theirs to show a name for. `null` when the lookup failed.
        getMyAppRoles({ userId: user.id }).catch(logLookupFailure('current-apps lookup')),
      ]);
      // Names and icons for the per-app cards, for exactly the apps the caller's own
      // owner-scoped rows mention. An app the caller has since transferred away comes back
      // as `{ transferred: true }` with nothing from its new owner's listing — see
      // `getAppDisplayMeta`.
      const earningAppIds = [
        ...authorFees.byApp.map((a) => a.appBlockId),
        ...goods.byApp.map((a) => a.appBlockId),
      ];
      const allNeutral = () =>
        [...new Set(earningAppIds)].map((appBlockId) => ({
          appBlockId,
          transferred: true as const,
        }));
      const apps = myApps
        ? (await getAppDisplayMeta(earningAppIds, {
            currentAppIds: new Set(myApps.map((a) => a.appBlockId)),
          }).catch(logLookupFailure('listing lookup'))) ?? allNeutral()
        : allNeutral();
      return { authorFees, goods, apps };
    }),

  /**
   * Phase 0 author analytics — installs, runs+buzz spent, buzz purchased,
   * and engagement for the caller's OWN app(s), derived entirely from
   * existing App Blocks tables (no new instrumentation). Read-only.
   *
   * Same audience gate as getMyRevenue (appDeveloperProcedure +
   * enforceAppBlocksFlag — dark behind the appBlocks flag). Ownership is
   * enforced inside the service: it resolves the caller's owned app_block
   * ids via AppBlock.app.userId and returns zeroed/empty analytics for a
   * non-owned id, so an author can never read another author's metrics.
   */
  getMyAppAnalytics: appDeveloperProcedure
    // 🔴 AppBlocksSubmit, NOT DevTunnel and NOT UserRead. With no `.meta` this proc
    // implicitly required `TokenScope.Full` (enforceTokenScope defaults to it), so a
    // personal API key worked but the `civitai login` OAuth token — the CLI's DEFAULT
    // auth path — 403'd, which made `civitai app metrics` unusable for most users.
    // Why this bit specifically:
    //   - It is the same bit `GET /api/v1/blocks/submissions` already requires, and
    //     `civitai app metrics <slug>` calls BOTH (submissions to resolve slug →
    //     appBlockId, then this proc). Any other choice would leave one hop of one
    //     command needing a scope the other does not.
    //   - It keeps that route's established rule: the same credential that could
    //     submit can read its own app data, and nothing weaker.
    //   - NOT UserRead: UserRead is inside `Full`, i.e. what every third-party
    //     "log in with Civitai" client asks for. This proc exposes install counts,
    //     Buzz spend, endpoint names and active-user counts, so gating it on UserRead
    //     would hand a developer's app economics to any such client. AppBlocksSubmit
    //     is opt-in and deliberately EXCLUDED from `Full`.
    //   - NOT AppBlocksDevTunnel: that bit means "open an on-site dev tunnel" (its
    //     consent label is literally "Open on-site dev tunnels"). Reusing it would
    //     force analytics readers to grant tunnel-opening, and vice versa.
    // A Full personal API key and a session (the web /apps/revenue panel) still pass —
    // enforceTokenScope skips the check for both (`isSessionOrFullUserKey`).
    //
    // 🔴 That skip needs a scope EXACTLY Full, so the no-regression claim is CONDITIONAL,
    // not universal: a mask that is a strict SUPERSET of Full but lacks bit 25 (e.g.
    // `Full|AppBlocksDevTunnel` = 100663295) passed before and is FORBIDDEN now.
    //
    // The invariant that makes this unreachable is: NO issuable credential holds a
    // superset of Full that omits bit 25. Be precise about what enforces it, because
    // it is NOT one uniform cap:
    //   - Personal API keys: `api-key.schema.ts` caps `tokenScope` at `.max(Full)`.
    //   - OAuth clients via tRPC: `oauth-client.schema.ts` caps `allowedScopes` at
    //     `.max(Full)` on create AND update. Both of these are pinned by a test in
    //     `blocks.router.getMyAppAnalytics.test.ts`.
    //   - OAuth ACCESS TOKENS are NOT bounded by Full at all — the hub decodes the
    //     requested scope against `ALL_SCOPES` on purpose (clamping to Full would drop
    //     a legitimately-requested opt-in bit), so a token's ceiling is its client's
    //     `allowedScopes | UserRead`, not Full.
    //   - The one client exceeding Full (civitai-cli, now 100777985) was written by RAW SQL
    //     MIGRATIONS, which no zod schema governs.
    //   - `appblk-*` clients get `allowedScopes` written directly by
    //     publish-request.service (also bypassing zod). Safe by construction, not by cap:
    //     `deriveOauthBitmaskFromBlockScopes` maps only bits below 25 (`appBlockOauthCeiling`
    //     additionally keeps an operator-granted AppDataRead, bit 32, the client already
    //     holds — never bit 25), and those clients carry `grants: []` so they cannot mint
    //     an account bearer token at all.
    // 100777985 is not a superset of Full: it carries bits 0, 14, 15, 16, 25 and 26 —
    // UserRead, AIServicesRead, AIServicesWrite, BuzzRead, AppBlocksSubmit,
    // AppBlocksDevTunnel — and NONE of 1..13 or 17..24, so it does not contain Full
    // (33554431) and the flip stays unreachable for it. (Bits 14/15/16 were added by
    // `20260806140000_widen_civitai_cli_oauth_client_ai_services_scopes` so the
    // `civitai login` token can run `civitai generate` — issue #3681.)
    // 🔴 That last part NO LONGER rests on inspection alone. The migration surface is
    // now pinned by `src/server/services/oauth/__tests__/oauth-client-scope-grants.test.ts`,
    // which enumerates every migration whose LIVE SQL writes `"OauthClient"."allowedScopes"`
    // off the tree, reconciles the set against a declared table, pins each grant's whole
    // statement verbatim, folds the grants per client — SEEDED FROM THE COLUMN DEFAULT
    // (Full), not from 0 — and fails if any client would hold a STRICT superset of Full.
    // The seed is what makes the claim real: the likely way this gate flips is a migration
    // that ORs one opt-in bit onto a row created with the column default, landing on
    // `Full | <bit>`; folding from 0 read that same migration as granting just `<bit>` and
    // passed clean. Verified by planting exactly that migration and watching the guard go
    // red on `allowedScopes=100663295`.
    // What that guard still cannot see is a grant written OUTSIDE a migration (a hand-run
    // UPDATE against a database), and it cannot prove what any environment's row actually
    // holds — these migrations are manual-apply.
    //
    // Scope provisioning: the civitai-cli client's allowedScopes migration sets bit 25
    // and the login token requests it, so no NEW migration is needed here. Note the
    // repo cannot prove prod state — those migrations are manual-apply and the device
    // flow lives on the auth hub. If bit 25 were somehow absent in prod the failure
    // mode is "this fix does not take effect", never "a working path breaks".
    .meta({ requiredScope: TokenScope.AppBlocksSubmit })
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64).optional(),
        from: isoDatetimeCompat().optional(),
        to: isoDatetimeCompat().optional(),
        /** The panel's loads chart. Omitted by the per-row inline stat, which fans out. */
        withLoadsSeries: z.boolean().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const from = input.from ? new Date(input.from) : undefined;
      const to = input.to ? new Date(input.to) : undefined;
      // Dark-flag fail-closed: while the appBlocks flag is off the middleware
      // marks the ctx → return the zeroed shape WITHOUT running any aggregate.
      // It MUST carry `unavailable` (and the fail-closed `notOwned`) or the
      // all-zero counters are indistinguishable from a real app with no
      // activity, and clients render fabricated zeros as a measurement.
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        return emptyAnalytics(resolveRange({ from, to }), true, 'notEntitled');
      }
      const user = ctx.user as SessionUser;
      return getMyAppAnalytics({
        userId: user.id,
        appBlockId: input.appBlockId,
        from,
        to,
        ...(input.withLoadsSeries ? { withLoadsSeries: true } : {}),
      });
    }),

  /**
   * The Custom events card on the owner analytics panel (`appBlockEvents`, ClickHouse). Its own
   * procedure so the card's team-activity toggle and event selection re-run only these reads. Same
   * scope, flag gate and ownership resolution as `getMyAppAnalytics`, and the same range
   * resolution, so its buckets line up with the panel's charts.
   */
  getMyAppCustomEvents: appDeveloperProcedure
    .meta({ requiredScope: TokenScope.AppBlocksSubmit })
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64),
        from: isoDatetimeCompat().optional(),
        to: isoDatetimeCompat().optional(),
        includeOwner: z.boolean().optional(),
        // Declared-name shape; `__undeclared__` cannot match it.
        event: z.string().regex(BLOCK_ANALYTICS_NAME_RE).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const from = input.from ? new Date(input.from) : undefined;
      const to = input.to ? new Date(input.to) : undefined;
      if ((ctx as { _appBlocksDisabled?: boolean })._appBlocksDisabled) {
        return deniedCustomEvents(resolveRange({ from, to }), 'notEntitled');
      }
      const user = ctx.user as SessionUser;
      return getMyAppCustomEvents({
        userId: user.id,
        appBlockId: input.appBlockId,
        from,
        to,
        includeOwner: input.includeOwner,
        event: input.event,
      });
    }),

  /**
   * The apps the caller can act on (OWNED + apps they hold an ACCEPTED collaborator
   * seat on). Drives the per-app dropdown on /apps/revenue. The per-app lifetime
   * card-purchase share is NOT returned: that share is recorded but never paid out.
   *
   * 🔴 THE APP SET IS THE PORTFOLIO-LEAK SITE, so read this before editing it. It once came
   * from `where: { appOwnerUserId: user.id }` — a USER-WIDE filter. The moment an editor is
   * in scope, the "obvious" widening (pass the OWNER's id) returns the OWNER'S ENTIRE
   * PORTFOLIO, including apps this editor was never invited to.
   *
   * It is now served by `getMyAppRoles`, which resolves the permitted app-id SET first.
   * Never reintroduce an `appOwnerUserId`-only filter on a collaborator-reachable read.
   *
   * `role` is surfaced so the client can distinguish an owned app from a seat (only an
   * owner sees the manage-collaborators / transfer controls).
   */
  getMyApps: appDeveloperProcedure.use(enforceAppBlocksFlag).query(async ({ ctx }) => {
    const user = ctx.user as SessionUser;
    const { getMyAppRoles } = await import(
      '~/server/services/blocks/app-collaborator-earnings.service'
    );
    const myApps = await getMyAppRoles({ userId: user.id });
    if (myApps.length === 0) return [];
    const roleByApp = new Map(myApps.map((e) => [e.appBlockId, e.role] as const));

    const apps = await dbRead.appBlock.findMany({
      // The permitted set, not `app: { userId }` — that would drop every seated app.
      where: { id: { in: myApps.map((e) => e.appBlockId) } },
      select: {
        id: true,
        blockId: true,
        appId: true,
        status: true,
        manifest: true,
        app: { select: { name: true } },
        // The listing's store name, status and icon, for the dashboards' app cards — nested
        // selects on this same `findMany`, so no per-app query.
        appListing: { select: { name: true, status: true, icon: { select: { url: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    });

    type AppRow = {
      id: string;
      blockId: string;
      appId: string;
      status: string;
      manifest: unknown;
      app: { name: string } | null;
      appListing?: { name: string; status: string; icon: { url: string | null } | null } | null;
    };
    return (apps as AppRow[]).map((a) => {
      const display = {
        appBlockId: a.id,
        listingName: a.appListing?.name ?? null,
        listingStatus: a.appListing?.status ?? null,
        appName: a.app?.name ?? null,
        blockId: a.blockId,
        blockStatus: a.status,
      };
      return {
        id: a.id,
        blockId: a.blockId,
        appId: a.appId,
        status: a.status,
        appName: a.app?.name ?? null,
        manifest: a.manifest as Record<string, unknown>,
        role: roleByApp.get(a.id) ?? ('owner' as const),
        displayName: appDisplayName(display),
        liveStatus: appLiveStatus(display),
        iconUrl: listingIconUrl(a.appListing?.icon ?? null),
      };
    });
  }),

  /**
   * Phase 3 (git-push self-service) — return the developer's clone URL +
   * push credential for one of THEIR apps.
   *
   * Owner-gated on OauthClient.userId (the same v1 source of truth as
   * getMyApps). Lazily provisions a scoped, restricted Forgejo identity for
   * the caller the first time they ask (ensureForgejoIdentity), then grants
   * that identity `write` on the app's own civitai-apps/<slug> repo
   * (addCollaborator). A push parks a pending review request and can NEVER
   * deploy without mod approval — the no-trust-on-push gate is unchanged.
   *
   * The repo only exists once the FIRST version has been ZIP-approved (approve
   * pre-creates civitai-apps/<slug>); until then there's nothing to push to, so
   * we return a `notYetAvailable` shape rather than provisioning a credential
   * the dev can't use.
   *
   * `protectedProcedure` (not moderator): an app owner authoring their own app
   * need not be a mod. Access is bounded by the app.userId owner check + the
   * appBlocks flag, and the credential is write-on-their-own-repo-only.
   */
  getMyAppRepo: protectedProcedure
    .use(requireAppBlocksAuthorCredential)
    .use(rejectImpersonation("App repository access can't be granted while impersonating"))
    .use(enforceAppBlocksFlag)
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      if (!ctx.features.appBlocks) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Apps are not available to this account',
        });
      }
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: {
          id: true,
          blockId: true,
          status: true,
          app: { select: { userId: true } },
        },
      });
      if (!block) throw throwNotFoundError('App block not found');
      // Access gate — the OWNER (OauthClient.userId, the v1 source of truth) or an
      // ACCEPTED collaborator. A pending/rejected invitee is refused. FORBIDDEN
      // (authenticated but not permitted) rather than UNAUTHORIZED, to distinguish a
      // logged-in non-owner from an anon caller; mirrors the grantScopes ceiling gate.
      await assertAppEditAccess(block, ctx.user!.id);
      // A banned/suspended account must not be issued (or re-issued) a live push
      // credential. They still can't deploy (the mod gate holds), but we don't
      // hand out a fresh Forgejo token. Full revoke-on-ban is a follow-up.
      if (ctx.user!.bannedAt) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Account is not eligible for git access',
        });
      }
      // A write credential lets the caller file versions, so the caller (owner or collaborator)
      // must have accepted, as on submitVersion.
      const { assertAcceptedAppDeveloperTermsTrpc } = await import(
        '~/server/services/blocks/app-developer-terms.service'
      );
      await assertAcceptedAppDeveloperTermsTrpc(ctx.user!.id);

      const slug = block.blockId;

      // No Forgejo repo exists until the first version is ZIP-approved
      // (approveRequest pre-creates civitai-apps/<slug>). Signal "not yet"
      // instead of provisioning a credential against a missing repo.
      if (block.status !== 'approved') {
        return {
          notYetAvailable: true as const,
          slug,
          firstVersionIsZip: true as const,
          message:
            'Your first version must be submitted as a ZIP and approved before git access is available. After that, git push to this repo to submit updates.',
        };
      }

      const { ensureForgejoIdentity } = await import(
        '~/server/services/blocks/dev-git-access.service'
      );
      const { addCollaborator } = await import('~/server/services/blocks/forgejo.service');

      const { forgejoUsername, token } = await ensureForgejoIdentity(ctx.user!.id);
      // Grants AT LEAST write on this slug's repo — `addCollaborator` reads the
      // current level first and does not lower it, so an existing admin/owner is
      // left untouched. This is NOT "idempotent" in the Forgejo sense the old
      // comment claimed: the underlying PUT is a SET that applies DOWNGRADES
      // too (measured on 15.0.6), which is precisely why the read-before-write
      // lives in the service. That read-then-write is NOT atomic — see the
      // TOCTOU note on `addCollaborator` — so "does not lower it" describes the
      // sequential case, not this proc racing the CLI one.
      // The repo lives under civitai-apps/<slug>.
      await addCollaborator({ slug, username: forgejoUsername, permission: 'write' });

      // Browser-facing host (clone via Cloudflare → oauth2-proxy is bypassed by
      // the embedded basic-auth credential, which Forgejo accepts for git).
      const publicHost = env.FORGEJO_PUBLIC_URL.replace(/^https?:\/\//, '').replace(/\/$/, '');
      const httpUrl = `https://${publicHost}/${FORGEJO_ORG}/${slug}.git`;
      const cloneUrl = `https://${encodeURIComponent(
        forgejoUsername
      )}:${token}@${publicHost}/${FORGEJO_ORG}/${slug}.git`;

      const instructions = [
        `# Clone your app repo (credential is embedded in the URL):`,
        `git clone ${cloneUrl}`,
        `cd ${slug}`,
        ``,
        `# Make changes, then:`,
        `git add -A`,
        `git commit -m "describe your change"`,
        `git push origin main`,
        ``,
        `# A push parks a pending review request. It is NOT deployed until a`,
        `# Civitai moderator approves it.`,
      ].join('\n');

      return {
        notYetAvailable: false as const,
        slug,
        httpUrl,
        cloneUrl,
        forgejoUsername,
        instructions,
        firstVersionIsZip: false as const,
      };
    }),

  /**
   * App management (Phase 1) — return the FULL stored manifest for one of the
   * caller's OWN apps so the web editor can pre-fill the edit form. Owner-gated
   * exactly like getMyAppRepo (OauthClient.userId is the v1 ownership source of
   * truth). Distinct from the public getAppDetail (which returns only the
   * PublicAppDetail allowlist, no scopes/full manifest) — this is the owner's
   * own private read.
   */
  getMyAppManifest: protectedProcedure
    .use(enforceAppBlocksFlag)
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      if (!ctx.features.appBlocks) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Apps are not available to this account',
        });
      }
      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: {
          id: true,
          blockId: true,
          status: true,
          version: true,
          manifest: true,
          app: {
            select: { userId: true, allowedScopes: true, allowedOrigins: true },
          },
        },
      });
      if (!block) throw throwNotFoundError('App block not found');
      // Owner OR accepted collaborator (see `assertAppEditAccess`).
      await assertAppEditAccess(block, ctx.user!.id);
      // 🔴 BAN PARITY. The three sibling owner-scoped procs (getMyAppRepo,
      // updateManifest, getMyForgejoCloneInfo) each carry an explicit `bannedAt`
      // re-check; this read did NOT, which was a real inconsistency surfaced by
      // consolidating these four gates. `protectedProcedure`'s `isAuthed` already
      // refuses a banned session, so this is defence-in-depth exactly like its
      // siblings rather than a new restriction.
      if (ctx.user!.bannedAt) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Account is not eligible to manage apps',
        });
      }
      return {
        appBlockId: block.id,
        slug: block.blockId,
        status: block.status,
        version: block.version,
        manifest: block.manifest as Record<string, unknown>,
        // Surfaced so the client can preview which scopes/origins the edit is
        // bounded by (the SERVER re-derives + enforces these on save — the
        // client copy is advisory only). A JSON number on the tRPC wire.
        allowedScopes: Number(block.app?.allowedScopes ?? 0n),
        allowedOrigins: block.app?.allowedOrigins ?? [],
      };
    }),

  /**
   * App management (Phase 1) — edit an app's manifest from the web UI. On save
   * this does a BACKGROUND commit of the new block.manifest.json to the app's
   * canonical Forgejo repo (civitai-apps/<slug>), which RE-ENTERS the existing
   * no-trust review flow: the commit is recorded as a `pending` publish request
   * and NEVER auto-approves or deploys. A moderator must approve it through the
   * existing /apps/review → approveRequest → build → deploy path.
   *
   * HARD RULES enforced here:
   *   - OWNER-only (OauthClient.userId), authenticated, app must be `approved`
   *     (the canonical repo only exists after the first ZIP approval).
   *   - blockId is IMMUTABLE — the caller cannot rename the slug; we force the
   *     merged manifest's blockId back to the stored slug.
   *   - iframe.src is platform-owned — re-stamped to the canonical subdomain.
   *   - the merged manifest is RE-VALIDATED server-side with
   *     BlockManifestValidator against the app's OauthClient context (scope
   *     subset + allowedOrigins SSRF binding) — the client manifest is NEVER
   *     trusted.
   *   - version must strictly increase (semver) so each edit is a new version.
   *
   * The commit itself fires the git-push webhook too, but we ALSO call
   * recordPendingFromPush explicitly (idempotent at (slug, sha)) so the editor
   * gets a stable publishRequestId back without depending on webhook delivery.
   */
  updateManifest: protectedProcedure
    .use(requireAppBlocksAuthorCredential)
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64),
        // Editable manifest fields. blockId / iframe.src are intentionally
        // ABSENT — blockId is immutable (forced server-side) and iframe.src is
        // platform-owned (stamped server-side). Everything is optional so the
        // client can send a sparse patch; we deep-merge onto the stored manifest.
        patch: z
          .object({
            name: z.string().min(1).max(200).optional(),
            // New version — REQUIRED so every manifest edit is a distinct
            // version (mirrors a ZIP submitVersion). Must strictly exceed the
            // stored version (checked below).
            version: z.string().min(1).max(64),
            contentRating: z.string().min(1).max(8).optional(),
            renderMode: z.string().min(1).max(16).optional(),
            trustTier: z.string().min(1).max(16).optional(),
            description: z.string().max(5000).optional(),
            // One-line store pitch + marketplace category. Both are
            // MANIFEST-GOVERNED for an onsite listing (there is no other author
            // surface — the /apps/[appBlockId]/edit Listing tab is media-only),
            // so the editor writes them here and they flow to the store listing
            // on approve. The BlockManifestValidator re-checks both below
            // (tagline ≤140 trimmed, repository host-allowlisted + repo-root,
            // category ∈ MARKETPLACE_CATEGORIES); these
            // bounds are just coarse request-size guards. `.nullable()` so the
            // client can explicitly CLEAR a previously-set value (an `undefined`
            // may be dropped in transit, and the server merge is
            // `{...stored, ...patch}` — so a dropped key would retain the old
            // value; see the same reasoning for scopeJustifications).
            tagline: z.string().max(500).nullable().optional(),
            // Public source-repository link — same manifest-governed / nullable-clear
            // contract as `tagline`. The BlockManifestValidator re-checks the real rule
            // (https, host allowlist, `/<owner>/<repo>` root, ≤200 chars) below; this
            // bound is only a coarse request-size guard.
            repository: z.string().max(2048).nullable().optional(),
            category: z.string().max(64).nullable().optional(),
            scopes: z.array(z.string().min(1).max(128)).max(64).optional(),
            // Optional per-scope justification map (scope-id → rationale). The
            // BlockManifestValidator re-checks it below (keys must be declared
            // scopes, values non-empty ≤500 chars) — this bound is just a coarse
            // request-size guard.
            scopeJustifications: z
              .record(z.string().min(1).max(128), z.string().max(500))
              .optional(),
            publicSettingsKeys: z.array(z.string().min(1).max(64)).max(32).optional(),
            targets: z
              .array(z.object({ slotId: z.string().min(1).max(64) }).passthrough())
              .max(16)
              .optional(),
            page: z
              .object({
                path: z.string().min(1).max(256),
                title: z.string().min(1).max(128),
                icon: z.string().max(128).optional(),
                buzzBudgetPerGen: z.number().int().positive().optional(),
              })
              .passthrough()
              .nullable()
              .optional(),
            // Editable iframe sub-fields (NOT src — that's platform-owned).
            iframe: z
              .object({
                minHeight: z.number().optional(),
                maxHeight: z.number().nullable().optional(),
                resizable: z.boolean().optional(),
                sandbox: z.string().max(256).optional(),
              })
              .partial()
              .optional(),
          })
          .strict(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (!ctx.features.appBlocks) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Apps are not available to this account',
        });
      }
      assertNotImpersonating(ctx, APP_SETTINGS_REFUSED);

      const block = await dbRead.appBlock.findUnique({
        where: { id: input.appBlockId },
        select: {
          id: true,
          blockId: true,
          status: true,
          version: true,
          // trustTier is SERVER-OWNED (moderator-controlled, NOT
          // publisher-declared) — loaded so we can re-stamp it onto the merged
          // manifest before validation (see below), mirroring
          // submitVersion/approveRequest.
          trustTier: true,
          manifest: true,
          app: { select: { userId: true, allowedScopes: true, allowedOrigins: true } },
        },
      });
      if (!block) throw throwNotFoundError('App block not found');
      // Access gate — owner OR accepted collaborator. Shipping a new version is an
      // explicit editor capability; the no-trust review gate downstream is unchanged
      // (the commit still parks a `pending` request a moderator must approve).
      await assertAppEditAccess(block, ctx.user!.id);
      // A banned/suspended account must not be able to mutate a live app.
      if (ctx.user!.bannedAt) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Account is not eligible to edit apps',
        });
      }
      // The owner too: the commit below files its review request in the owner's name, which
      // refuses after the commit has landed if the owner has not accepted.
      const { assertAcceptedAppDeveloperTermsTrpc, assertOwnerAcceptedAppDeveloperTerms } =
        await import('~/server/services/blocks/app-developer-terms.service');
      await assertAcceptedAppDeveloperTermsTrpc(ctx.user!.id);
      if (block.app.userId !== ctx.user!.id)
        await assertOwnerAcceptedAppDeveloperTerms(block.app.userId);
      // The canonical Forgejo repo only exists once the first version is
      // ZIP-approved (approveRequest pre-creates civitai-apps/<slug>); until
      // then there's nothing to commit to.
      if (block.status !== 'approved') {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'Your first version must be submitted as a ZIP and approved before you can edit the manifest from the web.',
        });
      }

      const slug = block.blockId;
      const { patch } = input;

      // Merge the patch onto the STORED manifest (the source of truth) — never
      // trust a client-supplied full manifest. Deep-merge `iframe` so the
      // editable sub-fields override but the platform-owned `src` survives the
      // merge (it's then re-stamped below regardless).
      const stored = (block.manifest ?? {}) as Record<string, unknown>;
      const storedIframe =
        stored.iframe && typeof stored.iframe === 'object' && !Array.isArray(stored.iframe)
          ? (stored.iframe as Record<string, unknown>)
          : {};
      const merged: Record<string, unknown> = {
        ...stored,
        ...patch,
        // blockId is IMMUTABLE — force back to the stored slug regardless of
        // anything the client sent (the input schema doesn't even accept it, but
        // belt-and-suspenders against a future schema widening).
        blockId: slug,
        iframe: { ...storedIframe, ...(patch.iframe ?? {}) },
      };

      // Explicit CLEAR for the nullable optional fields. The client sends `null`
      // to REMOVE a previously-set `tagline`/`category`; a plain `undefined` may
      // be dropped in transit, and the `{...stored, ...patch}` merge above would
      // then retain the stored value. Both fields are OPTIONAL in the manifest,
      // and the validator rejects a non-string/blank value, so "cleared" must
      // mean the KEY IS ABSENT — not `null`.
      for (const key of ['tagline', 'repository', 'category'] as const) {
        if (patch[key] === null) delete merged[key];
      }

      // version must STRICTLY increase so each edit is a new, ordered version
      // (mirrors a ZIP submitVersion). Reject equal/lower to keep the version
      // monotonic and avoid a no-op review churn.
      const { SEMVER_REGEX } = await import('~/server/schema/blocks/publish-request.schema');
      const newVersion = patch.version;
      if (!SEMVER_REGEX.test(newVersion)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `version "${newVersion}" must be semver (e.g. 1.2.3)`,
        });
      }
      if (compareSemver(newVersion, block.version) <= 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `version must be greater than the current version (${block.version})`,
        });
      }
      merged.version = newVersion;

      // iframe.src is PLATFORM-OWNED — stamp the canonical per-app subdomain
      // root so the validator's origin-binding + the webhook's exact-match gate
      // both pass, exactly as submit/approve/git-push do.
      const { stampCanonicalIframeSrc } = await import(
        '~/server/services/blocks/manifest-normalize'
      );
      stampCanonicalIframeSrc(merged, slug, env.APPS_DOMAIN);

      // trustTier is SERVER-OWNED (moderator-controlled, NOT publisher-declared)
      // — force it back to the tier already on the app's row regardless of what
      // the client patched. Raising the tier is a deliberate out-of-band
      // moderator/DB action, never a manifest field. This makes the validator
      // below (which reads `manifest.trustTier` to gate the iframe sandbox
      // allowlist) run against the tier we'll actually persist, exactly as
      // submitVersion/approveRequest do — closing the gap where a client could
      // self-declare `internal` to pass a sandbox/scope combo their real tier
      // forbids.
      merged.trustTier = block.trustTier ?? 'unverified';

      // RE-VALIDATE server-side against the app's OauthClient context. This is
      // the security boundary: scope-subset + allowedOrigins SSRF binding are
      // enforced here, never trusting the client. (The git-push webhook will
      // also re-validate the committed manifest — defense in depth.)
      const { BlockManifestValidator } = await import(
        '~/server/services/block-manifest-validator.service'
      );
      const appContext = {
        allowedScopes: block.app?.allowedScopes ?? 0n,
        allowedOrigins: (block.app?.allowedOrigins ?? []).map((o: string) => o.toLowerCase()),
      };
      // `strictIssueTrackerLink: false`: this edits an EXISTING manifest, which may carry a `bugs`
      // stored before that key became a string-only rule. It must stay editable; a
      // non-conforming `bugs` is a warning and publishes no link (strict only on a new submission).
      const validation = await BlockManifestValidator.validateSubmission(merged, appContext, {
        strictIssueTrackerLink: false,
      });
      if (!validation.valid) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Invalid manifest: ${validation.errors.join('; ')}`,
        });
      }

      // Background commit of the new manifest to the CANONICAL repo. We use the
      // admin-token commitFiles (same call approveRequest uses) — Forgejo fires
      // the push webhook regardless of which token committed, so this naturally
      // re-enters the no-trust review path. replaceAllFiles is FALSE: we only
      // touch block.manifest.json, leaving the app's source untouched.
      // Each edit is a new pending review (and possibly a review build): bound them per user.
      const { takePushReviewSlot } = await import('~/server/services/blocks/submit-rate-limit');
      const slot = await takePushReviewSlot(`user:${ctx.user!.id}`, ctx.user!);
      if (!slot.ok) {
        throwAppRateLimited(
          'apps.push-review',
          slot.retryAfterSeconds,
          `Too many manifest edits — try again in ${Math.max(
            Math.ceil(slot.retryAfterSeconds / 60),
            1
          )} min`
        );
      }
      const { commitFiles } = await import('~/server/services/blocks/forgejo.service');
      const manifestJson = Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8');
      const { sha } = await commitFiles({
        org: FORGEJO_ORG,
        slug,
        files: [{ path: 'block.manifest.json', content: manifestJson }],
        message: `Manifest update: ${slug} v${newVersion}`,
      });

      // Deterministically record the pending review (idempotent at (slug, sha)
      // with the webhook the commit also fires). This is what makes the edit
      // enter the SAME no-trust pending-review gate a direct git push does.
      const { recordPendingFromPush } = await import(
        '~/server/services/blocks/publish-request.service'
      );
      const { AppDeveloperTermsNotAcceptedError } = await import(
        '~/shared/constants/app-developer-terms.constants'
      );
      const { publishRequestId, advisories } = await recordPendingFromPush({
        slug,
        sha,
        appBlockId: block.id,
        manifest: merged,
        version: newVersion,
      }).catch((err) => {
        if (err instanceof AppDeveloperTermsNotAcceptedError)
          throw new TRPCError({ code: 'FORBIDDEN', message: err.message, cause: err });
        throw err;
      });

      return {
        publishRequestId,
        slug,
        version: newVersion,
        sha,
        status: 'pending' as const,
        // Never refuses: e.g. the commit lacks a staff platform update (recorded for the moderator).
        advisories: advisories ?? [],
      };
    }),

  /**
   * App management (Phase 2) — return the caller's per-user Forgejo clone info
   * for an app they may EDIT, for the read-only `civitai app pull` CLI command.
   * Access-gated identically to getMyAppRepo — which, since App Listing Collaborators,
   * means OWNER **or** ACCEPTED collaborator (`assertAppEditAccess`), not owner-only.
   * Lazily provisions the scoped, restricted per-user Forgejo identity
   * (ensureForgejoIdentity) and grants it read on the app's own civitai-apps/<slug> repo.
   *
   * Close to getMyAppRepo but no longer identical to it — three differences, and the
   * first is easy to miss now that only one of them carries a scope annotation:
   *   - TOKEN SCOPE: this proc is `.meta({ requiredScope: AppBlocksSubmit })` (below),
   *     because the CLI drives it. getMyAppRepo is deliberately NOT annotated — it is
   *     web-only (AuthorViaGit / git-access.ts), so it is session-authed and takes
   *     skips enforceTokenScope's check regardless.
   *   - INTENT: pull/sync here vs push instructions there.
   *   - COLLABORATOR PERMISSION: `read` here vs `write` there (see the note at the
   *     addCollaborator call below).
   * Access gating for the BUILD repo IS identical (assertAppEditAccess + bannedAt + `approved`).
   * It returns the raw { forgejoUsername, token, cloneUrl } the CLI assembles its git command
   * from; the token is embedded in the returned cloneUrl exactly as getMyAppRepo does.
   *
   * SOURCE REPOS: when the app has a `civitai-apps-src/<slug>` repo the caller may use
   * (`resolveSourceRepoAccess`), it also grants `write` there and returns `sourceHttpUrl`, which a
   * current CLI clones instead of the build repo. That works BEFORE any approval and before any
   * block exists (a fork, an App Assistant app): then `httpUrl` and `cloneUrl` name the source
   * repo and `buildHttpUrl` is null. bannedAt and the developer terms are checked on that path
   * too, before anything is provisioned.
   */
  getMyForgejoCloneInfo: protectedProcedure
    .use(requireAppBlocksAuthorCredential)
    .use(rejectImpersonation("App repository access can't be granted while impersonating"))
    // Same SCOPE gate and same bit as getMyAppAnalytics above — but note the base
    // procedures differ: that one is `appDeveloperProcedure` (author cohort), this one is
    // `protectedProcedure` plus an inline appBlocks-feature check below, so its audience
    // is any Apps-enabled logged-in owner. Relevant to the "who can trigger the mint"
    // reasoning further down. Un-annotated meant an implicit
    // `TokenScope.Full`, so `civitai app pull` 403'd the OAuth login token — and the CLI
    // reports that failure as "not permitted (are you the app owner, and is Apps enabled
    // for your account?)", which sends the developer looking for an ownership problem
    // they do not have. A Full personal API key is unaffected (enforceTokenScope
    // skips the check for it).
    //
    // 🔴 But NOT the same STAKE, so the bit choice is argued separately here rather than
    // inherited. Analytics is a pure read; this proc MINTS A CREDENTIAL — it lazily
    // provisions a per-user Forgejo identity whose token carries `write:repository`
    // (dev-git-access.service) and returns it embedded in `cloneUrl`. So annotating
    // widens who can trigger that mint from {session, Full personal key} to also
    // include the civitai-cli OAuth login token.
    //
    // Accepted, deliberately: AppBlocksSubmit is opt-in, excluded from `Full`, and
    // carried only by the first-party civitai-cli client; the caller must still hold EDIT
    // ACCESS to the app — owner OR an ACCEPTED collaborator seat, per assertAppEditAccess
    // (a pending or rejected invitee is refused, and there is no moderator bypass) — must
    // not be banned, and the app must be `approved`; the collaborator grant is
    // `read` on that one repo; and this is already the established meaning of the bit
    // for CLI-facing procs, several of which are outright mutations (see
    // `listingMediaCliScope` in app-listings.router.ts). A dedicated bit would be
    // stricter but would recreate the "one command needs two different scopes" problem
    // the analytics note above argues against.
    //
    // 🟡 The consent string for this bit (`tokenScopeLabels`, in @civitai/auth) covers this as
    // "pull source". It is product copy: change it deliberately, with whatever the bit gates.
    //
    // If an `AppBlocksRead` bit is ever introduced, THIS proc must not move to it — it is
    // not a read. getMyAppAnalytics could, but only TOGETHER WITH the REST route
    // `GET /api/v1/blocks/submissions`: `civitai app metrics` calls both hops, so moving
    // one alone recreates the very "two scopes for one command" problem the note on that
    // proc argues against.
    .meta({ requiredScope: TokenScope.AppBlocksSubmit })
    .use(enforceAppBlocksFlag)
    // Accept EITHER the appBlockId (ab_…) OR the slug (blockId / repo name) — the
    // CLI `civitai app pull --app <slug|appBlockId>` lets a developer pass the
    // human-friendly slug, which is the repo name they think in.
    .input(
      z
        .object({
          appBlockId: z.string().min(1).max(64).optional(),
          slug: z.string().min(1).max(64).optional(),
        })
        .refine((v) => !!v.appBlockId || !!v.slug, {
          message: 'one of appBlockId or slug is required',
        })
    )
    .query(async ({ ctx, input }) => {
      if (!ctx.features.appBlocks) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Apps are not available to this account',
        });
      }
      const block = input.appBlockId
        ? await dbRead.appBlock.findUnique({
            where: { id: input.appBlockId },
            select: { id: true, blockId: true, status: true, app: { select: { userId: true } } },
          })
        : await dbRead.appBlock.findFirst({
            where: { blockId: input.slug },
            select: { id: true, blockId: true, status: true, app: { select: { userId: true } } },
          });
      const userId = ctx.user!.id;
      // A credential is never issued to a banned account, and a write credential only to one
      // that accepted the developer terms — whichever repo it is for.
      const assertEligible = async () => {
        if (ctx.user!.bannedAt) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Account is not eligible for git access',
          });
        }
        // Gated like getMyAppRepo although it grants only `read` on the build repo: the token it
        // returns is the same push token, and an accepted collaborator already holds `write`.
        const { assertAcceptedAppDeveloperTermsTrpc } = await import(
          '~/server/services/blocks/app-developer-terms.service'
        );
        await assertAcceptedAppDeveloperTermsTrpc(userId);
      };
      const publicHost = env.FORGEJO_PUBLIC_URL.replace(/^https?:\/\//, '').replace(/\/$/, '');
      const tokenedUrl = (forgejoUsername: string, token: string, httpUrl: string) =>
        httpUrl.replace(/^https:\/\//, `https://${encodeURIComponent(forgejoUsername)}:${token}@`);

      // SOURCE REPOS (`civitai-apps-src/<slug>`): a fork or an App Assistant app has one from its
      // first day, before any approval, so `app pull` and `git push` work for it then. Access is
      // `resolveSourceRepoAccess`: the bound block's owner and accepted collaborators, or before a
      // block exists the repo's own owner. Nothing pushed there builds or files a request.
      const sourceFor = async (slug: string) => {
        const { resolveSourceRepoAccess, grantSourceRepoForPull } = await import(
          '~/server/services/blocks/app-source-repo.service'
        );
        // Checked before an identity is provisioned, so a slug that is not the caller's never
        // mints anything.
        const access = await resolveSourceRepoAccess({ slug, userId });
        if (!access.ok) return null;
        const { ensureForgejoIdentity } = await import(
          '~/server/services/blocks/dev-git-access.service'
        );
        const identity = await ensureForgejoIdentity(userId);
        const granted = await grantSourceRepoForPull({
          slug,
          userId,
          forgejoUsername: identity.forgejoUsername,
        });
        return granted ? { ...identity, ...granted } : null;
      };
      const sourceOnly = (
        slug: string,
        source: { forgejoUsername: string; token: string; sourceHttpUrl: string }
      ) => ({
        notYetAvailable: false as const,
        slug,
        forgejoUsername: source.forgejoUsername,
        token: source.token,
        // An older CLI reads only `httpUrl` / `cloneUrl`: for an app with no build repo yet they
        // name the source repo, which is the developer's to push to.
        httpUrl: source.sourceHttpUrl,
        cloneUrl: tokenedUrl(source.forgejoUsername, source.token, source.sourceHttpUrl),
        sourceHttpUrl: source.sourceHttpUrl,
        buildHttpUrl: null,
      });

      if (!block) {
        // No block yet: the only repo there can be is a source repo the caller may use.
        const slug = input.slug;
        if (!slug) throw throwNotFoundError('App block not found');
        // Not the caller's (or no such repo): the missing-block answer, before any other gate.
        const { resolveSourceRepoAccess } = await import(
          '~/server/services/blocks/app-source-repo.service'
        );
        if (!(await resolveSourceRepoAccess({ slug, userId })).ok)
          throw throwNotFoundError('App block not found');
        await assertEligible();
        const source = await sourceFor(slug);
        // The same answer as a missing block: a slug is not an oracle for someone else's repo.
        if (!source) throw throwNotFoundError('App block not found');
        return sourceOnly(slug, source);
      }
      // Owner OR accepted collaborator (see `assertAppEditAccess`).
      await assertAppEditAccess(block, userId);
      await assertEligible();
      const slug = block.blockId;
      if (block.status !== 'approved') {
        const source = await sourceFor(slug);
        if (source) return sourceOnly(slug, source);
        return {
          notYetAvailable: true as const,
          slug,
          message:
            'Your first version must be submitted as a ZIP and approved before git access is available.',
        };
      }

      const { ensureForgejoIdentity } = await import(
        '~/server/services/blocks/dev-git-access.service'
      );
      const { addCollaborator } = await import('~/server/services/blocks/forgejo.service');
      const { forgejoUsername, token } = await ensureForgejoIdentity(userId);
      // Read is enough to pull/sync, so `read` is what this asks for. It is a
      // grant-AT-LEAST, not a set: `addCollaborator` reads the current level and
      // skips the PUT when it is already higher, so an author who got `write`
      // from getMyAppRepo's push flow keeps it. That is load-bearing rather than
      // defensive — the raw PUT this replaced answered 204 for a DOWNGRADE just
      // as it does for a grant (measured on Forgejo 15.0.6), so `civitai app
      // pull` silently stripped push access from the author's own repo and no
      // status code distinguished it from success. Measured with the
      // `write:repository` PAT this flow mints: at `read` a clone succeeds but a
      // push is rejected, so the downgrade genuinely broke authors' pushes.
      // The old comment called that "idempotent"; the API has no such property.
      // The read-then-write is not atomic, so a call racing getMyAppRepo can
      // still land on `read` — see the TOCTOU note on `addCollaborator`.
      await addCollaborator({ slug, username: forgejoUsername, permission: 'read' });
      const source = await sourceFor(slug);

      const httpUrl = `https://${publicHost}/${FORGEJO_ORG}/${slug}.git`;
      const cloneUrl = tokenedUrl(forgejoUsername, token, httpUrl);

      return {
        notYetAvailable: false as const,
        slug,
        forgejoUsername,
        token,
        httpUrl,
        cloneUrl,
        // Set when the app also has a source repo: a current CLI clones that one instead.
        sourceHttpUrl: source?.sourceHttpUrl ?? null,
        buildHttpUrl: httpUrl,
      };
    }),

  /**
   * The GitHub repository linked for submits from GitHub Actions with a personal API key, and the
   * repository a refused run proposed (`actions-repository-link.service.ts`). The app's OWNER only,
   * and a browser session only (`blockApiKeys`): the link decides where a copied personal key can
   * submit from, so no key or token may read or set it.
   */
  getActionsRepositoryLink: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(enforceAppBlocksFlag)
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .query(async ({ ctx, input }) => {
      const { getActionsRepositoryLinkState } = await import(
        '~/server/services/blocks/actions-repository-link.service'
      );
      return getActionsRepositoryLinkState(input.appBlockId, ctx.user.id);
    }),

  /** Link the repository the pending proposal names (its id is the one the owner was shown). */
  confirmActionsRepositoryLink: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(rejectImpersonation("A repository can't be linked while impersonating"))
    .use(enforceAppBlocksFlag)
    .input(
      z.object({
        appBlockId: z.string().min(1).max(64),
        repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { confirmActionsRepositoryLink } = await import(
        '~/server/services/blocks/actions-repository-link.service'
      );
      return confirmActionsRepositoryLink(input.appBlockId, ctx.user.id, input.repositoryId);
    }),

  /** Remove the link: a personal API key can then no longer submit the app from GitHub Actions. */
  unlinkActionsRepository: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(rejectImpersonation("A repository can't be unlinked while impersonating"))
    .use(enforceAppBlocksFlag)
    .input(z.object({ appBlockId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const { unlinkActionsRepository } = await import(
        '~/server/services/blocks/actions-repository-link.service'
      );
      await unlinkActionsRepository(input.appBlockId, ctx.user.id);
      return { ok: true as const };
    }),
});

/**
 * Compare two semver strings (x.y.z[-pre]). Returns -1 / 0 / 1 for a<b / a==b /
 * a>b. Pre-release handling is intentionally simple: any prerelease is ordered
 * BELOW its release (1.2.3-rc < 1.2.3) and two prereleases compare lexically —
 * enough to enforce "the new version must strictly increase" for the manifest
 * editor (the canonical SEMVER_REGEX already validated the shape).
 */
function compareSemver(a: string, b: string): number {
  const split = (v: string): { nums: number[]; pre: string | null } => {
    const [core, pre = null] = v.split('-', 2);
    const nums = core.split('.').map((n) => parseInt(n, 10) || 0);
    while (nums.length < 3) nums.push(0);
    return { nums, pre };
  };
  const A = split(a);
  const B = split(b);
  for (let i = 0; i < 3; i++) {
    if (A.nums[i] !== B.nums[i]) return A.nums[i] < B.nums[i] ? -1 : 1;
  }
  // Cores equal — a release outranks any prerelease of the same core.
  if (A.pre === null && B.pre === null) return 0;
  if (A.pre === null) return 1; // a is the release, b is a prerelease
  if (B.pre === null) return -1;
  return A.pre < B.pre ? -1 : A.pre > B.pre ? 1 : 0;
}

// Block-initiated workflows spend at PARITY with the on-site generator
// (`getAllowedAccountTypes` / `resolveGenerationCurrencies`): the currencies
// are derived PER REQUEST from the block token's AUTHORITATIVE maturity ceiling
// (`resolveBlockMaturity(claims).isGreen`), NOT hardcoded. SFW (green/blue)
// blocks spend ['blue','green']; mature (.red) blocks spend ['blue','yellow'] —
// blue-first, drained in array order, identical to on-site. See
// `getBlockAllowedAccountTypes`. The maturity that picks the currency is the
// SAME ceiling that drives the output clamp, so currency and clamp can never
// disagree. The per-gen Buzz BUDGET plumbing (`ai:write:budgeted` +
// `buzzBudget`) is currency-AGNOSTIC and unchanged — the cap bounds total Buzz
// regardless of which account type pays.
//
// PAYOUT-SAFETY: widening the SPENDABLE currencies here is decoupled from
// payout eligibility. Free (blue) Buzz is excluded by `isPayoutEligibleBuzz`
// when the realized debit is narrowed to its PAID portion, BEFORE that becomes a
// spend row's money basis; green and yellow are PAID and payout-eligible. So
// this widening can NEVER make free Buzz payable. (Corrected: this used to name
// "the payout rail (#2605)" as the enforcement point. #2605 reads the PURCHASE
// table only and never reads a spend row, and the spend bounty is removed — the
// exclusion happens at the WRITE boundary here, not at a payout boundary.)
// See buzz-helpers.ts.
function resolveBlockCurrencies(isGreen: boolean) {
  return BuzzTypes.toOrchestratorType(getBlockAllowedAccountTypes(isGreen));
}

/** The orchestrator `currencies` list a block workflow is quoted and submitted with. */
type BlockCurrencies = ReturnType<typeof resolveBlockCurrencies>;

// PREFERRED-FIRST + DOMAIN-CLAMPED currency selection for a viewer-picked
// account (money page blocks). The domain-allowed set is derived from the
// token's AUTHORITATIVE maturity ceiling (`getBlockAllowedAccountTypes`) — the
// maturity policy gate — and is NEVER widened here.
//
//   - accountType absent          → return the allowed set unchanged (Auto).
//     Byte-identical to `resolveBlockCurrencies(isGreen)`, so the no-pick path
//     preserves today's behavior exactly.
//   - accountType NOT in the set  → REJECT (BAD_REQUEST). A SFW block can't
//     spend yellow, a mature block can't spend green. We never silently spend a
//     different account than requested, and never add a disallowed account.
//   - accountType in the set      → move it to the FRONT, keeping the remaining
//     allowed currencies as FALLBACK. The orchestrator drains in array order,
//     so the picked account pays first but a generation still succeeds when the
//     preferred account alone can't cover it (total across the allowed accounts
//     is enough) — preferred-first, then fall back.
function resolveBlockCurrenciesForAccount(
  isGreen: boolean,
  accountType: BuzzSpendType | undefined
): ReturnType<typeof resolveBlockCurrencies> {
  const { ordered, disallowed } = orderBlockCurrencyTypes(isGreen, accountType);
  if (disallowed) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `buzz account '${accountType}' is not spendable for this app's content rating`,
    });
  }
  return BuzzTypes.toOrchestratorType(ordered);
}

/**
 * Fetch the user fields `parseGenerateImageInput` actually consumes
 * (id, isModerator). Cast to SessionUser at the boundary — the orchestrator
 * helpers don't reach for NextAuth-only fields.
 *
 * `tier` is intentionally absent: it's not a User column, it's stamped on
 * SessionUser at session-creation time from the highest active subscription
 * (see types/next-auth.d.ts). Without that machinery, the safest policy for
 * block-initiated calls is to fall through to the free-tier limits via the
 * `user?.tier ?? 'free'` default downstream consumers already apply. A
 * higher-tier user gets free-tier limits when generating through a block —
 * acceptable for v1; revisit if blocks need parity with web generation.
 */
async function getBlockSessionUser(userId: number): Promise<SessionUser> {
  const row = await getUserById({
    id: userId,
    select: { id: true, isModerator: true, email: true, username: true },
  });
  if (!row) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'user not found' });
  // `tier` is session-derived, not a User column, so the select above cannot carry it and the cast
  // below would leave it undefined — reading every paying member as free once anything gates on it.
  //
  // Skipped for moderators: they outrank every tier on the gates that read this, and the Private
  // belt's exemption is asserted by the subscription NOT being queried.
  const tier = row.isModerator ? undefined : (await getHighestTierSubscription(userId))?.tier;
  return { ...row, tier: tier ?? 'free' } as unknown as SessionUser;
}

/**
 * The global generation kill switch for an App Blocks submit: the same decision onsite generation
 * applies (`generationStatusRefusal`), so a moderator's "disabled" or "members only" also stops a
 * generator reached through an app. The subject is looked up only when the switch is not
 * `enabled`, so the normal path costs the one sysRedis read and no database read. An anonymous
 * subject is refused while the switch is on (it is no moderator and holds no tier).
 * A switch that cannot be read (sysRedis down, never read in this process) is refused for every
 * subject, moderators included, as `buildGenerationContext` refuses it onsite: the moderator bypass
 * applies to an operator's decision, not to a state nobody knows.
 */
async function assertBlockGenerationAllowed(subjectId: number | null): Promise<void> {
  const generation = await import('~/server/services/generation/generation.service');
  const { status, known } = await generation.getGenerationStatusState();
  if (!known) throw generation.generationConfigUnavailableError();
  if (status.mode === 'enabled') return;
  const user = subjectId == null ? null : await getBlockSessionUser(subjectId);
  assertGenerationStatusAllows(status, { isModerator: !!user?.isModerator, tier: user?.tier });
}

/**
 * How many cells of one `estimateWorkflowBatch` call are priced at a time. Each
 * cell is an orchestrator `whatif` plus its reads, so this is the most upstream
 * requests one call holds open at once.
 */
const BLOCK_ESTIMATE_BATCH_CONCURRENCY = 4;

/**
 * The total time one `estimateWorkflowBatch` call may spend pricing cells. When it
 * runs out the call replies with the cells that finished, and every other cell is
 * a failure snapshot carrying `BLOCK_ESTIMATE_BATCH_TIMEOUT_ERROR`.
 *
 * WHY A CALL BUDGET AT ALL. One cell's orchestrator `whatif` is bounded per attempt
 * (`WHATIF_SUBMIT_ATTEMPT_TIMEOUT_MS`, 8 s, in `services/orchestrator/workflows.ts`)
 * and retried up to 3 attempts with 0.5 s + 1.5 s of backoff, so a single cell can
 * take ~26 s. Cells run `BLOCK_ESTIMATE_BATCH_CONCURRENCY` (4) at a time, so a
 * 16-cell call is 4 waves: ~104 s worst case without a budget. That is past the
 * SDK's default request timeout (120 s for this request, minus the round trip),
 * so one slow upstream would fail the whole grid client-side while this process
 * kept working for a reply nobody reads.
 *
 * WHY 30 s. It is at least one cell's worst case (~26 s), so a cell that starts at
 * once still ends on its own terms — priced, or failed with its own error — and
 * the budget only cuts what an unhealthy upstream has queued behind it. And it is
 * a quarter of the SDK's 120 s default, so the reply arrives long before a client
 * using the default gives up, well within typical request timeouts.
 */
const BLOCK_ESTIMATE_BATCH_BUDGET_MS = 30_000;

/**
 * The error a cell carries when the call's budget ran out before it was priced —
 * whether it was in flight or never started. A stable string: apps may match it to
 * tell "not priced in time, retry later" apart from a refusal.
 */
const BLOCK_ESTIMATE_BATCH_TIMEOUT_ERROR = 'estimate timed out';

/**
 * A failed cell, in the shape a host builds for a failed single estimate
 * (`failureSnapshot` in `components/AppBlocks/failureSnapshot.ts`). Every way a
 * cell fails — a throw, or the call's budget running out — goes through this.
 */
function failedEstimateCell(error: string): BlockWorkflowSnapshot {
  return { workflowId: 'failed', status: 'failed', error };
}

/**
 * The text a block is shown for a cell whose estimate threw — the same string a
 * host would have read off the single `estimateWorkflow` call's error.
 *
 * A single estimate's throw crosses tRPC before the host sees it: an unrecognised
 * throw is wrapped by `getTRPCErrorFromUnknown`, and `errorFormatter` replaces a
 * server fault's message with a generic one carrying a reference. A cell's throw
 * never leaves this process, so both steps are applied here instead. Without the
 * second, an internal error message would reach a third-party block through a
 * batch that a single estimate would have withheld.
 */
function estimateBatchCellErrorMessage(err: unknown): string {
  const trpcError = getTRPCErrorFromUnknown(err);
  const safe = getClientSafeError(trpcError);
  if (safe) {
    logToAxiom({
      name: 'block-estimate-batch-cell-fault',
      type: 'error',
      errorRef: safe.errorRef,
      code: trpcError.code,
      message: trpcError.message,
      stack: trpcError.cause instanceof Error ? trpcError.cause.stack : trpcError.stack,
    });
    return safe.message;
  }
  return trpcError.message;
}

/**
 * One cell of `estimateWorkflowBatch`: parse the body with the single estimate's
 * own schema, price it with the single estimate's own function, and turn a throw
 * into the failure-shape snapshot a host builds for a failed single estimate
 * (`failureSnapshot` in `components/AppBlocks/failureSnapshot.ts` — the shapes are
 * pinned equal in `blocks.router.workflow.test.ts`).
 *
 * It never throws: a cell's failure is that cell's result.
 */
async function estimateBatchCell(
  ctx: Context,
  claims: BlockClaims,
  rawBody: unknown
): Promise<BlockWorkflowSnapshot> {
  try {
    const parsed = blockWorkflowBodySchema.safeParse(rawBody);
    // The same error tRPC raises when `estimateWorkflow`'s `.input()` rejects a body.
    if (!parsed.success) throw new TRPCError({ code: 'BAD_REQUEST', cause: parsed.error });
    if (parsed.data.kind === 'training') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'a training estimate cannot be part of a batch — estimate it on its own',
      });
    }
    const { snapshot } = await estimateBlockWorkflowCell(ctx, claims, { body: parsed.data });
    return snapshot;
  } catch (err) {
    return failedEstimateCell(estimateBatchCellErrorMessage(err));
  }
}

/**
 * ONE ESTIMATE — the per-cell half of `estimateWorkflow`, and the ONLY thing
 * `estimateWorkflowBatch` runs per cell.
 *
 * It is everything the single estimate does after its token, scope and rate-limit
 * preamble: the `kind` dispatch, the page-vs-model body restrictions, the viewer
 * and flag gates, the entitlement and maturity gates, the orchestrator `whatif`
 * and the author-fee disclosure. It was the tail of the `estimateWorkflow`
 * resolver, moved here unchanged so a batch can call it; nothing in it was
 * rewritten.
 *
 * 🔴 THE THIRD PARAMETER IS NAMED `input` AND SHAPED `{ body }` ON PURPOSE. The
 * moved code reads `input.body` throughout, and the author-fee ledger
 * (`no-divergent-author-fee-base.test.ts`) pins the fee key's derivation by that
 * spelling. Keeping the name keeps the move a move.
 *
 * 🔴 IT QUOTES, IT NEVER SUBMITS. Every orchestrator call it reaches carries
 * `whatif: true`, and it reserves, debits and accrues nothing. That is what makes
 * it safe to call N times from the batch procedure.
 *
 * 🔴 AND FROM A BATCH IT PERSISTS NOTHING. The one thing an estimate can store is a
 * viewer-confirmable QUOTE (a training quote, or a confirmed-step quote for a fixed
 * price above the per-call budget). That happens only with `storeQuotes: true`, which
 * the single `estimateWorkflow` passes and the batch does not: a batch cell never
 * writes a quote record and its reply never carries a `stepQuote`. (A training body
 * always stores its quote, and is refused in a batch before it reaches here.) An
 * author who needs a confirmable quote estimates that one body on its own.
 */
async function estimateBlockWorkflowCell(
  ctx: Context,
  claims: BlockClaims,
  input: { body: BlockWorkflowBody; storeQuotes?: boolean }
) {
  assertNoBlockMediaInputs(input.body, { appBlockId: claims.appBlockId, phase: 'estimate' });
  // App Blocks customComfy bridge (v1): a fixed server-authored recipe has no
  // whatIf-able cost, so estimate returns the recipe's per-engine DISPLAY
  // estimate. The textToImage path below stays byte-identical (we only ADD a
  // branch). Everything customComfy-specific lives in the helper.
  if (input.body.kind === 'customComfy') {
    return await estimateCustomComfyWorkflow({ claims, body: input.body });
  }
  // App Blocks TRAINING kind: prices the run and stores the quote the viewer
  // confirms. Everything training-specific lives in the helper.
  if (input.body.kind === 'training') {
    return await estimateTrainingWorkflow({ ctx, claims, body: input.body });
  }
  if (input.body.kind === 'workflow' || input.body.kind === 'step') {
    const pending = await assertStepOrWorkflowInputsUsable(input.body, claims, {
      phase: 'estimate',
    });
    if (pending) return pending;
  }
  if (input.body.kind === 'workflow') {
    return await estimateMultiStepWorkflow({ ctx, claims, body: input.body });
  }
  // App Blocks STEP-TYPE bridge (RFC #3515 migration step 1). A registered
  // step's cost now comes from a real `whatif` quote, with the declared
  // billing mode as the FLOOR — this used to read "not a whatIf", which was the
  // defect, not the design. The textToImage path
  // below stays byte-identical (we only ADD a branch).
  if (input.body.kind === 'step') {
    return isPassThroughStepBody(input.body)
      ? await estimatePassThroughStepWorkflow({
          ctx,
          claims,
          body: input.body,
          storeQuote: input.storeQuotes === true,
        })
      : await estimateStepWorkflow({ ctx, claims, body: input.body });
  }
  // Context binding. A MODEL token pins `ctx.modelId`; the body must match
  // it. A PAGE token (ctx.entityType==='none') has NO model binding — it
  // lets the viewer pick a model, so the modelId match is SKIPPED and
  // replaced (below, after the version read) by the pre-spend availability
  // gate (assertViewerCanGeneratePageResources). That gate is a fail-fast UX
  // layer over the body version + LoRAs only — it does NOT cover the
  // resolved/billed checkpoint anchor; early-access + Private-subscription
  // entitlement (and the resolved anchor) are enforced by the orchestrator
  // resource belt over the full array. See isPageToken /
  // assertViewerCanGeneratePageResources.
  const isPage = isPageToken(claims);
  if (!isPage) {
    const ctxModelId = Number((claims.ctx as { modelId?: unknown } | undefined)?.modelId ?? NaN);
    if (!Number.isInteger(ctxModelId) || ctxModelId !== input.body.modelId) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'modelId mismatch with token' });
    }
    // Page-LoRA (Increment 1): additionalResources is a PAGE-ONLY feature.
    // A MODEL token's checkpoint comes from resolveBlockCheckpoint (install
    // rows), and the model branch never runs the per-resource entitlement
    // gate — so accepting additionalResources here would fan un-gated LoRAs
    // into the resources array. Reject them fail-closed on the model path.
    if (input.body.additionalResources?.length) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'additionalResources are not supported for model-bound blocks',
      });
    }
    // IMAGE bridge (Phase-2a): img2img via source images is a PAGE-ONLY
    // feature. Custom Generators is a page app; model-bound img2img is out
    // of scope and unvetted for 2a, so reject it fail-closed on the model
    // path (mirrors the additionalResources guard above).
    //
    // BOTH wire shapes are gated identically — the deprecated singular
    // `sourceImage` AND the array `sourceImages`. Gating only one would
    // leave a model-bound token a way in through the other.
    if (input.body.sourceImage || input.body.sourceImages?.length) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'source image (img2img) is not supported for model-bound blocks',
      });
    }
  }
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'estimate requires authenticated viewer',
    });
  }
  // App-Blocks flag gate, evaluated against the TOKEN subject (not ctx.user).
  await assertAppBlocksEnabledForTokenUser(userId);
  const ctxSlotId = (claims.ctx as { slotId?: unknown } | undefined)?.slotId;
  if (typeof ctxSlotId !== 'string' || ctxSlotId.length === 0) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'block token lacks slotId context' });
  }
  const resolved = await resolveBlockVersionContext(input.body.modelVersionId, input.body.modelId);
  const user = await getBlockSessionUser(userId);
  // Resolve the effective checkpoint BEFORE the page gate. This is the
  // ACTUAL anchor buildTextToImageInput puts at the head of the resources
  // array — for a non-Checkpoint page body it is NOT resolved.baseModel
  // (resolveBlockCheckpoint falls through to a viewer/publisher/popular
  // checkpoint that may belong to a different base-model family). The page
  // LoRA family-match must anchor on THIS checkpoint, not the body model.
  // resolveBlockCheckpoint is a pure read (install/override rows + a
  // fail-open cache populate) with no side effect that must follow the
  // gate, so it is safe to run before it.
  const checkpoint = await resolveBlockCheckpoint({
    blockInstanceId: claims.blockInstanceId,
    modelId: resolved.modelId,
    modelVersionId: resolved.modelVersionId,
    baseModel: resolved.baseModel,
    modelType: resolved.modelType,
    userId,
    slotId: ctxSlotId,
  });
  assertNoRestrictedBaseModels({ baseModels: [resolved.baseModel, checkpoint.baseModel] });
  // PAGE branch: pre-spend availability gate over the resources THIS gate
  // can see — the viewer-picked BODY version (`resolved.gate`) AND each
  // additional LoRA — as a fail-fast UX layer in place of the skipped
  // model-binding check. NOTE it does NOT cover the resolved/billed
  // checkpoint ANCHOR: for a non-Checkpoint page body, resolveBlockCheckpoint
  // picks a DIFFERENT default checkpoint (validated there only for
  // Published + base-model family — not early-access/Private/availability).
  // That anchor's entitlement — and early-access + Private-sub entitlement
  // for the whole array — is enforced downstream by the orchestrator
  // resource belt over the FULL resources array; this gate is not the sole
  // boundary. Keep both belts.
  // Maturity clamp (authoritative). Derived ONCE from the token's
  // server-minted ceiling claim, NOT a client body field nor request-time
  // `ctx.domain`. Drives both the resource-selection gate (`sfwOnly`, so a
  // SFW-domain block can't even PICK a mature resource — defense in depth)
  // and the generation-output clamp (`allowMatureContent`). Green AND blue
  // → sfwOnly true; red → false. Mirrors submitWorkflow below.
  const { allowMatureContent, isGreen } = resolveBlockMaturity(claims);
  // Currency parity (on-site `resolveGenerationCurrencies`): blue-first +
  // the domain currency, derived from the SAME authoritative ceiling as the
  // output clamp. SFW → blue/green; mature → blue/yellow.
  // 🔴 THE SAME CALL AS THE SUBMIT, viewer pick included. This used to be
  // `resolveBlockCurrencies(isGreen)`, which ignored `body.accountType`: the
  // estimate priced Auto order while the submit drained the picked pool first,
  // and a disallowed pick got a price here and a BAD_REQUEST on submit.
  const currencies = resolveBlockCurrenciesForAccount(isGreen, input.body.accountType);
  // #4159: the resolved `modelVersionId → ModelType` for the LoRA stack.
  // Declared out here because `buildTextToImageInput` below needs it to emit
  // graph-valid `resources` entries; on the MODEL path `additionalResources`
  // is rejected outright, so an empty map is the correct value there.
  let additionalResourceTypes: ReadonlyMap<number, string> = new Map();
  if (isPage) {
    // Resolve + validate the LoRA stack first (LoRA-only + family-match)
    // so a bad resource fails BEFORE the entitlement gate / any cost.
    // Family-match anchors on the RESOLVED checkpoint's baseModel.
    const { gates: loraGates, resourceTypes } = await resolvePageLoraGates({
      additionalResources: input.body.additionalResources,
      checkpointBaseModel: checkpoint.baseModel,
    });
    additionalResourceTypes = resourceTypes;
    assertNoRestrictedBaseModels({ baseModels: loraGates.map((g) => g.baseModel) });
    await assertViewerCanGeneratePageResources({
      gates: [buildGateVersion(resolved.gate), ...loraGates],
      viewer: { id: userId },
      // SFW-only resource selection unifies with the output clamp: derive
      // from the authoritative token maturity (green/blue → true), not the
      // request domain. `allowMatureContent === false` ⇔ SFW ceiling.
      sfwOnly: allowMatureContent === false,
      wildcardsEnabled: !!ctx.features.wildcards,
    });
  }
  await countAppBlockHostSources({
    urls: textToImageSourceUrls(input.body),
    appBlockLog: { appBlockId: claims.appBlockId, stepTypes: 'textToImage', phase: 'estimate' },
  });
  const token = await getOrchestratorToken(userId, ctx);
  const generateInput = buildTextToImageInput(input.body, {
    ...resolved,
    checkpointVersionId: checkpoint.versionId,
    checkpointBaseModel: checkpoint.baseModel,
    additionalResourceTypes,
  });
  // whatIf: no `metadata` on the body — matches the normal path
  // (`generateFromGraph` builds workflowMetadata only for real submits) and
  // `createBlockTextToImageStep` returns `workflowMetadata: undefined` here.
  // A pending own source is the failed snapshot the other kinds return; see the submit preflight.
  let built: Awaited<ReturnType<typeof createBlockTextToImageStep>>;
  try {
    built = await createBlockTextToImageStep({
      input: generateInput,
      user,
      appBlockId: claims.appBlockId,
      whatIf: true,
    });
  } catch (error) {
    const pending = sourceScanPendingSnapshot(error);
    if (!pending) throw error;
    return pending;
  }
  const { step, modelSubstitutions } = built;
  const whatIfResult = await submitWorkflow({
    token,
    body: {
      steps: [step],
      tags: buildWorkflowTags(claims, resolved.baseModel),
      currencies,
      ...(allowMatureContent === false ? { allowMatureContent: false } : {}),
    },
    query: { whatif: true },
  });
  // ── 🔴 THE ESTIMATE PRICES THE AUTHOR FEE TOO, AND THIS IS A DISCLOSING
  //    QUOTE, NOT A RESERVING ONE. Nothing here gates, reserves, debits or
  //    accrues; the returned number is added to the cost the block is shown
  //    and then discarded. The submit runs its OWN quote (`:5557`) and that
  //    one is what money is taken against.
  //
  // WHY IT HAS TO EXIST. The submit adds the fee to `cost` BEFORE every
  // guardrail, so with the fee live a viewer shown `N` is debited `N + fee`
  // — and where the app's token budget sits near the price, the submit is
  // refused outright with `insufficient buzz budget`, which reads to the
  // viewer as a broken app rather than as a price. Correcting the TOTAL is
  // what makes the shown number true for EVERY existing app with no
  // app-side change; an itemised field ALONE would be inert until each
  // third-party author wrote a renderer for it. `snapshotFromWorkflow` also
  // reports the addend as `cost.authorFee`.
  //
  // 🔴 THE PAYEE LOOKUP IS ACCEPTED, NOT SKIPPED, ON THIS UNBOUNDED PATH.
  // `quoteBlockAuthorFee` resolves the payee (one `dbRead.oauthClient
  // .findUnique` by primary key, two columns) and a disclosure-only variant
  // that skipped it would be cheaper. It is not used, because the skipped
  // arm is SELF-DEALING: an author running their own app is not charged,
  // and a variant that cannot see that would quote them a fee they will
  // never pay — on the surface whose entire job is to predict the charge,
  // to the population that exercises it most. Re-creating estimate/submit
  // divergence one layer down is the defect this change removes, not a
  // saving. The read is also gated behind the flag AND behind a non-zero
  // computed fee, so it costs nothing while the fee is dark, and when it is
  // live it is one indexed row against an orchestrator round-trip this
  // handler has already paid for.
  //
  // 🔴 WHAT THIS NUMBER IS AND IS NOT. It is a QUOTE, not a price lock.
  // Estimate and submit are two independent whatIfs seconds apart, so the
  // quoted price can differ from the charged one and NOTHING HERE BOUNDS
  // THAT.
  //
  // ⚠️ THE ONE GUARANTEE, STATED AT THE WIDTH IT ACTUALLY HOLDS. An earlier
  // revision of this comment said the two sites "agree whenever the base
  // does". That is a SUFFICIENCY claim and it is false: base agreement is
  // necessary, not sufficient. FIVE inputs can move between the two quotes —
  // `cost.base`, `cost.variable` (a cap-priced submit charges nothing while
  // the estimate showed a fee, or the reverse), the PAYEE (an ownership
  // transfer in between is exactly what `chargeBlockAuthorFee` re-resolves
  // for), the FLAG itself, which is read separately at each site and is
  // operator-flippable, and — the one an earlier revision of this comment
  // left out — the `generationType`.
  //
  // ⚠️ `generationType` IS NOT A PASSENGER, IT IS THE FEE'S LOOKUP KEY. It
  // selects the `byType` override, so a type that differs between the two
  // quotes prices a DIFFERENT fee, not merely a differently-derived one, and
  // `chat-completion`'s 0/0 entry makes the gap total rather than marginal.
  // On THIS arm it genuinely can differ: `resolveBlockGenerationType` is
  // handed a body the caller supplies plus `generateInput.workflow`, which is
  // derived through a cache-backed model-version read — two calls seconds
  // apart are two reads. The step arm's key is the registered `step.id` and
  // cannot move. Each site's spelling AND its derivation are pinned per site
  // in `no-divergent-author-fee-base.test.ts`'s ledger, because a mutation of
  // this argument on this arm survived the whole battery before it was.
  //
  // What IS established, and all that is: `chargeBlockAuthorFee` clamps the
  // debit to `min(reserved, realized)` where `reserved` is the SUBMIT's own
  // quote — so the viewer is never billed past what the SUBMIT's budget gate
  // was measured against. THIS estimate is not that bound and must not be
  // described as one.
  //
  // Degradation is CORRELATED, not guaranteed: when the orchestrator cannot
  // supply a base the fee is not priced HERE, and the submit — which quotes
  // the same orchestrator — typically cannot price one either, so both show
  // and charge no fee together. Typically, not always.
  //
  // ⚠️ ONE SHAPE WHERE THE SHOWN NUMBER SITS BELOW THE DEBIT, RECORDED
  // BECAUSE IT IS NOT CLOSED. If the orchestrator returns `cost.base` but no
  // `cost.total`, `snapshotFromWorkflow` omits `cost` entirely (there is no
  // total to correct, and inventing one would report a fee AS the price)
  // while the submit gates and reserves `0 + fee`. The block is then shown no
  // price at all rather than a low one, which is the recoverable direction —
  // but it is a divergence, not an absence of one.
  const blockGenerationType = resolveBlockGenerationType(input.body, {
    imageWorkflowType: generateInput.workflow,
  });
  const authorFeeQuote = await quoteBlockAuthorFee({
    baseGenerationBuzz: whatIfResult.cost?.base,
    priceIsCap: whatIfResult.cost?.variable,
    generationType: blockGenerationType,
    appId: claims.appId,
    viewerUserId: userId,
    workflowLabel: BLOCK_AUTHOR_FEE_ESTIMATE_LABEL,
    privateRun: claims.privateRun === true,
    // Unbounded surface — see the flag's own note. The skip lines it silences
    // are re-derived at the submit, once per real generation.
    suppressQuoteLogs: true,
  });
  // #3520: the ESTIMATE reports the substitution too — a block that quotes a
  // cost for model A and is silently priced for model B has the same
  // detectability problem as the submit, one step earlier.
  return {
    snapshot: snapshotFromWorkflow(
      whatIfResult,
      { ...blockOutputCeilingFromClaims(claims), serving: false, mint: null },
      {
        modelSubstitutions,
        additionalCostBuzz: authorFeeQuote.charge ? authorFeeQuote.feeBuzz : 0,
      }
    ),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks `customComfy` bridge (v1) — estimate + submit handlers.
//
// A `customComfy` body carries `{ kind, recipe, params }` — NO model binding,
// NO whatIf-able cost (post-paid customComfy whatIfs to 0). These two handlers
// are the second `kind` branch off estimateWorkflow / submitWorkflow; the
// textToImage path stays byte-identical (the procs branch, they don't rewrite).
// The load-bearing addition is the POST-PAID BUDGET BELT (plan §5.3): a static
// `maxBuzz <= buzzBudget` gate + reserve-the-CEILING + settle-to-actual, since
// the step `timeout` (stamped by createBlockCustomComfyStep) is the ONLY
// deterministic per-job Buzz bound the orchestrator offers.
// ─────────────────────────────────────────────────────────────────────────────

type BlockClaims = BlockTokenClaims;
type CustomComfyBody = Extract<BlockWorkflowBody, { kind: 'customComfy' }>;
/** The INLINE arm (`mode:'inline'`) — carries the ComfyUI graph itself. */
type CustomComfyInlineBody = Extract<CustomComfyBody, { mode: 'inline' }>;
/** The RECIPE arm — names a server-authored graph. Unchanged from v1. */
type CustomComfyRecipeBody = Exclude<CustomComfyBody, CustomComfyInlineBody>;

/**
 * Narrow a `customComfy` body to its INLINE arm, or `null` for the recipe arm.
 *
 * 🔴 KEYED ON THE VALUE, NOT ON PRESENCE — `'mode' in body` IS WRONG HERE, AND
 * THE DIFFERENCE IS A 500. The recipe arm declares `mode: z.literal('recipe')
 * .optional()` (see `blockCustomComfyBodySchema`), so it is NOT a mode-less arm:
 * `mode` is a legal read across the union, and THREE bodies parse as recipes —
 * `{kind,recipe,params}` (no key), `{…, mode:'recipe', …}` and
 * `{…, mode:undefined, …}`. The latter two set `mode` as an OWN key, so a
 * presence test routes a valid RECIPE body down the inline path: submit then
 * dies in the graph walk (the inline body's `workflow` is absent) and estimate
 * silently quotes `cost.total: undefined` instead of the recipe's estimate.
 * `undefined` survives the wire (superjson), so an SDK spreading an optional
 * `mode` variable reaches this. Pinned by the `mode:'recipe'` / `mode:undefined`
 * routing tests in `blocks.router.workflow.test.ts`.
 *
 * The `.optional()` on the recipe arm is itself load-bearing and cannot be
 * dropped — see the union comment in `schema/blocks/workflow.schema.ts` for why
 * `.default('recipe')` rejects every deployed body.
 */
function isInlineComfyBody(body: CustomComfyBody): body is CustomComfyInlineBody {
  return body.mode === 'inline';
}

/**
 * The settle-time observability labels for an inline submit.
 *
 * Constant, NOT derived from the app or the block — `civitai_app_block_customcomfy_*`
 * is labelled by these, and labelling by `appBlockId` would make the metric's
 * cardinality grow with the app catalogue. An inline graph has no engine and no
 * recipe, so both read as the same constant and every inline job aggregates
 * together, which is the only honest grouping available.
 */
const INLINE_RECIPE_LABEL = '__inline__';
const INLINE_ENGINE_LABEL = 'inline';

/**
 * Resolve the recipe from the (schema-gated) `recipe` id. The wire schema's
 * `z.enum(REGISTERED_RECIPE_IDS)` already rejected any unregistered id at the
 * union, so this never returns undefined for a schema-valid body — the guard is
 * defense-in-depth against a registry/schema desync. Fail closed.
 */
function resolveCustomComfyRecipe(body: CustomComfyRecipeBody) {
  const recipe = getRecipe(body.recipe);
  if (!recipe) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'unknown recipe' });
  }
  return recipe;
}

/**
 * customComfy ESTIMATE (plan §4). Do NOT run a real whatIf (returns 0 for
 * customComfy) — return the recipe's honest per-engine DISPLAY estimate. Same
 * page-only + SCOPE gates as submit, so a model token / an unconsented token
 * can't even probe estimates. Fail-closed on an out-of-bounds param (ZodError).
 *
 * 🔴 THE SCOPE CHECK HERE IS DEFENSE-IN-DEPTH, AND IT IS NOT REACHABLE TODAY —
 * SAY SO RATHER THAN COUNTING IT AS COVERAGE. The only caller is the
 * `estimateWorkflow` procedure, which rejects a token lacking
 * `ai:write:budgeted` BEFORE it dispatches here, so no request can reach this
 * line with the scope missing. It is written anyway because this helper takes
 * `claims` and is one refactor away from a caller that does not pre-check (the
 * `submitCustomComfyWorkflow` / `assertStepRequestAllowed` siblings carry the
 * identical belt for the identical reason) — but a mutation of THIS line cannot
 * be observed through the router, and a test asserting the FORBIDDEN would be
 * graded by the outer proc's check, not this one.
 */
async function estimateCustomComfyWorkflow(opts: { claims: BlockClaims; body: CustomComfyBody }) {
  const { claims, body } = opts;
  // Page-only: a fixed server-authored recipe belongs to the page path (mirrors
  // the model-token sourceImage/additionalResources rejection in the txt2img
  // branch). Defense-in-depth even on estimate.
  if (!isPageToken(claims)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'customComfy recipes are page-only' });
  }
  if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
  }
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'estimate requires authenticated viewer',
    });
  }
  await assertAppBlocksEnabledForTokenUser(userId);

  // ── INLINE arm. There is NO honest per-graph number to quote and no way to
  // derive one: the orchestrator forwards the graph opaquely and cannot price
  // it, and a real whatIf returns 0 for customComfy anyway. The declared
  // `maxBuzz` ceiling IS the honest answer, because it is PHYSICALLY enforced —
  // the server stamps `stepTimeoutSeconds = maxBuzz` as the step timeout, the
  // job is cancelled there, and settle-to-actual refunds the difference. The
  // user is quoted a true upper bound and charged the real cost.
  //
  // 🔴 SURFACE THIS AS "UP TO N BUZZ", NOT AS A PRICE. `cost.total` is the same
  // field the txt2img path fills with a whatIf estimate, so a UI that renders it
  // as a definite price will overstate an inline job's cost. That is a copy
  // change in `@civitai/app-sdk` / the block, tracked separately — nothing here
  // edits another repo.
  //
  // A graph that cannot run (not API format, or a model named by filename) is
  // refused first, with the same `errorCode` the submit refuses it with, so an
  // app learns it before quoting a ceiling it can never spend.
  if (isInlineComfyBody(body)) {
    const verdict = checkInlineComfyGraph(body.workflow);
    if (!verdict.runnable) return { snapshot: verdict.snapshot };
    const pending = await checkInlineComfySources({
      graph: verdict.graph,
      userId,
      claims,
      phase: 'estimate',
    });
    if (pending) return pending;
    return {
      snapshot: {
        workflowId: 'wf_estimate',
        status: 'pending' as const,
        cost: { total: body.maxBuzz },
      },
    };
  }

  const recipe = resolveCustomComfyRecipe(body);
  // Parse through the recipe's OWN `.strict()` schema so the engine (which drives
  // the per-engine display estimate) is validated/bounded; an invalid param
  // throws a ZodError → BAD_REQUEST, exactly as submit fails closed.
  const params = recipe.paramSchema.parse(body.params);
  // The submit's own currency call, for its refusal only: a disallowed
  // `params.accountType` is a BAD_REQUEST on this estimate too. There is no whatIf
  // here, so the order itself is not used.
  resolveBlockCurrenciesForAccount(resolveBlockMaturity(claims).isGreen, params.accountType);
  return {
    snapshot: {
      // Non-empty sentinel: the SDK's inbound validator drops empty-workflowId
      // snapshots. The block treats estimate as a cost quote and never polls it.
      workflowId: 'wf_estimate',
      status: 'pending' as const,
      cost: { total: recipe.estimateBuzz(params) },
    },
  };
}

/**
 * customComfy SUBMIT (plan §4 + §5.3 — the crux). Order: page-only guard →
 * developer gates → per-recipe param parse → entitlement gate over the recipe's
 * pinned civitai versions → prompt audit → post-paid budget belt (static gate +
 * reserve-the-ceiling on both caps) → build+submit the timeout-stamped step →
 * persist the settle record. Over-cap / rejections return a failed-shape
 * snapshot (recoverable by the block); a throw AFTER reserving refunds the
 * ceiling on both keys.
 */
async function submitCustomComfyWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: CustomComfyBody;
  /** OPTIONAL client idempotency key (item 2, gen half) → orchestrator externalId. */
  idempotencyKey?: string;
  /** A recipe runner's submit, from `prepareRunnerSubmit`. */
  runner?: RunnerSubmit;
}) {
  const { ctx, claims, body, idempotencyKey, runner } = opts;
  // Namespaced idempotency externalId — same shape as the txt2img branch, and like
  // it ALWAYS SET (audit 🔴-1): a server-minted `bls<uuid>` when the block sends no
  // key, so `submitWorkflow`'s own 3× retry of the real submit can never create (and
  // charge for) a second workflow after a 502/504. Minted ONCE here — the body built
  // below is the object the retry wrapper reuses across attempts. See the txt2img
  // branch for the full rationale + the client-vs-server namespace split.
  const blockExternalId = idempotencyKey
    ? composeBlockExternalId(claims.appBlockId, idempotencyKey)
    : mintServerBlockExternalId();

  // ── Page-only guard (mirror the model-token sourceImage rejection ~:3294).
  if (!isPageToken(claims)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'customComfy recipes are page-only' });
  }
  // ── CONSENT gate (DEFENSE-IN-DEPTH — see estimateCustomComfyWorkflow). The sole
  // caller, the `submitWorkflow` procedure, already rejects a token without this
  // scope before dispatching here, so this line is not reachable with the scope
  // missing and must not be counted as the gate. It replaces the author-capability
  // belt that used to sit in this slot, keeping the helper safe on its own terms
  // if it ever gains a caller that does not pre-check.
  if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
  }
  // The outer proc already gated this, but re-narrow here (defense-in-depth) so
  // `buzzBudget` is a positive number the static gate can compare against.
  if (typeof claims.buzzBudget !== 'number' || claims.buzzBudget <= 0) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block token missing budget' });
  }
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'workflow submit requires authenticated viewer',
    });
  }
  await assertAppBlocksEnabledForTokenUser(userId);

  // Narrow ONCE, into two mutually-exclusive locals. Exactly one is non-null for
  // any schema-valid body, which is what lets the shared belt below stay a single
  // code path instead of two forked copies of the spend logic.
  //
  // ── INLINE RUNNABILITY. A graph that cannot run (not API format, or a model
  // named by filename) is refused here, before the session read, the gates, the
  // orchestrator token, any reservation and the submit, so nothing is charged and
  // nothing needs refunding. It returns the same failed snapshot, with the same
  // `errorCode`, as the inline estimate. `inlineBody` carries the graph the check
  // typed, so every use below reads the checked graph.
  const inlineVerdict = isInlineComfyBody(body) ? checkInlineComfyGraph(body.workflow) : null;
  if (inlineVerdict && !inlineVerdict.runnable) return { snapshot: inlineVerdict.snapshot };
  const inlineBody: (CustomComfyInlineBody & { workflow: ComfyGraph }) | null =
    isInlineComfyBody(body) && inlineVerdict?.runnable
      ? { ...body, workflow: inlineVerdict.graph }
      : null;
  const recipeBody = isInlineComfyBody(body) ? null : body;
  const recipe = recipeBody ? resolveCustomComfyRecipe(recipeBody) : null;
  // The recipe's OWN `.strict()` schema is the real param contract (the wire
  // schema only gated `recipe`); an invalid param throws → fail-closed.
  const params = recipe && recipeBody ? recipe.paramSchema.parse(recipeBody.params) : null;

  const user = await getBlockSessionUser(userId);
  const { allowMatureContent, isGreen } = resolveBlockMaturity(claims);
  // Honor a money-page account pick (preferred-first, domain-clamped) as txt2img;
  // absent → Auto. An inline body carries no account pick (its `.strict()` wire
  // schema has no `accountType`), so it always resolves to Auto.
  const currencies = resolveBlockCurrenciesForAccount(isGreen, params?.accountType);

  // ── INLINE arm: replace CODE REVIEW with three mechanical gates, in the same
  // slots the recipe arm uses. Order matters and matches the recipe arm exactly:
  // every one of these runs BEFORE the orchestrator token, before any spend
  // reservation and before the submit, so a rejection costs nothing and has
  // nothing to refund. All three THROW; none returns a verdict a caller can
  // forget to read. Full reasoning in `services/blocks/inline-comfy.service`.
  let inlineAuditText = '';
  if (inlineBody) {
    // (a) CONTAINMENT — every AIR in the graph must be declared in `resources`,
    //     which is what makes gating that flat array sufficient.
    assertInlineGraphAirsDeclared(inlineBody.workflow, inlineBody.resources);
    const pending = await checkInlineComfySources({
      graph: inlineBody.workflow,
      userId,
      claims,
      phase: 'submit',
    });
    if (pending) return pending;
    // (b) ENTITLEMENT — the real belt (early-access `hasAccess` + Private
    //     subscription + anti-drop + anti-substitute) over the declared AIRs.
    await assertViewerEntitledToInlineResources({
      airs: inlineBody.resources,
      user: { id: userId, isModerator: !!user.isModerator, tier: user.tier },
    });
    // (c) The MODERATION SWEEP — collected here, audited in the shared audit call
    //     below. An inline graph carries its prompts inside `CLIPTextEncode`
    //     nodes, so auditing a declared field alone would make moderation a
    //     silent no-op.
    inlineAuditText = collectInlineAuditText({
      prompt: inlineBody.prompt,
      graph: inlineBody.workflow,
    });
  }

  // ── Entitlement gate (plan §6). A raw customComfy step submits its `resources`
  // AIR array DIRECTLY, bypassing the generation-graph path's automatic
  // resolveCanGenerateForVersions. Run the SAME belt the txt2img page branch uses
  // over the recipe's `checkpoints` and `loras` BEFORE emitting the step — so the
  // code-reviewed registry can't be quietly edited to point at a gated /
  // early-access / Private / unpublished version without the belt catching it.
  // `staticAirs` are checked by `checkAppStepResources` below.
  const versionIds = recipe ? recipeCivitaiVersionIds(recipe) : [];
  if (recipe && versionIds.length > 0) {
    const gates: ReturnType<typeof buildGateVersion>[] = [];
    for (const versionId of versionIds) {
      const resolvedVersion = await resolvePageResourceContext(versionId);
      gates.push(buildGateVersion(resolvedVersion.gate));
    }
    await assertViewerCanGeneratePageResources({
      gates,
      viewer: { id: userId },
      sfwOnly: allowMatureContent === false,
      wildcardsEnabled: !!ctx.features.wildcards,
    });
  }

  // 🔴 THE STEP INPUT IS CONSTRUCTED SERVER-SIDE FROM AN ALLOWLISTED SET OF
  // FIELDS — the app's body is NEVER spread into it. `CustomComfyInput` also
  // carries `sessionOwnerApiToken` (a Civitai API token forwarded to the
  // claiming worker), `comfyImage` (an arbitrary OCI container), `minVramGb`
  // (changes the worker tier, and therefore the Buzz/second rate the whole
  // ceiling argument rests on), `sessionId`, `useSageAttention` and
  // `minimumDurationSeconds`. A spread would hand every one of those to the
  // app. Only these three keys are ever emitted; the wire schema's `.strict()`
  // is the second belt, rejecting a body that names any of them at all.
  const stepInput = inlineBody
    ? {
        resources: inlineBody.resources,
        trace: 'binary' as const,
        workflow: inlineBody.workflow,
      }
    : buildCustomComfyWorkflowInput(recipe!, recipeBody!.params, {});
  await assertStepPositionsAllowed(
    claims,
    userId,
    [{ $type: 'comfy', input: stepInput }],
    undefined,
    true
  );
  // Every resource the graph loads must be a Civitai version; their base models, and any
  // `ecosystem` field in the graph, decide the cap. @stopgap: app-step-ecosystem-cap (the
  // `ecosystem` clause)
  const { capOutput } = await checkAppStepResources(stepInput, userId);

  const token = await getOrchestratorToken(userId, ctx);

  // ── Prompt audit (plan §7 seam 3). A server-owned graph earns NO moderation
  // bypass — audit the RAW prompt (the recipe appends its trigger-word prefix +
  // quality suffix only INSIDE the builder, AFTER this read) with the
  // domain-derived isGreen strictness, exactly like txt2img, before any
  // orchestrator call.
  //
  // 🔴 ON THE INLINE ARM `prompt` IS THE SWEPT GRAPH TEXT, NOT A DECLARED FIELD.
  // `auditPromptServer` reads exactly one string, and on the recipe arm that
  // string is guaranteed to be what generates because the recipe's `.strict()`
  // schema owns the prompt. An inline graph carries its prompts as leaf strings
  // inside `CLIPTextEncode` nodes, so a declared-field-only audit would scan a
  // value the generation never uses and moderation would silently become a
  // no-op — with every gate green. `collectInlineAuditText` (above) joins the
  // declared prompt AND every distinct string leaf in the graph, so a clean
  // declared prompt cannot launder a graph prompt.
  await auditAppBlockPrompt({
    prompt: inlineBody ? inlineAuditText : params!.prompt,
    negativePrompt: inlineBody ? inlineBody.negativePrompt : recipe!.negativePrompt,
    userId,
    isGreen,
    isModerator: !!user.isModerator,
    appBlockId: claims.appBlockId,
    stepType: 'customComfy',
  });

  // ── Post-paid budget belt (plan §5.3 — THE crux) ─────────────────────────
  // v1.1: the budget is PER ENGINE — resolve BOTH the ceiling AND the matching
  // step timeout from the parsed params. `ceiling === maxBuzz === ceil(
  // stepTimeoutSeconds)` (enforced per-engine at registry load): the step
  // `timeout` physically caps the job at this many Buzz, so the reservation below
  // and the timeout stamped on the step MUST come from the same budget.
  //
  // 🔴 THE INLINE ARM PRESERVES THAT INVARIANT BY CONSTRUCTION. There is no
  // recipe to declare a per-engine budget, so the app declares ONE number and
  // the server derives the timeout from it: `stepTimeoutSeconds = maxBuzz`.
  // `maxBuzz === ceil(stepTimeoutSeconds)` therefore cannot be violated — not
  // "is asserted at load", but "there is only one number". Everything downstream
  // (static gate, both reservations, dev-session backstop, settle-to-actual) only
  // ever consumed `ceiling`, so the entire spend belt is reused UNTOUCHED.
  const { maxBuzz: ceiling, stepTimeoutSeconds } = inlineBody
    ? { maxBuzz: inlineBody.maxBuzz, stepTimeoutSeconds: inlineBody.maxBuzz }
    : recipe!.budgetFor(params);

  // Resolve the engine + recipe id purely for per-engine settle-time
  // OBSERVABILITY (persisted in the settle record, read at terminal to emit
  // `civitai_app_block_customcomfy_actual_buzz` / `_wallclock_seconds`). Uses the
  // recipe's OWN `resolveEngine` — the SAME resolution that drives the CHARGED
  // ceiling (`budgetFor`) and the built graph — so the observed LABEL can never
  // drift from what was actually charged/run (a latent mislabel for any future
  // recipe whose `engines[0] !== its default`). Both labels are strict enums
  // (engine ∈ 3, recipe ∈ 1) → cardinality-safe. Never affects spend. The
  // `?? 'unknown'` stays as truly-unreachable defense (resolveEngine always
  // returns a bounded engine id).
  // An inline graph has no engine and no recipe, so both labels are the same
  // CONSTANT for every inline job — never derived from the app or the block, so
  // the metric's cardinality cannot grow with the app catalogue.
  const engine: string = inlineBody
    ? INLINE_ENGINE_LABEL
    : recipe!.resolveEngine(params) ?? 'unknown';
  const recipeId: string = inlineBody ? INLINE_RECIPE_LABEL : recipe!.id;

  // (1) STATIC pre-submit gate — the post-paid analog of the txt2img whatIf
  // `cost > buzzBudget` gate. Because the timeout caps the job at `maxBuzz` and we
  // require `maxBuzz <= buzzBudget`, the per-call budget CANNOT be exceeded.
  // Deterministic, no orchestrator round-trip.
  // 🔴 `pricesAuthorFee: false` — THIS PATH CHARGES NO AUTHOR FEE (no pre-submit
  // `cost.base` to price one from), so `ceiling` is a raw generation price. The
  // helper returns the SAME number for both values of the flag, so this comparison
  // is unchanged by it; the flag records that a raised ceiling must never reach
  // here. 🔴 It is NOT a pass-through for `claims.buzzBudget` — it returns 0 for an
  // editor's private run whatever was minted. See `blockPerCallBudget`.
  const perCallBudget = blockPerCallBudget(claims, { pricesAuthorFee: false });
  if (ceiling > perCallBudget) {
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: ceiling },
        error: `insufficient buzz budget: recipe ceiling ${ceiling} exceeds budget ${perCallBudget}`,
      },
    };
  }

  if (runner) {
    // Derived from the request as sent, slot values filled in, so a value that changes the
    // ceiling or the resources is refused here.
    const binding = checkRunnerBinding(
      body as RunnerBindingBody,
      runner.slots,
      { ceiling, resources: stepInput.resources },
      runner.authorized
    );
    if (!binding.ok) {
      logToAxiom({
        name: 'runner-submit',
        type: 'info',
        // The audit record: both derived hashes, never which one differed.
        payload: {
          outcome: 'refused',
          reason: 'runner_binding_mismatch',
          detail: binding.refusal,
          runId: runner.runId,
          authorizationId: runner.authorizationId,
          recipeVersionHash: binding.derived?.recipeVersionHash ?? null,
          paramsHash: binding.derived?.paramsHash ?? null,
        },
      });
      refuseRunnerSubmit(runner.runId, 'binding');
    }
    // After the binding check, so a mismatched request does not spend the token.
    const fresh = await claimRunnerSubmitJti(claims.jti).catch(() => {
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'runner submit unavailable' });
    });
    if (!fresh) refuseRunnerSubmit(runner.runId, 'replay');
  }

  // ── GEN IDEMPOTENCY CLAIM (audit 🔴-1) — same guard as the txt2img path. Taken
  //    BEFORE the cap reservation + orchestrator submit so two CONCURRENT same-key
  //    submits can't BOTH reserve + BOTH charge, and a replay can't double-INCR the
  //    cap counters (🟡-2). Absent key → no claim → byte-identical to today. Fail-
  //    CLOSED on a redis error; a resolved submit FINALIZEs, every non-committed
  //    exit RELEASEs. The orchestrator externalId dedupe stays as a 2nd layer.
  let genClaimKey: string | null = null;
  // Not for a runner: the ledger's one live attempt per run is its idempotency, and a replay
  // must be refused there rather than answered from cache with no attempt.
  if (idempotencyKey && !runner) {
    let claim: BlockGenIdempotencyClaim<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>;
    try {
      claim = await claimGenIdempotency<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>(
        userId,
        claims.appBlockId,
        idempotencyKey
      );
    } catch {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'generation idempotency unavailable; please retry',
      });
    }
    if (claim.state === 'replay') return claim.result;
    if (claim.state === 'in_progress') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'a generation with this idempotency key is already in progress',
      });
    }
    genClaimKey = claim.key;
  }

  // (2) Reserve the CEILING (not the 0 estimate) against the cumulative cap so
  // post-paid spend can't slip past it counted at ~0. A RUN-FOR-REAL review token
  // reserves against the tight per-(mod, publishRequestId) session ceiling; every
  // other token keeps the per-user daily cap (`resolveUserAppCaps`).
  // The reservation THROWS fail-closed on a redis error; release the claim first.
  let reservation: Awaited<ReturnType<typeof reserveBlockBuzzSpendForClaims>>;
  try {
    reservation = await reserveBlockBuzzSpendForClaims(claims, userId, ceiling, runner);
  } catch (e) {
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    throw e;
  }
  const { total, key: buzzCapKey, cap: buzzCap } = reservation;
  if (total > buzzCap) {
    // Refund EVERY leg of the reservation — see the txt2img path for why.
    await refundBlockBuzzReservation(reservation, ceiling);
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: ceiling },
        error:
          claims.reviewRunForReal === true
            ? `review run-for-real Buzz cap reached: ${total - Math.ceil(ceiling)} already ` +
              `spent this review session, this generation may cost up to ${ceiling}, ` +
              `session cap is ${buzzCap}`
            : `daily Buzz cap reached: ${total - Math.ceil(ceiling)} already spent today ` +
              `across your installed apps, this generation may cost up to ${ceiling}, ` +
              `daily cap is ${buzzCap}`,
      },
    };
  }

  // ── CONSENT BUDGET. Post-paid, so the CEILING is what is reserved and therefore
  // what is judged — a job that would settle cheaper is still refused if its
  // worst case exceeds the user's limit. That is the conservative direction and
  // the same one the platform cap already takes on this path.
  if (consentBudgetExceeded(reservation)) {
    await refundBlockBuzzReservation(reservation, ceiling);
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: ceiling },
        error: consentBudgetRejection(
          reservation.consent,
          ceiling,
          `this generation may cost up to ${ceiling}`
        ),
        errorCode: CONFIRMED_STEP_DAILY_LIMIT_ERROR_CODE,
      },
    };
  }

  // (3) Reserve the CEILING against the per-app aggregate cap (G8). Skipped for
  // DEV tokens (synthetic non-FK appBlockId) — matching the txt2img caps.
  let appSpendReserve: { key: AppSpendDailyKey; cost: number } | null = null;
  if (claims.dev !== true) {
    const { reserveAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
    const appSpend = await reserveAppSpend(claims.appBlockId, ceiling);
    if (!appSpend.allowed) {
      // Roll back the per-user reservation so a rejected submit doesn't burn the
      // viewer's own daily ceiling for a spend that never happened.
      await refundBlockBuzzReservation(reservation, ceiling);
      // No money moved → release the idempotency claim so a genuine retry runs.
      if (genClaimKey) await releaseGenIdempotency(genClaimKey);
      return {
        snapshot: {
          workflowId: 'failed',
          status: 'failed' as const,
          cost: { total: ceiling },
          error:
            appSpend.reason === 'velocity'
              ? 'app generation rate limit reached: this app has run too many generations in a short window — please retry shortly'
              : appSpend.reason === 'unavailable'
              ? 'generation temporarily unavailable — please retry shortly'
              : 'app daily spend cap reached: this app has hit its aggregate daily generation-spend ceiling — please try again later',
        },
      };
    }
    if (appSpend.dailyKey) appSpendReserve = { key: appSpend.dailyKey, cost: ceiling };
  }

  // ── (4) APP DEV TUNNEL per-session spend backstop (F4) — mirror the txt2img
  // path (~:3596). When the caller has an ACTIVE dev tunnel for THIS block, bound
  // cumulative spend within that ONE dev session (a backstop OVER the per-call
  // budget + the per-user daily cap + the per-app cap) so a runaway LOCAL submit
  // loop can't drain Buzz. Resolved SERVER-SIDE from (userId, blockId) — a single
  // Redis GET that misses (and no-ops) for every non-dev submit. Same fail-open
  // LOOKUP / fail-closed ENFORCEMENT posture as txt2img (safe because the
  // fail-closed daily-cap reserve above has already run and throws on any Redis
  // error before this lookup executes).
  //
  // UNLIKE txt2img (which reserves the whatIf estimate PERMANENTLY), customComfy
  // is post-paid: this reservation is the CEILING and is SETTLED (ceiling-actual
  // refunded) at terminal alongside the daily + app keys — so its session id is
  // persisted in the settle record below. This is what makes adding the third
  // reservation safe (it can't over-count the session for the 25h TTL).
  let devSessionReserve: { sessionId: string; cost: number } | null = null;
  // The app and dev-session legs are refunded only when the reservation's were (a runner attempt
  // another writer moved keeps every leg counting).
  const refundAllLegs = async () => {
    if (!(await refundBlockBuzzReservation(reservation, ceiling))) return;
    if (appSpendReserve) {
      const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
      await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
    }
    if (devSessionReserve) {
      const { refundDevSessionBuzz } = await import('~/server/services/blocks/dev-tunnel.service');
      await refundDevSessionBuzz(devSessionReserve.sessionId, devSessionReserve.cost);
    }
  };
  // Not for a runner: a runner run is no dev session, and its attempt row names no such leg.
  if (!runner) {
    const { getActiveDevTunnel, reserveDevSessionBuzz } = await import(
      '~/server/services/blocks/dev-tunnel.service'
    );
    const devTunnel = await getActiveDevTunnel(userId, claims.blockId).catch(() => null);
    if (devTunnel) {
      const reserved = await reserveDevSessionBuzz(
        devTunnel.sessionId,
        ceiling,
        devTunnel.spendCapBuzz
      );
      if (!reserved.allowed) {
        // Over the session ceiling → refund the per-user daily reservation made
        // above (the session reserve rolled ITSELF back on deny) and the G8
        // per-app reservation (present only for non-dev tokens; a token with
        // `dev !== true` can still have an active dev tunnel). Then fail-snapshot.
        await refundAllLegs();
        // No money moved → release the idempotency claim so a genuine retry runs.
        if (genClaimKey) await releaseGenIdempotency(genClaimKey);
        return {
          snapshot: {
            workflowId: 'failed',
            status: 'failed' as const,
            cost: { total: ceiling },
            error:
              `dev tunnel session Buzz cap reached: ${reserved.total} already spent ` +
              `this dev session, this generation may cost up to ${Math.ceil(ceiling)}, ` +
              `session cap is ${devTunnel.spendCapBuzz}`,
          },
        };
      }
      // Below the deny: refundAllLegs reads this when called, and the deny's reserve already rolled
      // its session leg back, so an assignment above it would refund that leg twice.
      devSessionReserve = { sessionId: devTunnel.sessionId, cost: Math.ceil(ceiling) };
    }
  }

  // ── Build + submit. `createBlockCustomComfyStep` stamps the resolved per-engine
  // `timeout` — the physical Buzz ceiling. On ANY throw AFTER reserving, refund
  // the CEILING (not 0) on ALL reservation keys and re-throw (refund-on-throw,
  // plan §7).
  let snapshot: ReturnType<typeof snapshotFromWorkflow>;
  // Hoisted out of the try so the post-submit spend-attribution closure (which
  // runs AFTER the try/catch) can read the REALIZED per-account debit —
  // `submitted` is a try-block `const` and is out of scope there. Mirrors the
  // txt2img path (~:3646).
  let realizedTransactions: Awaited<ReturnType<typeof submitWorkflow>>['transactions'];
  // The orchestrator's BASE cost, for the DARK author-fee observation. Hoisted
  // for the same reason, and read off the raw response rather than `snapshot`,
  // for the reason spelled out on the txt2img path.
  let realizedBaseCost: number | null = null;
  // `WorkflowCost.variable` — TRUE when the price is a CAP that may settle lower;
  // the author fee is skipped on one. Same hoist, same reason.
  let realizedPriceIsCap: boolean | null = null;
  // A runner attempt is sent only by the submit that moves it to `submitting`. Not moved (another
  // writer moved it, or the ledger failed): never sent.
  if (reservation.runner) {
    const { attemptId } = reservation.runner;
    // The move records the legs just reserved, so the sweeper and reconciler settle from the row.
    const legs: RunnerReservation = {
      buzzCapKey,
      consentBudgetKey: reservation.consent?.key ?? null,
      appSpendKey: appSpendReserve?.key ?? null,
      amount: Math.ceil(ceiling),
    };
    const moved = await ledgerDb()
      .then((db) =>
        transitionRunnerAttempt(db, attemptId, 'reserved', 'submitting', { reservation: legs })
      )
      .catch((error: unknown) => {
        logRunnerLedgerError('submitting', attemptId, error);
        return false;
      });
    if (!moved) {
      await refundAllLegs();
      if (genClaimKey) await releaseGenIdempotency(genClaimKey);
      throw new TRPCError({ code: 'CONFLICT', message: 'runner attempt is no longer reserved' });
    }
    reservation.runner.state = 'submitting';
  }

  // Captured just before the orchestrator submit → the server-side proxy for the
  // job's submit instant, so the settle-time wall-clock metric measures
  // submit→terminal-observation (incl. GPU queue-wait). Observability-only.
  const submittedAt = Date.now();
  try {
    // Stamp the SAME per-engine timeout the ceiling above was reserved against —
    // the timeout is the physical cap for that reservation (v1.1). For an inline
    // body that timeout IS the declared `maxBuzz`.
    const step = createBlockCustomComfyStep(stepInput, stepTimeoutSeconds);
    // Parameterized tags: emit the recipe id + 'customComfy' (NOT 'txt2img'),
    // preserving the `app-block:*` provenance tags the subqueue read depends on.
    const tags = buildWorkflowTags(claims, recipeId, 'customComfy');
    const submitted = await submitWorkflow({
      token,
      body: {
        steps: [step],
        tags,
        currencies,
        // Authoritative maturity clamp on the real submit — token-claim derived.
        ...outputRestrictions(capOutput, allowMatureContent),
        // Idempotency: a retry — the CLIENT's (same key) or `submitWorkflow`'s OWN
        // internal 3× retry of THIS call — collapses to the existing workflow on the
        // orchestrator → no second Buzz charge. Always present.
        externalId: blockExternalId,
        // Tips are billed on top of the step's runtime and are not in a runner's reservation.
        ...(runner ? { tips: { civitai: 0, creators: 0 } } : {}),
      },
    });
    snapshot = snapshotFromWorkflow(submitted, await resolveBlockOutputView(claims));
    realizedTransactions = submitted.transactions;
    realizedBaseCost = typeof submitted.cost?.base === 'number' ? submitted.cost.base : null;
    realizedPriceIsCap = submitted.cost?.variable === true;
  } catch (e) {
    if (reservation.runner && !isDefiniteOrchestratorSubmitRefusal(e)) {
      // Ambiguous: the orchestrator may have created and charged the workflow. Held, never
      // refunded: every leg keeps counting until the attempt is resolved by hand.
      const { attemptId } = reservation.runner;
      await ledgerDb()
        .then((db) => transitionRunnerAttempt(db, attemptId, 'submitting', 'unknown'))
        .catch((error: unknown) => logRunnerLedgerError('unknown', attemptId, error));
      logToAxiom({
        name: 'runner-attempt-unknown',
        type: 'error',
        payload: { attemptId, runId: runner?.runId },
        error: safeError(e),
      });
      throw e;
    }
    await refundAllLegs();
    // No resolved submit → no money moved; release the idempotency claim so a
    // genuine retry can re-run (orchestrator externalId dedupe still covers a retry
    // that DID create a workflow server-side despite a lost response).
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    throw e;
  }

  if (reservation.runner) {
    const { attemptId } = reservation.runner;
    const moved = await ledgerDb()
      .then((db) =>
        transitionRunnerAttempt(db, attemptId, 'submitting', 'submitted', {
          workflowId: snapshot.workflowId,
        })
      )
      .catch((error: unknown) => {
        logRunnerLedgerError('submitted', attemptId, error);
        return false;
      });
    // Lost to the sweeper, which moved it to `unknown` while the submit was in flight: adopt it.
    const adopted =
      !moved &&
      (await ledgerDb()
        .then((db) =>
          transitionRunnerAttempt(db, attemptId, 'unknown', 'submitted', {
            workflowId: snapshot.workflowId,
          })
        )
        .catch((error: unknown) => {
          logRunnerLedgerError('adopt', attemptId, error);
          return false;
        }));
    if (moved || adopted) {
      logToAxiom({
        name: 'runner-submit',
        type: 'info',
        payload: {
          outcome: 'submitted',
          runId: runner?.runId,
          attemptId,
          workflowId: snapshot.workflowId,
        },
      });
    }
    // Adopted: alarmed as the sweeper race. Unrecorded (neither move landed): the attempt stays in
    // its current state and keeps counting.
    if (!moved) {
      logToAxiom({
        name: adopted ? 'runner-attempt-adopted' : 'runner-attempt-unrecorded',
        type: 'error',
        payload: { attemptId, workflowId: snapshot.workflowId },
      });
    }
  }

  // A resolved submit is money-COMMITTED. Cache the terminal result under the
  // idempotency key BEFORE the (awaited) settle-record persist below, so a lost-
  // response retry replays it even if that persist throws. Best-effort.
  const genResult = { snapshot };
  if (genClaimKey) await finalizeGenIdempotency(genClaimKey, genResult);

  // ── Persist the settle record (AWAITED — see custom-comfy-settle.service). The
  // terminal poll/cancel hook reads it and refunds `ceiling - actual` on the
  // per-user daily + per-app + (when present) dev-session keys. Only for a REAL
  // orchestrator id (never the failed/whatif sentinels). The dev-session id is
  // included ONLY when a dev tunnel was reserved above (spread) — so a non-dev
  // submit persists the SAME record shape it did before (settle no-ops that leg).
  if (snapshot.workflowId && snapshot.workflowId !== 'failed' && snapshot.workflowId !== 'whatif') {
    // No settle record for a runner: the reconciler settles it from the attempt row, so a poll or
    // cancel of the same workflow (by another of the user's tokens) has nothing to settle.
    if (!runner) {
      await persistCustomComfySettle({
        workflowId: snapshot.workflowId,
        buzzCapKey,
        // The consent-budget leg, when the viewer set a per-app budget. Absent
        // otherwise, so the record shape is unchanged for everyone else.
        consentBudgetKey: reservation.consent?.key ?? null,
        appSpendKey: appSpendReserve?.key ?? null,
        ...(devSessionReserve ? { devSessionId: devSessionReserve.sessionId } : {}),
        ceiling,
        // Observability-only (per-engine runtime/cost at settle) — never affects the refund.
        engine,
        recipe: recipeId,
        submittedAt,
      });
    }
    // G6 — persistent output queue (best-effort, non-dev). Same posture as
    // txt2img so a customComfy gen rebuilds in listMyWorkflows on reload.
    if (claims.dev !== true) {
      const realWorkflowId = snapshot.workflowId;
      void (async () => {
        const { upsertBlockWorkflowOnSubmit } = await import(
          '~/server/services/blocks/block-workflows.service'
        );
        await upsertBlockWorkflowOnSubmit({
          workflowId: realWorkflowId,
          appBlockId: claims.appBlockId,
          blockInstanceId: claims.blockInstanceId,
          userId,
          status: snapshot.status,
          mountToken: mountTokenFor(claims, snapshotWorkflowCreatedAt(snapshot)),
        });
      })().catch(() => {
        /* best-effort: a failed queue write never breaks (or slows) submit */
      });
    }
  }

  // ── Durable audit + attribution (parity with the txt2img path ~:3725,3810).
  // The customComfy branch early-returned before these writes, so a successful
  // recipe generation billed real Buzz but left NO durable trail: no
  // per-user activity row (block_scope_invocations) and no spend basis
  // (block_spend_attribution). Both are ADDED here, server-derived from the
  // VERIFIED token claims (never client input), fire-and-forget with each
  // write's OWN try/catch so an audit failure can never add latency to — or
  // break — the already-billed submit response.

  // (1) block_scope_invocations — the per-user activity-feed row ("this app ran
  // a workflow on your behalf"). Fires UNCONDITIONALLY after the submit returns
  // (even a non-throwing 'failed' snapshot logs, mapped to a 500-ish code),
  // mirroring the txt2img call. The dev/ephemeral synthetic-app case (a
  // PRE-APPROVAL app carries a synthetic non-FK `appBlockId`) is handled INSIDE
  // recordScopeInvocation: `dev` routes the FK-failing insert to the
  // `appBlockId: null` + `synthetic_app_id` retry so the row persists.
  {
    const invocationCost = snapshot.cost?.total ?? ceiling;
    void (async () => {
      const { recordScopeInvocation } = await import(
        '~/server/services/blocks/user-app-surface.service'
      );
      await recordScopeInvocation({
        userId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        scope: 'ai:write:budgeted',
        // Templated, NOT `workflow:submit:<workflowId>` — `endpoint` is the
        // topEndpoints GROUP BY key and must stay bounded (see the txt2img call
        // site's note). The id moves to `detail.workflowId`.
        endpoint: 'workflow:submit',
        statusCode: snapshot.status === 'failed' ? 500 : 200,
        detail: {
          action: 'workflow.submit',
          amount: typeof invocationCost === 'number' ? -Math.abs(invocationCost) : undefined,
          outcome: snapshot.status === 'failed' ? 'failed' : 'ok',
          ...(snapshot.workflowId ? { workflowId: snapshot.workflowId } : {}),
        },
        // Dev token → route a synthetic non-FK appBlockId to the nullable-appBlockId
        // + synthetic_app_id path so the pre-approval audit row persists.
        dev: claims.dev === true,
        privateRun: claims.privateRun === true,
      });
    })().catch(() => {
      /* swallowed inside helper */
    });
  }

  // (2) block_spend_attribution — the spend basis (TRACK-ONLY, status='tracked'
  // / rate_card_version='unrated' / share=0). ⚠️ NOT an "author-bounty" basis
  // any more, and NOTHING backpays it: the platform-funded percentage bounty was
  // superseded by the additive, author-set, viewer-paid per-generation author fee
  // and its backpay rail was removed, so these rows are never confirmed or paid.
  // Their LIVE consumer is `app-analytics.service.ts`, which aggregates the table
  // for the app-owner dashboard — that is why the table is still written.
  // One row per generation that spends the viewer's Buzz,
  // server-derived from the verified block-JWT (appId/appBlockId/blockInstanceId
  // from the token, spender from `sub`, author looked up from the app's
  // OauthClient) — no client-supplied attribution, so it is forge-safe.
  // Idempotent on (workflowId, appBlockId), so a re-poll/retry can't
  // double-attribute. Reuses the SAME service the txt2img path uses; the
  // payout-safe currency basis (paid green/yellow vs free blue) is derived off
  // the REALIZED per-account debit so a future non-zero share only ever accrues
  // off the user's PAID portion. For a synthetic/ephemeral appId the OauthClient
  // lookup misses and the write is inert (caught below), matching txt2img.
  // customComfy carries no `sharedContentKey` (its wire body is
  // recipe+params `.strict()`), so the base track-row is written without it.
  //
  // Only on a REAL workflow id + non-failed status (a failed/whatif sentinel has
  // no generation to attribute), mirroring the txt2img guard.
  //
  // 🔴 SPEND ATTRIBUTION IS DELIBERATELY SKIPPED FOR THE 'whatif' SENTINEL ID ON
  // THIS PATH, AND THAT EXCLUSION IS A DEFENSIVE GUARD RATHER THAN AN ACTIVE
  // BEHAVIOUR CHANGE. The orchestrator stamps a server-minted id on every
  // workflow it returns, whatIf included, so `snapshot.workflowId` is never the
  // sentinel on this path and no attribution row is dropped today. The guard
  // exists so that IF the orchestrator ever returned an id-less workflow — which
  // its OpenAPI permits and its null-omitting serializer would make silent —
  // every viewer's submit would not collapse into one `recordSpendAttribution`
  // row keyed on a shared sentinel: that table is idempotent on (workflowId,
  // appBlockId), so the FIRST such submit would take the row and every later one
  // FROM ANY VIEWER would fold into it — cross-viewer rows in a payout-relevant
  // table. Skipping is the direction that writes no wrong row. This path charges
  // no author fee, so the fee's own argument for the exclusion — one shared
  // idempotency key and one UNIQUE accrual row across every viewer — is not what
  // applies here. Ledgered in `NO_FEE_PATHS` in
  // `src/server/services/__tests__/no-divergent-author-fee-base.test.ts`.
  const spendWorkflowId = snapshot.workflowId;
  if (
    spendWorkflowId &&
    spendWorkflowId !== 'failed' &&
    spendWorkflowId !== 'whatif' &&
    snapshot.status !== 'failed'
  ) {
    // 🔴 THIS PATH CHARGES NO AUTHOR FEE, AND THERE IS NO CALL HERE SAYING SO.
    // customComfy is POST-PAID: it takes no whatIf quote at all — its ceiling IS
    // the app's declared `maxBuzz`, stamped as the step timeout the orchestrator
    // physically enforces — so there is no pre-submit `cost.base` to price a fee
    // from and nothing is reserved for one.
    //
    // An earlier revision called `chargeBlockAuthorFee` here with
    // `reservedAuthorFeeBuzz: 0` so that "all four submit paths route their fee
    // through one function". That call returned `{charged:false,
    // reason:'not-reserved'}` at the function's first statement — before the flag
    // read, before the payee query, before any debit — on every single request,
    // forever. It could not do anything, and paying for it meant hoisting
    // `deriveBlockSpendBasis` out of the fire-and-forget attribution closure onto
    // the AWAITED request path to feed an argument the callee never reached. The
    // population is kept closed by the EXEMPT ledger in
    // `src/server/services/__tests__/no-divergent-author-fee-base.test.ts`, which
    // fails on growth AND shrink and carries the reason — the repo's existing
    // pattern for exactly this (`no-unguarded-billable-submit.test.ts`). Wiring a
    // fee here means giving this path a pre-submit base and dropping its
    // exemption in the same commit.
    void (async () => {
      const { recordSpendAttribution } = await import(
        '~/server/services/blocks/buzz-attribution.service'
      );
      const { buzzType, buzzAmount } = deriveBlockSpendBasis(
        realizedTransactions,
        isGreen,
        // Fall back to the realized snapshot cost (then the reserved ceiling)
        // when no paid debit is surfaced — the conservative FREE floor, which
        // isPayoutEligibleBuzz EXCLUDES → zero payable basis (anti-farming
        // preserved). "Bounty" here was the removed platform-funded rail; the
        // exclusion still holds, it just bounds the recorded basis now.
        snapshot.cost?.total ?? ceiling
      );
      await recordSpendAttribution({
        userId,
        buzzAmount,
        buzzType,
        workflowId: spendWorkflowId,
        appId: claims.appId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        privateRun: claims.privateRun === true,
        // customComfy is recipe-based (no single user-picked model to attribute).
        modelId: null,
        // customComfy has no sharedContentKey field (recipe+params only) → omit.
        sharedContentKey: null,
        // APP-FACING generation type — `customComfy:<registered recipe id>` on
        // the recipe arm, `customComfy:inline` on the inline one. Both arms
        // carry `kind: 'customComfy'`, so the COARSE key (everything before the
        // first colon, which is what the per-generation-type author fee looks
        // up) is identical for either; the arm and the recipe are the SUB-axis,
        // read off the body by the resolver. No arm branch is needed here —
        // `mode` and `recipe` are both on the body the wire schema already
        // parsed. Non-throwing: an unresolvable sub-axis degrades to the bare
        // `customComfy` key, an unresolvable body to NULL.
        generationType: resolveBlockGenerationType(body),
        // BASE generation cost for the DARK author-fee observation — `.base`,
        // never `.total` (which already carries licensing fees and tips) and
        // never `buzzAmount`. Same rule as the txt2img path.
        baseGenerationBuzz: realizedBaseCost,
        // …and whether that price is a CAP. True → no fee is computed, under its
        // own skip reason. Same rule, same single place, as the txt2img path.
        generationPriceIsCap: realizedPriceIsCap,
      });
    })().catch(() => {
      /* best-effort: a failed attribution write never breaks submit */
    });
  }

  // Same object already cached under the idempotency key (see genResult above).
  return genResult;
}

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks STEP-TYPE bridge (`kind: 'step'`) — estimate + submit handlers.
// RFC #3515 migration step 1.
//
// A `step` body carries `{ kind, step, params }` — NO model binding. Everything
// the capability needs lives in its REGISTRY ENTRY
// (`~/server/services/blocks/steps`): a bounded `.strict()` param schema, a pure
// builder, a declared BILLING MODE, and a declared MODERATION POSTURE.
//
// 🔴 THE DISPATCH RULE. These two handlers contain NO per-step branch and NO
// per-billing-mode branch. Both read `planStepSpend(entry, params)`, which
// dispatches on the entry's declared `billingMode` inside the registry module. Registering a capability
// touches one new file plus one registry line — never this router. If you find
// yourself adding `if (step.id === …)` or `if (billingMode === …)` here, the
// abstraction has been defeated and the RFC's whole premise with it.
//
// 🔴 THE MONEY RULE. A step submit runs the SAME cap belt every other spending
// kind runs — the per-user daily cap, the per-app aggregate `reserveAppSpend`
// (daily Buzz + velocity), and the dev-session backstop — reserved BEFORE the
// orchestrator submit and refunded on every non-committed exit. `kind: 'step'`
// must not be a money surface the guardrail cannot see; if it were, the
// `civitai_app_block_spend_cap_rejections_total` counter would not fire for it
// either, so the gap would also be invisible.
// ─────────────────────────────────────────────────────────────────────────────

type StepBody = Extract<BlockWorkflowBody, { kind: 'step' }>;
/** The PASS-THROUGH arm — carries an orchestrator `$type` + its native input. */
type PassThroughStepBody = Extract<StepBody, { $type: string }>;
/** The REGISTRY arm — names a registered capability by id. Unchanged. */
type RegistryStepBody = Exclude<StepBody, PassThroughStepBody>;

/**
 * Narrow a `kind:'step'` body to its PASS-THROUGH arm.
 *
 * 🔴 KEYED ON THE VALUE OF `step`, NOT `'step' in body`. The pass-through arm
 * declares `step: z.undefined().optional()`, so a body carrying `step` as an own key is a
 * LEGAL pass-through body (an SDK spreading an optional variable produces one,
 * and `undefined` survives superjson); a presence test routes it to
 * `resolveBlockStep`, which answers BAD_REQUEST. Same rule as
 * `isInlineComfyBody`.
 */
function isPassThroughStepBody(body: StepBody): body is PassThroughStepBody {
  return body.step === undefined;
}

/**
 * The failed snapshot every generation kind answers an own source still being scanned with
 * (`errorCode: 'source-scan-pending'`), or `null` for any other error, which the caller rethrows.
 * One place, so `kind:'textToImage'`, `kind:'step'` / `kind:'workflow'` and inline customComfy
 * cannot disagree about how a pending source reaches the app.
 */
function sourceScanPendingSnapshot(error: unknown): { snapshot: BlockWorkflowSnapshot } | null {
  if (!isAppSourcePendingError(error)) return null;
  return {
    snapshot: {
      workflowId: 'failed',
      status: 'failed',
      error: (error as TRPCError).message,
      errorCode: SOURCE_SCAN_PENDING_ERROR_CODE,
    } satisfies BlockWorkflowSnapshot,
  };
}

/** A text-to-image body's source image urls, both wire shapes. */
function textToImageSourceUrls(body: {
  sourceImage?: { url: string };
  sourceImages?: { url: string }[];
}) {
  return [body.sourceImage?.url, ...(body.sourceImages ?? []).map((image) => image.url)];
}

/** Every url a `kind:'step'` or `kind:'workflow'` body carries must pass the generation input gate. */
async function assertStepOrWorkflowInputsUsable(
  body: StepBody | Extract<BlockWorkflowBody, { kind: 'workflow' }>,
  claims: BlockClaims,
  {
    phase,
    confirmedSubmit = false,
  }: {
    phase: GenerationInputPhase;
    /** A confirmed step's submit: its own, stricter token gate and refusal run instead. */
    confirmedSubmit?: boolean;
  }
) {
  // The arm's own token checks first: a caller refused those never pays for the walk below.
  const userId = confirmedSubmit
    ? parseSubjectUserId(claims.sub)
    : await assertStepRequestAllowed(claims);
  if (userId == null) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'step requires authenticated viewer' });
  }
  const [entry, inputs] =
    body.kind === 'workflow'
      ? (['appBlocksWorkflow', [body.steps.map((step) => step.input), body.arguments]] as const)
      : isPassThroughStepBody(body)
      ? (['appBlocksPassThrough', body.input] as const)
      : (['appBlocksStep', body.params] as const);
  // A registry step declares free text in its params (`freeTextParamPaths`, pinned against its
  // param schema); a lone pass-through step by its `$type`. A workflow is read whole: there any
  // step can `$ref` any field, so a link in a text field may be wired into an image input.
  const freeTextPaths =
    body.kind === 'workflow'
      ? undefined
      : isPassThroughStepBody(body)
      ? PASS_THROUGH_FREE_TEXT_PATHS.get(foldStepTypeCase(body.$type))
      : getStep(body.step)?.freeTextParamPaths;
  const { urls, tooDeep, tooLarge } = opaqueInputUrlsIn(inputs, freeTextPaths);
  if (tooDeep) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'step input nests too deeply' });
  }
  if (tooLarge) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'step input is too large to check' });
  }
  try {
    await assertGenerationInputsUsable({
      urls,
      userId,
      entry,
      isApiCaller: false,
      opaqueInput: true,
      appBlockLog: { appBlockId: claims.appBlockId, stepTypes: bodyStepTypes(body), phase },
    });
  } catch (error) {
    const pending = sourceScanPendingSnapshot(error);
    if (!pending) throw error;
    return pending;
  }
}

/**
 * The source images an inline customComfy graph reads must pass the app-block source gate. Read
 * the whole graph: a node may link a text field into an image input. A pending source returns
 * the failed snapshot; anything else throws.
 */
async function checkInlineComfySources(opts: {
  graph: ComfyGraph;
  userId: number;
  claims: BlockClaims;
  phase: GenerationInputPhase;
}): Promise<{ snapshot: BlockWorkflowSnapshot } | null> {
  const { urls, tooDeep, tooLarge } = opaqueInputUrlsIn(opts.graph);
  if (tooDeep) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'workflow graph nests too deeply' });
  }
  if (tooLarge) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'workflow graph is too large to check' });
  }
  try {
    await assertGenerationInputsUsable({
      urls,
      userId: opts.userId,
      entry: 'appBlocksInlineComfy',
      isApiCaller: false,
      opaqueInput: true,
      appBlockLog: {
        appBlockId: opts.claims.appBlockId,
        stepTypes: 'customComfy',
        phase: opts.phase,
      },
    });
  } catch (error) {
    const pending = sourceScanPendingSnapshot(error);
    if (!pending) throw error;
    return pending;
  }
  return null;
}

/** The step types a body runs, for a log line: a registry step's id, else each `$type`. */
function bodyStepTypes(body: StepBody | Extract<BlockWorkflowBody, { kind: 'workflow' }>) {
  if (body.kind === 'step' && !isPassThroughStepBody(body)) return body.step;
  const steps = body.kind === 'workflow' ? body.steps : [body];
  return steps.map((step) => foldStepTypeCase(step.$type)).join(',');
}

/**
 * Free-text fields of a pass-through step's orchestrator input, by case-folded `$type`: text the
 * orchestrator never fetches (message text, tool schemas). A media part beside them is still read.
 */
const PASS_THROUGH_FREE_TEXT_PATHS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'chatcompletion',
    [
      'messages[].content',
      'messages[].tool_calls.**',
      'tools[].function.**',
      'tools[].parameters.**',
    ],
  ],
]);

/**
 * Settle-time observability labels for a pass-through submit.
 *
 * CONSTANT, never the submitted `$type` — `civitai_app_block_customcomfy_*` is
 * labelled by these and the `$type` set is open by construction on this arm, so
 * labelling by it would let an app grow the metric's cardinality at will. Same
 * reasoning (and same shape) as `INLINE_ENGINE_LABEL` / `INLINE_RECIPE_LABEL`.
 */
const PASS_THROUGH_ENGINE_LABEL = 'passthrough';
const PASS_THROUGH_RECIPE_LABEL = '__passthrough__';

/**
 * THE denylist call for the pass-through arm, shared by the estimate and the
 * submit so a caller can never probe a `$type` it may not run.
 *
 * 🔴 RE-THROWN AS `FORBIDDEN` WITH THE ORIGINAL AS `cause`, not swallowed and not
 * left raw. Raw, tRPC's `getTRPCErrorFromUnknown` maps an unrecognized throw to
 * INTERNAL_SERVER_ERROR (see `parseStepParams` for the same measurement), so a
 * correct refusal would read as a platform fault. Converted without `cause`, the
 * refusal becomes indistinguishable from every other FORBIDDEN on this path —
 * and a test asserting "the denylist refused it" would really be asserting
 * "something refused it", which stays green after the denylist is deleted. The
 * `cause` is what keeps that test honest; it is the reason
 * `PlatformInternalStepTypeError` is its own class.
 */
function assertPassThroughStepTypeAllowed($type: string, input: unknown): void {
  // `null` is a `repeat` whose nested step cannot be read for certain; refused
  // rather than checked in part.
  const stepTypes = collectBlockStepTypes($type, input);
  if (stepTypes === null) throw new TRPCError({ code: 'BAD_REQUEST', message: REPEAT_SHAPE_ERROR });
  try {
    for (const stepType of stepTypes) assertStepTypeAllowed(stepType, 'block pass-through step');
  } catch (e) {
    if (e instanceof PlatformInternalStepTypeError) {
      throw new TRPCError({ code: 'FORBIDDEN', message: e.message, cause: e });
    }
    throw e;
  }
  // This arm's body has no `arguments`, so there is nothing a `repeat` may iterate.
  const unbounded = repeatUnboundedProblem($type, input, undefined);
  if (unbounded) throw new TRPCError({ code: 'BAD_REQUEST', message: unbounded });
  const writeTarget = writeTargetProblem(input);
  if (writeTarget) throw new TRPCError({ code: 'BAD_REQUEST', message: writeTarget });
  const chatImages = chatImageModalityProblem($type, input);
  if (chatImages) throw new TRPCError({ code: 'BAD_REQUEST', message: chatImages });
}

/**
 * Build the orchestrator step a pass-through body submits.
 *
 * 🔴 `input` IS FORWARDED UNMODIFIED — no merge, no defaulting, no server-owned
 * key. Pinned byte-for-byte on BOTH the quote and the submit in
 * `src/server/routers/__tests__/blocks.router.workflow.test.ts`.
 *
 * ⚠️ A DRAFT OF THIS LINE CLAIMED THE TEST PINS IT "BY REFERENCE IDENTITY, so a
 * spread cannot pass". It does not, and a `{ ...body.input }` mutant SURVIVED
 * the whole suite — correctly, because a shallow spread of this object is
 * observationally identical (same keys, same nested references, same JSON). Do
 * not re-add that claim. What the identity assertion in that suite DOES pin is
 * that the quote and the submit hold ONE step object, which is what makes
 * "the quote priced the same work" true; building the step twice kills it.
 *
 * No `timeout` is stamped here; see `stampUnquotedTimeout`.
 */
function buildPassThroughOrchestratorStep(body: PassThroughStepBody): {
  $type: string;
  name: string;
  input: Record<string, unknown>;
  timeout?: string;
} {
  return {
    $type: body.$type,
    name: BLOCK_STEP_NAME,
    input: body.input,
  };
}

/**
 * Stamp the timeout for a step the orchestrator would not quote, where it is
 * the only bound on spend. A quoted step is bounded by its quote instead.
 *
 * 🔴 Mutates the one step object rather than returning a copy: the quote and
 * the submit must hold the same reference, asserted in
 * `blocks.router.workflow.test.ts`.
 */
function stampUnquotedTimeout(
  step: ReturnType<typeof buildPassThroughOrchestratorStep>,
  maxBuzz: number
): void {
  step.timeout = formatStepTimeout(maxBuzz);
}

/**
 * The refusal for a training `$type` the orchestrator would not quote, or `null`
 * when the step may proceed. Shared by the estimate and the submit of the
 * pass-through and multi-step arms, so none can disagree about which steps are
 * refused.
 *
 * A training run takes far longer than the timeout the no-quote fallback stamps
 * (`stampUnquotedTimeout`), which would cancel the run partway through. Refusing up front lets the block retry
 * once a quote is available.
 *
 * The snapshot carries no `cost`: there is no price to show, and a ceiling is
 * not one.
 */
function refuseUnquotedTraining(
  stepType: string,
  quote: PassThroughQuote
): { snapshot: BlockWorkflowSnapshot } | null {
  // The CALLER-supplied `$type`, so matched case-insensitively (see
  // `isTrainingStepTypeIgnoringCase`).
  if (quote.quotedBuzz !== null || !isTrainingStepTypeIgnoringCase(stepType)) return null;
  return {
    snapshot: { workflowId: 'failed', status: 'failed', ...unquotedTrainingRefusal(quote.failure) },
  };
}

/**
 * Resolve the registry entry from the (schema-gated) `step` id. The wire
 * schema's `z.enum(REGISTERED_STEP_IDS)` already rejected any unregistered id at
 * the union, so this never returns undefined for a schema-valid body — the
 * guard is defense-in-depth against a registry/schema desync. Fail closed.
 */
function resolveBlockStep(body: RegistryStepBody) {
  const step = getStep(body.step);
  if (!step) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'unknown step type' });
  }
  return step;
}

/**
 * Parse a step's params against its own `.strict()` schema, as a CALLER error.
 *
 * 🔴 `paramSchema.parse()` throws a raw `ZodError` from inside the resolver, and
 * tRPC's `getTRPCErrorFromUnknown` maps an unrecognized throw to
 * INTERNAL_SERVER_ERROR — verified by execution, not assumed. So an app author
 * sending an out-of-range `targetWidth` got a 500. This surface is entirely
 * app-author-driven: routine iteration against the param contract would have
 * registered as a server-error rate, burying real 5xx in developer typos.
 *
 * `safeParse` + an explicit BAD_REQUEST makes the caller error a caller error.
 * The zod message is included because the app author is the one who has to fix
 * it, and the params are the app's OWN input — nothing server-side is disclosed.
 */
function parseStepParams(step: ReturnType<typeof resolveBlockStep>, raw: unknown) {
  const parsed = step.paramSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `invalid params for step '${step.id}': ${parsed.error.message}`,
    });
  }
  return parsed.data;
}

/**
 * The gates every step request passes before anything else happens, in the same
 * order and with the same fail-closed posture as the customComfy handlers.
 * Shared by estimate and submit so the two can never drift — a gate that holds
 * on submit but not on estimate lets a caller probe what it may not run.
 *
 * PAGE-ONLY in v1, mirroring `customComfy`. A registry step carries no model
 * binding, so a MODEL token has nothing to bind it to; rejecting it is the
 * conservative direction and widening later is not a wire change.
 */
async function assertStepRequestAllowed(claims: BlockClaims): Promise<number> {
  if (!isPageToken(claims)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'registry steps are page-only' });
  }
  // CONSENT gate — shared by estimate AND submit (that is this helper's whole
  // reason to exist), so a caller can never probe a step price it may not run.
  // DEFENSE-IN-DEPTH TODAY: both callers reach here only from procedures that have
  // already rejected a token missing `ai:write:budgeted`, so this line is not
  // reachable with the scope absent — see estimateCustomComfyWorkflow for why it
  // is written anyway, and why it must not be reported as closing a gap.
  if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
  }
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'step requires authenticated viewer' });
  }
  await assertAppBlocksEnabledForTokenUser(userId);
  return userId;
}

/**
 * Build the orchestrator step this registry entry will actually submit, and
 * re-assert on the BUILT value the two properties the registry could only check
 * at load time, then hold it to the step position rule every app-built step
 * gets (`assertStepPositionsAllowed`).
 *
 * 🔴 SHARED BY THE QUOTE AND THE SUBMIT ON PURPOSE. Both the estimate's
 * `whatif:true` quote and the real submit go through here, so neither can be
 * given a step the other would have refused. Extracting it is what makes
 * "estimate quotes what submit bills" a property of the code rather than of two
 * call sites staying in step.
 *
 * 🔴 BUT THIS IS NO LONGER A PURE FUNCTION, SO "THE TWO CAN NEVER PRICE
 * DIFFERENT THINGS" IS NOT THE STRUCTURAL GUARANTEE IT READS AS. The estimate
 * (`estimateStepWorkflow`) and the submit (`submitStepWorkflow`) are SEPARATE
 * requests, each calling this helper once. `chat-completion`'s `buildStep`
 * emits a fresh per-submit `seed` (see its `CHAT_COMPLETION_SEED_EXCLUSIVE_MAX`
 * for why), so the two requests build steps that DIFFER in that field.
 *
 * The guarantee still holds today, but it now rests on an ORCHESTRATOR fact
 * that nothing in this repo pins: chat-completion is priced from a token
 * estimate and the price does not depend on the seed. **If the orchestrator
 * ever prices a dedupe-eligible step cheaper — an obvious optimisation for a
 * content-addressed store — the estimate would quote one seed's price and the
 * submit reserve another's, and nothing here would go red.** Any future
 * `buildStep` that varies a PRICED field breaks this outright. Keep
 * per-request variation confined to fields the quote cannot see.
 */
async function buildStepOrchestratorStep(
  step: ReturnType<typeof resolveBlockStep>,
  params: unknown,
  plan: Pick<ReturnType<typeof planStepSpend>, 'stepTimeoutSeconds'>,
  auth: { claims: BlockClaims; userId: number }
) {
  const built = step.buildStep(params);

  // ── STEP IDENTITY, re-asserted at REQUEST time on the value actually
  // submitted. Same shape and same reason as the entitlement re-assert below,
  // on the axis every `$type`-keyed guard depends on.
  //
  // 🔴 WHY IT IS NEEDED DESPITE CLAUSE 7a. The registry's load-time check
  // asserts `buildStep(canonicalParamsFor(v)).$type === orchestratorType` for
  // each variant — the CANONICAL params. A `buildStep` that switches its
  // `$type` ON PARAMS therefore registers cleanly and diverges only at request
  // time, when the untrusted iframe supplies the params that flip it. That is
  // not hypothetical: it was demonstrated by execution in review against the
  // load-time check alone.
  //
  // What that buys an attacker without this clause is the whole point:
  // `runStepModeration` (above) dispatches on the DECLARED posture, so a step
  // declaring `'none'` that builds a text-producing `$type` reaches the
  // orchestrator with no audit — the exact shape the registry's posture gate
  // exists to prevent. Load time proved a property of one fixed input; this
  // proves it of THIS input.
  //
  // Placed before the quote and before every reservation, so a rejection costs
  // no orchestrator call and has nothing to refund.
  if (built.$type !== step.orchestratorType) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        `step '${step.id}' declares orchestratorType '${step.orchestratorType}' but the ` +
        `submitted step is '${built.$type}' — every $type-keyed guard, including the ` +
        'moderation-posture constraint, was evaluated against a type this step does not submit',
    });
  }

  // ── ENTITLEMENT posture, re-asserted at REQUEST time on the value actually
  // submitted. Mirrors the `moderationPosture` re-assertion above, on the axis
  // this PR's own triage named as the real risk (`imageUpscaler` was
  // disqualified precisely because its `model` field takes an arbitrary AIR
  // URN).
  //
  // 🔴 WHY IT IS NEEDED DESPITE CLAUSE 7. The registry's load-time AIR probe
  // (clause 7) scans `buildStep(canonicalParamsFor(v))` — the CANONICAL params.
  // An entry whose AIR-bearing field is OPTIONAL and absent from its canonical
  // params therefore registers cleanly, and at request time `buildStep` forwards
  // whatever the untrusted iframe sent straight into the submitted input. Load
  // time proved a property of one fixed input; this proves it of THIS input.
  // Without it, `resourcePolicy` was enforced at registry load only — a
  // review-process guard, not a runtime one — while `moderationPosture` was
  // enforced at both.
  //
  // Placed before the quote and before every reservation, so a rejection here
  // costs no orchestrator call and has nothing to refund.
  //
  // FAIL-CLOSED DIRECTION, stated honestly: the scan is a substring test for
  // `urn:air:` anywhere in the built input, so a param that merely EMBEDS that
  // literal (e.g. a Civitai-hosted image URL whose path contains it) is rejected
  // too. That is a false positive, and it is the direction we want — refusing a
  // pathological url costs a caller one bounced request; forwarding an
  // unentitled AIR costs the entitlement belt.
  //
  // 🔴 THAT COST SENTENCE WAS WRITTEN WHEN EVERY SCANNED STRING WAS A URL THE
  // APP CONSTRUCTS, AND IT NO LONGER DESCRIBES EVERY ENTRY. `chat-completion`
  // (registered later) submits `messages[].content` — free prose an END USER
  // typed — and that prose is the ONLY attacker-controlled string in its built
  // input; `model` is `z.enum`-bounded and every key is a fixed literal. So for
  // that entry this guard reduces exactly to "reject any chat message
  // containing the literal `urn:air:`", and the bounced request is the user's
  // message rather than the app's own url. The guard is KEPT anyway — see the
  // FALSE-POSITIVE SURFACE section in `chat-completion.step.ts` for the
  // orchestrator-side evidence that such prose is inert today, why that
  // evidence is not sufficient to scope the scan, and the app-side workaround.
  // What changed here is only the MESSAGE: it used to assert the submitted step
  // "carries an AIR reference", which is FALSE for prose — the caller typed a
  // fragment, not a reference — so the rejection read as a platform bug rather
  // than as something the app can fix in its own payload.
  //
  // "Anywhere" covers object KEYS as well as values — the orchestrator's own
  // `additionalNetworks` / `WorkflowCost.fees` shapes are AIR-KEYED maps, and
  // the scan used to recurse over `Object.values` only. See
  // `containsAirReference` for the mechanism and the depth cap that keeps the
  // scan total.
  if (step.resourcePolicy.kind === 'none' && containsAirReference(built.input)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message:
        `step '${step.id}' declares resourcePolicy 'none' but the submitted step contains the ` +
        `literal text '${AIR_URN_PREFIX}' — a step that reaches an AIR resource bypasses the ` +
        'generation-graph entitlement belt. The check is a case-insensitive SUBSTRING scan ' +
        'over every string, array element, object value AND object key in the step input; it ' +
        'does not parse, so a value that merely EMBEDS that literal — a url whose path ' +
        'contains it, or free text a user typed — is rejected too. That is the deliberate ' +
        'fail-closed direction: strip or escape the literal in the params you submit.',
    });
  }

  await assertStepPositionsAllowed(auth.claims, auth.userId, [
    { $type: built.$type, input: built.input },
  ]);

  return {
    $type: built.$type,
    name: BLOCK_STEP_NAME,
    ...(plan.stepTimeoutSeconds !== null
      ? { timeout: formatStepTimeout(plan.stepTimeoutSeconds) }
      : {}),
    input: built.input,
  };
}

/**
 * STEP ESTIMATE. Quotes the ORCHESTRATOR; with no quote it is a failed snapshot
 * with no `cost` and an `errorCode` naming the cause (`step_quote_*`), never the
 * declared estimate shown as a price.
 *
 * 🔴 THIS USED TO RETURN THE DECLARED CONSTANT AND NEVER ASK ANYONE, AND THAT
 * WAS THE BUG. `kind: 'step'` was the only branch of `estimateWorkflow` that did
 * not whatif — `customComfy` returns a server-authored display estimate because
 * a fixed recipe has no whatif-able cost, and `textToImage` quotes. The step
 * branch quoted a number the platform had merely asserted, so a block was SHOWN
 * one price and CHARGED another, with nothing anywhere that re-measured the
 * assertion.
 *
 * MEASURED 2026-08-27. `chat-completion` declares
 * `CHAT_COMPLETION_PRICE_BUZZ = 1`, and its header claimed `cost.total = 1` had
 * been measured "for every model in `CHAT_COMPLETION_MODELS` and for `maxTokens`
 * from 1 to 200,000". `whatif` quotes against the live orchestrator refuted
 * that: the real price is several times the constant for an ordinary
 * conversation, differs per model, and rises with `maxTokens`. The orchestrator
 * prices a third-party chat model per token and floors it at 1 — so the declared
 * constant is that floor, not a price, and NO constant could have been right.
 * Real sends were being charged the live price while a published store listing
 * quoted the constant. Figures and derivation: the internal tracker.
 *
 * The SUBMIT handles a missing quote its own way and is unchanged: a thrown quote
 * propagates, and an answer without a price is a failed snapshot carrying the
 * declared price as `cost` and no `errorCode`.
 *
 * Fail-closed on an out-of-bounds param (BAD_REQUEST via `parseStepParams`),
 * exactly as submit does — the same `.strict()` schema runs on both paths.
 *
 * 🔴 AND fail-closed on an out-of-set VARIANT, which it previously was not.
 * `resolveStepVariant` throws on a resolution outside the entry's declared
 * `variants` here exactly as it does on submit. Before that bound existed the two paths disagreed: for an entry
 * whose variant is its model, an out-of-set model returned HTTP 200 with
 * `cost: { total: undefined }` here while the submit threw — estimate/submit
 * drift on the surface whose entire job is to predict the submit.
 *
 * 🔴 THE QUOTE IS BUILT BY THE SAME HELPER THE SUBMIT USES
 * (`buildStepOrchestratorStep`), so the `$type` and entitlement re-asserts run on
 * this path too, they REFUSE here exactly as they refuse on submit, and the two
 * can never price different steps. It is one extra orchestrator round-trip per
 * estimate, on a surface already restricted to app developers by
 * `assertStepRequestAllowed`; that call is bounded by the orchestrator client's
 * own whatIf attempt timeout and retry budget.
 */
async function estimateStepWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: RegistryStepBody;
}) {
  const { ctx, claims, body } = opts;
  const userId = await assertStepRequestAllowed(claims);
  const step = resolveBlockStep(body);
  const params = parseStepParams(step, body.params);
  const variant = resolveStepVariant(step, params);

  // ── BUILT HERE, OUTSIDE THE QUOTE'S CATCH, SO ITS REFUSALS PROPAGATE. ───────
  //
  // 🔴 THIS WAS A REAL DEFECT WHEN THE BUILD SAT INSIDE `quoteStepBuzz`'s `try`.
  // `buildStepOrchestratorStep` throws FORBIDDEN on a `$type` divergence and on
  // an AIR reference in the built input — the two request-time re-asserts — and
  // a blanket catch turned both into "no quote", so the estimate answered
  // HTTP 200 with the declared price for a body the submit refuses outright.
  // Measured: `content: "what does urn:air: mean?"` → estimate 200 `{total: 1}`,
  // submit FORBIDDEN. That is estimate/submit drift on the surface whose entire
  // job is to predict the submit, and the number it fell back to was exactly the
  // misleading `1` this change exists to stop showing.
  //
  // These throws are DETERMINISTIC — the same params refuse identically on both
  // paths — so surfacing them is what makes the estimate honest. A failed
  // orchestrator ROUND-TRIP becomes a coded `step_quote_*` snapshot instead.
  const plan = planStepSpend(step, params, variant);
  const orchestratorStep = await buildStepOrchestratorStep(step, params, plan, { claims, userId });
  // The submit's own call, so the estimate prices the order the submit drains.
  const currencies = resolveBlockCurrenciesForAccount(
    resolveBlockMaturity(claims).isGreen,
    body.accountType
  );

  const stepQuote = await quoteStepBuzz({
    ctx,
    claims,
    step,
    orchestratorStep,
    userId,
    callerText: JSON.stringify(body.params),
    currencies,
  });
  if (stepQuote.quotedBuzz === null) {
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        ...unquotedStepEstimateRefusal(stepQuote.failure),
      },
    };
  }
  const { quotedBuzz, whatIfResult } = stepQuote;

  // 🔴 NEVER SHOW LESS THAN THE SUBMIT WILL RESERVE. The submit gates and
  // reserves `max(Math.ceil(plan.reserveBuzz), quotedBuzz)`, so an estimate that
  // merely preferred the quote would under-display whenever the quote falls
  // below the floor — the one direction a block cannot defend against.
  //
  // 🔴 THE FLOOR IS THE SUBMIT'S OWN, NOT the entry's display estimate — they
  // are DIFFERENT DERIVATIONS and only one of them binds. `step.estimateBuzz` is
  // params-driven and un-ceiled; the submit reserves `Math.ceil(plan.reserveBuzz)`,
  // i.e. variant-driven and ceiled.
  // Registry load asserts the two agree only at CANONICAL params
  // (`steps/index.ts` — `estimateBuzz(canonicalParamsFor(v)) === priceForVariant(v)`)
  // and nothing re-checks it at request time, so an entry whose `estimateBuzz`
  // varies with params — the interface permits it — can answer 1 where
  // `priceForVariant` is 5. Flooring on the estimate's value would then
  // under-display by 4: the exact hazard this line exists to close,
  // reintroduced through the other operand.
  //
  // So this computes the SAME expression the submit does. "The estimate is never
  // below what the submit reserves" is then a property of the code, not of an
  // invariant that holds only at canonical params.
  const submitFloorBuzz = Math.ceil(plan.reserveBuzz);
  const shownGenerationBuzz = Math.max(submitFloorBuzz, quotedBuzz);

  // ── 🔴 DISCLOSING QUOTE — the step arm's half of the same correction made on
  //    the txt2img estimate. See the long note at that site for why the payee
  //    lookup is accepted, what this number is (a quote, not a price lock), and
  //    why the TOTAL is corrected rather than an itemised field added.
  //
  // 🔴 `generationType: step.id` — byte-identical to `submitStepWorkflow`'s own
  // quote. The registered STEP ID is the fee's lookup key on this path, and it
  // is what makes `chat-completion`'s 0/0 override apply to the disclosure
  // exactly as it applies to the charge. Resolving it any other way here would
  // price the disclosure under a different key than the charge.
  //
  // ⚠️ THE FLOOR IS A GENERATION-SIDE FLOOR AND THE FEE IS ADDED OUTSIDE IT.
  // `max(submitFloorBuzz, quoted)` is the submit's own GENERATION reservation
  // expression; the submit then adds its fee to that same expression
  // (`reserveBuzz = reserveGenerationBuzz + reservedAuthorFeeBuzz`). Folding the
  // fee inside the `max` would let a large fee be swallowed by the floor and
  // under-display.
  const authorFeeQuote = await quoteBlockAuthorFee({
    baseGenerationBuzz: whatIfResult.cost?.base,
    priceIsCap: whatIfResult.cost?.variable,
    generationType: step.id,
    appId: claims.appId,
    viewerUserId: userId,
    workflowLabel: BLOCK_AUTHOR_FEE_ESTIMATE_LABEL,
    privateRun: claims.privateRun === true,
    // Unbounded surface — see the flag's own note on `quoteBlockAuthorFee`.
    suppressQuoteLogs: true,
  });
  // One local feeds both the sum and `cost.authorFee`, so they cannot disagree.
  const shownAuthorFeeBuzz = authorFeeQuote.charge ? authorFeeQuote.feeBuzz : 0;
  const shownBuzz = shownGenerationBuzz + shownAuthorFeeBuzz;

  return {
    snapshot: {
      // Non-empty sentinel: the SDK's inbound validator drops empty-workflowId
      // snapshots. The block treats estimate as a cost quote and never polls it.
      workflowId: 'wf_estimate',
      status: 'pending' as const,
      // `quoted` is the orchestrator's GENERATION quote, un-floored and without the
      // fee — so an app can tell the price from the reservation when the floor wins.
      cost: { total: shownBuzz, authorFee: shownAuthorFeeBuzz, quoted: quotedBuzz },
    },
  };
}

/**
 * The orchestrator's live price for an ALREADY-BUILT step, or a `null` price and
 * why it could not be had.
 *
 * Takes the built step rather than building it, so the caller's deterministic
 * refusals stay outside this catch — see the note at the build site. What IS
 * caught here is token mint and the orchestrator round-trip, classified by
 * `classifyQuoteFailure` so the estimate can tell the block which cause it was.
 * The SUBMIT path runs its own quote and does NOT catch.
 *
 * 🔴 EVERY OUTCOME IS COUNTED, INCLUDING THE FAILED ONE. The pair is
 * deliberate: `estimate_absent` alone is unreadable, because a flat zero cannot
 * be told apart from an estimate path that never runs. Read the ratio.
 *
 * No `externalId` on the quote, mirroring the submit's whatIf preflight and the
 * txt2img one: the idempotency key belongs to a real submit only.
 *
 * 🔴 MODERATION IS DELIBERATELY *NOT* RUN HERE, and that is not an oversight of
 * the shared build. `runStepModeration` is a submit-path gate: it exists to keep
 * unaudited content off the EXECUTION path, and a `whatif` executes nothing and
 * publishes nothing. Every registered entry today is `'none'` (`convert-image`)
 * or `'textOutput'` (`chat-completion`, output-phase only), so nothing is skipped
 * in practice. 🔴 A future `'promptAudit'` entry changes that — its prompt would
 * reach the orchestrator unaudited on this path — so an entry declaring an
 * INPUT-phase posture must either audit here or be excluded from quoting.
 */
async function quoteStepBuzz(opts: {
  ctx: Context;
  claims: BlockClaims;
  step: ReturnType<typeof resolveBlockStep>;
  orchestratorStep: Awaited<ReturnType<typeof buildStepOrchestratorStep>>;
  userId: number;
  /** The caller's own submitted params, serialized — see `classifyQuoteFailure`. */
  callerText: string;
  /**
   * Resolved by the CALLER, outside this catch: a disallowed `accountType` is a
   * BAD_REQUEST, and inside the catch it would become "no quote".
   */
  currencies: BlockCurrencies;
}): Promise<
  | { quotedBuzz: number; whatIfResult: Awaited<ReturnType<typeof submitWorkflow>> }
  | { quotedBuzz: null; failure: PassThroughQuoteFailure }
> {
  const { ctx, claims, step, orchestratorStep, userId, callerText, currencies } = opts;
  try {
    const { allowMatureContent } = resolveBlockMaturity(claims);
    const token = await getOrchestratorToken(userId, ctx);
    const quote = await submitWorkflow({
      token,
      body: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        steps: [orchestratorStep as any],
        tags: buildWorkflowTags(claims, step.id, 'step'),
        currencies,
        ...(allowMatureContent === false ? { allowMatureContent: false } : {}),
      },
      query: { whatif: true },
    });
    const total = quote.cost?.total;
    if (typeof total !== 'number' || !Number.isFinite(total)) {
      recordStepPriceCheck(step.id, 'estimate_absent');
      return { quotedBuzz: null, failure: { kind: 'unpriced' } };
    }
    recordStepPriceCheck(step.id, 'estimate_quoted');
    // 🔴 THE WHOLE RESPONSE, NOT JUST THE ROUNDED TOTAL. The caller prices the
    // AUTHOR FEE off `cost.base` / `cost.variable`, and those are exactly the
    // two fields a `number` return threw away — which is why this path could not
    // disclose the fee before. `cost.total` alone is the wrong basis: the fee is
    // a percentage of BASE, and `total` already carries per-resource licensing
    // fees, the lineage fee and tips (see `no-divergent-author-fee-base`).
    return { quotedBuzz: Math.ceil(total), whatIfResult: quote };
  } catch (e) {
    recordStepPriceCheck(step.id, 'estimate_absent');
    return { quotedBuzz: null, failure: classifyQuoteFailure(e, callerText) };
  }
}

/**
 * STEP SUBMIT. Order: gates → per-step `.strict()` param parse → moderation
 * posture → spend plan (dispatched on billing mode) → static budget gate →
 * idempotency claim → reserve on the per-user cap → reserve on the PER-APP cap
 * → reserve on the dev-session cap → build + submit → settle bookkeeping →
 * durable audit + attribution.
 *
 * Over-cap / rejections return a failed-shape snapshot (recoverable by the
 * block); a throw AFTER reserving refunds every reservation.
 */
async function submitStepWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: RegistryStepBody;
  /** OPTIONAL client idempotency key → orchestrator externalId. */
  idempotencyKey?: string;
}) {
  const { ctx, claims, body, idempotencyKey } = opts;

  // Namespaced idempotency externalId — ALWAYS SET, same as the other kinds: a
  // server-minted `bls<uuid>` when the block sends no key, so `submitWorkflow`'s
  // own 3× retry of the real submit can never create (and charge for) a second
  // workflow after a 502/504. Minted ONCE here — the body built below is the
  // object the retry wrapper reuses across attempts.
  const blockExternalId = idempotencyKey
    ? composeBlockExternalId(claims.appBlockId, idempotencyKey)
    : mintServerBlockExternalId();

  const userId = await assertStepRequestAllowed(claims);
  // The outer proc already gated this, but re-narrow here (defense-in-depth) so
  // `buzzBudget` is a positive number the static gate can compare against.
  if (typeof claims.buzzBudget !== 'number' || claims.buzzBudget <= 0) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block token missing budget' });
  }

  const step = resolveBlockStep(body);
  // The registry entry's OWN `.strict()` schema is the real param contract (the
  // wire schema only gated the `step` id). An unknown param is REJECTED here,
  // never silently dropped — enforced for every registered entry at registry
  // load. An invalid param is a BAD_REQUEST → fail-closed.
  const params = parseStepParams(step, body.params);

  // NOTE: no UNCONDITIONAL `getBlockSessionUser` call here. A registry step
  // carries no model binding, no checkpoint resolution and no entitlement belt,
  // so a `'none'`-posture step reads nothing about the session user — fetching
  // one cost a `getUserById` per submit for a value that was never used. A
  // posture that DOES audit needs `isModerator`, so it is passed below as a
  // THUNK: only a handler that reads it pays for the round-trip, and this
  // function keeps no per-posture branch.
  const { allowMatureContent, isGreen } = resolveBlockMaturity(claims);
  // The viewer's pick (`body.accountType`) goes first, the rest of the
  // domain-allowed set stays as fallback; absent → Auto (blue-first). A pick
  // outside the set is a BAD_REQUEST here, before any quote or reservation.
  const currencies = resolveBlockCurrenciesForAccount(isGreen, body.accountType);

  // ── MODERATION POSTURE — dispatched on the entry's DECLARED posture, the same
  // way spend dispatches on its declared billing mode. No per-step and no
  // per-posture branch here; `runStepModeration` owns the table.
  //
  // 🔴 HOST-SIDE, AND BEFORE SUBMISSION. The audit cannot live on the block
  // side: a block is untrusted sandboxed code that can decline to call it or
  // ignore its verdict, and `extModeration` being fail-soft does not make the
  // call optional. Placed here it runs before the orchestrator quote and before
  // every spend reservation — so a rejection costs no orchestrator call and has
  // nothing to refund, matching where `textToImage` and `customComfy` put theirs.
  //
  // 🔴 `isGreen` IS THE TOKEN'S MATURITY CLAIM, not a request field and not a
  // constant. It comes from `resolveBlockMaturity(claims)` above — the same
  // server-minted `maxBrowsingLevel` ceiling `allowMatureContent` is derived
  // from — so a SFW-domain (green/blue) block gets the stricter SFW audit even
  // if its own code is wrong or malicious. Byte-identical derivation to the two
  // existing kinds.
  await runStepModeration({
    step,
    params,
    userId,
    isGreen,
    loadIsModerator: async () => !!(await getBlockSessionUser(userId)).isModerator,
    appBlockId: claims.appBlockId,
  });

  const token = await getOrchestratorToken(userId, ctx);

  // ── THE RESOLVED VARIANT — derived ONCE, HERE, before any reservation exists.
  //
  // 🔴 WHY IT IS HOISTED RATHER THAN CALLED AT EACH USE. Three consumers key off
  // this value (the price lookup below, the settle `engine`, and the usage audit
  // row), and it used to be re-derived at each of them — against the registry's
  // own stated invariant that there is a SINGLE source of truth for "which
  // variant did this submit resolve to?". Re-deriving is not merely wasteful: a
  // resolver that is not a pure function of `params` could answer differently at
  // each site, so the row would record a variant the caller was not charged for.
  //
  // 🔴 AND WHY THE POSITION MATTERS. `resolveStepVariant` THROWS on an out-of-set
  // resolution. Resolved here, that throw lands before the orchestrator quote and
  // before every reservation — nothing to refund. The audit-row derivation it
  // replaces sits inside a `void (async () => …)().catch(() => {})` AFTER the
  // submit is billed, where the same throw would have been silently swallowed
  // with the money already committed.
  //
  // Order-preserving: `planStepSpend` resolved this internally, as its first act,
  // at exactly this point in the sequence.
  const variant = resolveStepVariant(step, params);

  // ── SPEND PLAN — dispatched on the entry's declared BILLING MODE. This is the
  // single place the money shape is decided; the rest of this function is
  // mode-agnostic and never re-inspects `billingMode`.
  const plan = planStepSpend(step, params, variant);
  const declaredBuzz = Math.ceil(plan.reserveBuzz);

  // Built ONCE by the shared helper, so the quote and the real submit can never
  // price different things — and so the $type / entitlement re-asserts run on
  // BOTH paths. Both throws land before the orchestrator call and before every
  // reservation, so a rejection costs nothing and has nothing to refund.
  // (`timeout` is stamped ONLY for a billing mode whose cap IS a timeout; see
  // the helper.)
  const orchestratorStep = await buildStepOrchestratorStep(step, params, plan, { claims, userId });
  // Parameterized tags: emit the step id as both the workflow-type tag and the
  // `baseModel` slot (a registry step has no base model), preserving the
  // `app-block:*` provenance tags the per-app subqueue read depends on.
  const tags = buildWorkflowTags(claims, step.id, 'step');

  // ── (0) ORCHESTRATOR QUOTE — a real `whatif:true` submit, BEFORE the per-call
  // budget gate.
  //
  // 🔴 WHY THE DECLARED PRICE CANNOT BE THE CEILING. Before this, the per-call
  // `buzzBudget` gate compared the token's budget against a number Civitai had
  // simply asserted in the registry. That made this the FIRST block spend path
  // whose per-call ceiling rested on nothing the platform enforces:
  // `textToImage` submit gates on a real `whatif` quote from the orchestrator,
  // and `customComfy` stamps a step `timeout` the orchestrator physically
  // enforces as the Buzz ceiling. A `prepaidFixed` step does neither —
  // `stepTimeoutSeconds` is deliberately `null` — so if the declared price were
  // ever below the real one, EVERY submit would exceed `buzzBudget` by the
  // overage, forever, until a human read a counter and shipped code. The
  // downstream divergence correction adjusts the CAP COUNTERS; it never touched
  // the declared price or this gate, so it was never a backstop for it.
  //
  // 🔴 `prepaidFixed` means "cost knowable before execution" — which is exactly
  // what `whatif:true` returns. Asking the orchestrator is therefore not a
  // workaround for the mode, it is the mode's own premise made enforceable.
  //
  // No `externalId` on the quote (mirrors the txt2img whatIf preflight): the
  // idempotency key belongs to the REAL submit only.
  //
  // Cost of this: one extra orchestrator round-trip per step submit — the same
  // one the txt2img path already pays. A throw here propagates BEFORE any
  // reservation exists, so there is nothing to refund.
  const whatIfResult = await submitWorkflow({
    token,
    body: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      steps: [orchestratorStep as any],
      tags,
      currencies,
      ...(allowMatureContent === false ? { allowMatureContent: false } : {}),
    },
    query: { whatif: true },
  });
  const quotedTotal = whatIfResult.cost?.total;
  const quotedBuzz =
    typeof quotedTotal === 'number' && Number.isFinite(quotedTotal) ? Math.ceil(quotedTotal) : null;

  // Fail CLOSED on an unquotable step. A missing quote means the mode's premise
  // ("cost knowable before execution") did not hold for this submit, which puts
  // the ceiling back on the unenforced declared constant — the exact state this
  // gate exists to remove. Reported as a recoverable failed-shape snapshot (the
  // same shape every other cap rejection returns) rather than a throw, and
  // counted as `outcome: 'absent'` so it is visible rather than silent.
  if (quotedBuzz === null) {
    recordStepPriceCheck(step.id, 'absent');
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: declaredBuzz },
        error:
          'generation temporarily unavailable: the orchestrator returned no price quote for ' +
          'this step, so its cost could not be bounded before execution — please retry shortly',
      },
    };
  }

  // 🔴 The reservation is the LARGER of the two. The quote is what makes the
  // ceiling real (a quote above the declared price must be gated and reserved at
  // the real number, not the asserted one); the declared price is the floor
  // because the registry asserts it and the load-time invariant ties it to
  // `estimateBuzz`. Over-reserving only makes a cap stricter.
  //
  // ⚠️ IT IS NO LONGER "what `estimateBuzz` SHOWED the block" — that clause was
  // true only while the estimate returned the declared constant. The estimate
  // now quotes the orchestrator and computes this SAME expression —
  // `max(Math.ceil(plan.reserveBuzz), quoted)` — so the two paths agree by
  // construction rather than by the block having been shown this number. See
  // `estimateStepWorkflow`.
  // 🔴 THE AUTHOR FEE IS PRICED IN BEFORE THE GATE AND BEFORE EVERY RESERVATION,
  // exactly as on the txt2img path — see the long note there. `reserveBuzz` is
  // the number the per-call budget gate, the per-user cap, the consent budget,
  // the per-app aggregate cap and the dev-session backstop are all taken against,
  // so the fee has to be inside it or it escapes all five.
  const authorFeeQuote = await quoteBlockAuthorFee({
    baseGenerationBuzz: whatIfResult.cost?.base,
    priceIsCap: whatIfResult.cost?.variable,
    generationType: step.id,
    appId: claims.appId,
    viewerUserId: userId,
    workflowLabel: blockExternalId,
    privateRun: claims.privateRun === true,
  });
  const reservedAuthorFeeBuzz = authorFeeQuote.charge ? authorFeeQuote.feeBuzz : 0;
  // 🔴 TWO NUMBERS, BECAUSE THE OVERAGE CORRECTION BELOW COMPARES AGAINST ONE OF
  // THEM AND NOT THE OTHER. `reserveGenerationBuzz` is the GENERATION price every
  // cap was short against if the orchestrator bills more than it quoted;
  // `reserveBuzz` is what is actually reserved. The fee leg can never be short —
  // `chargeBlockAuthorFee` clamps the charge to what was reserved — so folding it
  // into the overage comparison would shrink every measured overage by the fee
  // and leave the counters genuinely under-corrected.
  const reserveGenerationBuzz = Math.max(declaredBuzz, quotedBuzz);
  const reserveBuzz = reserveGenerationBuzz + reservedAuthorFeeBuzz;
  // The price every refusal reply below reports. Not for the success reply:
  // that one's total is the realized generation cost and carries no fee.
  const refusalCost = { total: reserveBuzz, authorFee: reservedAuthorFeeBuzz };

  // (1) Pre-submit gate against the token's per-call budget — now enforced
  // against the ORCHESTRATOR'S OWN NUMBER, not a declared constant.
  // `pricesAuthorFee: true` — `reserveBuzz` carries the author fee (line above).
  // Classification only; the helper returns the same number for both values of the
  // flag. 🔴 It is NOT a pass-through for `claims.buzzBudget` — it returns 0 for an
  // editor's private run. See `blockPerCallBudget`.
  const perCallBudget = blockPerCallBudget(claims, { pricesAuthorFee: true });
  if (reserveBuzz > perCallBudget) {
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: refusalCost,
        error: `insufficient buzz budget: step price ${reserveBuzz} exceeds budget ${perCallBudget}`,
      },
    };
  }

  // ── GEN IDEMPOTENCY CLAIM — taken BEFORE the cap reservations + orchestrator
  //    submit so two CONCURRENT same-key submits can't BOTH reserve + BOTH
  //    charge, and a replay can't double-INCR the cap counters. Absent key → no
  //    claim. Fail-CLOSED on a redis error; a resolved submit FINALIZEs, every
  //    non-committed exit RELEASEs. The orchestrator externalId dedupe stays as
  //    a 2nd layer.
  let genClaimKey: string | null = null;
  if (idempotencyKey) {
    let claim: BlockGenIdempotencyClaim<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>;
    try {
      claim = await claimGenIdempotency<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>(
        userId,
        claims.appBlockId,
        idempotencyKey
      );
    } catch {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'generation idempotency unavailable; please retry',
      });
    }
    if (claim.state === 'replay') return claim.result;
    if (claim.state === 'in_progress') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'a generation with this idempotency key is already in progress',
      });
    }
    genClaimKey = claim.key;
  }

  // (2) Reserve against the per-user cumulative cap. THROWS fail-closed on a
  // redis error; release the claim first.
  let reservation: Awaited<ReturnType<typeof reserveBlockBuzzSpendForClaims>>;
  try {
    reservation = await reserveBlockBuzzSpendForClaims(
      claims,
      userId,
      reserveBuzz,
      undefined,
      blockExternalId
    );
  } catch (e) {
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    throw e;
  }
  const { total, key: buzzCapKey, cap: buzzCap } = reservation;
  if (total > buzzCap) {
    // Refund EVERY leg of the reservation — see the txt2img path for why.
    await refundBlockBuzzReservation(reservation, reserveBuzz);
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: refusalCost,
        error:
          claims.reviewRunForReal === true
            ? `review run-for-real Buzz cap reached: ${total - reserveBuzz} already ` +
              `spent this review session, this step costs ${reserveBuzz}, ` +
              `session cap is ${buzzCap}`
            : `daily Buzz cap reached: ${total - reserveBuzz} already spent today ` +
              `across your installed apps, this step costs ${reserveBuzz}, ` +
              `daily cap is ${buzzCap}`,
      },
    };
  }

  // ── CONSENT BUDGET — same belt, same refund-both-legs rule, on the registry-step
  // money path. `kind:'step'` must not be a spend surface a guardrail cannot see
  // (see THE MONEY RULE above this function).
  if (consentBudgetExceeded(reservation)) {
    await refundBlockBuzzReservation(reservation, reserveBuzz);
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: refusalCost,
        error: consentBudgetRejection(
          reservation.consent,
          reserveBuzz,
          `this step costs ${reserveBuzz}`
        ),
        errorCode: CONFIRMED_STEP_DAILY_LIMIT_ERROR_CODE,
      },
    };
  }

  // 🔴 (3) Reserve against the PER-APP aggregate cap (daily Buzz + velocity).
  // This is the guardrail the per-user cap structurally cannot provide — it is
  // keyed on `appBlockId` with the spender deliberately absent from the key, so
  // a Sybil ring funnelling many accounts' spend through ONE app is bounded.
  // Skipped ONLY for DEV tokens (synthetic non-FK appBlockId), matching every
  // other kind.
  let appSpendReserve: { key: AppSpendDailyKey; cost: number } | null = null;
  if (claims.dev !== true) {
    const { reserveAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
    const appSpend = await reserveAppSpend(claims.appBlockId, reserveBuzz);
    if (!appSpend.allowed) {
      // Roll back the per-user reservation so a rejected submit doesn't burn the
      // viewer's own daily ceiling for a spend that never happened.
      await refundBlockBuzzReservation(reservation, reserveBuzz);
      // No money moved → release the idempotency claim so a genuine retry runs.
      if (genClaimKey) await releaseGenIdempotency(genClaimKey);
      return {
        snapshot: {
          workflowId: 'failed',
          status: 'failed' as const,
          cost: refusalCost,
          error:
            appSpend.reason === 'velocity'
              ? 'app generation rate limit reached: this app has run too many generations in a short window — please retry shortly'
              : appSpend.reason === 'unavailable'
              ? 'generation temporarily unavailable — please retry shortly'
              : 'app daily spend cap reached: this app has hit its aggregate daily generation-spend ceiling — please try again later',
        },
      };
    }
    if (appSpend.dailyKey) appSpendReserve = { key: appSpend.dailyKey, cost: reserveBuzz };
  }

  // (4) APP DEV TUNNEL per-session spend backstop — mirror every other kind.
  // Bounds cumulative spend within ONE dev session so a runaway LOCAL submit
  // loop can't drain Buzz.
  let devSessionReserve: { sessionId: string; cost: number } | null = null;
  {
    const { getActiveDevTunnel, reserveDevSessionBuzz } = await import(
      '~/server/services/blocks/dev-tunnel.service'
    );
    const devTunnel = await getActiveDevTunnel(userId, claims.blockId).catch(() => null);
    if (devTunnel) {
      const reserved = await reserveDevSessionBuzz(
        devTunnel.sessionId,
        reserveBuzz,
        devTunnel.spendCapBuzz
      );
      if (!reserved.allowed) {
        await refundBlockBuzzReservation(reservation, reserveBuzz);
        if (appSpendReserve) {
          const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
          await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
        }
        if (genClaimKey) await releaseGenIdempotency(genClaimKey);
        return {
          snapshot: {
            workflowId: 'failed',
            status: 'failed' as const,
            cost: refusalCost,
            error:
              `dev tunnel session Buzz cap reached: ${reserved.total} already spent ` +
              `this dev session, this step costs ${reserveBuzz}, ` +
              `session cap is ${devTunnel.spendCapBuzz}`,
          },
        };
      }
      devSessionReserve = { sessionId: devTunnel.sessionId, cost: reserveBuzz };
    }
  }

  // ── Build + submit. On ANY throw AFTER reserving, refund on ALL reservation
  // keys and re-throw (refund-on-throw).
  let snapshot: ReturnType<typeof snapshotFromWorkflow>;
  // Hoisted out of the try so the post-submit spend-attribution closure can read
  // the REALIZED per-account debit.
  let realizedTransactions: Awaited<ReturnType<typeof submitWorkflow>>['transactions'];
  // The orchestrator's BASE cost, for the DARK author-fee observation. Hoisted
  // for the same reason, and read off the raw response rather than `snapshot`,
  // for the reason spelled out on the txt2img path.
  let realizedBaseCost: number | null = null;
  // `WorkflowCost.variable` — TRUE when the price is a CAP that may settle lower;
  // the author fee is skipped on one. Same hoist, same reason.
  let realizedPriceIsCap: boolean | null = null;
  const submittedAt = Date.now();
  try {
    // `orchestratorStep` + `tags` were built above the quote — the SAME objects
    // the whatif priced, so the quote and the charge can never describe
    // different work.
    const submitted = await submitWorkflow({
      token,
      body: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        steps: [orchestratorStep as any],
        tags,
        currencies,
        // Authoritative maturity clamp on the real submit — token-claim derived.
        ...(allowMatureContent === false ? { allowMatureContent: false } : {}),
        externalId: blockExternalId,
      },
      ...delegateSubmitAttempts(reservation),
    });
    await markDelegateSubmitted(reservation, submitted.id, blockExternalId);
    snapshot = snapshotFromWorkflow(submitted, await resolveBlockOutputView(claims));
    realizedTransactions = submitted.transactions;
    realizedBaseCost = typeof submitted.cost?.base === 'number' ? submitted.cost.base : null;
    realizedPriceIsCap = submitted.cost?.variable === true;
  } catch (e) {
    await refundBlockBuzzReservation(
      reservation,
      reserveBuzz,
      delegateSubmitOutcome(e, true, blockExternalId)
    );
    if (appSpendReserve) {
      const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
      await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
    }
    if (devSessionReserve) {
      const { refundDevSessionBuzz } = await import('~/server/services/blocks/dev-tunnel.service');
      await refundDevSessionBuzz(devSessionReserve.sessionId, devSessionReserve.cost);
    }
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    throw e;
  }

  // A resolved submit is money-COMMITTED. Cache the terminal result under the
  // idempotency key so a lost-response retry replays it. Best-effort.
  const genResult = { snapshot };
  if (genClaimKey) await finalizeGenIdempotency(genClaimKey, genResult);

  // ── PRICE CHECK + RESERVATION-OVERAGE CORRECTION.
  //
  // We reserved an EXACT amount on every cap. If the orchestrator billed MORE,
  // those counters are short by the difference and the per-app abuse cap would
  // be that much looser for every subsequent submit — the one direction a spend
  // cap must never drift. Correct ALL THREE reservations for the overage (an
  // accounting correction for money already spent, NOT a gate: every `charge*`
  // helper deliberately has no deny path) and record the outcome.
  //
  // 🔴 GATED ON THE PLAN, NOT RUN UNCONDITIONALLY. This correction is
  // `prepaidFixed`-shaped: it is only right when the reservation was an exact
  // price. A future `timeBounded` entry reserves a CEILING, and a submit-time
  // cost above it would be topped up here AND then settled ceiling→actual by the
  // post-paid machinery off the un-topped-up ceiling. `plan.correctReservationOverage`
  // is how the MODE decides, keeping this function mode-agnostic — the property
  // the registry exists to guarantee.
  //
  // Under-billing needs no correction: over-reserving only makes the cap
  // stricter, and an exact reservation is final by definition (there is no
  // post-paid settle to refund it down).
  if (plan.correctReservationOverage) {
    const realizedCost = snapshot.cost?.total;
    if (typeof realizedCost === 'number' && Number.isFinite(realizedCost)) {
      const billed = Math.ceil(realizedCost);
      // ── TWO COMPARISONS, BECAUSE THEY ANSWER TWO DIFFERENT QUESTIONS. ───────
      //
      // 🔴 THE PRICE CHECK USED TO SHARE THE CAP'S COMPARISON, AND THAT MADE IT
      // STRUCTURALLY BLIND TO THE ONE THING ITS OWN DESCRIPTION CLAIMS TO
      // DETECT. `reserveBuzz` is `max(declaredBuzz, quotedBuzz)` — it has
      // ALREADY absorbed the orchestrator's live quote — so a call declared at
      // 1 and billed at 4 computed `4 - 4 = 0` and was recorded `exact`, while
      // `app-block-runtime.metrics.ts` documents `over` as meaning "the declared
      // price is wrong". A guard whose description is wider than its
      // implementation, and it read as coverage while providing none.
      //
      // Measured 2026-08-27: `chat-completion` billed several times its
      // declared price on consecutive real sends, and this counter reported
      // `exact` every time. Nothing else in the system compares the declared
      // number against reality.
      //
      // - `capOverage` drives the RESERVATION CORRECTION, and it is taken against
      //   `reserveGenerationBuzz` — NOT `reserveBuzz`, which an earlier revision
      //   of this comment named and which is no longer the right number. Since
      //   slice 2b, `reserveBuzz` is `reserveGenerationBuzz + reservedAuthorFeeBuzz`,
      //   and `billed` is the orchestrator's GENERATION cost alone. The fee leg can
      //   never leave a counter short (the charge clamps to exactly what was
      //   reserved), so comparing against the fee-inclusive number would shrink
      //   every measured overage by the fee. The counters are short against the
      //   GENERATION price, which is what `reserveGenerationBuzz` is.
      // - `priceOverage` vs `declaredBuzz` drives the PRICE-CHECK SIGNAL. That
      //   is the number the REGISTRY ASSERTS. 🔴 It is no longer the number the
      //   block is SHOWN — the estimate quotes the orchestrator and shows
      //   `max(submitFloor, quoted ?? declared)`, so for a usage-priced entry
      //   the viewer sees the quote. `over` therefore means "the registry constant
      //   does not describe reality", NOT "a user was shown the wrong price";
      //   triaging it as a display bug hunts something that does not exist.
      //
      // 🔴 AND THEY ARE SEPARATE OUTCOME VALUES, NOT ONE. Collapsing both into
      // `over` would trade one blindness for another: for a usage-priced entry
      // the declared constant is a FLOOR, so `over` sits at ~100% forever by
      // design — and a genuinely expensive event (billed above the RESERVATION,
      // which shorts every cap counter) would then be invisible inside a
      // saturated line, exactly as declared-price drift used to be invisible
      // inside `exact`. `over_reserved` is the one to alert on; `over` is a
      // report that a declared constant does not describe reality.
      // 🔴 AGAINST `reserveGenerationBuzz`, NOT `reserveBuzz`. `billed` is the
      // orchestrator's GENERATION cost; `reserveBuzz` also carries the author-fee
      // leg, which is charged at exactly the reserved amount and can never leave a
      // counter short. Comparing against the fee-inclusive number would understate
      // every real overage by the fee — the one direction a cap must not drift.
      const capOverage = billed - reserveGenerationBuzz;
      const priceOverage = billed - declaredBuzz;
      recordStepPriceCheck(
        step.id,
        capOverage > 0 ? 'over_reserved' : priceOverage > 0 ? 'over' : 'exact'
      );
      if (capOverage > 0) {
        // Best-effort on ALL THREE keys; each guarded independently so one
        // failing cannot skip the others, and none can break an already-billed
        // submit.
        //
        // 🔴 THE DEV-SESSION KEY IS ONE OF THE THREE. The earlier version
        // corrected the per-user and per-app counters only, while its own
        // comment claimed "both cap counters" — there are three reservations, and
        // a divergent submit inside a dev tunnel left that counter under-reading
        // by the overage: precisely the drift direction the same comment forbids.
        try {
          // Charges the overage on BOTH LEGS THIS CALL DERIVES — the platform
          // cumulative counter and, when the viewer set one, their consent budget.
          //
          // ⚠️ NOT the same keys the original reservation held, and the difference is
          // observable. This takes a NEW reservation, so both keys are re-derived
          // from `buzzCapWindowKey()` at correction time: a submit that STRADDLES
          // midnight UTC charges its overage to the NEXT day's keys, leaving the day
          // it actually spent on under-counted by the overage. It mirrors the
          // pre-existing behaviour of the platform leg exactly (this call site
          // predates the consent budget), and correcting it means threading the
          // original keys down here — a change to how the reservation is carried, not
          // to this comment. The window is one submit's duration per day, and the
          // drift direction is "looser on the next day", never "spends more today".
          //
          // This is an ACCOUNTING CORRECTION for money already spent, not a gate — it
          // deliberately has no deny path, so a consent budget that this pushes over
          // its cap simply binds on the NEXT submit rather than retroactively refusing
          // one that already billed.
          // A staff act-as token instead charges the moderator ceiling and the grant budget
          // (`chargeStaffActAsOverage`); those keys carry no day window, so the midnight note
          // above does not apply to them.
          // The platform and consent legs only: a delegate attempt is settled to the actual charge
          // by its reconciler, and a runner token never reaches this arm.
          await reservePlatformAndConsentLegs(claims, userId, capOverage, 'correction');
        } catch {
          /* best-effort correction — a lost one under-counts by the overage only */
        }
        if (appSpendReserve) {
          try {
            const { chargeAppSpendOverage } = await import(
              '~/server/services/blocks/app-spend-cap.service'
            );
            await chargeAppSpendOverage(appSpendReserve.key, capOverage);
          } catch {
            /* best-effort correction */
          }
        }
        if (devSessionReserve) {
          try {
            const { chargeDevSessionOverage } = await import(
              '~/server/services/blocks/dev-tunnel.service'
            );
            await chargeDevSessionOverage(devSessionReserve.sessionId, capOverage);
          } catch {
            /* best-effort correction */
          }
        }
      }
      // NOTE: the `exact` emit is now UNCONDITIONAL above rather than an `else`
      // on the cap branch. It still serves its original purpose — proving the
      // detector executed at all, so a flat `over` line can be told apart from a
      // check that never ran — but it now reports on the DECLARED price, which
      // is what the metric's description has always claimed it reports on.
    } else {
      // No numeric cost on the snapshot → nothing to compare. Distinguished from
      // `exact` on purpose: this is the state in which the correction is inert.
      recordStepPriceCheck(step.id, 'absent');
    }
  }

  // ── Post-paid settle bookkeeping, driven by the PLAN — not by the kind and not
  // by the step id. `prepaidFixed` sets `postPaidSettle: false`: the price is
  // exact, the reservation is final, and the post-paid ceiling→actual settle
  // machinery is never touched (no settle record is persisted, so the terminal
  // poll/cancel hook has nothing to read and no refund is owed). A future
  // `timeBounded` entry sets it true and reuses the same machinery customComfy
  // does, with no change to this function's shape.
  if (
    plan.postPaidSettle &&
    snapshot.workflowId &&
    snapshot.workflowId !== 'failed' &&
    snapshot.workflowId !== 'whatif'
  ) {
    await persistCustomComfySettle({
      workflowId: snapshot.workflowId,
      buzzCapKey,
      // The consent-budget leg, when the viewer set a per-app budget. Absent
      // otherwise, so the record shape is unchanged for everyone else.
      consentBudgetKey: reservation.consent?.key ?? null,
      appSpendKey: appSpendReserve?.key ?? null,
      ...(devSessionReserve ? { devSessionId: devSessionReserve.sessionId } : {}),
      // 🔴 `reserveGenerationBuzz`, NOT `reserveBuzz` — the same one-word
      // distinction the overage correction above makes, for the same reason.
      // `settleCustomComfySpend` refunds `ceiling − snapshot.cost.total`, and
      // `cost.total` is the GENERATION's realized price; handing it the
      // fee-inclusive number would refund the entire author-fee leg back into the
      // daily cap, the per-app cap AND the viewer's consent budget while the fee
      // itself stays charged — i.e. the fee would escape the consent budget one
      // settle cycle later, which is the exact property this path exists to
      // establish. Inert today (every mode hardcodes `postPaidSettle: false`), and
      // written correctly now so that flipping that flag is not a money bug.
      ceiling: reserveGenerationBuzz,
      // The ONE derivation hoisted to the top of this function — bounded to the
      // entry's declared `variants` by `resolveStepVariant`, and the same value
      // the reservation was priced from.
      engine: variant,
      recipe: step.id,
      submittedAt,
    });
  }

  // G6 — persistent output queue (best-effort, non-dev), so a step gen rebuilds
  // in listMyWorkflows on reload. Same posture as every other kind.
  if (
    snapshot.workflowId &&
    snapshot.workflowId !== 'failed' &&
    snapshot.workflowId !== 'whatif' &&
    claims.dev !== true
  ) {
    const realWorkflowId = snapshot.workflowId;
    void (async () => {
      const { upsertBlockWorkflowOnSubmit } = await import(
        '~/server/services/blocks/block-workflows.service'
      );
      await upsertBlockWorkflowOnSubmit({
        workflowId: realWorkflowId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        userId,
        status: snapshot.status,
        mountToken: mountTokenFor(claims, snapshotWorkflowCreatedAt(snapshot)),
      });
    })().catch(() => {
      /* best-effort: a failed queue write never breaks (or slows) submit */
    });
  }

  // ── Durable audit + attribution (parity with the txt2img + customComfy paths).
  // A step generation bills real Buzz, so it must leave the same durable trail:
  // a per-user activity row and a spend-attribution basis. Both are
  // server-derived from the VERIFIED token claims (never client input), and both
  // are fire-and-forget with their OWN try/catch so an audit failure can never
  // add latency to — or break — the already-billed submit response.
  {
    const invocationCost = snapshot.cost?.total ?? reserveBuzz;
    void (async () => {
      const { recordScopeInvocation } = await import(
        '~/server/services/blocks/user-app-surface.service'
      );
      await recordScopeInvocation({
        userId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        scope: 'ai:write:budgeted',
        // Templated, NOT `workflow:submit:<workflowId>` — `endpoint` is the
        // topEndpoints GROUP BY key and must stay bounded (see the txt2img call
        // site's note). The id moves to `detail.workflowId`.
        endpoint: 'workflow:submit',
        statusCode: snapshot.status === 'failed' ? 500 : 200,
        // 🔴 THE TWO STEP DIMENSIONS. Everything else on this row is identical
        // to what the txt2img path writes — same `scope`, and now the same
        // BOUNDED `workflow:submit` endpoint (this PR templated it; the id moved
        // to `detail.workflowId`, so the endpoint discriminates even less than
        // it used to) — so WITHOUT these a step submit
        // and a txt2img submit are indistinguishable in `block_scope_invocations`,
        // and two different step types are indistinguishable from each other.
        // That is the gap: per-(user, app, capability) usage was not answerable
        // from the table that exists to answer it.
        //
        // 🔴 NO SCHEMA CHANGE. `detail` is a nullable JSON column, so these are
        // additive keys on new rows; existing rows and every other writer are
        // untouched, and `describeBlockAction` ignores keys it does not read.
        //
        // 🔴 NOT A PER-STEP BRANCH — this stays inside the dispatch rule at the
        // top of this section. Both values are read off the registry entry
        // generically (`step.id`, and the entry's own variant resolver); nothing
        // here tests WHICH step it is.
        detail: {
          action: 'workflow.submit',
          amount: typeof invocationCost === 'number' ? -Math.abs(invocationCost) : undefined,
          outcome: snapshot.status === 'failed' ? 'failed' : 'ok',
          step: step.id,
          // 🔴 THE HOISTED VALUE, not a fresh resolution. Bounded to the entry's
          // declared `variants` by `resolveStepVariant` — that wrapper, not the
          // entry's promise, is what makes it safe to persist — and identical by
          // construction to the one the reservation was priced from, which is the
          // only thing that makes this row a usable billing dimension. Resolving
          // it HERE would also put a throwing call inside this swallowed
          // fire-and-forget block, after the submit is already billed. For an
          // entry that makes its model its variant this IS the model; for
          // `convert-image` it is always `'default'`.
          variant,
          // The per-ROW workflow id, moved here from the endpoint string by this
          // PR (see the `endpoint` note above). Additive alongside the two step
          // dimensions — same nullable JSON column, no schema change.
          ...(snapshot.workflowId ? { workflowId: snapshot.workflowId } : {}),
        },
        dev: claims.dev === true,
        privateRun: claims.privateRun === true,
      });
    })().catch(() => {
      /* swallowed inside helper */
    });
  }

  const spendWorkflowId = snapshot.workflowId;
  // 🔴 `'whatif'` EXCLUDED — see the txt2img guard for why the fee path in
  // particular cannot tolerate that sentinel (one shared idempotency key and one
  // UNIQUE accrual row, across every viewer).
  if (
    spendWorkflowId &&
    spendWorkflowId !== 'failed' &&
    spendWorkflowId !== 'whatif' &&
    snapshot.status !== 'failed'
  ) {
    const spendBasis = deriveBlockSpendBasis(
      realizedTransactions,
      isGreen,
      // 🔴 `reserveGenerationBuzz`, not `reserveBuzz`. The attribution row records
      // what the platform took for the GENERATION; the reservation also carries
      // the author-fee leg, which is a separate charge with its own row.
      snapshot.cost?.total ?? reserveGenerationBuzz
    );

    // 🔴 THE VIEWER-FACING DEBIT, AWAITED, CLAMPED TO WHAT WAS RESERVED ABOVE.
    // See the txt2img path for the full reasoning; this is the same call with
    // this path's own quote.
    await chargeBlockAuthorFee({
      workflowId: spendWorkflowId,
      appId: claims.appId,
      appBlockId: claims.appBlockId,
      viewerUserId: userId,
      buzzType: spendBasis.buzzType,
      baseGenerationBuzz: realizedBaseCost,
      priceIsCap: realizedPriceIsCap,
      generationType: step.id,
      reservedAuthorFeeBuzz,
      privateRun: claims.privateRun === true,
    });

    void (async () => {
      const { recordSpendAttribution } = await import(
        '~/server/services/blocks/buzz-attribution.service'
      );
      const { buzzType, buzzAmount } = spendBasis;
      await recordSpendAttribution({
        userId,
        buzzAmount,
        buzzType,
        workflowId: spendWorkflowId,
        appId: claims.appId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        privateRun: claims.privateRun === true,
        // A registry step is not model-based (no user-picked model to attribute).
        modelId: null,
        // A step body is `{ kind, step, params }` `.strict()` — no sharedContentKey.
        sharedContentKey: null,
        // APP-FACING generation type = the REGISTERED STEP ID (`convert-image`,
        // `chat-completion`), NEVER the entry's `orchestratorType`
        // (`convertImage`, `chatCompletion`). Taken off the body's schema-gated
        // `step` rather than `step.orchestratorType`: the registry key is the
        // permanent public wire commitment, the orchestrator spelling is not.
        // `assertStepInvariants` clause (0) pins `step.id === <registry key>`,
        // so this is the same value `detail.step` on the invocation row carries.
        //
        // NOT a per-step branch — nothing here tests WHICH step it is.
        //
        // A step id is a COARSE key and carries NO subtype: the value is the
        // bare `convert-image` / `chat-completion`, with no colon. That is a
        // depth decision, not an omission — a step's own params (which chat
        // model, which output format) are a third level and already ride on the
        // step invocation row's `detail`. `isBlockGenerationType` refuses
        // `convert-image:<anything>` for exactly that reason.
        generationType: resolveBlockGenerationType(body),
        // BASE generation cost for the DARK author-fee observation — `.base`,
        // never `.total` (which already carries licensing fees and tips) and
        // never `buzzAmount`. Same rule as the txt2img path.
        baseGenerationBuzz: realizedBaseCost,
        // …and whether that price is a CAP. True → no fee is computed, under its
        // own skip reason. Same rule, same single place, as the txt2img path.
        generationPriceIsCap: realizedPriceIsCap,
      });
    })().catch(() => {
      /* best-effort: a failed attribution write never breaks submit */
    });
  }

  // Same object already cached under the idempotency key (see genResult above).
  return genResult;
}

// ─────────────────────────────────────────────────────────────────────────────
// App Blocks PASS-THROUGH bridge (`kind: 'step'` with a bare `$type`).
//
// A pass-through body carries `{ kind, $type, input, maxBuzz }`. The server
// translates NOTHING: `input` is forwarded to the orchestrator byte-for-byte,
// and the only thing standing between an app and a `$type` is
// `PLATFORM_INTERNAL_STEP_TYPES`.
//
// 🔴 WHAT THIS ARM DOES NOT DO, and why, is on `blockPassThroughStepBodySchema`
// in `schema/blocks/workflow.schema` — the wire shape that admits the gap. One
// copy, because four operator decisions stated twice disagree the first time one
// of them changes.
//
// 🔴 THE SPEND SHAPE BORROWS THE INLINE-COMFY BELT, BUT `maxBuzz` IS NOT A CAP HERE.
// The app declares ONE number. The reservation is `max(maxBuzz, whatIf quote)` —
// the quote is what makes a cap counter honest when the orchestrator prices a
// `$type` above the declared amount — and only an UNQUOTED step gets
// `stepTimeoutSeconds = maxBuzz` stamped as its timeout (see `ceiling` in
// `submitPassThroughStepWorkflow`: that bounds wall-clock time, not a per-unit
// price). The per-call budget gate is what refuses a job. The post-paid belt
// (static gate, three reservations, settle-to-actual at terminal) is the one
// `customComfy` already runs.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * PASS-THROUGH ESTIMATE. Quotes the orchestrator, floored at the declared
 * `maxBuzz`.
 *
 * 🔴 THE DENYLIST RUNS HERE TOO — an estimate makes a real `whatif:true` submit.
 *
 * 🔴 NEVER SHOW LESS THAN THE SUBMIT WILL RESERVE, same rule as the registry
 * arm's estimate: the submit reserves `max(maxBuzz, quoted)`, so the estimate
 * computes that same expression rather than preferring the quote.
 *
 * The no-quote FALLBACK is `maxBuzz`, NOT an error — and unlike the registry
 * arm's submit, the pass-through SUBMIT does not fail closed on a missing quote
 * either. That is an operator decision ("say so rather than silently refusing
 * those types"), not a derivation, and the honest statement of what it costs is
 * at the `ceiling` in `submitPassThroughStepWorkflow`: the stamped `timeout`
 * bounds a GPU-second-metered step and nothing else, so for a per-unit-priced
 * `$type` an unquotable submit reserves `maxBuzz` and may bill more.
 *
 * Training `$type`s are the exception on BOTH paths: with no quote, the estimate
 * returns a failed snapshot and the submit refuses (`refuseUnquotedTraining`).
 */
async function estimatePassThroughStepWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: PassThroughStepBody;
  /** TRUE only from the single estimate; a batch cell never stores a quote. */
  storeQuote: boolean;
}) {
  const { ctx, claims, body, storeQuote } = opts;
  const userId = await assertStepRequestAllowed(claims);
  assertPassThroughStepTypeAllowed(body.$type, body.input);
  await assertBlockTrainingTriggerWordsAllowed({ claims, userId, steps: [body] });
  await assertBlockTrainingModelsAllowed([body]);
  await assertStepPositionsAllowed(claims, userId, [body]);
  await checkAppStepResources(body.input, userId);
  // Before the mint and the quote: a disallowed pick refuses here, as on the submit.
  const currencies = resolveBlockCurrenciesForAccount(
    resolveBlockMaturity(claims).isGreen,
    body.accountType
  );

  const orchestratorStep = buildPassThroughOrchestratorStep(body);
  // The token mint is INSIDE the quote's catch on this path and outside it on
  // the submit's, which is why it is threaded in rather than minted by the quote:
  // an estimate must degrade to the declared ceiling when the mint fails, while a
  // submit that cannot mint must throw before it reserves anything.
  const token = await getOrchestratorToken(userId, ctx).catch(() => null);
  let quote: PassThroughQuote = { quotedBuzz: null, failure: { kind: 'unavailable' } };
  if (token) {
    quote = await quotePassThroughBuzz({
      claims,
      steps: [orchestratorStep],
      tags: buildPassThroughWorkflowTags(claims, body.$type),
      callerText: JSON.stringify(body.input),
      stepType: body.$type,
      priceCheckLabel: PASS_THROUGH_RECIPE_LABEL,
      token,
      currencies,
      phase: 'estimate',
    });
  } else {
    recordStepPriceCheck(PASS_THROUGH_RECIPE_LABEL, 'estimate_absent');
  }
  const { quotedBuzz } = quote;

  const refusal = refuseUnquotedTraining(body.$type, quote);
  if (refusal) return refusal;

  // A fixed price above the per-call budget (and within the per-job ceiling) becomes
  // a server-stored quote the viewer can confirm — `null` everywhere else, so every
  // other estimate reply is byte-identical to before. Never from a batch cell.
  const stepQuote = storeQuote
    ? await grantConfirmedStepQuote({ claims, body, userId, quote })
    : null;

  // The submit's own ceiling, compared with the submit's own budget
  // (`submitPassThroughStepWorkflow`, `pricesAuthorFee: false`). A granted `stepQuote`
  // is the confirmable path that may run a job above the budget, so it is not flagged.
  const total = Math.max(body.maxBuzz, quotedBuzz ?? body.maxBuzz);
  const budgetFields = stepQuote
    ? {}
    : estimateBudgetFields(total, blockPerCallBudget(claims, { pricesAuthorFee: false }));

  return {
    snapshot: {
      // Non-empty sentinel: the SDK's inbound validator drops empty-workflowId
      // snapshots. The block treats estimate as a cost quote and never polls it.
      workflowId: 'wf_estimate',
      status: 'pending' as const,
      // `total` is the RESERVATION (`max(maxBuzz, quote)`); `quoted` is the quote on
      // its own, `null` when there is none (mint failed, or the whatif was
      // rejected, unpriced or unavailable).
      cost: { total, quoted: quotedBuzz },
      ...(stepQuote ? { stepQuote } : {}),
      ...budgetFields,
    },
  };
}

type PassThroughQuote =
  | {
      quotedBuzz: number;
      /**
       * The same price when it is FAIL-CLOSED confirmable — positive, finite and not a
       * variable/cap price — else `null`. The one rule a viewer-confirmed step quote
       * may be granted on: the viewer confirms what they are charged, so a price the
       * orchestrator says may move is never grantable. Same rule as
       * `quoteBlockTrainingStep`.
       */
      fixedPrice: number | null;
      /** The whole `whatif` response — `cost.base` / `cost.variable` price an author fee. */
      whatIfResult: Awaited<ReturnType<typeof submitWorkflow>>;
    }
  | { quotedBuzz: null; failure: PassThroughQuoteFailure };

/**
 * The orchestrator's live price for already-built step(s) — one pass-through
 * step, or every step of a `kind:'workflow'` body — or a `null` price and why it
 * could not be had.
 *
 * Only the orchestrator ROUND-TRIP is swallowed. The `$type` refusal is
 * deliberately outside this, at every call site, so a deterministic denial can
 * never degrade into "no quote" and then into a price. (The registry arm learned
 * that the expensive way; see the note at `estimateStepWorkflow`'s build site.)
 *
 * 🔴 EVERY OUTCOME IS COUNTED, and it matters MORE here than on the registry arm
 * it borrows the counter from. There a missing quote fails the submit closed, so
 * the outage is loud; here both arms' SUBMITS proceed at their ceiling (a training
 * `$type` or a `repeat` excepted) — so without this pair, an orchestrator that
 * stopped pricing would move every submitted job onto its ceiling unnoticed. Read
 * the ratio, not `estimate_absent` alone.
 *
 * 🔴 LABELLED WITH A CONSTANT, never the submitted `$type` — `step` is a metric
 * label and the `$type` set is open by construction on this arm. Same reasoning
 * as `PASS_THROUGH_ENGINE_LABEL`.
 */
async function quotePassThroughBuzz(opts: {
  claims: BlockClaims;
  /**
   * The built step(s) to price — the SAME objects the submit sends. One for the
   * pass-through arm; every step of a `kind:'workflow'` body, priced as one
   * workflow.
   */
  steps: ReadonlyArray<ReturnType<typeof buildPassThroughOrchestratorStep>>;
  /** The tags the submit will send, so the quote prices the same workflow. */
  tags: string[];
  /** A `kind:'workflow'` body's `arguments`, forwarded as the workflow's own. */
  workflowArguments?: Record<string, unknown>;
  /** The caller's own submitted input, serialized — see `classifyQuoteFailure`. */
  callerText: string;
  /** The submitted `$type`(s), for the failure log line only. */
  stepType: string;
  /** The CONSTANT `step` label the price-check counter is emitted under. */
  priceCheckLabel: string;
  token: string;
  /**
   * The currencies the submit sends, resolved by the CALLER from the body's
   * `accountType` — outside this catch, so a disallowed pick is a BAD_REQUEST
   * rather than "no quote", and the quote prices the order the submit drains.
   */
  currencies: BlockCurrencies;
  /**
   * 🔴 THE PHASE, THREADED, NOT ASSUMED. `estimate_*` is defined by the counter
   * as "one emit per estimate, BEFORE any spend exists". This helper serves
   * estimates and submits, so a fixed label would file the one event that precedes a
   * reservation — a submit proceeding at its ceiling because no quote
   * was had — into the estimate bucket, blended with estimate traffic under one
   * constant `step` label.
   *
   * 🔴 BOTH PHASES EMIT A PAIR. Without a success-side emit, `absent` has no
   * denominator and falls when submit volume falls, which reads as healthy.
   */
  phase: 'estimate' | 'submit';
}): Promise<PassThroughQuote> {
  const { claims, steps, tags, workflowArguments, callerText, stepType, token, phase } = opts;
  const { priceCheckLabel, currencies } = opts;
  const [quoted, absent] =
    phase === 'estimate'
      ? (['estimate_quoted', 'estimate_absent'] as const)
      : (['quoted', 'absent'] as const);
  try {
    const { allowMatureContent } = resolveBlockMaturity(claims);
    const quote = await submitWorkflow({
      token,
      body: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        steps: steps as any,
        tags,
        currencies,
        ...(allowMatureContent === false ? { allowMatureContent: false } : {}),
        ...(workflowArguments ? { arguments: workflowArguments } : {}),
      },
      query: { whatif: true },
    });
    const total = quote.cost?.total;
    if (typeof total !== 'number' || !Number.isFinite(total)) {
      recordStepPriceCheck(priceCheckLabel, absent);
      return { quotedBuzz: null, failure: { kind: 'unpriced' } };
    }
    recordStepPriceCheck(priceCheckLabel, quoted);
    const quotedBuzz = Math.ceil(total);
    // `total > 0` on the RAW price, not the ceiled one: `Math.ceil(0.2)` is 1.
    const fixedPrice = total > 0 && quote.cost?.variable !== true ? quotedBuzz : null;
    return { quotedBuzz, fixedPrice, whatIfResult: quote };
  } catch (e) {
    recordStepPriceCheck(priceCheckLabel, absent);
    const failure = classifyQuoteFailure(e, callerText);
    const response = getOrchestratorSubmitFailure(e);
    void Promise.resolve(
      logToAxiom({
        name: 'block-pass-through-quote-failed',
        type: quoteFailureLogLevel(failure, e),
        outcome: failure.kind,
        phase,
        stepType,
        appBlockId: claims.appBlockId,
        code: e instanceof TRPCError ? e.code : null,
        attempt: response?.attempt ?? null,
        status: response?.status ?? null,
        error: e instanceof Error ? e.message : String(e),
        cause: e instanceof Error && e.cause instanceof Error ? e.cause.message : null,
      })
    ).catch(() => undefined);
    return { quotedBuzz: null, failure };
  }
}

/**
 * PASS-THROUGH SUBMIT. Post-paid, sharing `submitCustomComfyWorkflow`'s
 * reservation order, refund rules and settle machinery — the two must not drift.
 *
 * 🔴 IT DIFFERS FROM THAT SIBLING IN ONE PLACE: it takes a `whatif` quote before
 * reserving, because the app's declared `maxBuzz` is not the only price this arm
 * can face. `submitCustomComfyWorkflow` makes no quote at all — its ceiling IS
 * the declared number.
 */
async function submitPassThroughStepWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: PassThroughStepBody;
  /** OPTIONAL client idempotency key → orchestrator externalId. */
  idempotencyKey?: string;
}) {
  const { ctx, claims, body, idempotencyKey } = opts;

  const blockExternalId = idempotencyKey
    ? composeBlockExternalId(claims.appBlockId, idempotencyKey)
    : mintServerBlockExternalId();

  const userId = await assertStepRequestAllowed(claims);
  // DEFENSE-IN-DEPTH, AND NOT REACHABLE TODAY — say so rather than counting it as
  // coverage. The `submitWorkflow` procedure rejects a token without a positive
  // `buzzBudget` before it dispatches here, so no request arrives with one
  // missing; a mutation of THIS line survives the suite, measured. It re-narrows
  // the claim to a number the static gate below can compare against, and keeps
  // the helper safe on its own terms if it ever gains a caller that does not
  // pre-check — the same belt, for the same reason, as the customComfy sibling.
  if (typeof claims.buzzBudget !== 'number' || claims.buzzBudget <= 0) {
    // A DISTINCT message on purpose: the outer gate's is byte-identical, so a
    // test matching the shared text cannot say which one fired — which is how
    // "this copy is unreachable" became a claim resting on a comment.
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'pass-through step: block token missing budget',
    });
  }

  // 🔴 THE ONE CONTROL, AND IT RUNS BEFORE EVERYTHING THAT COSTS SOMETHING —
  // before the orchestrator token, before the quote, before every reservation.
  // A refusal here therefore costs no orchestrator call and has nothing to
  // refund. A denylist the wire does not consult is decoration.
  assertPassThroughStepTypeAllowed(body.$type, body.input);
  await assertBlockTrainingTriggerWordsAllowed({ claims, userId, steps: [body] });
  await assertBlockTrainingModelsAllowed([body]);
  await assertBlockTrainingLicensesAccepted(userId, [body]);
  const { capOutput } = await checkAppStepResources(body.input, userId);

  const { allowMatureContent, isGreen } = resolveBlockMaturity(claims);
  await auditPassThroughPrompts({
    ...passThroughAuditContext(claims, userId, isGreen),
    steps: [body],
  });
  // After the audit, whose refusal of a non-literal prompt is the more specific one.
  await assertStepPositionsAllowed(claims, userId, [body]);
  // The viewer's pick (`body.accountType`) goes first, the rest of the
  // domain-allowed set stays as fallback; absent → Auto (blue-first). The quote
  // below is priced with the same array.
  const currencies = resolveBlockCurrenciesForAccount(isGreen, body.accountType);

  const orchestratorStep = buildPassThroughOrchestratorStep(body);
  // `$type` never reaches the tag array as text — see `buildPassThroughWorkflowTags`.
  const tags = buildPassThroughWorkflowTags(claims, body.$type);

  const token = await getOrchestratorToken(userId, ctx);
  const quote = await quotePassThroughBuzz({
    claims,
    steps: [orchestratorStep],
    tags,
    callerText: JSON.stringify(body.input),
    stepType: body.$type,
    priceCheckLabel: PASS_THROUGH_RECIPE_LABEL,
    token,
    currencies,
    phase: 'submit',
  });
  const { quotedBuzz } = quote;

  // 🔴 THE RESERVATION IS THE LARGER OF THE TWO, AND ONLY AN UNQUOTED STEP GETS
  // `maxBuzz` AS ITS TIMEOUT. The declared ceiling is the floor because the job may accrue up
  // to it; the quote raises the reservation when the orchestrator prices this
  // `$type` above it. Over-reserving only makes a cap stricter, and the terminal
  // settle refunds `ceiling - actual` back down.
  //
  // 🔴 WHAT THIS DOES NOT DO, because the obvious reading is wrong and expensive:
  // it does NOT make the caps an upper bound on real spend. The settle clamps the
  // refund at 0 and nothing raises a counter, so a job billed ABOVE the
  // reservation leaves every counter the submit reserved short by the overage,
  // permanently. The
  // thing that would prevent that is the quote, and this arm deliberately does
  // not fail closed when there is none (see `quotePassThroughBuzz`) — for a
  // GPU-second-metered `$type` the stamped `timeout` still bounds it, but most
  // reachable types are priced per unit at submit, where a timeout bounds
  // wall-clock and nothing else. Operator decision, recorded in the PR.
  //
  // The exception is a training `$type`, refused after the idempotency claim
  // below — see `refuseUnquotedTraining`.
  const ceiling = Math.max(body.maxBuzz, quotedBuzz ?? body.maxBuzz);

  if (quotedBuzz === null) stampUnquotedTimeout(orchestratorStep, body.maxBuzz);

  // (1) STATIC pre-submit gate against the token's per-call budget.
  //
  // 🔴 `pricesAuthorFee: false` — this path charges no author fee, and `ceiling`
  // is not merely compared here: it is what `reserveBlockBuzzSpendForClaims`
  // reserves below and what the terminal settle bills against. That is why the
  // classification matters even though it changes nothing today — a ceiling
  // raised above what the app declared would be BILLED here, not just compared.
  // The helper returns the same number for both values of the flag. 🔴 It is NOT a
  // pass-through for `claims.buzzBudget` — it returns 0 for an editor's private run.
  // See `blockPerCallBudget`.
  //
  // A job refused here can still run as a CONFIRMED job — a fixed-price quote the
  // viewer confirms, named by `quoteId` and charged by
  // `submitConfirmedPassThroughStepWorkflow`, never by this function.
  const perCallBudget = blockPerCallBudget(claims, { pricesAuthorFee: false });
  // `exceedsBuzzBudget` is the predicate the estimate's `overBudget` uses. Its `<= 0`
  // clause changes nothing here: `ceiling >= maxBuzz >= 1` (schema), so with no budget the
  // `ceiling > perCallBudget` half already refuses.
  if (exceedsBuzzBudget(ceiling, perCallBudget)) {
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: ceiling },
        error: `insufficient buzz budget: step ceiling ${ceiling} exceeds budget ${perCallBudget}`,
      },
    };
  }

  // ── GEN IDEMPOTENCY CLAIM — taken BEFORE the cap reservations + orchestrator
  //    submit so two CONCURRENT same-key submits can't BOTH reserve + BOTH
  //    charge. Fail-CLOSED on a redis error; every non-committed exit RELEASEs.
  let genClaimKey: string | null = null;
  if (idempotencyKey) {
    let claim: BlockGenIdempotencyClaim<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>;
    try {
      claim = await claimGenIdempotency<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>(
        userId,
        claims.appBlockId,
        idempotencyKey
      );
    } catch {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'generation idempotency unavailable; please retry',
      });
    }
    if (claim.state === 'replay') return claim.result;
    if (claim.state === 'in_progress') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'a generation with this idempotency key is already in progress',
      });
    }
    genClaimKey = claim.key;
  }

  // 🔴 AFTER THE CLAIM, NOT BEFORE IT: a same-key retry of a submit that already
  // went through must get its replay (or CONFLICT while it is in flight), never
  // a "try again" that invites a second paid run. Still before any reservation,
  // and the claim is released so the key can be retried once a quote exists.
  const refusal = refuseUnquotedTraining(body.$type, quote);
  if (refusal) {
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return refusal;
  }

  // (2) Reserve the CEILING against the per-user cumulative cap.
  let reservation: Awaited<ReturnType<typeof reserveBlockBuzzSpendForClaims>>;
  try {
    reservation = await reserveBlockBuzzSpendForClaims(
      claims,
      userId,
      ceiling,
      undefined,
      blockExternalId
    );
  } catch (e) {
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    throw e;
  }
  const { total, key: buzzCapKey, cap: buzzCap } = reservation;
  if (total > buzzCap) {
    await refundBlockBuzzReservation(reservation, ceiling);
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: ceiling },
        error:
          claims.reviewRunForReal === true
            ? `review run-for-real Buzz cap reached: ${total - ceiling} already ` +
              `spent this review session, this step may cost up to ${ceiling}, ` +
              `session cap is ${buzzCap}`
            : `daily Buzz cap reached: ${total - ceiling} already spent today ` +
              `across your installed apps, this step may cost up to ${ceiling}, ` +
              `daily cap is ${buzzCap}`,
      },
    };
  }

  // ── CONSENT BUDGET — post-paid, so the CEILING is what is reserved and
  // therefore what is judged.
  if (consentBudgetExceeded(reservation)) {
    await refundBlockBuzzReservation(reservation, ceiling);
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: ceiling },
        error: consentBudgetRejection(
          reservation.consent,
          ceiling,
          `this step may cost up to ${ceiling}`
        ),
        errorCode: CONFIRMED_STEP_DAILY_LIMIT_ERROR_CODE,
      },
    };
  }

  // 🔴 (3) Reserve the CEILING against the PER-APP aggregate cap (daily Buzz +
  // velocity) — the guardrail the per-user cap structurally cannot provide,
  // since it is keyed on `appBlockId` with the spender absent from the key.
  // Skipped ONLY for DEV tokens (synthetic non-FK appBlockId), as every kind does.
  let appSpendReserve: { key: AppSpendDailyKey; cost: number } | null = null;
  if (claims.dev !== true) {
    const { reserveAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
    const appSpend = await reserveAppSpend(claims.appBlockId, ceiling);
    if (!appSpend.allowed) {
      await refundBlockBuzzReservation(reservation, ceiling);
      if (genClaimKey) await releaseGenIdempotency(genClaimKey);
      return {
        snapshot: {
          workflowId: 'failed',
          status: 'failed' as const,
          cost: { total: ceiling },
          error:
            appSpend.reason === 'velocity'
              ? 'app generation rate limit reached: this app has run too many generations in a short window — please retry shortly'
              : appSpend.reason === 'unavailable'
              ? 'generation temporarily unavailable — please retry shortly'
              : 'app daily spend cap reached: this app has hit its aggregate daily generation-spend ceiling — please try again later',
        },
      };
    }
    if (appSpend.dailyKey) appSpendReserve = { key: appSpend.dailyKey, cost: ceiling };
  }

  // (4) APP DEV TUNNEL per-session spend backstop.
  let devSessionReserve: { sessionId: string; cost: number } | null = null;
  {
    const { getActiveDevTunnel, reserveDevSessionBuzz } = await import(
      '~/server/services/blocks/dev-tunnel.service'
    );
    const devTunnel = await getActiveDevTunnel(userId, claims.blockId).catch(() => null);
    if (devTunnel) {
      const reserved = await reserveDevSessionBuzz(
        devTunnel.sessionId,
        ceiling,
        devTunnel.spendCapBuzz
      );
      if (!reserved.allowed) {
        await refundBlockBuzzReservation(reservation, ceiling);
        if (appSpendReserve) {
          const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
          await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
        }
        if (genClaimKey) await releaseGenIdempotency(genClaimKey);
        return {
          snapshot: {
            workflowId: 'failed',
            status: 'failed' as const,
            cost: { total: ceiling },
            error:
              `dev tunnel session Buzz cap reached: ${reserved.total} already spent ` +
              `this dev session, this step may cost up to ${ceiling}, ` +
              `session cap is ${devTunnel.spendCapBuzz}`,
          },
        };
      }
      devSessionReserve = { sessionId: devTunnel.sessionId, cost: ceiling };
    }
  }

  // ── Submit. On ANY throw AFTER reserving, refund the CEILING on ALL keys.
  let snapshot: ReturnType<typeof snapshotFromWorkflow>;
  let realizedTransactions: Awaited<ReturnType<typeof submitWorkflow>>['transactions'];
  // The orchestrator's BASE cost, for the DARK author-fee observation. Hoisted
  // for the same reason as `realizedTransactions`, and read off the raw response
  // rather than `snapshot`, for the reason spelled out on the txt2img path.
  let realizedBaseCost: number | null = null;
  // 🔴 `WorkflowCost.variable` — TRUE when the price is a CAP that may settle
  // lower. THIS PATH IS THE MOTIVATING CASE: its spend basis is
  // `snapshot.cost?.total ?? ceiling`, i.e. post-billed against a reserved
  // ceiling, and the settle hook below refunds `ceiling - actual`. Charging an
  // author fee on the cap would be a fee on money the viewer gets back. The
  // author fee is therefore SKIPPED on a cap — under its own counted skip
  // reason, not folded into `base-unavailable`. See
  // `BLOCK_AUTHOR_FEE_PRICE_IS_CAP`; whether a cap-priced path should EVER
  // charge, and on what number, is slice 2's to settle.
  //
  // 🔴 And on THIS path above all: an ABSENT `variable` reads as a final price,
  // the FAIL-OPEN direction — see the txt2img hoist for why `=== true` merges
  // "not-a-cap" with "the orchestrator did not say", and why resolving that
  // tri-state is slice 2's call rather than this slice's.
  let realizedPriceIsCap: boolean | null = null;
  const submittedAt = Date.now();
  try {
    const submitted = await submitWorkflow({
      token,
      body: {
        // The SAME object the quote priced — so the quote and the charge can
        // never describe different work.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        steps: [orchestratorStep as any],
        tags,
        currencies,
        ...outputRestrictions(capOutput, allowMatureContent),
        externalId: blockExternalId,
      },
      ...delegateSubmitAttempts(reservation),
    });
    await markDelegateSubmitted(reservation, submitted.id, blockExternalId);
    snapshot = snapshotFromWorkflow(submitted, await resolveBlockOutputView(claims));
    realizedTransactions = submitted.transactions;
    realizedBaseCost = typeof submitted.cost?.base === 'number' ? submitted.cost.base : null;
    realizedPriceIsCap = submitted.cost?.variable === true;
  } catch (e) {
    await refundBlockBuzzReservation(
      reservation,
      ceiling,
      delegateSubmitOutcome(e, true, blockExternalId)
    );
    if (appSpendReserve) {
      const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
      await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
    }
    if (devSessionReserve) {
      const { refundDevSessionBuzz } = await import('~/server/services/blocks/dev-tunnel.service');
      await refundDevSessionBuzz(devSessionReserve.sessionId, devSessionReserve.cost);
    }
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    throw e;
  }

  const genResult = { snapshot };
  if (genClaimKey) await finalizeGenIdempotency(genClaimKey, genResult);

  // ── Persist the settle record. The terminal poll/cancel hook reads it and
  // refunds `ceiling - actual` on every reservation key. The refund is clamped at
  // 0, so a job that accrues MORE than the ceiling gives nothing back and every
  // cap counter stays at what was reserved — never below it.
  if (snapshot.workflowId && snapshot.workflowId !== 'failed' && snapshot.workflowId !== 'whatif') {
    await persistCustomComfySettle({
      workflowId: snapshot.workflowId,
      buzzCapKey,
      consentBudgetKey: reservation.consent?.key ?? null,
      appSpendKey: appSpendReserve?.key ?? null,
      ...(devSessionReserve ? { devSessionId: devSessionReserve.sessionId } : {}),
      ceiling,
      engine: PASS_THROUGH_ENGINE_LABEL,
      recipe: PASS_THROUGH_RECIPE_LABEL,
      submittedAt,
    });
    // G6 — persistent output queue (best-effort, non-dev), so a pass-through gen
    // rebuilds in listMyWorkflows on reload. Same posture as every other kind.
    if (claims.dev !== true) {
      const realWorkflowId = snapshot.workflowId;
      void (async () => {
        const { upsertBlockWorkflowOnSubmit } = await import(
          '~/server/services/blocks/block-workflows.service'
        );
        await upsertBlockWorkflowOnSubmit({
          workflowId: realWorkflowId,
          appBlockId: claims.appBlockId,
          blockInstanceId: claims.blockInstanceId,
          userId,
          status: snapshot.status,
          mountToken: mountTokenFor(claims, snapshotWorkflowCreatedAt(snapshot)),
        });
      })().catch(() => {
        /* best-effort: a failed queue write never breaks (or slows) submit */
      });
    }
  }

  // ── Durable audit + attribution (parity with every other kind). Both are
  // server-derived from the VERIFIED token claims and fire-and-forget.
  {
    const invocationCost = snapshot.cost?.total ?? ceiling;
    void (async () => {
      const { recordScopeInvocation } = await import(
        '~/server/services/blocks/user-app-surface.service'
      );
      await recordScopeInvocation({
        userId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        scope: 'ai:write:budgeted',
        endpoint: 'workflow:submit',
        statusCode: snapshot.status === 'failed' ? 500 : 200,
        detail: {
          action: 'workflow.submit',
          amount: typeof invocationCost === 'number' ? -Math.abs(invocationCost) : undefined,
          outcome: snapshot.status === 'failed' ? 'failed' : 'ok',
          // 🔴 THE SUBMITTED `$type` IS THE DIMENSION HERE, where the registry
          // arm writes its `step` id — without it every pass-through submit is
          // indistinguishable from every other in `block_scope_invocations`, on
          // the arm whose whole point is that the type set is open. `detail` is a
          // nullable JSON column, so this is additive; unlike a METRIC LABEL
          // (see `PASS_THROUGH_ENGINE_LABEL`) a JSON column has no cardinality
          // budget to blow.
          step: body.$type,
          variant: PASS_THROUGH_ENGINE_LABEL,
          ...(snapshot.workflowId ? { workflowId: snapshot.workflowId } : {}),
        },
        dev: claims.dev === true,
        privateRun: claims.privateRun === true,
      });
    })().catch(() => {
      /* swallowed inside helper */
    });
  }

  // 🔴 SPEND ATTRIBUTION IS DELIBERATELY SKIPPED FOR THE 'whatif' SENTINEL ID ON
  // THIS PATH, AND THAT EXCLUSION IS A DEFENSIVE GUARD RATHER THAN AN ACTIVE
  // BEHAVIOUR CHANGE. Same reasoning as customComfy: the orchestrator stamps a
  // server-minted id on every workflow it returns, whatIf included, so
  // `snapshot.workflowId` is never the sentinel on this path and no attribution
  // row is dropped today. The guard exists so that IF the orchestrator ever
  // returned an id-less workflow — which its OpenAPI permits and its
  // null-omitting serializer would make silent — every viewer's submit would not
  // collapse into one `recordSpendAttribution` row keyed on a shared sentinel,
  // that table being idempotent on (workflowId, appBlockId). And for the same
  // reason as customComfy it is NOT the fee's reasoning: this path charges no
  // author fee, so there is no shared idempotency key and no UNIQUE accrual row
  // at stake. Ledgered in `NO_FEE_PATHS` in
  // `src/server/services/__tests__/no-divergent-author-fee-base.test.ts`.
  const spendWorkflowId = snapshot.workflowId;
  if (
    spendWorkflowId &&
    spendWorkflowId !== 'failed' &&
    spendWorkflowId !== 'whatif' &&
    snapshot.status !== 'failed'
  ) {
    // 🔴 THIS PATH CHARGES NO AUTHOR FEE. It is POST-PAID and reserves the app's
    // declared CEILING, which settles down, so nothing is reserved for a fee. The
    // exemption in the seam ledger keeps the population closed: it fails if this
    // path silently grows a charge OR if the exemption outlives it.
    void (async () => {
      const { recordSpendAttribution } = await import(
        '~/server/services/blocks/buzz-attribution.service'
      );
      const { buzzType, buzzAmount } = deriveBlockSpendBasis(
        realizedTransactions,
        isGreen,
        snapshot.cost?.total ?? ceiling
      );
      await recordSpendAttribution({
        userId,
        buzzAmount,
        buzzType,
        workflowId: spendWorkflowId,
        appId: claims.appId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        privateRun: claims.privateRun === true,
        // A pass-through step carries no model binding and no sharedContentKey
        // (its `.strict()` wire shape has neither).
        modelId: null,
        sharedContentKey: null,
        // BASE generation cost for the DARK author-fee observation — `.base`,
        // never `.total` (which already carries licensing fees and tips) and
        // never `buzzAmount`. Same rule as every other submit path.
        baseGenerationBuzz: realizedBaseCost,
        // 🔴 …and whether that price is a CAP. This path quotes a CEILING and
        // settles down (`snapshot.cost?.total ?? ceiling` above, and the settle
        // hook refunds `ceiling - actual`), so on a cap-priced step the fee is
        // deliberately SKIPPED — a percentage of a number the viewer is partly
        // refunded is a fee on money they did not spend. It is a NAMED,
        // COUNTED skip (`price-is-cap`), never folded into `base-unavailable`,
        // and slice 2 owns the question of what a cap-priced path should charge.
        generationPriceIsCap: realizedPriceIsCap,
        // APP-FACING generation type = `step:<submitted $type>`. 🔴 NAMESPACED,
        // AND THE NAMESPACE IS THE WHOLE POINT: `textToImage` and `customComfy`
        // are THEMSELVES live orchestrator `$type`s, so recording a bare `$type`
        // here would stamp `{kind:'step', $type:'textToImage'}` as an image
        // generation and the per-generation-type author fee would price it as one.
        // Under `step:` the COARSE key of every pass-through row is `step`,
        // which is the key that fee looks up.
        //
        // 🔴 THE SUBTYPE IS CALLER-INFLUENCED — unlike every other value this
        // column holds, it is not drawn from a server-owned set. This arm
        // validates `$type` against nothing but the denylist, so the string is the
        // app's; `resolveBlockGenerationType` bounds it by SHAPE (non-empty,
        // colon-free, length-capped) and degrades anything else to the bare
        // `step`. Same reasoning as `detail.step` on the invocation row above: a
        // TEXT column has no cardinality budget to blow, unlike a metric label.
        //
        // Without this the arm recorded NULL on every generation — the value was
        // simply not passed, and `null` is a legitimate value here, so nothing
        // surfaced it. An untyped spend event can never be typed retrospectively.
        generationType: resolveBlockGenerationType(body),
      });
    })().catch(() => {
      /* best-effort: a failed attribution write never breaks submit */
    });
  }

  return genResult;
}

// App Blocks MULTI-STEP bridge (`kind: 'workflow'`): N pass-through steps as ONE
// workflow. 🔴 The quote is not a maximum for a chained workflow — the
// orchestrator prices a step again once the values it references resolve — so the
// settle corrects the cap counters UP as well as down (`correctOverage`).

type MultiStepWorkflowBody = Extract<BlockWorkflowBody, { kind: 'workflow' }>;

/** Constant observability labels — never a submitted `$type` (metric cardinality). */
const MULTI_STEP_ENGINE_LABEL = 'multistep';
const MULTI_STEP_RECIPE_LABEL = '__workflow__';

/** A refusal a block can branch on: failed-shape snapshot plus an `errorCode`. */
function multiStepRefusal(
  errorCode: NonNullable<BlockWorkflowSnapshot['errorCode']>,
  error: string
): { snapshot: BlockWorkflowSnapshot } {
  return { snapshot: { workflowId: 'failed', status: 'failed', error, errorCode } };
}

/**
 * The checks a `kind:'workflow'` body passes before anything is spent or sent:
 * the step graph, then the step-type denylist on every step. Shared by the
 * estimate and the submit so the two refuse the same bodies.
 *
 * Returns the refusal rather than throwing it: a throw reaches a block as a bare
 * failed snapshot with no `errorCode`.
 */
function prepareMultiStepWorkflow(
  body: MultiStepWorkflowBody
): { refusal: { snapshot: BlockWorkflowSnapshot } } | { steps: ResolvedBlockWorkflowStep[] } {
  const graph = resolveBlockWorkflowGraph(body);
  if (!graph.ok) return { refusal: multiStepRefusal(graph.errorCode, graph.error) };
  for (const [index, step] of graph.steps.entries()) {
    for (const stepType of step.stepTypes) {
      try {
        assertStepTypeAllowed(stepType, `workflow step ${index}`);
      } catch (e) {
        if (!(e instanceof PlatformInternalStepTypeError)) throw e;
        return { refusal: multiStepRefusal('workflow_step_denied', e.message) };
      }
    }
    if (step.stepTypes.some(isTrainingStepTypeIgnoringCase)) {
      return {
        refusal: multiStepRefusal(
          'workflow_step_denied',
          `workflow step ${index}: a training step cannot run inside kind:'workflow' — use kind:'training'`
        ),
      };
    }
  }
  return { steps: graph.steps };
}

/** Each `input` is the app's own object, forwarded unmodified. */
function buildMultiStepOrchestratorSteps(
  steps: readonly ResolvedBlockWorkflowStep[]
): Array<ReturnType<typeof buildPassThroughOrchestratorStep>> {
  return steps.map((step) => ({ $type: step.$type, name: step.name, input: step.input }));
}

/**
 * The multi-step arm's tags — constants only, like the pass-through arm's (see
 * `buildPassThroughWorkflowTags` for why no app text may reach this array), plus
 * the training tag when any step runs a training `$type`.
 */
function buildMultiStepWorkflowTags(
  claims: BlockClaims,
  steps: readonly ResolvedBlockWorkflowStep[]
): string[] {
  const tags = buildWorkflowTags(claims, MULTI_STEP_ENGINE_LABEL, 'workflow');
  return steps.some((step) => step.stepTypes.some(isTrainingStepTypeIgnoringCase))
    ? [...tags, TRAINING_WORKFLOW_TAG]
    : tags;
}

/**
 * The refusal, on both the estimate and the submit, for an unpriced workflow the
 * submit may not run at its ceiling: one running a training step (see
 * `refuseUnquotedTraining`), or one with a `repeat` at any depth. A step
 * `timeout` is a deadline from workflow creation shared by every child of a
 * `repeat`, so it cannot bound their spend.
 */
function refuseUnpricedMultiStep(
  steps: readonly ResolvedBlockWorkflowStep[],
  quote: PassThroughQuote
): { snapshot: BlockWorkflowSnapshot } | null {
  const training = refuseUnquotedTraining(multiStepTrainingType(steps), quote);
  if (training) return training;
  if (quote.quotedBuzz !== null) return null;
  const index = steps.findIndex((step) => step.stepTypes.some(isRepeatStepType));
  if (index === -1) return null;
  return multiStepRefusal(
    'workflow_repeat_unbounded',
    `workflow step ${index}: a workflow with a repeat needs a price quote and ` +
      quoteFailureCause(quote.failure)
  );
}

function multiStepTrainingType(steps: readonly ResolvedBlockWorkflowStep[]): string {
  return steps.flatMap((step) => step.stepTypes).find(isTrainingStepTypeIgnoringCase) ?? '';
}

/** The most one `kind:'workflow'` call may be quoted or reserved at, author fee included. */
function multiStepWorkflowCeiling(perStepBudget: number, stepCount: number): number {
  return Math.min(perStepBudget * stepCount, BLOCK_WORKFLOW_MAX_BUZZ_PER_CALL);
}

/**
 * The timeout, in seconds, each step of an UNQUOTED workflow is stamped with. The
 * timeouts are the only bound on what such a workflow spends, so they share the
 * ceiling that was reserved: summed over the steps, the seconds never exceed it.
 */
function multiStepUnquotedStepTimeout(workflowCeiling: number, stepCount: number): number {
  return Math.floor(workflowCeiling / stepCount);
}

/** The serialized step inputs and arguments — the caller's own text, for a quote refusal. */
function multiStepCallerText(body: MultiStepWorkflowBody): string {
  return JSON.stringify([body.steps.map((step) => step.input), body.arguments ?? null]);
}

/**
 * MULTI-STEP ESTIMATE. One `whatif` for the whole workflow, plus the author fee
 * the submit will reserve — so the number shown is the number reserved.
 *
 * With no quote it is a failed snapshot with no `cost` and an `errorCode` naming
 * the cause, never the spend ceiling shown as a price.
 *
 * 🔴 THE SUBMIT DIFFERS ON PURPOSE (owner decision): the same unquoted body still
 * proceeds there, reserved at the ceiling — only a training `$type` or a `repeat`
 * is refused on both paths (`refuseUnpricedMultiStep`). So a failed estimate does
 * not predict a refused submit.
 */
async function estimateMultiStepWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: MultiStepWorkflowBody;
}) {
  const { ctx, claims, body } = opts;
  const userId = await assertStepRequestAllowed(claims);
  const prepared = prepareMultiStepWorkflow(body);
  if ('refusal' in prepared) return prepared.refusal;
  await assertBlockTrainingTriggerWordsAllowed({ claims, userId, steps: prepared.steps });
  await assertBlockTrainingModelsAllowed(prepared.steps);
  await assertStepPositionsAllowed(claims, userId, prepared.steps, body.arguments);
  await checkAppStepResources(body, userId, { workflow: true });
  // Per-WORKFLOW pick: the orchestrator takes one `currencies` list per workflow.
  const currencies = resolveBlockCurrenciesForAccount(
    resolveBlockMaturity(claims).isGreen,
    body.accountType
  );

  const orchestratorSteps = buildMultiStepOrchestratorSteps(prepared.steps);
  // A mint failure is a missing quote here (`unavailable`), not a throw as on the
  // submit, which must not reserve anything it cannot send.
  const token = await getOrchestratorToken(userId, ctx).catch(() => null);
  let quote: PassThroughQuote = { quotedBuzz: null, failure: { kind: 'unavailable' } };
  if (token) {
    quote = await quotePassThroughBuzz({
      claims,
      steps: orchestratorSteps,
      tags: buildMultiStepWorkflowTags(claims, prepared.steps),
      workflowArguments: body.arguments,
      callerText: multiStepCallerText(body),
      stepType: prepared.steps.map((step) => step.$type).join(','),
      priceCheckLabel: MULTI_STEP_RECIPE_LABEL,
      token,
      currencies,
      phase: 'estimate',
    });
  } else {
    recordStepPriceCheck(MULTI_STEP_RECIPE_LABEL, 'estimate_absent');
  }

  const refusal = refuseUnpricedMultiStep(prepared.steps, quote);
  if (refusal) return refusal;
  if (quote.quotedBuzz === null) {
    const { errorCode, error } = unquotedWorkflowEstimateRefusal(quote.failure);
    return multiStepRefusal(errorCode, error);
  }

  const { whatIfResult } = quote;
  const workflowGenerationType = resolveBlockGenerationType(body);
  // DISCLOSING QUOTE — the same call the submit makes, on the same `cost.base`.
  const authorFeeQuote = await quoteBlockAuthorFee({
    baseGenerationBuzz: whatIfResult.cost?.base,
    priceIsCap: whatIfResult.cost?.variable,
    generationType: workflowGenerationType,
    appId: claims.appId,
    viewerUserId: userId,
    workflowLabel: BLOCK_AUTHOR_FEE_ESTIMATE_LABEL,
    privateRun: claims.privateRun === true,
    // Unbounded surface — see the flag's own note on `quoteBlockAuthorFee`.
    suppressQuoteLogs: true,
  });
  // One local feeds both the sum and `cost.authorFee`, so they cannot disagree.
  const shownAuthorFeeBuzz = authorFeeQuote.charge ? authorFeeQuote.feeBuzz : 0;
  const shownBuzz = quote.quotedBuzz + shownAuthorFeeBuzz;
  // The submit's static gate: the whole workflow, fee included, against the workflow
  // ceiling (`submitMultiStepWorkflow`, `pricesAuthorFee: true`). No confirmable path.
  const workflowCeiling = multiStepWorkflowCeiling(
    blockPerCallBudget(claims, { pricesAuthorFee: true }),
    prepared.steps.length
  );

  return {
    snapshot: {
      // Non-empty sentinel: the SDK's inbound validator drops empty-workflowId
      // snapshots. The block treats estimate as a cost quote and never polls it.
      workflowId: 'wf_estimate',
      status: 'pending' as const,
      // quoted: the workflow's generation quote, without the fee (== total - authorFee; no floor on this kind).
      cost: { total: shownBuzz, authorFee: shownAuthorFeeBuzz, quoted: quote.quotedBuzz },
      ...estimateBudgetFields(shownBuzz, workflowCeiling),
    },
  };
}

/**
 * MULTI-STEP SUBMIT. Same order and refund rules as
 * `submitPassThroughStepWorkflow`, plus the author fee priced in before the gate.
 */
async function submitMultiStepWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: MultiStepWorkflowBody;
  /** OPTIONAL client idempotency key → orchestrator externalId. */
  idempotencyKey?: string;
}) {
  const { ctx, claims, body, idempotencyKey } = opts;

  const blockExternalId = idempotencyKey
    ? composeBlockExternalId(claims.appBlockId, idempotencyKey)
    : mintServerBlockExternalId();

  const userId = await assertStepRequestAllowed(claims);

  // 🔴 BEFORE EVERYTHING THAT COSTS SOMETHING — the orchestrator token, the quote
  // and every reservation. A refusal here costs no orchestrator call and has
  // nothing to refund.
  const prepared = prepareMultiStepWorkflow(body);
  if ('refusal' in prepared) return prepared.refusal;
  await assertBlockTrainingTriggerWordsAllowed({ claims, userId, steps: prepared.steps });
  await assertBlockTrainingModelsAllowed(prepared.steps);
  await assertBlockTrainingLicensesAccepted(userId, prepared.steps);
  const { capOutput } = await checkAppStepResources(body, userId, { workflow: true });
  const stepCount = prepared.steps.length;

  const { allowMatureContent, isGreen } = resolveBlockMaturity(claims);
  await auditPassThroughPrompts({
    ...passThroughAuditContext(claims, userId, isGreen),
    steps: prepared.steps,
  });
  // After the audit, whose refusal of a non-literal prompt is the more specific one.
  await assertStepPositionsAllowed(claims, userId, prepared.steps, body.arguments);
  // Per-WORKFLOW pick (see the schema): one `currencies` list for every step.
  const currencies = resolveBlockCurrenciesForAccount(isGreen, body.accountType);

  const orchestratorSteps = buildMultiStepOrchestratorSteps(prepared.steps);
  const tags = buildMultiStepWorkflowTags(claims, prepared.steps);
  const workflowGenerationType = resolveBlockGenerationType(body);

  const token = await getOrchestratorToken(userId, ctx);
  const quote = await quotePassThroughBuzz({
    claims,
    steps: orchestratorSteps,
    tags,
    workflowArguments: body.arguments,
    callerText: multiStepCallerText(body),
    stepType: prepared.steps.map((step) => step.$type).join(','),
    priceCheckLabel: MULTI_STEP_RECIPE_LABEL,
    token,
    currencies,
    phase: 'submit',
  });
  const { quotedBuzz } = quote;
  const whatIfResult = quote.quotedBuzz === null ? null : quote.whatIfResult;

  // `pricesAuthorFee: true` — the number compared against it carries the fee.
  // 🔴 NOT a pass-through for `claims.buzzBudget`: it is 0 for an editor's
  // private run. See `blockPerCallBudget`.
  const perStepBudget = blockPerCallBudget(claims, { pricesAuthorFee: true });
  const workflowCeiling = multiStepWorkflowCeiling(perStepBudget, stepCount);

  // 🔴 THE AUTHOR FEE IS PRICED IN BEFORE THE GATE AND BEFORE EVERY RESERVATION,
  // as on the txt2img and registered-step paths: `reserveBuzz` is what the budget
  // gate and all four reservations are taken against, so the fee has to be inside
  // it. ONE fee for the whole workflow, on the whole workflow's `cost.base`; with
  // no quote there is no base and no fee.
  const authorFeeQuote = await quoteBlockAuthorFee({
    baseGenerationBuzz: whatIfResult?.cost?.base,
    priceIsCap: whatIfResult?.cost?.variable,
    generationType: workflowGenerationType,
    appId: claims.appId,
    viewerUserId: userId,
    workflowLabel: blockExternalId,
    privateRun: claims.privateRun === true,
  });
  const reservedAuthorFeeBuzz = authorFeeQuote.charge ? authorFeeQuote.feeBuzz : 0;
  // 🔴 TWO NUMBERS, for the reason spelled out in `submitStepWorkflow`: the settle
  // compares the orchestrator's GENERATION cost against the generation leg alone.
  // Quoted → the quote. Unquoted → the ceiling.
  const reserveGenerationBuzz = quotedBuzz ?? workflowCeiling;
  const reserveBuzz = reserveGenerationBuzz + reservedAuthorFeeBuzz;
  const refusalCost = { total: reserveBuzz, authorFee: reservedAuthorFeeBuzz };

  // With no quote each step gets an equal share of the ceiling as its timeout —
  // the pass-through arm's fallback. (An unpriced workflow with a `repeat` never
  // gets here; see `refuseUnpricedMultiStep`.)
  if (quotedBuzz === null) {
    const stepTimeout = multiStepUnquotedStepTimeout(workflowCeiling, stepCount);
    for (const step of orchestratorSteps) stampUnquotedTimeout(step, stepTimeout);
  }

  // (1) STATIC pre-submit gate: the whole workflow, fee included, must fit under
  // the ceiling. A zero ceiling refuses everything — without that clause an
  // unquoted workflow would reserve 0 against a ceiling of 0 and pass.
  // `exceedsBuzzBudget` (the estimate's `overBudget` predicate) is exactly
  // `workflowCeiling <= 0 || reserveBuzz > workflowCeiling`.
  if (exceedsBuzzBudget(reserveBuzz, workflowCeiling)) {
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: refusalCost,
        // Two bounds, two sentences: the app's own budget, or the platform limit on
        // one multi-step call, which no budget raises.
        error:
          workflowCeiling < perStepBudget * stepCount
            ? `insufficient buzz budget: workflow price ${reserveBuzz} exceeds the limit of ` +
              `${BLOCK_WORKFLOW_MAX_BUZZ_PER_CALL} Buzz for one multi-step call`
            : `insufficient buzz budget: workflow price ${reserveBuzz} exceeds budget ` +
              `${workflowCeiling} (${stepCount} steps at ${perStepBudget} each)`,
      },
    };
  }

  // ── GEN IDEMPOTENCY CLAIM — before the reservations and the orchestrator
  //    submit, so two concurrent same-key submits cannot both reserve and both
  //    charge. Fail-CLOSED on a redis error; every non-committed exit RELEASEs.
  let genClaimKey: string | null = null;
  if (idempotencyKey) {
    let claim: BlockGenIdempotencyClaim<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>;
    try {
      claim = await claimGenIdempotency<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>(
        userId,
        claims.appBlockId,
        idempotencyKey
      );
    } catch {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'generation idempotency unavailable; please retry',
      });
    }
    if (claim.state === 'replay') return claim.result;
    if (claim.state === 'in_progress') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'a generation with this idempotency key is already in progress',
      });
    }
    genClaimKey = claim.key;
  }

  // After the claim, not before it — see the same line in
  // `submitPassThroughStepWorkflow`.
  const unpricedRefusal = refuseUnpricedMultiStep(prepared.steps, quote);
  if (unpricedRefusal) {
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return unpricedRefusal;
  }

  // (2) Reserve against the per-user cumulative cap.
  let reservation: Awaited<ReturnType<typeof reserveBlockBuzzSpendForClaims>>;
  try {
    reservation = await reserveBlockBuzzSpendForClaims(
      claims,
      userId,
      reserveBuzz,
      undefined,
      blockExternalId
    );
  } catch (e) {
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    throw e;
  }
  const { total, key: buzzCapKey, cap: buzzCap } = reservation;
  if (total > buzzCap) {
    await refundBlockBuzzReservation(reservation, reserveBuzz);
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: refusalCost,
        error:
          claims.reviewRunForReal === true
            ? `review run-for-real Buzz cap reached: ${total - reserveBuzz} already ` +
              `spent this review session, this workflow may cost up to ${reserveBuzz}, ` +
              `session cap is ${buzzCap}`
            : `daily Buzz cap reached: ${total - reserveBuzz} already spent today ` +
              `across your installed apps, this workflow may cost up to ${reserveBuzz}, ` +
              `daily cap is ${buzzCap}`,
      },
    };
  }

  // ── CONSENT BUDGET — the viewer's own per-app ceiling, on the same number.
  if (consentBudgetExceeded(reservation)) {
    await refundBlockBuzzReservation(reservation, reserveBuzz);
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: refusalCost,
        error: consentBudgetRejection(
          reservation.consent,
          reserveBuzz,
          `this workflow may cost up to ${reserveBuzz}`
        ),
        errorCode: CONFIRMED_STEP_DAILY_LIMIT_ERROR_CODE,
      },
    };
  }

  // 🔴 (3) Reserve against the PER-APP aggregate cap (daily Buzz + velocity).
  // The velocity ceiling counts generations: one per step, or one per iteration
  // of a `repeat`. Skipped ONLY for DEV tokens, as every kind does.
  const units = prepared.steps.reduce((sum, step) => sum + step.generations, 0);
  let appSpendReserve: { key: AppSpendDailyKey; cost: number } | null = null;
  if (claims.dev !== true) {
    const { reserveAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
    const appSpend = await reserveAppSpend(claims.appBlockId, reserveBuzz, { units });
    if (!appSpend.allowed) {
      await refundBlockBuzzReservation(reservation, reserveBuzz);
      if (genClaimKey) await releaseGenIdempotency(genClaimKey);
      return {
        snapshot: {
          workflowId: 'failed',
          status: 'failed' as const,
          cost: refusalCost,
          error:
            appSpend.reason === 'velocity'
              ? 'app generation rate limit reached: this app has run too many generations in a short window — please retry shortly'
              : appSpend.reason === 'unavailable'
              ? 'generation temporarily unavailable — please retry shortly'
              : 'app daily spend cap reached: this app has hit its aggregate daily generation-spend ceiling — please try again later',
        },
      };
    }
    if (appSpend.dailyKey) appSpendReserve = { key: appSpend.dailyKey, cost: reserveBuzz };
  }

  // (4) APP DEV TUNNEL per-session spend backstop.
  let devSessionReserve: { sessionId: string; cost: number } | null = null;
  {
    const { getActiveDevTunnel, reserveDevSessionBuzz } = await import(
      '~/server/services/blocks/dev-tunnel.service'
    );
    const devTunnel = await getActiveDevTunnel(userId, claims.blockId).catch(() => null);
    if (devTunnel) {
      const reserved = await reserveDevSessionBuzz(
        devTunnel.sessionId,
        reserveBuzz,
        devTunnel.spendCapBuzz
      );
      if (!reserved.allowed) {
        await refundBlockBuzzReservation(reservation, reserveBuzz);
        if (appSpendReserve) {
          const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
          await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
        }
        if (genClaimKey) await releaseGenIdempotency(genClaimKey);
        return {
          snapshot: {
            workflowId: 'failed',
            status: 'failed' as const,
            cost: refusalCost,
            error:
              `dev tunnel session Buzz cap reached: ${reserved.total} already spent ` +
              `this dev session, this workflow may cost up to ${reserveBuzz}, ` +
              `session cap is ${devTunnel.spendCapBuzz}`,
          },
        };
      }
      devSessionReserve = { sessionId: devTunnel.sessionId, cost: reserveBuzz };
    }
  }

  // ── Submit. On ANY throw AFTER reserving, refund on ALL keys and re-throw.
  let snapshot: ReturnType<typeof snapshotFromWorkflow>;
  let realizedTransactions: Awaited<ReturnType<typeof submitWorkflow>>['transactions'];
  // Read off the raw response, never `snapshot` — see the txt2img path.
  let realizedBaseCost: number | null = null;
  let realizedPriceIsCap: boolean | null = null;
  const submittedAt = Date.now();
  try {
    const submitted = await submitWorkflow({
      token,
      body: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        steps: orchestratorSteps as any,
        tags,
        currencies,
        ...outputRestrictions(capOutput, allowMatureContent),
        ...(body.arguments ? { arguments: body.arguments } : {}),
        // Which steps this submit named, so a later poll can tell them from a
        // step the orchestrator added. See `WORKFLOW_METADATA_BLOCK_STEPS_KEY`.
        metadata: {
          [WORKFLOW_METADATA_BLOCK_STEPS_KEY]: buildBlockWorkflowStepsMetadata(prepared.steps),
        },
        externalId: blockExternalId,
      },
    });
    snapshot = snapshotFromWorkflow(submitted, await resolveBlockOutputView(claims));
    realizedTransactions = submitted.transactions;
    realizedBaseCost = typeof submitted.cost?.base === 'number' ? submitted.cost.base : null;
    realizedPriceIsCap = submitted.cost?.variable === true;
  } catch (e) {
    await refundBlockBuzzReservation(reservation, reserveBuzz);
    if (appSpendReserve) {
      const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
      await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
    }
    if (devSessionReserve) {
      const { refundDevSessionBuzz } = await import('~/server/services/blocks/dev-tunnel.service');
      await refundDevSessionBuzz(devSessionReserve.sessionId, devSessionReserve.cost);
    }
    if (genClaimKey) await releaseGenIdempotency(genClaimKey);
    throw e;
  }

  const genResult = { snapshot };
  if (genClaimKey) await finalizeGenIdempotency(genClaimKey, genResult);

  if (snapshot.workflowId && snapshot.workflowId !== 'failed' && snapshot.workflowId !== 'whatif') {
    // ── The settle record. The terminal poll/cancel hook refunds
    // `ceiling − actual` on every reservation key and, because this record asks
    // for it, ADDS `actual − ceiling` when the workflow billed above its quote.
    await persistCustomComfySettle({
      workflowId: snapshot.workflowId,
      buzzCapKey,
      consentBudgetKey: reservation.consent?.key ?? null,
      appSpendKey: appSpendReserve?.key ?? null,
      ...(devSessionReserve ? { devSessionId: devSessionReserve.sessionId } : {}),
      // 🔴 The GENERATION leg, not `reserveBuzz`: settle compares it against the
      // generation's realized `cost.total`; the fee is a separate charge.
      ceiling: reserveGenerationBuzz,
      engine: MULTI_STEP_ENGINE_LABEL,
      recipe: MULTI_STEP_RECIPE_LABEL,
      submittedAt,
      correctOverage: true,
    });
    // G6 — persistent output queue (best-effort, non-dev), as every kind does.
    if (claims.dev !== true) {
      const realWorkflowId = snapshot.workflowId;
      void (async () => {
        const { upsertBlockWorkflowOnSubmit } = await import(
          '~/server/services/blocks/block-workflows.service'
        );
        await upsertBlockWorkflowOnSubmit({
          workflowId: realWorkflowId,
          appBlockId: claims.appBlockId,
          blockInstanceId: claims.blockInstanceId,
          userId,
          status: snapshot.status,
          mountToken: mountTokenFor(claims, snapshotWorkflowCreatedAt(snapshot)),
        });
      })().catch(() => {
        /* best-effort: a failed queue write never breaks (or slows) submit */
      });
    }
  }

  // ── Durable audit row, server-derived from the VERIFIED claims, fire-and-forget.
  {
    const realizedCost = snapshot.cost?.total;
    const invocationCost = typeof realizedCost === 'number' ? realizedCost : reserveBuzz;
    void (async () => {
      const { recordScopeInvocation } = await import(
        '~/server/services/blocks/user-app-surface.service'
      );
      await recordScopeInvocation({
        userId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        scope: 'ai:write:budgeted',
        endpoint: 'workflow:submit',
        statusCode: snapshot.status === 'failed' ? 500 : 200,
        detail: {
          action: 'workflow.submit',
          amount: -Math.abs(invocationCost),
          outcome: snapshot.status === 'failed' ? 'failed' : 'ok',
          // The submitted `$type` of every step, in order — a JSON column, so no
          // cardinality budget (unlike the metric labels above).
          steps: prepared.steps.map((step) => step.$type),
          variant: 'workflow',
          ...(snapshot.workflowId ? { workflowId: snapshot.workflowId } : {}),
        },
        dev: claims.dev === true,
        privateRun: claims.privateRun === true,
      });
    })().catch(() => {
      /* swallowed inside helper */
    });
  }

  const spendWorkflowId = snapshot.workflowId;
  // 🔴 `'whatif'` EXCLUDED — see the txt2img guard: the fee's idempotency key and
  // its UNIQUE accrual row are both derived from this id.
  if (
    spendWorkflowId &&
    spendWorkflowId !== 'failed' &&
    spendWorkflowId !== 'whatif' &&
    snapshot.status !== 'failed'
  ) {
    const realizedGenerationCost = snapshot.cost?.total;
    const spendBasis = deriveBlockSpendBasis(
      realizedTransactions,
      isGreen,
      // The GENERATION leg; the author fee is a separate charge with its own row.
      typeof realizedGenerationCost === 'number' ? realizedGenerationCost : reserveGenerationBuzz
    );

    // 🔴 THE VIEWER-FACING DEBIT, AWAITED, CLAMPED TO WHAT WAS RESERVED ABOVE —
    // one charge for the whole workflow. See the txt2img path for the reasoning.
    await chargeBlockAuthorFee({
      workflowId: spendWorkflowId,
      appId: claims.appId,
      appBlockId: claims.appBlockId,
      viewerUserId: userId,
      buzzType: spendBasis.buzzType,
      baseGenerationBuzz: realizedBaseCost,
      priceIsCap: realizedPriceIsCap,
      generationType: workflowGenerationType,
      reservedAuthorFeeBuzz,
      privateRun: claims.privateRun === true,
    });

    void (async () => {
      const { recordSpendAttribution } = await import(
        '~/server/services/blocks/buzz-attribution.service'
      );
      const { buzzType, buzzAmount } = spendBasis;
      await recordSpendAttribution({
        userId,
        buzzAmount,
        buzzType,
        workflowId: spendWorkflowId,
        appId: claims.appId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        privateRun: claims.privateRun === true,
        modelId: null,
        sharedContentKey: null,
        generationType: workflowGenerationType,
        baseGenerationBuzz: realizedBaseCost,
        generationPriceIsCap: realizedPriceIsCap,
      });
    })().catch(() => {
      /* best-effort: a failed attribution write never breaks submit */
    });
  }

  return genResult;
}

// ── App Blocks VIEWER-CONFIRMED QUOTES (`kind:'training'` + the confirmed step) ──
//
// Two kinds of job may be charged ABOVE the token's per-call budget, and only
// against a price the viewer confirmed in host chrome:
//   - `kind:'training'` — an ai-toolkit LoRA run (`tq_…` quotes);
//   - a CONFIRMED pass-through step — one `kind:'step'` `$type` job whose FIXED
//     orchestrator price exceeds the per-call budget (`sq_…` quotes).
//
// 🔴 ONE PATH, NOT TWO COPIES. Everything both kinds do is here once: the token gate
// (`quotedGrantTokenGate` / `assertQuotedGrantRequestAllowed`), the session-only
// consent preamble (`authorizeQuotedGrantConsentRequest`), the preview and consent
// handlers (`previewQuoteGrantFor` / `consentQuoteGrantFor`) and the submit
// (`submitConfirmedQuoteWorkflow`). What genuinely differs is a kind ARM built by the
// kind's own entry point (`submitTrainingWorkflow`, `submitConfirmedPassThroughStepWorkflow`):
// run resolution, the run identity (`trainingRunKey` vs the
// consumed quote), the ceiling (training clamps, a step refuses above its maximum),
// what the preview adds, and the copy. Neither kind charges an author fee.
//
// The quote store is `block-quote-grant.service`; the grant check is
// `blockQuoteGrantRefusal` in block-scope.middleware. The flags are per kind
// (`app-blocks-training-kind`, `app-blocks-confirmed-step`).

type QuotedGrantAuth = {
  userId: number;
  user: SessionUser;
  features: Record<string, boolean | undefined>;
};

/**
 * The per-kind words in every refusal and log line. Strings only — the training ones
 * are the exact strings that arm has always sent, which a block may already match on.
 */
const QUOTED_GRANT_COPY = {
  training: {
    /** Subject of the token-gate refusals. */
    noun: 'training',
    /** `<x> quote not found …`, `the <x> price …`, `the <x> body …`. */
    quoteNoun: 'training',
    /** Cost clause subject: `<x> costs N`. */
    costNoun: 'this training run',
    /** `insufficient buzz budget: <x> N exceeds the per-<unit> limit M`. */
    unitNoun: 'training run',
    unit: 'run',
    notConfirmed: 'this training run has not been confirmed by the viewer in this session',
    notEnoughBuzz: 'Not enough Buzz for this training run.',
    flagOff: 'training from apps is not enabled',
    submitFailedLog: 'block-training-submit-failed',
    unconfirmed:
      'the training run could not be confirmed — it may be running; check your trainings before retrying',
  },
  step: {
    noun: 'a confirmed step',
    quoteNoun: 'step',
    costNoun: 'this job',
    unitNoun: 'job',
    unit: 'job',
    notConfirmed: 'this step has not been confirmed by the viewer in this session',
    notEnoughBuzz: 'Not enough Buzz for this job.',
    flagOff: 'confirmed steps from apps are not enabled',
    submitFailedLog: 'block-confirmed-step-submit-failed',
    unconfirmed:
      'the job could not be confirmed — it may be running; check your generations before retrying',
  },
} as const satisfies Record<BlockQuoteGrantKind, Record<string, string>>;

/**
 * THE token rule for every viewer-confirmed quote, both kinds, and every phase that
 * touches one (estimate grant, preview, consent, submit) — the
 * refusal message, or the token's per-call budget.
 *
 * 🔴 ONE RULE FOR BOTH KINDS, AND THE TEST FOR IT IS "CAN THE VIEWER REACH A HOST
 * CONFIRM?". The grant exists because the viewer confirmed THIS price in host chrome,
 * so a token may use it exactly when the page that minted it renders that chrome:
 *   - PAGE tokens only. The model slot registers no confirm handler; the shared
 *     dispatcher NACKs the run messages there.
 *   - DEV tokens are refused — the local harness, the dev tunnel and the mod-review
 *     sandbox (a review token is `dev`). The harness has no host page; the tunnel and
 *     the review sandbox run on synthetic ids (`ephemeral-…`, `pubreq_…`) with no
 *     grant row, no consent leg and no per-app reservation, so a confirmed charge
 *     there would bypass caps the confirm does not replace. `reviewRunForReal` is
 *     named too, belt and braces, though it is always `dev`.
 *   - A PRIVATE RUN IS ALLOWED, for its owner (or a moderator). It renders in the same `PageBlockHost`
 *     on the run page (surface `private-run`), whose confirm handlers are not gated
 *     on that surface, so they see and click the same host-owned confirm. Its
 *     spend reserves against the private-run cap (`PRIVATE_RUN_BUZZ_CAP`) instead of
 *     the daily one. An EDITOR's private run is read-only: `blockPerCallBudget`
 *     returns 0 for it, so it is refused below as "missing budget".
 *   This was the training arm's rule already; the step arm briefly refused private
 *   runs too, which was the drift this unification removed.
 *   - The spend scope, and a positive per-call budget (0 = none minted, or editor).
 */
async function quotedGrantTokenGate(
  kind: BlockQuoteGrantKind,
  claims: BlockClaims
): Promise<{ refusal: string } | { perCallBudget: number }> {
  const copy = QUOTED_GRANT_COPY[kind];
  if (!isPageToken(claims)) return { refusal: `${copy.noun} is page-only` };
  if (claims.dev === true || claims.reviewRunForReal === true) {
    return { refusal: `${copy.noun} is not available from a development or review session` };
  }
  if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
    return { refusal: 'block lacks ai:write:budgeted scope' };
  }
  const perCallBudget = blockPerCallBudget(claims, { pricesAuthorFee: false });
  if (perCallBudget <= 0) return { refusal: 'block token missing budget' };
  return { perCallBudget };
}

/** The kind's own flag, for the token SUBJECT's hydrated session user (never `ctx.user`). */
async function isQuotedGrantKindEnabled(
  kind: BlockQuoteGrantKind,
  user: SessionUser
): Promise<boolean> {
  const { isAppBlocksConfirmedStepEnabled, isAppBlocksTrainingKindEnabled } = await import(
    '~/server/services/app-blocks-flag'
  );
  return kind === 'training'
    ? isAppBlocksTrainingKindEnabled({ user })
    : isAppBlocksConfirmedStepEnabled({ user });
}

/**
 * The hard gate every viewer-confirmed request passes first — training estimate,
 * preview, consent and submit, for both kinds — so a caller can never price or
 * confirm a job it could not submit. See
 * `quotedGrantTokenGate` for the token rule; then the subject, the App Blocks
 * kill-switch, the kind's flag and the subject's feature flags. Hub/OAuth claims never
 * reach the tRPC bridge (`verifyBlockToken` admits only signed block JWTs).
 */
async function assertQuotedGrantRequestAllowed(
  kind: BlockQuoteGrantKind,
  claims: BlockClaims,
  ctx: Context
): Promise<QuotedGrantAuth> {
  const copy = QUOTED_GRANT_COPY[kind];
  const gate = await quotedGrantTokenGate(kind, claims);
  if ('refusal' in gate) throw new TRPCError({ code: 'FORBIDDEN', message: gate.refusal });
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: `${copy.noun} requires an authenticated viewer`,
    });
  }
  await assertAppBlocksEnabledForTokenUser(userId);
  const user = await getBlockSessionUser(userId);
  if (!(await isQuotedGrantKindEnabled(kind, user))) {
    throw new TRPCError({ code: 'FORBIDDEN', message: copy.flagOff });
  }
  const { getFeatureFlagsLazy } = await import('~/server/services/feature-flags.service');
  const features = getFeatureFlagsLazy({ user, req: ctx.req });
  return { userId, user, features: features as Record<string, boolean | undefined> };
}

/**
 * The preamble of the SESSION-bound preview and consent procedures, both kinds: the
 * bridge token, the spend scope, a real subject, that subject being the signed-in user
 * the request arrived with, then the same gate the estimate and submit run.
 */
async function authorizeQuotedGrantConsentRequest(
  kind: BlockQuoteGrantKind,
  blockToken: string,
  ctx: Context,
  sessionUserId: number
): Promise<{ claims: BlockClaims; auth: QuotedGrantAuth }> {
  const claims = await authorizeBlockBridgeToken(blockToken);
  if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
  }
  const subject = parseSubjectUserId(claims.sub);
  if (subject == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: `${QUOTED_GRANT_COPY[kind].noun} requires an authenticated viewer`,
    });
  }
  assertBlockSubjectIsSessionUser(subject, sessionUserId);
  const auth = await assertQuotedGrantRequestAllowed(kind, claims, ctx);
  return { claims, auth };
}

/**
 * The read-only consent PREVIEW, both kinds: every number the host's confirm shows,
 * resolved from the server-stored quote, never from the block. Confers nothing.
 *
 * Shared fields: `quoteId`, `total`, `expiresAt`, `shortfall` (Buzz the viewer is short
 * by; `null` when the balance could not be read), and the viewer's own daily limit
 * (`dailyLimit`, `exceedsDailyLimit` — on an ordinary page token the submit refuses
 * such a job too, whatever the viewer clicks; on a private run this read is the only
 * check, see the note at the read below). The kind adds what its dialog shows: the run and its
 * blob keys for training (the host shows its own uploads for them), the `$type` for a step.
 */
async function previewQuoteGrantFor(
  kind: BlockQuoteGrantKind,
  ctx: Context,
  sessionUserId: number,
  input: { blockToken: string; quoteId: string }
) {
  const { claims, auth } = await authorizeQuotedGrantConsentRequest(
    kind,
    input.blockToken,
    ctx,
    sessionUserId
  );
  const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
  if (!rate.allowed) {
    recordBridgeRateLimitRefusal('previewQuoteGrant', 'catalog', claims, rate.retryAfterSeconds);
    throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
  }
  const binding = {
    userId: auth.userId,
    appBlockId: claims.appBlockId,
    blockInstanceId: claims.blockInstanceId,
  };
  const { readQuoteGrant } = await import('~/server/services/blocks/block-quote-grant.service');
  const quote = await readQuoteGrant<BlockQuoteGrantRecord & Record<string, unknown>>(
    kind,
    input.quoteId,
    binding
  );
  if (!quote) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: `${QUOTED_GRANT_COPY[kind].quoteNoun} quote not found or expired`,
    });
  }
  // Fail-open to `null` (unknown): here it only decides whether the dialog offers a
  // top-up; the submit runs the same read as its own gate.
  let shortfall: number | null = null;
  try {
    shortfall = Math.max(0, quote.total - (await readBlockSpendableBuzz(claims, auth.userId)));
  } catch {
    shortfall = null;
  }
  // 🔴 PER KIND, DELIBERATELY — AND DO NOT RELAX THE STEP SIDE.
  //
  // STEP: fail-CLOSED. Its dialog shows the limit and refuses on it, so a limit it
  // cannot read must not be shown as "no limit" — the preview fails.
  //
  // 🔴 ON A PRIVATE RUN THIS READ IS THE ONLY DAILY-LIMIT CHECK THERE IS. The submit
  // enforces the limit through its reservation's consent leg, and
  // `reserveBlockBuzzSpendForClaims` returns `consent: null` for a private-run token
  // (it reserves against the private-run cap instead). So for an ordinary page token
  // the submit backs this read up; for a private run nothing does. An earlier version
  // of this comment said "either way the submit enforces the limit" — that was false
  // for private runs.
  //
  // TRAINING: fail-open. The limit fields are an additive extra its dialog does not
  // use, and before they existed the training preview made no limit read at all; a
  // failed read yields "unknown" (`null` / `false`) and the preview still succeeds. On
  // an ordinary token the submit still enforces the limit. A training PRIVATE run NEVER
  // gets a daily-limit check, whether or not this read succeeds: the submit has no
  // consent leg there and the training host does not act on `exceedsDailyLimit`. That
  // is how training private runs behaved before this read existed; the private-run cap
  // bounds them.
  const { readConsentDailyLimit } = await import('~/server/services/blocks/scope-grant.service');
  let limit: Awaited<ReturnType<typeof readConsentDailyLimit>>;
  try {
    limit = await readConsentDailyLimit(auth.userId, claims.appBlockId, quote.total);
  } catch (e) {
    if (kind !== 'training') throw e;
    limit = null;
  }
  const shared = {
    quoteId: quote.quoteId,
    total: quote.total,
    expiresAt: quote.expiresAt,
    shortfall,
    dailyLimit: limit
      ? { limit: limit.limit, spentToday: limit.spentToday, remaining: limit.remaining }
      : null,
    exceedsDailyLimit: limit?.exceeds ?? false,
  };
  if (kind === 'step') {
    return {
      ...shared,
      stepType: String(quote.stepType),
      fundingOrder: confirmedStepFundingOrder(claims, quote.accountType),
      ...(await previewStandingConsent(claims, auth, quote.total, limit)),
    };
  }
  return {
    ...shared,
    imageCount: quote.imageCount as number,
    modelName: quote.modelName as string,
    epochs: quote.epochs as number | null,
    steps: quote.steps as number | null,
    itemKeys: quote.itemKeys as string[],
  };
}

/**
 * The viewer's CONFIRMATION, both kinds: records that the signed-in viewer confirmed
 * this exact quote. Only this can confirm one, and it requires the viewer's own session,
 * which the block (holding nothing but its token) cannot present — that is the control;
 * the host dialog before it is the consent surface. It does not extend the quote's
 * life, and a confirmed quote is still single-use, still re-quoted at submit and still
 * bound by every cap the submit reserves against (on an ordinary page token that
 * includes the viewer's daily limit; a private run reserves against its own cap).
 */
async function consentQuoteGrantFor(
  kind: BlockQuoteGrantKind,
  ctx: Context,
  sessionUserId: number,
  input: { blockToken: string; quoteId: string }
) {
  const { claims, auth } = await authorizeQuotedGrantConsentRequest(
    kind,
    input.blockToken,
    ctx,
    sessionUserId
  );
  // The read bucket, like the preview: one Redis read + write per call.
  const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
  if (!rate.allowed) {
    recordBridgeRateLimitRefusal('consentQuoteGrant', 'catalog', claims, rate.retryAfterSeconds);
    throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
  }
  const { recordQuoteGrantConsent } = await import(
    '~/server/services/blocks/block-quote-grant.service'
  );
  const updated = await recordQuoteGrantConsent(
    kind,
    input.quoteId,
    { userId: auth.userId, appBlockId: claims.appBlockId, blockInstanceId: claims.blockInstanceId },
    sessionUserId
  );
  if (!updated) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: `${QUOTED_GRANT_COPY[kind].quoteNoun} quote not found or expired`,
    });
  }
  return { quoteId: updated.quoteId, total: updated.total, consented: true as const };
}

/**
 * `standing`: may this job run without a prompt; `standingOffer`: should the confirm offer the
 * opt-in. Both false on any error (the host draws the per-job confirm). A private run never
 * qualifies: its spend has no daily-limit reservation.
 */
async function previewStandingConsent(
  claims: BlockClaims,
  auth: QuotedGrantAuth,
  total: number,
  limit: { exceeds: boolean } | null
): Promise<{ standing: boolean; standingOffer: boolean }> {
  const none = { standing: false, standingOffer: false };
  if (claims.privateRun === true || total > BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB) return none;
  try {
    const { isAppConfirmedStepWithinLimitEnabled } = await import(
      '~/server/services/app-blocks-flag'
    );
    if (!(await isAppConfirmedStepWithinLimitEnabled({ user: auth.user }))) return none;
    const { readConfirmWithinLimit, resolveConsentSpendPosture } = await import(
      '~/server/services/blocks/scope-grant.service'
    );
    const maxJob = await readConfirmWithinLimit(auth.userId, claims.appBlockId, 'read');
    if (maxJob != null && total <= maxJob) {
      return { standing: limit != null && !limit.exceeds, standingOffer: false };
    }
    if (limit) return { standing: false, standingOffer: !limit.exceeds };
    const posture = await resolveConsentSpendPosture({
      userId: auth.userId,
      appBlockId: claims.appBlockId,
      db: 'read',
    });
    return { standing: false, standingOffer: posture.kind === 'no-budget' };
  } catch {
    return none;
  }
}

/**
 * Records a STANDING consent to one step quote: no click, because the viewer opted in for this
 * app and the job fits what is left of their daily limit. Session only, like the click. Every
 * condition the preview reported is checked again here on the primary, then one burst slot is
 * taken; any refusal tells the host to draw the per-job confirm instead.
 */
async function consentQuoteGrantStandingFor(
  ctx: Context,
  sessionUserId: number,
  input: { blockToken: string; quoteId: string }
) {
  const { claims, auth } = await authorizeQuotedGrantConsentRequest(
    'step',
    input.blockToken,
    ctx,
    sessionUserId
  );
  const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
  if (!rate.allowed) {
    recordBridgeRateLimitRefusal(
      'consentQuoteGrantStanding',
      'catalog',
      claims,
      rate.retryAfterSeconds
    );
    throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
  }
  const refuse = (message: string): never => {
    throw new TRPCError({ code: 'FORBIDDEN', message });
  };
  if (claims.privateRun === true) refuse('a private run asks for each job');
  const { isAppConfirmedStepWithinLimitEnabled } = await import(
    '~/server/services/app-blocks-flag'
  );
  if (!(await isAppConfirmedStepWithinLimitEnabled({ user: auth.user }))) {
    refuse('running jobs without asking is not enabled');
  }
  const binding = {
    userId: auth.userId,
    appBlockId: claims.appBlockId,
    blockInstanceId: claims.blockInstanceId,
  };
  const [{ readStepQuote, recordStepQuoteStandingConsent }, scopeGrant, rateLimit] =
    await Promise.all([
      import('~/server/services/blocks/block-quote-grant.service'),
      import('~/server/services/blocks/scope-grant.service'),
      import('~/server/utils/block-catalog-rate-limit'),
    ]);
  const quote = await readStepQuote(input.quoteId, binding);
  if (!quote) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'step quote not found or expired' });
  }
  if (quote.total > BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB)
    refuse('this job is above the per-job maximum');
  const maxJob = await scopeGrant.readConfirmWithinLimit(auth.userId, claims.appBlockId);
  if (maxJob == null) refuse("you have not chosen to run this app's jobs without asking");
  if (quote.total > maxJob!)
    refuse('this job costs more than the jobs you chose to run without asking');
  const limit = await scopeGrant.readConsentDailyLimit(auth.userId, claims.appBlockId, quote.total);
  if (!limit || limit.exceeds) refuse('this job does not fit what is left of your daily limit');
  if (!(await rateLimit.claimBlockStandingConsentSlot(auth.userId, claims.appBlockId))) {
    // The claim reads no TTL: the window's length bounds the wait.
    throwAppRateLimited(
      'apps.standing-consent',
      BLOCK_STANDING_CONSENT_RATE_LIMIT_WINDOW_SECONDS,
      'too many jobs without asking in the last minute'
    );
  }
  const updated = await recordStepQuoteStandingConsent(input.quoteId, binding, sessionUserId);
  if (!updated) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'step quote not found or expired' });
  }
  return { quoteId: updated.quoteId, total: updated.total, consented: true as const };
}

/**
 * The preamble of the two OUTPUT UNLOCK procedures: the bridge token, the spend scope, a real
 * subject who is the signed-in user the request arrived with (the host's own dialog is the
 * consent; the block, holding only its token, cannot present the session), App Blocks on for
 * them, and the catalog rate limit. A development or review session is refused, as for the
 * viewer-confirmed quotes: a dev tunnel or review sandbox must not move a viewer's real Yellow
 * Buzz.
 */
async function authorizeOutputUnlockRequest(blockToken: string, sessionUserId: number) {
  const claims = await authorizeBlockBridgeToken(blockToken);
  if (!claims.scopes.includes(CONSENT_SPEND_SCOPE)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'block lacks ai:write:budgeted scope' });
  }
  if (claims.dev === true || claims.reviewRunForReal === true) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'unlocking an output is not available from a development or review session',
    });
  }
  const userId = parseSubjectUserId(claims.sub);
  if (userId == null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'unlocking an output requires an authenticated viewer',
    });
  }
  assertBlockSubjectIsSessionUser(userId, sessionUserId);
  await assertAppBlocksEnabledForTokenUser(userId);
  const rate = await checkBlockCatalogRateLimit(claims.blockInstanceId);
  if (!rate.allowed) {
    recordBridgeRateLimitRefusal('unlockOutput', 'catalog', claims, rate.retryAfterSeconds);
    throwAppRateLimited('apps.catalog', rate.retryAfterSeconds);
  }
  return { claims, userId };
}

/**
 * The real-world side of `block-output-unlock.service`, bound to one verified viewer, app and
 * workflow. Operator decisions: an unlock is NET ZERO against every limit (no reservation of the
 * viewer's daily limit, the app's aggregate cap or the platform cap: the original spend already
 * counted, and the orchestrator's swap moves the same amount from Blue to Yellow), and it carries
 * no author share. The only funds check is the orchestrator's own Yellow balance.
 */
async function outputUnlockDeps(opts: {
  ctx: Context;
  claims: BlockClaims;
  userId: number;
  workflowId: string;
}) {
  const { ctx, claims, userId, workflowId } = opts;
  const [unlockService, { acquireOutputUnlockLock }, orchestration, workflows] = await Promise.all([
    import('~/server/services/blocks/block-output-unlock.service'),
    import('~/server/services/blocks/block-output-unlock-lock'),
    import('~/server/services/orchestrator/orchestration-new.service'),
    import('~/server/services/orchestrator/workflows'),
  ]);
  let tokenPromise: Promise<string> | undefined;
  const token = () => (tokenPromise ??= getOrchestratorToken(userId, ctx));
  const deps: OutputUnlockDeps = {
    readWorkflow: async () => getWorkflow({ token: await token(), path: { workflowId } }),
    assertUnlockAllowed: () =>
      orchestration.assertUnlockAllowed({
        domain: resolveBlockMaturity(claims).isGreen ? 'green' : 'red',
      }),
    assertUnlockReleasesOutput: async () =>
      orchestration.assertUnlockReleasesOutput({
        token: await token(),
        workflowId,
        outsideComicEditor: true,
      }),
    liftRestriction: async () => {
      await assertCallerCanSpendOnRunningWork(userId, ctx.req);
      return workflows.liftWorkflowMatureRestriction({
        token: await token(),
        workflowId,
        signal: AbortSignal.timeout(unlockService.OUTPUT_UNLOCK_ORCHESTRATOR_TIMEOUT_MS),
      });
    },
    acquireLock: () => acquireOutputUnlockLock(workflowId),
    warnChargedNotReleased: (entry) => {
      recordBlockUnlockChargedNotReleased(entry.readBackFailed);
      logToAxiom({
        type: 'warning',
        name: 'app-block-unlock-charged-not-released',
        details: entry,
      });
    },
    warnOutcomeUnknown: (entry) => {
      recordBlockUnlockOutcomeUnknown();
      logToAxiom({ type: 'warning', name: 'app-block-unlock-outcome-unknown', details: entry });
    },
  };
  return { deps, unlockService };
}

/** What a kind's arm hands the shared submit once the quote is claimed and checked. */
type QuotedGrantSubmitPlan = {
  /** The orchestrator step — the SAME object is re-quoted and submitted. */
  step: Record<string, unknown>;
  tags: string[];
  /**
   * The orchestrator's fail-closed fixed price for `step`, or `null`, priced with
   * the `currencies` the submit sends.
   */
  requote: (token: string, currencies: BlockCurrencies) => Promise<number | null>;
  /** `detail.step` / `detail.variant` on the scope-invocation row. */
  invocation: { step: string; variant: string };
  /** Constant settle labels (metric cardinality). */
  settle: { engine: string; recipe: string };
  /** Hold the output to PG-13 (`outputRestrictions`). */
  capOutput?: boolean;
};

/**
 * The kind-specific half of a confirmed-quote submit. Built by the kind's entry point;
 * every hook runs inside the shared sequence below, in this order.
 */
type QuotedGrantSubmitArm = {
  kind: BlockQuoteGrantKind;
  /** The body's `quoteId`, if any. */
  quoteId: string | undefined;
  /** Refused with this when the body names no quote. */
  missingQuoteMessage: string;
  /**
   * The body's preferred Buzz pool, or `undefined` (Auto). A training body names
   * none. Resolved before the quote is claimed, so a disallowed pick consumes nothing.
   */
  accountType: BuzzSpendType | undefined;
  /**
   * The quote-binding hash of this body — the quote must have been priced for exactly
   * it. A FUNCTION, called after the quote is claimed and its ceiling checked, so a
   * body the kind refuses to hash is refused there, behind the gate.
   */
  bodyHash: () => Promise<string>;
  /** `resolveBlockGenerationType(body)` — the attribution row's generation type. */
  generationType: ReturnType<typeof resolveBlockGenerationType>;
  /** Extra fields on the submit-failure log line. */
  logFields: Record<string, unknown>;
  /** Kind refusals that must run before anything costs something (after the gate). */
  preflight?: (auth: QuotedGrantAuth) => void | Promise<void>;
  /**
   * The orchestrator `externalId` this job is submitted under, and what a DEFINITE
   * submit records. Computed before the replay claim.
   */
  runIdentity: (
    auth: QuotedGrantAuth,
    quoteId: string
  ) => Promise<{ externalId: string; onDefiniteSubmit: () => Promise<void> }>;
  /**
   * THE money gate: the per-job ceiling for this claimed quote, or the refusal. `standing`: the
   * quote was consented by the viewer's opt-in, which holds only if the reservation has a
   * daily-limit leg.
   */
  ceiling: (
    quote: BlockQuoteGrantRecord,
    userId: number
  ) => { ceiling: number; standing?: boolean } | { refusal: TRPCError };
  /** Resolve the step to quote and submit (and run the kind's own admission checks). */
  plan: (auth: QuotedGrantAuth, quote: BlockQuoteGrantRecord) => Promise<QuotedGrantSubmitPlan>;
};

/**
 * CONFIRMED-QUOTE SUBMIT, both kinds. Post-paid on the pass-through arm's reservation
 * belt, but the ceiling is the viewer-confirmed quote, not the token's per-call budget.
 *
 * Order: gate → kind preflight → currencies (a disallowed `accountType` refused) → a
 * quote named → run identity → per-quote replay claim (a lost-response retry of this submit replays) → consume the quote once → the
 * kind's ceiling (binding, confirmation, validity, maximum) → body hash → the kind's
 * plan → a fail-closed re-quote, refused if it rose → the balance → reservations
 * (per-user daily cap → the viewer's daily limit → per-app cap → dev-session) →
 * submit → owner check. Nothing that costs Buzz happens before the re-quote check, and
 * every refusal before the submit releases the claim and refunds what it reserved.
 */
async function submitConfirmedQuoteWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  arm: QuotedGrantSubmitArm;
}) {
  const { ctx, claims, arm } = opts;
  const copy = QUOTED_GRANT_COPY[arm.kind];
  const auth = await assertQuotedGrantRequestAllowed(arm.kind, claims, ctx);
  const { userId } = auth;
  await arm.preflight?.(auth);
  const { allowMatureContent, isGreen } = resolveBlockMaturity(claims);
  // Before the replay claim and the quote consume: a disallowed pick is a
  // BAD_REQUEST that leaves the quote usable. The re-quote and the submit both
  // send this array.
  const currencies = resolveBlockCurrenciesForAccount(isGreen, arm.accountType);
  const quoteId = arm.quoteId;
  if (!quoteId) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: arm.missingQuoteMessage });
  }
  const { externalId: blockExternalId, onDefiniteSubmit } = await arm.runIdentity(auth, quoteId);

  // The replay claim is per QUOTE. The colon is outside the client key charset, so this
  // claim can never collide with a key a block chose.
  let claim: BlockGenIdempotencyClaim<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>;
  try {
    claim = await claimGenIdempotency<{ snapshot: ReturnType<typeof snapshotFromWorkflow> }>(
      userId,
      claims.appBlockId,
      `${arm.kind}-quote:${quoteId}`
    );
  } catch {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'generation idempotency unavailable; please retry',
    });
  }
  if (claim.state === 'replay') return claim.result;
  if (claim.state === 'in_progress') {
    throw new TRPCError({
      code: 'CONFLICT',
      message: `${copy.costNoun} is already being submitted`,
    });
  }
  const genClaimKey = claim.key;

  // Everything before a reservation. Any refusal releases the claim.
  let jobBuzz: number;
  let confirmedTotal: number;
  let standing = false;
  let plan: QuotedGrantSubmitPlan;
  let token: string;
  try {
    const { claimQuoteGrant } = await import('~/server/services/blocks/block-quote-grant.service');
    const quote = await claimQuoteGrant(arm.kind, quoteId);
    if (!quote) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `${copy.quoteNoun} quote not found, expired or already used — estimate again`,
      });
    }
    // THE money gate, and the ONLY check of the quote's binding and confirmation —
    // deliberately not repeated here, so the kind's ceiling is load-bearing rather
    // than a shadowed second copy.
    const grant = arm.ceiling(quote, userId);
    if ('refusal' in grant) throw grant.refusal;
    standing = grant.standing === true;
    // The burst bound on jobs that run without a confirm is taken HERE, when the job runs: a
    // quote can be submitted long after its standing consent, so a slot taken at consent alone
    // would let earlier-consented quotes be bunched. After the quote claim, so the slot is spent
    // on a real attempt; fails closed (a store error refuses), and the quote is used up.
    if (standing && !(await claimBlockStandingSubmitSlot(userId, claims.appBlockId))) {
      throwAppRateLimited(
        'apps.standing-submit',
        BLOCK_STANDING_CONSENT_RATE_LIMIT_WINDOW_SECONDS,
        'too many jobs without asking in the last minute'
      );
    }
    if (quote.bodyHash !== (await arm.bodyHash())) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `the ${copy.quoteNoun} body differs from the one that was quoted — estimate again`,
      });
    }
    confirmedTotal = quote.total;
    plan = await arm.plan(auth, quote);
    token = await getOrchestratorToken(userId, ctx);

    const requote = await plan.requote(token, currencies);
    if (requote === null) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: `the ${copy.quoteNoun} price could not be confirmed — estimate again`,
      });
    }
    if (requote > quote.total) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `the ${copy.quoteNoun} price changed from ${quote.total} to ${requote} Buzz since it was confirmed — estimate again`,
      });
    }
    // The per-job maximum half of the ceiling. Training CLAMPS its ceiling to its
    // maximum, so a confirmed quote above it is refused HERE; a step's ceiling refuses
    // such a quote itself (its ceiling is the confirmed total, so this line cannot fire
    // for a step — the check above already did).
    if (requote > grant.ceiling) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `insufficient buzz budget: ${copy.unitNoun} ${requote} exceeds the per-${copy.unit} limit ${grant.ceiling}`,
      });
    }
    // A definite refusal before anything is reserved: the orchestrator's own funds
    // refusal is definite only on its first attempt. Fail-open on a balance-read error
    // — the orchestrator still checks.
    let spendable: number | null = null;
    try {
      spendable = await readBlockSpendableBuzz(claims, userId);
    } catch {
      spendable = null;
    }
    if (spendable !== null && spendable < requote) {
      throw new TRPCError({ code: 'FORBIDDEN', message: copy.notEnoughBuzz });
    }
    jobBuzz = requote;
  } catch (e) {
    await releaseGenIdempotency(genClaimKey);
    throw e;
  }

  const costClause = `${copy.costNoun} costs ${jobBuzz}`;

  // ── Reserve the re-quoted price against the per-user cumulative cap.
  let reservation: Awaited<ReturnType<typeof reserveBlockBuzzSpendForClaims>>;
  try {
    reservation = await reserveBlockBuzzSpendForClaims(claims, userId, jobBuzz);
  } catch (e) {
    await releaseGenIdempotency(genClaimKey);
    throw e;
  }
  const { total, key: buzzCapKey, cap: buzzCap } = reservation;
  if (total > buzzCap) {
    await refundBlockBuzzReservation(reservation, jobBuzz);
    await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: jobBuzz },
        error:
          claims.privateRun === true
            ? `private run Buzz cap reached: ${costClause}, cap is ${buzzCap}`
            : `daily Buzz cap reached: ${total - jobBuzz} already spent today ` +
              `across your installed apps, ${costClause}, daily cap is ${buzzCap}`,
      },
    };
  }

  // 🔴 THE VIEWER'S OWN DAILY LIMIT — never overridden by the confirm, and refused with
  // a machine-readable code (both kinds) so a host can name the limit and where to
  // raise it rather than show a generic failure. This fires only where the reservation
  // HAS a consent leg: a private-run token has none (`consent: null`), so there the
  // step preview's fail-closed read is the only daily-limit check.
  if (consentBudgetExceeded(reservation)) {
    await refundBlockBuzzReservation(reservation, jobBuzz);
    await releaseGenIdempotency(genClaimKey);
    return {
      snapshot: {
        workflowId: 'failed',
        status: 'failed' as const,
        cost: { total: jobBuzz },
        error: consentBudgetRejection(reservation.consent, jobBuzz, costClause),
        errorCode: CONFIRMED_STEP_DAILY_LIMIT_ERROR_CODE,
      },
    };
  }
  // A standing consent is bounded by the viewer's daily limit; with no limit leg (the limit was
  // removed since) nothing bounds it, so it is refused like an unconfirmed quote.
  if (standing && !reservation.consent) {
    await refundBlockBuzzReservation(reservation, jobBuzz);
    await releaseGenIdempotency(genClaimKey);
    throw new TRPCError({ code: 'FORBIDDEN', message: copy.notConfirmed });
  }

  // Per-app aggregate (daily Buzz + velocity). `claims.dev` is refused by the gate, so
  // this always runs; the condition is kept so the shape matches every other arm.
  let appSpendReserve: { key: AppSpendDailyKey; cost: number } | null = null;
  if (claims.dev !== true) {
    const { reserveAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
    const appSpend = await reserveAppSpend(claims.appBlockId, jobBuzz);
    if (!appSpend.allowed) {
      await refundBlockBuzzReservation(reservation, jobBuzz);
      await releaseGenIdempotency(genClaimKey);
      return {
        snapshot: {
          workflowId: 'failed',
          status: 'failed' as const,
          cost: { total: jobBuzz },
          error:
            appSpend.reason === 'velocity'
              ? 'app generation rate limit reached: this app has run too many generations in a short window — please retry shortly'
              : appSpend.reason === 'unavailable'
              ? 'generation temporarily unavailable — please retry shortly'
              : 'app daily spend cap reached: this app has hit its aggregate daily generation-spend ceiling — please try again later',
        },
      };
    }
    if (appSpend.dailyKey) appSpendReserve = { key: appSpend.dailyKey, cost: jobBuzz };
  }

  // Dev-tunnel per-session backstop, as on every other arm.
  let devSessionReserve: { sessionId: string; cost: number } | null = null;
  {
    const { getActiveDevTunnel, reserveDevSessionBuzz } = await import(
      '~/server/services/blocks/dev-tunnel.service'
    );
    const devTunnel = await getActiveDevTunnel(userId, claims.blockId).catch(() => null);
    if (devTunnel) {
      const reserved = await reserveDevSessionBuzz(
        devTunnel.sessionId,
        jobBuzz,
        devTunnel.spendCapBuzz
      );
      if (!reserved.allowed) {
        await refundBlockBuzzReservation(reservation, jobBuzz);
        if (appSpendReserve) {
          const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
          await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
        }
        await releaseGenIdempotency(genClaimKey);
        return {
          snapshot: {
            workflowId: 'failed',
            status: 'failed' as const,
            cost: { total: jobBuzz },
            error:
              `dev tunnel session Buzz cap reached: ${reserved.total} already spent ` +
              `this dev session, ${costClause}, ` +
              `session cap is ${devTunnel.spendCapBuzz}`,
          },
        };
      }
      devSessionReserve = { sessionId: devTunnel.sessionId, cost: jobBuzz };
    }
  }

  // ── Submit — the SAME step object the re-quote priced. No `timeout`: the job is
  // bounded by its confirmed price, never by an app-supplied number.
  const submittedAt = Date.now();
  let submitted: Awaited<ReturnType<typeof submitWorkflow>>;
  try {
    try {
      submitted = await submitWorkflow({
        token,
        body: {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          steps: [plan.step as any],
          tags: plan.tags,
          currencies,
          ...outputRestrictions(!!plan.capOutput, allowMatureContent),
          externalId: blockExternalId,
        },
      });
    } catch (e) {
      // DEFINITE only for a 4xx on the first attempt (see
      // `isDefiniteOrchestratorSubmitRefusal`): refunded below. Anything else is
      // AMBIGUOUS — an earlier attempt may have created and charged the job.
      const definite = isDefiniteOrchestratorSubmitRefusal(e);
      const failure = getOrchestratorSubmitFailure(e);
      logToAxiom({
        name: copy.submitFailedLog,
        type: definite ? 'warning' : 'error',
        outcome: definite ? 'refused' : 'unconfirmed',
        userId,
        appBlockId: claims.appBlockId,
        quoteId,
        ...arm.logFields,
        externalId: blockExternalId,
        code: e instanceof TRPCError ? e.code : null,
        attempt: failure?.attempt ?? null,
        status: failure?.status ?? null,
        error: e instanceof Error ? e.message : String(e),
      });
      if (definite) throw e;
      // AMBIGUOUS: the reservations are NOT refunded. With no workflow id there is no
      // settle record, so nothing reconciles them later — each stays counted until its
      // own window key expires. The run identity is not advanced.
      await releaseGenIdempotency(genClaimKey);
      return {
        snapshot: {
          workflowId: 'failed',
          status: 'failed' as const,
          cost: { total: jobBuzz },
          error: copy.unconfirmed,
        },
        submissionUnconfirmed: true as const,
      };
    }
    // The owner check the training form's own submit runs: a job the orchestrator
    // attributed to someone else is torn down and refused — a definite outcome for
    // this viewer, so it is refunded below like a refusal.
    const { assertWorkflowOwner } = await import(
      '~/server/services/orchestrator/assert-workflow-owner'
    );
    await assertWorkflowOwner(submitted, userId, token);
  } catch (e) {
    // A DEFINITE refusal (a first-attempt orchestrator 4xx, or an owner mismatch): no
    // job is charged to this viewer, so every reservation is refunded.
    await refundBlockBuzzReservation(reservation, jobBuzz);
    if (appSpendReserve) {
      const { refundAppSpend } = await import('~/server/services/blocks/app-spend-cap.service');
      await refundAppSpend(appSpendReserve.key, appSpendReserve.cost);
    }
    if (devSessionReserve) {
      const { refundDevSessionBuzz } = await import('~/server/services/blocks/dev-tunnel.service');
      await refundDevSessionBuzz(devSessionReserve.sessionId, devSessionReserve.cost);
    }
    await releaseGenIdempotency(genClaimKey);
    throw e;
  }
  const snapshot = snapshotFromWorkflow(submitted, await resolveBlockOutputView(claims));
  const realizedTransactions = submitted.transactions;
  const realizedBaseCost = typeof submitted.cost?.base === 'number' ? submitted.cost.base : null;
  const realizedPriceIsCap = submitted.cost?.variable === true;

  // 🔴 THE CONFIRMED PRICE IS A PROMISE TO THE VIEWER; DETECT IT BEING BROKEN. The
  // re-quote and the real submit are separate orchestrator calls, so a submit billed
  // ABOVE what the viewer is charged here (a price change between the two, or a job
  // whose submit-time price differs from its `whatif`) cannot be prevented — the charge
  // has already happened — and the settle refund clamps at 0, so no cap counter would
  // show it. Counted (`civitai_app_block_confirmed_quote_overcharge_total{kind}`) and
  // logged with the detail the counter must not carry.
  const realizedTotal = submitted.cost?.total;
  if (typeof realizedTotal === 'number' && realizedTotal > jobBuzz) {
    recordConfirmedQuoteOvercharge(arm.kind);
    logToAxiom({
      name: 'block-confirmed-quote-overcharge',
      type: 'error',
      kind: arm.kind,
      userId,
      appBlockId: claims.appBlockId,
      quoteId,
      ...arm.logFields,
      workflowId: submitted.id ?? null,
      confirmedBuzz: confirmedTotal,
      chargedBuzz: jobBuzz,
      realizedBuzz: realizedTotal,
    });
  }

  if (arm.kind === 'step') {
    recordConfirmedStepSubmit(submitFailureAppBlockLabel(claims), standing ? 'standing' : 'click');
  }
  const genResult = { snapshot };
  await finalizeGenIdempotency(genClaimKey, genResult);
  // Only a DEFINITE submit advances the run identity; an ambiguous failure (above) does not.
  await onDefiniteSubmit();

  // ── Settle record + persistent output queue, as on the other post-paid arms.
  if (snapshot.workflowId && snapshot.workflowId !== 'failed' && snapshot.workflowId !== 'whatif') {
    await persistCustomComfySettle({
      workflowId: snapshot.workflowId,
      buzzCapKey,
      consentBudgetKey: reservation.consent?.key ?? null,
      appSpendKey: appSpendReserve?.key ?? null,
      ...(devSessionReserve ? { devSessionId: devSessionReserve.sessionId } : {}),
      ceiling: jobBuzz,
      engine: plan.settle.engine,
      recipe: plan.settle.recipe,
      submittedAt,
    });
    const realWorkflowId = snapshot.workflowId;
    void (async () => {
      const { upsertBlockWorkflowOnSubmit } = await import(
        '~/server/services/blocks/block-workflows.service'
      );
      await upsertBlockWorkflowOnSubmit({
        workflowId: realWorkflowId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        userId,
        status: snapshot.status,
        mountToken: mountTokenFor(claims, snapshotWorkflowCreatedAt(snapshot)),
      });
    })().catch(() => {
      /* best-effort: a failed queue write never breaks (or slows) submit */
    });
  }

  // ── Durable audit row, server-derived and fire-and-forget.
  {
    const invocationCost = snapshot.cost?.total ?? jobBuzz;
    void (async () => {
      const { recordScopeInvocation } = await import(
        '~/server/services/blocks/user-app-surface.service'
      );
      await recordScopeInvocation({
        userId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        scope: 'ai:write:budgeted',
        endpoint: 'workflow:submit',
        statusCode: snapshot.status === 'failed' ? 500 : 200,
        detail: {
          action: 'workflow.submit',
          amount: typeof invocationCost === 'number' ? -Math.abs(invocationCost) : undefined,
          outcome: snapshot.status === 'failed' ? 'failed' : 'ok',
          step: plan.invocation.step,
          variant: plan.invocation.variant,
          ...(snapshot.workflowId ? { workflowId: snapshot.workflowId } : {}),
          ...(arm.kind === 'step' ? { consentKind: standing ? 'standing' : 'click' } : {}),
        },
        dev: claims.dev === true,
        privateRun: claims.privateRun === true,
      });
    })().catch(() => {
      /* swallowed inside helper */
    });
  }

  // 🔴 SPEND ATTRIBUTION IS DELIBERATELY SKIPPED FOR THE 'whatif' SENTINEL ID ON
  // THIS PATH, AND THAT EXCLUSION IS A DEFENSIVE GUARD RATHER THAN AN ACTIVE
  // BEHAVIOUR CHANGE. Same reasoning as the pass-through arm. No author fee for either
  // kind (ledgered in `NO_FEE_PATHS`): the viewer confirms ONE exact price, so a fee on
  // top would charge more than they confirmed.
  const spendWorkflowId = snapshot.workflowId;
  if (
    spendWorkflowId &&
    spendWorkflowId !== 'failed' &&
    spendWorkflowId !== 'whatif' &&
    snapshot.status !== 'failed'
  ) {
    void (async () => {
      const { recordSpendAttribution } = await import(
        '~/server/services/blocks/buzz-attribution.service'
      );
      const { buzzType, buzzAmount } = deriveBlockSpendBasis(
        realizedTransactions,
        isGreen,
        snapshot.cost?.total ?? jobBuzz
      );
      await recordSpendAttribution({
        userId,
        buzzAmount,
        buzzType,
        workflowId: spendWorkflowId,
        appId: claims.appId,
        appBlockId: claims.appBlockId,
        blockInstanceId: claims.blockInstanceId,
        privateRun: claims.privateRun === true,
        modelId: null,
        sharedContentKey: null,
        baseGenerationBuzz: realizedBaseCost,
        generationPriceIsCap: realizedPriceIsCap,
        generationType: arm.generationType,
      });
    })().catch(() => {
      /* best-effort: a failed attribution write never breaks submit */
    });
  }

  return genResult;
}

// ── The confirmed pass-through STEP kind (`sq_…`) ──────────────────────────────
//
// ONE pass-through job whose FIXED orchestrator price exceeds the token's per-call
// budget. The estimate stores the price as a quote (`grantConfirmedStepQuote`); the
// host reads it back and records the viewer's confirmation through the shared
// session-only preview/consent pair; `submitConfirmedPassThroughStepWorkflow` builds
// the step arm for the shared submit.
//
// 🔴 DELIBERATE LIMITS, all decided by the product owner:
//   - FIXED PRICES ONLY. A quote is grantable only when the orchestrator priced the job
//     with a positive, non-variable total — the viewer confirms what they are charged.
//   - ANY pass-through `$type` (the platform denylist still applies), up to
//     `BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB`.
//   - The token rule is `quotedGrantTokenGate`'s, shared with training.
//   - The viewer's own opted-in DAILY LIMIT binds and the confirm never overrides it:
//     at the submit's reservation on an ordinary page token, and at the preview (the
//     only check on a private run, which reserves against its own cap instead).

/**
 * The refusal per `blockConfirmedStepCeiling` reason — one message per reason. A
 * FUNCTION, not a module-scope table: it reads `BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB`,
 * and many router suites mock the middleware module with an explicit export list, so a
 * module-load read of a new export would fail every one of them at import.
 */
function confirmedStepCeilingRefusal(
  reason: Exclude<ReturnType<typeof blockConfirmedStepCeiling>, { ceiling: number }>['refusal']
): TRPCError {
  switch (reason) {
    case 'no-budget':
      return new TRPCError({
        code: 'FORBIDDEN',
        message: 'confirmed step: block token missing budget',
      });
    case 'not-bound':
      return new TRPCError({
        code: 'FORBIDDEN',
        message: 'this step quote belongs to a different viewer, app or install — estimate again',
      });
    case 'not-confirmed':
      return new TRPCError({ code: 'FORBIDDEN', message: QUOTED_GRANT_COPY.step.notConfirmed });
    case 'invalid-total':
      return new TRPCError({
        code: 'BAD_REQUEST',
        message: 'this step quote has no valid price — estimate again',
      });
    case 'above-max':
      return new TRPCError({
        code: 'FORBIDDEN',
        message: `this job costs more than the per-job limit of ${BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB} Buzz for apps`,
      });
  }
}

/** What a block is told when it tries to run a TRAINING `$type` as a confirmed step. */
const CONFIRMED_STEP_TRAINING_TYPE_MESSAGE =
  "a training step type cannot run as a confirmed step — use kind:'training'";

/**
 * A training `$type` (`training`, `imageResourceTraining`) is never a CONFIRMED step.
 *
 * A confirmed quote is what lets a job cost more than the per-call budget. For training
 * that grant belongs to `kind:'training'`, which resolves the run against the training
 * service's own gates, checks the training flag, and is confirmed in the page host,
 * which shows only images it uploaded. A training `$type` granted
 * a STEP quote would run above the budget, under the step flag, with none of that.
 *
 * ⚠️ WHAT THIS DOES NOT CHANGE: a training `$type` priced WITHIN the per-call budget
 * still runs through the ordinary pass-through arm, exactly as it did before confirmed
 * steps existed. This only keeps the ABOVE-budget grant on the training kind.
 *
 * Checked at BOTH the grant and the submit. Step types are matched case-insensitively,
 * consistent with the denylist (`isTrainingStepTypeIgnoringCase`).
 */
function assertNotTrainingStepType(stepType: string): void {
  if (isTrainingStepTypeIgnoringCase(stepType)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: CONFIRMED_STEP_TRAINING_TYPE_MESSAGE });
  }
}

/**
 * The quote-binding hash of a confirmed-step body, or a BAD_REQUEST naming the offending
 * path when its `input` is not plain JSON.
 *
 * 🔴 THE HASH IS ONLY A BINDING IF EVERY VALUE IN THE BODY REACHES IT. `input` is
 * `Record<string, unknown>` and the transport can carry a `Date`, `Map`, `Set` or
 * `BigInt`; hashed loosely those all collapse to the same bytes, so a quote confirmed
 * for one such body would also match a different one. The store's canonical form
 * therefore REFUSES anything that is not plain JSON, and this turns that refusal into
 * the caller-facing error — at the grant and again at the submit.
 */
async function hashConfirmedStepBodyOrRefuse(body: PassThroughStepBody): Promise<string> {
  const { hashPassThroughStepBody, isNonJsonQuotedBodyError } = await import(
    '~/server/services/blocks/block-quote-grant.service'
  );
  try {
    return hashPassThroughStepBody(body);
  } catch (e) {
    if (isNonJsonQuotedBodyError(e)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `a confirmed step needs plain JSON input (objects, arrays, strings, finite numbers, booleans, null) — ${e.message}`,
      });
    }
    throw e;
  }
}

/**
 * The order a confirmed step's pools are tried in, for the consent dialog — the
 * submit's own `orderBlockCurrencyTypes` over the stored pick — or `null` when the
 * quote names no pick (the dialog then shows nothing new, as before picks existed).
 * Also `null` for a pick the token no longer allows: the submit refuses that one.
 */
function confirmedStepFundingOrder(claims: BlockClaims, accountType: unknown) {
  if (accountType !== 'blue' && accountType !== 'green' && accountType !== 'yellow') return null;
  const { ordered, disallowed } = orderBlockCurrencyTypes(
    resolveBlockMaturity(claims).isGreen,
    accountType
  );
  return disallowed ? null : ordered;
}

/**
 * The estimate's half: store a confirmable quote, or `null` (and the estimate reply is
 * unchanged). Granted only for a FIXED price strictly above the per-call budget and at
 * most `BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB`, to a token the shared gate admits, with
 * the flag on for a hydratable subject. Below the budget the ordinary arm runs the job.
 *
 * Never throws for an INELIGIBLE request — this rides the ordinary pass-through
 * estimate, which must behave exactly as before for every such caller. It throws only
 * where a quote would otherwise be granted and must not be: a training `$type`, or an
 * `input` that is not plain JSON.
 */
async function grantConfirmedStepQuote(opts: {
  claims: BlockClaims;
  body: PassThroughStepBody;
  userId: number;
  quote: PassThroughQuote;
}): Promise<BlockStepQuote | null> {
  const { claims, body, userId, quote } = opts;
  if (quote.quotedBuzz === null || quote.fixedPrice === null) return null;
  const price = quote.fixedPrice;
  if (price > BLOCK_CONFIRMED_STEP_MAX_BUZZ_PER_JOB) return null;
  const gate = await quotedGrantTokenGate('step', claims);
  if ('refusal' in gate || price <= gate.perCallBudget) return null;
  let enabled = false;
  try {
    enabled = await isQuotedGrantKindEnabled('step', await getBlockSessionUser(userId));
  } catch {
    enabled = false;
  }
  if (!enabled) return null;

  // From here a quote WOULD be granted, so the two things that must never be granted
  // are refused out loud rather than silently skipped — the author needs to know why
  // no confirmable quote came back.
  assertNotTrainingStepType(body.$type);
  const { storeStepQuote } = await import('~/server/services/blocks/block-quote-grant.service');
  const record = await storeStepQuote({
    userId,
    appBlockId: claims.appBlockId,
    blockInstanceId: claims.blockInstanceId,
    total: price,
    bodyHash: await hashConfirmedStepBodyOrRefuse(body),
    stepType: body.$type,
    // Shown by the consent dialog ("paid from … first"); absent with no pick.
    ...(body.accountType ? { accountType: body.accountType } : {}),
  });
  return {
    quoteId: record.quoteId,
    total: record.total,
    stepType: record.stepType,
    expiresAt: record.expiresAt,
  };
}

/**
 * CONFIRMED PASS-THROUGH SUBMIT — the step arm of `submitConfirmedQuoteWorkflow`.
 *
 * 🔴 KEYED ON THE QUOTE, NOT THE BODY. The orchestrator `externalId` is derived from the
 * consumed quote id (`composeConfirmedStepBlockExternalId`), so every confirmation is a
 * distinct run: two confirms of an identical body are two jobs, and no counter can
 * expire into reusing an earlier job's id. A lost-response retry of THIS submit still
 * replays through the per-quote claim. What it gives up is the training arm's
 * ambiguous-failure dedupe: a retry after `submission-unconfirmed` needs a fresh quote,
 * hence a fresh id, so if the first attempt did run, the retry is a second job — which
 * is why that reply tells the viewer to check before retrying.
 */
async function submitConfirmedPassThroughStepWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: PassThroughStepBody & { quoteId: string };
}) {
  const { ctx, claims, body } = opts;
  let capOutput = false;
  // Read again at submit so switching the opt-in off reaches the next job.
  let standingMaxJob: number | null = null;
  return submitConfirmedQuoteWorkflow({
    ctx,
    claims,
    arm: {
      kind: 'step',
      quoteId: body.quoteId,
      missingQuoteMessage: 'a confirmed step submit must name the confirmed quoteId',
      // Part of the body hash too, so a quote priced with one pool cannot run with another.
      accountType: body.accountType,
      bodyHash: () => hashConfirmedStepBodyOrRefuse(body),
      generationType: resolveBlockGenerationType(body),
      logFields: { stepType: body.$type },
      // Before anything that costs something: the platform denylist (the same rule as
      // the unconfirmed arm), then no training `$type` through this door, then the prompt gate.
      preflight: async ({ userId, user }) => {
        assertPassThroughStepTypeAllowed(body.$type, body.input);
        assertNotTrainingStepType(body.$type);
        const { isGreen } = resolveBlockMaturity(claims);
        await auditPassThroughPrompts({
          ...passThroughAuditContext(claims, userId, isGreen),
          steps: [body],
        });
        await assertBlockTrainingModelsAllowed([body]);
        await assertStepPositionsAllowed(claims, userId, [body]);
        capOutput = (await checkAppStepResources(body.input, userId)).capOutput;
        const { isAppConfirmedStepWithinLimitEnabled } = await import(
          '~/server/services/app-blocks-flag'
        );
        if (await isAppConfirmedStepWithinLimitEnabled({ user })) {
          const { readConfirmWithinLimit } = await import(
            '~/server/services/blocks/scope-grant.service'
          );
          standingMaxJob = await readConfirmWithinLimit(userId, claims.appBlockId);
        }
      },
      runIdentity: async (_auth, quoteId) => ({
        externalId: composeConfirmedStepBlockExternalId(quoteId),
        onDefiniteSubmit: async () => undefined,
      }),
      ceiling: (quote, userId) => {
        // The shared grant check knows only a click; a standing consent stands in for one here.
        const standing =
          standingMaxJob != null &&
          quote.total <= standingMaxJob &&
          quote.consentedBy == null &&
          quote.standingConsentBy === userId;
        const grant = blockConfirmedStepCeiling(
          claims,
          standing ? { ...quote, consentedBy: userId } : quote,
          userId
        );
        return 'refusal' in grant
          ? { refusal: confirmedStepCeilingRefusal(grant.refusal) }
          : { ceiling: grant.ceiling, standing };
      },
      plan: async () => {
        const step = buildPassThroughOrchestratorStep(body);
        // `$type` never reaches the tag array as text — see `buildPassThroughWorkflowTags`.
        const tags = buildPassThroughWorkflowTags(claims, body.$type);
        return {
          step,
          tags,
          requote: async (token, currencies) => {
            const q = await quotePassThroughBuzz({
              claims,
              steps: [step],
              tags,
              callerText: JSON.stringify(body.input),
              stepType: body.$type,
              priceCheckLabel: PASS_THROUGH_RECIPE_LABEL,
              token,
              currencies,
              phase: 'submit',
            });
            // Fail-closed: no quote, a ≤0 quote or a variable price is not a price the
            // viewer confirmed.
            return q.quotedBuzz === null ? null : q.fixedPrice;
          },
          invocation: { step: body.$type, variant: PASS_THROUGH_ENGINE_LABEL },
          settle: { engine: PASS_THROUGH_ENGINE_LABEL, recipe: PASS_THROUGH_RECIPE_LABEL },
          capOutput,
        };
      },
    },
  });
}

// ── The TRAINING kind (`kind:'training'`, `tq_…`) ──────────────────────────────
//
// An ai-toolkit LoRA run on consumer blobs the page host uploaded for the viewer. Its
// confirmation, gate and submit are the shared ones above; what is training-specific
// is below: run resolution, the trigger-word rule, the run-keyed identity
// (`trainingRunKey`), and its preview fields.
//
// Labels are constants (metric cardinality), like the pass-through arm's.
const TRAINING_ENGINE_LABEL = 'training';
const TRAINING_RECIPE_LABEL = '__training__';

/**
 * The training run's tags: the provenance set every block workflow carries, with
 * `TRAINING_WORKFLOW_TAG` in the workflow-type slot (it admits the run to the
 * training publish wizard and the viewer's Training Studio list) and the engine in
 * the baseModel slot — server constants only, never app text. Shared by the quote
 * and the submit.
 */
function buildBlockTrainingTags(claims: BlockClaims): string[] {
  return buildWorkflowTags(claims, 'ai-toolkit', TRAINING_WORKFLOW_TAG);
}

/**
 * The orchestrator's `whatif` price for an already-built training step, or `null`.
 *
 * 🔴 FAIL-CLOSED, UNLIKE THE PASS-THROUGH QUOTE. `null` — and therefore a refusal
 * at both call sites — for a throw, a missing or non-finite total, a total that is
 * not positive, and a VARIABLE (cap) price. A training run is charged against a
 * number a person confirmed, so there is no declared ceiling to fall back to.
 */
async function quoteBlockTrainingStep(opts: {
  claims: BlockClaims;
  step: Record<string, unknown>;
  token: string;
}): Promise<number | null> {
  const { claims, step, token } = opts;
  try {
    const { allowMatureContent, isGreen } = resolveBlockMaturity(claims);
    const quote = await submitWorkflow({
      token,
      body: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        steps: [step as any],
        tags: buildBlockTrainingTags(claims),
        currencies: resolveBlockCurrenciesForAccount(isGreen, undefined),
        ...(allowMatureContent === false ? { allowMatureContent: false } : {}),
      },
      query: { whatif: true },
    });
    const total = quote.cost?.total;
    if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return null;
    if (quote.cost?.variable === true) return null;
    return Math.ceil(total);
  } catch {
    return null;
  }
}

/**
 * The viewer's Buzz across the accounts a training run or a confirmed step charges: the block's allowed
 * set for its maturity (`getBlockAllowedAccountTypes`), the same set
 * `resolveBlockCurrenciesForAccount` sends with the submit (a pick only reorders it,
 * and the sum does not depend on the order).
 * Throws when the balance cannot be read — including a response naming none of
 * those accounts, which is an unreadable balance, not a zero one.
 */
async function readBlockSpendableBuzz(claims: BlockClaims, userId: number) {
  const { isGreen } = resolveBlockMaturity(claims);
  const accounts = (await getUserBuzzAccounts({ userId })) as Record<string, number | null>;
  const types = getBlockAllowedAccountTypes(isGreen);
  if (!types.some((type) => typeof accounts[type] === 'number')) {
    throw new Error('balance response names none of the charged accounts');
  }
  return types.reduce((sum, type) => sum + (accounts[type] ?? 0), 0);
}

/**
 * TRAINING ESTIMATE — prices the run and stores the quote the viewer will confirm.
 * Creates nothing and reserves nothing.
 */
async function estimateTrainingWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: BlockTrainingBody;
}) {
  const { ctx, claims, body } = opts;
  const { userId, user, features } = await assertQuotedGrantRequestAllowed('training', claims, ctx);

  const { getTrainingServiceStatus } = await import('~/server/services/training.service');
  const { resolveBlockTrainingRun, hashTrainingBody, storeTrainingQuote } = await import(
    '~/server/services/blocks/block-training-quote.service'
  );
  const run = resolveBlockTrainingRun({
    body,
    status: await getTrainingServiceStatus(),
    features,
    isModerator: !!user.isModerator,
  });
  await assertBlockTrainingTriggerWordsAllowed({
    claims,
    userId,
    steps: trainingBodyTriggerWordSteps(body),
  });

  const step = { ...run.step, name: BLOCK_STEP_NAME };
  const token = await getOrchestratorToken(userId, ctx);
  const total = await quoteBlockTrainingStep({ claims, step, token });
  if (total === null) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'the training price could not be determined — please retry',
    });
  }
  if (total > BLOCK_TRAINING_MAX_BUZZ_PER_RUN) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `this training run costs ${total} Buzz, above the per-run limit of ${BLOCK_TRAINING_MAX_BUZZ_PER_RUN} for apps`,
    });
  }

  const quote = await storeTrainingQuote({
    userId,
    appBlockId: claims.appBlockId,
    blockInstanceId: claims.blockInstanceId,
    total,
    bodyHash: hashTrainingBody(body),
    itemKeys: body.items.map((item) => item.air),
    imageCount: body.items.length,
    modelKey: run.modelKey,
    modelName: run.modelName,
    ecosystem: run.ecosystem,
    epochs: run.epochs,
    steps: run.steps,
  });

  return {
    snapshot: {
      // Non-empty sentinel, as on the other estimate arms: the block treats an
      // estimate as a quote and never polls it.
      workflowId: 'wf_estimate',
      status: 'pending' as const,
      cost: { total },
      trainingQuote: {
        quoteId: quote.quoteId,
        total,
        imageCount: body.items.length,
        expiresAt: quote.expiresAt,
      },
    },
  };
}

/**
 * THE trigger-word rule for every App Blocks carrier of a training run — `kind:'training'`,
 * a pass-through `kind:'step'`, every step of a `kind:'workflow'` — called by each
 * estimate and submit before any quote or reservation. Which input field is the trigger
 * word, per training `$type`, is `collectTrainingTriggerWords`'s. One that cannot be read
 * as a literal string is refused; each other one gets the check every training path
 * applies (`assertTrainingTriggerWordAllowed`).
 */
async function assertBlockTrainingTriggerWordsAllowed(opts: {
  claims: BlockClaims;
  userId: number;
  steps: ReadonlyArray<{ $type: string; input: unknown }>;
}): Promise<void> {
  const { claims, userId, steps } = opts;
  const collected = collectTrainingTriggerWords(steps);
  if ('error' in collected) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: collected.error });
  }
  const words = collected.triggerWords.map((word) => word.trim()).filter((word) => word.length > 0);
  if (words.length === 0) return;
  const { assertTrainingTriggerWordAllowed } = await import(
    '~/server/services/orchestrator/training/training-trigger-word-check'
  );
  for (const triggerWord of words) {
    await assertTrainingTriggerWordAllowed({
      triggerWord,
      log: { userId, source: 'app-blocks', appBlockId: claims.appBlockId },
    });
  }
}

/**
 * The training-model rule for a training `$type` an app names itself (a pass-through
 * `kind:'step'`, every step of a `kind:'workflow'`): the training service's status and the
 * blocked and disabled base models, as `kind:'training'` applies them through
 * `resolveBlockTrainingRun`. Called by each estimate and submit before any quote or reservation.
 */
async function assertBlockTrainingModelsAllowed(
  steps: ReadonlyArray<{ $type: string; input: unknown }>
): Promise<void> {
  const { collectTrainingStepModels, trainingStepModelRefusal } = await import(
    '~/server/services/blocks/block-training-model-check'
  );
  const collected = collectTrainingStepModels(steps);
  if ('error' in collected) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: collected.error });
  }
  if (collected.models.length === 0) return;
  const { getTrainingServiceStatus } = await import('~/server/services/training.service');
  const refusal = trainingStepModelRefusal(collected.models, await getTrainingServiceStatus());
  if (refusal) throw new TRPCError({ code: 'BAD_REQUEST', message: refusal });
}

/** Which values an app-built step may place outside its media inputs (`app-step-positions`). */
async function assertStepPositionsAllowed(
  claims: { appBlockId: string },
  userId: number,
  steps: ReadonlyArray<{ $type: string; input: unknown }>,
  workflowArguments?: unknown,
  inlineGraph = false
): Promise<void> {
  const { stepPositionsRefusal } = await import('~/server/services/blocks/app-step-positions');
  const refusal = await stepPositionsRefusal({
    appBlockId: claims.appBlockId,
    viewerId: userId,
    steps,
    workflowArguments,
    inlineGraph,
  });
  if (refusal) throw new TRPCError({ code: 'BAD_REQUEST', message: refusal });
}

/** The base model licence rule for the training `$type`s an app names itself, as `kind:'training'`
 *  applies it. Submit only: a quote binds the user to nothing. */
async function assertBlockTrainingLicensesAccepted(
  userId: number,
  steps: ReadonlyArray<{ $type: string; input: unknown }>
): Promise<void> {
  const { collectTrainingStepModels } = await import(
    '~/server/services/blocks/block-training-model-check'
  );
  const collected = collectTrainingStepModels(steps);
  if ('error' in collected) throw new TRPCError({ code: 'BAD_REQUEST', message: collected.error });
  const { assertTrainingLicenseAccepted } = await import(
    '~/server/services/generation-license.service'
  );
  for (const ecosystem of new Set(collected.models.flatMap((model) => model.ecosystem)))
    await assertTrainingLicenseAccepted({ ecosystem, userId });
}

function passThroughAuditContext(claims: BlockClaims, userId: number, isGreen: boolean) {
  return {
    userId,
    appBlockId: claims.appBlockId,
    isGreen,
    loadIsModerator: async () => !!(await getBlockSessionUser(userId)).isModerator,
  };
}

/** A `kind:'training'` body as the one training step the trigger-word rule reads. */
function trainingBodyTriggerWordSteps(body: BlockTrainingBody) {
  return [{ $type: 'training', input: { triggerWord: body.triggerWord } }];
}

/**
 * TRAINING SUBMIT — the training arm of `submitConfirmedQuoteWorkflow`.
 *
 * The orchestrator `externalId` is keyed on the RUN (`trainingRunKey`): a retry after an
 * ambiguous failure — which needs a fresh quote — dedupes there instead of charging
 * twice, and a deliberate re-run after a definite submit is a new run (the run
 * generation advances only on a definite submit). The run is re-resolved against fresh
 * service status and flags, and its trigger word re-checked, before anything is charged.
 */
async function submitTrainingWorkflow(opts: {
  ctx: Context;
  claims: BlockClaims;
  body: BlockTrainingBody;
}) {
  const { ctx, claims, body } = opts;
  const {
    bumpTrainingRunGeneration,
    hashTrainingBody,
    readTrainingRunGeneration,
    resolveBlockTrainingRun,
    trainingRunKey,
  } = await import('~/server/services/blocks/block-training-quote.service');
  return submitConfirmedQuoteWorkflow({
    ctx,
    claims,
    arm: {
      kind: 'training',
      quoteId: body.quoteId,
      missingQuoteMessage: 'a training submit must name the confirmed quoteId from its estimate',
      // A training body has no `accountType` (its `.strict()` schema names none): Auto.
      accountType: undefined,
      bodyHash: async () => hashTrainingBody(body),
      generationType: resolveBlockGenerationType(body),
      logFields: {},
      preflight: async ({ userId }) => {
        const { isGreen } = resolveBlockMaturity(claims);
        await auditTrainingSamplePrompts({
          ...passThroughAuditContext(claims, userId, isGreen),
          samplePrompts: body.samplePrompts,
        });
      },
      runIdentity: async (auth) => {
        const owner = { userId: auth.userId, appBlockId: claims.appBlockId };
        return {
          externalId: composeTrainingBlockExternalId(
            trainingRunKey(claims.appBlockId, body, await readTrainingRunGeneration(owner, body))
          ),
          onDefiniteSubmit: () => bumpTrainingRunGeneration(owner, body),
        };
      },
      // 0 = refused. The per-run maximum is the clamp inside the ceiling; the shared
      // submit refuses a re-quote above it.
      ceiling: (quote, userId) => {
        const ceiling = blockTrainingRunCeiling(claims, quote, userId);
        return ceiling > 0
          ? { ceiling }
          : {
              refusal: new TRPCError({
                code: 'FORBIDDEN',
                message: QUOTED_GRANT_COPY.training.notConfirmed,
              }),
            };
      },
      plan: async ({ userId, user, features }) => {
        const { getTrainingServiceStatus } = await import('~/server/services/training.service');
        const run = resolveBlockTrainingRun({
          body,
          status: await getTrainingServiceStatus(),
          features,
          isModerator: !!user.isModerator,
        });
        await assertBlockTrainingTriggerWordsAllowed({
          claims,
          userId,
          steps: trainingBodyTriggerWordSteps(body),
        });
        const { assertTrainingLicenseAccepted } = await import(
          '~/server/services/generation-license.service'
        );
        await assertTrainingLicenseAccepted({ ecosystem: run.ecosystem, userId });
        // `name` is what the snapshot/publish extractors key on.
        const step = { ...run.step, name: BLOCK_STEP_NAME };
        return {
          step,
          tags: buildBlockTrainingTags(claims),
          requote: (token) => quoteBlockTrainingStep({ claims, step, token }),
          invocation: { step: TRAINING_ENGINE_LABEL, variant: run.ecosystem },
          settle: { engine: TRAINING_ENGINE_LABEL, recipe: TRAINING_RECIPE_LABEL },
        };
      },
    },
  });
}

/**
 * Derive the PAYOUT-SAFE currency basis (buzzType + buzzAmount) for a block
 * spend-attribution row off the orchestrator's REALIZED per-account
 * transactions. Mirrors the inline txt2img derivation (~:3871) so a customComfy
 * generation attributes on the SAME rule without touching that byte-frozen path:
 *
 *  - A generation can split across FREE (blue) and PAID (green/yellow) Buzz. The
 *    orchestrator drains blue FIRST, so `transactions.list` carries one entry
 *    per charge with `type` (debit/credit), `amount`, and `accountType`.
 *  - ONLY the paid portion earns — filter to payout-eligible (green/yellow)
 *    entries, NET debits against same-workflow credits (partial refund /
 *    correction), and stamp that paid account + net-paid amount.
 *  - When NO net paid debit is present (blue-only, cache-hit/0-cost, or a
 *    snapshot returned WITHOUT transactions) fall back to the conservative FREE
 *    floor (blue + `fallbackCost`), which `isPayoutEligibleBuzz` EXCLUDES → zero
 *    payable basis. Free-Buzz spend can never enter the money basis; an absent
 *    debit never pays. (The platform-funded "bounty" this rule was written for is
 *    removed; the exclusion is unchanged and now bounds the recorded basis.)
 *  - Defensive: if BOTH green and yellow appear (the contract offers only
 *    ['blue', green|yellow], so at most one paid account is touched today) we
 *    refuse to conflate them and fall back to the blue floor.
 *
 * Forge-safe: `realizedTransactions` is the orchestrator's authoritative
 * response, never client input.
 */
function deriveBlockSpendBasis(
  realizedTransactions: Awaited<ReturnType<typeof submitWorkflow>>['transactions'],
  isGreen: boolean,
  fallbackCost: number
): { buzzType: BuzzSpendType; buzzAmount: number } {
  const paidEntries = (realizedTransactions?.list ?? []).filter((t) =>
    isPayoutEligibleBuzz(t.accountType)
  );
  const distinctPaidTypes = new Set(paidEntries.map((t) => t.accountType));
  const netPaidAmount =
    distinctPaidTypes.size > 1
      ? 0
      : paidEntries.reduce(
          (sum, t) =>
            sum + (t.type === 'debit' ? Math.abs(t.amount ?? 0) : -Math.abs(t.amount ?? 0)),
          0
        );
  const hasPaidDebit = distinctPaidTypes.size === 1 && netPaidAmount > 0;
  const paidType = hasPaidDebit ? (paidEntries[0].accountType as BuzzSpendType) : undefined;
  // paidType is set iff hasPaidDebit; otherwise the conservative free floor
  // (getBlockAllowedAccountTypes[0] === 'blue' in both maturity branches).
  const buzzType: BuzzSpendType = paidType ?? getBlockAllowedAccountTypes(isGreen)[0];
  const buzzAmount = hasPaidDebit ? netPaidAmount : Math.ceil(fallbackCost);
  return { buzzType, buzzAmount };
}

/**
 * Workflow tags drive orchestrator-side filtering, billing attribution, and
 * the "submitted via app block" audit trail. Mirrors what createTextToImage
 * does (WORKFLOW_TAGS.GENERATION + IMAGE + workflow + baseModel) plus the
 * block-specific provenance tags.
 */
function buildWorkflowTags(
  claims: { blockId: string; blockInstanceId: string; appId: string },
  baseModel: string,
  // The workflow-TYPE tag (orchestrator-side filtering / billing attribution).
  // Defaults to 'txt2img' so every existing txt2img call site (2-arg) emits the
  // BYTE-IDENTICAL tag set it did before. The customComfy branch passes the
  // recipe id here (with `baseModel` also the recipe id) so a customComfy job is
  // NOT mislabeled 'txt2img' — while the `app-block:*` provenance tags below are
  // preserved verbatim, so the per-app subqueue read (appBlockTag) is unaffected.
  workflowType = 'txt2img'
): string[] {
  return [
    WORKFLOW_TAGS.GENERATION,
    WORKFLOW_TAGS.IMAGE,
    workflowType,
    baseModel,
    WORKFLOW_TAGS.APP_BLOCK,
    // Per-app subqueue tag — the SAME helper `blocks.queryAppWorkflows` filters
    // on, so the STAMP and the READ can never desync (see appBlockTag).
    appBlockTag(claims.appId),
    `${APP_BLOCK_TAG_PREFIX}block:${claims.blockId}`,
    // Per-instance tag — the SAME helper the dev-token publish proof reads
    // (`assertBlockWorkflowTaggedForInstance`).
    appBlockInstanceTag(claims.blockInstanceId),
  ];
}

/**
 * The pass-through arm's tags — the quote and the submit both build them here.
 *
 * 🔴 A CONSTANT IN THE `baseModel` SLOT, NOT THE SUBMITTED `$type`. The other
 * arms pass a bounded server-side id there (a registry step id, a recipe id);
 * `$type` is app-supplied free text, and `buildWorkflowTags` emits that slot
 * verbatim into the same array as `app-block:<appId>` — the tag
 * `assertBlockWorkflowTaggedForApp` and `queryAppWorkflows` treat as the
 * app-scoping boundary. The argument that it is safe anyway (an unknown
 * `$type` fails the submit, so no workflow persists the forged tag) delegates
 * the control to an orchestrator behaviour this repo does not own and has not
 * measured. A constant needs no such argument. The per-`$type` dimension is
 * kept on the audit row's `detail` JSON, which has no scoping meaning and no
 * cardinality budget.
 *
 * A training `$type` ALSO gets `TRAINING_WORKFLOW_TAG` — a server constant chosen
 * by a closed-set test, so still no app text — because that tag is what admits a
 * workflow to `/models/train/from-orchestrator`, the publish wizard a block hands
 * its viewer to. It also lists the run in the viewer's Training Studio.
 */
function buildPassThroughWorkflowTags(claims: BlockClaims, stepType: string): string[] {
  const tags = buildWorkflowTags(claims, PASS_THROUGH_ENGINE_LABEL, 'step');
  // The CALLER-supplied `$type`, so matched case-insensitively (see
  // `isTrainingStepTypeIgnoringCase`).
  return isTrainingStepTypeIgnoringCase(stepType) ? [...tags, TRAINING_WORKFLOW_TAG] : tags;
}

/**
 * Server-side opportunistic daily-boost claim for block generation submits.
 *
 * Returns the `autoClaim` snapshot fragment when (and only when) the apply()
 * actually granted the user new Buzz. Returns `undefined` in every other
 * case — already-claimed-today, balance already sufficient, balance still
 * short after the would-be claim, or apply() failed.
 *
 * The Buzz API is the source of truth for balance. We sum across all
 * spend-type accounts (yellow + blue + green + red) because the user's
 * spendable pool is the union; block submits are charged in yellow today
 * but a separate yellow-only check would over-trigger the claim for users
 * whose Buzz is parked in blue/green from previous rewards.
 *
 * Conservative gating — apply() is only called when:
 *   1. boost is unclaimed today (cheap Redis HGET)
 *   2. current balance < cost (Buzz API call)
 *   3. current balance + awardAmount >= cost (boost closes the gap)
 *
 * Failure of apply() is logged and swallowed — the submit still proceeds
 * (and may fail the orchestrator-side balance check, which surfaces as
 * the existing insufficient-buzz Top-Up CTA in the block).
 */
async function maybeAutoClaimDailyBoost({
  userId,
  cost,
  ip,
}: {
  userId: number;
  cost: number;
  ip?: string | null;
}): Promise<NonNullable<ReturnType<typeof buildAutoClaim>> | undefined> {
  if (cost <= 0) return undefined;

  let boostDetails: Awaited<ReturnType<typeof dailyBoostReward.getUserRewardDetails>>;
  let balanceSum: number;
  try {
    const [details, accounts] = await Promise.all([
      dailyBoostReward.getUserRewardDetails(userId),
      getUserBuzzAccounts({ userId }),
    ]);
    boostDetails = details;
    balanceSum = Object.values(accounts).reduce((sum, n) => sum + (n ?? 0), 0);
  } catch (err) {
    // Reward-details lookup or Buzz API hiccup — don't fail the submit;
    // the user keeps the path they had pre-autoclaim.
    logToAxiom(
      {
        name: 'block-autoclaim-boost',
        type: 'warning',
        userId,
        cost,
        stage: 'precheck',
        err: (err as Error).message,
      },
      'webhooks'
    );
    return undefined;
  }

  // Disabled at runtime, already claimed today, or the reward has no payout
  // (e.g. user is rewardsIneligible — multiplier zeroed the amount).
  //
  // Gated on the claim COUNT, not on `awarded > 0`: a claim the cap trimmed to
  // zero still consumed the day's dedup entry, so an amount-based check would
  // pass, `apply` would no-op against the dedup guard, and the iframe would be
  // told Buzz was claimed on every submit for the rest of the day.
  if (!boostDetails || boostDetails.awardedCount > 0 || boostDetails.awardAmount <= 0)
    return undefined;

  // Balance already covers the cost — boost would just sit unused today.
  if (balanceSum >= cost) return undefined;

  // Boost wouldn't close the gap — don't burn it.
  if (balanceSum + boostDetails.awardAmount < cost) return undefined;

  try {
    await dailyBoostReward.apply({ userId }, { ip: ip ?? undefined });
  } catch (err) {
    logToAxiom(
      {
        name: 'block-autoclaim-boost',
        type: 'warning',
        userId,
        cost,
        stage: 'apply',
        err: (err as Error).message,
      },
      'webhooks'
    );
    return undefined;
  }

  return buildAutoClaim(boostDetails.awardAmount, boostDetails.accountType);
}

function buildAutoClaim(amount: number, accountType: string) {
  // Narrow the reward's accountType (could be any BuzzAccountType) into the
  // four spend-type values the snapshot contract exposes. Daily boost is
  // hard-coded to 'blue' today; the narrow exists so we don't lie to the
  // iframe if the reward's account type ever changes.
  const allowed = ['yellow', 'blue', 'red', 'green'] as const;
  type Allowed = (typeof allowed)[number];
  const safeAccountType: Allowed = (allowed as readonly string[]).includes(accountType)
    ? (accountType as Allowed)
    : 'blue';
  return { type: 'dailyBoost' as const, amount, accountType: safeAccountType };
}
