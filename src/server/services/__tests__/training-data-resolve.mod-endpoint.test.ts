import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

vi.setConfig({ hookTimeout: 60_000 });

/** A Training Studio publish leaves a `Training Data` row whose URL is the trained model;
 *  resolving it would serve weights labelled as training data. */

const resolveDownloadUrl = vi.hoisted(() => vi.fn());
vi.mock('~/utils/delivery-worker', () => ({ resolveDownloadUrl }));
// The restriction check reads the primary through Kysely: a PGlite holding every version below.
const pgHandle = vi.hoisted(() => ({ current: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => pgHandle.current);
  return { kyselyRead: db, kyselyWrite: db };
});
vi.mock('~/server/utils/moderator-endpoint', () => ({
  defineModeratorEndpoint: (_name: string, def: unknown) => def,
}));

type Actor = { id: number; isModerator?: boolean; permissions?: string[] };
type Handler = {
  handler: (input: { modelVersionId: number }, ctx: { actor: Actor }) => Promise<unknown>;
};
const findMany = dbMock.dbRead.modelFile.findMany;
const resolve = (await import('../../../server/api-routes/mod/training-data/resolve'))
  .default as unknown as Handler;
const actor = { actor: { id: 99 } };

const EPOCH_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/epoch-5.safetensors';
const ZIP_URL = 's3://bucket/training/123.zip';
const onModel = (meta: Record<string, unknown>) => ({ modelVersion: { model: { meta } } });
const studioModel = onModel({ trainingStudioWorkflowId: 'wf-studio' });

const row = (fields: Record<string, unknown>) => ({
  id: 1,
  name: 'v_training_data.zip',
  ...fields,
});

const VERSIONS = [123, 124, 125, 3407557];
beforeAll(async () => {
  pgHandle.current = await PGlite.create();
  await pgHandle.current.exec(CSAM_LINK_TABLES_SQL + WITHHELD_TABLES_SQL);
  await pgHandle.current.exec(`
    CREATE TABLE "Image" (
      id INTEGER PRIMARY KEY, url TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'image',
      "nsfwLevel" INTEGER NOT NULL DEFAULT 16, ingestion TEXT NOT NULL DEFAULT 'Scanned',
      "blockedFor" TEXT, "needsReview" TEXT, "userId" INTEGER NOT NULL DEFAULT 5, "postId" INTEGER,
      "pHash" BIGINT, minor BOOLEAN NOT NULL DEFAULT false, metadata JSONB NOT NULL DEFAULT '{}',
      "acceptableMinor" BOOLEAN NOT NULL DEFAULT false, poi BOOLEAN NOT NULL DEFAULT false,
      "scanJobs" JSONB, "tosViolation" BOOLEAN NOT NULL DEFAULT false
    );
    ALTER TABLE "User" ADD "deletedAt" TIMESTAMP, ADD "bannedAt" TIMESTAMP;
    ALTER TABLE "Model" ADD "userId" int;
    ALTER TABLE "CsamReport" ADD type text NOT NULL DEFAULT 'Image';
    INSERT INTO "Model" (id, meta, "userId") VALUES (1, '{}', 7);
    INSERT INTO "ModelVersion" (id, meta, "modelId")
      SELECT v, '{}', 1 FROM unnest(ARRAY[${VERSIONS.join(',')}]) v;
  `);
});
afterAll(() => pgHandle.current?.close());

beforeEach(() => {
  findMany.mockReset();
  resolveDownloadUrl.mockReset();
  resolveDownloadUrl.mockResolvedValue({ url: 'https://signed/url' });
});

describe('trainingData.resolve', () => {
  it("resolves the current dataset over an owner's replaced one", async () => {
    findMany.mockResolvedValue([
      row({
        id: 1,
        url: 's3://bucket/training/replaced.zip',
        metadata: {},
        deletedAt: new Date(),
        ...onModel({}),
      }),
      row({ id: 2, url: ZIP_URL, metadata: {}, deletedAt: null, ...onModel({}) }),
    ]);

    await resolve.handler({ modelVersionId: 123 }, actor);

    expect(resolveDownloadUrl).toHaveBeenCalledWith(
      2,
      ZIP_URL,
      'v_training_data.zip',
      expect.anything()
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ deletedAt: true }) })
    );
  });

  it('resolves the latest removed dataset when every one was removed', async () => {
    findMany.mockResolvedValue([
      row({
        id: 1,
        url: 's3://bucket/training/superseded.zip',
        metadata: {},
        deletedAt: new Date('2026-12-01'),
        ...onModel({}),
      }),
      row({ id: 2, url: ZIP_URL, metadata: {}, deletedAt: new Date('2026-12-02'), ...onModel({}) }),
    ]);

    await resolve.handler({ modelVersionId: 123 }, actor);

    expect(resolveDownloadUrl).toHaveBeenCalledWith(
      2,
      ZIP_URL,
      'v_training_data.zip',
      expect.anything()
    );
  });

  it('refuses the Training Studio row, whose URL is the selected epoch, and signs nothing', async () => {
    findMany.mockResolvedValue([
      row({
        url: EPOCH_URL,
        metadata: { selectedEpochUrl: EPOCH_URL, trainingResults: { workflowId: 'wf-studio' } },
        ...studioModel,
      }),
    ]);

    await expect(resolve.handler({ modelVersionId: 3407557 }, actor)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: expect.stringContaining('Training Studio'),
    });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it('refuses the row on a version added from a run to a model that never came from the Studio', async () => {
    findMany.mockResolvedValue([
      row({
        url: EPOCH_URL,
        metadata: { selectedEpochUrl: EPOCH_URL },
        modelVersion: { meta: { trainingStudioWorkflowId: 'wf-added' }, model: { meta: null } },
      }),
    ]);

    await expect(resolve.handler({ modelVersionId: 3407557 }, actor)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: expect.stringContaining('Training Studio'),
    });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it('still refuses that row when its file metadata no longer names the epoch', async () => {
    findMany.mockResolvedValue([
      row({
        url: EPOCH_URL,
        metadata: { trainingResults: { workflowId: 'wf-studio' } },
        ...studioModel,
      }),
    ]);

    await expect(resolve.handler({ modelVersionId: 3407557 }, actor)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it('resolves a zip on a model that never came from the Training Studio, whatever its metadata says', async () => {
    // The owner can write `selectedEpochUrl`; only the server-owned model meta marks a studio run.
    findMany.mockResolvedValue([
      row({ url: ZIP_URL, metadata: { selectedEpochUrl: ZIP_URL }, ...onModel({}) }),
    ]);

    await expect(resolve.handler({ modelVersionId: 123 }, actor)).resolves.toMatchObject({
      url: 'https://signed/url',
    });
    expect(resolveDownloadUrl).toHaveBeenCalledWith(
      1,
      ZIP_URL,
      'v_training_data.zip',
      expect.anything()
    );
  });

  it('resolves the Training Studio row once its dataset zip has been archived', async () => {
    findMany.mockResolvedValue([
      row({
        url: ZIP_URL,
        metadata: { selectedEpochUrl: EPOCH_URL, trainingResults: { workflowId: 'wf-studio' } },
        ...studioModel,
      }),
    ]);

    await expect(resolve.handler({ modelVersionId: 123 }, actor)).resolves.toMatchObject({
      url: 'https://signed/url',
    });
  });

  it('resolves an ordinary zip run on another version of a Training Studio model', async () => {
    findMany.mockResolvedValue([
      row({
        url: ZIP_URL,
        metadata: { selectedEpochUrl: EPOCH_URL, trainingResults: { workflowId: 'wf-zip-run' } },
        ...studioModel,
      }),
    ]);

    await expect(resolve.handler({ modelVersionId: 124 }, actor)).resolves.toMatchObject({
      url: 'https://signed/url',
    });
  });

  it('refuses any row on a weights-locked version, and signs nothing', async () => {
    findMany.mockResolvedValue([
      row({
        url: ZIP_URL,
        metadata: {},
        modelVersion: { meta: null, flags: ModelVersionFlag.WeightsLocked, model: { meta: null } },
      }),
    ]);

    await expect(resolve.handler({ modelVersionId: 3407557 }, actor)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });
});

// resolve is a moderator read and must still see owner-deleted files; Postgres, so an added
// `deletedAt` filter fails here.
describe('trainingData.resolve on a file its owner deleted', () => {
  let h: Awaited<ReturnType<typeof startPglitePrisma>>;
  beforeAll(async () => {
    h = await startPglitePrisma(`
      CREATE TABLE "Model" (id int PRIMARY KEY, meta jsonb DEFAULT '{}');
      CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int, meta jsonb DEFAULT '{}', flags int DEFAULT 0);
      CREATE TABLE "ModelFile" (
        id int PRIMARY KEY, "modelVersionId" int, url text, name text, type text, metadata jsonb,
        "dataPurged" bool DEFAULT false, "deletedAt" timestamp(3)
      );
      INSERT INTO "Model" (id) VALUES (1);
      INSERT INTO "ModelVersion" (id, "modelId") VALUES (125, 1);
      INSERT INTO "ModelFile" VALUES
        (1, 125, '${ZIP_URL}', 'v_training_data.zip', 'Training Data', NULL, false, now());
    `);
  });
  afterAll(() => h.stop());

  it('still resolves it for a moderator until it is purged', async () => {
    findMany.mockImplementation((args) => h.prisma.modelFile.findMany(args));
    await expect(resolve.handler({ modelVersionId: 125 }, actor)).resolves.toMatchObject({
      url: 'https://signed/url',
    });
  });
});

// The captions access rule (civitai/civitai#11981), applied to the dataset itself.
describe('trainingData.resolve on a restricted version', () => {
  const V = 123;
  const MOD = { id: 2, isModerator: true };
  const GRANTED = { id: 3, isModerator: true, permissions: ['csamReports'] };
  const executeRaw = dbMock.dbWrite.$executeRaw;

  beforeEach(async () => {
    findMany.mockResolvedValue([
      row({ url: ZIP_URL, metadata: {}, deletedAt: null, ...onModel({}) }),
    ]);
    executeRaw.mockReset();
    executeRaw.mockResolvedValue(1);
    await pgHandle.current.exec(`INSERT INTO "CsamReport" ("userId", type, details)
      VALUES (500, 'TrainingData', '{"modelVersionIds":[${V}]}')`);
  });
  afterEach(() => pgHandle.current.exec(`TRUNCATE "CsamReport" CASCADE`));

  it('refuses a moderator without the CSAM review grant, and signs nothing', async () => {
    await expect(resolve.handler({ modelVersionId: V }, { actor: MOD })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('still resolves an unrestricted version for that moderator', async () => {
    await expect(resolve.handler({ modelVersionId: 124 }, { actor: MOD })).resolves.toMatchObject({
      url: 'https://signed/url',
    });
  });

  it('resolves for the grant holder, after recording the access', async () => {
    executeRaw.mockImplementation((async () => {
      expect(resolveDownloadUrl).not.toHaveBeenCalled();
      return 1;
    }) as never);
    await expect(resolve.handler({ modelVersionId: V }, { actor: GRANTED })).resolves.toMatchObject(
      { url: 'https://signed/url' }
    );
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it('refuses the grant holder when the access cannot be recorded, and signs nothing', async () => {
    executeRaw.mockRejectedValue(new Error('db down'));
    await expect(resolve.handler({ modelVersionId: V }, { actor: GRANTED })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(resolveDownloadUrl).not.toHaveBeenCalled();
  });

  it('refuses when the check itself fails, and signs nothing', async () => {
    await pgHandle.current.exec(`ALTER TABLE "CsamReport" RENAME TO "CsamReportGone"`);
    try {
      await expect(resolve.handler({ modelVersionId: 124 }, { actor: MOD })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(resolveDownloadUrl).not.toHaveBeenCalled();
    } finally {
      await pgHandle.current.exec(`ALTER TABLE "CsamReportGone" RENAME TO "CsamReport"`);
    }
  });
});
