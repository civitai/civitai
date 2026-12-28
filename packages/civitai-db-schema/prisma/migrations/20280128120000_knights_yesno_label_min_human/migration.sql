-- Knights yes/no questions: the label store's rule asked for 5 answers while the game settles a question on 4 unanimous
-- Knight answers (STAGE_RULES.Knight.needed), so those questions had no store outcome. New rules are written with 4
-- (YESNO_CONSENSUS_VOTES, apps/knights/src/lib/server/yesno/keys.ts); this lowers the existing ones and recomputes their
-- consensus, and brings the yes/no axis question rows to the same count.
--
-- Apply MANUALLY, per environment, as the owner of the label_store schema. Data only. Re-runnable: a second run finds
-- no rule at 5 and changes nothing. To undo, set the rules back to 5 and recompute the same way.
BEGIN;
SET LOCAL lock_timeout = '3s';

UPDATE "KnightsQuestion"
SET "votesToResolve" = 4
WHERE "key" LIKE 'knights.yesno.%' AND "kind" = 'bool' AND "votesToResolve" = 5;

CREATE TEMP TABLE knights_yesno_lowered ON COMMIT DROP AS
WITH lowered AS (
  UPDATE label_store.rule
  SET "minHuman" = 4
  WHERE "question" LIKE 'knights.yesno.%' AND "minHuman" = 5 AND NOT "requireUnanimous"
  RETURNING "question", "questionVersion"
)
SELECT "question", "questionVersion" FROM lowered;

SELECT count(*) AS rules_lowered FROM knights_yesno_lowered;

SELECT count(*) AS consensus_recomputed
FROM (
  SELECT label_store.refresh_consensus(c."subjectId", c."question", c."questionVersion")
  FROM label_store.consensus c
  JOIN knights_yesno_lowered l USING ("question", "questionVersion")
) recomputed;

COMMIT;
