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

export const LINE =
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
