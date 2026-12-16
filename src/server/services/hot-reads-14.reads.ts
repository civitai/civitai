import type { Prisma } from '@prisma/client';
import type { dbRead, dbWrite } from '~/server/db/client';
import { isPgInt4 } from '~/server/db/prisma-sql-kysely';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { int4Only, runHotRead13, type PrismaRawCall } from '~/server/services/hot-reads-13.reads';
import { createCachedFlagGate, readFliptSwitch } from '~/server/utils/otel-withspan-gate';

/**
 * The executor switch behind `kysely-hot-reads-14`: six more hot raw reads keep their `Prisma.sql`
 * statement and swap only who runs it, exactly as `kysely-hot-reads-13` does (the executor, and
 * what differs between Prisma's raw reads and the pg pools, are described in
 * `~/server/services/hot-reads-13.reads`, whose `runHotRead13` runs these too):
 *   - the user content count caches (`createUserContentCountCache` in ~/server/redis/caches),
 *   - the entity frame and event decoration cache fills (`cosmeticEntityCaches`,
 *     `eventDecorationEntityCaches`, both on the primary),
 *   - `getStickerBalances`,
 *   - `getModelPaidAccessGates`,
 *   - `getUserCollectionPermissionsByIds`.
 *
 * __tests__/hot-reads-14.kysely-parity.test.ts runs each statement through both executors against
 * one database and pins that the rows, and the JS type of every value, are equal.
 */

const readFlag = readFliptSwitch(() => FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_14);
let kyselyHotReads14 = createCachedFlagGate(readFlag);

/** Tests only: forget the cached flag read. */
export function resetHotReads14GateForTests() {
  kyselyHotReads14 = createCachedFlagGate(readFlag);
}

/** Whether `kysely-hot-reads-14` is on (read at most once per gate window). */
export function hotReads14On(): boolean {
  return kyselyHotReads14();
}

/**
 * Whether a read keyed by ONE caller-supplied int4 id (a user or viewer id; `undefined` or 0 when
 * there is none) goes to Kysely: the switch is on and the id fits int4. An id past int4 keeps the
 * read on Prisma, which answers it with no matching row where the pg pools would raise
 * "out of range".
 */
export function hotReads14OnForId(id: number | undefined): boolean {
  return hotReads14On() && (!id || isPgInt4(id));
}

/**
 * The rows of the statement `build(ids)` makes for caller-supplied int4 ids, on `db`.
 *
 * Off: `build(ids)` with every id it was given, through Prisma's `$queryRaw` called as `prismaCall`
 * (the reader's call, unchanged). On: ids past int4 are left out first (Prisma, binding them as
 * int8, matched no row for them; the pools would raise "out of range"), no statement runs when none
 * is left, and the rest goes through Kysely on the pool matching `db`.
 */
export function runHotRead14ForIds<T>(
  db: typeof dbRead | typeof dbWrite,
  ids: number[],
  build: (ids: number[]) => Prisma.Sql,
  prismaCall: PrismaRawCall
): Promise<T[]> {
  const kyselyOn = hotReads14On();
  if (!kyselyOn) return runHotRead13<T>(db, build(ids), false, prismaCall);
  const askedIds = int4Only(ids);
  if (!askedIds.length) return Promise.resolve([]);
  return runHotRead13<T>(db, build(askedIds), true, prismaCall);
}
