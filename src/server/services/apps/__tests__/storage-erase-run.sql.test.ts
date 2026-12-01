import { readFileSync } from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

/** Serve time, read fail-closed by the purge before every page: off unless a case sets it. */
const serveFlag = vi.hoisted(() => ({ value: false as boolean | null }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  readFliptBoolean: async (flag: string) =>
    flag === 'app-blocks-storage-serve-time' ? serveFlag.value : null,
}));
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type { MigrateDocumentsResult } from '~/server/services/apps/doc-store';
import type { EraseTarget } from '~/server/services/apps/storage-erase-run.service';
import type { MigrationMutationOp } from '~/server/services/apps/storage-schema-migrations';
import {
  reserveStorageEraseRuns,
  resumeStorageEraseRuns,
} from '~/server/services/apps/storage-erase-run.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * The erase-run SQL against a REAL Postgres (PGlite), with the REAL manual-apply `migration.sql`:
 * the reservation at approve, the due-time gate, the claim/save pair, the flag pause and the cap
 * cleanup. The canonical db mock's `$queryRaw` is routed to the database (`pgliteRaw`, the
 * parameterised statement Prisma would send). The store and the target loader are passed in
 * (no module is mocked). Expected values are literals read back from the table.
 */

const MIGRATION = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations/20271213120000_app_storage_erase_runs/migration.sql'
);

const APP = 'ab_ERASESQL_1';
const OTHER_APP = 'ab_ERASESQL_2';
const ERASE_BIO = new Map([['cards', [{ op: 'erase' as const, path: '/bio' }]]]);

let db: PGlite;

async function rows() {
  return (
    await db.query<Record<string, unknown>>(
      `SELECT publish_request_id, collection, app_block_id, paths, status, scanned, erased,
              unchanged, skipped, failed, failures, attempts, last_error,
              round(extract(epoch FROM (due_at - created_at)) / 86400)::int AS due_days
       FROM app_storage_erase_runs ORDER BY publish_request_id, collection`
    )
  ).rows;
}

async function insertRequest(id: string, status = 'approved') {
  await db.query(`INSERT INTO app_block_publish_requests (id, status) VALUES ($1, $2)`, [
    id,
    status,
  ]);
}

/** One run row, due `dueDaysAgo` days ago (negative: not yet due). */
async function insertRun(r: {
  request: string;
  app?: string;
  status?: string;
  dueDaysAgo: number;
  attempts?: number;
  heartbeatMinutesAgo?: number | null;
}) {
  await db.query(
    `INSERT INTO app_storage_erase_runs
       (publish_request_id, collection, app_block_id, paths, due_at, status, attempts, heartbeat_at)
     VALUES ($1, 'cards', $2, '["/bio"]'::jsonb, now() - make_interval(days => $3::int), $4, $5,
       CASE WHEN $6::int IS NULL THEN NULL ELSE now() - make_interval(mins => $6::int) END)`,
    [
      r.request,
      r.app ?? APP,
      r.dueDaysAgo,
      r.status ?? 'pending',
      r.attempts ?? 0,
      r.heartbeatMinutesAgo ?? null,
    ]
  );
}

const READY: EraseTarget = {
  kind: 'ready',
  collection: {
    name: 'cards',
    config: {
      kind: 'docs',
      visibility: 'private',
      counters: [],
      marks: [],
      indexes: new Map(),
      showAuthor: false,
    },
  },
  majors: {
    declared: true,
    majors: [undefined, undefined],
    migrations: [null, [{ op: 'remove', path: '/bio' }]],
  },
  erasingMajor: 2,
};

/** A store whose one page erased 3 documents and left 4 unchanged. */
const onePage = () => ({
  migrateDocuments: vi.fn(
    async (): Promise<MigrateDocumentsResult> => ({
      scanned: 7,
      migrated: 3,
      unchanged: 4,
      failed: 0,
      invalid: 0,
      failures: [],
      next: null,
    })
  ),
});

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE app_blocks (id TEXT PRIMARY KEY);
    CREATE TABLE app_block_publish_requests (id TEXT PRIMARY KEY, status TEXT NOT NULL);
  `);
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  // Idempotent: a second application is a no-op, not an error.
  await db.exec(readFileSync(MIGRATION, 'utf8'));
  await db.query(`INSERT INTO app_blocks (id) VALUES ($1), ($2)`, [APP, OTHER_APP]);
});
afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await db.exec(`DELETE FROM app_storage_erase_runs; DELETE FROM app_block_publish_requests;`);
  const pg = pgliteRaw(db);
  dbMock.dbWrite.$queryRaw.mockImplementation(pg.queryRaw as never);
});

describe('reserveStorageEraseRuns on a real database', () => {
  it('🔴 records one pending run per erasing collection, due 30 days on', async () => {
    await insertRequest('pubreq_R1', 'pending');
    await reserveStorageEraseRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_R1',
      plans: new Map<string, MigrationMutationOp[]>([
        ...ERASE_BIO,
        ['notes', [{ op: 'remove', path: '/old' }]],
        [
          'posts',
          [
            { op: 'erase' as const, path: '/email' },
            { op: 'erase' as const, path: '/phone' },
          ],
        ],
      ]),
    });
    expect(
      (await rows()).map((r) => [r.collection, r.app_block_id, r.paths, r.status, r.due_days])
    ).toEqual([
      ['cards', APP, ['/bio'], 'pending', 30],
      ['posts', APP, ['/email', '/phone'], 'pending', 30],
    ]);
  });

  it('a plan with no erase records nothing', async () => {
    await insertRequest('pubreq_R2', 'pending');
    await reserveStorageEraseRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_R2',
      plans: new Map([['notes', [{ op: 'remove' as const, path: '/old' }]]]),
    });
    expect(await rows()).toEqual([]);
  });

  it('🔴 a retried approve moves a run that has made no progress to the new due time and keeps its created_at; one that paged is left alone', async () => {
    await insertRequest('pubreq_R3', 'pending');
    await reserveStorageEraseRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_R3',
      plans: ERASE_BIO,
    });
    // As if the first attempt were 5 days ago.
    await db.query(
      `UPDATE app_storage_erase_runs SET created_at = created_at - interval '5 days', due_at = due_at - interval '5 days'`
    );
    await reserveStorageEraseRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_R3',
      plans: ERASE_BIO,
    });
    expect((await rows()).map((r) => r.due_days)).toEqual([35]);

    await db.query(
      `UPDATE app_storage_erase_runs SET started_at = now(), scanned = 3, cursor = '{"scopeUid":0,"key":"k3"}'::jsonb, due_at = due_at - interval '9 days'`
    );
    await reserveStorageEraseRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_R3',
      plans: ERASE_BIO,
    });
    expect((await rows()).map((r) => r.due_days)).toEqual([26]);
  });

  it('🔴 a run claimed while its request still awaited approval keeps its full period when the approve is retried', async () => {
    await insertRequest('pubreq_W1', 'pending');
    await reserveStorageEraseRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_W1',
      plans: ERASE_BIO,
    });
    // The first approve failed; 30 days on the row is due, and the sweep claims it while the
    // request is still pending, which leaves it pending again.
    await db.query(`UPDATE app_storage_erase_runs SET due_at = now() - interval '1 day'`);
    const store = onePage();
    await resumeStorageEraseRuns({
      store,
      load: async () => ({ kind: 'awaiting_approval' }),
      isOn: async () => true,
    });
    expect(store.migrateDocuments).not.toHaveBeenCalled();
    // The approve is retried and succeeds: the period runs from it.
    await reserveStorageEraseRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_W1',
      plans: ERASE_BIO,
    });
    const [row] = (
      await db.query<Record<string, unknown>>(
        `SELECT status, due_at > now() + interval '29 days' AS full_period FROM app_storage_erase_runs`
      )
    ).rows;
    expect(row).toEqual({ status: 'pending', full_period: true });
  });

  it('🔴 refuses the approve while the table is missing', async () => {
    const bare = new PGlite();
    try {
      dbMock.dbWrite.$queryRaw.mockImplementation(pgliteRaw(bare).queryRaw as never);
      await expect(
        reserveStorageEraseRuns({
          appBlockId: APP,
          publishRequestId: 'pubreq_R4',
          plans: ERASE_BIO,
        })
      ).rejects.toThrow(
        'Cannot approve: this version erases stored App Storage fields, but the app_storage_erase_runs table does not exist yet. Apply migration 20271213120000_app_storage_erase_runs first, then approve again.'
      );
    } finally {
      await bare.close();
    }
  });
});

describe('resumeStorageEraseRuns on a real database', () => {
  it('🔴 a retried approve that moves the due time after the claim stops the in-flight run before it pages', async () => {
    // The real target loader over the real request row; the manifests it derives from are mocked
    // Prisma model reads (the history: v1, then this request narrowing and erasing `bio`).
    const cards = (maxLength: number, migrations?: unknown[]) => ({
      storage: {
        collections: {
          cards: {
            visibility: 'private',
            schema: { type: 'object', properties: { bio: { type: 'string', maxLength } } },
            ...(migrations ? { migrations } : {}),
          },
        },
      },
    });
    const head = cards(100, [{ op: 'erase', path: '/bio' }]);
    dbMock.dbWrite.appBlockPublishRequest.findUnique.mockImplementation(
      (async (args: { where: { id: string } }) =>
        (
          await db.query(`SELECT status FROM app_block_publish_requests WHERE id = $1`, [
            args.where.id,
          ])
        ).rows[0] ?? null) as never
    );
    dbMock.dbWrite.appBlock.findUnique.mockResolvedValue({
      manifest: head,
      updatedAt: new Date(Date.now() + 60_000),
    } as never);
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
      { id: 'pubreq_V1', manifest: cards(500), reviewedAt: new Date('2026-10-01T00:00:00Z') },
      { id: 'pubreq_RACE', manifest: head, reviewedAt: new Date() },
    ] as never);

    await insertRequest('pubreq_RACE', 'pending');
    await reserveStorageEraseRuns({
      appBlockId: APP,
      publishRequestId: 'pubreq_RACE',
      plans: ERASE_BIO,
    });
    await db.query(`UPDATE app_storage_erase_runs SET due_at = now() - interval '1 day'`);

    const store = onePage();
    let reads = 0;
    const isOn = vi.fn(async () => {
      // 1st read: the sweep's, before the claim. 2nd: the claimed run's, before its first page —
      // where the retried approve commits: it moves the due time and the request is approved.
      if (++reads === 2) {
        await reserveStorageEraseRuns({
          appBlockId: APP,
          publishRequestId: 'pubreq_RACE',
          plans: ERASE_BIO,
        });
        await db.query(
          `UPDATE app_block_publish_requests SET status = 'approved' WHERE id = 'pubreq_RACE'`
        );
      }
      return true;
    });
    await resumeStorageEraseRuns({ store, isOn });
    expect(store.migrateDocuments).not.toHaveBeenCalled();
    const [row] = (
      await db.query<Record<string, unknown>>(
        `SELECT status, claim_token, scanned, due_at > now() + interval '29 days' AS full_period
         FROM app_storage_erase_runs`
      )
    ).rows;
    expect(row).toEqual({ status: 'pending', claim_token: null, scanned: 0, full_period: true });
  });

  it('🔴 claims a due run, pages it, and saves what it did; a run not yet due is not touched', async () => {
    await insertRequest('pubreq_D1');
    await insertRequest('pubreq_D2');
    await insertRun({ request: 'pubreq_D1', dueDaysAgo: 1 });
    await insertRun({ request: 'pubreq_D2', dueDaysAgo: -2 });
    const store = onePage();
    const load = vi.fn(async () => READY);
    const isOn = vi.fn(async () => true);
    expect(await resumeStorageEraseRuns({ store, load, isOn })).toEqual({
      advanced: 1,
      paused: 0,
      tableMissing: false,
    });
    expect(isOn).toHaveBeenCalledWith(APP);
    expect(store.migrateDocuments).toHaveBeenCalledTimes(1);
    expect(
      (await rows()).map((r) => [r.publish_request_id, r.status, r.scanned, r.erased, r.unchanged])
    ).toEqual([
      ['pubreq_D1', 'completed', 7, 3, 4],
      ['pubreq_D2', 'pending', 0, 0, 0],
    ]);
  });

  it('🔴 a due run is not starved by runs not yet due that sort first', async () => {
    await insertRequest('pubreq_N1');
    await insertRequest('pubreq_N2');
    // Touched a while ago, so it sorts after the never-touched one that is not due yet.
    await insertRun({ request: 'pubreq_N1', dueDaysAgo: 1, heartbeatMinutesAgo: 30 });
    await insertRun({ request: 'pubreq_N2', dueDaysAgo: -4 });
    const store = onePage();
    expect(
      await resumeStorageEraseRuns({
        limit: 1,
        store,
        load: async () => READY,
        isOn: async () => true,
      })
    ).toEqual({ advanced: 1, paused: 0, tableMissing: false });
    expect((await rows()).map((r) => [r.publish_request_id, r.status])).toEqual([
      ['pubreq_N1', 'completed'],
      ['pubreq_N2', 'pending'],
    ]);
  });

  it('🔴 a due run of an app erase is off for is paused: not claimed, still pending, its store never called', async () => {
    await insertRequest('pubreq_P1');
    await insertRun({ request: 'pubreq_P1', app: OTHER_APP, dueDaysAgo: 3 });
    const store = onePage();
    expect(
      await resumeStorageEraseRuns({
        store,
        load: async () => READY,
        isOn: async (app) => app !== OTHER_APP,
      })
    ).toEqual({ advanced: 0, paused: 1, tableMissing: false });
    expect(store.migrateDocuments).not.toHaveBeenCalled();
    const [row] = await db
      .query<Record<string, unknown>>(
        `SELECT status, claim_token, heartbeat_at IS NOT NULL AS touched FROM app_storage_erase_runs`
      )
      .then((r) => r.rows);
    expect(row).toEqual({ status: 'pending', claim_token: null, touched: true });
  });

  it('🔴 a run whose due time a retried approve moved forward after the sweep read it is not claimed', async () => {
    await insertRequest('pubreq_M1', 'pending');
    await insertRun({ request: 'pubreq_M1', dueDaysAgo: 1 });
    const store = onePage();
    // The flag read sits between the sweep's read and the claim: the retried approve lands there.
    const isOn = vi.fn(async () => {
      await reserveStorageEraseRuns({
        appBlockId: APP,
        publishRequestId: 'pubreq_M1',
        plans: ERASE_BIO,
      });
      return true;
    });
    expect(await resumeStorageEraseRuns({ store, load: async () => READY, isOn })).toEqual({
      advanced: 0,
      paused: 0,
      tableMissing: false,
    });
    expect(store.migrateDocuments).not.toHaveBeenCalled();
    const [row] = (
      await db.query<Record<string, unknown>>(
        `SELECT status, due_at > now() AS future FROM app_storage_erase_runs`
      )
    ).rows;
    expect(row).toEqual({ status: 'pending', future: true });
  });

  it('a running run with a stale heartbeat is re-claimed as a failed attempt; a fresh one is left to its runner', async () => {
    await insertRequest('pubreq_S1');
    await insertRequest('pubreq_S2');
    await insertRun({
      request: 'pubreq_S1',
      status: 'running',
      dueDaysAgo: 1,
      heartbeatMinutesAgo: 20,
    });
    await insertRun({
      request: 'pubreq_S2',
      status: 'running',
      dueDaysAgo: 1,
      heartbeatMinutesAgo: 2,
    });
    const store = {
      migrateDocuments: vi.fn(async () => Promise.reject(new Error('boom'))),
    };
    await resumeStorageEraseRuns({ store, load: async () => READY, isOn: async () => true });
    expect(
      (await rows()).map((r) => [r.publish_request_id, r.status, r.attempts, r.last_error])
    ).toEqual([
      // Reclaimed (+1), then the page failed (+1).
      ['pubreq_S1', 'pending', 2, 'boom'],
      ['pubreq_S2', 'running', 0, null],
    ]);
  });

  it('fails a run left at the attempt cap, so it does not read as still to do', async () => {
    await insertRequest('pubreq_C1');
    await insertRun({ request: 'pubreq_C1', dueDaysAgo: 1, attempts: 5 });
    await resumeStorageEraseRuns({
      store: onePage(),
      load: async () => READY,
      isOn: async () => true,
    });
    expect((await rows()).map((r) => [r.status, r.last_error])).toEqual([
      [
        'failed',
        'gave up: the run reached the attempt cap without finishing (its last error, if any, was: none)',
      ],
    ]);
  });

  it('a missing table is nothing to do', async () => {
    const bare = new PGlite();
    try {
      dbMock.dbWrite.$queryRaw.mockImplementation(pgliteRaw(bare).queryRaw as never);
      expect(await resumeStorageEraseRuns({ isOn: async () => true })).toEqual({
        advanced: 0,
        paused: 0,
        tableMissing: true,
      });
    } finally {
      await bare.close();
    }
  });
});
