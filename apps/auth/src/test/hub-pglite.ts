import { createRequire } from 'node:module';
import type { PGlite } from '@electric-sql/pglite';
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
} from 'kysely';
import pg from 'pg';
import { hubTypes } from '$lib/server/db/utc';

// pg ships no types for it.
const { prepareValue } = createRequire(import.meta.url)('pg/lib/utils.js') as {
  prepareValue: (value: unknown) => unknown;
};

/**
 * A Kysely client over PGlite that binds and parses `timestamp` as the hub's pg pool does: a Date
 * parameter goes through pg's own serializer and a `timestamp` value comes back through the pool's
 * parser. `pool: 'pg-default'` uses pg's parser instead, as the pool did before `hubTypes`.
 */
export function hubPglite<DB>(pglite: PGlite, pool: 'hub' | 'pg-default' = 'hub'): Kysely<DB> {
  const TIMESTAMP = pg.types.builtins.TIMESTAMP;
  const types = pool === 'hub' ? hubTypes : pg.types;
  const parseTimestamp = types.getTypeParser(TIMESTAMP, 'text') as (value: string) => unknown;
  const connection: DatabaseConnection = {
    async executeQuery(compiled) {
      const params = compiled.parameters.map((p) => (p instanceof Date ? prepareValue(p) : p));
      const result = await pglite.query(compiled.sql, params, {
        parsers: { [TIMESTAMP]: parseTimestamp },
      });
      return { rows: result.rows as never[], numAffectedRows: BigInt(result.affectedRows ?? 0) };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not streamed');
    },
  };
  const noop = async () => undefined;
  return new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: noop,
        acquireConnection: async () => connection,
        beginTransaction: noop,
        commitTransaction: noop,
        rollbackTransaction: noop,
        releaseConnection: noop,
        destroy: noop,
      }),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}
