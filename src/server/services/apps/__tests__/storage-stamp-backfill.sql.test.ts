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
 * `migration.sql`: the reservation, the claim/save pair and the sweep. The canonical db mock's
 * `$queryRaw` is routed to the database; the app list, the flag, the store and the history are
 * passed in or stubbed. Expected values are literals read back from the table.
 */

const MIGRATION = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations/20271230120000_app_storage_stamp_backfill_runs/migration.sql'
);

const APP = 'ab_STAMPSQL_1';
const OFF_APP = 'ab_STAMPSQL_2';
const manifest = {
  storage: { collections: { cards: { visibility: 'private' }, notes: { visibility: 'private' } } },
};

let db: PGlite;

async function rows() {
  return (
    await db.query<Record<string, unknown>>(
      `SELECT app_block_id, collection, window_minutes, status, scanned, stamped, skipped, raced,
              failures, attempts, last_error, claim_token IS NOT NULL AS claimed
       FROM app_storage_stamp_backfill_runs ORDER BY app_block_id, collection`
    )
  ).rows;
}

const onePage = () => ({
  stampUnstampedDocuments: vi.fn(
    async (): Promise<StampUnstampedResult> => ({
      scanned: 5,
      stamped: 4,
      skipped: 1,
      raced: 0,
      failures: [{ scopeUid: 0, key: 'k9', code: 'approval_window' }],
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
  await db.query(`INSERT INTO app_blocks (id) VALUES ($1), ($2)`, [APP, OFF_APP]);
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
  it('records one pending run per collection, once', async () => {
    await reserveStampBackfillRuns(APP, ['notes', 'cards']);
    await reserveStampBackfillRuns(APP, ['cards']);
    expect((await rows()).map((r) => [r.collection, r.window_minutes, r.status])).toEqual([
      ['cards', 15, 'pending'],
      ['notes', 15, 'pending'],
    ]);
  });
});

describe('resumeStampBackfillRuns on a real database', () => {
  it('🔴 reserves and runs only the apps with the flag on, and saves what each page did', async () => {
    const store = onePage();
    const result = await resumeStampBackfillRuns({
      isOn: async (app) => app === APP,
      store,
      readApproved: async () => [],
    });
    expect(result).toEqual({ reserved: 2, advanced: 2, tableMissing: false });
    expect(await rows()).toEqual([
      {
        app_block_id: APP,
        collection: 'cards',
        window_minutes: 15,
        status: 'completed_with_skips',
        scanned: 5,
        stamped: 4,
        skipped: 1,
        raced: 0,
        failures: [{ scopeUid: 0, key: 'k9', code: 'approval_window' }],
        attempts: 0,
        last_error: null,
        claimed: true,
      },
      {
        app_block_id: APP,
        collection: 'notes',
        window_minutes: 15,
        status: 'completed_with_skips',
        scanned: 5,
        stamped: 4,
        skipped: 1,
        raced: 0,
        failures: [{ scopeUid: 0, key: 'k9', code: 'approval_window' }],
        attempts: 0,
        last_error: null,
        claimed: true,
      },
    ]);
    // A finished run is not run again.
    expect(
      await resumeStampBackfillRuns({
        isOn: async (app) => app === APP,
        store,
        readApproved: async () => [],
      })
    ).toEqual({ reserved: 2, advanced: 0, tableMissing: false });
    expect(store.stampUnstampedDocuments).toHaveBeenCalledTimes(2);
  });

  it('🔴 a run whose app is turned off is left pending, never claimed', async () => {
    await reserveStampBackfillRuns(OFF_APP, ['cards']);
    const store = onePage();
    await resumeStampBackfillRuns({ isOn: async () => false, store, readApproved: async () => [] });
    expect((await rows()).map((r) => [r.status, r.claimed])).toEqual([['pending', false]]);
    expect(store.stampUnstampedDocuments).not.toHaveBeenCalled();
  });

  it('a missing table is nothing to do', async () => {
    await db.exec(`ALTER TABLE app_storage_stamp_backfill_runs RENAME TO stamp_runs_aside`);
    try {
      expect(await resumeStampBackfillRuns({ isOn: async () => true, store: onePage() })).toEqual({
        reserved: 0,
        advanced: 0,
        tableMissing: true,
      });
    } finally {
      await db.exec(`ALTER TABLE stamp_runs_aside RENAME TO app_storage_stamp_backfill_runs`);
    }
  });
});
