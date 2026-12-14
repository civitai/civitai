import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { delegateGrantReads } from '@civitai/db-queries/block-delegate';
import { reserveDelegateAttempt } from '~/server/services/blocks/delegate-ledger.service';
import { SYSTEM_CLIENT_OWNER_ID } from '~/server/services/blocks/runner-mint.service';

/**
 * Parallel reserves for one (user, delegate client) on a real Postgres: they must sum against the
 * offline cap, never each see the cap unspent. PGlite has one connection and cannot race. Needs
 * `APPDATA_TEST_DATABASE_URL` (the unit CI job's throwaway server); the suite makes and drops its
 * own database there. Ids are invented.
 */
const URL_BASE = process.env.APPDATA_TEST_DATABASE_URL;
const DB_NAME = `delegate_ledger_${process.pid}`;
const USER = 990000701;
const CLIENT = 'dcl_race';
const APP_BLOCK = 'apb_race';
const CAP = 100;
const AMOUNT = 15;
const PARALLEL = 10;
const NOW = new Date('2026-12-03T12:00:00Z');

describe.runIf(!!process.env.CI)('CI provides a real Postgres', () => {
  it('APPDATA_TEST_DATABASE_URL is set', () => {
    expect(URL_BASE, 'the unit job must set APPDATA_TEST_DATABASE_URL').toBeTruthy();
  });
});

const MIGRATIONS = ['20271204120000_recipe_runner_ledger', '20280103120000_block_delegate_mint'];

describe.skipIf(!URL_BASE)('parallel delegate reserves against one cap', () => {
  let admin: Client;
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
    admin = new Client({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`
      CREATE TABLE "User" (id int PRIMARY KEY);
      CREATE TABLE "OauthClient" (id text PRIMARY KEY, "userId" int, "isConfidential" boolean,
        "skipConsent" boolean, grants text[], "accessMode" text);
      CREATE TABLE app_blocks (id text PRIMARY KEY, app_id text, block_id text, status text);
      CREATE TABLE "OauthConsent" (id serial PRIMARY KEY, "userId" int, "clientId" text,
        "offlineGrantedAt" timestamp(3));
    `);
    for (const m of MIGRATIONS) {
      await admin.query(
        readFileSync(
          join(process.cwd(), `packages/civitai-db-schema/prisma/migrations/${m}/migration.sql`),
          'utf8'
        )
      );
    }
    await admin.query(`
      INSERT INTO "User" VALUES (${USER});
      INSERT INTO "OauthClient" VALUES
        ('${CLIENT}', ${SYSTEM_CLIENT_OWNER_ID}, true, false, '{authorization_code,refresh_token}', 'open');
      INSERT INTO app_blocks VALUES ('${APP_BLOCK}', 'app_race', 'blk_race', 'approved');
      INSERT INTO block_delegate_bindings (client_id, app_block_id, created_by_user_id)
        VALUES ('${CLIENT}', '${APP_BLOCK}', 1);
      INSERT INTO "OauthConsent" ("userId", "clientId", "offlineGrantedAt", "offlineBuzzLimit", "offlineBuzzPeriod")
        VALUES (${USER}, '${CLIENT}', '2026-12-01 00:00:00', ${CAP}, 'week');
    `);
    pool = new Pool({ connectionString: url.toString(), max: PARALLEL + 2 });
    db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  }, 120_000);

  afterAll(async () => {
    await db?.destroy();
    await admin?.end();
  });

  beforeEach(async () => {
    await admin.query(`TRUNCATE block_delegate_attempts`);
  });

  const used = () =>
    delegateGrantReads(db).capUsed(USER, CLIENT, new Date(NOW.getTime() - 7 * 86_400_000));

  it(`admits ${Math.floor(
    CAP / AMOUNT
  )} of ${PARALLEL} parallel reserves of ${AMOUNT} under a cap of ${CAP}`, async () => {
    const results = await Promise.all(
      Array.from({ length: PARALLEL }, () =>
        reserveDelegateAttempt(db, {
          userId: USER,
          clientId: CLIENT,
          appBlockId: APP_BLOCK,
          amount: AMOUNT,
          now: NOW,
        })
      )
    );
    expect(results.filter((r) => r.ok)).toHaveLength(6);
    expect(results.filter((r) => !r.ok && r.refusal === 'cap')).toHaveLength(4);
    expect(await used()).toBe(90);
  });

  /**
   * The control: the same read-then-insert with no row lock, each reader pausing between its read
   * and its insert. Without the lock the readers all see the cap unspent and over-admit, so the
   * test above passing is the lock's doing, not the scheduler's.
   */
  it('without the row lock, the same reserves over-admit', async () => {
    const unlocked = () =>
      db.transaction().execute(async (trx) => {
        const spent = await delegateGrantReads(trx).capUsed(USER, CLIENT, new Date(0));
        await sql`SELECT pg_sleep(0.2)`.execute(trx);
        if (spent + AMOUNT > CAP) return false;
        await sql`
          INSERT INTO block_delegate_attempts
            (attempt_id, user_id, delegate_client_id, app_block_id, state, reserved_amount)
          VALUES (${`dat_${Math.random()}`}, ${USER}, ${CLIENT}, ${APP_BLOCK}, 'reserved', ${AMOUNT})`.execute(
          trx
        );
        return true;
      });
    const admitted = (await Promise.all(Array.from({ length: PARALLEL }, unlocked))).filter(
      Boolean
    );
    expect(admitted.length).toBeGreaterThan(6);
    expect(await used()).toBeGreaterThan(CAP);
  });
});
