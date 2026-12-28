import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type SqlBool,
  type Transaction,
} from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import * as browsingLevels from '@civitai/shared/browsing-levels';
import * as csamBlockedFor from '@civitai/shared/csam-blocked-for';
import * as heldMedia from '@civitai/shared/held-media';
import * as scanLabelVoid from '@civitai/shared/scan-label-void';
// Relative, not `$lib`: `moderator-db/void-scan-labels.ts` runs this file under tsx.
import { BLOCK_MAJORITY, BLOCKED_ELSEWHERE_VOID_REASON } from '../scan-labels';

// tsx, which runs this file for `moderator-db/void-scan-labels.ts`, loads these CommonJS-scoped
// workspace modules as one `default` object; vite loads them with named exports.
const cjs = <T extends object>(m: T): T =>
  'default' in m ? (m as { default?: T }).default ?? m : m;
const { NsfwLevel } = cjs(browsingLevels);
const { csamInBlockedForSql } = cjs(csamBlockedFor);
const {
  csamReportListsImageSql,
  csamSignalImageSql,
  minorScanFlagSql,
  minorVoteReasonSql,
  openRealisticFlagSql,
} = cjs(heldMedia);
const { PRE_CUTOFF_VOID_REASON } = cjs(scanLabelVoid);

type Db = Kysely<DB> | Transaction<DB>;
type ItemEb = ExpressionBuilder<DB & { i: DB['ScanLabelItem'] }, 'i'>;
type ItemPredicate = (eb: ItemEb) => Expression<SqlBool>;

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

/**
 * What one void takes out of the queue. Every void also leaves the queue's own block
 * (`actionResult = 'blocked'`), a pending block majority and a held card; `keep` names what else it
 * leaves open among its candidates.
 */
export type VoidScope<K extends string = never> = {
  /** Written to `voidReason`. */
  reason: string;
  /** The open items the void is about. */
  candidate: ItemPredicate;
  keep?: ItemPredicate;
  /** Open items the void must not touch: counted before and after, and must not move. */
  control: ItemPredicate;
  /** Counted over the candidates, each non-exclusive. A void never takes what these count, so none may move. */
  kept?: Record<K, ItemPredicate>;
  /** Image keeps (SQL over `lk`) that `reopenAfterVoid` re-reads after an apply; set, it reopens served cards too. */
  reopenKeeps?: Record<string, string>;
};

/** An open candidate the queue did not block itself, before the exclusions. */
const candidateOf =
  (scope: VoidScope<string>): ItemPredicate =>
  (eb) =>
    eb.and([
      eb('i.status', '=', 'open'),
      // The queue's own block: `applyMajorityBlocks` and `decideBlockedMajorities` close it.
      eb('i.actionResult', 'is distinct from', 'blocked'),
      scope.candidate(eb),
    ]);

const notKept =
  (scope: VoidScope<string>): ItemPredicate =>
  (eb) =>
    scope.keep ? eb.not(scope.keep(eb)) : eb.val(true);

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

/** What the void takes: a candidate it does not keep, with no pending block majority and no live claim. */
const inScopeOf =
  (scope: VoidScope<string>): ItemPredicate =>
  (eb) =>
    eb.and([
      candidateOf(scope)(eb),
      notKept(scope)(eb),
      eb.not(pendingBlock(eb)),
      eb.not(liveClaim(eb)),
    ]);

/** Open items whose image was blocked outside the queue, or deleted. */
export const BLOCKED_ELSEWHERE_SCOPE: VoidScope = {
  reason: BLOCKED_ELSEWHERE_VOID_REASON,
  candidate: (eb) => eb.not(imageIsLive(eb)),
  control: (eb) => eb.and([eb('i.status', '=', 'open'), imageIsLive(eb)]),
};

// The pre-cutoff legs read the item as `i` and its image as `lk`.

/** The image is rated R or above, or unrated. */
const LEVEL_R_OR_UNRATED = `(lk."nsfwLevel" >= ${NsfwLevel.R} OR lk."nsfwLevel" = 0)`;

/** A moderator's vote on the item that points at a minor. */
const MINOR_VOTE_SQL = `EXISTS (
    SELECT 1 FROM "ScanLabelVote" mv
    WHERE mv."itemId" = i.id AND ${minorVoteReasonSql('mv')}
  )`;

/** A scan flag on the item that reports a minor. Counted (`readInScopeDetail`), not a keep. */
const MINOR_SCAN_FLAG_SQL = `EXISTS (
    SELECT 1 FROM "ScanLabelFlag" mf WHERE mf."itemId" = i.id AND ${minorScanFlagSql('mf')}
  )`;

/** The minor signals that keep an image rated R or above, or unrated. */
const MINOR_SIGNALS = {
  keptMinorImage: 'lk.minor',
  keptMinorVote: MINOR_VOTE_SQL,
};

/** The pre-cutoff void's image keeps, each SQL over `lk`. One that reads NULL keeps. */
const IMAGE_KEEPS: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(MINOR_SIGNALS).map(([key, signal]) => [
      key,
      `((${signal}) AND ${LEVEL_R_OR_UNRATED})`,
    ])
  ),
  // Null-safe: a clean image's NULL here must not read as a keep.
  keptCsamNeedsReview: `(lk."needsReview" IS NOT DISTINCT FROM 'csam')`,
  keptCsamBlockedFor: `(${csamInBlockedForSql('lk."blockedFor"')})`,
  keptCsamSignal: `(${csamSignalImageSql('lk')})`,
  keptCsamReportListed: `(${csamReportListsImageSql('lk.id')})`,
};

const imageMissing = () =>
  sql<SqlBool>`NOT EXISTS (SELECT 1 FROM "Image" lk WHERE lk.id = i."imageId")`;
/** The image exists and `keep` holds on it or reads NULL. */
const imageKept = (keep: string) =>
  sql<SqlBool>`EXISTS (SELECT 1 FROM "Image" lk WHERE lk.id = i."imageId" AND COALESCE((${sql.raw(
    keep
  )}), true))`;
/** Every image keep in one: the image is missing, or a keep holds on it or reads NULL. */
const imageKeep = () =>
  sql<SqlBool>`NOT EXISTS (SELECT 1 FROM "Image" lk WHERE lk.id = i."imageId" AND NOT COALESCE((${sql.raw(
    Object.values(IMAGE_KEEPS).join(' OR ')
  )}), true))`;

/** A minor leg keeps the item (`MINOR_SIGNALS`, at the image's level). */
const minorKept = () =>
  sql<SqlBool>`(${sql.join(
    Object.keys(MINOR_SIGNALS).map((key) => imageKept(IMAGE_KEEPS[key])),
    sql` OR `
  )})`;

/** The pre-cutoff void's own keeps, by the count each is reported under. */
const preCutoffKeeps = (cutoff: Date) => ({
  /** A flag at or after the cutoff: a scanner that is still on flagged it. */
  keptLateFlag: ({ exists, selectFrom }: ItemEb) =>
    exists(
      selectFrom('ScanLabelFlag as lf')
        .select(sql`1`.as('one'))
        .whereRef('lf.itemId', '=', 'i.id')
        .where('lf.flaggedAt', '>=', cutoff)
    ),
  /** The Knights gate's realistic flag: such an item keeps its image out of Knights while open. */
  keptReal: () => sql<SqlBool>`${sql.raw(openRealisticFlagSql('i."imageId"'))}`,
  keptImageMissing: imageMissing,
  keptLegal: imageKeep,
});

/**
 * Open flagged-lane items first flagged before `cutoff`, less what `preCutoffKeeps` keeps. A new flag
 * reopens an item this void took (`recordScanLabelFlag`); no other void is reopened.
 */
export function preCutoffScope(cutoff: Date, now = new Date()) {
  if (!(cutoff instanceof Date) || Number.isNaN(cutoff.getTime()))
    throw new Error('the pre-cutoff void needs a valid cutoff');
  // A future cutoff would make every flagged item a candidate, items just reopened included.
  if (cutoff > now) throw new Error('the pre-cutoff void refuses a cutoff in the future');
  const keeps = preCutoffKeeps(cutoff);
  const imageLegs = Object.fromEntries(
    Object.entries(IMAGE_KEEPS).map(([key, keep]) => [key, () => imageKept(keep)])
  ) as Record<keyof typeof IMAGE_KEEPS, ItemPredicate>;
  const candidate: ItemPredicate = (eb) =>
    eb.and([eb('i.lane', '=', 'flagged'), eb('i.firstFlaggedAt', '<', cutoff)]);
  return {
    reason: PRE_CUTOFF_VOID_REASON,
    candidate,
    keep: (eb) => eb.or(Object.values(keeps).map((keep) => keep(eb))),
    control: (eb) => eb.and([eb('i.status', '=', 'open'), eb.not(candidate(eb))]),
    kept: { ...keeps, ...imageLegs },
    reopenKeeps: IMAGE_KEEPS,
  } satisfies VoidScope<string>;
}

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
  /** Candidates with a block majority not yet acted on: left for the block sweep. */
  pendingBlock: number;
  /** Open items the void must not change (`VoidScope.control`). */
  control: number;
  /** Items already void with the scope's reason. */
  voided: number;
};
export type ScopeReadback<K extends string> = VoidReadback & Record<K, number>;

/** The counts, one statement per id range, each a single pass over its items. */
export async function readScopeCounts<K extends string>(
  db: Db,
  scope: VoidScope<K>,
  at: number | IdRanges = VOID_BATCH_SIZE
): Promise<ScopeReadback<K>> {
  const kept = Object.entries(scope.kept ?? {}) as [K, ItemPredicate][];
  const keys = [
    'open',
    'inScope',
    'held',
    'pendingBlock',
    'control',
    'voided',
    ...kept.map(([k]) => k),
  ] as (keyof ScopeReadback<K>)[];
  const total = Object.fromEntries(keys.map((k) => [k, 0])) as ScopeReadback<K>;
  const candidate = candidateOf(scope);
  for (const [from, to] of await resolve(db, at)) {
    const row = (await db
      .selectFrom('ScanLabelItem as i')
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .select((eb) => {
        const n = (e: Expression<SqlBool>) => eb.fn.countAll<string>().filterWhere(e);
        return [
          n(eb('i.status', '=', 'open')).as('open'),
          n(inScopeOf(scope)(eb)).as('inScope'),
          n(
            eb.and([candidate(eb), notKept(scope)(eb), eb.not(pendingBlock(eb)), liveClaim(eb)])
          ).as('held'),
          n(eb.and([candidate(eb), pendingBlock(eb)])).as('pendingBlock'),
          n(scope.control(eb)).as('control'),
          n(eb.and([eb('i.status', '=', 'void'), eb('i.voidReason', '=', scope.reason)])).as(
            'voided'
          ),
          ...kept.map(([key, keep]) => n(eb.and([candidate(eb), keep(eb)])).as(key)),
        ];
      })
      .executeTakeFirstOrThrow()) as Record<string, string | number>;
    for (const key of keys) (total as Record<string, number>)[key] += Number(row[key]);
  }
  return total;
}

/**
 * Takes the scope's items out of the queue, one id range per statement: status and reason only.
 * Votes, claims and action fields stay as they are, so no metric already shown moves.
 */
export async function voidScope<K extends string>(
  db: Db,
  scope: VoidScope<K>,
  at: number | IdRanges = VOID_BATCH_SIZE
): Promise<number[]> {
  const ids: number[] = [];
  for (const [from, to] of await resolve(db, at)) {
    // The rule sits on the updated row itself, not in a subquery of ids, so a row a concurrent vote
    // changed is never voided on a stale read: READ COMMITTED re-checks it, and the REPEATABLE READ
    // of `runScopeVoid` fails the run (40001).
    const rows = await db
      .updateTable('ScanLabelItem as i')
      .set({ status: 'void', voidReason: scope.reason })
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .where(inScopeOf(scope))
      .returning('i.id')
      .execute();
    for (const r of rows) ids.push(r.id);
  }
  return ids.sort((a, b) => a - b);
}

/** The ids `readScopeCounts` counts as `inScope`, over the same ranges. */
async function readInScopeIds<K extends string>(
  db: Db,
  scope: VoidScope<K>,
  ranges: IdRanges
): Promise<number[]> {
  const ids: number[] = [];
  for (const [from, to] of ranges) {
    const rows = await db
      .selectFrom('ScanLabelItem as i')
      .select('i.id')
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .where(inScopeOf(scope))
      .execute();
    for (const r of rows) ids.push(r.id);
  }
  return ids.sort((a, b) => a - b);
}

/**
 * What the void would take, for reading against other counts: items with any vote (`withVotes`), and
 * items with a scan flag that reports a minor, per flag source (each item once per source it has
 * such a flag from) and in total.
 */
export async function readInScopeDetail<K extends string>(
  db: Db,
  scope: VoidScope<K>,
  at: number | IdRanges = VOID_BATCH_SIZE
): Promise<{
  withVotes: number;
  minorScanFlags: { total: number; bySource: Record<string, number> };
}> {
  const out = {
    withVotes: 0,
    minorScanFlags: { total: 0, bySource: {} as Record<string, number> },
  };
  const flagged = sql<SqlBool>`${sql.raw(MINOR_SCAN_FLAG_SQL)}`;
  for (const [from, to] of await resolve(db, at)) {
    const row = await db
      .selectFrom('ScanLabelItem as i')
      .select((eb) => [
        eb.fn.countAll<string>().filterWhere('i.votes', '>', 0).as('withVotes'),
        eb.fn.countAll<string>().filterWhere(flagged).as('minorScan'),
      ])
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .where(inScopeOf(scope))
      .executeTakeFirstOrThrow();
    out.withVotes += Number(row.withVotes);
    out.minorScanFlags.total += Number(row.minorScan);
    const rows = await db
      .selectFrom('ScanLabelItem as i')
      .innerJoin('ScanLabelFlag as f', 'f.itemId', 'i.id')
      .select((eb) => ['f.source', eb.fn.count<string>('i.id').distinct().as('n')])
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .where(inScopeOf(scope))
      .where(sql<SqlBool>`${sql.raw(minorScanFlagSql('f'))}`)
      .groupBy('f.source')
      .execute();
    const by = out.minorScanFlags.bySource;
    for (const r of rows) by[r.source] = (by[r.source] ?? 0) + Number(r.n);
  }
  return out;
}

export type VoteReasonCounts = Record<
  string,
  { minorKept: number; keptOther: number; voided: number }
>;

/**
 * Pre-cutoff only. Per distinct vote reason on the candidates (`(none)` for a vote without one), the
 * items with it that a minor leg keeps, that something else leaves open, and that the void takes:
 * a minor-meaning reason under `voided` is one the minor leg does not know.
 */
export async function readVoteReasons<K extends string>(
  db: Db,
  scope: VoidScope<K>,
  at: number | IdRanges = VOID_BATCH_SIZE
): Promise<VoteReasonCounts> {
  const out: VoteReasonCounts = {};
  for (const [from, to] of await resolve(db, at)) {
    const rows = await db
      .selectFrom('ScanLabelItem as i')
      .innerJoin('ScanLabelVote as v', 'v.itemId', 'i.id')
      .select((eb) => [
        sql<string>`COALESCE(v.reason, '(none)')`.as('reason'),
        eb.fn.count<string>('i.id').distinct().filterWhere(minorKept()).as('minorKept'),
        eb.fn.count<string>('i.id').distinct().filterWhere(inScopeOf(scope)(eb)).as('voided'),
        eb.fn.count<string>('i.id').distinct().as('all'),
      ])
      .where('i.id', '>=', from)
      .where('i.id', '<', to)
      .where(candidateOf(scope))
      .groupBy(sql`COALESCE(v.reason, '(none)')`)
      .execute();
    for (const r of rows) {
      const c = (out[r.reason] ??= { minorKept: 0, keptOther: 0, voided: 0 });
      c.minorKept += Number(r.minorKept);
      c.voided += Number(r.voided);
      c.keptOther += Number(r.all) - Number(r.minorKept) - Number(r.voided);
    }
  }
  return out;
}

export type VoidChecks = {
  voidedAllInScope: boolean;
  /** Every voided id was in scope when the run started. */
  voidedSubsetOfStart: boolean;
  controlUnchanged: boolean;
  pendingBlockUnchanged: boolean;
  /** No `VoidScope.kept` count moved. */
  keptUnchanged: boolean;
  openDroppedByVoided: boolean;
  voidedCountRose: boolean;
};

function voidChecks<K extends string>(r: {
  kept: K[];
  before: ScopeReadback<K>;
  after: ScopeReadback<K>;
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
    keptUnchanged: r.kept.every((k) => r.after[k] === r.before[k]),
    openDroppedByVoided: r.before.open - r.after.open === n,
    voidedCountRose: r.after.voided - r.before.voided === n,
  };
}

export type VoidRun<K extends string = never> = {
  mode: 'apply' | 'dry-run';
  before: ScopeReadback<K>;
  after: ScopeReadback<K>;
  voided: number;
  checks: VoidChecks;
  /** Wall time of each pass; the run holds its snapshot and its row locks for their sum. */
  ms: { before: number; void: number; after: number };
  voidedIds: number[];
  /** The transaction's `now()`: what `liveClaim` read a lease against. */
  runStart: string;
  /** An apply's post-commit pass (`reopenAfterVoid`); absent on a dry run, which commits nothing. */
  reopened?: ReopenReport;
};

/** Thrown out of the transaction, so nothing is written; carries the report when there is one. */
export class VoidAborted extends Error {
  constructor(message: string, readonly report?: VoidRun<string>) {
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
export async function runScopeVoid<K extends string>(
  db: Kysely<DB>,
  scope: VoidScope<K>,
  opts: {
    apply: boolean;
    expected?: number;
    size?: number;
    /** Runs between the first count and the void: tests use it to race another session. */
    beforeVoid?: () => Promise<void>;
  }
): Promise<VoidRun<K>> {
  const mode = opts.apply ? 'apply' : 'dry-run';
  const timed = async <T>(f: () => Promise<T>): Promise<[T, number]> => {
    const t = performance.now();
    const v = await f();
    return [v, Math.round(performance.now() - t)];
  };
  const kept = Object.keys(scope.kept ?? {}) as K[];
  let report: VoidRun<K> | undefined;
  let runStart = '';
  try {
    await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        const [[ranges, before, startIds], msBefore] = await timed(async () => {
          const { rows } = await sql<{ now: Date }>`SELECT now() AS now`.execute(trx);
          runStart = new Date(rows[0].now).toISOString();
          const ranges = await idRanges(trx, opts.size);
          return [
            ranges,
            await readScopeCounts(trx, scope, ranges),
            await readInScopeIds(trx, scope, ranges),
          ] as const;
        });
        if (opts.apply && before.inScope !== opts.expected)
          throw new VoidAborted(
            `in scope is ${before.inScope}, --expect was ${opts.expected}: nothing written`
          );
        await opts.beforeVoid?.();
        const [voidedIds, msVoid] = await timed(() => voidScope(trx, scope, ranges));
        const [after, msAfter] = await timed(() => readScopeCounts(trx, scope, ranges));
        const checks = voidChecks({ kept, before, after, startIds, voidedIds });
        report = {
          mode,
          before,
          after,
          voided: voidedIds.length,
          checks,
          ms: { before: msBefore, void: msVoid, after: msAfter },
          voidedIds,
          runStart,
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
  const committed = report!;
  try {
    committed.reopened = await reopenAfterVoid(db, scope, committed.voidedIds, runStart);
  } catch (e) {
    if (e instanceof ReopenFailed) throw new ReopenFailed(e.message, e.ids, e.runStart, committed);
    throw e;
  }
  return committed;
}

class DryRunRollback extends Error {}

export type ReopenReport = {
  reopenedServed: number;
  /** By image keep, non-exclusive; only the keeps that reopened something. */
  reopenedKept: Record<string, number>;
  reopenedIds: number[];
};

/** The post-commit pass failed after the void committed: `ids` are the voided ids it did not finish. */
export class ReopenFailed extends Error {
  constructor(
    message: string,
    readonly ids: number[],
    readonly runStart: string,
    readonly report?: VoidRun<string>
  ) {
    super(message);
  }
}

/**
 * After a committed run, outside its snapshot: put back what the snapshot could not see. A card served
 * mid-run (an unreleased claim expiring after `runStart`; one live at the start was never voided), and
 * an item whose image now meets a `reopenKeeps` keep. Only `ids`, only while still void for this scope;
 * status and reason only, so the item returns where it stood.
 */
export async function reopenAfterVoid<K extends string>(
  db: Db,
  scope: VoidScope<K>,
  ids: readonly number[],
  runStart: string,
  size = VOID_BATCH_SIZE
): Promise<ReopenReport> {
  const out: ReopenReport = { reopenedServed: 0, reopenedKept: {}, reopenedIds: [] };
  const keeps = scope.reopenKeeps;
  if (!keeps) return out;
  for (let at = 0; at < ids.length; at += size) {
    const chunk = ids.slice(at, at + size);
    try {
      const rows = (await db
        .selectFrom('ScanLabelItem as i')
        .select((eb) => [
          'i.id',
          eb
            .exists(
              eb
                .selectFrom('ScanLabelClaim as c')
                .select(sql`1`.as('one'))
                .whereRef('c.itemId', '=', 'i.id')
                .where('c.releasedAt', 'is', null)
                .where('c.expiresAt', '>', new Date(runStart))
            )
            .as('served'),
          ...Object.entries(keeps).map(([key, keep]) => imageKept(keep).as(key)),
        ])
        .where(sql<SqlBool>`i.id = ANY(${chunk}::int[])`)
        .where('i.status', '=', 'void')
        .where('i.voidReason', '=', scope.reason)
        .orderBy('i.id')
        .execute()) as unknown as ({ id: number; served: boolean } & Record<string, boolean>)[];
      const legs = (r: Record<string, boolean>) => Object.keys(keeps).filter((key) => r[key]);
      const targets = rows.filter((r) => r.served || legs(r).length > 0);
      if (!targets.length) continue;
      const reopened = new Set(
        (
          await db
            .updateTable('ScanLabelItem')
            .set({ status: 'open', voidReason: null })
            .where(sql<SqlBool>`id = ANY(${targets.map((r) => r.id)}::int[])`)
            .where('status', '=', 'void')
            .where('voidReason', '=', scope.reason)
            .returning('id')
            .execute()
        ).map((r) => r.id)
      );
      for (const r of targets) {
        if (!reopened.has(r.id)) continue;
        out.reopenedIds.push(r.id);
        if (r.served) out.reopenedServed++;
        for (const key of legs(r)) out.reopenedKept[key] = (out.reopenedKept[key] ?? 0) + 1;
      }
    } catch (e) {
      throw new ReopenFailed(
        `the post-commit reopen failed (${(e as Error).message}); the void is committed`,
        ids.slice(at),
        runStart
      );
    }
  }
  return out;
}

export const readVoidCounts = (db: Db, at?: number | IdRanges) =>
  readScopeCounts(db, BLOCKED_ELSEWHERE_SCOPE, at);
export const voidBlockedElsewhere = (db: Db, at?: number | IdRanges) =>
  voidScope(db, BLOCKED_ELSEWHERE_SCOPE, at);
export const runBlockedElsewhereVoid = (db: Kysely<DB>, opts: Parameters<typeof runScopeVoid>[2]) =>
  runScopeVoid(db, BLOCKED_ELSEWHERE_SCOPE, opts);
