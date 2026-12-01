import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { ensureVerdictRule, VERDICT_LABEL_CAP, writeVerdictBatch } from './verdict-labels';

/**
 * - `dry-run`: the batch an apply would write, run and rolled back.
 * - `apply`: one batch, committed.
 * - `rerun-check`: clears the stamps of the items an apply took and runs the batch again, rolled back. The label store
 *   already holds every label they wrote, so this writes none.
 */
export type VerdictBatchMode = 'dry-run' | 'apply' | 'rerun-check';

export type VerdictBatchRun = {
  mode: VerdictBatchMode;
  committed: boolean;
  scanned: number;
  written: number;
  excluded: number;
  failed: number;
  /** The `sourceRef` of the first label the batch wrote: absent from the store before an apply, present after. */
  control: string | null;
  itemIds: number[];
};

class Rollback extends Error {}

/** One hand-run verdict label batch of at most `VERDICT_LABEL_CAP`, the backfill's first batch, run outside the tick. */
export async function runVerdictBatch(
  db: Kysely<DB>,
  { mode, limit, itemIds = [] }: { mode: VerdictBatchMode; limit: number; itemIds?: number[] }
): Promise<VerdictBatchRun> {
  if (!Number.isInteger(limit) || limit < 1 || limit > VERDICT_LABEL_CAP)
    throw new Error(`limit must be a whole number from 1 to ${VERDICT_LABEL_CAP}`);
  if (mode === 'rerun-check' && itemIds.length !== limit)
    throw new Error(
      'rerun-check needs exactly the item ids the apply took, and their count as the limit'
    );

  let run: VerdictBatchRun | undefined;
  try {
    await db.transaction().execute(async (trx) => {
      if (mode === 'rerun-check') {
        const cleared = await sql`UPDATE "KnightsQueueItem" SET "verdictLabelledValue" = NULL
          WHERE "id" IN (${sql.join(itemIds)}) AND "verdictLabelledValue" IS NOT NULL`.execute(trx);
        if (Number(cleared.numAffectedRows) !== itemIds.length)
          throw new Error('rerun-check: not every item was taken by an apply; nothing kept');
      }
      await ensureVerdictRule(trx);
      const batch = await writeVerdictBatch(trx, { after: null, limit });
      run = {
        mode,
        committed: mode === 'apply',
        scanned: batch.scanned,
        written: batch.written,
        excluded: batch.excluded,
        failed: batch.failed,
        control: batch.taken.find((t) => t.written)?.ref ?? null,
        itemIds: batch.taken.map((t) => t.itemId),
      };
      if (mode === 'rerun-check') {
        const same =
          run.itemIds.length === itemIds.length && run.itemIds.every((id, i) => id === itemIds[i]);
        if (!same) throw new Error('rerun-check took different items than the apply; nothing kept');
      }
      if (mode !== 'apply') throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  if (!run) throw new Error('the batch did not run');
  return run;
}
