// Print-only: builds SQL an operator runs by hand under a role that holds the routines, and executes nothing.
// Keep it free of database clients: the label_store routine guard exempts this file for that reason.
import { LINE, type StampedItem } from './verdict-batch';

/**
 * SQL that takes back the labels an apply wrote, by label id (`written` items only: a `labelled` item's label predates the
 * batch), so a later label on the same ref, or a file run twice, deletes nothing. A mark is reset only with its label, and
 * only while it holds the batch's value. `refresh_consensus` leaves a consensus row untouched when no label is left, so
 * those rows are deleted here. One transaction, so one role runs all of it (docs/features/label-store.md).
 */
export function undoVerdictBatchSql(items: StampedItem[]): string {
  const written = items.filter((i) => i.outcome === 'written');
  // Re-checked here, not only in parseBatchFile: these values are written into the SQL.
  const rows = written.map((i) => {
    const m = LINE.exec(`${i.itemId}\t${i.outcome}\t${i.ref}\t${i.labelId ?? '-'}`);
    if (!m || i.labelId === null)
      throw new Error(`undo: not an item the batch wrote: ${String(i.itemId)}`);
    const value = i.ref.slice(i.ref.lastIndexOf(':') + 1);
    return `(${i.itemId}, '${i.ref}', '${value}', ${i.labelId})`;
  });
  if (!rows.length) throw new Error('undo: the batch wrote no label');
  return `-- Turn KNIGHTS_VERDICT_LABELS off first: the marks are reset, so a live tick would write these labels again.
BEGIN;
CREATE TEMP TABLE undo_item ("id" INTEGER, "ref" TEXT, "value" TEXT, "labelId" BIGINT) ON COMMIT DROP;
INSERT INTO undo_item VALUES ${rows.join(', ')};
CREATE TEMP TABLE undo_label ("id" BIGINT, "subjectId" BIGINT, "question" TEXT, "questionVersion" INTEGER) ON COMMIT DROP;
WITH gone AS (
  DELETE FROM label_store.label l USING undo_item i
  WHERE l."id" = i."labelId" AND l."sourceRef" = i."ref"
  RETURNING l."id", l."subjectId", l."question", l."questionVersion"
)
INSERT INTO undo_label SELECT * FROM gone;
INSERT INTO label_store.change ("kind", "subjectId", "question", "questionVersion", "refId")
SELECT 'label', "subjectId", "question", "questionVersion", "id" FROM undo_label;
SELECT label_store.refresh_consensus(t."subjectId", t."question", t."questionVersion")
FROM (SELECT DISTINCT "subjectId", "question", "questionVersion" FROM undo_label) t;
CREATE TEMP TABLE undo_count ("what" TEXT, "n" BIGINT) ON COMMIT DROP;
WITH emptied AS (
  DELETE FROM label_store.consensus c
  USING (SELECT DISTINCT "subjectId", "question", "questionVersion" FROM undo_label) t
  WHERE c."subjectId" = t."subjectId" AND c."question" = t."question" AND c."questionVersion" = t."questionVersion"
    AND NOT EXISTS (
      SELECT 1 FROM label_store.label l
      WHERE l."subjectId" = t."subjectId" AND l."question" = t."question" AND l."questionVersion" = t."questionVersion"
        AND l."labellerKind" IN ('moderator', 'knight')
    )
  RETURNING c."subjectId", c."question", c."questionVersion"
), changed AS (
  INSERT INTO label_store.change ("kind", "subjectId", "question", "questionVersion")
  SELECT 'consensus', * FROM emptied RETURNING 1
)
INSERT INTO undo_count SELECT 'consensus', count(*) FROM changed;
WITH reset AS (
  UPDATE "KnightsQueueItem" q SET "verdictLabelledValue" = NULL
  FROM undo_item i JOIN undo_label ul ON ul."id" = i."labelId"
  WHERE q."id" = i."id" AND q."verdictLabelledValue" = i."value"
  RETURNING 1
)
INSERT INTO undo_count SELECT 'marks', count(*) FROM reset;
SELECT (SELECT "n" FROM undo_count WHERE "what" = 'marks') AS "marksReset",
  (SELECT count(*) FROM undo_label) AS "labelsDeleted",
  (SELECT "n" FROM undo_count WHERE "what" = 'consensus') AS "consensusDeleted";
COMMIT;
`;
}
