import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** delete-old-training-data against a Postgres stand-in, so its WHERE clause decides what is purged. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { mockDeleteModelFileObject } = vi.hoisted(() => ({
  mockDeleteModelFileObject: vi.fn(async (_url: string, _id: number, _opts: unknown) => ({
    deleted: true,
  })),
}));
vi.mock('~/utils/s3-utils', () => ({
  deleteModelFileObject: mockDeleteModelFileObject,
  resolveModelFileDeleteTarget: vi.fn(),
  getQuarantineBucket: vi.fn(() => 'civitai-quarantine'),
}));
vi.mock('~/server/flipt/client', () => ({
  // Purge on, dry run off.
  isFlipt: vi.fn(async (flag: string) => flag === 'training-data-purge'),
  FLIPT_FEATURE_FLAGS: {
    TRAINING_DATA_PURGE: 'training-data-purge',
    TRAINING_DATA_PURGE_DRY_RUN: 'training-data-purge-dry-run',
  },
}));

import { deleteOldTrainingData } from '~/server/jobs/delete-old-training-data';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

const UNLOCKED = { versionId: 10, fileId: 100 };
const LOCKED = { versionId: 11, fileId: 110 };
const urlOf = (fileId: number) => `https://example.invalid/bucket/key-${fileId}`;

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "uploadType" text NOT NULL, "trainingStatus" text NOT NULL,
      flags int NOT NULL DEFAULT 0
    );
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, "modelVersionId" int NOT NULL, type text NOT NULL, url text NOT NULL,
      metadata jsonb, "dataPurged" boolean NOT NULL DEFAULT false, visibility text NOT NULL
    );
    CREATE TABLE "CsamReport" (
      id serial PRIMARY KEY, "reportSentAt" timestamp(3), "archivedAt" timestamp(3),
      details jsonb NOT NULL DEFAULT '{}'
    );
  `);
  const old = { trainingResults: { completedAt: '2020-01-01T00:00:00Z', jobId: 'job' } };
  await db.exec(`
    INSERT INTO "ModelVersion" VALUES
      (${UNLOCKED.versionId}, 'Trained', 'Approved', 0),
      (${LOCKED.versionId}, 'Trained', 'Approved', ${ModelVersionFlag.WeightsLocked});
    INSERT INTO "ModelFile" (id, "modelVersionId", type, url, metadata, visibility) VALUES
      (${UNLOCKED.fileId}, ${UNLOCKED.versionId}, 'Training Data', '${urlOf(UNLOCKED.fileId)}',
       '${JSON.stringify(old)}', 'Private'),
      (${LOCKED.fileId}, ${LOCKED.versionId}, 'Training Data', '${urlOf(LOCKED.fileId)}',
       '${JSON.stringify(old)}', 'Private');
  `);
});
afterAll(() => db.close());

beforeEach(() => {
  vi.clearAllMocks();
  loggingMock.logToAxiom.mockImplementation(() => ({ catch: () => undefined }));
  dbMock.dbWrite.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const flat = Prisma.sql(strings, ...(values as never[]));
    return (await db.query(flat.text, flat.values as unknown[])).rows;
  }) as never);
});

describe('a weights-locked version', () => {
  it('🔴 keeps its training data: left out of the count and never deleted', async () => {
    await deleteOldTrainingData.run({}).result;

    expect(mockDeleteModelFileObject.mock.calls.map(([url]) => url)).toEqual([
      urlOf(UNLOCKED.fileId),
    ]);
    const found = loggingMock.logToAxiom.mock.calls
      .map(
        ([arg]) => arg as { message?: string; data?: { count?: number; eligibleTotal?: number } }
      )
      .find((arg) => arg?.message === 'Found jobs');
    expect(found?.data).toMatchObject({ count: 1, eligibleTotal: 1 });
  });
});
