-- Written by apps/feed-go/testdata/golden/gen-comment-section.mjs; do not edit.

CREATE TABLE "User"(id serial PRIMARY KEY);
CREATE TABLE "Report"(id serial PRIMARY KEY);
CREATE TYPE "ReviewReactions" AS ENUM ('Like','Dislike','Laugh','Cry','Heart');
CREATE TABLE "Model"(id serial PRIMARY KEY);
CREATE TABLE "Image"(id serial PRIMARY KEY);
CREATE TABLE "Post"(id serial PRIMARY KEY);
CREATE TABLE "Article"(id serial PRIMARY KEY);
CREATE TABLE "ResourceReview"(id serial PRIMARY KEY);
CREATE TABLE "Bounty"(id serial PRIMARY KEY);
CREATE TABLE "BountyEntry"(id serial PRIMARY KEY);
CREATE TABLE "Challenge"(id serial PRIMARY KEY);
CREATE TABLE "Model3D"(id serial PRIMARY KEY);
CREATE TABLE "Model3DReview"(id serial PRIMARY KEY);
CREATE TABLE "Crucible"(id serial PRIMARY KEY);
CREATE TABLE "ComicChapter"(id serial UNIQUE NOT NULL, "projectId" int NOT NULL, position int NOT NULL, PRIMARY KEY ("projectId", position));
CREATE TABLE app_listings(id text PRIMARY KEY, serial_id serial UNIQUE);
CREATE TABLE "KeyValue"(key text PRIMARY KEY, value jsonb NOT NULL);

CREATE TABLE "Comment"(
  id serial PRIMARY KEY, content text NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT now(), "updatedAt" timestamp(3) NOT NULL DEFAULT now(),
  nsfw boolean DEFAULT false, "tosViolation" boolean NOT NULL DEFAULT false,
  "parentId" int REFERENCES "Comment"(id) ON DELETE CASCADE,
  "userId" int NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
  "modelId" int NOT NULL REFERENCES "Model"(id) ON DELETE CASCADE,
  locked boolean DEFAULT false, hidden boolean DEFAULT false, "pinnedAt" timestamp(3),
  "removedByAuthor" boolean NOT NULL DEFAULT false);

CREATE TABLE "Thread"(
  id serial PRIMARY KEY, locked boolean NOT NULL DEFAULT false,
  "parentThreadId" int REFERENCES "Thread"(id) ON DELETE CASCADE,
  "rootThreadId" int REFERENCES "Thread"(id) ON DELETE CASCADE,
  "questionId" int UNIQUE, "answerId" int UNIQUE,
  "imageId" int UNIQUE REFERENCES "Image"(id) ON DELETE CASCADE,
  "postId" int UNIQUE REFERENCES "Post"(id) ON DELETE CASCADE,
  "reviewId" int UNIQUE REFERENCES "ResourceReview"(id) ON DELETE CASCADE,
  "commentId" int UNIQUE,
  "modelId" int UNIQUE REFERENCES "Model"(id) ON DELETE CASCADE,
  "articleId" int UNIQUE REFERENCES "Article"(id) ON DELETE CASCADE,
  "bountyId" int UNIQUE REFERENCES "Bounty"(id) ON DELETE CASCADE,
  "bountyEntryId" int UNIQUE REFERENCES "BountyEntry"(id) ON DELETE CASCADE,
  "clubPostId" int UNIQUE,
  "comicProjectId" int, "comicChapterPosition" int,
  "challengeId" int UNIQUE REFERENCES "Challenge"(id) ON DELETE CASCADE,
  "model3dId" int UNIQUE REFERENCES "Model3D"(id) ON DELETE CASCADE,
  "model3dReviewId" int UNIQUE REFERENCES "Model3DReview"(id) ON DELETE CASCADE,
  "appListingId" int UNIQUE REFERENCES app_listings(serial_id) ON DELETE CASCADE,
  "crucibleId" int UNIQUE REFERENCES "Crucible"(id) ON DELETE CASCADE,
  metadata jsonb NOT NULL DEFAULT '{}', "commentCount" int NOT NULL DEFAULT 0,
  UNIQUE ("comicProjectId", "comicChapterPosition"),
  FOREIGN KEY ("comicProjectId", "comicChapterPosition") REFERENCES "ComicChapter"("projectId", position) ON DELETE CASCADE ON UPDATE CASCADE);

CREATE TABLE "CommentV2"(
  id serial PRIMARY KEY, content text NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT now(), "updatedAt" timestamp(3) NOT NULL DEFAULT now(),
  nsfw boolean DEFAULT false, "tosViolation" boolean NOT NULL DEFAULT false,
  "userId" int NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
  "threadId" int NOT NULL REFERENCES "Thread"(id) ON DELETE CASCADE,
  metadata jsonb, hidden boolean DEFAULT false, "pinnedAt" timestamp(3), "reactionCount" int NOT NULL DEFAULT 0);
ALTER TABLE "Thread" ADD FOREIGN KEY ("commentId") REFERENCES "CommentV2"(id) ON DELETE SET NULL;

CREATE TABLE "CommentReaction"(id serial PRIMARY KEY, "commentId" int NOT NULL REFERENCES "Comment"(id) ON DELETE CASCADE,
  "userId" int NOT NULL REFERENCES "User"(id) ON DELETE CASCADE, reaction "ReviewReactions" NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT now(), "updatedAt" timestamp(3) NOT NULL DEFAULT now(), UNIQUE ("commentId","userId",reaction));
CREATE TABLE "CommentV2Reaction"(id serial PRIMARY KEY, "commentId" int NOT NULL REFERENCES "CommentV2"(id) ON DELETE CASCADE,
  "userId" int NOT NULL REFERENCES "User"(id) ON DELETE CASCADE, reaction "ReviewReactions" NOT NULL,
  "createdAt" timestamp(3) NOT NULL DEFAULT now(), "updatedAt" timestamp(3) NOT NULL DEFAULT now(), UNIQUE ("commentId","userId",reaction));
CREATE TABLE "CommentReport"("commentId" int NOT NULL REFERENCES "Comment"(id) ON DELETE CASCADE,
  "reportId" int NOT NULL UNIQUE REFERENCES "Report"(id) ON DELETE CASCADE, PRIMARY KEY ("reportId","commentId"));
CREATE TABLE "CommentV2Report"("commentV2Id" int NOT NULL REFERENCES "CommentV2"(id) ON DELETE CASCADE,
  "reportId" int NOT NULL UNIQUE REFERENCES "Report"(id) ON DELETE CASCADE, PRIMARY KEY ("reportId","commentV2Id"));
CREATE TABLE "ThreadMute"("userId" int NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
  "threadId" int NOT NULL REFERENCES "Thread"(id) ON DELETE CASCADE, "mutedAt" timestamp(3) NOT NULL DEFAULT now(), PRIMARY KEY ("userId","threadId"));

CREATE FUNCTION update_thread_comment_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN UPDATE "Thread" SET "commentCount" = "commentCount" + 1 WHERE id = NEW."threadId";
  ELSIF TG_OP = 'DELETE' THEN UPDATE "Thread" SET "commentCount" = "commentCount" - 1 WHERE id = OLD."threadId"; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER comment_count_update AFTER INSERT OR DELETE ON "CommentV2" FOR EACH ROW EXECUTE FUNCTION update_thread_comment_count();

INSERT INTO "User" SELECT generate_series(1, 10);
INSERT INTO "Model" SELECT generate_series(1, 5);
INSERT INTO "Image" SELECT generate_series(10, 20);
INSERT INTO "Article" SELECT generate_series(1, 3);
INSERT INTO "ComicChapter"(id, "projectId", position) VALUES (77, 5, 2);
INSERT INTO app_listings(id, serial_id) VALUES ('01ULID', 9);
INSERT INTO "Report" SELECT generate_series(1, 20);

-- CommentV3 tables. Design: docs/comments-consolidation.md, "Target data model" and "Entity deletion".
--
-- Apply: `psql -v ON_ERROR_STOP=1 -f migration.sql`. ltree is a trusted extension, so the
-- application role can create it.

BEGIN;

-- The entity FKs take SHARE ROW EXCLUSIVE on 15 hot tables and hold it to COMMIT. Fail fast behind
-- a long writer rather than queue every write to those tables; nothing persists on rollback.
SET LOCAL lock_timeout = '3s';

CREATE EXTENSION IF NOT EXISTS ltree;

CREATE TYPE "CommentEntityType" AS ENUM (
  'model', 'image', 'post', 'article', 'review', 'bounty', 'bountyEntry',
  'comicChapter', 'challenge', 'model3d', 'model3dReview', 'appListing', 'crucible'
);

-- One id space across Comment, CommentV2 and CommentV3, so a row mirrored during dual-write keeps its id.
-- Seeded and made the old tables' default at the end of this transaction, under their lock.
CREATE SEQUENCE comment_shared_id_seq AS integer;

-- Partitioned by entity type so each partition can carry a real FK to its entity table. No DEFAULT
-- partition on purpose: an enum value without a partition must fail on its first insert.
-- entityId leads the key so the entity-side cascade probes the partition index directly.
CREATE TABLE "CommentTopic" (
  "entityType"   "CommentEntityType" NOT NULL,
  "entityId"     integer             NOT NULL,
  "locked"       boolean             NOT NULL DEFAULT false,
  "commentCount" integer             NOT NULL DEFAULT 0,
  PRIMARY KEY ("entityId", "entityType")
) PARTITION BY LIST ("entityType");

-- Loops over the enum so a value with no mapping fails here rather than on the first comment.
-- ComicChapter's PK is composite, so its unique SERIAL id is the target; app_listings.id is a
-- text ULID, so the integer surrogate serial_id is (Thread.appListingId already holds it).
DO $$
DECLARE
  t            text;
  entity_table text;
  entity_col   text;
BEGIN
  FOREACH t IN ARRAY enum_range(NULL::"CommentEntityType")::text[] LOOP
    SELECT v.tbl, v.col INTO entity_table, entity_col FROM (VALUES
      ('model',         'Model',          'id'),
      ('image',         'Image',          'id'),
      ('post',          'Post',           'id'),
      ('article',       'Article',        'id'),
      ('review',        'ResourceReview', 'id'),
      ('bounty',        'Bounty',         'id'),
      ('bountyEntry',   'BountyEntry',    'id'),
      ('comicChapter',  'ComicChapter',   'id'),
      ('challenge',     'Challenge',      'id'),
      ('model3d',       'Model3D',        'id'),
      ('model3dReview', 'Model3DReview',  'id'),
      ('appListing',    'app_listings',   'serial_id'),
      ('crucible',      'Crucible',       'id')
    ) AS v(type, tbl, col) WHERE v.type = t;
    IF entity_table IS NULL THEN
      RAISE EXCEPTION 'CommentEntityType value % has no entity table mapped', t;
    END IF;
    EXECUTE format('CREATE TABLE %I PARTITION OF "CommentTopic" FOR VALUES IN (%L)',
                   'CommentTopic_' || t, t);
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("entityId") REFERENCES %I (%I) ON DELETE CASCADE',
                   'CommentTopic_' || t, 'CommentTopic_' || t || '_entityId_fkey', entity_table, entity_col);
  END LOOP;
END $$;

CREATE TABLE "CommentV3" (
  "id"            integer             NOT NULL DEFAULT nextval('comment_shared_id_seq'),
  "entityType"    "CommentEntityType" NOT NULL,
  "entityId"      integer             NOT NULL,

  "parentId"      integer,
  "replyToId"     integer,

  -- Set by commentv3_set_path. NOT NULL is explicit on the generated columns because Postgres does not infer it.
  "path"          ltree               NOT NULL,
  "rootId"        integer             GENERATED ALWAYS AS ((subltree(path, 0, 1)::text)::integer) STORED NOT NULL,
  "depth"         integer             GENERATED ALWAYS AS (nlevel(path) - 1) STORED NOT NULL,

  "userId"        integer             NOT NULL,
  "content"       text                NOT NULL,
  "createdAt"     timestamptz         NOT NULL DEFAULT now(),
  "updatedAt"     timestamptz         NOT NULL DEFAULT now(),
  "deletedAt"     timestamptz,

  "tosViolation"  boolean             NOT NULL DEFAULT false,
  "hidden"        boolean             NOT NULL DEFAULT false,
  "locked"        boolean             NOT NULL DEFAULT false,
  "pinnedAt"      timestamptz,

  "reactionCount" integer             NOT NULL DEFAULT 0,
  "legacyV1Id"    integer,

  CONSTRAINT "CommentV3_pkey" PRIMARY KEY ("id"),
  -- ON UPDATE CASCADE on every FK that mirrors a Prisma relation: Prisma's implicit onUpdate, which
  -- the schema-drift gate compares.
  CONSTRAINT "CommentV3_entityId_entityType_fkey"
    FOREIGN KEY ("entityId", "entityType") REFERENCES "CommentTopic" ("entityId", "entityType") ON DELETE CASCADE ON UPDATE CASCADE,
  -- RESTRICT: a childless delete that loses a race against a new reply fails instead of orphaning it
  CONSTRAINT "CommentV3_parentId_fkey"  FOREIGN KEY ("parentId")  REFERENCES "CommentV3" ("id") ON DELETE RESTRICT  ON UPDATE CASCADE,
  CONSTRAINT "CommentV3_replyToId_fkey" FOREIGN KEY ("replyToId") REFERENCES "CommentV3" ("id") ON DELETE SET NULL  ON UPDATE CASCADE,
  CONSTRAINT "CommentV3_userId_fkey"    FOREIGN KEY ("userId")    REFERENCES "User" ("id")      ON DELETE CASCADE   ON UPDATE CASCADE,

  CONSTRAINT commentv3_depth_cap             CHECK (nlevel(path) <= 21),
  CONSTRAINT commentv3_reply_to_needs_parent CHECK ("replyToId" IS NULL OR "parentId" IS NOT NULL),
  CONSTRAINT commentv3_reaction_count_nonneg CHECK ("reactionCount" >= 0)
);

CREATE FUNCTION commentv3_set_path() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."parentId" IS NULL THEN
    NEW.path := NEW.id::text::ltree;
  ELSE
    SELECT p.path || NEW.id::text INTO NEW.path FROM "CommentV3" p WHERE p.id = NEW."parentId";
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER commentv3_set_path
  BEFORE INSERT ON "CommentV3" FOR EACH ROW EXECUTE FUNCTION commentv3_set_path();

-- Counts every row, hidden and tombstoned included, matching update_thread_comment_count.
CREATE FUNCTION commentv3_topic_comment_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE "CommentTopic" SET "commentCount" = "commentCount" + 1
     WHERE "entityId" = NEW."entityId" AND "entityType" = NEW."entityType";
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE "CommentTopic" SET "commentCount" = GREATEST("commentCount" - 1, 0)
     WHERE "entityId" = OLD."entityId" AND "entityType" = OLD."entityType";
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER commentv3_topic_comment_count
  AFTER INSERT OR DELETE ON "CommentV3" FOR EACH ROW EXECUTE FUNCTION commentv3_topic_comment_count();

-- Oldest scans commentv3_top_newest backward. Not filtered on hidden, so the same index serves the
-- moderator hidden-comments view. Newest leads on createdAt because the v1 backfill assigns new ids,
-- so id order stops being creation order.
CREATE INDEX commentv3_top_newest    ON "CommentV3" ("entityType", "entityId", "createdAt" DESC, "id" DESC)     WHERE "parentId" IS NULL;
CREATE INDEX commentv3_top_reactions ON "CommentV3" ("entityType", "entityId", "reactionCount" DESC, "id" DESC) WHERE "parentId" IS NULL;
CREATE INDEX commentv3_top_pinned    ON "CommentV3" ("entityType", "entityId", "pinnedAt" DESC)                 WHERE "pinnedAt" IS NOT NULL;
CREATE INDEX commentv3_entity        ON "CommentV3" ("entityType", "entityId");
CREATE INDEX commentv3_replies_newest    ON "CommentV3" ("parentId", "hidden", "createdAt", "id");
CREATE INDEX commentv3_replies_reactions ON "CommentV3" ("parentId", "hidden", "reactionCount" DESC, "id" DESC);
CREATE INDEX commentv3_root_depth ON "CommentV3" ("rootId", "depth");
CREATE INDEX commentv3_path_gist  ON "CommentV3" USING gist ("path");
CREATE INDEX commentv3_user       ON "CommentV3" ("userId", "id" DESC);
CREATE UNIQUE INDEX commentv3_legacy_v1 ON "CommentV3" ("legacyV1Id") WHERE "legacyV1Id" IS NOT NULL;
-- The replyToId SET NULL action runs an UPDATE per deleted row; without this it is a table scan each
CREATE INDEX commentv3_reply_to ON "CommentV3" ("replyToId") WHERE "replyToId" IS NOT NULL;

CREATE TABLE "CommentV3Reaction" (
  "id"        serial            NOT NULL,
  "commentId" integer           NOT NULL,
  "userId"    integer           NOT NULL,
  "reaction"  "ReviewReactions" NOT NULL,
  "createdAt" timestamptz       NOT NULL DEFAULT now(),
  "updatedAt" timestamptz       NOT NULL DEFAULT now(),
  CONSTRAINT "CommentV3Reaction_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CommentV3Reaction_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "CommentV3" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CommentV3Reaction_userId_fkey"    FOREIGN KEY ("userId")    REFERENCES "User" ("id")      ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CommentV3Reaction_commentId_userId_reaction_key"
  ON "CommentV3Reaction" ("commentId", "userId", "reaction");
CREATE INDEX "CommentV3Reaction_userId_idx" ON "CommentV3Reaction" ("userId");

CREATE FUNCTION commentv3_reaction_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE "CommentV3" SET "reactionCount" = "reactionCount" + 1 WHERE id = NEW."commentId";
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE "CommentV3" SET "reactionCount" = GREATEST("reactionCount" - 1, 0) WHERE id = OLD."commentId";
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER commentv3_reaction_count
  AFTER INSERT OR DELETE ON "CommentV3Reaction" FOR EACH ROW EXECUTE FUNCTION commentv3_reaction_count();

CREATE TABLE "CommentV3Report" (
  "commentId" integer NOT NULL,
  "reportId"  integer NOT NULL,
  CONSTRAINT "CommentV3Report_pkey" PRIMARY KEY ("reportId", "commentId"),
  CONSTRAINT "CommentV3Report_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "CommentV3" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CommentV3Report_reportId_fkey"  FOREIGN KEY ("reportId")  REFERENCES "Report" ("id")    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "CommentV3Report_reportId_key"  ON "CommentV3Report" ("reportId");
CREATE INDEX        "CommentV3Report_commentId_idx" ON "CommentV3Report" ("commentId");

-- Notification mutes. Two tables because a nullable primary-key column is illegal.
CREATE TABLE "CommentMute" (
  "userId"    integer     NOT NULL,
  "commentId" integer     NOT NULL,
  "mutedAt"   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "CommentMute_pkey" PRIMARY KEY ("userId", "commentId"),
  CONSTRAINT "CommentMute_userId_fkey"    FOREIGN KEY ("userId")    REFERENCES "User" ("id")      ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CommentMute_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "CommentV3" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "CommentMute_commentId_idx" ON "CommentMute" ("commentId");

CREATE TABLE "CommentTopicMute" (
  "userId"     integer             NOT NULL,
  "entityType" "CommentEntityType" NOT NULL,
  "entityId"   integer             NOT NULL,
  "mutedAt"    timestamptz         NOT NULL DEFAULT now(),
  CONSTRAINT "CommentTopicMute_pkey" PRIMARY KEY ("userId", "entityType", "entityId"),
  CONSTRAINT "CommentTopicMute_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "CommentTopicMute_entityType_entityId_idx" ON "CommentTopicMute" ("entityType", "entityId");

-- Last, so the ACCESS EXCLUSIVE lock these take on the live comment tables lasts milliseconds, and
-- max(id) is read under it: no insert can take an id from the old sequences after the read.
ALTER TABLE "Comment"   ALTER COLUMN id SET DEFAULT nextval('comment_shared_id_seq');
ALTER TABLE "CommentV2" ALTER COLUMN id SET DEFAULT nextval('comment_shared_id_seq');
-- is_called = false: the next id is max + 1, and 1 on an empty database (setval rejects 0).
SELECT setval(
  'comment_shared_id_seq',
  GREATEST((SELECT max(id) FROM "Comment"), (SELECT max(id) FROM "CommentV2"), 0) + 1,
  false
);

COMMIT;

-- A comment's server-built extras: a song's timed comment holds { "timestampSec": n }.
ALTER TABLE "CommentV3" ADD COLUMN "metadata" JSONB;


ALTER TABLE "User" ADD COLUMN username text, ADD COLUMN "deletedAt" timestamp(3), ADD COLUMN image text,
  ADD COLUMN "profilePictureId" int, ADD COLUMN muted boolean NOT NULL DEFAULT false;
ALTER TABLE "Image" ADD COLUMN url text, ADD COLUMN "needsReview" text, ADD COLUMN ingestion text,
  ADD COLUMN "nsfwLevel" int, ADD COLUMN "blockedFor" text, ADD COLUMN "userId" int;
UPDATE "User" SET username = 'u' || id;
UPDATE "User" SET image = 'https://img.example.test/avatar-2.jpeg' WHERE id = 2;
-- User 3's image names their own upload held for review: read as null. User 7's is not held.
INSERT INTO "Image"(id, url, "needsReview", "userId") VALUES (30, '00000000-0000-4000-8000-000000000003', 'minor', 3);
INSERT INTO "Image"(id, url, "userId") VALUES (31, '00000000-0000-4000-8000-000000000007', 7);
UPDATE "User" SET image = 'https://img.example.test/00000000-0000-4000-8000-000000000003/x.jpeg' WHERE id = 3;
UPDATE "User" SET image = '00000000-0000-4000-8000-000000000007' WHERE id = 7;
UPDATE "User" SET username = NULL, "deletedAt" = '2025-02-01 10:20:30.456' WHERE id = 5;

INSERT INTO "Article" VALUES (10);
INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 10);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "replyToId", "userId", content, "createdAt", "pinnedAt", hidden, "tosViolation", "deletedAt") VALUES
  (100, 'article', 10, NULL, NULL, 2, 'big thread', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '1 minutes', NULL, false, false, NULL),
  (200, 'article', 10, NULL, NULL, 3, 'small thread', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '2 minutes', NULL, false, false, NULL),
  (300, 'article', 10, NULL, NULL, 6, 'by an excluded user', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '3 minutes', NULL, false, false, NULL),
  (400, 'article', 10, NULL, NULL, 4, 'removed', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '4 minutes', NULL, false, true, NULL),
  (500, 'article', 10, NULL, NULL, 5, '', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '5 minutes', NULL, false, false, '2025-03-01 00:00:00.456789+00'::timestamptz),
  (600, 'article', 10, NULL, NULL, 7, 'pinned', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '60 minutes', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '61 minutes', false, false, NULL),
  (700, 'article', 10, NULL, NULL, 8, 'hidden', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '7 minutes', NULL, true, false, NULL),
  (800, 'article', 10, NULL, NULL, 9, 'plain', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '8 minutes', NULL, false, false, NULL);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  SELECT 100 + g, 'article', 10, 100, 1 + g % 5, 'reply ' || (100 + g), '2025-01-01 00:00:00.123987+00'::timestamptz + interval '10 minutes' + g * interval '1 minute' FROM generate_series(1, 6) g;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  SELECT 100 + g, 'article', 10, 101, 1 + g % 5, 'reply ' || (100 + g), '2025-01-01 00:00:00.123987+00'::timestamptz + interval '20 minutes' + g * interval '1 minute' FROM generate_series(7, 15) g;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "replyToId", "userId", content, "createdAt") VALUES
  (116, 'article', 10, 101, 107, 2, 'clamped', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '40 minutes'),
  (201, 'article', 10, 200, NULL, 4, 'reply 201', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '41 minutes'),
  (202, 'article', 10, 200, NULL, 6, 'reply by the excluded user', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '42 minutes'),
  (203, 'article', 10, 202, NULL, 4, 'under the excluded reply', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '43 minutes'),
  (501, 'article', 10, 500, NULL, 4, 'under a tombstone', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '44 minutes'),
  (401, 'article', 10, 400, NULL, 2, 'under a ToS removal', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '46 minutes');
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "tosViolation", "deletedAt") VALUES
  (550, 'article', 10, NULL, 5, '', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '6 minutes', false, '2025-03-01 00:00:00.456789+00'::timestamptz),
  (551, 'article', 10, 550, 4, 'removed under a tombstone', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '47 minutes', true, NULL),
  (560, 'article', 10, NULL, 5, '', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '50 minutes', false, '2025-03-01 00:00:00.456789+00'::timestamptz),
  (552, 'article', 10, 560, 4, 'removed', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '51 minutes', true, NULL),
  (553, 'article', 10, 552, 2, 'under a removal under a tombstone', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '52 minutes', false, NULL),
  (570, 'article', 10, NULL, 5, 'removed, then deleted', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '53 minutes', true, '2025-03-01 00:00:00.456789+00'::timestamptz),
  (571, 'article', 10, 570, 2, 'under it', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '54 minutes', false, NULL),
  (580, 'article', 10, NULL, 6, '', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '55 minutes', false, '2025-03-01 00:00:00.456789+00'::timestamptz),
  (581, 'article', 10, 580, 2, 'under an excluded author', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '56 minutes', false, NULL);
-- 204: hidden, by a muted author, as the scam cleanup leaves it.
UPDATE "User" SET muted = true WHERE id = 10;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", hidden) VALUES
  (204, 'article', 10, 200, 10, 'hidden, by a muted author', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '48 minutes', true);
INSERT INTO "Article" VALUES (11);
INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 11);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  VALUES (900, 'article', 11, NULL, 4, 'on another article', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '45 minutes');
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction)
  SELECT 100, u, 'Like'::"ReviewReactions" FROM generate_series(1, 5) u
  UNION ALL SELECT 100, u, 'Heart'::"ReviewReactions" FROM generate_series(1, 2) u;
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction) VALUES
  (101, 1, 'Laugh'), (200, 3, 'Cry'), (500, 2, 'Like'), (800, 1, 'Dislike');
UPDATE "CommentV3" SET "reactionCount" = 7 WHERE id = 100;
UPDATE "CommentV3" SET "reactionCount" = 3 WHERE id IN (200, 800);
UPDATE "CommentV3" SET "reactionCount" = 1 WHERE id IN (101, 700);
UPDATE "CommentV3" SET locked = true WHERE id = 200;

INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('image', 12);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "pinnedAt", hidden, metadata) VALUES
  (1200, 'image', 12, NULL, 2, '<p>first on the image</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '100 minutes', NULL, false, NULL),
  (1201, 'image', 12, NULL, 3, '<p>at twelve and a half seconds</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '101 minutes', NULL, false, '{"timestampSec": 12.5}'),
  (1202, 'image', 12, NULL, 7, '<p>pinned on the image</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '102 minutes', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '110 minutes', false, NULL),
  (1203, 'image', 12, NULL, 6, '<p>by the excluded user</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '103 minutes', NULL, false, NULL),
  (1204, 'image', 12, NULL, 4, '<p>hidden on the image</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '104 minutes', NULL, true, NULL),
  (1205, 'image', 12, NULL, 8, '<p>at three seconds</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '105 minutes', NULL, false, '{"timestampSec": 3}');
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  SELECT 1205 + g, 'image', 12, NULL, 1 + g % 9, '<p>image comment ' || (1205 + g) || '</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '110 minutes' + g * interval '1 minute' FROM generate_series(1, 10) g;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt") VALUES
  (1220, 'image', 12, 1200, 1, '<p>the viewer''s own reply</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '130 minutes'),
  (1221, 'image', 12, 1220, 4, '<p>depth two</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '131 minutes'),
  (1222, 'image', 12, 1221, 2, '<p>depth three</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '132 minutes'),
  (1223, 'image', 12, 1200, 9, '<p>a second reply</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '133 minutes'),
  (1230, 'image', 12, NULL, 2, '<p>same millisecond, first</p>', '2025-01-01 02:00:00.500100+00'),
  (1231, 'image', 12, NULL, 3, '<p>same millisecond, second</p>', '2025-01-01 02:00:00.500900+00');
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "pinnedAt", "deletedAt") VALUES
  (1240, 'image', 12, NULL, 4, '', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '140 minutes', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '141 minutes', '2025-03-01 00:00:00.456789+00'::timestamptz);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt") VALUES
  (1241, 'image', 12, 1240, 2, '<p>under a deleted pinned comment</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '142 minutes');
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction) VALUES
  (1200, 1, 'Like'), (1201, 1, 'Cry'), (1201, 2, 'Heart'), (1220, 1, 'Laugh'), (1201, 4, 'Heart');
UPDATE "CommentV3" SET "reactionCount" = 1 WHERE id IN (1200, 1220);
UPDATE "CommentV3" SET "reactionCount" = 3 WHERE id = 1201;
UPDATE "CommentV3" SET "reactionCount" = 2 WHERE id IN (1208, 1230, 1231);

INSERT INTO "CommentTopic"("entityType", "entityId", locked) VALUES ('model', 3, true);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", hidden, "tosViolation", locked) VALUES
  (1300, 'model', 3, NULL, 2, '<p>a model comment</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '200 minutes', false, false, false),
  (1301, 'model', 3, NULL, 3, '<p>hidden by the owner</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '201 minutes', true, false, false),
  (1302, 'model', 3, NULL, 4, '<p>hidden and removed</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '202 minutes', true, true, false),
  (1303, 'model', 3, NULL, 9, '<p>locked</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '203 minutes', false, false, true),
  (1304, 'model', 3, NULL, 6, '<p>hidden, by the excluded user</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '204 minutes', true, false, false);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", hidden) VALUES
  (1310, 'model', 3, 1300, 4, '<p>a hidden reply still shows</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '210 minutes', true),
  (1311, 'model', 3, 1301, 2, '<p>under the hidden one</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '211 minutes', false);
-- Post 40 (owned by user 7): a pinned, a hidden (folded in on a post) and a removed comment, one by
-- each excluded kind of user, the owner's own, a reply (no reply levels open on a post), and enough
-- more for a second page. Post 41 holds one comment, post 44's thread is locked.
INSERT INTO "Post" VALUES (40), (41), (44);
INSERT INTO "CommentTopic"("entityType", "entityId", locked) VALUES ('post', 40, false), ('post', 41, false), ('post', 44, true);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "pinnedAt", hidden, "tosViolation") VALUES
  (1400, 'post', 40, NULL, 2, '<p>first on the post</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '400 minutes', NULL, false, false),
  (1401, 'post', 40, NULL, 3, '<p>pinned on the post</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '401 minutes', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '410 minutes', false, false),
  (1402, 'post', 40, NULL, 4, '<p>hidden on the post</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '402 minutes', NULL, true, false),
  (1403, 'post', 40, NULL, 6, '<p>by the hidden user</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '403 minutes', NULL, false, false),
  (1404, 'post', 40, NULL, 8, '<p>by the blocked user</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '404 minutes', NULL, false, false),
  (1405, 'post', 40, NULL, 9, '<p>removed on the post</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '405 minutes', NULL, false, true),
  (1406, 'post', 40, NULL, 7, '<p>by the post owner</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '406 minutes', NULL, false, false);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  SELECT 1406 + g, 'post', 40, NULL, 1 + g % 5, '<p>post comment ' || (1406 + g) || '</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '420 minutes' + g * interval '1 minute' FROM generate_series(1, 12) g;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt") VALUES
  (1430, 'post', 40, 1400, 9, '<p>a reply on the post</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '440 minutes'),
  (1450, 'post', 41, NULL, 2, '<p>on an unpublished post</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '450 minutes'),
  (1460, 'post', 44, NULL, 3, '<p>on a locked post thread</p>', '2025-01-01 00:00:00.123987+00'::timestamptz + interval '460 minutes');
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction) VALUES
  (1400, 1, 'Heart'), (1400, 3, 'Like'), (1406, 2, 'Laugh');
UPDATE "CommentV3" SET "reactionCount" = 2 WHERE id = 1400;
UPDATE "CommentV3" SET "reactionCount" = 1 WHERE id = 1406;
-- Pinned replies: they lead their parent's replies, and a parent's next-page cursor skips them.
UPDATE "CommentV3" SET "pinnedAt" = '2025-01-01 00:00:00.123987+00'::timestamptz + interval '300 minutes' WHERE id IN (105, 1223);
-- Fixed, so the recorded rows do not move from run to run (the column defaults to now()).
UPDATE "CommentV3" SET "updatedAt" = "createdAt" + interval '90.000777 seconds';
