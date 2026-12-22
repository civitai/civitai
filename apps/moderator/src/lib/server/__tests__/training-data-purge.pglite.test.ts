import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));
vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));

import {
  confirmDeletedByHand,
  listDueTrainingFiles,
  retryPurge,
} from '../training-data-purge.service';

const MOD = 7;
let db: PGlite;

const seed = (id: number, days: number, type = 'Training Data', metadata: object | null = null) =>
  db.query(
    `INSERT INTO "ModelFile" (id, "modelVersionId", url, type, "deletedAt", metadata)
     VALUES ($1, 10, 'u', $2, now() - $3::int * interval '1 day', $4)`,
    [id, type, days, metadata && JSON.stringify(metadata)]
  );
const metadataOf = async (id: number) =>
  (
    await db.query<{ metadata: Record<string, unknown> | null }>(
      'SELECT metadata FROM "ModelFile" WHERE id = $1',
      [id]
    )
  ).rows[0]?.metadata;
const activities = async () =>
  (
    await db.query<{ entityId: number; activity: string }>(
      'SELECT "entityId", activity FROM "ModActivity" ORDER BY "entityId"'
    )
  ).rows;

const mark = (reason: string) => ({
  purgeSkippedAt: '2026-01-01T00:00:00.000Z',
  purgeSkipReason: reason,
  purgeAttempts: 2,
});

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, "modelVersionId" int, url text, type text, "deletedAt" timestamp(3),
      "dataPurged" bool NOT NULL DEFAULT false, metadata jsonb, visibility text DEFAULT 'Private'
    );
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "uploadType" text, "trainingStatus" text, "createdAt" timestamp(3)
    );
    INSERT INTO "ModelVersion" VALUES (20, 'Trained', 'Approved', now() - interval '100 days');
    CREATE TABLE "CsamReport" (details jsonb, "reportSentAt" timestamp(3), "archivedAt" timestamp(3));
    CREATE TABLE "ModActivity" (
      id serial, "userId" int, "entityType" text, "entityId" int, activity text,
      "createdAt" timestamp(3) DEFAULT now(), details jsonb
    );
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});
afterEach(async () => {
  dbHandle.current = null;
  await db.close();
});

describe('the Training Data purge list', () => {
  it('lists due Training Data rows, marked or not, oldest first', async () => {
    await seed(1, 31);
    await seed(2, 40, 'Training Data', mark('version-remains'));
    await seed(3, 29);
    await seed(4, 40, 'Model');

    const { items, total } = await listDueTrainingFiles(1);

    expect(items.map((f) => [f.id, f.reason])).toEqual([
      [2, 'version-remains'],
      [1, null],
    ]);
    expect(total).toBe(2);
  });

  it('lists a row the purge marked after setting dataPurged', async () => {
    await seed(1, 31, 'Training Data', mark('retries-exhausted'));
    await db.query('UPDATE "ModelFile" SET "dataPurged" = true WHERE id = 1');

    expect((await listDueTrainingFiles(1)).items.map((f) => [f.id, f.reason])).toEqual([
      [1, 'retries-exhausted'],
    ]);
  });
});

describe('retry', () => {
  it('clears the mark on every due row with the reason, and records who', async () => {
    await seed(1, 31, 'Training Data', mark('version-remains'));
    await seed(2, 31, 'Training Data', mark('version-remains'));
    await seed(3, 31, 'Training Data', mark('shared'));

    expect(await retryPurge(MOD, { reason: 'version-remains' })).toBe(2);
    expect(await metadataOf(1)).toEqual({});
    expect(await metadataOf(3)).toMatchObject({ purgeSkipReason: 'shared' });
    expect(await activities()).toEqual([
      { entityId: 1, activity: 'trainingDataPurgeRetry' },
      { entityId: 2, activity: 'trainingDataPurgeRetry' },
    ]);
  });

  it('clears the mark and any hold note on a row of any type', async () => {
    await seed(1, 31, 'Model', {
      ...mark('version-remains'),
      heldAsOf: '2026-01-01T00:00:00.000Z',
    });

    expect(await retryPurge(MOD, { fileId: 1 })).toBe(1);
    expect(await metadataOf(1)).toEqual({});
  });

  it('clears a place a person reported deleting by hand', async () => {
    await seed(1, 31, 'Training Data', {
      confirmDeleted: { backend: 'b2', bucket: 'civitai-modelfiles', key: 'abc.zip' },
    });

    expect(await retryPurge(MOD, { fileId: 1 })).toBe(1);
    expect(await metadataOf(1)).toEqual({});
  });
});

describe('confirm deleted', () => {
  const place = { backend: 'b2' as const, bucket: 'civitai-modelfiles', key: 'k.zip' };

  it('records the place on a due row with no mark', async () => {
    await seed(1, 31);

    expect(await confirmDeletedByHand(MOD, 1, place)).toBe(true);
    expect(await metadataOf(1)).toMatchObject({ confirmDeleted: { ...place, by: MOD } });
    expect(await activities()).toEqual([
      { entityId: 1, activity: 'trainingDataPurgeConfirmDeleted' },
    ]);
  });

  it.each([
    ['not yet due', 29, 'Training Data'],
    ['not Training Data', 31, 'Model'],
  ])('refuses a row %s', async (_name, days, type) => {
    await seed(1, days, type);

    expect(await confirmDeletedByHand(MOD, 1, place)).toBe(false);
    expect(await metadataOf(1)).toBeNull();
    expect(await activities()).toEqual([]);
  });
});

describe('datasets past their run', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const seedRun = (id: number, trainingResults: object, extra: object = {}) =>
    db.query(
      `INSERT INTO "ModelFile" (id, "modelVersionId", url, type, metadata)
       VALUES ($1, 20, 'u', 'Training Data', $2)`,
      [id, JSON.stringify({ trainingResults, ...extra })]
    );

  // The same cases as the training clock in src/server/services/__tests__/stored-object-purge.pglite.test.ts.
  it.each([
    ['a completedAt 40 days ago', 1, { completedAt: daysAgo(40) }],
    ['a completedAt 20 days ago', 0, { completedAt: daysAgo(20) }],
    [
      'an unreadable completedAt and a job end 40 days ago',
      1,
      { completedAt: 'soon', end_time: daysAgo(40) },
    ],
    [
      'an impossible completedAt and a job end 40 days ago',
      1,
      { completedAt: '2026-02-30', end_time: daysAgo(40) },
    ],
    [
      'an unreadable completedAt and a last event 40 days ago',
      1,
      { completedAt: 'soon', history: [{ time: daysAgo(60) }, { time: daysAgo(40) }] },
    ],
    [
      'a last event 20 days ago and an older one',
      0,
      { history: [{ time: daysAgo(60) }, { time: daysAgo(20) }] },
    ],
    ['no time, on a version made 100 days ago', 1, {}],
  ])('%s: listed %i', async (_name, expected, trainingResults) => {
    await seedRun(1, trainingResults);
    expect((await listDueTrainingFiles(1)).total).toBe(expected);
  });

  it('leaves out a version on an open report, as the jobs do', async () => {
    await seedRun(1, { completedAt: daysAgo(40) });
    await seed(2, 40);
    await db.query(`INSERT INTO "CsamReport" (details) VALUES ('{"modelVersionIds":[10, 20]}')`);

    expect((await listDueTrainingFiles(1)).total).toBe(0);
  });

  it('retries by reason only the rows it lists', async () => {
    const mark = { purgeSkipReason: 'locate-failed', purgeSkippedAt: daysAgo(2) };
    await seedRun(1, { completedAt: daysAgo(40) }, mark);
    await seedRun(2, { completedAt: daysAgo(10) }, mark);

    expect(await retryPurge(MOD, { reason: 'locate-failed' })).toBe(1);
    expect(await metadataOf(2)).toHaveProperty('purgeSkipReason');
  });

  it('shows and retries a permanent skip over an older retryable mark', async () => {
    await seedRun(
      1,
      { completedAt: daysAgo(40) },
      { purgeSkipReason: 'locate-failed', purgeSkip: 'shares-live-file', purgeSkipSharer: 9 }
    );

    expect((await listDueTrainingFiles(1)).items[0].reason).toBe('shares-live-file');
    expect(await retryPurge(MOD, { reason: 'shares-live-file' })).toBe(1);
  });

  it('lists a dataset a live file shares, with that file, by due date, and retry clears the mark', async () => {
    await seedRun(
      1,
      { completedAt: daysAgo(40) },
      { purgeSkip: 'shares-live-file', purgeSkipSharer: 9 }
    );
    await seed(2, 40);

    const { items } = await listDueTrainingFiles(1);
    expect(items.map((i) => [i.id, i.dueBy, i.reason, i.skipSharer])).toEqual([
      [1, 'training', 'shares-live-file', 9],
      [2, 'deleted', null, null],
    ]);

    expect(await retryPurge(MOD, { fileId: 1 })).toBe(1);
    expect(await metadataOf(1)).not.toHaveProperty('purgeSkip');
  });

  it("retry clears the sharer the deleted-file purge's mark named", async () => {
    await seed(1, 40, 'Training Data', {
      purgeSkippedAt: new Date().toISOString(),
      purgeSkipReason: 'shared',
      purgeMarkSharer: 4,
    });

    expect(await retryPurge(MOD, { fileId: 1 })).toBe(1);
    expect(await metadataOf(1)).not.toHaveProperty('purgeMarkSharer');
  });
});
