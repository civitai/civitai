import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// Every path that writes a model and its versions in one transaction must lock the model first:
// the model takedown and model publish paths do, and one taking the version first can deadlock them.
// call shape.

vi.mock('~/server/cloudflare/client', () => ({ purgeCache: vi.fn() }));
vi.mock('~/server/utils/url-helpers', () => ({
  getBaseUrl: () => 'https://civitai.com',
  getInternalUrl: () => 'http://localhost:3000',
}));
vi.mock('~/server/prom/client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, dbReadFallbackCounter: { inc: vi.fn() } };
});
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: null }));
vi.mock('~/server/redis/caches', () => ({
  dataForModelsCache: { refresh: vi.fn() },
  modelVersionAccessCache: { refresh: vi.fn() },
  modelVersionPublicDonationGoalsCache: {},
  modelVersionResourceCache: {},
}));
vi.mock('~/server/redis/resource-data.redis', () => ({ resourceDataCache: { bust: vi.fn() } }));
vi.mock('~/server/search-index', () => ({
  modelsSearchIndex: { queueUpdate: vi.fn() },
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
}));
vi.mock('~/server/utils/cache-helpers', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createCachedObject: () => ({ fetch: vi.fn(async () => ({})), bust: vi.fn() }),
    bustFetchThroughCache: vi.fn(),
  };
});
vi.mock('~/server/services/auction.service', () => ({ deleteBidsForModelVersion: vi.fn() }));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedLinkDomain: vi.fn(),
  throwOnBlockedUserContent: vi.fn(),
}));
vi.mock('~/server/services/buzz.service', () => ({}));
vi.mock('~/server/services/common.service', () => ({ hasEntityAccess: vi.fn() }));
vi.mock('~/server/services/donation-goal.service', () => ({ checkDonationGoalComplete: vi.fn() }));
vi.mock('~/server/services/image.service', () => ({
  imagesForModelVersionsCache: { refresh: vi.fn() },
  uploadImageFromUrl: vi.fn(),
}));
vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));
vi.mock('~/server/services/orchestrator/models', () => ({ bustOrchestratorModelCache: vi.fn() }));
vi.mock('~/server/services/post.service', () => ({ addPostImage: vi.fn(), createPost: vi.fn() }));
vi.mock('~/server/services/model.service', () => ({ updateModelLastVersionAt: vi.fn() }));
vi.mock('~/server/services/model-file.service', () => ({
  deleteFilesForModelVersionCache: vi.fn(),
  findOfficialFileByHash: vi.fn(),
  markFileReplaced: vi.fn(),
}));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, preventModelVersionLag: vi.fn() };
});
vi.mock('~/utils/s3-utils', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, deleteModelFileObjects: vi.fn() };
});

import { publishModelVersionById } from '~/server/services/model-version.service';

const VERSION_ID = 101;
const MODEL_ID = 202;
const OWNER_ID = 303;

const sqlOf = ([strings, ...values]: unknown[]) =>
  Prisma.sql(strings as TemplateStringsArray, ...values).text;

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.modelVersion.findUniqueOrThrow.mockResolvedValue({
    id: VERSION_ID,
    name: 'v1',
    baseModel: 'Illustrious',
    publishedAt: null,
    meta: {},
    // Never published, so the publish also writes the model row.
    model: {
      userId: OWNER_ID,
      type: 'LORA',
      name: 'model',
      availability: 'Public',
      publishedAt: null,
      nsfw: false,
      meta: {},
    },
  });
  dbMock.dbWrite.paidAccess.findFirst.mockResolvedValue(null);
  dbMock.dbWrite.modelVersion.update.mockResolvedValue({
    id: VERSION_ID,
    modelId: MODEL_ID,
    baseModel: 'Illustrious',
    model: { userId: OWNER_ID, id: MODEL_ID, type: 'LORA', nsfw: false },
  });
  dbMock.dbWrite.post.findMany.mockResolvedValue([]);
  dbMock.dbWrite.image.findMany.mockResolvedValue([]);
  dbMock.dbRead.modelFileHash.findMany.mockResolvedValue([]);
});

it.each([false, true])(
  'publishModelVersionById (enforceTakedown %s) locks the model before it writes the version',
  async (enforceTakedown) => {
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown });

    const modelLock = dbMock.dbWrite.$queryRaw.mock.calls.findIndex((args) => {
      const sql = sqlOf(args);
      return sql.includes('FROM "Model"') && sql.includes('FOR NO KEY UPDATE');
    });
    expect(modelLock).toBeGreaterThanOrEqual(0);
    const lockOrder = dbMock.dbWrite.$queryRaw.mock.invocationCallOrder[modelLock];
    const versionWrite = dbMock.dbWrite.modelVersion.update.mock.invocationCallOrder[0];
    expect(versionWrite).toBeDefined();
    expect(lockOrder).toBeLessThan(versionWrite);
  }
);

// A version that leaves Private on publish can carry posts that were already live; the Knights
// publish sweep reads posts by publishedAt and never reaches them, so the publish offers them itself.
describe('publishModelVersionById offers a version that leaves Private to the Knights', () => {
  let defaultQueryRaw: ReturnType<typeof dbMock.dbWrite.$queryRaw.getMockImplementation>;
  // The offer's config read fails, so queueLeftPrivateForKnights logs the version ids it was given:
  // that log is what these read. It runs unawaited, so each read waits a tick for it.
  beforeEach(() => {
    defaultQueryRaw = dbMock.dbWrite.$queryRaw.getMockImplementation();
    redisMock.sysRedis.get.mockRejectedValue(new Error('config read failed'));
  });
  afterEach(() => {
    redisMock.sysRedis.get.mockReset();
    if (defaultQueryRaw) dbMock.dbWrite.$queryRaw.mockImplementation(defaultQueryRaw);
    else dbMock.dbWrite.$queryRaw.mockReset();
  });
  const offered = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    return loggingMock.logToAxiom.mock.calls
      .map(([entry]) => entry as { type?: string; ids?: number[] })
      .filter((entry) => entry?.type === 'knights-v2-left-private-error')
      .map((entry) => entry.ids);
  };

  /** The version as the publish reads it under its lock, and its model's availability. */
  function stub({
    status,
    availability,
    modelAvailability = 'Public',
  }: {
    status: string;
    availability: string;
    modelAvailability?: string;
  }) {
    dbMock.dbRead.modelVersion.findUniqueOrThrow.mockResolvedValue({
      id: VERSION_ID,
      name: 'v1',
      baseModel: 'Illustrious',
      publishedAt: null,
      meta: {},
      model: {
        userId: OWNER_ID,
        type: 'LORA',
        name: 'model',
        availability: modelAvailability,
        publishedAt: new Date(0),
        nsfw: false,
        meta: {},
      },
    });
    dbMock.dbWrite.$queryRaw.mockImplementation((async (...args: unknown[]) =>
      sqlOf(args).includes('SELECT status, availability FROM "ModelVersion"')
        ? [{ status, availability }]
        : []) as never);
  }

  const writtenAvailability = () =>
    (dbMock.dbWrite.modelVersion.update.mock.calls as [{ data: { availability?: string } }][]).map(
      ([{ data }]) => data.availability
    );

  // A moderator may have hidden a live version; republishing it keeps that, as a save does.
  it('keeps a live Private version republished into a Public model Private, and offers nothing', async () => {
    stub({ status: 'Published', availability: 'Private' });
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(writtenAvailability()).toEqual([undefined]);
    expect(await offered()).toEqual([]);
  });

  it('keeps a live Unsearchable version republished into a Public model Unsearchable', async () => {
    stub({ status: 'Published', availability: 'Unsearchable' });
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(writtenAvailability()).toEqual([undefined]);
  });

  it('keeps a live Private version a future-dated publish keeps live Private', async () => {
    stub({ status: 'Published', availability: 'Private' });
    await publishModelVersionById({
      id: VERSION_ID,
      publishedAt: new Date(Date.now() + 86_400_000),
      enforceTakedown: true,
    });
    expect(writtenAvailability()).toEqual([undefined]);
    expect(await offered()).toEqual([]);
  });

  it("gives a live Public version its model's availability on republish", async () => {
    stub({ status: 'Published', availability: 'Public', modelAvailability: 'Unsearchable' });
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(writtenAvailability()).toEqual(['Unsearchable']);
  });

  it('offers nothing when the publish rolls back', async () => {
    stub({ status: 'Draft', availability: 'Private' });
    const txImpl = dbMock.dbWrite.$transaction.getMockImplementation();
    dbMock.dbWrite.$transaction.mockImplementation((async (...args: unknown[]) => {
      if (txImpl) await (txImpl as (...a: unknown[]) => Promise<unknown>)(...args);
      throw new Error('could not serialize access');
    }) as never);
    try {
      await expect(
        publishModelVersionById({ id: VERSION_ID, enforceTakedown: true })
      ).rejects.toThrow('could not serialize access');
      expect(await offered()).toEqual([]);
    } finally {
      if (txImpl) dbMock.dbWrite.$transaction.mockImplementation(txImpl);
    }
  });

  it('offers a Private draft published now', async () => {
    stub({ status: 'Draft', availability: 'Private' });
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(await offered()).toEqual([[VERSION_ID]]);
  });

  it('offers a Private version published with early access', async () => {
    stub({ status: 'Draft', availability: 'Private' });
    dbMock.dbWrite.paidAccess.findFirst.mockResolvedValue({ entityId: VERSION_ID });
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([
      {
        id: VERSION_ID,
        name: 'v1',
        baseModel: 'Illustrious',
        publishedAt: null,
        model: { id: MODEL_ID, userId: OWNER_ID, name: 'model', nsfw: false, meta: {} },
      },
    ]);
    dbMock.dbWrite.paidAccess.findUnique.mockResolvedValue(null);
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(await offered()).toEqual([[VERSION_ID]]);
  });

  it('keeps a live Private version republished with early access Private, and offers nothing', async () => {
    stub({ status: 'Published', availability: 'Private' });
    dbMock.dbWrite.paidAccess.findFirst.mockResolvedValue({ entityId: VERSION_ID });
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([
      {
        id: VERSION_ID,
        name: 'v1',
        baseModel: 'Illustrious',
        publishedAt: new Date(0),
        model: { id: MODEL_ID, userId: OWNER_ID, name: 'model', nsfw: false, meta: {} },
      },
    ]);
    dbMock.dbWrite.paidAccess.findUnique.mockResolvedValue(null);
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(writtenAvailability().at(-1)).toBe('Private');
    expect(await offered()).toEqual([]);
  });

  it('keeps a live Unsearchable version republished with early access Unsearchable', async () => {
    stub({ status: 'Published', availability: 'Unsearchable' });
    dbMock.dbWrite.paidAccess.findFirst.mockResolvedValue({ entityId: VERSION_ID });
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([
      {
        id: VERSION_ID,
        name: 'v1',
        baseModel: 'Illustrious',
        publishedAt: new Date(0),
        model: { id: MODEL_ID, userId: OWNER_ID, name: 'model', nsfw: false, meta: {} },
      },
    ]);
    dbMock.dbWrite.paidAccess.findUnique.mockResolvedValue(null);
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(writtenAvailability().at(-1)).toBe('Unsearchable');
  });

  it('makes a live Unsearchable version republished with early access Private on a Private model', async () => {
    stub({ status: 'Published', availability: 'Unsearchable', modelAvailability: 'Private' });
    dbMock.dbWrite.paidAccess.findFirst.mockResolvedValue({ entityId: VERSION_ID });
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([
      {
        id: VERSION_ID,
        name: 'v1',
        baseModel: 'Illustrious',
        publishedAt: new Date(0),
        model: { id: MODEL_ID, userId: OWNER_ID, name: 'model', nsfw: false, meta: {} },
      },
    ]);
    dbMock.dbWrite.paidAccess.findUnique.mockResolvedValue(null);
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(writtenAvailability().at(-1)).toBe('Private');
  });

  it('offers nothing for a version that was already Public', async () => {
    stub({ status: 'Draft', availability: 'Public' });
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(await offered()).toEqual([]);
  });

  it('offers nothing while the model is still Private', async () => {
    stub({ status: 'Draft', availability: 'Private', modelAvailability: 'Private' });
    await publishModelVersionById({ id: VERSION_ID, enforceTakedown: true });
    expect(await offered()).toEqual([]);
  });

  // Its images stay hidden until it goes live, and it stays Private until then, so the go-live job
  // is the one that offers it.
  it('leaves a version scheduled for later Private, and offers nothing yet', async () => {
    stub({ status: 'Draft', availability: 'Private' });
    await publishModelVersionById({
      id: VERSION_ID,
      publishedAt: new Date(Date.now() + 86_400_000),
      enforceTakedown: true,
    });
    const [[write]] = dbMock.dbWrite.modelVersion.update.mock.calls as [
      [{ data: { availability?: string } }]
    ];
    expect(write.data.availability).toBeUndefined();
    expect(await offered()).toEqual([]);
  });
});
