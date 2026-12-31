import * as z from 'zod';
import { isProd } from '~/env/other';
import { env } from '~/env/server';
import { acquireJobLock, NOOP_LOCK, type JobLock } from '~/server/jobs/job-lock';
import { addOnDemandRunStrategiesJob } from '~/server/jobs/add-on-demand-run-strategies';
import { announcementDismissalCleanupJob } from '~/server/jobs/announcement-dismissal-cleanup';
import { fillModelFileTensorSummaryJob } from '~/server/jobs/fill-model-file-tensor-summary';
import { voidOrphanedAppealsJob } from '~/server/jobs/void-orphaned-appeals';
import { reviewVectorPurgeJob } from '~/server/jobs/review-vector-purge';
import {
  appealDecisionRecordsJob,
  appealTrainingCopyJob,
} from '~/server/jobs/appeal-decision-records';
import { announcementMediaCheckJob } from '~/server/jobs/announcement-media-check';
import { scanLabelControlSampleJob } from '~/server/jobs/scan-label-control-sample';
import { reviewBatchRoutingMissJob } from '~/server/jobs/review-batch-routing-miss';
import { scanLabelCopyJob } from '~/server/jobs/scan-label-copy';
import { scanLabelCopySweepJob } from '~/server/jobs/scan-label-copy-sweep';
import { auditRemixSourcesJob } from '~/server/jobs/audit-remix-sources';
import { blurbFanoutJob } from '~/server/jobs/blurb-fanout';
import { botAccountDetection } from '~/server/jobs/bot-account-detection';
import { linkedAccountReview } from '~/server/jobs/linked-account-review';
import { crucibleAbuseCheckJob } from '~/server/jobs/crucible-abuse-check';
import { relabelBuildBatchJob } from '~/server/jobs/relabel-build-batch';
import { caseTickJob } from '~/server/jobs/case-tick';
import { v3LabHashPurgeJob } from '~/server/jobs/v3-lab-hash-purge';
import { feedbackHqSyncJob } from '~/server/jobs/feedback-hq-sync';
import { pushSubscriptionCleanupJob } from '~/server/jobs/push-subscription-cleanup';
import { reactionWithdrawalDetection } from '~/server/jobs/reaction-withdrawal-detection';
import { bluePaidAccessDetection } from '~/server/jobs/blue-buzz-paid-access-detection';
import { creatorProgramCounterpartyReview } from '~/server/jobs/creator-program-counterparty-review';
import { creatorProgramPrepayoutReview } from '~/server/jobs/creator-program-prepayout-review';
import { dedupeOfficialUploadsJob } from '~/server/jobs/dedupe-official-uploads';
import { applyContestTags } from '~/server/jobs/apply-contest-tags';
import { postIntentClaimSweep } from '~/server/jobs/post-intent-claim-sweep';
import { applyDiscordRoles } from '~/server/jobs/apply-discord-roles';
import { applyTagRules } from '~/server/jobs/apply-tag-rules';
import { applyVotedTags } from '~/server/jobs/apply-voted-tags';
import { cacheCleanup } from '~/server/jobs/cache-cleanup';
import { modelFeedCacheWritersJob } from '~/server/jobs/model-feed-cache-writers';
import { profanityBlocklistCacheWriterJob } from '~/server/jobs/profanity-blocklist-cache-writer';
import { trainingDataRulesLiveWriterJob } from '~/server/jobs/training-data-rules-live-writer';
import { checkProcessingResourceTrainingV2 } from '~/server/jobs/check-processing-resource-training-v2';
import { trainingCanaryJob } from '~/server/jobs/training-canary';
import { cleanImageResources } from '~/server/jobs/clean-image-resources';
import { clearVaultItems } from '~/server/jobs/clear-vault-items';
import { reconcileRestrictedImages } from '~/server/jobs/reconcile-restricted-images';
import { checkMatureSafeBitDrift } from '~/server/jobs/check-mature-safe-bit-drift';
import { reconcileVaultStorage } from '~/server/jobs/reconcile-vault-storage';
import { reconcileCollectionCollaboration } from '~/server/jobs/reconcile-collection-collaboration';
import { contestCollectionVimeoUpload } from '~/server/jobs/collection-contest-vimeo-upload';
import { contestCollectionYoutubeUpload } from '~/server/jobs/collection-contest-youtube-upload';
import { collectionAiReview } from '~/server/jobs/collection-ai-review';
import {
  refundMinorReviewFeesCatchUpJob,
  refundMinorReviewFeesJob,
} from '~/server/jobs/refund-minor-review-fees';
import { collectionGameProcessing } from '~/server/jobs/collection-game-processing';
import { updateCollectionItemRandomId } from '~/server/jobs/collection-item-random-id';
import { checkImageExistence } from '~/server/jobs/confirm-image-existence';
import { confirmMutes } from '~/server/jobs/confirm-mutes';
import { giftMembershipArming } from '~/server/jobs/gift-membership-arming';
import { confirmPendingBlockAttributions } from '~/server/jobs/confirm-pending-block-attributions';
import { purgeReviewSnapshotsJob } from '~/server/jobs/purge-review-snapshots';
import { reapDevTunnelsJob } from '~/server/jobs/reap-dev-tunnels';
import { sweepStaleAgentReviewsJob } from '~/server/jobs/sweep-stale-agent-reviews';
import { sweepReviewStorageJob } from '~/server/jobs/sweep-review-storage';
import { drainReviewPreviewQueueJob } from '~/server/jobs/drain-review-preview-queue';
import { reconcileLiveUnpublishJob } from '~/server/jobs/reconcile-live-unpublish';
import { runStorageErasuresJob } from '~/server/jobs/run-storage-erasures';
import { runStorageStampBackfillJob } from '~/server/jobs/run-storage-stamp-backfill';
import { runStorageMigrationsJob } from '~/server/jobs/run-storage-migrations';
import { expireStorageMaintenanceDumpsJob } from '~/server/jobs/expire-storage-maintenance-dumps';
import { reapDeletedAppStorageJob } from '~/server/jobs/reap-deleted-app-storage';
import { removeDeletedAccountAppDataJob } from '~/server/jobs/remove-deleted-account-app-data';
import { sweepHibernationObjectsJob } from '~/server/jobs/sweep-hibernation-objects';
import { sweepAppAssistantTracesJob } from '~/server/jobs/sweep-app-assistant-traces';
import {
  eraseVotesHeartbeatJob,
  eraseVotesOfDeletedAccountsJob,
} from '~/server/jobs/erase-votes-of-deleted-accounts';
import { reconcileNowpaymentsJob } from '~/server/jobs/reconcile-nowpayments';
import { reconcileSubscriptionHistoryJob } from '~/server/jobs/reconcile-subscription-history';
import { notifyStuckCryptoDepositsJob } from '~/server/jobs/notify-stuck-crypto-deposits';
import { watchOpenNowpaymentsJob } from '~/server/jobs/watch-open-nowpayments';
import { cosmeticPerceptualHashSweepJob } from '~/server/jobs/cosmetic-phash-sweep';
import { countReviewImages } from '~/server/jobs/count-review-images';
import { creatorProgramJobs } from '~/server/jobs/creators-program-jobs';
import { challengeActivationJob } from '~/server/jobs/challenge-activation';
import { challengeAutoQueueJob } from '~/server/jobs/challenge-auto-queue';
import { dailyChallengeCoverJob } from '~/server/jobs/daily-challenge-cover';
import { challengeCompletionJob } from '~/server/jobs/challenge-completion';
import { challengeHealthCheckJob } from '~/server/jobs/challenge-health-check';
import { revokeUserTokensJob } from '~/server/jobs/revoke-user-tokens';
import { dailyChallengeJobs } from '~/server/jobs/daily-challenge-processing';
import { gdprStripeScrubJob } from '~/server/jobs/gdpr-stripe-scrub';
import { deleteOldTrainingData } from '~/server/jobs/delete-old-training-data';
import { deliverAnnualSubscriptionBuzz } from '~/server/jobs/deliver-annual-sub-buzz';
import { purgeReplacedFilesJob } from '~/server/jobs/purge-replaced-files';
import { purgeReleasedHeldCopiesJob } from '~/server/jobs/purge-released-held-copies';
import {
  advanceReferralSubs,
  expireReferralTokens,
  settleReferralRewards,
} from '~/server/jobs/referral-program-jobs';
import { prepaidMembershipJobs } from '~/server/jobs/prepaid-membership-jobs';
import { updateCreatorResourceCompensation } from '~/server/jobs/deliver-creator-compensation';
import { settleBlockAuthorFeesJob } from '~/server/jobs/settle-block-author-fees';
import {
  reconcileRunnerAttemptsJob,
  recipeRunnerLoopJob,
  sweepRunnerAttemptsJob,
} from '~/server/jobs/recipe-runner-ledger';
import {
  reconcileDelegateAttemptsJob,
  sweepDelegateAttemptsJob,
} from '~/server/jobs/block-delegate-ledger';
import { deliverLeaderboardCosmetics } from '~/server/jobs/deliver-leaderboard-cosmetics';
import { deliverPurchasedCosmetics } from '~/server/jobs/deliver-purchased-cosmetics';
import { dummyJob } from '~/server/jobs/dummy-job';
import { entityModerationJobs } from '~/server/jobs/entity-moderation';
import {
  eventEngineDailyReset,
  eventEngineEndedEventCleanup,
  eventEngineLeaderboardUpdate,
  eventPointsHatReconcile,
  eventRosterReconcile,
  eventTurfReconcile,
} from '~/server/jobs/event-engine-work';
import { treeFarmBoardsJob } from '~/server/jobs/tree-farm-boards';
import { treeFarmPostEventJob } from '~/server/jobs/tree-farm-post-event';
import { handleAuctions } from '~/server/jobs/handle-auctions';
// import { refreshImageGenerationCoverage } from '~/server/jobs/refresh-image-generation-coverage';
import { cdnAccessReconcile, cdnAccessSync } from '~/server/jobs/cdn-access-sync';
import { siteStatusPoll } from '~/server/jobs/site-status-poll';
import { missedNotificationDigest } from '~/server/jobs/missed-notification-digest';
import { idempotencyKeyPurge } from '~/server/jobs/idempotency-key-purge';
import { searchUploadAlertPurge } from '~/server/jobs/search-upload-alert-purge';
import { searchUploadNoSourceSweep } from '~/server/jobs/search-upload-no-source-sweep';
import { ingestImages, removeBlockedImages } from '~/server/jobs/image-ingestion';
import { imagesCreatedEvents } from '~/server/jobs/images-created-events';
import type { Job } from '~/server/jobs/job';
import { createDisconnectHandler } from '~/server/jobs/job';
import { jobQueueJobs } from '~/server/jobs/job-queue';
import { newOrderJobs } from '~/server/jobs/new-order-jobs';
import { placementJobs } from '~/server/jobs/placement-jobs';
import { creatorServiceDealJobs } from '~/server/jobs/creator-service-deal-jobs';
import { creatorServiceDealFileJobs } from '~/server/jobs/creator-service-deal-file-jobs';
import { creatorShopWithdrawnRefundsJob } from '~/server/jobs/creator-shop-withdrawn-refunds';
import { creatorBoxPayoutSweepJob } from '~/server/jobs/creator-box-payout-sweep';
import { mysteryBoxOverPoolRefundsJob } from '~/server/jobs/mystery-box-over-pool-refunds';
import { nextauthCleanup } from '~/server/jobs/next-auth-cleanup';
import { syncEmailBlocklist } from '~/server/jobs/sync-email-blocklist';
import { bountyJobs } from '~/server/jobs/prepare-bounties';
import { leaderboardJobs } from '~/server/jobs/prepare-leaderboard';
// import { processCreatorProgramImageGenerationRewards } from '~/server/jobs/process-creator-program-image-generation-rewards';
import { csamJobs } from '~/server/jobs/process-csam';
import { buildPersonalDataExportsJob } from '~/server/jobs/build-personal-data-exports';
import { processingEngingEarlyAccess } from '~/server/jobs/process-ending-early-access';
import { syncGeneratorLoadedResources } from '~/server/jobs/sync-generator-loaded-resources';
import {
  buildResourceIntentCoocJob,
  resourceIntentCoocRetentionJob,
} from '~/server/jobs/build-resource-intent-cooc';
import { buildResourceIntentTagIndexJob } from '~/server/jobs/build-resource-intent-tag-index';
import { processHuggingFaceImportsJob } from '~/server/jobs/process-huggingface-imports';
import { archiveStudioTrainingDatasetsJob } from '~/server/jobs/archive-studio-training-datasets';
import { storageUsageMediaJob, storageUsageNightlyJob } from '~/server/jobs/storage-usage';
import { processRewards, rewardsDailyReset } from '~/server/jobs/process-rewards';
import { processScheduledPublishing } from '~/server/jobs/process-scheduled-publishing';
import { knightsPublishSampling } from '~/server/jobs/knights-publish-sampling';
import { knightsRestrictedReviewDrip } from '~/server/jobs/knights-restricted-review-drip';
import { processVaultItems } from '~/server/jobs/process-vault-items';
import { auditWildcardSetCategoriesJob } from '~/server/jobs/audit-wildcard-set-categories';
import { clickhouseRefreshJobs } from '~/server/jobs/clickhouse-refresh-monitor';
import { providerFetchSpikeMonitorJob } from '~/server/jobs/provider-fetch-spike-monitor';
import { userActivityRollupJob } from '~/server/jobs/user-activity-rollup';
import { userPopulationSnapshotJob } from '~/server/jobs/user-population-snapshot';
import { modelHotRankSnapshotJob } from '~/server/jobs/model-hot-rank-snapshot';
import { metricReconciliationJobs } from '~/server/jobs/metric-reconciliation-audit';
import { reconcileWildcardSetsJob } from '~/server/jobs/reconcile-wildcard-sets';
import { pushDiscordMetadata } from '~/server/jobs/push-discord-metadata';
import { refreshAuctionCache } from '~/server/jobs/refresh-auction-cache';
import { refreshFeaturedCollectionsEligibility } from '~/server/jobs/refresh-featured-collections-eligibility';
import { autoFeatureImages } from '~/server/jobs/auto-feature-images';
import { autoFeatureHealthCheckJob } from '~/server/jobs/auto-feature-health-check';
import { removeOldDrafts } from '~/server/jobs/remove-old-drafts';
import { reindexRecentScheduledImages } from '~/server/jobs/reindex-recent-scheduled-images';
import { birthday2026IdleHatNudge } from '~/server/jobs/birthday2026-idle-hat-nudge';
import { resetToDraftWithoutRequirements } from '~/server/jobs/reset-to-draft-without-requirements';
import { resourceGenerationAvailability } from '~/server/jobs/resource-generation-availability';
import { minorHashSweep } from '~/server/jobs/minor-hash-sweep';
import { csamBlocklistSelfHeal } from '~/server/jobs/csam-blocklist-self-heal';
import { pushGatedBaseModelsJob } from '~/server/jobs/push-gated-base-models';
import {
  csamReportListingDiffHeartbeatJob,
  csamReportListingDiffJob,
} from '~/server/jobs/csam-report-listing-diff';
import { poiHashSweep } from '~/server/jobs/poi-hash-sweep';
import { retroactiveHashBlocking } from '~/server/jobs/retroactive-hash-blocking';
import { scanFilesFallbackJob } from '~/server/jobs/scan-files';
import { trainingDataScanHealJob } from '~/server/jobs/training-data-scan-heal';
import { searchIndexCleanupJob } from '~/server/jobs/search-index-cleanup';
import { searchIndexQueueDrainJob } from '~/server/jobs/search-index-queue-drain';
import { comFaceRecheckJob } from '~/server/jobs/com-face-recheck';
import { comFaceIntentDisputesJob } from '~/server/jobs/com-face-intent-disputes';
import { searchIndexJobs } from '~/server/jobs/search-index-sync';
import { syncSongPlaysJob } from '~/server/jobs/sync-song-plays';
import { searchIndexUserCleanupJob } from '~/server/jobs/search-index-user-cleanup';
import { sendCollectionNotifications } from '~/server/jobs/send-collection-notifications';
import { sendNotificationsJob } from '~/server/jobs/send-notifications';
import { notificationCursorMonitor } from '~/server/jobs/notification-cursor-monitor';
import { sendWebhooksJob } from '~/server/jobs/send-webhooks';
import { tempSetMissingNsfwLevel } from '~/server/jobs/temp-set-missing-nsfw-level';
import { retryFailedTextModeration } from '~/server/jobs/text-moderation-retry';
import { appDocRaterJob } from '~/server/jobs/app-doc-rater';
import { versionShowcaseCoverSweepJob } from '~/server/jobs/version-showcase-cover-sweep';
import { textScanRetention } from '~/server/jobs/text-scan-retention';
import { textScanChatWindowsJob, textScanNewUsersJob } from '~/server/jobs/text-scan-sweeps';
import { articleCategoryRetryJob } from '~/server/jobs/article-category-retry';
import { articleIngestionReconcile } from '~/server/jobs/article-ingestion-reconcile';
import { serviceOfferingIngestionReconcile } from '~/server/jobs/service-offering-ingestion-reconcile';
import { articleContentLinkHold } from '~/server/jobs/article-content-link-hold';
import { metricJobs } from '~/server/jobs/update-metrics';
import { updateModelImageCountsJob } from '~/server/jobs/update-model-image-counts';
import { updateModelVersionNsfwLevelsJob } from '~/server/jobs/update-model-version-nsfw-levels';
import { updateUserScore } from '~/server/jobs/update-user-score';
import { grantCreatorMilestones } from '~/server/jobs/grant-creator-milestones';
import { countCreatorMilestoneRarity } from '~/server/jobs/count-creator-milestone-rarity';
import { userScoreHealthCheckJob } from '~/server/jobs/user-score-health-check';
import { userDeletedCleanup } from '~/server/jobs/user-deleted-cleanup';
import { removeDeletedUserImages } from '~/server/jobs/remove-deleted-user-images';
import { removeReplacedImages } from '~/server/jobs/remove-replaced-images';
import { purgeFeedbackCaptures } from '~/server/jobs/purge-feedback-captures';
import { imageStorageDeletes } from '~/server/jobs/image-storage-deletes';
import { pendingDeletes } from '~/server/jobs/pending-deletes';
import { restoreUserImages } from '~/server/jobs/restore-user-images';
import { expireStrikesJob, processTimedUnmutesJob } from '~/server/jobs/process-strikes';
import { processEnqueuedComicPanelsJob } from '~/server/jobs/process-enqueued-comic-panels';
import { treeFarmLineJob } from '~/server/jobs/tree-farm-line';
import { treeFarmAutoHangJob } from '~/server/jobs/tree-farm-auto-hang';
import { crucibleJobs } from '~/server/jobs/finalize-crucibles';
import { crucibleSyncJobs } from '~/server/jobs/sync-crucible-scores';
import { crucibleEntryAcceptedJob } from '~/server/jobs/crucible-entry-accepted';
import { crucibleThemeReviewJob } from '~/server/jobs/crucible-theme-review';
import { crucibleStartingImageReviewJob } from '~/server/jobs/crucible-starting-image-review';
import { prizeAutoPayJob } from '~/server/jobs/prize-autopay';
import { quantShareSweepJob } from '~/server/jobs/quant-share-sweep';
import { WebhookEndpoint } from '~/server/utils/endpoint-helpers';
import { createLogger } from '~/utils/logging';
import { booleanString } from '~/utils/zod-helpers';

export const jobs: Job[] = [
  gdprStripeScrubJob,
  scanFilesFallbackJob,
  trainingDataScanHealJob,
  processHuggingFaceImportsJob,
  archiveStudioTrainingDatasetsJob,
  storageUsageNightlyJob,
  storageUsageMediaJob,
  sendNotificationsJob,
  notificationCursorMonitor,
  sendWebhooksJob,
  addOnDemandRunStrategiesJob,
  deliverPurchasedCosmetics,
  deliverLeaderboardCosmetics,
  reindexRecentScheduledImages,
  birthday2026IdleHatNudge,
  pushDiscordMetadata,
  applyVotedTags,
  removeOldDrafts,
  resetToDraftWithoutRequirements,
  applyContestTags,
  postIntentClaimSweep,
  ...applyDiscordRoles,
  userDeletedCleanup,
  removeDeletedUserImages,
  restoreUserImages,
  ...leaderboardJobs,
  ingestImages,
  removeBlockedImages,
  cdnAccessSync,
  cdnAccessReconcile,
  siteStatusPoll,
  missedNotificationDigest,
  idempotencyKeyPurge,
  searchUploadAlertPurge,
  searchUploadNoSourceSweep,
  removeReplacedImages,
  purgeFeedbackCaptures,
  imageStorageDeletes,
  pendingDeletes,
  processScheduledPublishing,
  knightsPublishSampling,
  knightsRestrictedReviewDrip,
  // refreshImageGenerationCoverage,
  cleanImageResources,
  deleteOldTrainingData,
  purgeReplacedFilesJob,
  purgeReleasedHeldCopiesJob,
  updateCollectionItemRandomId,
  refreshFeaturedCollectionsEligibility,
  autoFeatureImages,
  autoFeatureHealthCheckJob,
  ...metricJobs,
  updateModelImageCountsJob,
  ...searchIndexJobs,
  syncSongPlaysJob,
  searchIndexUserCleanupJob,
  searchIndexCleanupJob,
  searchIndexQueueDrainJob,
  comFaceRecheckJob,
  comFaceIntentDisputesJob,
  processRewards,
  rewardsDailyReset,
  ...bountyJobs,
  eventEngineDailyReset,
  eventEngineEndedEventCleanup,
  eventEngineLeaderboardUpdate,
  eventPointsHatReconcile,
  eventRosterReconcile,
  eventTurfReconcile,
  treeFarmBoardsJob,
  treeFarmPostEventJob,
  ...csamJobs,
  buildPersonalDataExportsJob,
  resourceGenerationAvailability,
  cacheCleanup,
  modelFeedCacheWritersJob,
  profanityBlocklistCacheWriterJob,
  trainingDataRulesLiveWriterJob,
  nextauthCleanup,
  syncEmailBlocklist,
  applyTagRules,
  // processCreatorProgramImageGenerationRewards,
  processVaultItems,
  reconcileVaultStorage,
  reconcileRestrictedImages,
  checkMatureSafeBitDrift,
  reconcileCollectionCollaboration,
  clearVaultItems,
  reconcileWildcardSetsJob,
  auditWildcardSetCategoriesJob,
  ...metricReconciliationJobs,
  ...clickhouseRefreshJobs,
  providerFetchSpikeMonitorJob,
  userActivityRollupJob,
  userPopulationSnapshotJob,
  modelHotRankSnapshotJob,
  ...jobQueueJobs,
  countReviewImages,
  processingEngingEarlyAccess,
  syncGeneratorLoadedResources,
  buildResourceIntentCoocJob,
  resourceIntentCoocRetentionJob,
  buildResourceIntentTagIndexJob,
  updateUserScore,
  grantCreatorMilestones,
  countCreatorMilestoneRarity,
  userScoreHealthCheckJob,
  tempSetMissingNsfwLevel,
  imagesCreatedEvents,
  updateCreatorResourceCompensation,
  settleBlockAuthorFeesJob,
  reconcileRunnerAttemptsJob,
  sweepRunnerAttemptsJob,
  reconcileDelegateAttemptsJob,
  sweepDelegateAttemptsJob,
  recipeRunnerLoopJob,
  confirmMutes,
  botAccountDetection,
  linkedAccountReview,
  crucibleAbuseCheckJob,
  relabelBuildBatchJob,
  caseTickJob,
  v3LabHashPurgeJob,
  feedbackHqSyncJob,
  reactionWithdrawalDetection,
  bluePaidAccessDetection,
  creatorProgramCounterpartyReview,
  creatorProgramPrepayoutReview,
  giftMembershipArming,
  confirmPendingBlockAttributions,
  reapDevTunnelsJob,
  sweepStaleAgentReviewsJob,
  cosmeticPerceptualHashSweepJob,
  purgeReviewSnapshotsJob,
  sweepReviewStorageJob,
  drainReviewPreviewQueueJob,
  reconcileLiveUnpublishJob,
  runStorageMigrationsJob,
  runStorageErasuresJob,
  runStorageStampBackfillJob,
  expireStorageMaintenanceDumpsJob,
  reapDeletedAppStorageJob,
  removeDeletedAccountAppDataJob,
  sweepHibernationObjectsJob,
  sweepAppAssistantTracesJob,
  eraseVotesOfDeletedAccountsJob,
  eraseVotesHeartbeatJob,
  checkImageExistence,
  collectionAiReview,
  refundMinorReviewFeesJob,
  refundMinorReviewFeesCatchUpJob,
  collectionGameProcessing,
  sendCollectionNotifications,
  checkProcessingResourceTrainingV2,
  trainingCanaryJob,
  ...dailyChallengeJobs,
  challengeActivationJob,
  challengeCompletionJob,
  challengeAutoQueueJob,
  dailyChallengeCoverJob,
  challengeHealthCheckJob,
  revokeUserTokensJob,
  contestCollectionYoutubeUpload,
  contestCollectionVimeoUpload,
  dummyJob,
  retroactiveHashBlocking,
  minorHashSweep,
  poiHashSweep,
  csamBlocklistSelfHeal,
  pushGatedBaseModelsJob,
  csamReportListingDiffJob,
  csamReportListingDiffHeartbeatJob,
  ...creatorProgramJobs,
  handleAuctions,
  refreshAuctionCache,
  ...newOrderJobs,
  updateModelVersionNsfwLevelsJob,
  deliverAnnualSubscriptionBuzz,
  settleReferralRewards,
  expireReferralTokens,
  advanceReferralSubs,
  ...prepaidMembershipJobs,
  reconcileSubscriptionHistoryJob,
  ...entityModerationJobs,
  ...placementJobs,
  ...creatorServiceDealJobs,
  ...creatorServiceDealFileJobs,
  creatorShopWithdrawnRefundsJob,
  creatorBoxPayoutSweepJob,
  mysteryBoxOverPoolRefundsJob,
  retryFailedTextModeration,
  appDocRaterJob,
  versionShowcaseCoverSweepJob,
  textScanRetention,
  textScanChatWindowsJob,
  textScanNewUsersJob,
  articleCategoryRetryJob,
  articleIngestionReconcile,
  serviceOfferingIngestionReconcile,
  articleContentLinkHold,
  expireStrikesJob,
  processTimedUnmutesJob,
  reconcileNowpaymentsJob,
  notifyStuckCryptoDepositsJob,
  watchOpenNowpaymentsJob,
  processEnqueuedComicPanelsJob,
  treeFarmLineJob,
  treeFarmAutoHangJob,
  auditRemixSourcesJob,
  dedupeOfficialUploadsJob,
  announcementDismissalCleanupJob,
  fillModelFileTensorSummaryJob,
  voidOrphanedAppealsJob,
  reviewVectorPurgeJob,
  appealDecisionRecordsJob,
  appealTrainingCopyJob,
  scanLabelCopyJob,
  scanLabelControlSampleJob,
  reviewBatchRoutingMissJob,
  scanLabelCopySweepJob,
  announcementMediaCheckJob,
  blurbFanoutJob,
  ...crucibleJobs,
  ...crucibleSyncJobs,
  crucibleEntryAcceptedJob,
  crucibleThemeReviewJob,
  crucibleStartingImageReviewJob,
  prizeAutoPayJob,
  quantShareSweepJob,
  pushSubscriptionCleanupJob,
];

const log = createLogger('jobs', 'green');
const pod = env.PODNAME;

const querySchema = z.object({
  run: z
    .union([z.string(), z.string().array()])
    .transform((x) => (Array.isArray(x) ? x[0] : x))
    .optional(),
  noCheck: booleanString().optional(),
});

export default WebhookEndpoint(async (req, res) => {
  const { run: runJob, noCheck } = querySchema.parse(req.query);

  // Get requested job
  const job = jobs.find((x) => x.name === runJob);
  if (!job) return res.status(404).json({ ok: false, error: 'Job not found' });
  const { name, run, options } = job;

  const lock = await acquireLock(name, options.lockExpiration, noCheck);
  if (!lock) return res.status(200).json({ ok: true, error: 'Job already running' });

  const jobStart = Date.now();
  const axiom = req.log.with({ scope: 'job', name, pod });
  let result: MixedObject | void;
  try {
    log(`${name} starting`);
    axiom.info(`starting`);

    const jobRunner = run({ req });

    // Cancel the context, and release the lock UNLESS the job opted out of that release. See
    // `createDisconnectHandler` and `JobOptions.keepLockOnDisconnect`: for a job that legitimately
    // runs longer than the caller's client timeout, releasing here hands the freed lock straight
    // to the caller's retry and produces two concurrent runs of the same work. Default is
    // unchanged — cancel then release.
    const cancelHandler = createDisconnectHandler(options, jobRunner, lock);

    res.on('close', cancelHandler);
    result = await jobRunner.result;
    res.off('close', cancelHandler);
    log(`${name} successful: ${((Date.now() - jobStart) / 1000).toFixed(2)}s`);
    axiom.info('success', { duration: Date.now() - jobStart });
    res.status(200).json({ ok: true, pod, result: result ?? null });
  } catch (error) {
    log(`${name} failed: ${((Date.now() - jobStart) / 1000).toFixed(2)}s`, error);
    axiom.error(`failed`, { duration: Date.now() - jobStart, error });
    res.status(500).json({ ok: false, pod, error, stack: (error as Error)?.stack });
  } finally {
    await lock.release();
  }
});

// The prod-only gate around the shared job lock (`~/server/jobs/job-lock`), which the points
// self-heal also takes so it can never run beside this route's run of the same job.
async function acquireLock(
  name: string,
  lockExpiration: number,
  noCheck?: boolean
): Promise<JobLock | null> {
  if (!isProd || name === 'prepare-leaderboard' || noCheck) return NOOP_LOCK;
  return acquireJobLock(name, lockExpiration);
}
