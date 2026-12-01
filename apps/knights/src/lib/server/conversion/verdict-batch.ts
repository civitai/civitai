import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  VERDICT_LABEL_CAP,
  VERDICT_LABELLER_REF,
  verdictRuleReady,
  writeVerdictBatch,
  type VerdictOutcome,
} from './verdict-labels';

/**
 * `rerun-check` clears the stamps of the items an apply stamped and runs the batch again, rolled back: the store already holds
 * their labels, so it must write none of them.
 */
export type VerdictBatchMode = 'dry-run' | 'apply' | 'rerun-check';

export type VerdictBatchRun = {
  mode: VerdictBatchMode;
  scanned: number;
  counts: Record<VerdictOutcome, number>;
  /** `sourceRef` of the first label this batch wrote, to look up in the store; null if it wrote none. */
  control: string | null;
};

class Rollback extends Error {}

const OUTCOMES: VerdictOutcome[] = [
  'written',
  'excluded',
  'noImage',
  'labelled',
  'gaveUp',
  'failed',
];

/**
 * One hand-run batch outside the tick. `onStamped` gets the ids the batch stamped (every outcome but `failed`) before the
 * transaction commits, so an apply whose ids cannot be kept is not kept either.
 */
export async function runVerdictBatch(
  db: Kysely<DB>,
  {
    mode,
    limit,
    itemIds = [],
    onStamped,
  }: {
    mode: VerdictBatchMode;
    limit: number;
    itemIds?: number[];
    onStamped?: (ids: number[]) => void;
  }
): Promise<VerdictBatchRun> {
  if (!Number.isInteger(limit) || limit < 1 || limit > VERDICT_LABEL_CAP)
    throw new Error(`limit must be a whole number from 1 to ${VERDICT_LABEL_CAP}`);
  if (mode === 'rerun-check' && (itemIds.length === 0 || itemIds.length > limit))
    throw new Error('rerun-check needs the ids an apply stamped, no more than the limit');

  let run: VerdictBatchRun | undefined;
  try {
    await db.transaction().execute(async (trx) => {
      if (!(await verdictRuleReady(trx)))
        throw new Error('the image.rating rule is missing or not as expected; nothing written');
      if (mode === 'rerun-check') {
        const cleared = await sql`UPDATE "KnightsQueueItem" SET "verdictLabelledValue" = NULL
          WHERE "id" IN (${sql.join(itemIds)}) AND "verdictLabelledValue" IS NOT NULL`.execute(trx);
        if (Number(cleared.numAffectedRows) !== itemIds.length)
          throw new Error(
            'rerun-check: not every id is stamped, so these are not what an apply stamped'
          );
      }
      const batch = await writeVerdictBatch(trx, { after: null, limit });
      const counts = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<
        VerdictOutcome,
        number
      >;
      for (const t of batch.taken) counts[t.outcome] += 1;
      run = {
        mode,
        scanned: batch.scanned,
        counts,
        control: batch.taken.find((t) => t.outcome === 'written')?.ref ?? null,
      };
      if (mode === 'rerun-check') {
        const again = new Map(batch.taken.map((t) => [t.itemId, t.outcome]));
        if (itemIds.some((id) => !again.has(id)))
          throw new Error('rerun-check: the batch did not take every id again; raise the limit');
        if (itemIds.some((id) => again.get(id) === 'written'))
          throw new Error('rerun-check: a re-run wrote a label for an item the apply had done');
      }
      if (mode !== 'apply') throw new Rollback();
      onStamped?.(batch.taken.filter((t) => t.outcome !== 'failed').map((t) => t.itemId));
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  if (!run) throw new Error('the batch did not run');
  return run;
}

/**
 * SQL that takes back the verdict labels of the items an apply stamped, run by hand as a role that may delete from the label
 * store. `refresh_consensus` leaves a subject's consensus as it was when no label is left, so such a row is deleted here.
 */
export function undoVerdictBatchSql(itemIds: number[]): string {
  if (!itemIds.length || !itemIds.every((id) => Number.isSafeInteger(id) && id > 0))
    throw new Error('undo needs positive whole item ids');
  return `BEGIN;
CREATE TEMP TABLE undo_item ON COMMIT DROP AS
  SELECT "id", "verdictLabelledValue" AS "value" FROM "KnightsQueueItem"
  WHERE "id" IN (${itemIds.join(',')}) AND "verdictLabelledValue" IS NOT NULL;
CREATE TEMP TABLE undo_label ("subjectId" BIGINT, "question" TEXT, "questionVersion" INTEGER) ON COMMIT DROP;
WITH gone AS (
  DELETE FROM label_store.label l USING undo_item i
  WHERE l."sourceRef" = 'KnightsVerdict:' || i."id" || ':' || i."value" AND l."labellerRef" = '${VERDICT_LABELLER_REF}'
  RETURNING l."subjectId", l."question", l."questionVersion"
)
INSERT INTO undo_label SELECT * FROM gone;
SELECT label_store.refresh_consensus(t."subjectId", t."question", t."questionVersion")
FROM (SELECT DISTINCT * FROM undo_label) t;
CREATE TEMP TABLE undo_consensus ("n" BIGINT) ON COMMIT DROP;
WITH emptied AS (
  DELETE FROM label_store.consensus c USING (SELECT DISTINCT * FROM undo_label) t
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
INSERT INTO undo_consensus SELECT count(*) FROM changed;
UPDATE "KnightsQueueItem" SET "verdictLabelledValue" = NULL WHERE "id" IN (SELECT "id" FROM undo_item);
SELECT (SELECT count(*) FROM undo_item) AS "marksReset", (SELECT count(*) FROM undo_label) AS "labelsDeleted",
  (SELECT "n" FROM undo_consensus) AS "consensusDeleted";
COMMIT;
`;
}
