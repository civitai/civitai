-- App release notes ("What's new"): one row per App publish request, holding the developer's typed
-- notes and the notes generated from the version's diff. Keyed by the request id, which is either an
-- app_block_publish_requests id (request_kind 'block') or an app_listing_publish_requests id
-- ('listing'), so there is no foreign key.
--
-- NOT AUTO-APPLIED: a human runs this file by hand, dev first, then production, before the
-- `app-release-notes` flag is turned on. Until it exists every read treats the table as empty and
-- nothing refuses: a hosted submit carrying typed notes still succeeds, without them, with a
-- server-side warning and a "release notes were not saved" advisory in its response; an off-site
-- revision still stores its changelog on the request as before; generation, the review-time check
-- and a moderator's notes edit store nothing (an edit answers an error).
--
-- A new table with no foreign keys: it locks no existing table. Additive and idempotent; safe to re-run.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "app_release_notes" (
    "publish_request_id" TEXT NOT NULL,
    "request_kind" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    -- The publish request's submitter, copied from it when the row is written; no foreign key.
    "submitted_by_user_id" INTEGER,
    "developer_notes" TEXT,
    "generated_notes" TEXT,
    "generated_at" TIMESTAMPTZ(6),
    "edited_by_user_id" INTEGER,
    "edited_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_release_notes_pkey" PRIMARY KEY ("publish_request_id"),
    CONSTRAINT "app_release_notes_request_kind_check" CHECK ("request_kind" IN ('block', 'listing')),
    CONSTRAINT "app_release_notes_developer_notes_check"
        CHECK ("developer_notes" IS NULL OR char_length("developer_notes") <= 2000),
    CONSTRAINT "app_release_notes_generated_notes_check"
        CHECK ("generated_notes" IS NULL OR char_length("generated_notes") <= 2000)
);

CREATE INDEX IF NOT EXISTS "app_release_notes_slug_idx" ON "app_release_notes" ("slug");
CREATE INDEX IF NOT EXISTS "app_release_notes_submitted_by_idx"
    ON "app_release_notes" ("submitted_by_user_id");
