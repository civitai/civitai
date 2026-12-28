import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** The trainer's submit checks the version's trigger word before claiming the version or charging
 *  (real rule, classifier mocked). */

import type * as TrainingConstants from '~/shared/constants/training.constants';

// The classic trainer's submit is date-gated; these cases cover a run it still accepts.
vi.mock('~/shared/constants/training.constants', async (importOriginal) => ({
  ...(await importOriginal<typeof TrainingConstants>()),
  isClassicTrainerRetired: () => false,
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({ submitWorkflow: vi.fn() }));
vi.mock('~/server/services/training.service', () => ({
  getTrainingServiceStatus: vi.fn(async () => ({ available: true, blockedModels: [] })),
}));
vi.mock('~/utils/s3-utils', () => ({
  getGetUrl: vi.fn(async () => ({ url: 'https://example.com/data.zip' })),
  getB2S3Client: vi.fn(),
  isB2Url: vi.fn(() => false),
}));
const classifyPromptExternally = vi.hoisted(() =>
  vi.fn(async (_prompt: string, _source?: string) => ({
    categories: [] as string[],
    externalError: null,
  }))
);
vi.mock('~/server/services/orchestrator/promptAuditing', () => ({ classifyPromptExternally }));

import { createTrainingWorkflow } from '~/server/services/orchestrator/training/training.orch';
import { submitWorkflow } from '~/server/services/orchestrator/workflows';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

const givenTrainingRow = (trainedWords: string[]) => {
  dbMock.dbWrite.$queryRaw.mockResolvedValue([
    {
      trainingDetails: {
        baseModel: 'krea2',
        baseModelType: 'krea2',
        params: { engine: 'ai-toolkit', ecosystem: 'krea2', epochs: 10, resolution: 1024 },
        samplePrompts: ['a', 'b', 'c'],
      },
      modelName: 'Test LoRA',
      trainedWords,
      userId: 7,
      trainingUrl: 'https://example.com/data.zip',
      fileId: 900,
      fileMetadata: {},
      modelVersionId: 55,
      modelVersionMetadata: {},
    },
  ]);
  dbMock.dbWrite.modelFile.count.mockResolvedValue(1);
};

const submit = () =>
  createTrainingWorkflow({
    modelVersionId: 55,
    token: 'tok',
    user: { id: 7, isModerator: false } as never,
    features: { krea2Training: true, trainingStepsPricing: true } as never,
    domain: 'red',
  } as never);

describe('createTrainingWorkflow trigger word check', () => {
  beforeEach(() => {
    setEnv({ WEBHOOK_URL: 'https://webhook.test', WEBHOOK_TOKEN: 't' });
    vi.mocked(submitWorkflow).mockReset();
    vi.mocked(submitWorkflow).mockResolvedValue({
      id: 'wf-1',
      transactions: { list: [] },
    } as never);
    dbMock.dbWrite.modelFile.update.mockResolvedValue({});
    dbMock.dbWrite.modelVersion.update.mockResolvedValue({});
    dbMock.dbWrite.modelVersion.updateMany.mockReset();
    dbMock.dbWrite.modelVersion.updateMany.mockResolvedValue({ count: 1 });
  });

  it('submits a clean trigger word', async () => {
    givenTrainingRow(['mystyle']);
    await submit();
    expect(classifyPromptExternally).toHaveBeenCalledWith('mystyle', expect.anything());
    expect(submitWorkflow).toHaveBeenCalledTimes(1);
  });

  it('refuses a hard trigger word before claiming the version or submitting', async () => {
    givenTrainingRow(['8 year old girl']);
    await expect(submit()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(dbMock.dbWrite.modelVersion.updateMany).not.toHaveBeenCalled();
    expect(submitWorkflow).not.toHaveBeenCalled();
  });
});

// A merge can move a dataset its owner deleted onto a version that still trains, so the submit's
// own read must skip it. Against Postgres, so a dropped `deletedAt` filter fails here.
describe('createTrainingWorkflow on a version whose only dataset its owner deleted', () => {
  let h: Awaited<ReturnType<typeof startPglitePrisma>>;
  beforeAll(async () => {
    h = await startPglitePrisma(`
      CREATE TABLE "Model" (
        id int PRIMARY KEY, "userId" int, name text, meta jsonb, "deletedAt" timestamp(3)
      );
      CREATE TABLE "ModelVersion" (
        id int PRIMARY KEY, "modelId" int, "trainingDetails" jsonb, "trainedWords" text[], meta jsonb
      );
      CREATE TABLE "ModelFile" (
        id int PRIMARY KEY, "modelVersionId" int, type text, url text, metadata jsonb,
        "sizeKB" float8, "deletedAt" timestamp(3)
      );
      INSERT INTO "Model" (id, "userId", name) VALUES (1, 7, 'm');
      INSERT INTO "ModelVersion" (id, "modelId", "trainingDetails", "trainedWords")
        VALUES (55, 1, '{}', '{}');
      INSERT INTO "ModelFile" (id, "modelVersionId", type, url, "sizeKB", "deletedAt")
        VALUES (900, 55, 'Training Data', 'https://files/900.zip', 10, now());
    `);
  });
  afterAll(() => h.stop());
  beforeEach(() => {
    setEnv({ WEBHOOK_URL: 'https://webhook.test', WEBHOOK_TOKEN: 't' });
    dbMock.dbWrite.$queryRaw.mockImplementation((...a: Parameters<typeof h.prisma.$queryRaw>) =>
      h.prisma.$queryRaw(...a)
    );
  });

  it('finds no dataset to train on', async () => {
    await expect(submit()).rejects.toThrow('Invalid model version');
    expect(submitWorkflow).not.toHaveBeenCalled();
  });
});
