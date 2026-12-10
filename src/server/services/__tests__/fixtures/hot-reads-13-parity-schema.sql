-- Schema for hot-reads-13.kysely-parity.test.ts: every relation the six kysely-hot-reads-13
-- statements read (the suite's ledger lists them), with EVERY scalar column of each as
-- schema.full.prisma declares it, so each value comes back with the type production stores.
-- Generated from schema.full.prisma: Int integer, BigInt bigint, Float double precision, Decimal
-- numeric (with its @db.Decimal precision), DateTime timestamp(3) or its @db type, Json jsonb, enums
-- as enums. CITEXT columns are TEXT here, so the suite needs no extension (both executors read
-- either back as a string). No keys, indexes, defaults or NOT NULLs: the reads only select, and a
-- column's type, not its nullability, decides how each executor parses it.
--
-- ImageResourceHelper is a VIEW in production and here, built from its production definition
-- (migration 20250319210024_image_resource_new) over the base tables it reads. image_sort_at() is
-- created by the suite itself, from programmability/image_post_triggers.sql (its dollar-quoted
-- body cannot pass this file's split).
--
-- No semicolons in comments: the suite splits this file on them.
--
-- Applied against a THROWAWAY database: this drops and recreates the schema on every run.

DROP SCHEMA IF EXISTS "hot_reads_13_parity" CASCADE;
CREATE SCHEMA "hot_reads_13_parity";

-- Not in schema.full.prisma: ModelVersionMetric's timeframe, rating, ratingCount and favoriteCount,
-- which the view reads. Typed as their migrations created them (split_model_metrics,
-- rating_to_float, favorite_model_metric).
CREATE TYPE "hot_reads_13_parity"."MetricTimeframe" AS ENUM ('Day', 'Week', 'Month', 'Year', 'AllTime');

CREATE TYPE "hot_reads_13_parity"."ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'Rescan');
CREATE TYPE "hot_reads_13_parity"."Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
CREATE TYPE "hot_reads_13_parity"."ArticleStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'UnpublishedViolation', 'Processing');
CREATE TYPE "hot_reads_13_parity"."BlockImageReason" AS ENUM ('Ownership', 'CSAM', 'TOS');
CREATE TYPE "hot_reads_13_parity"."BountyMode" AS ENUM ('Individual', 'Split');
CREATE TYPE "hot_reads_13_parity"."BountyEntryMode" AS ENUM ('Open', 'BenefactorsOnly');
CREATE TYPE "hot_reads_13_parity"."BountyType" AS ENUM ('ModelCreation', 'LoraCreation', 'EmbedCreation', 'DataSetCreation', 'DataSetCaption', 'ImageCreation', 'VideoCreation', 'Other');
CREATE TYPE "hot_reads_13_parity"."CollectionWriteConfiguration" AS ENUM ('Private', 'Public', 'Review');
CREATE TYPE "hot_reads_13_parity"."CollectionReadConfiguration" AS ENUM ('Private', 'Public', 'Unlisted');
CREATE TYPE "hot_reads_13_parity"."CollectionType" AS ENUM ('Model', 'Article', 'Post', 'Image', 'Model3D', 'Music');
CREATE TYPE "hot_reads_13_parity"."CollectionMode" AS ENUM ('Contest', 'Bookmark', 'Folder');
CREATE TYPE "hot_reads_13_parity"."CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
CREATE TYPE "hot_reads_13_parity"."CollectionItemRejectionReason" AS ENUM ('OffTopic', 'WrongFormat', 'Duplicate', 'Quality', 'RulesViolation', 'Other', 'Automated');
CREATE TYPE "hot_reads_13_parity"."ComicChapterStatus" AS ENUM ('Draft', 'Published', 'Scheduled');
CREATE TYPE "hot_reads_13_parity"."ComicProjectStatus" AS ENUM ('Active', 'Deleted');
CREATE TYPE "hot_reads_13_parity"."ComicGenre" AS ENUM ('Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'SciFi', 'SliceOfLife', 'Thriller', 'Other');
CREATE TYPE "hot_reads_13_parity"."CsamQueueSetAsideOutcome" AS ENUM ('AfterReport', 'Dismissed');
CREATE TYPE "hot_reads_13_parity"."CsamReportType" AS ENUM ('Image', 'TrainingData', 'GeneratedImage', 'ExternalLink');
CREATE TYPE "hot_reads_13_parity"."MediaType" AS ENUM ('image', 'video', 'audio');
CREATE TYPE "hot_reads_13_parity"."NsfwLevel" AS ENUM ('None', 'Soft', 'Mature', 'X', 'Blocked');
CREATE TYPE "hot_reads_13_parity"."ImageGenerationProcess" AS ENUM ('txt2img', 'txt2imgHiRes', 'img2img', 'inpainting');
CREATE TYPE "hot_reads_13_parity"."ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
CREATE TYPE "hot_reads_13_parity"."ReviewReactions" AS ENUM ('Like', 'Dislike', 'Laugh', 'Cry', 'Heart');
CREATE TYPE "hot_reads_13_parity"."ModelType" AS ENUM ('Checkpoint', 'TextualInversion', 'Hypernetwork', 'AestheticGradient', 'LORA', 'LoCon', 'DoRA', 'Controlnet', 'Upscaler', 'MotionModule', 'VAE', 'TextEncoder', 'UNet', 'CLIPVision', 'Poses', 'Wildcards', 'Workflows', 'ComfyWorkflows', 'Detection', 'VisionLanguage', 'CLIP', 'LLM', 'Other');
CREATE TYPE "hot_reads_13_parity"."ModelStatus" AS ENUM ('Draft', 'Training', 'Published', 'Scheduled', 'Unpublished', 'UnpublishedViolation', 'GatherInterest', 'Deleted');
CREATE TYPE "hot_reads_13_parity"."CheckpointType" AS ENUM ('Trained', 'Merge');
CREATE TYPE "hot_reads_13_parity"."ModelUploadType" AS ENUM ('Created', 'Trained');
CREATE TYPE "hot_reads_13_parity"."ModelModifier" AS ENUM ('Archived', 'TakenDown');
CREATE TYPE "hot_reads_13_parity"."CommercialUse" AS ENUM ('None', 'Image', 'RentCivit', 'Rent', 'Sell', 'SellMerge');
CREATE TYPE "hot_reads_13_parity"."TrainingStatus" AS ENUM ('Pending', 'Submitted', 'Paused', 'Denied', 'Processing', 'InReview', 'Failed', 'Approved', 'Expired');
CREATE TYPE "hot_reads_13_parity"."ModelUsageControl" AS ENUM ('Download', 'Generation', 'InternalGeneration', 'ExternalGeneration');
CREATE TYPE "hot_reads_13_parity"."LicensingFeeType" AS ENUM ('PerImageBuzz', 'PercentOfCompute');
CREATE TYPE "hot_reads_13_parity"."LicensingFeeSettlementCurrency" AS ENUM ('Buzz', 'Cash');
CREATE TYPE "hot_reads_13_parity"."ReportReason" AS ENUM ('TOSViolation', 'NSFW', 'Ownership', 'AdminAttention', 'Claim', 'CSAM', 'Automated', 'Spam', 'StickerPlacement');
CREATE TYPE "hot_reads_13_parity"."ReportStatus" AS ENUM ('Pending', 'Processing', 'Actioned', 'Unactioned');
CREATE TYPE "hot_reads_13_parity"."ServiceBuzzType" AS ENUM ('yellow', 'blue', 'green');
CREATE TYPE "hot_reads_13_parity"."ServicePreviewKind" AS ENUM ('Image', 'Video', 'SampleOutputs', 'None');
CREATE TYPE "hot_reads_13_parity"."ServiceLicensePreset" AS ENUM ('Personal', 'CommercialCredit', 'CommercialNoCredit', 'Custom');
CREATE TYPE "hot_reads_13_parity"."ServiceDealStatus" AS ENUM ('Requested', 'Accepted', 'Delivered', 'InRevision', 'Completed', 'Declined', 'Expired', 'CancellationRequested', 'Cancelled', 'Disputed');
CREATE TYPE "hot_reads_13_parity"."ServiceDisputeResolution" AS ENUM ('Refund', 'Release');
CREATE TYPE "hot_reads_13_parity"."ServiceDealFileKind" AS ENUM ('Preview', 'Final', 'Attachment');
CREATE TYPE "hot_reads_13_parity"."ServiceDealFileStatus" AS ENUM ('Uploading', 'Processing', 'Ready', 'Failed');
CREATE TYPE "hot_reads_13_parity"."ServiceDealFileScanStatus" AS ENUM ('Pending', 'Passed', 'Failed', 'NotScanned');
CREATE TYPE "hot_reads_13_parity"."ServiceDealReviewVerdict" AS ENUM ('Happy', 'NotQuite');
CREATE TYPE "hot_reads_13_parity"."ServiceOfferingIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error');
CREATE TYPE "hot_reads_13_parity"."ServiceOfferingStatus" AS ENUM ('Draft', 'Active', 'Paused', 'Removed');
CREATE TYPE "hot_reads_13_parity"."TagTarget" AS ENUM ('Model', 'Question', 'Image', 'Post', 'Tag', 'Article', 'Bounty', 'Collection', 'Model3D');
CREATE TYPE "hot_reads_13_parity"."TagType" AS ENUM ('UserGenerated', 'Label', 'Moderation', 'System');
CREATE TYPE "hot_reads_13_parity"."TagSource" AS ENUM ('User', 'Rekognition', 'WD14', 'Computed', 'ImageHash', 'Hive', 'MinorDetection', 'HiveDemographics', 'Clavata', 'SpineRating', 'AiRecognition', 'AnimeRecognition');
CREATE TYPE "hot_reads_13_parity"."RewardsEligibility" AS ENUM ('Eligible', 'Ineligible', 'Protected');

CREATE TABLE "hot_reads_13_parity"."Article" (
  "id" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "nsfw" boolean,
  "tosViolation" boolean,
  "metadata" jsonb,
  "title" text,
  "content" text,
  "cover" text,
  "coverId" integer,
  "bannerId" integer,
  "publishedAt" timestamp(3),
  "scheduledAt" timestamp(3),
  "contentScannedAt" timestamp(3),
  "ingestion" "hot_reads_13_parity"."ArticleIngestionStatus",
  "scanRequestedAt" timestamp(3),
  "userId" integer,
  "availability" "hot_reads_13_parity"."Availability",
  "unlisted" boolean,
  "nsfwLevel" integer,
  "userNsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer,
  "lockedProperties" text[],
  "isOfficial" boolean,
  "status" "hot_reads_13_parity"."ArticleStatus",
  "systemCategoryId" integer
);

CREATE TABLE "hot_reads_13_parity"."BlockedImage" (
  "hash" bigint,
  "reason" "hot_reads_13_parity"."BlockImageReason",
  "createdAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."Bounty" (
  "id" integer,
  "userId" integer,
  "name" text,
  "description" text,
  "startsAt" date,
  "expiresAt" date,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "details" jsonb,
  "mode" "hot_reads_13_parity"."BountyMode",
  "entryMode" "hot_reads_13_parity"."BountyEntryMode",
  "type" "hot_reads_13_parity"."BountyType",
  "minBenefactorUnitAmount" integer,
  "maxBenefactorUnitAmount" integer,
  "entryLimit" integer,
  "nsfw" boolean,
  "poi" boolean,
  "complete" boolean,
  "refunded" boolean,
  "payoutRecordedAt" timestamp(3),
  "payoutSettledAt" timestamp(3),
  "payoutWinnerUserId" integer,
  "availability" "hot_reads_13_parity"."Availability",
  "nsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer,
  "lockedProperties" text[],
  "meta" jsonb
);

CREATE TABLE "hot_reads_13_parity"."BountyEntry" (
  "id" integer,
  "userId" integer,
  "bountyId" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "locked" boolean,
  "description" text,
  "nsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer
);

CREATE TABLE "hot_reads_13_parity"."Collection" (
  "id" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "name" text,
  "description" text,
  "nsfw" boolean,
  "userId" integer,
  "imageId" integer,
  "write" "hot_reads_13_parity"."CollectionWriteConfiguration",
  "read" "hot_reads_13_parity"."CollectionReadConfiguration",
  "type" "hot_reads_13_parity"."CollectionType",
  "mode" "hot_reads_13_parity"."CollectionMode",
  "metadata" jsonb,
  "availability" "hot_reads_13_parity"."Availability",
  "nsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer,
  "collaborationDisabledAt" timestamp(3),
  "archivedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."CollectionItem" (
  "id" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "collectionId" integer,
  "articleId" integer,
  "postId" integer,
  "imageId" integer,
  "modelId" integer,
  "model3dId" integer,
  "addedById" integer,
  "reviewedById" integer,
  "reviewedAt" timestamp(3),
  "note" text,
  "status" "hot_reads_13_parity"."CollectionItemStatus",
  "rejectionReason" "hot_reads_13_parity"."CollectionItemRejectionReason",
  "rejectionDetail" text,
  "tagId" integer,
  "showcasedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."CollectionItemScore" (
  "userId" integer,
  "collectionItemId" integer,
  "score" integer,
  "createdAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ComicChapter" (
  "id" integer,
  "projectId" integer,
  "name" varchar(255),
  "position" integer,
  "status" "hot_reads_13_parity"."ComicChapterStatus",
  "availability" "hot_reads_13_parity"."Availability",
  "earlyAccessConfig" jsonb,
  "earlyAccessEndsAt" timestamp(3),
  "publishedAt" timestamp(3),
  "initialPublishedAt" timestamp(3),
  "nsfwLevel" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ComicProject" (
  "id" integer,
  "userId" integer,
  "name" varchar(255),
  "description" text,
  "coverImageId" integer,
  "heroImageId" integer,
  "heroImagePosition" integer,
  "status" "hot_reads_13_parity"."ComicProjectStatus",
  "tosViolation" boolean,
  "meta" jsonb,
  "baseModel" varchar(50),
  "genre" "hot_reads_13_parity"."ComicGenre",
  "nsfwLevel" integer,
  "publishedAt" timestamp(3),
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."CsamQueueSetAside" (
  "imageId" integer,
  "userId" integer,
  "outcome" "hot_reads_13_parity"."CsamQueueSetAsideOutcome",
  "csamReportId" integer,
  "moderatorId" integer,
  "createdAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."CsamReport" (
  "id" integer,
  "userId" integer,
  "createdAt" timestamp(3),
  "reportedById" integer,
  "reportSentAt" timestamp(3),
  "archivedAt" timestamp(3),
  "contentRemovedAt" timestamp(3),
  "reportId" integer,
  "details" jsonb,
  "images" jsonb,
  "type" "hot_reads_13_parity"."CsamReportType",
  "sendClaimId" uuid,
  "sendClaimedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."CsamReportListedImage" (
  "reportId" integer,
  "imageId" text,
  "imageIdNum" bigint,
  "imageIdDigits" bigint
);

CREATE TABLE "hot_reads_13_parity"."EntityAccess" (
  "accessToId" integer,
  "accessToType" text,
  "accessorId" integer,
  "accessorType" text,
  "addedById" integer,
  "addedAt" timestamp(3),
  "permissions" integer,
  "meta" jsonb
);

CREATE TABLE "hot_reads_13_parity"."Image" (
  "id" integer,
  "pHash" bigint,
  "name" text,
  "url" text,
  "userId" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "meta" jsonb,
  "hash" text,
  "height" integer,
  "width" integer,
  "type" "hot_reads_13_parity"."MediaType",
  "metadata" jsonb,
  "nsfw" "hot_reads_13_parity"."NsfwLevel",
  "nsfwLevel" integer,
  "nsfwLevelLocked" boolean,
  "nsfwAxes" integer,
  "tosViolation" boolean,
  "analysis" jsonb,
  "generationProcess" "hot_reads_13_parity"."ImageGenerationProcess",
  "featuredAt" timestamp(3),
  "postId" integer,
  "needsReview" text,
  "hideMeta" boolean,
  "index" integer,
  "scannedAt" timestamp(3),
  "scanRequestedAt" timestamp(3),
  "mimeType" text,
  "sizeKB" integer,
  "ingestion" "hot_reads_13_parity"."ImageIngestionStatus",
  "blockedFor" text,
  "scanJobs" jsonb,
  "sortAt" timestamp(3),
  "firstVisibleAt" timestamp(3),
  "minor" boolean,
  "poi" boolean,
  "acceptableMinor" boolean,
  "modelRestricted" boolean
);

CREATE TABLE "hot_reads_13_parity"."ImageCdnModeratorDelete" (
  "imageId" integer,
  "url" text,
  "userId" integer,
  "csamReview" boolean,
  "deletedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ImageConnection" (
  "imageId" integer,
  "entityId" integer,
  "entityType" text
);

CREATE TABLE "hot_reads_13_parity"."ImageReaction" (
  "id" integer,
  "imageId" integer,
  "userId" integer,
  "reaction" "hot_reads_13_parity"."ReviewReactions",
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ImageReport" (
  "imageId" integer,
  "reportId" integer
);

CREATE TABLE "hot_reads_13_parity"."ImageResourceNew" (
  "imageId" integer,
  "modelVersionId" integer,
  "strength" integer,
  "detected" boolean
);

CREATE TABLE "hot_reads_13_parity"."Model" (
  "id" integer,
  "name" text,
  "description" text,
  "type" "hot_reads_13_parity"."ModelType",
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "lastVersionAt" timestamp(3),
  "nsfw" boolean,
  "tosViolation" boolean,
  "poi" boolean,
  "minor" boolean,
  "userId" integer,
  "status" "hot_reads_13_parity"."ModelStatus",
  "publishedAt" timestamp(3),
  "fromImportId" integer,
  "meta" jsonb,
  "deletedAt" timestamp(3),
  "deletedBy" integer,
  "checkpointType" "hot_reads_13_parity"."CheckpointType",
  "uploadType" "hot_reads_13_parity"."ModelUploadType",
  "locked" boolean,
  "underAttack" boolean,
  "mode" "hot_reads_13_parity"."ModelModifier",
  "unlisted" boolean,
  "gallerySettings" jsonb,
  "availability" "hot_reads_13_parity"."Availability",
  "nsfwLevel" integer,
  "lockedProperties" text[],
  "scannedAt" timestamp(3),
  "sfwOnly" boolean,
  "isOfficial" boolean,
  "sfwName" text,
  "sfwDescription" text,
  "coverImageId" integer,
  "sfwCoverImageId" integer,
  "allowNoCredit" boolean,
  "allowCommercialUse" "hot_reads_13_parity"."CommercialUse"[],
  "allowDerivatives" boolean,
  "allowDifferentLicense" boolean
);

CREATE TABLE "hot_reads_13_parity"."ModelVersion" (
  "id" integer,
  "index" integer,
  "name" text,
  "description" text,
  "modelId" integer,
  "trainedWords" text[],
  "steps" integer,
  "epochs" integer,
  "clipSkip" integer,
  "vaeId" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "publishedAt" timestamp(3),
  "initialPublishedAt" timestamp(3),
  "status" "hot_reads_13_parity"."ModelStatus",
  "trainingStatus" "hot_reads_13_parity"."TrainingStatus",
  "trainingDetails" jsonb,
  "fromImportId" integer,
  "inaccurate" boolean,
  "baseModel" text,
  "baseModelType" text,
  "meta" jsonb,
  "requireAuth" boolean,
  "settings" jsonb,
  "availability" "hot_reads_13_parity"."Availability",
  "nsfwLevel" integer,
  "uploadType" "hot_reads_13_parity"."ModelUploadType",
  "usageControl" "hot_reads_13_parity"."ModelUsageControl",
  "earlyAccessTimeFrame" integer,
  "flags" integer,
  "generatorLoaded" boolean,
  "licensingFee" numeric(10, 2),
  "licensingFeeType" "hot_reads_13_parity"."LicensingFeeType",
  "licensingFeeSettlementCurrency" "hot_reads_13_parity"."LicensingFeeSettlementCurrency",
  "licensingFeeMarkup" numeric(5, 2),
  "licensingFeeLocked" boolean,
  "licensingFeePaidByInvoice" boolean,
  "licensingSourceVersionId" integer
);

CREATE TABLE "hot_reads_13_parity"."ModelVersionMetric" (
  "modelVersionId" integer,
  "downloadCount" integer,
  "commentCount" integer,
  "collectedCount" integer,
  "imageCount" integer,
  "tippedCount" integer,
  "tippedAmountCount" integer,
  "generationCount" integer,
  "thumbsUpCount" integer,
  "thumbsDownCount" integer,
  "earnedAmount" integer,
  "updatedAt" timestamp(3),
  "timeframe" "hot_reads_13_parity"."MetricTimeframe",
  "rating" double precision,
  "ratingCount" integer,
  "favoriteCount" integer
);

CREATE TABLE "hot_reads_13_parity"."Post" (
  "id" integer,
  "nsfw" boolean,
  "title" text,
  "detail" text,
  "userId" integer,
  "modelVersionId" integer,
  "model3dId" integer,
  "model3dReviewId" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "publishedAt" timestamp(3),
  "metadata" jsonb,
  "tosViolation" boolean,
  "collectionId" integer,
  "unlisted" boolean,
  "availability" "hot_reads_13_parity"."Availability",
  "nsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer
);

CREATE TABLE "hot_reads_13_parity"."PostReport" (
  "postId" integer,
  "reportId" integer
);

CREATE TABLE "hot_reads_13_parity"."Report" (
  "id" integer,
  "userId" integer,
  "reason" "hot_reads_13_parity"."ReportReason",
  "createdAt" timestamp(3),
  "details" jsonb,
  "internalNotes" text,
  "previouslyReviewedCount" integer,
  "alsoReportedBy" integer[],
  "status" "hot_reads_13_parity"."ReportStatus",
  "statusSetAt" timestamp(3),
  "statusSetBy" integer
);

CREATE TABLE "hot_reads_13_parity"."ResourceReview" (
  "id" integer,
  "modelId" integer,
  "modelVersionId" integer,
  "rating" integer,
  "recommended" boolean,
  "details" text,
  "userId" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "exclude" boolean,
  "nsfw" boolean,
  "tosViolation" boolean,
  "metadata" jsonb,
  "postId" integer,
  "releasedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ScanLabelFlag" (
  "id" integer,
  "itemId" integer,
  "source" text,
  "flaggerVersion" text,
  "reason" text,
  "workflowId" text,
  "flaggedAt" timestamptz(3),
  "snapshot" jsonb,
  "createdAt" timestamptz(3)
);

CREATE TABLE "hot_reads_13_parity"."ScanLabelItem" (
  "id" integer,
  "imageId" integer,
  "lane" text,
  "firstFlaggedAt" timestamptz(3),
  "status" text,
  "voidReason" text,
  "votes" smallint,
  "blockVotes" smallint,
  "outcome" text,
  "unanimous" boolean,
  "decidedAt" timestamptz(3),
  "actionedAt" timestamptz(3),
  "actionStartedAt" timestamptz(3),
  "actionResult" text,
  "actionError" text,
  "copyState" text,
  "copyKey" text,
  "copiedAt" timestamptz(3),
  "copyError" text,
  "createdAt" timestamptz(3)
);

CREATE TABLE "hot_reads_13_parity"."ScanLabelVote" (
  "itemId" integer,
  "userId" integer,
  "block" boolean,
  "reason" text,
  "reasonComment" text,
  "msOnItem" integer,
  "createdAt" timestamptz(3),
  "claimToken" uuid
);

CREATE TABLE "hot_reads_13_parity"."ServiceDeal" (
  "id" integer,
  "offeringId" integer,
  "buyerId" integer,
  "sellerId" integer,
  "price" integer,
  "buzzType" "hot_reads_13_parity"."ServiceBuzzType",
  "feeAmount" integer,
  "revisionsIncluded" integer,
  "revisionsUsed" integer,
  "deliveryDays" integer,
  "previewKind" "hot_reads_13_parity"."ServicePreviewKind",
  "licensePreset" "hot_reads_13_parity"."ServiceLicensePreset",
  "licenseCustomText" text,
  "licenseAllowResale" boolean,
  "licenseAgreedAt" timestamp(3),
  "buyerDisclosureVersion" text,
  "buyerDisclosureLines" text[],
  "maxNsfwLevel" integer,
  "status" "hot_reads_13_parity"."ServiceDealStatus",
  "heldAt" timestamp(3),
  "settledAt" timestamp(3),
  "chatId" integer,
  "requestText" text,
  "formVersion" integer,
  "formAnswers" jsonb,
  "priceBreakdown" jsonb,
  "requestedAt" timestamp(3),
  "acceptedAt" timestamp(3),
  "dueAt" timestamp(3),
  "deliveredAt" timestamp(3),
  "completedAt" timestamp(3),
  "releaseAt" timestamp(3),
  "cancellationRequestedAt" timestamp(3),
  "cancellationRequestedById" integer,
  "cancellationReason" text,
  "disputeOpenedAt" timestamp(3),
  "disputeReason" text,
  "disputeResolvedAt" timestamp(3),
  "disputeResolution" "hot_reads_13_parity"."ServiceDisputeResolution",
  "disputeResolvedById" integer,
  "closedAt" timestamp(3),
  "closeReason" text,
  "reviewEnabledAt" timestamp(3),
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ServiceDealFile" (
  "id" integer,
  "dealId" integer,
  "round" integer,
  "kind" "hot_reads_13_parity"."ServiceDealFileKind",
  "s3Key" text,
  "watermarkedKey" text,
  "imageId" integer,
  "scanKey" text,
  "nsfwLevel" integer,
  "fileName" text,
  "mimeType" text,
  "size" integer,
  "status" "hot_reads_13_parity"."ServiceDealFileStatus",
  "failReason" text,
  "uploadedAt" timestamp(3),
  "processingAt" timestamp(3),
  "scanStatus" "hot_reads_13_parity"."ServiceDealFileScanStatus",
  "malwareScanStatus" "hot_reads_13_parity"."ServiceDealFileScanStatus",
  "malwareScanWorkflowId" text,
  "malwareScanStartedAt" timestamp(3),
  "malwareScanSubmittedAt" timestamp(3),
  "malwareScanAttempts" integer,
  "unpackedAt" timestamp(3),
  "deliveryKey" text,
  "deliverySize" integer,
  "repackedAt" timestamp(3),
  "scannedEtag" text,
  "scannedVersionId" text,
  "attestedAt" timestamp(3),
  "removedAt" timestamp(3),
  "createdAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ServiceDealFileEntry" (
  "id" integer,
  "fileId" integer,
  "dealId" integer,
  "entryIndex" integer,
  "path" text,
  "size" integer,
  "imageId" integer,
  "scanKey" text,
  "nsfwLevel" integer,
  "scanStatus" "hot_reads_13_parity"."ServiceDealFileScanStatus",
  "failReason" text,
  "createdAt" timestamp(3),
  "copyDeleteStartedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ServiceDealReview" (
  "id" integer,
  "dealId" integer,
  "offeringId" integer,
  "sellerId" integer,
  "buyerId" integer,
  "verdict" "hot_reads_13_parity"."ServiceDealReviewVerdict",
  "comment" text,
  "scanStatus" "hot_reads_13_parity"."ServiceOfferingIngestionStatus",
  "scanWorkflowId" text,
  "publishedAt" timestamp(3),
  "editableUntil" timestamp(3),
  "sellerReply" text,
  "sellerReplyAt" timestamp(3),
  "sellerReplyScanStatus" "hot_reads_13_parity"."ServiceOfferingIngestionStatus",
  "sellerReplyScanWorkflowId" text,
  "hiddenAt" timestamp(3),
  "hiddenById" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."ServiceDealReviewImage" (
  "reviewId" integer,
  "imageId" integer,
  "sourceFileId" integer
);

CREATE TABLE "hot_reads_13_parity"."ServiceDealReviewReport" (
  "reportId" integer,
  "serviceDealReviewId" integer,
  "serviceOfferingId" integer
);

CREATE TABLE "hot_reads_13_parity"."ServiceOffering" (
  "id" integer,
  "sellerId" integer,
  "title" text,
  "description" text,
  "coverImageId" integer,
  "price" integer,
  "acceptsBlue" boolean,
  "previewKind" "hot_reads_13_parity"."ServicePreviewKind",
  "maxNsfwLevel" integer,
  "declaredNsfwLevel" integer,
  "ingestion" "hot_reads_13_parity"."ServiceOfferingIngestionStatus",
  "scanWorkflowId" text,
  "scannedAt" timestamp(3),
  "deliveryDays" integer,
  "revisionsIncluded" integer,
  "maxOpenDeals" integer,
  "licensePreset" "hot_reads_13_parity"."ServiceLicensePreset",
  "licenseCustomText" text,
  "licenseAllowResale" boolean,
  "status" "hot_reads_13_parity"."ServiceOfferingStatus",
  "removedReason" text,
  "removedDetails" text,
  "removedAt" timestamp(3),
  "removedById" integer,
  "sellerAffirmation" jsonb,
  "allowReviewWork" boolean,
  "requestForm" jsonb,
  "requestFormVersion" integer,
  "fromPrice" integer,
  "happyCount" integer,
  "reviewCount" integer,
  "happySortKey" double precision,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_13_parity"."Tag" (
  "id" integer,
  "name" text,
  "displayName" text,
  "color" text,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "target" "hot_reads_13_parity"."TagTarget"[],
  "type" "hot_reads_13_parity"."TagType",
  "nsfwTerm" boolean,
  "nsfwLevel" integer,
  "unlisted" boolean,
  "unfeatured" boolean,
  "isCategory" boolean,
  "adminOnly" boolean
);

CREATE TABLE "hot_reads_13_parity"."TagsOnImageDetails" (
  "imageId" integer,
  "tagId" integer,
  "source" "hot_reads_13_parity"."TagSource",
  "automated" boolean,
  "disabled" boolean,
  "needsReview" boolean,
  "reserved_1" boolean,
  "reserved_2" boolean,
  "confidence" integer
);

CREATE TABLE "hot_reads_13_parity"."User" (
  "id" integer,
  "name" text,
  "username" text,
  "email" text,
  "emailVerified" timestamp(3),
  "image" text,
  "showNsfw" boolean,
  "blurNsfw" boolean,
  "browsingLevel" integer,
  "onboarding" integer,
  "flags" integer,
  "isModerator" boolean,
  "createdAt" timestamp(3),
  "deletedAt" timestamp(3),
  "mutedAt" timestamp(3),
  "muted" boolean,
  "muteExpiresAt" timestamp(3),
  "bannedAt" timestamp(3),
  "autoplayGifs" boolean,
  "filePreferences" jsonb,
  "meta" jsonb,
  "leaderboardShowcase" text,
  "excludeFromLeaderboards" boolean,
  "rewardsEligibility" "hot_reads_13_parity"."RewardsEligibility",
  "eligibilityChangedAt" timestamp(3),
  "customerId" text,
  "subscriptionId" text,
  "paddleCustomerId" text,
  "profilePictureId" integer,
  "settings" jsonb,
  "publicSettings" jsonb
);

CREATE VIEW "hot_reads_13_parity"."ImageResourceHelper"
    ("imageId", "reviewId", "reviewRating", "reviewRecommended", "reviewDetails", "reviewCreatedAt", name, "modelVersionId",
     "modelVersionName", "modelVersionCreatedAt", "modelId", "modelName", "modelThumbsUpCount", "modelThumbsDownCount", "modelDownloadCount",
     "modelCommentCount", "modelType", "postId", "modelRating", "modelRatingCount", "modelFavoriteCount", "modelVersionBaseModel", detected)
AS
SELECT ir."imageId",
       rr.id                 AS "reviewId",
       rr.rating             AS "reviewRating",
       rr.recommended        AS "reviewRecommended",
       rr.details            AS "reviewDetails",
       rr."createdAt"        AS "reviewCreatedAt",
       concat_ws(' - ', m.name, mv.name) AS "name",
       mv.id                 AS "modelVersionId",
       mv.name               AS "modelVersionName",
       mv."createdAt"        AS "modelVersionCreatedAt",
       m.id                  AS "modelId",
       m.name                AS "modelName",
       mvm."thumbsUpCount"   AS "modelThumbsUpCount",
       mvm."thumbsDownCount" AS "modelThumbsDownCount",
       mvm."downloadCount"   AS "modelDownloadCount",
       mvm."commentCount"    AS "modelCommentCount",
       m.type                AS "modelType",
       i."postId",
       mvm.rating            AS "modelRating",
       mvm."ratingCount"     AS "modelRatingCount",
       mvm."favoriteCount"   AS "modelFavoriteCount",
       mv."baseModel"        AS "modelVersionBaseModel",
       ir.detected
FROM "hot_reads_13_parity"."ImageResourceNew" ir
       JOIN "hot_reads_13_parity"."Image" i ON i.id = ir."imageId"
       JOIN "hot_reads_13_parity"."ModelVersion" mv ON mv.id = ir."modelVersionId"
       LEFT JOIN "hot_reads_13_parity"."Model" m ON m.id = mv."modelId"
       LEFT JOIN "hot_reads_13_parity"."ModelVersionMetric" mvm ON mvm."modelVersionId" = ir."modelVersionId" AND mvm.timeframe = 'AllTime'::"hot_reads_13_parity"."MetricTimeframe"
       LEFT JOIN "hot_reads_13_parity"."ResourceReview" rr ON rr."modelVersionId" = mv.id AND rr."userId" = i."userId";
