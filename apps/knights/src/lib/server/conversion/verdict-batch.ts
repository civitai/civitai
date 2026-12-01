import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  VERDICT_LABEL_CAP,
  verdictRuleReady,
  writeVerdictBatch,
  type VerdictOutcome,
} from './verdict-labels';

/**
 * `rerun-check` clears the stamps of the items an apply stamped and runs the batch on exactly those again, rolled back: the
 * store already holds their labels, so it must write none of them.
 */
export type VerdictBatchMode = 'dry-run' | 'apply' | 'rerun-check';

export type VerdictBatchRun = {
  mode: VerdictBatchMode;
  scanned: number;
  counts: Record<VerdictOutcome, number>;
  /** `sourceRef` of the first label this batch wrote; look it up in the store after an `apply`. */
  control: string | null;
};

/**
 * One line of the batch file an apply leaves: an item it stamped, what it did with it, its label's `sourceRef`, and the id
 * of the label it wrote (`written` only), so an undo deletes that row and no later label on the same ref.
 */
export type StampedItem = {
  itemId: number;
  outcome: Exclude<VerdictOutcome, 'failed'>;
  ref: string;
  labelId: string | null;
};

const LINE =
  /^([1-9]\d{0,9})\t(written|excluded|noImage|labelled|gaveUp)\t(KnightsVerdict:\1:[0-9A-Za-z_-]{1,32})\t([1-9]\d{0,18}|-)$/;

export const formatBatchFile = (items: StampedItem[]) =>
  items.map((i) => `${i.itemId}\t${i.outcome}\t${i.ref}\t${i.labelId ?? '-'}\n`).join('');

/** The inverse of `formatBatchFile`; refuses any line it would not write, as the undo inlines what it reads. */
export function parseBatchFile(text: string): StampedItem[] {
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const m = LINE.exec(l);
      if (!m) throw new Error(`not a batch file line: ${l.slice(0, 40)}`);
      return {
        itemId: Number(m[1]),
        outcome: m[2] as StampedItem['outcome'],
        ref: m[3],
        labelId: m[4] === '-' ? null : m[4],
      };
    });
}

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
 * One hand-run batch outside the tick. `onStamped` is called by `apply` only, before the commit; a throw rolls the batch back.
 * `rerun-check` takes the items of `itemIds` and nothing else, so `limit` is their count.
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
    limit?: number;
    itemIds?: number[];
    onStamped?: (items: StampedItem[]) => void;
  }
): Promise<VerdictBatchRun> {
  const take = mode === 'rerun-check' ? itemIds.length : limit;
  if (mode === 'rerun-check' && take === 0)
    throw new Error('rerun-check needs the ids an apply stamped');
  if (take === undefined || !Number.isInteger(take) || take < 1 || take > VERDICT_LABEL_CAP)
    throw new Error(`limit must be a whole number from 1 to ${VERDICT_LABEL_CAP}`);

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
      const batch = await writeVerdictBatch(trx, {
        after: null,
        limit: take,
        only: mode === 'rerun-check' ? itemIds : undefined,
      });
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
          throw new Error('rerun-check: the batch did not take every id again (a recent refusal?)');
        if (itemIds.some((id) => again.get(id) === 'written'))
          throw new Error('rerun-check: a re-run wrote a label for an item the apply had done');
      }
      if (mode !== 'apply') throw new Rollback();
      const stamped: StampedItem[] = batch.taken.flatMap((t) =>
        t.outcome === 'failed'
          ? []
          : [{ itemId: t.itemId, outcome: t.outcome, ref: t.ref, labelId: t.labelId }]
      );
      // A file the re-run check and the undo could not read back is not written, and the batch not kept.
      parseBatchFile(formatBatchFile(stamped));
      onStamped?.(stamped);
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  if (!run) throw new Error('the batch did not run');
  return run;
}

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
