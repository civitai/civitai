-- Retries for CDN edge purges that failed after a retraction, drained by the `cdn-access-sync` job.
-- Apply by hand BEFORE the deploy: without the table, a failed purge is not queued and the drain
-- fails its query every run.
--
-- One row per failed purge, holding exactly the urls that purge was sent. Deleted once they purge,
-- or once the row is past its retry window, so the table only holds what is still owed.
CREATE TABLE IF NOT EXISTS "RetractedEdgePurgeRetry" (
  id              serial PRIMARY KEY,
  "imageKey"      text NOT NULL,
  urls            text[] NOT NULL,
  "by"            text NOT NULL,
  attempts        integer NOT NULL DEFAULT 0,
  "nextAttemptAt" timestamp(3) NOT NULL DEFAULT now(),
  "createdAt"     timestamp(3) NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "RetractedEdgePurgeRetry_nextAttemptAt_idx"
  ON "RetractedEdgePurgeRetry" ("nextAttemptAt");
