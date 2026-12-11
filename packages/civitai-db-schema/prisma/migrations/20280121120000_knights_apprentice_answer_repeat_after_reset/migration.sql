-- An Acolyte may answer a practice item again after a career reset, once per career. The three unique keys from
-- 20261210120000_knights_v2_tables made an answer once per player for good; they become plain indexes for the same
-- lookups. One answer per item per career is kept by Knights itself: answers are taken under the player row lock and
-- only for the item the player is currently dealt.
--
-- MANUAL APPLY, per environment. CONCURRENTLY cannot run inside a transaction, so run each statement on its own, in
-- order: every plain index is built before its unique key is dropped. None blocks writes to "KnightsApprenticeAnswer".
-- IF NOT EXISTS also skips an INVALID index left by an interrupted build; after the CREATEs, check pg_index.indisvalid
-- for the three new indexes, and if one is false, DROP INDEX CONCURRENTLY it and re-run its CREATE.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "KnightsApprenticeAnswer_player_reference_idx"
  ON "KnightsApprenticeAnswer" ("playerId", "referenceId") WHERE "referenceId" IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "KnightsApprenticeAnswer_player_yesno_idx"
  ON "KnightsApprenticeAnswer" ("playerId", "yesNoReferenceId") WHERE "yesNoReferenceId" IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "KnightsApprenticeAnswer_player_image_question_idx"
  ON "KnightsApprenticeAnswer" ("playerId", "imageId", "questionKey") WHERE "imageId" IS NOT NULL;

DROP INDEX CONCURRENTLY IF EXISTS "KnightsApprenticeAnswer_player_reference_key";
DROP INDEX CONCURRENTLY IF EXISTS "KnightsApprenticeAnswer_player_yesno_key";
DROP INDEX CONCURRENTLY IF EXISTS "KnightsApprenticeAnswer_player_image_question_key";
