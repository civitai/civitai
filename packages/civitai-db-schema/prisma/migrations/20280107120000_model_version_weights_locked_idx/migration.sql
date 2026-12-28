-- The weights-lock reads (src/server/services/weights-lock.service.ts) find locked versions by
-- this predicate; without the index each cache miss scans ModelVersion. The query predicate must
-- stay this exact expression, written as a literal, for the planner to use it.
-- CONCURRENTLY: run it on its own, outside a transaction. IF NOT EXISTS skips an INVALID index left
-- by an interrupted build: check pg_index.indisvalid afterwards, and if false drop it CONCURRENTLY
-- and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ModelVersion_weightsLocked_idx"
  ON "ModelVersion" ("modelId")
  WHERE (flags & 128) <> 0;
