import { readFileSync } from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type { StampUnstampedResult } from '~/server/services/apps/doc-store';
import {
  reserveStampBackfillRuns,
  resumeStampBackfillRuns,
} from '~/server/services/apps/storage-stamp-backfill.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * The stamp-backfill run SQL against a REAL Postgres (PGlite), with the REAL manual-apply
 * `migration.sql`: the reservation (and its reopening of a finished sweep), the claim/save pair and
 * the sweep's rotation of paused rows. The canonical db mock's `$queryRaw` is routed to the
 * database; the app list, the flag, the unstamped check, the store and the history are passed in
 * or stubbed. Expected values are literals read back from the table.
 */

const MIGRATION = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations/20271230120000_app_storage_stamp_backfill_runs/migration.sql'
);

const APP = 'ab_STAMPSQL_1';
const OFF_APP = 'ab_STAMPSQL_2';
const OFF_APPS = ['ab_STAMPSQL_3', 'ab_STAMPSQL_4', 'ab_STAMPSQL_5'];
const manifest = {
  storage: { collections: { cards: { visibility: 'private' }, notes: { visibility: 'private' } } },
};

let db: PGlite;

async function rows() {
  return (
    await db.query<Record<string, unknown>>(
      `SELECT app_block_id, collection, status, scanned, stamped, skipped, raced, failures,
              attempts, last_error, claim_token IS NOT NULL AS claimed
       FROM app_storage_stamp_backfill_runs ORDER BY app_block_id, collection`
    )
  ).rows;
}

const onePage = () => ({
  stampUnstampedDocuments: vi.fn(
    async (): Promise<StampUnstampedResult> => ({
      scanned: 5,
      stamped: 4,
      skipped: 0,
      raced: 1,
      failures: [],
      next: null,
    })
  ),
});

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE TABLE app_blocks (id TEXT PRIMARY KEY);`);
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  // Idempotent: a second application is a no-op, not an error.
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  await db.query(`INSERT INTO app_blocks (id) VALUES ($1), ($2), ($3), ($4), ($5)`, [
    APP,
    OFF_APP,
    ...OFF_APPS,
  ]);
});
afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await db.exec(`DELETE FROM app_storage_stamp_backfill_runs;`);
  const pg = pgliteRaw(db);
  dbMock.dbWrite.$queryRaw.mockImplementation(pg.queryRaw as never);
  dbMock.dbRead.appBlock.findMany.mockResolvedValue([
    { id: APP, manifest },
    { id: OFF_APP, manifest },
  ] as never);
});

describe('reserveStampBackfillRuns on a real database', () => {
  it('opens one pending row per collection; an open row is left, and only what it opened is counted', async () => {
    expect(await reserveStampBackfillRuns(APP, ['notes', 'cards'])).toBe(2);
    expect(await reserveStampBackfillRuns(APP, ['cards'])).toBe(0);
    expect((await rows()).map((r) => [r.collection, r.status])).toEqual([
      ['cards', 'pending'],
      ['notes', 'pending'],
    ]);
  });

  it('🔴 a FINISHED sweep is reopened as a fresh pending one; a failed row is left', async () => {
    await reserveStampBackfillRuns(APP, ['cards', 'notes']);
    await db.exec(`
      UPDATE app_storage_stamp_backfill_runs SET status = 'completed', scanned = 9, stamped = 8,
        raced = 1, claim_token = 'old', finished_at = now() WHERE collection = 'cards';
      UPDATE app_storage_stamp_backfill_runs SET status = 'failed', attempts = 5
        WHERE collection = 'notes';
    `);
    expect(await reserveStampBackfillRuns(APP, ['cards', 'notes'])).toBe(1);
    expect(
      (await rows()).map((r) => [r.collection, r.status, r.scanned, r.raced, r.attempts, r.claimed])
    ).toEqual([
      ['cards', 'pending', 0, 0, 0, false],
      ['notes', 'failed', 0, 0, 5, false],
    ]);
  });
});

describe('resumeStampBackfillRuns on a real database', () => {
  it('🔴 opens and runs only the flagged apps’ collections holding unstamped documents, and saves each page', async () => {
    const store = onePage();
    const result = await resumeStampBackfillRuns({
      isOn: async (app) => app === APP,
      hasUnstamped: async (_app, collection) => collection === 'cards',
      store,
      readApproved: async () => [],
    });
    expect(result).toEqual({ reserved: 1, advanced: 1, paused: 0, tableMissing: false });
    expect(await rows()).toEqual([
      {
        app_block_id: APP,
        collection: 'cards',
        status: 'completed',
        scanned: 5,
        stamped: 4,
        skipped: 0,
        raced: 1,
        failures: [],
        attempts: 0,
        last_error: null,
        claimed: true,
      },
    ]);
  });

  it('🔴 STANDING: a finished row is swept again while its collection still holds an unstamped document (the raced one), and not once it holds none', async () => {
    const store = onePage();
    const opts = {
      isOn: async (app: string) => app === APP,
      store,
      readApproved: async () => [],
    };
    let unstamped = true;
    const hasUnstamped = async () => unstamped;
    await resumeStampBackfillRuns({ ...opts, hasUnstamped });
    expect(await resumeStampBackfillRuns({ ...opts, hasUnstamped })).toEqual({
      reserved: 2,
      advanced: 2,
      paused: 0,
      tableMissing: false,
    });
    unstamped = false;
    expect(await resumeStampBackfillRuns({ ...opts, hasUnstamped })).toEqual({
      reserved: 0,
      advanced: 0,
      paused: 0,
      tableMissing: false,
    });
    expect(store.stampUnstampedDocuments).toHaveBeenCalledTimes(4);
  });

  it('🔴 rows of apps with the flag off never starve a flagged one: each is touched and rotated behind it', async () => {
    // Three paused rows, older than the flagged one, and a batch of two.
    for (const app of OFF_APPS) await reserveStampBackfillRuns(app, ['cards']);
    await reserveStampBackfillRuns(APP, ['cards']);
    await db.exec(`UPDATE app_storage_stamp_backfill_runs SET created_at = now() - interval '1 day'
      WHERE app_block_id <> '${APP}'`);
    dbMock.dbRead.appBlock.findMany.mockResolvedValue([] as never);
    const store = onePage();
    const tick = () =>
      resumeStampBackfillRuns({
        limit: 2,
        isOn: async (app) => app === APP,
        store,
        readApproved: async () => [],
      });
    const ticks = [await tick(), await tick()];
    expect(ticks.map((t) => [t.advanced, t.paused])).toEqual([
      [0, 2],
      [1, 1],
    ]);
    expect((await rows()).map((r) => [r.app_block_id, r.status, r.claimed])).toEqual([
      [APP, 'completed', true],
      [OFF_APPS[0], 'pending', false],
      [OFF_APPS[1], 'pending', false],
      [OFF_APPS[2], 'pending', false],
    ]);
  });

  it('a missing table is nothing to do', async () => {
    await db.exec(`ALTER TABLE app_storage_stamp_backfill_runs RENAME TO stamp_runs_aside`);
    try {
      expect(
        await resumeStampBackfillRuns({
          isOn: async () => true,
          hasUnstamped: async () => true,
          store: onePage(),
        })
      ).toEqual({ reserved: 0, advanced: 0, paused: 0, tableMissing: true });
    } finally {
      await db.exec(`ALTER TABLE stamp_runs_aside RENAME TO app_storage_stamp_backfill_runs`);
    }
  });
});
