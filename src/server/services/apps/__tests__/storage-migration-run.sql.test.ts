import { readFileSync } from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as FliptClientModule from '~/server/flipt/client';

/** App block ids the operator hold flag resolves ON for (entityId = the app block id). */
const { heldApps, serveTimeApps, mockIsFlipt } = vi.hoisted(() => ({
  heldApps: new Set<string>(),
  /** App block ids `app-blocks-storage-serve-time` resolves ON for. */
  serveTimeApps: new Set<string>(),
  mockIsFlipt: vi.fn<(flag: string, entityId?: string, context?: unknown) => Promise<boolean>>(),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClientModule>()),
  isFlipt: (flag: string, entityId?: string, context?: unknown) =>
    mockIsFlipt(flag, entityId, context),
  // The fail-closed reads (`readAppFlag`) answer as the same flags do (context `{}`, as Flipt's).
  readFliptBoolean: (flag: string, entityId?: string) => mockIsFlipt(flag, entityId, undefined),
}));

/** The one case that reaches a page sets this; every other case never does. */
const pageStub = vi.hoisted(() => ({
  migrate: null as null | ((...args: unknown[]) => Promise<unknown>),
}));
vi.mock('~/server/services/apps/doc-store-maintenance.instance', () => ({
  getDocStoreMaintenance: () => ({
    migrateDocuments: (...args: unknown[]) => {
      if (!pageStub.migrate) throw new Error('these cases never reach a page');
      return pageStub.migrate(...args);
    },
  }),
}));

const {
  buildingIndexesFor,
  closeStorageMigrationRunsForRequest,
  isIndexBackfillOn,
  planIndexRebuilds,
  reindexHistory,
  reserveStorageMigrationRuns,
  resumeStorageMigrationRuns,
  runStorageMigrationsForRequest,
  startStorageMigrationsOnApprove,
} = await import('~/server/services/apps/storage-migration-run.service');

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * The migration-run SQL against a REAL Postgres (PGlite), with the REAL manual-apply
 * `migration.sql`: every raw statement of `storage-migration-run.service.ts` that the other suites
 * only see through a mocked `$queryRaw` — the approve gate's lock, join and reservation, the
 * claim/save pair, the cap cleanup and the close. The canonical db mock's raw methods are routed to
 * the database (`pgliteRaw`, the parameterised statement Prisma would send), and `$transaction`
 * runs its callback inside a real BEGIN/COMMIT, so `SET LOCAL` and `pg_advisory_xact_lock` run as
 * in production. Only the two Prisma model reads `loadTarget` makes stay mocked.
 *
 * Expected values are literals read back from the table.
 */

const MIGRATION = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations/20261221120000_app_storage_migration_runs/migration.sql'
);

const APP = 'apb_SQL1';
const SLUG = 'card-app';
const RUN_MANIFEST = {
  storage: {
    collections: {
      cards: { visibility: 'private', schema: { type: 'object', required: ['status'] } },
      notes: { visibility: 'private' },
    },
  },
};

let db: PGlite;

/** The rows of the runs table, as the assertions read them. */
async function rows() {
  return (
    await db.query<Record<string, unknown>>(
      `SELECT publish_request_id, collection, status, attempts, claim_token
       FROM app_storage_migration_runs ORDER BY publish_request_id, collection`
    )
  ).rows;
}

async function insertRequest(id: string, manifest: unknown, status = 'approved') {
  await db.query(
    `INSERT INTO app_block_publish_requests (id, slug, status, manifest, reviewed_at)
     VALUES ($1, $2, $3, $4::jsonb, now())`,
    [id, SLUG, status, JSON.stringify(manifest)]
  );
}

/** One run row, with the fields a case sets. */
async function insertRun(r: {
  request: string;
  collection: string;
  status: string;
  attempts?: number;
  token?: string | null;
  heartbeatMinutesAgo?: number | null;
  app?: string;
}) {
  await db.query(
    `INSERT INTO app_storage_migration_runs
       (publish_request_id, collection, app_block_id, ops, status, attempts, claim_token, heartbeat_at)
     VALUES ($1, $2, $3, '[]'::jsonb, $4, $5, $6,
       CASE WHEN $7::int IS NULL THEN NULL ELSE now() - make_interval(mins => $7::int) END)`,
    [
      r.request,
      r.collection,
      r.app ?? APP,
      r.status,
      r.attempts ?? 0,
      r.token ?? null,
      r.heartbeatMinutesAgo ?? null,
    ]
  );
}

beforeAll(async () => {
  db = new PGlite();
  // The two tables the runs table's foreign keys name, with the columns these statements read.
  await db.exec(`
    CREATE TABLE app_blocks (id TEXT PRIMARY KEY);
    CREATE TABLE app_block_publish_requests (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL, status TEXT NOT NULL,
      manifest JSONB NOT NULL, reviewed_at TIMESTAMPTZ
    );
  `);
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  // The file is idempotent: a second application is a no-op, not an error.
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  await db.query(`INSERT INTO app_blocks (id) VALUES ($1)`, [APP]);
});
afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  heldApps.clear();
  serveTimeApps.clear();
  // Only the hold flag, for exactly the held app block ids, with no context: a wrong flag key or a
  // wrong entity id reads as not held. The serve-time flag likewise, for its own set.
  mockIsFlipt.mockImplementation(
    async (flag, entityId, context) =>
      context === undefined &&
      entityId !== undefined &&
      ((flag === 'app-blocks-storage-migration-hold' && heldApps.has(entityId)) ||
        (flag === 'app-blocks-storage-serve-time' && serveTimeApps.has(entityId)))
  );
  await db.exec(`DELETE FROM app_storage_migration_runs; DELETE FROM app_block_publish_requests;`);
  const pg = pgliteRaw(db);
  dbMock.dbWrite.$queryRaw.mockImplementation(pg.queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(pg.executeRaw as never);
  dbMock.dbWrite.$executeRawUnsafe.mockImplementation((async (sql: string) => {
    await db.query(sql);
    return 0;
  }) as never);
  dbMock.dbWrite.$transaction.mockImplementation((async (fn: (tx: unknown) => unknown) => {
    await db.exec('BEGIN');
    try {
      const out = await fn(dbMock.dbWrite);
      await db.exec('COMMIT');
      return out;
    } catch (err) {
      await db.exec('ROLLBACK');
      throw err;
    }
  }) as never);
});

describe('reserveStorageMigrationRuns on a real database', () => {
  const PLAN_CARDS = new Map([['cards', [{ op: 'remove' as const, path: '/legacy' }]]]);
  const PLAN_NOTES = new Map([['notes', [{ op: 'remove' as const, path: '/old' }]]]);
  const withNotesChanged = {
    ...RUN_MANIFEST,
    storage: {
      collections: {
        ...RUN_MANIFEST.storage.collections,
        notes: { visibility: 'private', schema: { type: 'object' } },
      },
    },
  };

  beforeEach(async () => {
    await insertRequest('pubreq_A', RUN_MANIFEST);
    await insertRequest('pubreq_B', withNotesChanged, 'pending');
    await insertRun({ request: 'pubreq_A', collection: 'cards', status: 'running' });
  });

  it('🔴 an open run on the same collection refuses, and reserves nothing', async () => {
    await expect(
      reserveStorageMigrationRuns({
        appBlockId: APP,
        publishRequestId: 'pubreq_B',
        manifest: RUN_MANIFEST,
        plans: PLAN_CARDS,
      })
    ).rejects.toThrow(
      'Cannot approve: this version changes the storage of collection cards, and an earlier storage migration of that collection is still running (publish request pubreq_A, collection cards); approving now would leave it half-done. Approve again once it has finished.'
    );
    expect(await rows()).toEqual([
      {
        publish_request_id: 'pubreq_A',
        collection: 'cards',
        status: 'running',
        attempts: 0,
        claim_token: null,
      },
    ]);
  });

  it('🔴 an open run on a different collection does not refuse; the new plan gets its own row; a re-run adds none', async () => {
    const reserve = () =>
      reserveStorageMigrationRuns({
        appBlockId: APP,
        publishRequestId: 'pubreq_B',
        manifest: withNotesChanged,
        plans: PLAN_NOTES,
      });
    await reserve();
    // The same request reserved again (a retried approve): ON CONFLICT, no second row.
    await reserve();
    expect(await rows()).toEqual([
      {
        publish_request_id: 'pubreq_A',
        collection: 'cards',
        status: 'running',
        attempts: 0,
        claim_token: null,
      },
      {
        publish_request_id: 'pubreq_B',
        collection: 'notes',
        status: 'pending',
        attempts: 0,
        claim_token: null,
      },
    ]);
    const ops = await db.query<{ ops: unknown }>(
      `SELECT ops FROM app_storage_migration_runs WHERE publish_request_id = 'pubreq_B'`
    );
    expect(ops.rows).toEqual([{ ops: [{ op: 'remove', path: '/old' }] }]);
  });
});

describe('claim and save on a real database', () => {
  beforeEach(async () => {
    await insertRequest('pubreq_R', RUN_MANIFEST);
  });

  it('🔴 a stale-heartbeat reclaim counts an attempt and takes a new claim token', async () => {
    await insertRun({
      request: 'pubreq_R',
      collection: 'cards',
      status: 'running',
      attempts: 1,
      token: 'lost-runner',
      heartbeatMinutesAgo: 30,
    });
    // The request reads as pending, so the reclaimed run waits: one claim, one save, no page.
    dbMock.dbWrite.appBlockPublishRequest.findUnique.mockResolvedValue({
      slug: SLUG,
      manifest: RUN_MANIFEST,
      status: 'pending',
    });
    await runStorageMigrationsForRequest('pubreq_R', ['cards'], APP);
    const [row] = await rows();
    expect([row.status, row.attempts]).toEqual(['pending', 2]);
    expect(row.claim_token).not.toBe('lost-runner');
    expect(typeof row.claim_token).toBe('string');
  });

  it('a run with a fresh heartbeat is not claimed', async () => {
    await insertRun({
      request: 'pubreq_R',
      collection: 'cards',
      status: 'running',
      token: 'live-runner',
      heartbeatMinutesAgo: 1,
    });
    await runStorageMigrationsForRequest('pubreq_R', ['cards'], APP);
    const [row] = await rows();
    expect([row.status, row.attempts, row.claim_token]).toEqual(['running', 0, 'live-runner']);
    expect(dbMock.dbWrite.appBlockPublishRequest.findUnique).not.toHaveBeenCalled();
  });

  it("🔴 a save under a lost claim is refused: the other runner's row is not overwritten", async () => {
    await insertRun({ request: 'pubreq_R', collection: 'cards', status: 'pending' });
    // Between this runner's claim and its save, another runner re-claims the row.
    dbMock.dbWrite.appBlockPublishRequest.findUnique.mockImplementation((async () => {
      await db.query(
        `UPDATE app_storage_migration_runs SET claim_token = 'other-runner', status = 'running'
         WHERE publish_request_id = 'pubreq_R'`
      );
      return { slug: SLUG, manifest: RUN_MANIFEST, status: 'pending' };
    }) as never);
    await runStorageMigrationsForRequest('pubreq_R', ['cards'], APP);
    const [row] = await rows();
    expect([row.status, row.claim_token]).toEqual(['running', 'other-runner']);
  });
});

describe('the cap cleanup on a real database', () => {
  it('🔴 fails a pending run at the cap and a stale running one, and leaves a fresh running one alone', async () => {
    for (const id of ['pubreq_P', 'pubreq_S', 'pubreq_F']) await insertRequest(id, RUN_MANIFEST);
    await insertRun({ request: 'pubreq_P', collection: 'cards', status: 'pending', attempts: 5 });
    await insertRun({
      request: 'pubreq_S',
      collection: 'cards',
      status: 'running',
      attempts: 5,
      heartbeatMinutesAgo: 30,
    });
    await insertRun({
      request: 'pubreq_F',
      collection: 'cards',
      status: 'running',
      attempts: 5,
      heartbeatMinutesAgo: 1,
    });
    expect(await resumeStorageMigrationRuns()).toEqual({
      advanced: 0,
      held: 0,
      tableMissing: false,
    });
    expect((await rows()).map((r) => [r.publish_request_id, r.status])).toEqual([
      ['pubreq_F', 'running'],
      ['pubreq_P', 'failed'],
      ['pubreq_S', 'failed'],
    ]);
    const failed = await db.query<{ last_error: string; finished: boolean }>(
      `SELECT last_error, finished_at IS NOT NULL AS finished FROM app_storage_migration_runs
       WHERE publish_request_id = 'pubreq_P'`
    );
    expect(failed.rows).toEqual([
      {
        last_error:
          'gave up: the run reached the attempt cap without finishing (its last error, if any, was: none)',
        finished: true,
      },
    ]);
  });
});

describe('closeStorageMigrationRunsForRequest on a real database', () => {
  it("🔴 supersedes the request's pending and running rows, and nothing else", async () => {
    for (const id of ['pubreq_X', 'pubreq_Y']) await insertRequest(id, RUN_MANIFEST);
    await insertRun({ request: 'pubreq_X', collection: 'cards', status: 'pending' });
    await insertRun({ request: 'pubreq_X', collection: 'notes', status: 'completed' });
    await insertRun({ request: 'pubreq_Y', collection: 'cards', status: 'pending' });
    await closeStorageMigrationRunsForRequest('pubreq_X');
    expect((await rows()).map((r) => [r.publish_request_id, r.collection, r.status])).toEqual([
      ['pubreq_X', 'cards', 'superseded'],
      ['pubreq_X', 'notes', 'completed'],
      ['pubreq_Y', 'cards', 'pending'],
    ]);
  });
});

describe('the operator hold (app-blocks-storage-migration-hold) on a real database', () => {
  const PLAN_CARDS = new Map([['cards', [{ op: 'remove' as const, path: '/legacy' }]]]);

  it('🔴 a held run is never claimed by the job: it stays pending with its attempts, the cap cleanup leaves it, and the next run after the hold is lifted claims it', async () => {
    await insertRequest('pubreq_H', RUN_MANIFEST);
    // One attempt below the cap: a hold must neither add one nor let the cleanup fail it.
    await insertRun({
      request: 'pubreq_H',
      collection: 'cards',
      status: 'pending',
      attempts: 4,
      heartbeatMinutesAgo: 30,
    });
    heldApps.add(APP);
    const first = await resumeStorageMigrationRuns();
    const second = await resumeStorageMigrationRuns();
    expect(await rows()).toEqual([
      {
        publish_request_id: 'pubreq_H',
        collection: 'cards',
        status: 'pending',
        attempts: 4,
        claim_token: null,
      },
    ]);
    // Touched, so the job's least-recently-touched-first sweep rotates it behind other apps' runs.
    const touched = await db.query<{ touched: boolean }>(
      `SELECT heartbeat_at > now() - make_interval(mins => 1) AS touched FROM app_storage_migration_runs`
    );
    expect(touched.rows).toEqual([{ touched: true }]);
    expect(dbMock.dbWrite.appBlockPublishRequest.findUnique).not.toHaveBeenCalled();
    expect([first, second]).toEqual([
      { advanced: 0, held: 1, tableMissing: false },
      { advanced: 0, held: 1, tableMissing: false },
    ]);
    expect(mockIsFlipt).toHaveBeenCalledWith('app-blocks-storage-migration-hold', APP, undefined);

    // Lifted: the next job run claims it. The request reads as pending, so the claimed run waits
    // (one claim, one save, no page) — enough to show it was taken.
    heldApps.clear();
    dbMock.dbWrite.appBlockPublishRequest.findUnique.mockResolvedValue({
      slug: SLUG,
      manifest: RUN_MANIFEST,
      status: 'pending',
    });
    expect(await resumeStorageMigrationRuns()).toEqual({
      advanced: 1,
      held: 0,
      tableMissing: false,
    });
    const [row] = await rows();
    expect(typeof row.claim_token).toBe('string');
    expect(dbMock.dbWrite.appBlockPublishRequest.findUnique).toHaveBeenCalledTimes(1);
  });

  it('🔴 a serve-time app’s run is not parked by the hold (it never rewrites a document): the job claims it', async () => {
    await insertRequest('pubreq_S', RUN_MANIFEST);
    await insertRun({
      request: 'pubreq_S',
      collection: 'cards',
      status: 'pending',
      attempts: 0,
      heartbeatMinutesAgo: 30,
    });
    heldApps.add(APP);
    serveTimeApps.add(APP);
    // The request reads as pending, so the claimed run waits (one claim, one save, no page).
    dbMock.dbWrite.appBlockPublishRequest.findUnique.mockResolvedValue({
      slug: SLUG,
      manifest: RUN_MANIFEST,
      status: 'pending',
    });
    expect(await resumeStorageMigrationRuns()).toEqual({
      advanced: 1,
      held: 0,
      tableMissing: false,
    });
    const [row] = await rows();
    expect(typeof row.claim_token).toBe('string');
  });

  it('🔴 approve of a held app: the start at approve does not claim the reserved run, and a conflicting approve is refused while it is held', async () => {
    await insertRequest('pubreq_A', RUN_MANIFEST);
    await insertRequest('pubreq_B', RUN_MANIFEST, 'pending');
    heldApps.add(APP);
    await reserveStorageMigrationRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_A',
      manifest: RUN_MANIFEST,
      plans: PLAN_CARDS,
    });
    await startStorageMigrationsOnApprove({
      publishRequestId: 'pubreq_A',
      appBlockId: APP,
      plans: PLAN_CARDS,
    });
    // The start runs in the background; it is done once it has logged the hold.
    await vi.waitFor(() =>
      expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({ publishRequestId: 'pubreq_A', held: true }),
        'app-blocks'
      )
    );
    await resumeStorageMigrationRuns();
    expect(await rows()).toEqual([
      {
        publish_request_id: 'pubreq_A',
        collection: 'cards',
        status: 'pending',
        attempts: 0,
        claim_token: null,
      },
    ]);
    await expect(
      reserveStorageMigrationRuns({
        appBlockId: APP,
        publishRequestId: 'pubreq_B',
        manifest: RUN_MANIFEST,
        plans: PLAN_CARDS,
      })
    ).rejects.toThrow(
      'Cannot approve: this version changes the storage of collection cards, and an earlier storage migration of that collection (publish request pubreq_A, collection cards) is held by an operator switch and does not run while held. Approve again once an operator has released the hold and the migration has finished.'
    );
    expect((await rows()).map((r) => r.publish_request_id)).toEqual(['pubreq_A']);
  });

  it('🔴 a held run left running by a dead runner goes back to pending: claim cleared, cursor and counts kept, no attempt added', async () => {
    await insertRequest('pubreq_D', RUN_MANIFEST);
    await insertRun({
      request: 'pubreq_D',
      collection: 'cards',
      status: 'running',
      attempts: 2,
      token: 'dead-runner',
      heartbeatMinutesAgo: 30,
    });
    await db.query(
      `UPDATE app_storage_migration_runs SET cursor = '{"scopeUid":7,"key":"k-41"}'::jsonb, scanned = 41`
    );
    heldApps.add(APP);
    expect(await resumeStorageMigrationRuns()).toEqual({
      advanced: 0,
      held: 1,
      tableMissing: false,
    });
    expect(await rows()).toEqual([
      {
        publish_request_id: 'pubreq_D',
        collection: 'cards',
        status: 'pending',
        attempts: 2,
        claim_token: null,
      },
    ]);
    const kept = await db.query<Record<string, unknown>>(
      `SELECT cursor, scanned, heartbeat_at > now() - make_interval(mins => 1) AS touched
       FROM app_storage_migration_runs`
    );
    expect(kept.rows).toEqual([
      { cursor: { scopeUid: 7, key: 'k-41' }, scanned: 41, touched: true },
    ]);
    expect(dbMock.dbWrite.appBlockPublishRequest.findUnique).not.toHaveBeenCalled();
  });

  it('a held run with a LIVE runner (fresh heartbeat) is left alone: its claim is never clobbered', async () => {
    await insertRequest('pubreq_L', RUN_MANIFEST);
    await insertRun({
      request: 'pubreq_L',
      collection: 'cards',
      status: 'running',
      attempts: 1,
      token: 'live-runner',
      heartbeatMinutesAgo: 1,
    });
    heldApps.add(APP);
    await runStorageMigrationsForRequest('pubreq_L', ['cards'], APP);
    const [row] = await rows();
    expect([row.status, row.attempts, row.claim_token]).toEqual(['running', 1, 'live-runner']);
  });

  it("🔴 rotation: with a batch of one, the run after a held stale one is another app's run", async () => {
    const OTHER = 'apb_SQL2';
    await db.query(`INSERT INTO app_blocks (id) VALUES ($1) ON CONFLICT DO NOTHING`, [OTHER]);
    await insertRequest('pubreq_H', RUN_MANIFEST);
    await insertRequest('pubreq_O', RUN_MANIFEST);
    // The held run is the least recently touched, so the sweep picks it first.
    await insertRun({
      request: 'pubreq_H',
      collection: 'cards',
      status: 'running',
      token: 'dead-runner',
      heartbeatMinutesAgo: 30,
    });
    await insertRun({
      request: 'pubreq_O',
      collection: 'cards',
      status: 'pending',
      heartbeatMinutesAgo: 20,
      app: OTHER,
    });
    heldApps.add(APP);
    dbMock.dbWrite.appBlockPublishRequest.findUnique.mockResolvedValue({
      slug: SLUG,
      manifest: RUN_MANIFEST,
      status: 'pending',
    });
    const first = await resumeStorageMigrationRuns({ limit: 1 });
    const second = await resumeStorageMigrationRuns({ limit: 1 });
    expect([first, second]).toEqual([
      { advanced: 0, held: 1, tableMissing: false },
      { advanced: 1, held: 0, tableMissing: false },
    ]);
    const other = (await rows()).find((r) => r.publish_request_id === 'pubreq_O');
    expect(typeof other?.claim_token).toBe('string');
  });
});

describe('reindex runs (app-blocks-storage-index-backfill) on a real database', () => {
  const REINDEX = { op: 'reindex' as const, build: ['rank'] };
  const withRank = {
    storage: {
      collections: {
        ...RUN_MANIFEST.storage.collections,
        notes: { visibility: 'private', indexes: { rank: 'number' } },
      },
    },
  };

  /**
   * One run row with its own `ops`, reserved `minutesAgo` minutes ago (the creation order the
   * building rule reads, and the reindex start delay), with sampled failure codes.
   */
  async function insertOpsRun(
    request: string,
    collection: string,
    status: string,
    ops: unknown,
    opts: { minutesAgo?: number; failureCodes?: string[] } = {}
  ) {
    await db.query(
      `INSERT INTO app_storage_migration_runs
         (publish_request_id, collection, app_block_id, ops, status, failures, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, now() - make_interval(mins => $7::int))`,
      [
        request,
        collection,
        APP,
        JSON.stringify(ops),
        status,
        JSON.stringify(
          (opts.failureCodes ?? []).map((code, i) => ({ scopeUid: 0, key: `k${i}`, code }))
        ),
        opts.minutesAgo ?? 0,
      ]
    );
  }
  const building = async (collection?: string) =>
    Object.fromEntries(
      [...(await buildingIndexesFor(APP, collection))].map(([c, set]) => [c, [...set].sort()])
    );

  it('🔴 a reindex is reserved as a run: its own row, or appended to the migration ops of the same collection', async () => {
    await insertRequest('pubreq_X', withRank, 'pending');
    await reserveStorageMigrationRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_X',
      manifest: withRank,
      plans: new Map([['cards', [{ op: 'remove' as const, path: '/legacy' }]]]),
      reindex: new Map([
        ['cards', { op: 'reindex' as const, build: ['status'] }],
        ['notes', REINDEX],
      ]),
    });
    const got = await db.query<{ collection: string; ops: unknown; status: string }>(
      `SELECT collection, ops, status FROM app_storage_migration_runs ORDER BY collection`
    );
    expect(got.rows).toEqual([
      {
        collection: 'cards',
        ops: [
          { op: 'remove', path: '/legacy' },
          { op: 'reindex', build: ['status'] },
        ],
        status: 'pending',
      },
      { collection: 'notes', ops: [{ op: 'reindex', build: ['rank'] }], status: 'pending' },
    ]);
  });

  it('🔴 one run per collection at a time: an approve adding an index waits for an open reindex of that collection', async () => {
    await insertRequest('pubreq_A', withRank);
    await insertRequest('pubreq_B', withRank, 'pending');
    await insertOpsRun('pubreq_A', 'notes', 'running', [REINDEX]);
    await expect(
      reserveStorageMigrationRuns({
        appBlockId: APP,
        publishRequestId: 'pubreq_B',
        manifest: withRank,
        plans: new Map(),
        reindex: new Map([['notes', { op: 'reindex' as const, build: ['tag'] }]]),
      })
    ).rejects.toThrow(
      'earlier storage migration of that collection is still running (publish request pubreq_A, collection notes)'
    );
    expect((await rows()).map((r) => r.publish_request_id)).toEqual(['pubreq_A']);
  });

  it('🔴 an index is building while its run is pending, running or failed, and not once it completed or was superseded', async () => {
    for (const [i, status] of ['pending', 'running', 'failed', 'superseded'].entries()) {
      await insertRequest(`pubreq_S${i}`, withRank);
      await insertOpsRun(`pubreq_S${i}`, `c_${status}`, status, [
        { op: 'reindex', build: [`ix_${status}`] },
      ]);
    }
    await insertRequest('pubreq_C', withRank);
    await insertOpsRun('pubreq_C', 'c_completed', 'completed', [{ op: 'reindex', build: ['ix'] }]);
    // A migration-only run builds no index.
    await insertOpsRun('pubreq_C', 'c_migration', 'running', [{ op: 'remove', path: '/old' }]);
    expect(await building()).toEqual({
      c_failed: ['ix_failed'],
      c_pending: ['ix_pending'],
      c_running: ['ix_running'],
    });
    expect(await building('c_failed')).toEqual({ c_failed: ['ix_failed'] });
    // Another app's runs are not this app's.
    expect([...(await buildingIndexesFor('apb_SQL_OTHER'))]).toEqual([]);
  });

  it('🔴 a later completed reindex of the collection clears an earlier failed one; a newer open run builds again', async () => {
    await insertRequest('pubreq_F', withRank);
    await insertRequest('pubreq_G', withRank);
    await insertRequest('pubreq_H', withRank);
    await insertOpsRun('pubreq_F', 'notes', 'failed', [{ op: 'reindex', build: ['rank'] }], {
      minutesAgo: 30,
    });
    expect(await building()).toEqual({ notes: ['rank'] });
    await insertOpsRun('pubreq_G', 'notes', 'completed', [{ op: 'reindex', build: ['tag'] }], {
      minutesAgo: 20,
    });
    expect(await building()).toEqual({});
    await insertOpsRun('pubreq_H', 'notes', 'pending', [{ op: 'reindex', build: ['at'] }], {
      minutesAgo: 10,
    });
    expect(await building()).toEqual({ notes: ['at'] });
  });

  it('🔴 a run that finished with ANY rolled-back document did not rebuild: still building, whatever the failure codes', async () => {
    await insertRequest('pubreq_I', withRank);
    await insertRequest('pubreq_J', withRank);
    // A merged migration op refused by quota rolled that document back: its rows were never written.
    await insertOpsRun(
      'pubreq_I',
      'cards',
      'completed_with_failures',
      [
        { op: 'remove', path: '/legacy' },
        { op: 'reindex', build: ['status'] },
      ],
      { failureCodes: ['quota_exceeded', 'index_value'] }
    );
    await insertOpsRun(
      'pubreq_J',
      'notes',
      'completed_with_failures',
      [{ op: 'reindex', build: ['rank'] }],
      { failureCodes: ['internal'] }
    );
    expect(await building()).toEqual({ cards: ['status'], notes: ['rank'] });
  });

  it('🔴 an unfinished reindex has a way back: the next approve re-plans the indexes of finished, not completed runs', async () => {
    await insertRequest('pubreq_K', withRank);
    await insertRequest('pubreq_L', withRank);
    await insertRequest('pubreq_N', withRank);
    await insertOpsRun('pubreq_K', 'notes', 'failed', [{ op: 'reindex', build: ['rank'] }], {
      minutesAgo: 30,
    });
    await insertOpsRun(
      'pubreq_L',
      'cards',
      'completed_with_failures',
      [{ op: 'reindex', build: ['status'] }],
      { minutesAgo: 20, failureCodes: ['internal'] }
    );
    // A run still pending is building, but is not a retry: the gate waits for it instead.
    await insertOpsRun('pubreq_N', 'tags', 'pending', [{ op: 'reindex', build: ['tag'] }], {
      minutesAgo: 10,
    });
    const history = await reindexHistory(APP);
    const asObj = (m: Map<string, Set<string>>) =>
      Object.fromEntries([...m].map(([c, set]) => [c, [...set].sort()]));
    expect([asObj(history.building), asObj(history.retry), [...history.reindexed]]).toEqual([
      { cards: ['status'], notes: ['rank'], tags: ['tag'] },
      { cards: ['status'], notes: ['rank'] },
      [],
    ]);
    const next = {
      storage: {
        collections: {
          notes: { visibility: 'private', indexes: { rank: 'number' } },
          cards: { visibility: 'private', indexes: { status: 'string' } },
        },
      },
    };
    // The approve changes no index, and every index was declared from the start: only the retry.
    expect(Object.fromEntries(planIndexRebuilds(next, next, [next], history))).toEqual({
      cards: { op: 'reindex', build: ['status'] },
      notes: { op: 'reindex', build: ['rank'] },
    });
    // Once a later run of the collection completes, nothing is left to retry.
    await insertRequest('pubreq_O', withRank);
    await insertOpsRun('pubreq_O', 'notes', 'completed', [{ op: 'reindex', build: ['rank'] }], {
      minutesAgo: 5,
    });
    expect(asObj((await reindexHistory(APP)).retry)).toEqual({ cards: ['status'] });
  });

  it('🔴 a reindex run waits out the replica-lag delay before it is first claimed; a migration-only run does not', async () => {
    await insertRequest('pubreq_D', withRank);
    await insertOpsRun('pubreq_D', 'notes', 'pending', [REINDEX], { minutesAgo: 1 });
    await insertOpsRun('pubreq_D', 'cards', 'pending', [{ op: 'remove', path: '/legacy' }], {
      minutesAgo: 1,
    });
    dbMock.dbWrite.appBlockPublishRequest.findUnique.mockResolvedValue({
      slug: SLUG,
      manifest: withRank,
      status: 'approved',
    });
    dbMock.dbWrite.appBlockPublishRequest.findFirst.mockResolvedValue({
      id: 'pubreq_D',
      manifest: withRank,
    });
    const paged: string[] = [];
    pageStub.migrate = async (_app, coll) => {
      paged.push((coll as { name: string }).name);
      return {
        scanned: 0,
        migrated: 0,
        unchanged: 0,
        failed: 0,
        invalid: 0,
        failures: [],
        next: null,
      };
    };
    try {
      await runStorageMigrationsForRequest('pubreq_D', ['notes', 'cards'], APP);
      // The job's sweep does not select it either.
      expect(await resumeStorageMigrationRuns()).toEqual({
        advanced: 0,
        held: 0,
        tableMissing: false,
      });
      expect(paged).toEqual(['cards']);
      const notes = (await rows()).find((r) => r.collection === 'notes');
      expect([notes?.status, notes?.attempts, notes?.claim_token]).toEqual(['pending', 0, null]);
      expect(await building()).toEqual({ notes: ['rank'] });
      // Past the delay, the sweep takes it.
      await db.query(
        `UPDATE app_storage_migration_runs SET created_at = now() - interval '6 minutes'
         WHERE collection = 'notes'`
      );
      expect((await resumeStorageMigrationRuns()).advanced).toBe(1);
      expect(paged).toEqual(['cards', 'notes']);
    } finally {
      pageStub.migrate = null;
    }
    expect(await building()).toEqual({});
  });

  it('🔴 a claimed run with a reindex op pages with `reindex`, and its migration ops never see the reindex op', async () => {
    await insertRequest('pubreq_P', withRank);
    await insertOpsRun('pubreq_P', 'notes', 'pending', [{ op: 'remove', path: '/old' }, REINDEX], {
      minutesAgo: 6,
    });
    dbMock.dbWrite.appBlockPublishRequest.findUnique.mockResolvedValue({
      slug: SLUG,
      manifest: withRank,
      status: 'approved',
    });
    dbMock.dbWrite.appBlockPublishRequest.findFirst.mockResolvedValue({
      id: 'pubreq_P',
      manifest: withRank,
    });
    const seen: unknown[] = [];
    pageStub.migrate = async (_app, _coll, transform, opts) => {
      // `remove /old` under a schema that allows anything keeps the value: unchanged, no throw.
      seen.push([(transform as (d: object) => unknown)({ old: 1 }), opts]);
      return {
        scanned: 1,
        migrated: 0,
        unchanged: 1,
        failed: 0,
        invalid: 0,
        failures: [],
        next: null,
      };
    };
    try {
      await runStorageMigrationsForRequest('pubreq_P', ['notes'], APP);
    } finally {
      pageStub.migrate = null;
    }
    expect(seen).toEqual([[null, { after: null, limit: 100, reindex: true }]]);
    const [row] = await rows();
    expect(row.status).toBe('completed');
    // Completed: the index is ready.
    expect([...(await buildingIndexesFor(APP))]).toEqual([]);
  });

  it('the flag is read per app, by the app block id, with no context', async () => {
    mockIsFlipt.mockImplementation(
      async (flag, entityId, context) =>
        flag === 'app-blocks-storage-index-backfill' && entityId === APP && context === undefined
    );
    expect([await isIndexBackfillOn(APP), await isIndexBackfillOn('apb_SQL_OTHER')]).toEqual([
      true,
      false,
    ]);
    mockIsFlipt.mockRejectedValue(new Error('flipt unreachable'));
    expect(await isIndexBackfillOn(APP)).toBe(false);
  });
});

describe('planIndexRebuilds', () => {
  const m = (collections: Record<string, unknown>) => ({ storage: { collections } });
  const V1 = m({
    posts: { visibility: 'shared', write: 'own', indexes: { status: 'string', score: 'number' } },
    notes: { visibility: 'private' },
  });

  it('🔴 plans the collections whose declared indexes changed, building the added and re-typed ones', () => {
    const next = m({
      posts: { visibility: 'shared', write: 'own', indexes: { status: 'number', at: 'time' } },
      notes: { visibility: 'private', indexes: { tag: 'string' } },
    });
    expect(Object.fromEntries(planIndexRebuilds(V1, next, [V1]))).toEqual({
      // status re-typed, at added, score removed
      posts: { op: 'reindex', build: ['at', 'status'] },
      notes: { op: 'reindex', build: ['tag'] },
    });
  });

  it('🔴 a removal alone plans nothing; unchanged indexes plan nothing', () => {
    const next = m({
      posts: { visibility: 'shared', write: 'own', indexes: { status: 'string' } },
      notes: { visibility: 'private' },
    });
    expect(planIndexRebuilds(V1, next, [V1]).size).toBe(0);
    expect(planIndexRebuilds(V1, V1, [V1]).size).toBe(0);
  });

  it('🔴 an index added before the flag is backfilled by the next approve, unless the collection was reindexed since', () => {
    // `score` arrived in V1 (no plan then); `status` was declared from the start.
    const V0 = m({ posts: { visibility: 'shared', write: 'own', indexes: { status: 'string' } } });
    expect(Object.fromEntries(planIndexRebuilds(V1, V1, [V1, V0]))).toEqual({
      posts: { op: 'reindex', build: ['score'] },
    });
    expect(planIndexRebuilds(V1, V1, [V1, V0], { reindexed: new Set(['posts']) }).size).toBe(0);
    // A change against the enforced manifest is planned even after a completed reindex.
    const next = m({
      posts: { visibility: 'shared', write: 'own', indexes: { status: 'string', at: 'time' } },
    });
    expect(
      Object.fromEntries(planIndexRebuilds(V1, next, [V1, V0], { reindexed: new Set(['posts']) }))
    ).toEqual({
      posts: { op: 'reindex', build: ['at'] },
    });
  });

  it('a collection new to the app has no documents to reindex; one an earlier version declared does', () => {
    const next = m({
      ...V1.storage.collections,
      fresh: { visibility: 'private', indexes: { a: 'string' } },
    });
    expect(planIndexRebuilds(V1, next, [V1]).size).toBe(0);
    const older = m({ fresh: { visibility: 'private' } });
    expect(Object.fromEntries(planIndexRebuilds(V1, next, [V1, older]))).toEqual({
      fresh: { op: 'reindex', build: ['a'] },
    });
  });
});
