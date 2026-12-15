-- A moderator's takedown leaves `metadata.takedown` on the post (takeDownPost in
-- packages/civitai-db-queries/src/post-takedown.db.ts). Several paths can publish a post (the owner's
-- edit, scheduled publishing, a model or version publish sweeping its posts), so the table refuses it
-- while the mark is there: the post stays unpublished with its mark and stamps as they were. Silent
-- rather than an error, so a bulk publish still publishes the other posts. A moderator's own republish
-- sets `civitai.post_takedown_republish` for its transaction and goes through, dropping the mark.
-- Any publish drops `takedownClearedAt`, the note a cleared takedown leaves for its owner's page.
-- Named to run before trg_post_pending_delete_keep_unpublished (same-event triggers fire by name), which
-- would otherwise null the publish first, so this one never fired and a stripped mark was lost.
--
-- Additive and idempotent: no data changes. Hand-applied.
-- Rollback: DROP TRIGGER trg_post_a_takedown_keep_unpublished ON "Post";
--           DROP FUNCTION post_takedown_keep_unpublished();
-- Marks already written then stay as an inert key.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION post_takedown_keep_unpublished() RETURNS trigger AS $$
DECLARE
  stamps text[] := ARRAY['takedown', 'unpublishedAt', 'unpublishedBy', 'unpublishedReason', 'prevPublishedAt'];
BEGIN
  IF OLD."metadata" ? 'takedown'
    AND COALESCE(current_setting('civitai.post_takedown_republish', true), '') <> 'on' THEN
    NEW."publishedAt" := NULL;
    -- OLD's mark and stamps exactly as they were: a publish path may have stripped them.
    NEW."metadata" := (COALESCE(NEW."metadata", '{}'::jsonb) - stamps) || COALESCE(
      (SELECT jsonb_object_agg(key, value) FROM jsonb_each(OLD."metadata") WHERE key = ANY(stamps)),
      '{}'::jsonb
    );
  ELSE
    NEW."metadata" := COALESCE(NEW."metadata", '{}'::jsonb) - 'takedown' - 'takedownClearedAt';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

DROP TRIGGER IF EXISTS trg_post_a_takedown_keep_unpublished ON "Post";
CREATE TRIGGER trg_post_a_takedown_keep_unpublished
  BEFORE UPDATE OF "publishedAt" ON "Post"
  FOR EACH ROW
  WHEN (NEW."publishedAt" IS NOT NULL
    AND COALESCE(OLD."metadata", '{}'::jsonb) ?| ARRAY['takedown', 'takedownClearedAt'])
  EXECUTE FUNCTION post_takedown_keep_unpublished();

COMMIT;
