import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kysely, PostgresDialect } from 'kysely';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { pgSeqStore } from '~/server/services/blocks/recipe-runs.origin-sig';

/**
 * The seq guard while another connection holds the row: the accept waits on that lock, then must
 * answer from the row as committed, not from the snapshot its statement started with. PGlite has one
 * connection and cannot race. Needs `APPDATA_TEST_DATABASE_URL` (the unit CI job's throwaway server);
 * the suite makes and drops its own database there.
 */
const URL_BASE = process.env.APPDATA_TEST_DATABASE_URL;
const DB_NAME = `recipe_seq_${process.pid}`;
const MIGRATION = 'packages/civitai-db-schema/prisma/migrations/20280105120000_recipe_run_seq';

describe.skipIf(!URL_BASE)('the seq guard against a concurrent writer of the same URN', () => {
  let holder: Client;
  let pool: Pool;
  let db: Kysely<DB>;

  beforeAll(async () => {
    const root = new Client({ connectionString: URL_BASE });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB_NAME}`);
    await root.end();

    const url = new URL(URL_BASE!);
    url.pathname = `/${DB_NAME}`;
    holder = new Client({ connectionString: url.toString() });
    await holder.connect();
    await holder.query(readFileSync(join(process.cwd(), MIGRATION, 'migration.sql'), 'utf8'));
    pool = new Pool({ connectionString: url.toString(), max: 3 });
    db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  }, 120_000);

  afterAll(async () => {
    await db?.destroy();
    await holder?.end();
  });

  beforeEach(async () => {
    await holder.query(`TRUNCATE "RecipeRunSeq"`);
  });

  /** Runs `write` in an open transaction, starts the accept, and commits once the accept waits on it. */
  async function acceptBehind(write: string, seq: string, rev: string) {
    await holder.query('BEGIN');
    await holder.query(write);
    const accepted = pgSeqStore(db).accept('u', seq, rev);
    for (let i = 0; ; i++) {
      const { rows } = await pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [DB_NAME]
      );
      if (rows.length) break;
      if (i > 200) throw new Error('the accept never waited on the held row');
      await new Promise((r) => setTimeout(r, 10));
    }
    await holder.query('COMMIT');
    return accepted;
  }

  it('accepts the (seq, rev) another connection just inserted for a new URN', async () => {
    const insert = `INSERT INTO "RecipeRunSeq" (urn, seq, rev) VALUES ('u', '5', 'r5')`;
    expect(await acceptBehind(insert, '5', 'r5')).toBe(true);
  });

  it('accepts the (seq, rev) another connection just advanced to', async () => {
    await holder.query(`INSERT INTO "RecipeRunSeq" (urn, seq, rev) VALUES ('u', '4', 'r4')`);
    const advance = `UPDATE "RecipeRunSeq" SET seq = '5', rev = 'r5' WHERE urn = 'u'`;
    expect(await acceptBehind(advance, '5', 'r5')).toBe(true);
  });

  it('still refuses the same seq with another rev, and a lower seq', async () => {
    const insert = `INSERT INTO "RecipeRunSeq" (urn, seq, rev) VALUES ('u', '5', 'r5')`;
    expect(await acceptBehind(insert, '5', 'other')).toBe(false);
    expect(await pgSeqStore(db).accept('u', '4', 'r4')).toBe(false);
  });
});
