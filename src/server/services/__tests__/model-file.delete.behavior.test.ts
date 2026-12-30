import type { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CacheHelpers from '~/server/utils/cache-helpers';
import type * as StorageResolver from '~/utils/storage-resolver';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import {
  OWNER,
  createModelDb,
  failDeletesFrom,
  fileIds,
  fileOf,
  routeToDb,
  seedModelDb,
  versionOf,
} from './model-delete.fixture';

/**
 * Deleting a model file, or replacing it with a new upload, removes its row and its stored bytes.
 * The statements that decide it run against a Postgres stand-in; the rest of each service is real.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

vi.mock('~/server/services/model-version.service', () => ({
  deleteFilesForModelVersionCache: vi.fn(() => Promise.resolve()),
}));
const { mockDeleteObject, mockDeregister } = vi.hoisted(() => ({
  mockDeleteObject: vi.fn(() => Promise.resolve()),
  mockDeregister: vi.fn(() => Promise.resolve()),
}));
vi.mock('~/utils/s3-utils', () => ({ deleteModelFileObject: mockDeleteObject }));
vi.mock('~/utils/storage-resolver', async (importOriginal) => ({
  ...(await importOriginal<typeof StorageResolver>()),
  deregisterFileLocationsByFile: mockDeregister,
}));
vi.mock('~/server/redis/resource-data.redis', () => ({
  resourceDataCache: { bust: vi.fn(() => Promise.resolve()) },
}));
vi.mock('~/server/services/orchestrator/models', () => ({
  bustOrchestratorModelCache: vi.fn(() => Promise.resolve()),
  getOrchestratorVersionAirs: vi.fn(() => Promise.resolve([])),
  bustOrchestratorAirs: vi.fn(() => Promise.resolve()),
  bustOrchestratorScannedFileCache: vi.fn(() => Promise.resolve()),
}));
vi.mock('~/server/utils/cache-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof CacheHelpers>()),
  createCachedObject: () => ({ bust: vi.fn(() => Promise.resolve()), fetch: vi.fn() }),
}));

import { deleteFile, updateFile } from '~/server/services/model-file.service';
import { buildDeletedFilesQuery } from '~/server/jobs/purge-replaced-files';
import {
  bustOrchestratorAirs,
  getOrchestratorVersionAirs,
} from '~/server/services/orchestrator/models';

let db: PGlite;

beforeAll(async () => {
  db = await createModelDb();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await seedModelDb(db);
  // A new upload is taken only on a draft.
  await db.exec(`UPDATE "ModelVersion" SET status = 'Draft'`);
  routeToDb(db);
});

const urlOf = (version: number) => `https://files.example.invalid/${version}`;
const lockVersion = (version: number) =>
  db.exec(
    `UPDATE "ModelVersion" SET flags = ${ModelVersionFlag.WeightsLocked} WHERE id = ${version}`
  );

describe('deleteFile', () => {
  beforeEach(() => {
    dbMock.dbWrite.modelFile.findFirst.mockResolvedValue({
      type: 'Model',
      modelVersionId: versionOf(OWNER),
      modelVersion: { trainingStatus: null, model: { status: 'Published' } },
    } as never);
  });
  const remove = (isModerator = false) =>
    deleteFile({ id: fileOf(versionOf(OWNER)), userId: OWNER, isModerator });

  it('deletes the file, bytes and all', async () => {
    await remove();

    expect(await fileIds(db)).not.toContain(fileOf(versionOf(OWNER)));
    expect(mockDeleteObject).toHaveBeenCalledWith(urlOf(versionOf(OWNER)));
  });

  it('evicts the AIRs the version had before the delete', async () => {
    // Derives the pinned AIR from the rows, as the real read does, so a read after the delete misses it.
    vi.mocked(getOrchestratorVersionAirs).mockImplementationOnce(async () =>
      (await fileIds(db)).includes(fileOf(versionOf(OWNER))) ? ['urn:air:a@1+2'] : []
    );

    await remove();

    expect(getOrchestratorVersionAirs).toHaveBeenCalledWith([versionOf(OWNER)]);
    expect(bustOrchestratorAirs).toHaveBeenCalledTimes(1);
    expect(bustOrchestratorAirs).toHaveBeenCalledWith(['urn:air:a@1+2']);
  });

  it('reads no AIRs for a file that is not a weight', async () => {
    dbMock.dbWrite.modelFile.findFirst.mockResolvedValue({
      type: 'Config',
      modelVersionId: versionOf(OWNER),
      modelVersion: { trainingStatus: null, model: { status: 'Published' } },
    } as never);

    await remove();

    expect(getOrchestratorVersionAirs).not.toHaveBeenCalled();
  });

  it('reports a database error and deletes nothing', async () => {
    await failDeletesFrom(db, 'ModelFile');

    for (const isModerator of [false, true]) {
      const error = await remove(isModerator).catch((e: Error) => e);
      expect((error as Error).message).toContain('deadlock detected');
    }
    expect(await fileIds(db)).toContain(fileOf(versionOf(OWNER)));
    expect(mockDeleteObject).not.toHaveBeenCalled();
  });

  it("refuses the owner's delete of a weights-locked version's file, and lets a moderator remove it", async () => {
    dbMock.dbWrite.modelFile.findFirst.mockResolvedValue({
      type: 'Model',
      modelVersion: {
        trainingStatus: null,
        flags: ModelVersionFlag.WeightsLocked,
        model: { status: 'Published' },
      },
    } as never);

    await expect(remove(false)).rejects.toThrow(/locked/);
    expect(await fileIds(db)).toContain(fileOf(versionOf(OWNER)));
    expect(mockDeleteObject).not.toHaveBeenCalled();

    await lockVersion(versionOf(OWNER));
    await remove(true);
    expect(await fileIds(db)).not.toContain(fileOf(versionOf(OWNER)));
  });

  it('keeps the file when the version is locked after the check', async () => {
    await lockVersion(versionOf(OWNER));

    await remove();
    expect(await fileIds(db)).toContain(fileOf(versionOf(OWNER)));
    expect(mockDeleteObject).not.toHaveBeenCalled();
  });
});

describe('a new upload replacing a file', () => {
  beforeEach(() => {
    const version = versionOf(OWNER);
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue({
      id: fileOf(version),
      name: 'a.safetensors',
      overrideName: null,
      url: urlOf(version),
      type: 'Model',
      visibility: 'Public',
      metadata: {},
      modelVersionId: version,
      sizeKB: 1,
      modelVersion: {
        modelId: OWNER * 10,
        baseModel: 'SDXL 1.0',
        status: 'Draft',
        trainingStatus: null,
        uploadType: 'Created',
        model: { type: 'Checkpoint', userId: OWNER },
      },
    } as never);
    dbMock.dbWrite.modelFile.create.mockResolvedValue({ id: 990200001 } as never);
  });
  const replace = () =>
    updateFile({
      id: fileOf(versionOf(OWNER)),
      url: 'https://files.example.invalid/new',
      userId: OWNER,
      isModerator: false,
    });

  it('replaces the file and deletes the old bytes', async () => {
    await replace();

    expect(await fileIds(db)).not.toContain(fileOf(versionOf(OWNER)));
    expect(dbMock.dbWrite.modelFile.create).toHaveBeenCalled();
    expect(mockDeleteObject).toHaveBeenCalledWith(urlOf(versionOf(OWNER)));
  });

  it('reports a database error and replaces nothing', async () => {
    await failDeletesFrom(db, 'ModelFile');

    const error = await replace().catch((e: Error) => e);
    expect((error as Error).message).toContain('deadlock detected');
    expect(await fileIds(db)).toContain(fileOf(versionOf(OWNER)));
    expect(dbMock.dbWrite.modelFile.create).not.toHaveBeenCalled();
  });

  it("refuses a new upload behind a weights-locked version's file", async () => {
    await lockVersion(versionOf(OWNER));

    await expect(replace()).rejects.toThrow(/locked/);
    expect(await fileIds(db)).toContain(fileOf(versionOf(OWNER)));
    expect(dbMock.dbWrite.modelFile.create).not.toHaveBeenCalled();
    expect(mockDeleteObject).not.toHaveBeenCalled();
  });
});

describe("a new upload behind an owner's Training Data", () => {
  const version = versionOf(OWNER);
  const file = fileOf(version);
  beforeEach(async () => {
    await db.exec(`UPDATE "ModelFile" SET type = 'Training Data' WHERE id = ${file}`);
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue({
      id: file,
      name: 'dataset.zip',
      overrideName: null,
      url: urlOf(version),
      type: 'Training Data',
      visibility: 'Private',
      metadata: {},
      modelVersionId: version,
      sizeKB: 1,
      modelVersion: {
        modelId: OWNER * 10,
        baseModel: 'SDXL 1.0',
        status: 'Draft',
        trainingStatus: null,
        uploadType: 'Trained',
        model: { type: 'LORA', userId: OWNER },
      },
    } as never);
    dbMock.dbWrite.modelFile.create.mockResolvedValue({ id: 990200002 } as never);
  });
  const replace = (isModerator = false) =>
    updateFile({
      id: file,
      url: 'https://files.example.invalid/new-dataset',
      userId: OWNER,
      isModerator,
    });
  const oldRow = async () =>
    (
      await db.query<{ url: string; deletedAt: Date | null }>(
        `SELECT url, "deletedAt" FROM "ModelFile" WHERE id = ${file}`
      )
    ).rows[0];
  const dueForPurge = async () => {
    const query = buildDeletedFilesQuery();
    return (await db.query<{ id: number }>(query.text, query.values)).rows.map((r) => r.id);
  };
  const thirtyOneDaysLater = () =>
    db.exec(`UPDATE "ModelFile" SET "deletedAt" = now() - interval '31 days' WHERE id = ${file}`);

  it('keeps the old dataset, bytes and all, as a removed file', async () => {
    await replace();

    const row = await oldRow();
    expect(row?.url).toBe(urlOf(version));
    expect(row?.deletedAt).not.toBeNull();
    expect(dbMock.dbWrite.modelFile.create).toHaveBeenCalled();
    expect(mockDeleteObject).not.toHaveBeenCalled();
    expect(mockDeregister).not.toHaveBeenCalled();
  });

  it('purges the kept dataset 31 days later', async () => {
    await replace();
    await thirtyOneDaysLater();

    expect(await dueForPurge()).toContain(file);
  });

  it('holds the kept dataset past 30 days while a report on its version is open', async () => {
    await db.query(`INSERT INTO "CsamReport" (details) VALUES ($1)`, [
      JSON.stringify({ modelVersionIds: [version] }),
    ]);
    await replace();
    await thirtyOneDaysLater();

    expect(await fileIds(db)).toContain(file);
    expect(await dueForPurge()).not.toContain(file);
  });

  it("a moderator's new upload deletes the old dataset", async () => {
    await replace(true);

    expect(await fileIds(db)).not.toContain(file);
    expect(mockDeleteObject).toHaveBeenCalledWith(urlOf(version));
  });
});
