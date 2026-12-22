-- Schema for hot-reads-15.kysely-parity.test.ts: every relation the kysely-hot-reads-15
-- statements read, with EVERY scalar column of each as schema.full.prisma declares it, so each
-- value comes back with the type production stores. Generated from schema.full.prisma the way
-- hot-reads-14-parity-schema.sql was (Int integer, BigInt bigint, Float double precision, DateTime
-- timestamp(3) or its @db type, Json jsonb, enums as enums, CITEXT as TEXT). No keys, indexes,
-- defaults or NOT NULLs: the reads only select, and a column's type, not its nullability, decides
-- how each executor parses it.
--
-- CommentV3's `path` (Unsupported ltree, trigger-set) is left out, so the suite needs no extension.
-- No statement here reads it. Its rootId and depth are GENERATED in production and plain integers
-- here. No statement reads them either.
--
-- No semicolons in comments: the suite splits this file on them.
--
-- Applied against a THROWAWAY database: this drops and recreates the schema on every run.

DROP SCHEMA IF EXISTS "hot_reads_15_parity" CASCADE;
CREATE SCHEMA "hot_reads_15_parity";

CREATE TYPE "hot_reads_15_parity"."Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
CREATE TYPE "hot_reads_15_parity"."CommentEntityType" AS ENUM ('model', 'image', 'post', 'article', 'review', 'bounty', 'bountyEntry', 'comicChapter', 'challenge', 'model3d', 'model3dReview', 'appListing', 'crucible', 'storyline', 'postText', 'featurePage');
CREATE TYPE "hot_reads_15_parity"."ImageGenerationProcess" AS ENUM ('txt2img', 'txt2imgHiRes', 'img2img', 'inpainting');
CREATE TYPE "hot_reads_15_parity"."ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
CREATE TYPE "hot_reads_15_parity"."MediaType" AS ENUM ('image', 'video', 'audio');
CREATE TYPE "hot_reads_15_parity"."NsfwLevel" AS ENUM ('None', 'Soft', 'Mature', 'X', 'Blocked');
CREATE TYPE "hot_reads_15_parity"."RewardsEligibility" AS ENUM ('Eligible', 'Ineligible', 'Protected');

CREATE TABLE "hot_reads_15_parity"."CommentV3" (
  "id" integer,
  "entityType" "hot_reads_15_parity"."CommentEntityType",
  "entityId" integer,
  "parentId" integer,
  "replyToId" integer,
  "rootId" integer,
  "depth" integer,
  "userId" integer,
  "content" text,
  "createdAt" timestamptz(6),
  "updatedAt" timestamptz(6),
  "deletedAt" timestamptz(6),
  "tosViolation" boolean,
  "hidden" boolean,
  "hiddenAt" timestamptz(6),
  "locked" boolean,
  "pinnedAt" timestamptz(6),
  "reactionCount" integer,
  "legacyV1Id" integer,
  "metadata" jsonb
);

CREATE TABLE "hot_reads_15_parity"."Image" (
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
  "type" "hot_reads_15_parity"."MediaType",
  "metadata" jsonb,
  "nsfw" "hot_reads_15_parity"."NsfwLevel",
  "nsfwLevel" integer,
  "nsfwLevelLocked" boolean,
  "nsfwAxes" integer,
  "tosViolation" boolean,
  "analysis" jsonb,
  "generationProcess" "hot_reads_15_parity"."ImageGenerationProcess",
  "featuredAt" timestamp(3),
  "postId" integer,
  "needsReview" text,
  "hideMeta" boolean,
  "index" integer,
  "scannedAt" timestamp(3),
  "scanRequestedAt" timestamp(3),
  "mimeType" text,
  "sizeKB" integer,
  "ingestion" "hot_reads_15_parity"."ImageIngestionStatus",
  "blockedFor" text,
  "scanJobs" jsonb,
  "sortAt" timestamp(3),
  "firstVisibleAt" timestamp(3),
  "minor" boolean,
  "poi" boolean,
  "acceptableMinor" boolean,
  "modelRestricted" boolean
);

CREATE TABLE "hot_reads_15_parity"."ImageResourceNew" (
  "imageId" integer,
  "modelVersionId" integer,
  "strength" integer,
  "detected" boolean
);

CREATE TABLE "hot_reads_15_parity"."Post" (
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
  "availability" "hot_reads_15_parity"."Availability",
  "nsfwLevel" integer,
  "moderatorNsfwLevel" integer,
  "moderatorNsfwLevelBasis" integer
);

CREATE TABLE "hot_reads_15_parity"."ResourceReview" (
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

CREATE TABLE "hot_reads_15_parity"."User" (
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
  "rewardsEligibility" "hot_reads_15_parity"."RewardsEligibility",
  "eligibilityChangedAt" timestamp(3),
  "customerId" text,
  "subscriptionId" text,
  "paddleCustomerId" text,
  "profilePictureId" integer,
  "settings" jsonb,
  "publicSettings" jsonb
);
