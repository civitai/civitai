-- Hard deletes for the CDN sync. Apply by hand BEFORE the deploy: it blocks the deploy. Without the
-- table every image hard delete fails site-wide (`deleteImageRows` writes it in the deleting statement).
--
-- One row per hard-deleted image whose stored url the image server serves, so the `cdn-access-sync`
-- job can retract that url's derived public copies once no live row uses it. Kept after the
-- retraction: `retractedAt` says what is still owed, so a revert or a period with the job off loses
-- nothing.
CREATE TABLE IF NOT EXISTS "ImageCdnHardDelete" (
  "imageId"       integer PRIMARY KEY,
  url             text NOT NULL,
  "userId"        integer NOT NULL,
  "deletedAt"     timestamp(3) NOT NULL DEFAULT now(),
  "retractedAt"   timestamp(3),
  "nextAttemptAt" timestamp(3) NOT NULL DEFAULT now(),
  attempts        integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS "ImageCdnHardDelete_url_idx" ON "ImageCdnHardDelete" (url);
-- The job's read: only rows still owed a retraction.
CREATE INDEX IF NOT EXISTS "ImageCdnHardDelete_due_idx" ON "ImageCdnHardDelete" ("nextAttemptAt")
  WHERE "retractedAt" IS NULL;
