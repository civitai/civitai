import type { Prisma } from '@prisma/client';

/**
 * A Prisma.sql fragment as text with its bind parameters written in, for SQL stored and run later
 * with no values (a cosmetic's `availableQuery` goes through `$queryRawUnsafe`). Only safe integers and
 * booleans are inlined; anything else, strings included, throws, so no quoting is ever needed.
 */
export function inlineSqlValues(sql: Prisma.Sql): string {
  return sql.text.replace(/\$(\d+)/g, (_, n: string) => {
    const value: unknown = sql.values[Number(n) - 1];
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
    throw new Error(`cannot inline $${n} (${typeof value}) into stored SQL`);
  });
}
