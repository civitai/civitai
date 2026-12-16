import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// Publishing a model only touches that model's own versions: a version id that belongs to a
// different model is dropped before anything is written, and every version write is also scoped by
// modelId.

const { mockTx } = vi.hoisted(() => ({
  mockTx: {
    model: {
      update: vi.fn(),
      updateMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findUnique: vi.fn(async () => ({ status: 'Draft', availability: 'Public', meta: null })),
    },
    modelVersion: { findFirst: vi.fn(), updateMany: vi.fn() },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(async () => []),
  },
}));

vi.mock('~/server/db/db-lag-helpers', () => ({
  preventReplicationLag: vi.fn(),
  getDbWithoutLag: vi.fn(async () => dbMock.dbRead),
  preventModelVersionLagBatch: vi.fn(),
}));
const { syncReviewsOfMovedPosts } = vi.hoisted(() => ({ syncReviewsOfMovedPosts: vi.fn() }));
vi.mock('~/server/services/resourceReview.visibility', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  syncReviewsOfMovedPosts,
}));
vi.mock('~/server/db/pgDb', () => ({ pgDbRead: {}, pgDbWrite: {}, pgDbReadLong: {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: null, Tracker: class {} }));
vi.mock('~/server/flipt/client', () => ({ isFlipt: vi.fn(() => false), FLIPT_FEATURE_FLAGS: {} }));
vi.mock('~/server/metrics', () => ({ modelMetrics: {} }));
vi.mock('~/server/redis/caches', () => ({
  dataForModelsCache: {},
  modelTagCache: { refresh: vi.fn() },
  modelVotableTagsCache: { bust: vi.fn() },
  userBasicCache: {},
  userModelCountCache: { refresh: vi.fn() },
}));
vi.mock('~/server/search-index', () => ({
  collectionsSearchIndex: { queueUpdate: vi.fn() },
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
  modelsSearchIndex: { queueUpdate: vi.fn() },
}));
vi.mock('~/server/services/auction.service', () => ({
  deleteBidsForModel: vi.fn(),
  getLastAuctionReset: vi.fn(),
}));
vi.mock('~/server/services/buzz.service', () => ({}));
vi.mock('~/server/services/blocked-browsing-tags.service', () => ({
  enforceBlockedBrowsingTagsForModels: vi.fn(),
}));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedLinkDomain: vi.fn(),
  throwOnBlockedUserContent: vi.fn(),
}));
vi.mock('~/server/services/collection.service', () => ({
  getAvailableCollectionItemsFilterForUser: vi.fn(),
  getUserCollectionPermissionsById: vi.fn(),
  saveItemInCollections: vi.fn(),
}));
vi.mock('~/server/services/cosmetic.service', () => ({ getCosmeticsForEntity: vi.fn() }));
vi.mock('~/server/services/creator-program.service', () => ({
  getValidCreatorMembershipMap: vi.fn(),
}));
vi.mock('~/server/services/generation/generation.service', () => ({
  getUnavailableResources: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  getImagesForModelVersion: vi.fn(),
  getImagesForModelVersionCache: {},
  queueImageSearchIndexUpdate: vi.fn(),
}));
vi.mock('~/server/services/model-file.service', () => ({ getFilesForModelVersionCache: {} }));
vi.mock('~/server/services/model-version.service', () => ({
  bustMvCache: vi.fn(),
  createModelVersionPostFromTraining: vi.fn(),
  publishModelVersionsWithEarlyAccess: vi.fn(),
}));
vi.mock('~/server/services/moderator.service', () => ({ trackModActivity: vi.fn() }));
vi.mock('~/server/services/subscriptions.service', () => ({ getHighestTierSubscription: vi.fn() }));
vi.mock('~/server/services/system-cache', () => ({ getCategoryTags: vi.fn() }));
vi.mock('~/server/services/user.service', () => ({
  deleteBasicDataForUser: vi.fn(),
  getCosmeticsForUsers: vi.fn(),
  getProfilePicturesForUsers: vi.fn(),
}));
vi.mock('~/server/utils/cache-helpers', () => ({
  bustFetchThroughCache: vi.fn(),
  fetchThroughCache: vi.fn(),
}));
vi.mock('~/utils/s3-utils', () => ({ deleteModelFileObjects: vi.fn() }));
vi.mock('~/utils/storage-resolver', () => ({ deregisterFileLocationsBatch: vi.fn() }));

import { publishModelVersionsWithEarlyAccess } from '~/server/services/model-version.service';
import { publishModelById } from '~/server/services/model.service';

const MODEL_ID = 42;
const OWNER_ID = 7;
const OWN_VERSION_ID = 100;
const OTHER_MODEL_ID = 43;
const OTHER_MODEL_VERSION_ID = 200;

type VersionRow = { id: number; modelId: number; status: string };
let versions: VersionRow[] = [];

type VersionWhere = { id?: { in?: number[] }; modelId?: number };
const matches = (row: VersionRow, where: VersionWhere) =>
  (where.id?.in === undefined || where.id.in.includes(row.id)) &&
  (where.modelId === undefined || row.modelId === where.modelId);

const rawSql = () =>
  [...mockTx.$executeRaw.mock.calls, ...mockTx.$queryRaw.mock.calls].map(([strings]) =>
    (strings as string[]).join('?')
  );

beforeEach(() => {
  vi.clearAllMocks();
  versions = [
    { id: OWN_VERSION_ID, modelId: MODEL_ID, status: 'Draft' },
    { id: OTHER_MODEL_VERSION_ID, modelId: OTHER_MODEL_ID, status: 'Draft' },
  ];
  dbMock.dbWrite.$transaction.mockImplementation((fn: (tx: typeof mockTx) => unknown) =>
    fn(mockTx)
  );
  dbMock.dbWrite.modelVersion.findMany.mockImplementation((async ({
    where,
  }: {
    where: VersionWhere;
  }) => versions.filter((row) => matches(row, where)).map(({ id }) => ({ id }))) as never);
  mockTx.modelVersion.updateMany.mockImplementation(
    async ({ where, data }: { where: VersionWhere; data: { status: string } }) => {
      const hit = versions.filter((row) => matches(row, where));
      hit.forEach((row) => (row.status = data.status));
      return { count: hit.length };
    }
  );
  mockTx.model.update.mockResolvedValue({
    id: MODEL_ID,
    userId: OWNER_ID,
    nsfw: false,
    modelVersions: [{ id: OWN_VERSION_ID, baseModel: 'Illustrious' }],
    status: 'Published',
  });
  mockTx.model.updateMany.mockResolvedValue({ count: 0 });
  mockTx.modelVersion.findFirst.mockResolvedValue(null);
  mockTx.$executeRaw.mockResolvedValue(0);
  dbMock.dbWrite.post.findMany.mockResolvedValue([]);
  dbMock.dbWrite.image.findMany.mockResolvedValue([]);
  dbMock.dbWrite.$executeRaw.mockResolvedValue(0);
});

describe('publishModelById only touches the model’s own versions', () => {
  it('publishes the model’s version and drops a version id from another model', async () => {
    await publishModelById({
      id: MODEL_ID,
      versionIds: [OWN_VERSION_ID, OTHER_MODEL_VERSION_ID],
    });

    expect(publishModelVersionsWithEarlyAccess).toHaveBeenCalledTimes(1);
    expect(publishModelVersionsWithEarlyAccess).toHaveBeenCalledWith(
      expect.objectContaining({ modelVersionIds: [OWN_VERSION_ID], modelId: MODEL_ID })
    );
  });

  it('publishes no version when every id belongs to another model', async () => {
    await publishModelById({ id: MODEL_ID, versionIds: [OTHER_MODEL_VERSION_ID] });

    expect(publishModelVersionsWithEarlyAccess).not.toHaveBeenCalled();
  });

  it('a scheduled publish leaves another model’s version as it was', async () => {
    await publishModelById({
      id: MODEL_ID,
      versionIds: [OWN_VERSION_ID, OTHER_MODEL_VERSION_ID],
      publishedAt: new Date(Date.now() + 86_400_000),
    });

    expect(versions).toEqual([
      { id: OWN_VERSION_ID, modelId: MODEL_ID, status: 'Scheduled' },
      { id: OTHER_MODEL_VERSION_ID, modelId: OTHER_MODEL_ID, status: 'Draft' },
    ]);
  });

  it('scopes every version write to the model, not only the id list', async () => {
    await publishModelById({
      id: MODEL_ID,
      versionIds: [OWN_VERSION_ID],
      publishedAt: new Date(Date.now() + 86_400_000),
    });

    expect(mockTx.modelVersion.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: { in: [OWN_VERSION_ID] }, modelId: MODEL_ID }),
      data: { status: 'Scheduled' },
    });
    const versionPublishedAt = rawSql().find((sql) => sql.includes('UPDATE "ModelVersion"'));
    expect(versionPublishedAt).toMatch(/WHERE id IN \(\?\)\s+AND "modelId" = \?\s+AND/);
    const postRestore = rawSql().find((sql) => sql.includes('UPDATE "Post" p'));
    expect(postRestore).toMatch(/WHERE mv\.id = p\."modelVersionId"\s+AND mv\."modelId" = \?\s/);
  });
});

describe('publishModelById meta', () => {
  // JSON `null` here is what the `COALESCE(meta, '{}') || x` writers turned into `[null, x]`, which
  // prepare-leaderboard's jsonb_set then threw on (2026-10-18). `{}` is the column's own default.
  it('stores an empty object, not JSON null, when published without meta', async () => {
    await publishModelById({ id: MODEL_ID, versionIds: [OWN_VERSION_ID] });

    // toStrictEqual: Prisma.JsonNull is a class instance with no own keys, so plain equality takes it for {}.
    expect(mockTx.model.update.mock.calls[0][0].data.meta).toStrictEqual({});
  });

  it('stores the meta it is given', async () => {
    await publishModelById({
      id: MODEL_ID,
      versionIds: [OWN_VERSION_ID],
      meta: { showcaseCollectionId: 3 },
    });

    expect(mockTx.model.update.mock.calls[0][0].data.meta).toStrictEqual({
      showcaseCollectionId: 3,
    });
  });
});

describe('publishModelById and the reviews written from its posts', () => {
  // Post 7 is the one a takedown or a queued delete kept down: its trigger nulled the publish.
  it('releases only the posts the restore moved and put up, and leaves out the one kept down', async () => {
    dbMock.dbWrite.post.findMany.mockResolvedValue([{ id: 5 }, { id: 6 }]);
    mockTx.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) =>
      Array.isArray(strings) && strings.join('?').includes('UPDATE "Post"')
        ? [
            { id: 5, publishedAt: new Date('2026-01-01') },
            { id: 7, publishedAt: null },
          ]
        : []) as never);

    await publishModelById({ id: MODEL_ID, versionIds: [OWN_VERSION_ID] });

    expect(syncReviewsOfMovedPosts).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ change: 'publish', postIds: [5] })
    );
    expect(dbMock.dbWrite.post.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { notIn: [7] } }) })
    );
  });
});

// Its posts may have been live while it was Private; the Knights publish sweep reads posts by
// publishedAt and never reaches them, so the publish offers the version itself.
describe('publishModelById offers versions that leave Private to the Knights', () => {
  // The offer's config read fails, so queueLeftPrivateForKnights logs the version ids it was given:
  // that log is what these read. It runs unawaited, so each read waits a tick for it.
  beforeEach(() => {
    redisMock.sysRedis.get.mockRejectedValue(new Error('config read failed'));
  });
  afterEach(() => {
    redisMock.sysRedis.get.mockReset();
  });
  const offered = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    return loggingMock.logToAxiom.mock.calls
      .map(([entry]) => entry as { type?: string; ids?: number[] })
      .filter((entry) => entry?.type === 'knights-v2-left-private-error')
      .map((entry) => entry.ids);
  };
  const hiddenRead = (rows: { id: number; status: string; availability: string }[]) =>
    mockTx.$queryRaw.mockImplementation((async (strings: string[]) =>
      strings.join('?').includes("AND availability IN ('Private', 'Unsearchable')")
        ? rows
        : []) as never);
  const privateRead = (ids: number[]) =>
    hiddenRead(ids.map((id) => ({ id, status: 'Draft', availability: 'Private' })));
  const restored = () =>
    (
      mockTx.modelVersion.updateMany.mock.calls as [
        { where: { id?: { in: number[] } }; data: { availability?: string } }
      ][]
    )
      .filter(([{ data }]) => data.availability)
      .map(([{ where, data }]) => [where.id?.in, data.availability]);

  // A moderator may have hidden a live version; publishing the model again keeps that, the rule
  // versionAvailabilityOnSave applies to a save. A version not yet live takes the publish's Public.
  it('keeps a live Private version Private, and offers nothing', async () => {
    hiddenRead([{ id: OWN_VERSION_ID, status: 'Published', availability: 'Private' }]);
    await publishModelById({ id: MODEL_ID, versionIds: [OWN_VERSION_ID] });
    expect(restored()).toEqual([[[OWN_VERSION_ID], 'Private']]);
    expect(await offered()).toEqual([]);
  });

  it('keeps a live Unsearchable version Unsearchable', async () => {
    hiddenRead([{ id: OWN_VERSION_ID, status: 'Published', availability: 'Unsearchable' }]);
    await publishModelById({ id: MODEL_ID, versionIds: [OWN_VERSION_ID] });
    expect(restored()).toEqual([[[OWN_VERSION_ID], 'Unsearchable']]);
  });

  it('makes a live Unsearchable version Private when its model is Private', async () => {
    hiddenRead([{ id: OWN_VERSION_ID, status: 'Published', availability: 'Unsearchable' }]);
    mockTx.model.update.mockResolvedValueOnce({
      id: MODEL_ID,
      userId: OWNER_ID,
      nsfw: false,
      modelVersions: [{ id: OWN_VERSION_ID, baseModel: 'Illustrious' }],
      status: 'Published',
      availability: 'Private',
    });
    await publishModelById({ id: MODEL_ID, versionIds: [OWN_VERSION_ID] });
    expect(restored()).toEqual([[[OWN_VERSION_ID], 'Private']]);
  });

  it('neither restores nor offers an Unsearchable version it publishes now', async () => {
    hiddenRead([{ id: OWN_VERSION_ID, status: 'Draft', availability: 'Unsearchable' }]);
    await publishModelById({ id: MODEL_ID, versionIds: [OWN_VERSION_ID] });
    expect(restored()).toEqual([]);
    expect(await offered()).toEqual([]);
  });

  it('offers a Private version it publishes now', async () => {
    privateRead([OWN_VERSION_ID]);
    await publishModelById({ id: MODEL_ID, versionIds: [OWN_VERSION_ID] });
    expect(restored()).toEqual([]);
    expect(await offered()).toEqual([[OWN_VERSION_ID]]);
  });

  it('offers nothing when none of its versions was Private', async () => {
    privateRead([]);
    await publishModelById({ id: MODEL_ID, versionIds: [OWN_VERSION_ID] });
    expect(await offered()).toEqual([]);
  });

  // A scheduled version keeps its availability until the go-live job, which offers it then.
  it('offers nothing for a version it schedules', async () => {
    privateRead([OWN_VERSION_ID]);
    await publishModelById({
      id: MODEL_ID,
      versionIds: [OWN_VERSION_ID],
      publishedAt: new Date(Date.now() + 86_400_000),
    });
    expect(await offered()).toEqual([]);
  });
});
