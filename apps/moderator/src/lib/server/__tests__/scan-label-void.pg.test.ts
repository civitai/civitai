import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { DB } from '@civitai/db-schema/kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `runBlockedElsewhereVoid` against a real Postgres server, for what PGlite cannot show: a second
 * session writing to the queue while the void runs. Moderators keep voting during a prod run.
 */

// Same fallback as page-access-lock.pg.test.ts: the app unit tests job may set only the runner's URL.
const SERVER_ENV = process.env.MODERATOR_TEST_DATABASE_URL
  ? 'MODERATOR_TEST_DATABASE_URL'
  : 'ASSISTANT_RUNNER_TEST_DATABASE_URL';
const SERVER_URL = process.env[SERVER_ENV];
const describePg = SERVER_URL ? describe : describe.skip;
if (process.env.CI && !SERVER_URL)
  throw new Error('MODERATOR_TEST_DATABASE_URL (or its fallback) is not set in CI');

vi.mock('../db', () => ({ dbRead: null, dbWrite: null }));
const { preCutoffScope, runBlockedElsewhereVoid, runScopeVoid, VoidAborted } = await import(
  '../scan-label-void'
);
const { applyCsamReportListing } = await import('@civitai/shared/csam-report-listing-harness');

const HERE = dirname(fileURLToPath(import.meta.url));
const migration = (name: string) =>
  readFileSync(
    join(
      HERE,
      `../../../../../../packages/civitai-db-schema/prisma/migrations/${name}/migration.sql`
    ),
    'utf8'
  );

describePg('runBlockedElsewhereVoid while another session writes to the queue', () => {
  const name = `mod_scan_void_${randomBytes(4).toString('hex')}`;
  let server: pg.Pool;
  let run: pg.Pool;
  let other: pg.Pool;
  let db: Kysely<DB>;
  let nextImage = 1;

  beforeAll(async () => {
    console.info(`[scan-label-void.pg] Postgres from ${SERVER_ENV}`);
    server = new pg.Pool({ connectionString: SERVER_URL, max: 1 });
    await server.query(`CREATE DATABASE "${name}"`);
    const url = new URL(SERVER_URL!);
    url.pathname = `/${name}`;
    run = new pg.Pool({ connectionString: url.toString(), max: 1 });
    other = new pg.Pool({ connectionString: url.toString(), max: 1 });
    // afterAll's DROP ... WITH (FORCE) terminates any client still closing (57P01). An idle
    // client's error reaches its pool, which throws it uncaught without a listener.
    for (const pool of [run, other]) pool.on('error', () => undefined);
    db = new Kysely<DB>({ dialect: new PostgresDialect({ pool: run }) });
    await other.query(`
      CREATE TABLE "User" (
        "id" INTEGER PRIMARY KEY, "username" TEXT, "isModerator" BOOLEAN NOT NULL DEFAULT true
      );
      CREATE TABLE "Image" (
        "id" INTEGER PRIMARY KEY, "url" TEXT NOT NULL DEFAULT 'u', "pHash" BIGINT,
        "ingestion" TEXT NOT NULL DEFAULT 'Scanned', "needsReview" TEXT, "blockedFor" TEXT,
        "metadata" JSONB
      );
    `);
    for (const m of [
      '20261022130000_scan_label_queue',
      '20261022140000_scan_label_outcomes',
      '20261128120000_scan_label_claim_token',
      '20261230140000_scan_label_csam_hold',
      '20271208120000_scan_label_claim_released',
    ])
      await other.query(migration(m));
  });

  afterAll(async () => {
    await db?.destroy();
    await other?.end();
    await server?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await server?.end();
  });

  /** One open item on its own image; from the other session, so it is committed at once. */
  const seed = async (ingestion: 'Scanned' | 'Blocked') => {
    const imageId = nextImage++;
    await other.query(`INSERT INTO "Image" ("id", "ingestion") VALUES ($1, $2)`, [
      imageId,
      ingestion,
    ]);
    const { rows } = await other.query<{ id: number }>(
      `INSERT INTO "ScanLabelItem" ("imageId", "firstFlaggedAt", "status", "votes", "blockVotes")
       VALUES ($1, now(), 'open', 0, 0) RETURNING id`,
      [imageId]
    );
    return rows[0].id;
  };
  const statusOf = async (id: number) =>
    (await other.query(`SELECT "status" FROM "ScanLabelItem" WHERE id = $1`, [id])).rows[0]
      .status as string;

  let live: number;
  let blocked: number[];

  beforeEach(async () => {
    await other.query(`TRUNCATE "ScanLabelItem" CASCADE`);
    live = await seed('Scanned');
    blocked = [await seed('Blocked'), await seed('Blocked')];
  });

  // The two shapes that stopped the first prod dry runs: an item arriving and an item leaving.
  it('keeps every check exact while items arrive and leave the queue mid-run', async () => {
    let arrivals: number[] = [];
    const report = await runBlockedElsewhereVoid(db, {
      apply: false,
      beforeVoid: async () => {
        arrivals = [await seed('Scanned'), await seed('Blocked')];
        await other.query(`UPDATE "ScanLabelItem" SET "status" = 'decided' WHERE id = $1`, [live]);
      },
    });
    expect(report.checks).toEqual({
      voidedAllInScope: true,
      voidedSubsetOfStart: true,
      controlUnchanged: true,
      pendingBlockUnchanged: true,
      keptUnchanged: true,
      openDroppedByVoided: true,
      voidedCountRose: true,
    });
    expect(report.voidedIds).toEqual(blocked);
    expect(report.voidedIds).not.toContain(arrivals[1]);
  });

  it('commits when nothing it voids changes, and leaves a late arrival for the next run', async () => {
    let arrival = 0;
    const report = await runBlockedElsewhereVoid(db, {
      apply: true,
      expected: 2,
      beforeVoid: async () => {
        arrival = await seed('Blocked');
      },
    });
    expect(report.voided).toBe(2);
    expect(await Promise.all(blocked.map(statusOf))).toEqual(['void', 'void']);
    expect(await statusOf(arrival)).toBe('open');
  });

  it('fails with a serialization error, writing nothing, when a vote lands on an item it voids', async () => {
    const err = await runBlockedElsewhereVoid(db, {
      apply: true,
      expected: 2,
      beforeVoid: async () => {
        await other.query(`UPDATE "ScanLabelItem" SET "votes" = "votes" + 1 WHERE id = $1`, [
          blocked[0],
        ]);
      },
    }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(VoidAborted);
    expect((err as { code?: string }).code).toBe('40001');
    expect(await Promise.all(blocked.map(statusOf))).toEqual(['open', 'open']);
  });
});

describePg('the pre-cutoff void against what its snapshot cannot see', () => {
  const name = `mod_scan_precutoff_${randomBytes(4).toString('hex')}`;
  let server: pg.Pool;
  let run: pg.Pool;
  let other: pg.Pool;
  let db: Kysely<DB>;

  beforeAll(async () => {
    server = new pg.Pool({ connectionString: SERVER_URL, max: 1 });
    await server.query(`CREATE DATABASE "${name}"`);
    const url = new URL(SERVER_URL!);
    url.pathname = `/${name}`;
    run = new pg.Pool({ connectionString: url.toString(), max: 1 });
    other = new pg.Pool({ connectionString: url.toString(), max: 1 });
    for (const pool of [run, other]) pool.on('error', () => undefined);
    db = new Kysely<DB>({ dialect: new PostgresDialect({ pool: run }) });
    await other.query(`
      CREATE TABLE "User" (
        "id" INTEGER PRIMARY KEY, "username" TEXT, "isModerator" BOOLEAN NOT NULL DEFAULT true
      );
      CREATE TABLE "Image" (
        "id" INTEGER PRIMARY KEY, "url" TEXT NOT NULL DEFAULT 'u', "pHash" BIGINT,
        "ingestion" TEXT NOT NULL DEFAULT 'Scanned', "needsReview" TEXT, "blockedFor" TEXT,
        "nsfwLevel" INTEGER DEFAULT 2, "minor" BOOLEAN NOT NULL DEFAULT false, "metadata" JSONB
      );
      CREATE TYPE "BlockImageReason" AS ENUM ('Ownership', 'CSAM', 'TOS');
      CREATE TABLE "BlockedImage" ("hash" BIGINT PRIMARY KEY, "reason" "BlockImageReason" NOT NULL);
      CREATE TABLE "CsamReport" (
        "id" SERIAL PRIMARY KEY, "userId" INTEGER, "details" JSONB, "images" JSONB NOT NULL DEFAULT '[]'
      );
    `);
    for (const m of [
      '20261022130000_scan_label_queue',
      '20261022140000_scan_label_outcomes',
      '20261128120000_scan_label_claim_token',
      '20261230140000_scan_label_csam_hold',
      '20261231170000_scan_label_school_nsfw_reason',
      '20271208120000_scan_label_claim_released',
    ])
      await other.query(migration(m));
    await applyCsamReportListing((text) => other.query(text).then(() => undefined));
    await other.query(`INSERT INTO "User" VALUES (1, 'a')`);
  });

  afterAll(async () => {
    await db?.destroy();
    await other?.end();
    await server?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await server?.end();
  });

  const item = async (imageId: number) => {
    await other.query(`INSERT INTO "Image" ("id") VALUES ($1)`, [imageId]);
    const { rows } = await other.query<{ id: number }>(
      `INSERT INTO "ScanLabelItem" ("imageId", "lane", "firstFlaggedAt", "status", "votes", "blockVotes")
       VALUES ($1, 'flagged', '2026-11-20T08:00:00Z', 'open', 0, 0) RETURNING id`,
      [imageId]
    );
    return rows[0].id;
  };

  it('reopens, after the commit, a card served and an image kept while it ran', async () => {
    const served = await item(1);
    const kept = await item(2);
    const stale = await item(3);
    const report = await runScopeVoid(db, preCutoffScope(new Date('2026-12-01T19:54:00Z')), {
      apply: true,
      expected: 3,
      beforeVoid: async () => {
        await other.query(
          `INSERT INTO "ScanLabelClaim" ("itemId", "userId", "expiresAt") VALUES ($1, 1, now() + interval '5 minutes')`,
          [served]
        );
        await other.query(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 2`);
      },
    });
    expect(report.voided).toBe(3);
    expect(Object.values(report.checks).every(Boolean)).toBe(true);
    expect(report.reopened).toEqual({
      reopenedServed: 1,
      reopenedKept: { keptCsamNeedsReview: 1 },
      reopenedIds: [served, kept],
    });
    const { rows } = await other.query(
      `SELECT id, status, "voidReason" FROM "ScanLabelItem" WHERE id = ANY($1) ORDER BY id`,
      [[served, kept, stale]]
    );
    expect(rows).toEqual([
      { id: served, status: 'open', voidReason: null },
      { id: kept, status: 'open', voidReason: null },
      { id: stale, status: 'void', voidReason: 'pre-cutoff' },
    ]);
  });
});
