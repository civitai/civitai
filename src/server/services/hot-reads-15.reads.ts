import { isPgInt4 } from '~/server/db/prisma-sql-kysely';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { createCachedFlagGate, readFliptSwitch } from '~/server/utils/otel-withspan-gate';

/**
 * The executor switch behind `kysely-hot-reads-15`: the review list reads keep their `Prisma.sql`
 * statement and swap only who runs it, exactly as `kysely-hot-reads-13` and `-14` do (the executor,
 * and what differs between Prisma's raw reads and the pg pools, are described in
 * `~/server/services/hot-reads-13.reads`, whose `runHotRead13` runs these too):
 *   - `getPagedResourceReviews`: its exact COUNT, its page, and the page's image counts,
 *   - `getRecommendedBy`.
 * All four read on the replica (dbRead, kyselyRead when on).
 *
 * __tests__/hot-reads-15.kysely-parity.test.ts runs each statement through both executors against
 * one database and pins that the rows, and the JS type of every value, are equal.
 */

const readFlag = readFliptSwitch(() => FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_15);
let kyselyHotReads15 = createCachedFlagGate(readFlag);

/** Tests only: forget the cached flag read. */
export function resetHotReads15GateForTests() {
  kyselyHotReads15 = createCachedFlagGate(readFlag);
}

/** Whether `kysely-hot-reads-15` is on (read at most once per gate window). */
export function hotReads15On(): boolean {
  return kyselyHotReads15();
}

/**
 * Whether a read goes to Kysely: the switch is on, every caller-supplied int4 value in `ids` (a
 * model, version or viewer id, a browsing level; `undefined` when there is none) fits int4,
 * and every LIMIT/OFFSET in `bounds` is a safe integer.
 *
 * An id past int4, or one that is not an integer, keeps the read on Prisma: Prisma binds it as
 * int8 or float8 and matches no row, where the pg pools send it untyped and Postgres raises
 * "out of range" or "invalid input syntax". A LIMIT or OFFSET that is not a safe integer stays on
 * Prisma too, so whatever Prisma answered for it (the paged list's `limit` and `page` are not
 * schema-checked as integers) is still what the caller gets.
 */
export function hotReads15OnFor(ids: (number | undefined)[], bounds: number[] = []): boolean {
  return (
    hotReads15On() &&
    ids.every((id) => id === undefined || isPgInt4(id)) &&
    bounds.every((bound) => Number.isSafeInteger(bound))
  );
}
