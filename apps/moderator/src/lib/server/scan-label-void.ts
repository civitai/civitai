import { sql, type ExpressionBuilder, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
// Relative, not `$lib`: `moderator-db/void-scan-labels-blocked-elsewhere.ts` runs this file under tsx.
import { BLOCKED_ELSEWHERE_VOID_REASON } from '../scan-labels';

type Db = Kysely<DB> | Transaction<DB>;
type ItemEb = ExpressionBuilder<DB & { i: DB['ScanLabelItem'] }, 'i'>;

/** The queue's rule for an item whose image is blocked: it is never served to a moderator. */
export const imageIsBlocked = ({ exists, selectFrom }: ItemEb) =>
  exists(
    selectFrom('Image as ci')
      .select(sql`1`.as('one'))
      .whereRef('ci.id', '=', 'i.imageId')
      .where('ci.ingestion', '=', 'Blocked')
  );

const imageIsGone = ({ exists, not, selectFrom }: ItemEb) =>
  not(
    exists(
      selectFrom('Image as gi')
        .select(sql`1`.as('one'))
        .whereRef('gi.id', '=', 'i.imageId')
    )
  );

const openItems = (db: Db) => db.selectFrom('ScanLabelItem as i').where('i.status', '=', 'open');

/**
 * Open items whose image is blocked outside the queue, or deleted. An item the queue's own sweep
 * blocked (`actionResult` 'blocked') is left to `applyMajorityBlocks` and `decideBlockedMajorities`,
 * which close it as a block. An item a moderator still holds is left until the lease ends, so a
 * vote cast on it is not refused; a later run takes it.
 */
const blockedElsewhere = (db: Db, held: boolean) =>
  openItems(db)
    .where('i.actionResult', 'is distinct from', 'blocked')
    .where((eb) => eb.or([imageIsBlocked(eb), imageIsGone(eb)]))
    .where(({ exists, not, selectFrom }) => {
      const live = exists(
        selectFrom('ScanLabelClaim as c')
          .select(sql`1`.as('one'))
          .whereRef('c.itemId', '=', 'i.id')
          .where('c.expiresAt', '>', sql<Date>`now()`)
          .where('c.releasedAt', 'is', null)
      );
      return held ? live : not(live);
    });

const countOf = async (q: ReturnType<typeof openItems>) =>
  Number((await q.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow()).n);

export type VoidReadback = {
  /** Every open item. */
  open: number;
  /** Open items the void would take. */
  inScope: number;
  /** Open items it would take but leaves for now, because a moderator holds the card. */
  held: number;
  /** Open items on an image that exists and is not blocked: the void must not change this. */
  control: number;
  /** Items already void with `BLOCKED_ELSEWHERE_VOID_REASON`. */
  voided: number;
};

export async function readVoidCounts(db: Db): Promise<VoidReadback> {
  const [open, inScope, held, control, voided] = await Promise.all([
    countOf(openItems(db)),
    countOf(blockedElsewhere(db, false)),
    countOf(blockedElsewhere(db, true)),
    countOf(openItems(db).where((eb) => eb.not(eb.or([imageIsBlocked(eb), imageIsGone(eb)])))),
    Number(
      (
        await db
          .selectFrom('ScanLabelItem')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('status', '=', 'void')
          .where('voidReason', '=', BLOCKED_ELSEWHERE_VOID_REASON)
          .executeTakeFirstOrThrow()
      ).n
    ),
  ]);
  return { open, inScope, held, control, voided };
}

/**
 * Takes every item `blockedElsewhere` matches out of the queue: status and reason only. Votes,
 * claims and action fields stay as they are, so only the open-work counters (pending, failing) change.
 */
export async function voidBlockedElsewhere(db: Db): Promise<number[]> {
  const rows = await db
    .updateTable('ScanLabelItem')
    .set({ status: 'void', voidReason: BLOCKED_ELSEWHERE_VOID_REASON })
    .where('id', 'in', blockedElsewhere(db, false).select('i.id'))
    .where('status', '=', 'open')
    .returning('id')
    .execute();
  return rows.map((r) => r.id).sort((a, b) => a - b);
}
