-- V3 shadow predictions — ClickHouse DDL. Apply MANUALLY (we do not auto-run DDL; same policy as the Postgres
-- migrations), before any V3 producer's brake is enabled.
--
-- One row per prediction a V3 shadow producer records (src/server/services/v3-shadow/producer.ts), written only
-- after its label_store row. The moderator Lab reads it; nothing user-facing does.
--
-- No userId or ownerHash, by design: rows are deleted by sourceRef (a run's undo, scripts/v3-shadow-undo.ts) and by
-- (subjectType, subjectId) (the label store sweep in src/server/jobs/appeal-decision-records.ts, for subjects that
-- fail the allow-list later, are erased with their owner, or whose label_store rows expired). Deletes are
-- asynchronous mutations; read with FINAL (or argMax) when counting.

CREATE TABLE IF NOT EXISTS default.v3ShadowPredictions
(
  sourceRef String,                    -- '<head>@<sha>/<surface>'
  subjectType LowCardinality(String),  -- 'image', 'training_entry', '<domain>_text'
  subjectId String,
  question LowCardinality(String),     -- 'v3.<surface>.<head>'
  surface LowCardinality(String),
  value String,                        -- the predicted class
  confidence Float32,                  -- its probability
  scores Map(String, Float32),         -- every class's probability
  v1Value String,                      -- V1's answer in the head's class names, '' when it has none
  workflowId String,
  createdAt DateTime64(3, 'UTC'),
  INDEX sourceRef_idx sourceRef TYPE set(100) GRANULARITY 4
)
ENGINE = ReplacingMergeTree(createdAt)
PARTITION BY toYYYYMM(createdAt)
-- Subject first: the nightly sweep deletes by (subjectType, subjectId), and the key lets those deletes skip granules
-- that hold none of the page's subjects. A run's undo, deleting by sourceRef, is rare and reads the skip index.
ORDER BY (subjectType, subjectId, sourceRef, question)
TTL toDateTime(createdAt) + INTERVAL 180 DAY;

-- Rows of one run still present (the undo's read-back polls this until 0):
--
--   SELECT count() FROM v3ShadowPredictions FINAL WHERE sourceRef = {sourceRef:String};
