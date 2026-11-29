import { sql, type ExpressionBuilder, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
// Relative, not `$lib`: `moderator-db/void-scan-labels-blocked-elsewhere.ts` runs this file under tsx.
import { BLOCK_MAJORITY, BLOCKED_ELSEWHERE_VOID_REASON } from '../scan-labels';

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

/** Open items whose image is blocked outside the queue, or deleted, before the exclusions below. */
const candidates = (db: Db) =>
  openItems(db)
    // The queue's own block: `applyMajorityBlocks` and `decideBlockedMajorities` close it.
    .where('i.actionResult', 'is distinct from', 'blocked')
    .where((eb) => eb.or([imageIsBlocked(eb), imageIsGone(eb)]));

/** A block majority the sweep has not acted on yet: voiding it would drop that block, its owner
 *  notice and its violation record, so it is left for `applyMajorityBlocks`. */
const pendingBlock = (eb: ItemEb) =>
  eb.and([eb('i.blockVotes', '>=', BLOCK_MAJORITY), eb('i.actionedAt', 'is', null)]);

/** A card a moderator holds: left until the lease ends, so a vote cast on it is not refused. */
const liveClaim = ({ exists, selectFrom }: ItemEb) =>
  exists(
    selectFrom('ScanLabelClaim as c')
      .select(sql`1`.as('one'))
      .whereRef('c.itemId', '=', 'i.id')
      .where('c.expiresAt', '>', sql<Date>`now()`)
      .where('c.releasedAt', 'is', null)
  );

/** What the void takes (`held` false), or what it leaves for a later run because a card is held. */
const blockedElsewhere = (db: Db, held: boolean) =>
  candidates(db)
    .where((eb) => eb.not(pendingBlock(eb)))
    .where((eb) => (held ? liveClaim(eb) : eb.not(liveClaim(eb))));

const countOf = async (q: ReturnType<typeof openItems>) =>
  Number((await q.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow()).n);

export type VoidReadback = {
  /** Every open item. */
  open: number;
  /** Open items the void would take. */
  inScope: number;
  /** Open items it would take but leaves for now, because a moderator holds the card. */
  held: number;
  /** Open items on such an image with a block majority not yet acted on: left for the block sweep. */
  pendingBlock: number;
  /** Open items on an image that exists and is not blocked: the void must not change this. */
  control: number;
  /** Items already void with `BLOCKED_ELSEWHERE_VOID_REASON`. */
  voided: number;
};

export async function readVoidCounts(db: Db): Promise<VoidReadback> {
  const [open, inScope, held, pendingBlocks, control, voided] = await Promise.all([
    countOf(openItems(db)),
    countOf(blockedElsewhere(db, false)),
    countOf(blockedElsewhere(db, true)),
    countOf(candidates(db).where(pendingBlock)),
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
  return { open, inScope, held, pendingBlock: pendingBlocks, control, voided };
}

/**
 * Takes every item `blockedElsewhere` matches out of the queue: status and reason only. Votes,
 * claims and action fields stay as they are, and a pending block majority is never taken, so no
 * metric already shown moves.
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
