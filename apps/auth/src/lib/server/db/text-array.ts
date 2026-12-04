import { sql, type RawBuilder } from 'kysely';

/**
 * `column = values` for a text[] column. Kysely compiles `.where(column, '=', array)` to `= ($1, $2, …)`,
 * a list of bare strings that Postgres cannot read as an array; this sends the array as one parameter.
 */
export function textArrayEquals(column: string, values: readonly string[]): RawBuilder<boolean> {
  return sql<boolean>`${sql.ref(column)} = ${sql.val(values)}::text[]`;
}
