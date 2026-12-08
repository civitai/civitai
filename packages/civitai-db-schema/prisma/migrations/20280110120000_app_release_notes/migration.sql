-- App release notes ("What's new"): one row per App publish request, holding the developer's typed
-- notes and the notes generated from the version's diff. Keyed by the request id, which is either an
-- app_block_publish_requests id (request_kind 'block') or an app_listing_publish_requests id
-- ('listing'), so there is no foreign key.
--
-- NOT AUTO-APPLIED: a human runs this file by hand, dev first, then production. Until it exists every
-- read treats the table as empty, generation stores nothing, and a submit that carries typed notes is
-- refused with a message naming the field (a submit without them is unaffected).
--
-- A new table with no foreign keys: it locks no existing table. Additive and idempotent; safe to re-run.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "app_release_notes" (
    "publish_request_id" TEXT NOT NULL,
    "request_kind" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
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
