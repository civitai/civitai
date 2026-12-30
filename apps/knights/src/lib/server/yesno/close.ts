import type { Kysely, Transaction } from 'kysely';
import { closeYesNoItemRow, gradeKnightsVotes, YESNO_REPORTED } from '@civitai/db/knights';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import type { XpDelta } from '../progression/legacy-exp';
import { settleItemVotes } from '../progression/progression';
import { lockItemVoters } from '../queue/queue.service';

export type Closing =
  | { kind: 'consensus'; value: 'yes' | 'no'; by: number | null }
  | {
      kind: 'none';
      reason: 'no-consensus' | 'unplayable' | 'stale' | 'retired' | 'moderator-ruled';
      /** Merged into the item's `meta` in the same update. */
      meta?: Record<string, unknown>;
    };

/** On a question closed while players' reports waited for a moderator: the import brings it back as reported, not open. */
export const RETIRED_WHILE_REPORTED_META_KEY = 'retiredWhileReported';

export type RetireReason = Extract<Closing, { kind: 'none' }>['reason'];

/**
 * Closes a question and grades its votes the way a rating item's are: against a consensus the majority answer is `correct` and the
 * rest `failed`; any other close leaves them `inconclusive`. They are then paid by `settleItemVotes`, the path a rating vote takes, so
 * bulk XP, gold, accuracy, fervor, rank and smite work-off are the same. Returns the XP to mirror once the transaction commits.
 * The caller holds the item row lock and has locked the voters' player rows in id order (`lockItemVoters`).
 */
export async function closeYesNoItem(
  trx: Transaction<DB>,
  itemId: number,
  closing: Closing,
  now: Date
): Promise<XpDelta[]> {
  if (closing.kind === 'consensus') {
    await trx
      .updateTable('KnightsQueueItem')
      .set({
        status: 'Consensus',
        resolvedValue: closing.value,
        resolvedAt: utc(now),
        resolvedBy: closing.by,
        updatedAt: utc(now),
      })
      .where('id', '=', itemId)
      .execute();
    await gradeKnightsVotes(trx, itemId, closing.value);
  } else {
    await closeYesNoItemRow(trx, itemId, closing.reason, now, closing.meta);
  }
  return (await settleItemVotes(trx, itemId, now)).xp;
}

/**
 * Closes an open question outside a vote (the sweep, a retired import row). Lock order is the vote's: the item row, then the
 * voters' player rows in id order. Returns null when the question was no longer open, else the XP to mirror. With
 * `reported` a question players reported is closed too, marked `RETIRED_WHILE_REPORTED_META_KEY` with its reports left open, so
 * the import lists it again as reported, for a moderator; the sweep never passes it.
 */
export async function closeOpenYesNoItem(
  db: Kysely<DB>,
  itemId: number,
  reason: RetireReason,
  now: Date,
  meta?: Record<string, unknown>,
  { reported = false }: { reported?: boolean } = {}
): Promise<XpDelta[] | null> {
  return db.transaction().execute(async (trx) => {
    const locked = await trx
      .selectFrom('KnightsQueueItem')
      .select('status')
      .where('id', '=', itemId)
      .where('audience', 'is not', null)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) return null;
    const wasReported = reported && locked.status === YESNO_REPORTED;
    if (locked.status !== 'Open' && !wasReported) return null;
    await lockItemVoters(trx, itemId);
    const closingMeta = wasReported ? { ...meta, [RETIRED_WHILE_REPORTED_META_KEY]: true } : meta;
    return closeYesNoItem(trx, itemId, { kind: 'none', reason, meta: closingMeta }, now);
  });
}
