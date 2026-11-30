import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type SqlBool,
  type Transaction,
} from 'kysely';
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

/** The item's image exists and is not blocked. One `NOT EXISTS` of this, not an `OR` of two
 *  subqueries: Postgres plans the `OR` as a hash of every blocked image on the site. */
const imageIsLive = ({ exists, selectFrom }: ItemEb) =>
  exists(
    selectFrom('Image as li')
      .select(sql`1`.as('one'))
      .whereRef('li.id', '=', 'i.imageId')
      .where('li.ingestion', '!=', 'Blocked')
  );

/** An open item whose image is blocked outside the queue, or deleted, before the exclusions below. */
const isCandidate = (eb: ItemEb) =>
  eb.and([
    eb('i.status', '=', 'open'),
    // The queue's own block: `applyMajorityBlocks` and `decideBlockedMajorities` close it.
    eb('i.actionResult', 'is distinct from', 'blocked'),
    eb.not(imageIsLive(eb)),
  ]);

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

/** Item ids per statement. One statement over the whole queue outlasts the pooler's query timeout. */
export const VOID_BATCH_SIZE = 10_000;

/** `[from, to)` ranges of `size` item ids covering every item that exists when it is called. */
async function idRanges(db: Db, size: number): Promise<[number, number][]> {
  const { lo, hi } = await db
    .selectFrom('ScanLabelItem')
    .select((eb) => [eb.fn.min('id').as('lo'), eb.fn.max('id').as('hi')])
    .executeTakeFirstOrThrow();
  const ranges: [number, number][] = [];
  if (lo === null || hi === null) return ranges;
  for (let from = lo; from <= hi; from += size) ranges.push([from, from + size]);
  return ranges;
}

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

/** The counts, one statement per id range, each a single pass over its items. */
export async function readVoidCounts(db: Db, size = VOID_BATCH_SIZE): Promise<VoidReadback> {
  const total: VoidReadback = {
    open: 0,
    inScope: 0,
    held: 0,
    pendingBlock: 0,
    control: 0,
    voided: 0,
  };
  for (const [from, to] of await idRanges(db, size)) {
    const row = await db
      .selectFrom('ScanLabelItem as i')
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .select((eb) => {
        const n = (e: Expression<SqlBool>) => eb.fn.countAll<string>().filterWhere(e);
        const taken = eb.and([isCandidate(eb), eb.not(pendingBlock(eb))]);
        return [
          n(eb('i.status', '=', 'open')).as('open'),
          n(eb.and([taken, eb.not(liveClaim(eb))])).as('inScope'),
          n(eb.and([taken, liveClaim(eb)])).as('held'),
          n(eb.and([isCandidate(eb), pendingBlock(eb)])).as('pendingBlock'),
          n(eb.and([eb('i.status', '=', 'open'), imageIsLive(eb)])).as('control'),
          n(
            eb.and([
              eb('i.status', '=', 'void'),
              eb('i.voidReason', '=', BLOCKED_ELSEWHERE_VOID_REASON),
            ])
          ).as('voided'),
        ];
      })
      .executeTakeFirstOrThrow();
    for (const key of Object.keys(total) as (keyof VoidReadback)[]) total[key] += Number(row[key]);
  }
  return total;
}

/**
 * Takes every open item on a blocked or deleted image out of the queue, one id range per
 * statement: status and reason only. Votes, claims and action fields stay as they are, and a
 * pending block majority or a held card is never taken, so no metric already shown moves.
 */
export async function voidBlockedElsewhere(db: Db, size = VOID_BATCH_SIZE): Promise<number[]> {
  const ids: number[] = [];
  for (const [from, to] of await idRanges(db, size)) {
    // The rule sits on the updated row itself, not in a subquery of ids: Postgres re-checks it on a
    // row a concurrent vote changed, so a vote that reaches a block majority mid-run is not voided.
    const rows = await db
      .updateTable('ScanLabelItem as i')
      .set({ status: 'void', voidReason: BLOCKED_ELSEWHERE_VOID_REASON })
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .where(isCandidate)
      .where((eb) => eb.not(pendingBlock(eb)))
      .where((eb) => eb.not(liveClaim(eb)))
      .returning('i.id')
      .execute();
    for (const r of rows) ids.push(r.id);
  }
  return ids.sort((a, b) => a - b);
}
