-- Article.coverId: restore the foreign key to "Image", ON DELETE SET NULL as the schema declares.
--
-- 20250614053144_remove_article_cover_id_fkey dropped the original ON DELETE NO ACTION key, which
-- refused to delete an image that was an article's cover. The same commit changed the schema to
-- onDelete: SetNull but never added that key, so since then a deleted cover has left a dangling
-- coverId. This adds the SET NULL key and clears the dangling ids.
--
-- MANUAL APPLY, per writable environment. Order matters:
--   1. The key is added NOT VALID first. From then on, a deleted image sets coverId to NULL, so no
--      new dangling id can appear while the clean-up runs. NOT VALID skips the scan of existing
--      rows, so "Article" and "Image" are locked only briefly.
--   2. The existing dangling ids are cleared.
--   3. VALIDATE scans "Article" holding only SHARE UPDATE EXCLUSIVE, so reads and writes continue.
-- The lock timeout makes a busy table fail fast. Every statement is safe to re-run.
SET lock_timeout = '3s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Article_coverId_fkey') THEN
    ALTER TABLE "Article" ADD CONSTRAINT "Article_coverId_fkey"
      FOREIGN KEY ("coverId") REFERENCES "Image"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;

UPDATE "Article" a
SET "coverId" = NULL
WHERE a."coverId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "Image" i WHERE i.id = a."coverId");

ALTER TABLE "Article" VALIDATE CONSTRAINT "Article_coverId_fkey";
