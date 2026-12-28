-- An image deleted or blocked outside the article editor, or whose kept delete's hide is lifted or
-- made a real block, queues the articles that show it for a re-rate (`UpdateArticleImages`).
-- Applied by migration 20280109120000_article_rerate_image_triggers.

-- The articles that show the image: content connections, cover and banner, the same set as
-- `fanOutArticleImageUpdates` (src/server/utils/webhook-debounce.ts). A row already queued is
-- re-dated by the clock, so a run that read it before this write leaves it for the next run, and
-- its failed attempts are cleared: a new image event gets a fresh set of retries.
CREATE OR REPLACE FUNCTION queue_articles_for_image(image_id integer)
RETURNS void AS $$
BEGIN
  INSERT INTO "JobQueue" ("entityId", "entityType", "type")
  SELECT a.id, 'Article'::"EntityType", 'UpdateArticleImages'::"JobQueueType"
  FROM (
    SELECT ic."entityId" AS id FROM "ImageConnection" ic
    WHERE ic."imageId" = image_id AND ic."entityType" = 'Article'
    UNION
    SELECT ar.id FROM "Article" ar WHERE ar."coverId" = image_id OR ar."bannerId" = image_id
  ) a
  ON CONFLICT ("entityType", "entityId", "type")
    DO UPDATE SET "createdAt" = clock_timestamp(), "data" = NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

-- BEFORE, because the delete cascades the image's connections and nulls the article's cover and
-- banner: an AFTER trigger finds no article. Returns OLD; a NULL would cancel the delete.
CREATE OR REPLACE FUNCTION queue_articles_for_deleted_image()
RETURNS trigger AS $$
BEGIN
  PERFORM queue_articles_for_image(OLD.id);
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION queue_articles_for_blocked_image()
RETURNS trigger AS $$
BEGIN
  PERFORM queue_articles_for_image(NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

CREATE OR REPLACE TRIGGER trg_image_delete_queue_articles
BEFORE DELETE ON "Image"
FOR EACH ROW
EXECUTE FUNCTION queue_articles_for_deleted_image();

-- Only a move onto Blocked (32): a vote, re-rate or unblock keeps the rating-only path. A kept
-- delete's hide (metadata.keptHide, set in the same write) is skipped; its lift or real block is
-- queued below.
CREATE OR REPLACE TRIGGER trg_image_block_queue_articles
AFTER UPDATE OF "nsfwLevel" ON "Image"
FOR EACH ROW
WHEN (NEW."nsfwLevel" = 32 AND OLD."nsfwLevel" IS DISTINCT FROM 32
  AND NOT (COALESCE(NEW."metadata", '{}'::jsonb) ? 'keptHide'))
EXECUTE FUNCTION queue_articles_for_blocked_image();

-- A kept delete's hide lifted (the image moved off Blocked while it still carried the marker):
-- its articles may have been rated without it, so they are re-rated with it back.
CREATE OR REPLACE TRIGGER trg_image_lift_queue_articles
AFTER UPDATE OF "nsfwLevel" ON "Image"
FOR EACH ROW
WHEN (OLD."nsfwLevel" = 32 AND NEW."nsfwLevel" IS DISTINCT FROM 32
  AND COALESCE(OLD."metadata", '{}'::jsonb) ? 'keptHide')
EXECUTE FUNCTION queue_articles_for_blocked_image();

-- A kept delete's hide made a real block (the marker dropped, the level left at Blocked: a later
-- block or review write, through trg_image_kept_hide_drop_marker): its articles may have been rated
-- without it, so they are re-rated with it as a block. Fires on the columns that drop the marker.
CREATE OR REPLACE TRIGGER trg_image_kept_block_queue_articles
AFTER UPDATE OF ingestion, "nsfwLevel", "blockedFor", "needsReview", "metadata" ON "Image"
FOR EACH ROW
WHEN (NEW."nsfwLevel" = 32 AND COALESCE(OLD."metadata", '{}'::jsonb) ? 'keptHide'
  AND NOT (COALESCE(NEW."metadata", '{}'::jsonb) ? 'keptHide'))
EXECUTE FUNCTION queue_articles_for_blocked_image();
