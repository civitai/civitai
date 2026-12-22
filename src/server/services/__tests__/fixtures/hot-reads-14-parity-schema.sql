-- Schema for hot-reads-14.kysely-parity.test.ts: every relation the kysely-hot-reads-14
-- statements read, with EVERY scalar column of each as schema.full.prisma declares it, so each
-- value comes back with the type production stores. Generated from schema.full.prisma the way
-- hot-reads-13-parity-schema.sql was (Int integer, BigInt bigint, Float double precision, Decimal
-- numeric with its precision, DateTime timestamp(3) or its @db type, Json jsonb, enums as enums,
-- CITEXT as TEXT). No keys, indexes, defaults or NOT NULLs: the reads only select, and a column's
-- type, not its nullability, decides how each executor parses it.
--
-- Bounty's startsAt and expiresAt are typed as schema.full.prisma declares them (timestamp(3)).
-- hot-reads-13's fixture types them date, as an older migration left them. No statement here
-- selects either, and the bounty counts only compare startsAt with NOW().
--
-- iif() is created by the suite itself, from programmability/IIF.sql (its dollar-quoted body cannot
-- pass this file's split).
--
-- No semicolons in comments: the suite splits this file on them.
--
-- Applied against a THROWAWAY database: this drops and recreates the schema on every run.

DROP SCHEMA IF EXISTS "hot_reads_14_parity" CASCADE;
CREATE SCHEMA "hot_reads_14_parity";

CREATE TYPE "hot_reads_14_parity"."ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'Rescan');
CREATE TYPE "hot_reads_14_parity"."Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
CREATE TYPE "hot_reads_14_parity"."ArticleStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'UnpublishedViolation', 'Processing');
CREATE TYPE "hot_reads_14_parity"."BountyMode" AS ENUM ('Individual', 'Split');
CREATE TYPE "hot_reads_14_parity"."BountyEntryMode" AS ENUM ('Open', 'BenefactorsOnly');
CREATE TYPE "hot_reads_14_parity"."BountyType" AS ENUM ('ModelCreation', 'LoraCreation', 'EmbedCreation', 'DataSetCreation', 'DataSetCaption', 'ImageCreation', 'VideoCreation', 'Other');
CREATE TYPE "hot_reads_14_parity"."CollectionWriteConfiguration" AS ENUM ('Private', 'Public', 'Review');
CREATE TYPE "hot_reads_14_parity"."CollectionReadConfiguration" AS ENUM ('Private', 'Public', 'Unlisted');
CREATE TYPE "hot_reads_14_parity"."CollectionType" AS ENUM ('Model', 'Article', 'Post', 'Image', 'Model3D', 'Music');
CREATE TYPE "hot_reads_14_parity"."CollectionMode" AS ENUM ('Contest', 'Bookmark', 'Folder');
CREATE TYPE "hot_reads_14_parity"."CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');
CREATE TYPE "hot_reads_14_parity"."CollectionCollaboratorRole" AS ENUM ('Contributor', 'Manager');
CREATE TYPE "hot_reads_14_parity"."CollectionInviteStatus" AS ENUM ('Pending', 'Accepted', 'Declined');
CREATE TYPE "hot_reads_14_parity"."ComicChapterStatus" AS ENUM ('Draft', 'Published', 'Scheduled');
CREATE TYPE "hot_reads_14_parity"."ComicProjectStatus" AS ENUM ('Active', 'Deleted');
CREATE TYPE "hot_reads_14_parity"."ComicGenre" AS ENUM ('Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'SciFi', 'SliceOfLife', 'Thriller', 'Other');
CREATE TYPE "hot_reads_14_parity"."CosmeticType" AS ENUM ('Badge', 'NamePlate', 'ContentDecoration', 'ProfileDecoration', 'ProfileBackground', 'Sticker', 'ChatTheme', 'CardDecoration', 'SidebarBackground');
CREATE TYPE "hot_reads_14_parity"."CosmeticSource" AS ENUM ('Trophy', 'Purchase', 'Event', 'Membership', 'Claim');
CREATE TYPE "hot_reads_14_parity"."MediaType" AS ENUM ('image', 'video', 'audio');
CREATE TYPE "hot_reads_14_parity"."NsfwLevel" AS ENUM ('None', 'Soft', 'Mature', 'X', 'Blocked');
CREATE TYPE "hot_reads_14_parity"."ImageGenerationProcess" AS ENUM ('txt2img', 'txt2imgHiRes', 'img2img', 'inpainting');
CREATE TYPE "hot_reads_14_parity"."ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
CREATE TYPE "hot_reads_14_parity"."ModelType" AS ENUM ('Checkpoint', 'TextualInversion', 'Hypernetwork', 'AestheticGradient', 'LORA', 'LoCon', 'DoRA', 'Controlnet', 'Upscaler', 'MotionModule', 'VAE', 'TextEncoder', 'UNet', 'CLIPVision', 'Poses', 'Wildcards', 'Workflows', 'ComfyWorkflows', 'Detection', 'VisionLanguage', 'CLIP', 'LLM', 'Other');
CREATE TYPE "hot_reads_14_parity"."ModelStatus" AS ENUM ('Draft', 'Training', 'Published', 'Scheduled', 'Unpublished', 'UnpublishedViolation', 'GatherInterest', 'Deleted');
CREATE TYPE "hot_reads_14_parity"."CheckpointType" AS ENUM ('Trained', 'Merge');
CREATE TYPE "hot_reads_14_parity"."ModelUploadType" AS ENUM ('Created', 'Trained');
CREATE TYPE "hot_reads_14_parity"."ModelModifier" AS ENUM ('Archived', 'TakenDown');
CREATE TYPE "hot_reads_14_parity"."CommercialUse" AS ENUM ('None', 'Image', 'RentCivit', 'Rent', 'Sell', 'SellMerge');
CREATE TYPE "hot_reads_14_parity"."Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'Deleted');
CREATE TYPE "hot_reads_14_parity"."TrainingStatus" AS ENUM ('Pending', 'Submitted', 'Paused', 'Denied', 'Processing', 'InReview', 'Failed', 'Approved', 'Expired');
CREATE TYPE "hot_reads_14_parity"."ModelUsageControl" AS ENUM ('Download', 'Generation', 'InternalGeneration', 'ExternalGeneration');
CREATE TYPE "hot_reads_14_parity"."LicensingFeeType" AS ENUM ('PerImageBuzz', 'PercentOfCompute');
CREATE TYPE "hot_reads_14_parity"."LicensingFeeSettlementCurrency" AS ENUM ('Buzz', 'Cash');
CREATE TYPE "hot_reads_14_parity"."PaidAccessEntityType" AS ENUM ('ModelVersion', 'ComicChapter');
CREATE TYPE "hot_reads_14_parity"."CosmeticEntity" AS ENUM ('Model', 'Image', 'Article', 'Post', 'Model3D');

CREATE TABLE "hot_reads_14_parity"."Article" (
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
  "ingestion" "hot_reads_14_parity"."ArticleIngestionStatus",
  "scanRequestedAt" timestamp(3),
  "userId" integer,
  "availability" "hot_reads_14_parity"."Availability",
  "unlisted" boolean,
  "nsfwLevel" integer,
  "userNsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer,
  "lockedProperties" text[],
  "isOfficial" boolean,
  "status" "hot_reads_14_parity"."ArticleStatus",
  "systemCategoryId" integer
);

CREATE TABLE "hot_reads_14_parity"."Bounty" (
  "id" integer,
  "userId" integer,
  "name" text,
  "description" text,
  "startsAt" timestamp(3),
  "expiresAt" timestamp(3),
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "details" jsonb,
  "mode" "hot_reads_14_parity"."BountyMode",
  "entryMode" "hot_reads_14_parity"."BountyEntryMode",
  "type" "hot_reads_14_parity"."BountyType",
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
  "availability" "hot_reads_14_parity"."Availability",
  "nsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer,
  "lockedProperties" text[],
  "meta" jsonb
);

CREATE TABLE "hot_reads_14_parity"."BountyEntry" (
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

CREATE TABLE "hot_reads_14_parity"."Collection" (
  "id" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "name" text,
  "description" text,
  "nsfw" boolean,
  "userId" integer,
  "imageId" integer,
  "write" "hot_reads_14_parity"."CollectionWriteConfiguration",
  "read" "hot_reads_14_parity"."CollectionReadConfiguration",
  "type" "hot_reads_14_parity"."CollectionType",
  "mode" "hot_reads_14_parity"."CollectionMode",
  "metadata" jsonb,
  "availability" "hot_reads_14_parity"."Availability",
  "nsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer,
  "collaborationDisabledAt" timestamp(3),
  "archivedAt" timestamp(3)
);

CREATE TABLE "hot_reads_14_parity"."CollectionContributor" (
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "userId" integer,
  "collectionId" integer,
  "permissions" "hot_reads_14_parity"."CollectionContributorPermission"[]
);

CREATE TABLE "hot_reads_14_parity"."CollectionInvite" (
  "id" integer,
  "collectionId" integer,
  "userId" integer,
  "invitedById" integer,
  "role" "hot_reads_14_parity"."CollectionCollaboratorRole",
  "status" "hot_reads_14_parity"."CollectionInviteStatus",
  "createdAt" timestamp(3),
  "respondedAt" timestamp(3)
);

CREATE TABLE "hot_reads_14_parity"."ComicChapter" (
  "id" integer,
  "projectId" integer,
  "name" varchar(255),
  "position" integer,
  "status" "hot_reads_14_parity"."ComicChapterStatus",
  "availability" "hot_reads_14_parity"."Availability",
  "earlyAccessConfig" jsonb,
  "earlyAccessEndsAt" timestamp(3),
  "publishedAt" timestamp(3),
  "initialPublishedAt" timestamp(3),
  "nsfwLevel" integer,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_14_parity"."ComicProject" (
  "id" integer,
  "userId" integer,
  "name" varchar(255),
  "description" text,
  "coverImageId" integer,
  "heroImageId" integer,
  "heroImagePosition" integer,
  "status" "hot_reads_14_parity"."ComicProjectStatus",
  "tosViolation" boolean,
  "meta" jsonb,
  "baseModel" varchar(50),
  "genre" "hot_reads_14_parity"."ComicGenre",
  "nsfwLevel" integer,
  "publishedAt" timestamp(3),
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_14_parity"."Cosmetic" (
  "id" integer,
  "name" text,
  "description" text,
  "videoUrl" text,
  "type" "hot_reads_14_parity"."CosmeticType",
  "source" "hot_reads_14_parity"."CosmeticSource",
  "permanentUnlock" boolean,
  "data" jsonb,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "availableStart" timestamp(3),
  "availableEnd" timestamp(3),
  "availableQuery" text,
  "productId" text,
  "leaderboardId" text,
  "leaderboardPosition" integer,
  "createdById" integer,
  "pHash" bigint,
  "pHashUrl" text,
  "pHashHex" text,
  "pHashVersion" text,
  "pHashFailedAt" timestamp(3),
  "flags" integer
);

CREATE TABLE "hot_reads_14_parity"."Image" (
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
  "type" "hot_reads_14_parity"."MediaType",
  "metadata" jsonb,
  "nsfw" "hot_reads_14_parity"."NsfwLevel",
  "nsfwLevel" integer,
  "nsfwLevelLocked" boolean,
  "nsfwAxes" integer,
  "tosViolation" boolean,
  "analysis" jsonb,
  "generationProcess" "hot_reads_14_parity"."ImageGenerationProcess",
  "featuredAt" timestamp(3),
  "postId" integer,
  "needsReview" text,
  "hideMeta" boolean,
  "index" integer,
  "scannedAt" timestamp(3),
  "scanRequestedAt" timestamp(3),
  "mimeType" text,
  "sizeKB" integer,
  "ingestion" "hot_reads_14_parity"."ImageIngestionStatus",
  "blockedFor" text,
  "scanJobs" jsonb,
  "sortAt" timestamp(3),
  "firstVisibleAt" timestamp(3),
  "minor" boolean,
  "poi" boolean,
  "acceptableMinor" boolean,
  "modelRestricted" boolean
);

CREATE TABLE "hot_reads_14_parity"."Model" (
  "id" integer,
  "name" text,
  "description" text,
  "type" "hot_reads_14_parity"."ModelType",
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "lastVersionAt" timestamp(3),
  "nsfw" boolean,
  "tosViolation" boolean,
  "poi" boolean,
  "minor" boolean,
  "userId" integer,
  "status" "hot_reads_14_parity"."ModelStatus",
  "publishedAt" timestamp(3),
  "fromImportId" integer,
  "meta" jsonb,
  "deletedAt" timestamp(3),
  "deletedBy" integer,
  "checkpointType" "hot_reads_14_parity"."CheckpointType",
  "uploadType" "hot_reads_14_parity"."ModelUploadType",
  "locked" boolean,
  "underAttack" boolean,
  "mode" "hot_reads_14_parity"."ModelModifier",
  "unlisted" boolean,
  "gallerySettings" jsonb,
  "availability" "hot_reads_14_parity"."Availability",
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
  "allowCommercialUse" "hot_reads_14_parity"."CommercialUse"[],
  "allowDerivatives" boolean,
  "allowDifferentLicense" boolean
);

CREATE TABLE "hot_reads_14_parity"."Model3D" (
  "id" integer,
  "name" text,
  "description" text,
  "userId" integer,
  "thumbnailImageId" integer,
  "licenseId" integer,
  "licenseDetails" text,
  "workflowId" text,
  "sourceImageId" integer,
  "generationParams" jsonb,
  "status" "hot_reads_14_parity"."Model3DStatus",
  "nsfw" boolean,
  "tosViolation" boolean,
  "poi" boolean,
  "minor" boolean,
  "unlisted" boolean,
  "lockedProperties" text[],
  "availability" "hot_reads_14_parity"."Availability",
  "nsfwLevel" integer,
  "meta" jsonb,
  "gallerySettings" jsonb,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3),
  "publishedAt" timestamp(3),
  "deletedAt" timestamp(3),
  "deletedBy" integer
);

CREATE TABLE "hot_reads_14_parity"."ModelVersion" (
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
  "status" "hot_reads_14_parity"."ModelStatus",
  "trainingStatus" "hot_reads_14_parity"."TrainingStatus",
  "trainingDetails" jsonb,
  "fromImportId" integer,
  "inaccurate" boolean,
  "baseModel" text,
  "baseModelType" text,
  "meta" jsonb,
  "requireAuth" boolean,
  "settings" jsonb,
  "availability" "hot_reads_14_parity"."Availability",
  "nsfwLevel" integer,
  "uploadType" "hot_reads_14_parity"."ModelUploadType",
  "usageControl" "hot_reads_14_parity"."ModelUsageControl",
  "earlyAccessTimeFrame" integer,
  "flags" integer,
  "generatorLoaded" boolean,
  "licensingFee" numeric(10, 2),
  "licensingFeeType" "hot_reads_14_parity"."LicensingFeeType",
  "licensingFeeSettlementCurrency" "hot_reads_14_parity"."LicensingFeeSettlementCurrency",
  "licensingFeeMarkup" numeric(5, 2),
  "licensingFeeLocked" boolean,
  "licensingFeePaidByInvoice" boolean,
  "licensingSourceVersionId" integer
);

CREATE TABLE "hot_reads_14_parity"."PaidAccess" (
  "entityType" "hot_reads_14_parity"."PaidAccessEntityType",
  "entityId" integer,
  "ownerId" integer,
  "endsAt" timestamp(3),
  "timeframeDays" integer,
  "terms" jsonb,
  "createdAt" timestamp(3),
  "updatedAt" timestamp(3)
);

CREATE TABLE "hot_reads_14_parity"."Post" (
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
  "availability" "hot_reads_14_parity"."Availability",
  "nsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer
);

CREATE TABLE "hot_reads_14_parity"."ResourceReview" (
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

CREATE TABLE "hot_reads_14_parity"."UserProfile" (
  "userId" integer,
  "coverImageId" integer,
  "bio" text,
  "message" text,
  "messageAddedAt" timestamp(3),
  "sfwCoverImageId" integer,
  "sfwBio" text,
  "sfwMessage" text,
  "sfwMessageAddedAt" timestamp(3),
  "location" text,
  "nsfw" boolean,
  "privacySettings" jsonb,
  "profileSectionsSettings" jsonb,
  "showcaseItems" jsonb,
  "showcaseSections" jsonb,
  "folderRows" jsonb,
  "backgroundImageId" integer,
  "sfwBackgroundImageId" integer,
  "pageTheme" jsonb,
  "sfwPageTheme" jsonb,
  "pinnedItems" jsonb,
  "about" text
);

CREATE TABLE "hot_reads_14_parity"."UserCosmetic" (
  "userId" integer,
  "cosmeticId" integer,
  "obtainedAt" timestamp(3),
  "equippedAt" timestamp(3),
  "data" jsonb,
  "claimKey" text,
  "equippedToId" integer,
  "equippedToType" "hot_reads_14_parity"."CosmeticEntity",
  "forId" integer,
  "forType" "hot_reads_14_parity"."CosmeticEntity",
  "remaining" integer
);

