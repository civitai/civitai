import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setEnv } from '~/__tests__/mocks/env.mock';

const { $query } = vi.hoisted(() => ({ $query: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: { $query } }));

const { findBlockedImageMatch } = await import('~/server/services/blocked-image-hash');

/** The ClickHouse functions the lookup calls, for running its own SQL on real rows in Postgres. */
const CLICKHOUSE_SHIM = `
  CREATE TABLE blocked_images (hash BIGINT, reason TEXT, disabled BOOLEAN, created_at TIMESTAMPTZ);
  CREATE TYPE entry AS (reason TEXT, disabled BOOLEAN);
  CREATE TYPE entry_rank AS (at TIMESTAMPTZ, live_csam BOOLEAN);
  CREATE TYPE newest_state AS (val entry, rank entry_rank);
  CREATE FUNCTION tuple(TEXT, BOOLEAN) RETURNS entry LANGUAGE sql AS 'SELECT ROW($1, $2)::entry';
  CREATE FUNCTION tuple(TIMESTAMPTZ, BOOLEAN) RETURNS entry_rank LANGUAGE sql
    AS 'SELECT ROW($1, $2)::entry_rank';
  CREATE FUNCTION newest_step(newest_state, entry, entry_rank) RETURNS newest_state LANGUAGE sql
    AS 'SELECT CASE WHEN ($1).rank IS NULL OR $3 > ($1).rank
        THEN ROW($2, $3)::newest_state ELSE $1 END';
  CREATE FUNCTION newest_final(newest_state) RETURNS entry LANGUAGE sql AS 'SELECT ($1).val';
  CREATE AGGREGATE argMax(entry, entry_rank)
    (SFUNC = newest_step, STYPE = newest_state, FINALFUNC = newest_final);
  CREATE FUNCTION bitXor(BIGINT, BIGINT) RETURNS BIGINT LANGUAGE sql AS 'SELECT $1 # $2';
  CREATE FUNCTION bitCount(BIGINT) RETURNS BIGINT LANGUAGE sql AS 'SELECT bit_count($1::bit(64))';
  CREATE FUNCTION toString(BIGINT) RETURNS TEXT LANGUAGE sql AS 'SELECT $1::text';
`;
const toPostgres = (sql: string) =>
  sql
    .replaceAll('tupleElement(newest, 1)', '(newest).reason')
    .replaceAll('tupleElement(newest, 2)', '(newest).disabled')
    .replace('AS entryHash', 'AS "entryHash"')
    .replace(/GROUP BY hash\s*\)/, 'GROUP BY hash) AS newest_rows');

let pg: PGlite;
beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(CLICKHOUSE_SHIM);
}, 60_000);

// Invented hashes: the lookup, one a bit away from it, one two bits away, and one far from it.
const LOOKUP = BigInt('-7113508249236581437');
const NEAR = String(LOOKUP ^ BigInt(1));
const FURTHER = String(LOOKUP ^ BigInt(3));
const FAR = String(~LOOKUP);

const list = (hash: string, reason: string, day: number, disabled = false) =>
  pg.query('INSERT INTO blocked_images VALUES ($1, $2, $3, $4)', [
    hash,
    reason,
    disabled,
    new Date(Date.UTC(2026, 0, day)),
  ]);

describe('findBlockedImageMatch over stored entries', () => {
  beforeEach(async () => {
    setEnv({ BLOCKED_IMAGE_HASH_CHECK: true });
    await pg.exec('TRUNCATE blocked_images');
    $query.mockReset();
    $query.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const { rows } = await pg.query(toPostgres(String.raw({ raw: strings }, ...values)));
      return rows;
    });
  });

  it('names an enabled entry near the hash, and none far from it', async () => {
    await list(FAR, 'TOS', 1);
    expect(await findBlockedImageMatch(LOOKUP)).toBeNull();
    await list(NEAR, 'TOS', 1);
    expect(await findBlockedImageMatch(LOOKUP)).toEqual({ hash: NEAR, reason: 'TOS' });
  });

  it('finds nothing once a newer row disables the entry', async () => {
    await list(NEAR, 'CSAM', 1);
    await list(NEAR, 'CSAM', 2, true);
    expect(await findBlockedImageMatch(LOOKUP)).toBeNull();
  });

  it('names the newest reason of an entry', async () => {
    await list(NEAR, 'CSAM', 1);
    await list(NEAR, 'TOS', 2);
    expect(await findBlockedImageMatch(LOOKUP)).toEqual({ hash: NEAR, reason: 'TOS' });
  });

  it('puts an entry that is now CSAM before a nearer one, and otherwise the nearest', async () => {
    await list(NEAR, 'TOS', 2);
    await list(FURTHER, 'CSAM', 1);
    expect(await findBlockedImageMatch(LOOKUP)).toEqual({ hash: FURTHER, reason: 'CSAM' });
    await list(FURTHER, 'TOS', 3);
    expect(await findBlockedImageMatch(LOOKUP)).toEqual({ hash: NEAR, reason: 'TOS' });
  });
});
