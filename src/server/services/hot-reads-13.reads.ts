import type { Prisma } from '@prisma/client';
import type { dbRead, dbWrite } from '~/server/db/client';
import { kyselyMatching } from '~/server/db/db-lag-helpers';
import { isPgInt4, queryPrismaSql } from '~/server/db/prisma-sql-kysely';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { createCachedFlagGate, readFliptSwitch } from '~/server/utils/otel-withspan-gate';

/**
 * The executor switch behind `kysely-hot-reads-13`: six hot raw reads keep their `Prisma.sql`
 * statement and swap only who runs it. Off, Prisma's `$queryRaw`, as before; on, `queryPrismaSql`
 * over the pg pool matching the Prisma client the read picked (the same text, each value the same
 * `$n` parameter).
 *
 * The readers: `getImageResources` (image.getResources), `imageResourcesCache`'s fill,
 * `queryContestCollectionItems`, `getImagesForModelVersion`, `hasEntityAccess` (both reads) and
 * `getImage`. __tests__/hot-reads-13.kysely-parity.test.ts runs each statement through both
 * executors against one database and pins that the rows, and the JS type of every value, are equal.
 *
 * What differs between the executors, and how each reader keeps the answer Prisma gave:
 *   - int8 and numeric: Prisma returns `bigint` and `Prisma.Decimal`, the pg pools `number`. None of
 *     these statements selects either; the parity suite pins that.
 *   - Binding. Prisma binds a JS integer as int8; the pg pools send it untyped, so Postgres reads it
 *     as the type its context asks for. An id past int4 against an int4 column then raises
 *     "out of range" where Prisma answered no row, so every caller-supplied id goes through
 *     `int4Only` first (a list keeps its in-range ids, which are all Prisma could match). And an
 *     untyped value with no typed context (inside `ARRAY[...]`) resolves to text, so a statement
 *     that builds one casts it on this path (`getImagesForModelVersion`).
 */

const readFlag = readFliptSwitch(() => FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_13);
let kyselyHotReads13 = createCachedFlagGate(readFlag);

/** Tests only: forget the cached flag read. */
export function resetHotReads13GateForTests() {
  kyselyHotReads13 = createCachedFlagGate(readFlag);
}

/** Whether `kysely-hot-reads-13` is on (read at most once per gate window). */
export function hotReads13On(): boolean {
  return kyselyHotReads13();
}

/** The ids an int4 column can hold: what Prisma's int8-bound comparison could ever match. */
export function int4Only(ids: number[]): number[] {
  return ids.filter(isPgInt4);
}

/**
 * How a reader called `$queryRaw` before the switch, kept on the off path so that path is unchanged
 * down to the call: as a tag (`'tag'`: `$queryRaw\`...\``) or with a `Prisma.Sql` (`'sql'`).
 */
export type PrismaRawCall = 'tag' | 'sql';

/**
 * The rows of `statement`: through `db.$queryRaw` when `kyselyOn` is false, called as the reader
 * always called it (`prismaCall`), else through Kysely on the pool matching `db` (the primary for
 * dbWrite, the replica otherwise). The caller reads the switch once (`hotReads13On`) and passes it,
 * so a reader that shaped its statement for one executor runs it on that executor.
 *
 * A tag call is replayed with the statement's flattened pieces: Prisma builds the same `Prisma.Sql`
 * from them (nested fragments are already inlined), so the text and parameters it sends are the
 * same. `raw` is what Prisma checks to accept an array as a template.
 */
export function runHotRead13<T>(
  db: typeof dbRead | typeof dbWrite,
  statement: Prisma.Sql,
  kyselyOn: boolean,
  prismaCall: PrismaRawCall
): Promise<T[]> {
  if (kyselyOn) return queryPrismaSql<T>(kyselyMatching(db), statement);
  if (prismaCall === 'sql') return db.$queryRaw<T[]>(statement);
  const strings = Object.assign([...statement.strings], {
    raw: [...statement.strings],
  }) as unknown as TemplateStringsArray;
  return db.$queryRaw<T[]>(strings, ...statement.values);
}
