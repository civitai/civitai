-- Without statistics on this expression the planner guesses that nearly every ModelVersion row is
-- weights-locked, so it hash-joins the locked versions against full scans of Model and ModelFile
-- even with "ModelVersion_weightsLocked_idx". These statistics let it see how few rows match.
-- Apply after 20280107120000_model_version_weights_locked_idx. PostgreSQL 14+ (expression
-- statistics).
CREATE STATISTICS IF NOT EXISTS "ModelVersion_weightsLocked_stat" ON ((flags & 128)) FROM "ModelVersion";
ANALYZE "ModelVersion";
