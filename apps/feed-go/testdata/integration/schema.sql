-- The minimal schema the feed-go integration tests (`-tags integration`) run against: exactly the
-- tables, columns and types feed-go's SQL reads (internal/feed/*.go, internal/hydrate/*.go), with the
-- main app's column types (packages/civitai-db-schema/prisma/schema.full.prisma). Not a copy of the
-- app's schema: a column feed-go does not read is left out, so a query that starts reading one fails
-- here until it is added.
--
-- Applied once per CI run by .github/workflows/feed-go.yml, before the integration tests.

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
CREATE TYPE "ImageGenerationProcess" AS ENUM ('txt2img', 'txt2imgHiRes', 'img2img', 'inpainting');
CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
CREATE TYPE "CosmeticType" AS ENUM ('Badge', 'NamePlate', 'ContentDecoration', 'ProfileDecoration', 'ProfileBackground', 'Sticker');
CREATE TYPE "CosmeticSource" AS ENUM ('Trophy', 'Purchase', 'Event', 'Membership', 'Claim');
CREATE TYPE "ModelModifier" AS ENUM ('Archived', 'TakenDown');
CREATE TYPE "ReviewReactions" AS ENUM ('Like', 'Dislike', 'Laugh', 'Cry', 'Heart');
CREATE TYPE "Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'Deleted');
CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Training', 'Published', 'Scheduled', 'Unpublished', 'UnpublishedViolation', 'GatherInterest', 'Deleted');
CREATE TYPE "ModelType" AS ENUM ('Checkpoint', 'TextualInversion', 'Hypernetwork', 'AestheticGradient', 'LORA', 'LoCon', 'DoRA',
  'Controlnet', 'Upscaler', 'MotionModule', 'VAE', 'TextEncoder', 'UNet', 'CLIPVision', 'Poses', 'Wildcards', 'Workflows',
  'ComfyWorkflows', 'Detection', 'VisionLanguage', 'CLIP', 'LLM', 'Other');
CREATE TYPE "CheckpointType" AS ENUM ('Trained', 'Merge');
CREATE TYPE "CommercialUse" AS ENUM ('None', 'Image', 'RentCivit', 'Rent', 'Sell', 'SellMerge');
CREATE TYPE "ModelUsageControl" AS ENUM ('Download', 'Generation', 'InternalGeneration', 'ExternalGeneration');
CREATE TYPE "TrainingStatus" AS ENUM ('Pending', 'Submitted', 'Paused', 'Denied', 'Processing', 'InReview', 'Failed', 'Approved', 'Expired');
CREATE TYPE "PaidAccessEntityType" AS ENUM ('ModelVersion', 'ComicChapter');
CREATE TYPE "SaleDiscountType" AS ENUM ('Fixed', 'Percent');
CREATE TYPE "CosmeticEntity" AS ENUM ('Model', 'Image', 'Article', 'Post', 'Model3D');
CREATE TYPE "CosmeticShopItemStatus" AS ENUM ('Draft', 'PendingReview', 'Published', 'Rejected', 'RequestedChanges', 'Archived');
CREATE TYPE "ModelHashType" AS ENUM ('AutoV1', 'AutoV2', 'AutoV3', 'SHA256', 'CRC32', 'BLAKE3');
CREATE TYPE "TagType" AS ENUM ('UserGenerated', 'Label', 'Moderation', 'System');
CREATE TYPE "TagSource" AS ENUM ('User', 'Rekognition', 'WD14', 'Computed', 'ImageHash', 'Hive', 'MinorDetection',
  'HiveDemographics', 'Clavata', 'SpineRating', 'AiRecognition', 'AnimeRecognition');

CREATE TABLE "User" (
  id                 integer PRIMARY KEY,
  username           citext UNIQUE,
  image              text,
  "deletedAt"        timestamp(3),
  "profilePictureId" integer UNIQUE,
  -- source: placement.getRemixGalleryCardSummaries' storylines (internal/remixgallery/sql.go).
  "bannedAt"         timestamp(3),
  -- source: placement.getRemixGalleryVisibility's and placement.getSpace's owner score (internal/placement/reads.go).
  meta               jsonb DEFAULT '{}',
  -- source: modelVersion.donationGoal's creator opt-out (internal/donationgoal: SettingsSQL).
  settings           jsonb DEFAULT '{}',
  -- source: user.getCreator's fill (internal/usercreator/fill.go: getUserCreatorRow).
  muted                     boolean NOT NULL DEFAULT false,
  "createdAt"               timestamp(3) NOT NULL DEFAULT now(),
  "publicSettings"          jsonb DEFAULT '{}',
  "excludeFromLeaderboards" boolean NOT NULL DEFAULT false,
  flags                     integer NOT NULL DEFAULT 0
);

CREATE TABLE "Post" (
  id               integer PRIMARY KEY,
  title            text,
  "userId"         integer NOT NULL,
  "modelVersionId" integer,
  "model3dId"      integer,
  "publishedAt"    timestamp(3),
  metadata         jsonb,
  availability     "Availability" NOT NULL DEFAULT 'Public',
  -- source: image.getInfinite's pending view (pendingViewerSQL, internal/feed/query.go).
  "collectionId"   integer,
  -- source: placement.getRemixGalleryCardSummaries' storylines (internal/remixgallery/sql.go).
  "nsfwLevel"      integer NOT NULL DEFAULT 0,
  "tosViolation"   boolean NOT NULL DEFAULT false
);

CREATE TABLE "Image" (
  id                  integer PRIMARY KEY,
  name                text,
  url                 text NOT NULL,
  "userId"            integer NOT NULL,
  "createdAt"         timestamp(3) NOT NULL DEFAULT now(),
  meta                jsonb,
  hash                text,
  height              integer,
  width               integer,
  type                "MediaType" NOT NULL DEFAULT 'image',
  metadata            jsonb NOT NULL DEFAULT '{}',
  "nsfwLevel"         integer NOT NULL DEFAULT 0,
  "nsfwLevelLocked"   boolean NOT NULL DEFAULT false,
  "generationProcess" "ImageGenerationProcess",
  "postId"            integer,
  "needsReview"       text,
  "hideMeta"          boolean NOT NULL DEFAULT false,
  index               integer,
  "scannedAt"         timestamp(3),
  "mimeType"          text,
  ingestion           "ImageIngestionStatus" NOT NULL DEFAULT 'Pending',
  "blockedFor"        text,
  "scanJobs"          jsonb,
  minor               boolean NOT NULL DEFAULT false,
  poi                 boolean NOT NULL DEFAULT false,
  "acceptableMinor"   boolean NOT NULL DEFAULT false,
  "modelRestricted"   boolean NOT NULL DEFAULT false,
  "tosViolation"      boolean NOT NULL DEFAULT false,
  "firstVisibleAt"    timestamp(3),
  -- source: the owner media tab's order and cursor (ImagesQuery.OwnTab, internal/feed/query.go). The
  -- app's trigger (set_image_sort_at) writes it; tests set it themselves.
  "sortAt"            timestamp(3) NOT NULL DEFAULT now()
);

-- source: packages/civitai-db-schema/prisma/programmability/image_post_triggers.sql
CREATE FUNCTION image_sort_at(
  published_at timestamp, scanned_at timestamp, created_at timestamp, first_visible_at timestamp
) RETURNS timestamp
  LANGUAGE sql IMMUTABLE AS
$$
SELECT GREATEST(
  published_at, scanned_at, created_at,
  CASE WHEN first_visible_at <= published_at + interval '7 days' THEN first_visible_at END
)
$$;

CREATE TABLE "ImageResourceNew" (
  "imageId"        integer NOT NULL,
  "modelVersionId" integer NOT NULL,
  detected         boolean NOT NULL DEFAULT false,
  PRIMARY KEY ("imageId", "modelVersionId")
);

-- source: the tag-ids miss lookup (internal/hydrate/misses.go). A view in the app with no default;
-- the default here only spares the feed tests' inserts from naming it.
CREATE TABLE "TagsOnImageDetails" (
  "imageId"     integer NOT NULL,
  "tagId"       integer NOT NULL,
  disabled      boolean NOT NULL,
  source        "TagSource" NOT NULL DEFAULT 'User',
  PRIMARY KEY ("imageId", "tagId")
);

-- source: getAllImages' `tools` filter (internal/feed/query.go) and image.getGenerationData's tools
-- (internal/generationdata). The app's createdAt is not read.
CREATE TABLE "ImageTool" (
  "imageId" integer NOT NULL,
  "toolId"  integer NOT NULL,
  notes     text,
  PRIMARY KEY ("imageId", "toolId")
);

-- source: image.getGenerationData's tools and techniques (internal/generationdata).
CREATE TABLE "Tool" (
  id       integer PRIMARY KEY,
  name     text NOT NULL,
  icon     text,
  domain   text,
  priority integer
);

CREATE TABLE "Technique" (
  id   integer PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE "ImageTechnique" (
  "imageId"     integer NOT NULL,
  "techniqueId" integer NOT NULL,
  notes         text,
  PRIMARY KEY ("imageId", "techniqueId")
);

CREATE TABLE "ImageReaction" (
  id        integer PRIMARY KEY,
  "imageId" integer NOT NULL,
  "userId"  integer NOT NULL,
  reaction  "ReviewReactions" NOT NULL
);

CREATE TABLE "Cosmetic" (
  id            integer PRIMARY KEY,
  name          text NOT NULL,
  -- source: user.getCreator's fill (internal/usercreator/fill.go).
  description   text,
  type          "CosmeticType" NOT NULL,
  source        "CosmeticSource" NOT NULL,
  data          jsonb NOT NULL,
  flags         integer NOT NULL DEFAULT 0,
  "createdById" integer
);

-- The cache miss lookups (internal/hydrate/misses.go): equipped and placed cosmetics, and the creator
-- shop listings getWithheldCosmeticIds reads.
CREATE TABLE "UserCosmetic" (
  "userId"         integer NOT NULL,
  "cosmeticId"     integer NOT NULL,
  "equippedAt"     timestamp(3),
  data             jsonb,
  "claimKey"       text NOT NULL DEFAULT 'claimed',
  "equippedToId"   integer,
  "equippedToType" "CosmeticEntity",
  PRIMARY KEY ("userId", "cosmeticId", "claimKey")
);

CREATE TABLE "CosmeticShopItem" (
  id                serial PRIMARY KEY,
  "cosmeticId"      integer,
  "addedById"       integer,
  meta              jsonb NOT NULL DEFAULT '{}',
  status            "CosmeticShopItemStatus" NOT NULL DEFAULT 'Published',
  "rejectionReason" text
);

-- The columns after "gallerySettings" (and on ModelVersion after "modelId") are model.getAll's
-- (internal/modelfeed); their defaults are the app's, so the image tests' inserts need not name them.
CREATE TABLE "Model" (
  id                integer PRIMARY KEY,
  "userId"          integer NOT NULL,
  mode              "ModelModifier",
  minor             boolean NOT NULL DEFAULT false,
  "sfwOnly"         boolean NOT NULL DEFAULT false,
  "gallerySettings" jsonb NOT NULL DEFAULT '{"users": [], "tags": [], "images": []}',
  name                    citext NOT NULL DEFAULT 'model',
  "sfwName"               citext,
  "coverImageId"          integer,
  "sfwCoverImageId"       integer,
  type                    "ModelType" NOT NULL DEFAULT 'Checkpoint',
  poi                     boolean NOT NULL DEFAULT false,
  nsfw                    boolean NOT NULL DEFAULT false,
  "nsfwLevel"             integer NOT NULL DEFAULT 0,
  status                  "ModelStatus" NOT NULL DEFAULT 'Draft',
  "createdAt"             timestamp(3) NOT NULL DEFAULT now(),
  "publishedAt"           timestamp(3),
  locked                  boolean NOT NULL DEFAULT false,
  meta                    jsonb NOT NULL DEFAULT '{}',
  availability            "Availability" NOT NULL DEFAULT 'Public',
  "checkpointType"        "CheckpointType",
  "allowNoCredit"         boolean NOT NULL DEFAULT true,
  "allowCommercialUse"    "CommercialUse"[] NOT NULL DEFAULT '{Image,RentCivit,Rent,Sell,SellMerge}',
  "allowDerivatives"      boolean NOT NULL DEFAULT true,
  "allowDifferentLicense" boolean NOT NULL DEFAULT true,
  "isOfficial"            boolean NOT NULL DEFAULT false
);

-- The columns after "trainingStatus" are dataForModelsCache's lookup's (internal/hydrate/modeldata.go).
CREATE TABLE "ModelVersion" (
  id               integer PRIMARY KEY,
  "modelId"        integer NOT NULL,
  "baseModel"      text NOT NULL DEFAULT 'SD 1.5',
  status           "ModelStatus" NOT NULL DEFAULT 'Draft',
  "trainingStatus" "TrainingStatus",
  index                  integer,
  name                   text NOT NULL DEFAULT 'version',
  "earlyAccessTimeFrame" integer NOT NULL DEFAULT 0,
  "baseModelType"        text NOT NULL DEFAULT 'Standard',
  "createdAt"            timestamp(3) NOT NULL DEFAULT now(),
  "publishedAt"          timestamp(3),
  flags                  integer NOT NULL DEFAULT 0,
  availability           "Availability" NOT NULL DEFAULT 'Public',
  "nsfwLevel"            integer NOT NULL DEFAULT 0,
  description            text,
  "trainedWords"         text[],
  "usageControl"         "ModelUsageControl" NOT NULL DEFAULT 'Download',
  -- getModelsRaw's needsReview filter reads `meta->>'needsReview'`.
  meta                   jsonb
);

-- dataForModelsCache's lookup: the hashes (a view in the app's database), generation coverage and
-- the linked-VAE recommendations.
CREATE TABLE "ModelHash" (
  "modelId"        integer NOT NULL,
  "modelVersionId" integer NOT NULL,
  "hashType"       "ModelHashType" NOT NULL,
  "fileType"       text NOT NULL,
  hash             text NOT NULL
);

CREATE TABLE "GenerationCoverage" (
  "modelId"        integer NOT NULL,
  "modelVersionId" integer NOT NULL UNIQUE,
  covered          boolean NOT NULL,
  "coveredNext"    boolean NOT NULL,
  PRIMARY KEY ("modelId", "modelVersionId")
);

CREATE TABLE "RecommendedResource" (
  id           serial PRIMARY KEY,
  "resourceId" integer NOT NULL,
  "sourceId"   integer,
  settings     jsonb
);

CREATE TABLE "Model3D" (
  id             integer PRIMARY KEY,
  "userId"       integer NOT NULL,
  status         "Model3DStatus" NOT NULL DEFAULT 'Draft',
  "deletedAt"    timestamp(3),
  "nsfwLevel"    integer NOT NULL DEFAULT 0,
  "tosViolation" boolean NOT NULL DEFAULT false,
  poi            boolean NOT NULL DEFAULT false,
  availability   "Availability" NOT NULL DEFAULT 'Public'
);

CREATE TABLE "ResourceReview" (
  id               integer PRIMARY KEY,
  "modelId"        integer NOT NULL,
  "modelVersionId" integer NOT NULL,
  rating           integer NOT NULL,
  recommended      boolean NOT NULL DEFAULT true,
  details          text,
  "userId"         integer NOT NULL,
  "postId"         integer,
  exclude          boolean NOT NULL DEFAULT false,
  "tosViolation"   boolean NOT NULL DEFAULT false,
  "createdAt"      timestamp(3) NOT NULL DEFAULT now()
);

-- listModelStake's engagements (the personal Hot lead, internal/modelfeed).
CREATE TYPE "ModelEngagementType" AS ENUM ('Favorite', 'Hide', 'Mute', 'Notify');
CREATE TABLE "ModelEngagement" (
  "userId"    integer NOT NULL,
  "modelId"   integer NOT NULL,
  type        "ModelEngagementType" NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY ("userId", "modelId")
);

CREATE TABLE "Placement" (
  id           integer PRIMARY KEY,
  surface      text NOT NULL,
  "targetType" text NOT NULL,
  "targetId"   integer NOT NULL,
  data         jsonb NOT NULL DEFAULT '{}',
  status       text NOT NULL,
  "resolvedAt" timestamp(3),
  -- source: placement.getRemixGalleryVisibility (internal/remixgallery/visibility_sql.go); free also the
  -- reserved free-slot count placement.getSpace reads (internal/placement/reads.go).
  "placerId"   integer NOT NULL DEFAULT 0,
  -- source: placement.getStickerPlacementsAndCounts (internal/stickerplacements).
  "ownerId"    integer NOT NULL DEFAULT 0,
  amount       integer NOT NULL DEFAULT 0,
  free         boolean NOT NULL DEFAULT false,
  "createdAt"  timestamp(3) NOT NULL DEFAULT now(),
  "expiresAt"  timestamp(3)
);

-- model.getAll (internal/modelfeed).
CREATE TABLE "ModelMetric" (
  "modelId"           integer PRIMARY KEY,
  "downloadCount"     integer NOT NULL DEFAULT 0,
  "commentCount"      integer NOT NULL DEFAULT 0,
  "collectedCount"    integer NOT NULL DEFAULT 0,
  "imageCount"        integer NOT NULL DEFAULT 0,
  "tippedAmountCount" integer NOT NULL DEFAULT 0,
  "thumbsUpCount"     integer NOT NULL DEFAULT 0,
  "thumbsDownCount"   integer NOT NULL DEFAULT 0,
  poi                 boolean NOT NULL DEFAULT false,
  minor               boolean NOT NULL DEFAULT false,
  "nsfwLevel"         integer NOT NULL DEFAULT 0,
  "userId"            integer NOT NULL DEFAULT 0,
  "lastVersionAt"     timestamp(3),
  mode                "ModelModifier",
  status              "ModelStatus" NOT NULL DEFAULT 'Draft',
  availability        "Availability" NOT NULL DEFAULT 'Public',
  "hotScore"          integer
);

CREATE TABLE "ModelBaseModelMetric" (
  "modelId"       integer NOT NULL,
  "baseModel"     text NOT NULL,
  "thumbsUpCount" integer NOT NULL DEFAULT 0,
  "downloadCount" integer NOT NULL DEFAULT 0,
  "imageCount"    integer NOT NULL DEFAULT 0,
  status          "ModelStatus" NOT NULL DEFAULT 'Draft',
  availability    "Availability" NOT NULL DEFAULT 'Public',
  "nsfwLevel"     integer NOT NULL DEFAULT 0,
  mode            "ModelModifier",
  poi             boolean NOT NULL DEFAULT false,
  minor           boolean NOT NULL DEFAULT false,
  "hotScore"      integer,
  PRIMARY KEY ("modelId", "baseModel")
);

-- type: the tag-ids miss lookup's tag records (the app's default).
CREATE TABLE "Tag" (
  id   integer PRIMARY KEY,
  name citext NOT NULL UNIQUE,
  type "TagType" NOT NULL DEFAULT 'UserGenerated'
);

-- tag.getVotableTags' image-tags lookup (internal/votabletags). A view in the app (over
-- TagsOnImageDetails, TagsOnImageVote and Tag); a table here with the view's column types: score
-- numeric, the vote counts bigint, lastUpvote the votes' timestamp(3).
CREATE TABLE "ImageTag" (
  "imageId"      integer NOT NULL,
  "tagId"        integer NOT NULL,
  "tagName"      citext NOT NULL,
  "tagType"      "TagType" NOT NULL,
  score          numeric NOT NULL,
  "upVotes"      bigint NOT NULL,
  "downVotes"    bigint NOT NULL,
  "tagNsfwLevel" integer NOT NULL,
  automated      boolean NOT NULL,
  "needsReview"  boolean NOT NULL,
  concrete       boolean NOT NULL,
  "lastUpvote"   timestamp(3),
  source         "TagSource" NOT NULL,
  PRIMARY KEY ("imageId", "tagId")
);

-- tag.getVotableTags' viewer votes (internal/votabletags).
CREATE TABLE "TagsOnImageVote" (
  "imageId" integer NOT NULL,
  "tagId"   integer NOT NULL,
  "userId"  integer NOT NULL,
  vote      integer NOT NULL,
  PRIMARY KEY ("tagId", "imageId", "userId")
);

CREATE TABLE "TagsOnModels" (
  "modelId" integer NOT NULL,
  "tagId"   integer NOT NULL,
  PRIMARY KEY ("modelId", "tagId")
);

CREATE TABLE "PaidAccess" (
  "entityType"    "PaidAccessEntityType" NOT NULL,
  "entityId"      integer NOT NULL,
  "ownerId"       integer NOT NULL,
  "endsAt"        timestamp(3),
  "timeframeDays" integer,
  terms           jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY ("entityType", "entityId")
);

CREATE TABLE "ModelFile" (
  id               integer PRIMARY KEY,
  type             text NOT NULL DEFAULT 'Model',
  "modelVersionId" integer NOT NULL,
  metadata         jsonb
);

CREATE TABLE "ModelVersionSale" (
  id               integer PRIMARY KEY,
  "userId"         integer NOT NULL,
  "discountType"   "SaleDiscountType" NOT NULL DEFAULT 'Percent',
  "discountAmount" integer NOT NULL DEFAULT 10,
  "startsAt"       timestamp(3) NOT NULL,
  "endsAt"         timestamp(3) NOT NULL,
  "canceledAt"     timestamp(3)
);

CREATE TABLE "ModelVersionSaleItem" (
  "saleId"         integer NOT NULL,
  "modelVersionId" integer NOT NULL,
  PRIMARY KEY ("saleId", "modelVersionId")
);

-- model.getAll's collection filter: the permission read (internal/modelfeed/collection.go) and the
-- CollectionItem semi-join of the page query. CollectionContributor is also image.getInfinite's
-- pending view of a signed-in viewer (pendingViewerSQL, internal/feed/query.go).
CREATE TYPE "CollectionReadConfiguration" AS ENUM ('Private', 'Public', 'Unlisted');
CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');

CREATE TABLE "Collection" (
  id       integer PRIMARY KEY,
  "userId" integer NOT NULL,
  read     "CollectionReadConfiguration" NOT NULL DEFAULT 'Private'
);

CREATE TABLE "CollectionItem" (
  id             integer PRIMARY KEY,
  "collectionId" integer NOT NULL,
  "modelId"      integer,
  -- image.getInfinite's collection page (the `ct` CTE, collectionCTE in internal/feed/query.go).
  "imageId"      integer,
  note           text,
  "addedById"    integer,
  status         "CollectionItemStatus" NOT NULL DEFAULT 'ACCEPTED',
  "tagId"        integer,
  -- source: user.checkNotifications' pending review count (internal/checknotifications/sql.go).
  "postId"       integer,
  "articleId"    integer
);

CREATE TABLE "CollectionContributor" (
  "userId"       integer NOT NULL,
  "collectionId" integer NOT NULL,
  permissions    "CollectionContributorPermission"[] NOT NULL,
  PRIMARY KEY ("userId", "collectionId")
);

-- model.getAll's community-cover guard (communityCoverGuard, internal/modelfeed/serve.go): the
-- featured rows getShowcaseCommunityCovers starts from. source is TEXT with a CHECK in the app.
CREATE TABLE "ModelVersionShowcaseItem" (
  "modelVersionId" integer NOT NULL,
  "imageId"        integer NOT NULL,
  source           text NOT NULL,
  removed          boolean NOT NULL DEFAULT false
);

-- image.getInfinite's hubId (GalleryStore.Hub, internal/feed/hub.go): the hub row a viewer may read
-- (its owner's or a Public one; a moderator any) and its enabled sources.
CREATE TYPE "UserHubSourceType" AS ENUM ('User', 'Model', 'ModelVersion', 'Collection', 'Tag');

CREATE TABLE "UserHub" (
  id                    integer PRIMARY KEY,
  "userId"              integer NOT NULL,
  availability          "Availability" NOT NULL DEFAULT 'Private',
  "forcedBrowsingLevel" integer NOT NULL DEFAULT 0
);

CREATE TABLE "UserHubSource" (
  id         integer PRIMARY KEY,
  "hubId"    integer NOT NULL REFERENCES "UserHub" (id) ON DELETE CASCADE,
  type       "UserHubSourceType" NOT NULL,
  "targetId" integer NOT NULL,
  enabled    boolean NOT NULL DEFAULT true,
  exclude    boolean NOT NULL DEFAULT false,
  "groupKey" integer,
  UNIQUE ("hubId", type, "targetId")
);

-- placement.getRemixGalleryCardSummaries (internal/remixgallery). "Placement" is above.
CREATE TYPE "UserEngagementType" AS ENUM ('Follow', 'Hide', 'Block');

CREATE TABLE "PlacementSpace" (
  id           integer PRIMARY KEY,
  surface      text NOT NULL,
  "entityType" text NOT NULL,
  "entityId"   integer NOT NULL,
  mode         text NOT NULL,
  settings     jsonb,
  -- source: placement.getRemixGalleryVisibility and placement.getSpace (internal/placement/reads.go).
  price        integer,
  "freeSlots"  integer
);

-- placement.getRemixGalleryVisibility and placement.getSpace: the placement config, and the owner's
-- subscriptions (internal/placement/reads.go).
CREATE TABLE "KeyValue" (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);

CREATE TYPE "PaymentProvider" AS ENUM ('Stripe', 'Paddle', 'Civitai');

CREATE TABLE "Product" (
  id          text PRIMARY KEY,
  active      boolean NOT NULL,
  name        text NOT NULL,
  description text,
  metadata    jsonb NOT NULL,
  provider    "PaymentProvider" NOT NULL DEFAULT 'Stripe'
);

CREATE TABLE "Price" (
  id              text PRIMARY KEY,
  active          boolean NOT NULL,
  currency        text NOT NULL,
  "unitAmount"    integer,
  interval        text,
  "intervalCount" integer
);

CREATE TABLE "CustomerSubscription" (
  id                   text PRIMARY KEY,
  "userId"             integer NOT NULL,
  "buzzType"           text NOT NULL DEFAULT 'yellow',
  metadata             jsonb NOT NULL,
  status               text NOT NULL,
  "priceId"            text NOT NULL,
  "productId"          text NOT NULL,
  "cancelAtPeriodEnd"  boolean NOT NULL,
  "cancelAt"           timestamp(3),
  "canceledAt"         timestamp(3),
  "currentPeriodStart" timestamp(3) NOT NULL,
  "currentPeriodEnd"   timestamp(3) NOT NULL,
  "createdAt"          timestamp(3) NOT NULL,
  "endedAt"            timestamp(3)
);

CREATE TABLE "UserEngagement" (
  "userId"       integer NOT NULL,
  "targetUserId" integer NOT NULL,
  type           "UserEngagementType" NOT NULL,
  "createdAt"    timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY ("userId", "targetUserId")
);

CREATE TABLE "Storyline" (
  id                   integer PRIMARY KEY,
  "userId"             integer NOT NULL,
  title                varchar(255) NOT NULL,
  "maxNsfwLevel"       integer NOT NULL,
  "tosViolation"       boolean NOT NULL DEFAULT false,
  "minorByScan"        boolean NOT NULL DEFAULT false,
  "nsfwLevel"          integer NOT NULL DEFAULT 0,
  "moderatorNsfwLevel" integer,
  "sparkImageId"       integer
);

CREATE TABLE "StorylineChapter" (
  id            integer PRIMARY KEY,
  "storylineId" integer NOT NULL,
  "postId"      integer UNIQUE,
  "userId"      integer NOT NULL,
  depth         integer NOT NULL,
  "removedAt"   timestamp(3)
);

-- source: storyline.getForPosts' participation statement (participatingSQL,
-- internal/storylineposts/storylineposts.go).
CREATE TABLE "StorylineCollaborator" (
  "storylineId" integer NOT NULL,
  "userId"      integer NOT NULL,
  "acceptedAt"  timestamp(3),
  PRIMARY KEY ("storylineId", "userId")
);

-- source: commentv3.getSection's image visibility (assertImageVisibleToViewer's statement,
-- internal/commentv3/visibility.go): the postless image's article and bounty gates, the report-listed
-- rule and the service-deal copies.
CREATE TYPE "ArticleStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'UnpublishedViolation', 'Processing');
CREATE TYPE "ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'Rescan');

CREATE TABLE "Article" (
  id            integer PRIMARY KEY,
  "coverId"     integer UNIQUE,
  "bannerId"    integer UNIQUE,
  "publishedAt" timestamp(3),
  ingestion     "ArticleIngestionStatus" NOT NULL DEFAULT 'Pending',
  "userId"      integer NOT NULL,
  availability  "Availability" NOT NULL DEFAULT 'Public',
  status        "ArticleStatus" NOT NULL DEFAULT 'Draft',
  -- source: user.checkNotifications' pending review count (internal/checknotifications/sql.go).
  "nsfwLevel"   integer NOT NULL DEFAULT 0
);

CREATE TABLE "ImageConnection" (
  "imageId"    integer NOT NULL,
  "entityId"   integer NOT NULL,
  "entityType" text NOT NULL,
  PRIMARY KEY ("imageId", "entityType", "entityId")
);

CREATE TABLE "Bounty" (
  id           integer PRIMARY KEY,
  "userId"     integer,
  availability "Availability" NOT NULL DEFAULT 'Public'
);

CREATE TABLE "BountyEntry" (
  id         integer PRIMARY KEY,
  "userId"   integer,
  "bountyId" integer NOT NULL
);

CREATE TABLE "CsamReport" (
  id       integer PRIMARY KEY,
  "userId" integer,
  images   jsonb NOT NULL DEFAULT '[]'
);

CREATE TABLE "ServiceDealFileEntry" (
  id        integer PRIMARY KEY,
  "imageId" integer,
  "scanKey" text
);

CREATE TABLE "ServiceDealFile" (
  id        integer PRIMARY KEY,
  "imageId" integer,
  "scanKey" text
);

CREATE TABLE "ServiceDealReviewImage" (
  "reviewId" integer NOT NULL,
  "imageId"  integer NOT NULL UNIQUE
);

-- source: modelVersion.donationGoal's lookup (internal/donationgoal: GoalsSQL, TotalsSQL).
CREATE TABLE "DonationGoal" (
  id               integer PRIMARY KEY,
  "userId"         integer NOT NULL,
  title            text NOT NULL,
  description      text,
  "goalAmount"     integer NOT NULL,
  "entityType"     "PaidAccessEntityType",
  "entityId"       integer,
  "modelVersionId" integer,
  "createdAt"      timestamp(3) NOT NULL DEFAULT now(),
  active           boolean NOT NULL DEFAULT true
);

CREATE TABLE "Donation" (
  id                  integer PRIMARY KEY,
  "userId"            integer NOT NULL,
  "donationGoalId"    integer NOT NULL,
  amount              integer NOT NULL,
  "buzzTransactionId" text NOT NULL DEFAULT '',
  notes               text,
  "createdAt"         timestamp(3) NOT NULL DEFAULT now()
);

-- source: user.checkNotifications (internal/checknotifications): the held mystery boxes (HeldCountsSQL,
-- DefinitionsSQL) and the unclaimed prizes (PrizesSQL). The app's other columns are not read.
CREATE TABLE "ItemDefinition" (
  id     integer PRIMARY KEY,
  type   text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  params jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE "Item" (
  id                 bigint PRIMARY KEY,
  "itemDefinitionId" integer NOT NULL,
  "holderType"       text NOT NULL,
  "holderId"         integer NOT NULL
);

CREATE TABLE "Prize" (
  id          integer PRIMARY KEY,
  "userId"    integer NOT NULL,
  "claimedAt" timestamp(3),
  "voidedAt"  timestamp(3)
);

-- source: model.getAssociatedResourcesCardData (internal/modelfeed ReplicaWildcardSets): a Wildcards
-- card's visible System wildcard set. The app's other columns are not read.
CREATE TYPE "WildcardSetKind" AS ENUM ('System', 'User');

CREATE TABLE "WildcardSet" (
  id               integer PRIMARY KEY,
  kind             "WildcardSetKind" NOT NULL,
  "modelVersionId" integer UNIQUE,
  "ownerUserId"    integer,
  nsfw             boolean NOT NULL DEFAULT false,
  usable           boolean NOT NULL DEFAULT false,
  "isInvalidated"  boolean NOT NULL DEFAULT false
);

-- user.getCreator's fill (internal/usercreator/fill.go: getUserCreatorRow and getUserStatRow). In the
-- app "UserStat" is a VIEW of per-user sums (bigint, and numeric where it sums bigints); this table
-- keeps one column of each so the port's parseFloat reads are exercised on both types.
CREATE TYPE "LinkType" AS ENUM ('Sponsorship', 'Social', 'Other');

CREATE TABLE "UserLink" (
  id       serial PRIMARY KEY,
  "userId" integer NOT NULL,
  url      text NOT NULL,
  type     "LinkType" NOT NULL
);

CREATE TABLE "UserRank" (
  "userId"              integer PRIMARY KEY,
  "leaderboardRank"     integer,
  "leaderboardId"       text,
  "leaderboardTitle"    text,
  "leaderboardCosmetic" text
);

CREATE TABLE "UserStat" (
  "userId"                 integer PRIMARY KEY,
  "downloadCountAllTime"   numeric,
  "thumbsUpCountAllTime"   bigint,
  "followerCountAllTime"   bigint,
  "reactionCountAllTime"   bigint,
  "uploadCountAllTime"     bigint,
  "generationCountAllTime" bigint
);

-- bug.getLatest (internal/sitechrome LatestBugSQL): the columns its statement reads.
CREATE TYPE "DomainColor" AS ENUM ('red', 'green', 'blue', 'all');
CREATE TABLE "Bug" (
  id            integer PRIMARY KEY,
  "resolvedAt"  timestamp(3),
  "publishedAt" timestamp(3),
  "updatedAt"   timestamp(3) NOT NULL,
  disabled      boolean NOT NULL DEFAULT false,
  domain        "DomainColor"[] NOT NULL DEFAULT ARRAY['all']::"DomainColor"[]
);

-- chat.getUnreadCount (internal/sitechrome ChatInboxUnreadSQL, ChatRequestUnreadSQL): the columns its two
-- statements read, with the production enum types ("User"."bannedAt" and "UserEngagement" are above).
CREATE TYPE "ChatMemberStatus" AS ENUM ('Invited', 'Joined', 'Ignored', 'Left', 'Kicked');
CREATE TYPE "ChatNotifyLevel" AS ENUM ('All', 'Mentions', 'None');
CREATE TABLE "ChatMember" (
  id                    integer PRIMARY KEY,
  "userId"              integer NOT NULL,
  "chatId"              integer NOT NULL,
  status                "ChatMemberStatus" NOT NULL,
  "lastViewedMessageId" integer,
  "filteredAt"          timestamp(3),
  "notifyLevel"         "ChatNotifyLevel" NOT NULL DEFAULT 'All',
  "clearedAt"           timestamp(3)
);
CREATE TABLE "ChatMessage" (
  id          integer PRIMARY KEY,
  "createdAt" timestamp(3) NOT NULL DEFAULT now(),
  "userId"    integer NOT NULL,
  "chatId"    integer NOT NULL,
  "deletedAt" timestamp(3)
);
CREATE TABLE "Report" (
  id               integer PRIMARY KEY,
  "userId"         integer NOT NULL,
  "alsoReportedBy" integer[] NOT NULL DEFAULT '{}'
);
CREATE TABLE "ChatReport" (
  "chatId"   integer NOT NULL,
  "reportId" integer NOT NULL UNIQUE,
  PRIMARY KEY ("reportId", "chatId")
);

-- announcement.getDismissedAnnouncements (internal/sitechrome DismissedAnnouncementsSQL): the columns
-- its statement reads.
CREATE TABLE "Announcement" (
  id         integer PRIMARY KEY,
  domain     "DomainColor"[] NOT NULL DEFAULT ARRAY['all']::"DomainColor"[],
  "startsAt" timestamp(3),
  "endsAt"   timestamp(3),
  disabled   boolean NOT NULL DEFAULT false
);
CREATE TABLE "AnnouncementDismissal" (
  "announcementId" integer NOT NULL,
  "userId"         integer NOT NULL,
  PRIMARY KEY ("userId", "announcementId")
);

-- entityCollaborator.get (internal/entitycollaborators SQL): the columns its statement reads, with the
-- enum the join's 'Post' literal is bound against.
CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Article', 'Bounty', 'BountyEntry', 'ModelVersion', 'Model', 'Collection', 'Comment', 'CommentV2', 'CommentV3', 'User', 'UserProfile', 'ResourceReview', 'ChatMessage', 'Model3D', 'Storyline');
CREATE TYPE "EntityCollaboratorStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
CREATE TABLE "EntityCollaborator" (
  "entityType" "EntityType" NOT NULL,
  "entityId"   integer NOT NULL,
  "userId"     integer NOT NULL,
  status       "EntityCollaboratorStatus" NOT NULL DEFAULT 'Pending',
  PRIMARY KEY ("entityType", "entityId", "userId")
);

-- announcement.getFollowedAnnouncements (internal/followedannouncements SQL): the author and profile-only
-- columns its statement reads, on the table getDismissedAnnouncements' statement already reads.
ALTER TABLE "Announcement"
  ADD COLUMN "userId"      integer,
  ADD COLUMN "profileOnly" boolean NOT NULL DEFAULT false;

-- image.getContestCollectionDetails (internal/contestdetails SQL): the columns Node's contest-entries
-- statement (contestCollectionItemsStatement) reads, with the enums it reads them through.
CREATE TYPE "CollectionMode" AS ENUM ('Contest', 'Bookmark', 'Folder');
CREATE TYPE "CollectionItemRejectionReason" AS ENUM ('OffTopic', 'WrongFormat', 'Duplicate', 'Quality', 'RulesViolation', 'Other', 'Automated');
ALTER TABLE "Collection"
  ADD COLUMN name     text NOT NULL DEFAULT '',
  ADD COLUMN metadata jsonb,
  ADD COLUMN mode     "CollectionMode";
ALTER TABLE "CollectionItem"
  ADD COLUMN "rejectionReason" "CollectionItemRejectionReason",
  ADD COLUMN "rejectionDetail" text;
CREATE TABLE "CollectionItemScore" (
  "userId"           integer NOT NULL,
  "collectionItemId" integer NOT NULL,
  score              integer NOT NULL,
  PRIMARY KEY ("userId", "collectionItemId")
);
