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

/** What the void takes: a candidate with no pending block majority and no live claim. */
const inScope = (eb: ItemEb) =>
  eb.and([isCandidate(eb), eb.not(pendingBlock(eb)), eb.not(liveClaim(eb))]);

/** Item ids per statement. One statement over the whole queue outlasts the pooler's query timeout. */
export const VOID_BATCH_SIZE = 10_000;

/** `[from, to)` item id ranges. Fixed once per run, so every pass covers the same items. */
type IdRanges = [number, number][];

/** Ranges of `size` item ids covering every item that exists when it is called. */
async function idRanges(db: Db, size = VOID_BATCH_SIZE): Promise<IdRanges> {
  const { lo, hi } = await db
    .selectFrom('ScanLabelItem')
    .select((eb) => [eb.fn.min('id').as('lo'), eb.fn.max('id').as('hi')])
    .executeTakeFirstOrThrow();
  const ranges: IdRanges = [];
  if (lo === null || hi === null) return ranges;
  for (let from = lo; from <= hi; from += size) ranges.push([from, Math.min(from + size, hi + 1)]);
  return ranges;
}

const resolve = async (db: Db, at: number | IdRanges) =>
  typeof at === 'number' ? idRanges(db, at) : at;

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
export async function readVoidCounts(
  db: Db,
  at: number | IdRanges = VOID_BATCH_SIZE
): Promise<VoidReadback> {
  const total: VoidReadback = {
    open: 0,
    inScope: 0,
    held: 0,
    pendingBlock: 0,
    control: 0,
    voided: 0,
  };
  for (const [from, to] of await resolve(db, at)) {
    const row = await db
      .selectFrom('ScanLabelItem as i')
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .select((eb) => {
        const n = (e: Expression<SqlBool>) => eb.fn.countAll<string>().filterWhere(e);
        return [
          n(eb('i.status', '=', 'open')).as('open'),
          n(inScope(eb)).as('inScope'),
          n(eb.and([isCandidate(eb), eb.not(pendingBlock(eb)), liveClaim(eb)])).as('held'),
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
 * Takes the open items whose image was blocked outside the queue, or deleted, out of the queue, one
 * id range per statement: status and reason only. An item the queue blocked itself
 * (`actionResult = 'blocked'`), a pending block majority and a held card are never taken. Votes,
 * claims and action fields stay as they are, so no metric already shown moves.
 */
export async function voidBlockedElsewhere(
  db: Db,
  at: number | IdRanges = VOID_BATCH_SIZE
): Promise<number[]> {
  const ids: number[] = [];
  for (const [from, to] of await resolve(db, at)) {
    // The rule sits on the updated row itself, not in a subquery of ids, so a row a concurrent vote
    // changed is never voided on a stale read: READ COMMITTED re-checks it, and the REPEATABLE READ
    // of `runBlockedElsewhereVoid` fails the run (40001).
    const rows = await db
      .updateTable('ScanLabelItem as i')
      .set({ status: 'void', voidReason: BLOCKED_ELSEWHERE_VOID_REASON })
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .where(inScope)
      .returning('i.id')
      .execute();
    for (const r of rows) ids.push(r.id);
  }
  return ids.sort((a, b) => a - b);
}

/** The ids `readVoidCounts` counts as `inScope`, over the same ranges. */
async function readInScopeIds(db: Db, ranges: IdRanges): Promise<number[]> {
  const ids: number[] = [];
  for (const [from, to] of ranges) {
    const rows = await db
      .selectFrom('ScanLabelItem as i')
      .select('i.id')
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .where(inScope)
      .execute();
    for (const r of rows) ids.push(r.id);
  }
  return ids.sort((a, b) => a - b);
}

export type VoidChecks = {
  voidedAllInScope: boolean;
  /** Every voided id was in scope when the run started. */
  voidedSubsetOfStart: boolean;
  controlUnchanged: boolean;
  pendingBlockUnchanged: boolean;
  openDroppedByVoided: boolean;
  voidedCountRose: boolean;
};

function voidChecks(r: {
  before: VoidReadback;
  after: VoidReadback;
  startIds: number[];
  voidedIds: number[];
}): VoidChecks {
  const start = new Set(r.startIds);
  const n = r.voidedIds.length;
  return {
    voidedAllInScope: n === r.before.inScope && r.after.inScope === 0,
    voidedSubsetOfStart: r.voidedIds.every((id) => start.has(id)),
    controlUnchanged: r.after.control === r.before.control,
    pendingBlockUnchanged: r.after.pendingBlock === r.before.pendingBlock,
    openDroppedByVoided: r.before.open - r.after.open === n,
    voidedCountRose: r.after.voided - r.before.voided === n,
  };
}

export type VoidRun = {
  mode: 'apply' | 'dry-run';
  before: VoidReadback;
  after: VoidReadback;
  voided: number;
  checks: VoidChecks;
  /** Wall time of each pass; the run holds its snapshot and its row locks for their sum. */
  ms: { before: number; void: number; after: number };
  voidedIds: number[];
};

/** Thrown out of the transaction, so nothing is written; carries the report when there is one. */
export class VoidAborted extends Error {
  constructor(message: string, readonly report?: VoidRun) {
    super(message);
  }
}

/**
 * The void with its proof, in one REPEATABLE READ transaction: every pass reads one snapshot, so
 * items that arrive or leave the queue during the run cannot move the counts, and the checks stay
 * exact. A concurrent write to a row the void updates fails the run with a serialization error
 * (40001) rather than voiding a row that changed; nothing is retried here. Commits only on `apply`
 * when `expected` equals the in-scope count and every check passes; a dry run always rolls back.
 */
export async function runBlockedElsewhereVoid(
  db: Kysely<DB>,
  opts: {
    apply: boolean;
    expected?: number;
    size?: number;
    /** Runs between the first count and the void: tests use it to race another session. */
    beforeVoid?: () => Promise<void>;
  }
): Promise<VoidRun> {
  const mode = opts.apply ? 'apply' : 'dry-run';
  const timed = async <T>(f: () => Promise<T>): Promise<[T, number]> => {
    const t = performance.now();
    const v = await f();
    return [v, Math.round(performance.now() - t)];
  };
  let report: VoidRun | undefined;
  try {
    await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const [[ranges, before, startIds], msBefore] = await timed(async () => {
          const ranges = await idRanges(trx, opts.size);
          return [
            ranges,
            await readVoidCounts(trx, ranges),
            await readInScopeIds(trx, ranges),
          ] as const;
        });
        if (opts.apply && before.inScope !== opts.expected)
          throw new VoidAborted(
            `in scope is ${before.inScope}, --expect was ${opts.expected}: nothing written`
          );
        await opts.beforeVoid?.();
        const [voidedIds, msVoid] = await timed(() => voidBlockedElsewhere(trx, ranges));
        const [after, msAfter] = await timed(() => readVoidCounts(trx, ranges));
        const checks = voidChecks({ before, after, startIds, voidedIds });
        report = {
          mode,
          before,
          after,
          voided: voidedIds.length,
          checks,
          ms: { before: msBefore, void: msVoid, after: msAfter },
          voidedIds,
        };
        if (!Object.values(checks).every(Boolean))
          throw new VoidAborted('a check failed: nothing written', report);
        // A dry run rolls the void back by throwing out of the transaction.
        if (!opts.apply) throw new DryRunRollback();
      });
  } catch (e) {
    if (e instanceof DryRunRollback && report) return report;
    throw e;
  }
  return report!;
}

class DryRunRollback extends Error {}
