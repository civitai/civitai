import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type * as DbHelpers from '~/server/db/db-helpers';

/**
 * Coverage for the two model removal paths, which want OPPOSITE things.
 *
 * `collections_v3` denormalizes an image for each of a collection's first items, and
 * `prepareBatches` in collections.search-index.ts filters on
 * `c."createdAt" >= lastUpdatedAt` — so the incremental sweep only ever revisits NEWLY
 * CREATED collections. An existing collection is rebuilt only when something enqueues
 * it explicitly.
 *
 *   permaDeleteModelById  MUST enqueue. The rows genuinely go away, so the document
 *                         would otherwise keep a thumbnail that no longer resolves.
 *                         These tests assert the real resolve→enqueue chain: the
 *                         collections index client is the only thing mocked, so the
 *                         payload assertions pin the ids and the action that actually
 *                         reach it, and the ordering assertions pin that the resolve
 *                         happens before the cascade removes what it reads.
 *
 *   deleteModelById       MUST NOT enqueue. A soft delete leaves every row intact and
 *                         the index CTEs filter only on ingestion/needsReview, so a
 *                         rebuild re-emits the same image — the enqueue was a provable
 *                         no-op costing up to 10,000 queue writes per delete. The test
 *                         below pins its absence; see the comment there for what would
 *                         have to change for it to be worth re-adding.
 *
 * `unpublishModelById` was in an earlier revision of this file for the same reason as
 * the soft delete, and is not exercised here at all now that it has no enqueue.
 *
 * Fixture discipline: the model id, the collection ids and the version/post/image ids
 * are pairwise distinct and distinct from one another's magnitudes, so an id read from
 * the wrong variable cannot satisfy an assertion by coincidence.
 */

const {
  mockCollectionsQueueUpdate,
  mockModelsQueueUpdate,
  mockQueueImageSearchIndexUpdate,
  mockDeleteBidsForModel,
} = vi.hoisted(() => ({
  mockCollectionsQueueUpdate: vi.fn(),
  mockModelsQueueUpdate: vi.fn(),
  mockQueueImageSearchIndexUpdate: vi.fn(),
  mockDeleteBidsForModel: vi.fn(async () => ({ refundFailed: [] as string[] })),
}));

const { onStorySparkPostsHidden } = vi.hoisted(() => ({ onStorySparkPostsHidden: vi.fn() }));
vi.mock('~/server/events/points/hooks', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  onStorySparkPostsHidden,
}));
vi.mock('~/server/db/db-lag-helpers', () => ({
  preventReplicationLag: vi.fn(),
  getDbWithoutLag: vi.fn(async () => mockDbRead),
  preventModelVersionLagBatch: vi.fn(),
}));
vi.mock('~/server/db/db-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbHelpers>()),
  getCurrentLSN: vi.fn(async () => '0/ABC'),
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
  articlesSearchIndex: { queueUpdate: vi.fn() },
  collectionsSearchIndex: { queueUpdate: mockCollectionsQueueUpdate },
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
  modelsSearchIndex: { queueUpdate: mockModelsQueueUpdate },
}));
vi.mock('~/server/search-index/collections.search-index', () => ({
  collectionsSearchIndex: { queueUpdate: mockCollectionsQueueUpdate },
}));
vi.mock('~/server/search-index/models.search-index', () => ({
  modelsSearchIndex: { queueUpdate: mockModelsQueueUpdate },
}));
vi.mock('~/server/services/auction.service', () => ({
  deleteBidsForModel: mockDeleteBidsForModel,
  getLastAuctionReset: vi.fn(),
}));
vi.mock('~/server/services/buzz.service', () => ({
  getMultiAccountTransactionsByPrefix: vi.fn(),
  getUserBuzzAccountByAccountTypes: vi.fn(),
  refundMultiAccountTransaction: vi.fn(),
}));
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
// The image service's whole import graph cannot load beside these mocks, so its delete runs the
// shared DELETE on `dbWrite` and nothing more: what follows a delete has its own tests.
vi.mock('~/server/services/image.service', async () => {
  const { deleteImageRows } = await import('@civitai/db-queries/content-deletion');
  const { kyselyOver } = await import('~/server/db/prisma-kysely');
  const { dbWrite } = await import('~/server/db/client');
  return {
    getImagesForModelVersion: vi.fn(),
    getImagesForModelVersionCache: {},
    queueImageSearchIndexUpdate: mockQueueImageSearchIndexUpdate,
    deleteImages: vi.fn(async (ids: number[], { actor }: { actor: never }) =>
      deleteImageRows(kyselyOver(dbWrite), { ids, actor })
    ),
  };
});
vi.mock('~/server/services/model-file.service', () => ({ getFilesForModelVersionCache: {} }));
vi.mock('~/server/services/model-version.service', () => ({
  bustMvCache: vi.fn(),
  createModelVersionPostFromTraining: vi.fn(),
  publishModelVersionsWithEarlyAccess: vi.fn(),
}));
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

import { deleteModelById, permaDeleteModelById } from '~/server/services/model.service';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installAirCodec } from '~/__tests__/mocks/air-codec';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import { userModelCountCache } from '~/server/redis/caches';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

const MODEL_ID = 4212;
const OWNER_ID = 3307;
const VERSION_ID = 5150;
const COLLECTION_A = 8801;
const COLLECTION_B = 9107;

/**
 * The only `$queryRaw` these paths issue against `CollectionItem` is the collections
 * resolver's. Branching on the SQL rather than on call order means the assertion does
 * not silently start reading someone else's query if one is added later.
 */
function primeCollectionLookup(collectionIds: number[]) {
  mockDbWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    const sql = Array.from(strings).join('?');
    if (sql.includes('"CollectionItem"'))
      return collectionIds.map((collectionId) => ({ collectionId }));
    if (isModelDelete(sql)) return [DELETED_MODEL];
    return [];
  });
}

/** The permanent delete's own statement; it returns the row it deleted. */
const isModelDelete = (sql: string) => sql.includes('DELETE FROM "Model"');
const isImageOrPostDelete = (sql: string) => /DELETE FROM "(Image|Post)"/.test(sql);
const DELETED_MODEL = { id: MODEL_ID, userId: OWNER_ID, nsfwLevel: 1 };

const expectedUpdatePayload = (ids: number[]) =>
  ids.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }));

beforeEach(() => {
  vi.clearAllMocks();
  mockDbWrite.$transaction.mockImplementation(async (arg: any) =>
    typeof arg === 'function' ? arg(mockDbWrite) : Promise.all(arg)
  );
  primeCollectionLookup([COLLECTION_A, COLLECTION_B]);
});

describe('deleteModelById — soft delete', () => {
  beforeEach(() => {
    mockDbWrite.model.update.mockResolvedValue({
      id: MODEL_ID,
      userId: OWNER_ID,
      nsfwLevel: 1,
      modelVersions: [{ id: VERSION_ID }],
    });
  });

  // 🔴 DELIBERATELY NO ENQUEUE. An earlier revision queued a collections rebuild here.
  // It was provably a no-op: the index's image CTEs filter only on
  // `i."ingestion" = 'Scanned' AND i."needsReview" IS NULL` — no `Model.status`, no
  // `Model.deletedAt` — and a soft delete leaves the Model, Post and Image rows intact,
  // so the rebuild re-emits the same image. The cost was up to 10,000 Meilisearch
  // enqueues per soft delete for no change in output. When the image is genuinely
  // removed, the image delete's post-commit finish enqueues it itself.
  //
  // If the product answer is "hide a soft-deleted model's images from collection
  // cards", the CTE predicate and this enqueue are needed TOGETHER — neither alone
  // does anything. Re-adding the enqueue by itself will not fix that, which is what
  // this guard is here to say.
  it('does not queue a collections rebuild, which would be a no-op', async () => {
    await deleteModelById({ id: MODEL_ID, userId: OWNER_ID } as any);

    expect(mockCollectionsQueueUpdate).not.toHaveBeenCalled();
  });

  it("forfeits the story sparks of its versions' posts", async () => {
    await deleteModelById({ id: MODEL_ID, userId: OWNER_ID } as any);
    expect(onStorySparkPostsHidden).toHaveBeenCalledExactlyOnceWith({
      modelVersionIds: [VERSION_ID],
    });
  });

  /** Runs deleteModelById on a transaction of its own; `recorded` is what the status record reports. */
  async function deleteInTx(
    recorded: number,
    by: { userId: number | null; isModerator?: boolean } = { userId: OWNER_ID }
  ) {
    const order: string[] = [];
    const tx = {
      $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join('?').includes("'statusAtDelete'"))
          order.push(`record:${values.join(',')}`);
        return recorded;
      }),
      model: {
        update: vi.fn(async () => {
          order.push('delete');
          return {
            id: MODEL_ID,
            userId: OWNER_ID,
            nsfwLevel: 1,
            modelVersions: [{ id: VERSION_ID }],
          };
        }),
      },
    };
    mockDbWrite.$transaction.mockImplementationOnce((async (fn: (t: typeof tx) => unknown) =>
      fn(tx)) as never);
    await deleteModelById({ id: MODEL_ID, ...by } as any);
    const [[{ data }]] = tx.model.update.mock.calls as unknown as [[{ data: object }]];
    return { order, data };
  }

  // The creator score reads statusAtDelete; recorded after the update it would always read 'Deleted',
  // and recorded outside the transaction it would survive a rolled-back delete.
  it('records the status at delete for this model, in the transaction, before writing Deleted', async () => {
    const { order, data } = await deleteInTx(1);

    expect(order).toEqual([`record:${MODEL_ID}`, 'delete']);
    expect(mockDbWrite.$executeRaw).not.toHaveBeenCalled();
    expect(data).toMatchObject({ status: 'Deleted', deletedBy: OWNER_ID });
  });

  // The score reads deletedBy, so a second delete by the owner must not replace a moderator's.
  it('keeps the first actor and time when the model was already deleted', async () => {
    const { data } = await deleteInTx(0);

    expect(data).toMatchObject({ status: 'Deleted' });
    expect(data).not.toHaveProperty('deletedBy');
    expect(data).not.toHaveProperty('deletedAt');
  });

  // The account wipe soft-deletes another account's model this way, as a moderator.
  it("soft-deletes another account's model for a moderator, recording the moderator", async () => {
    const { data } = await deleteInTx(1, { userId: 77, isModerator: true });

    expect(data).toMatchObject({ status: 'Deleted', deletedBy: 77 });
  });

  it('hands its caller the bid refunds that failed, with the versions they were on', async () => {
    mockDeleteBidsForModel.mockResolvedValueOnce({ refundFailed: ['tx-1'] });
    const onBidRefundFailed = vi.fn();
    mockDbWrite.$transaction.mockImplementationOnce((async (fn: (t: unknown) => unknown) =>
      fn({
        $executeRaw: vi.fn(async () => 1),
        model: {
          update: vi.fn(async () => ({
            id: MODEL_ID,
            userId: OWNER_ID,
            nsfwLevel: 1,
            modelVersions: [{ id: VERSION_ID }],
          })),
        },
      })) as never);

    await deleteModelById({ id: MODEL_ID, userId: 77, isModerator: true, onBidRefundFailed });

    expect(onBidRefundFailed).toHaveBeenCalledWith({
      versionIds: [VERSION_ID],
      transactionIds: ['tx-1'],
    });
  });

  it('hands its caller a refund that threw, and still returns the deleted model', async () => {
    mockDeleteBidsForModel.mockRejectedValueOnce(new Error('buzz down'));
    const onBidRefundFailed = vi.fn();
    mockDbWrite.$transaction.mockImplementationOnce((async (fn: (t: unknown) => unknown) =>
      fn({
        $executeRaw: vi.fn(async () => 1),
        model: {
          update: vi.fn(async () => ({
            id: MODEL_ID,
            userId: OWNER_ID,
            nsfwLevel: 1,
            modelVersions: [{ id: VERSION_ID }],
          })),
        },
      })) as never);

    await expect(
      deleteModelById({ id: MODEL_ID, userId: 77, isModerator: true, onBidRefundFailed })
    ).resolves.toMatchObject({ id: MODEL_ID });
    expect(onBidRefundFailed).toHaveBeenCalledWith({
      versionIds: [VERSION_ID],
      error: 'buzz down',
    });
  });

  // The delete has committed by then: a cache that is down must not leave the bids standing.
  it('refunds the bids when a step after the delete fails', async () => {
    vi.mocked(userModelCountCache.refresh).mockRejectedValueOnce(new Error('cache down'));
    mockDbWrite.$transaction.mockImplementationOnce((async (fn: (t: unknown) => unknown) =>
      fn({
        $executeRaw: vi.fn(async () => 1),
        model: {
          update: vi.fn(async () => ({
            id: MODEL_ID,
            userId: OWNER_ID,
            nsfwLevel: 1,
            modelVersions: [{ id: VERSION_ID }],
          })),
        },
      })) as never);

    await expect(
      deleteModelById({ id: MODEL_ID, userId: 77, isModerator: true, onBidRefundFailed: vi.fn() })
    ).rejects.toThrow('cache down');
    expect(mockDeleteBidsForModel).toHaveBeenCalledTimes(1);
    expect(mockDeleteBidsForModel).toHaveBeenCalledWith({ modelId: MODEL_ID });
  });

  it('throws a refund that failed when its caller takes no refund failures', async () => {
    mockDeleteBidsForModel.mockRejectedValueOnce(new Error('buzz down'));
    mockDbWrite.$transaction.mockImplementationOnce((async (fn: (t: unknown) => unknown) =>
      fn({
        $executeRaw: vi.fn(async () => 1),
        model: {
          update: vi.fn(async () => ({
            id: MODEL_ID,
            userId: OWNER_ID,
            nsfwLevel: 1,
            modelVersions: [{ id: VERSION_ID }],
          })),
        },
      })) as never);

    await expect(deleteModelById({ id: MODEL_ID, userId: 77, isModerator: true })).rejects.toThrow(
      'buzz down'
    );
    // The steps after the refund still ran.
    expect(userModelCountCache.refresh).toHaveBeenCalledWith(OWNER_ID);
  });

  it('records no deleter when no person ordered the delete', async () => {
    const { data } = await deleteInTx(1, { userId: null, isModerator: true });

    expect(data).toMatchObject({ status: 'Deleted', deletedBy: null });
  });
});

describe('permaDeleteModelById — permanent delete', () => {
  beforeEach(() => {
    mockDbWrite.modelFile.findMany.mockResolvedValue([]);
    mockDbWrite.model.findUnique.mockResolvedValue({
      id: MODEL_ID,
      userId: OWNER_ID,
      nsfwLevel: 1,
      modelVersions: [{ id: VERSION_ID }],
    });
    mockDbWrite.post.findMany.mockResolvedValue([{ id: 7012 }]);
  });

  describe('and the orchestrator cache', () => {
    let restoreAirStub: (() => void) | undefined;
    afterEach(() => {
      restoreAirStub?.();
      vi.unstubAllGlobals();
      resetEnv();
      mockDbWrite.modelVersion.findMany.mockResolvedValue([]);
    });

    it('evicts the AIRs of its versions, read before the delete', async () => {
      restoreAirStub = installAirCodec();
      setEnv({
        ORCHESTRATOR_ENDPOINT: 'https://orchestrator.test',
        ORCHESTRATOR_ACCESS_TOKEN: 'tok',
      });
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
        ok: true,
        status: 204,
        statusText: 'No Content',
      }));
      vi.stubGlobal('fetch', fetchMock);
      let modelGone = false;
      mockDbWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
        if (!isModelDelete(Array.from(strings).join('?'))) return [];
        modelGone = true;
        return [DELETED_MODEL];
      });
      mockDbWrite.modelVersion.findMany.mockImplementation((async () =>
        modelGone
          ? []
          : [
              {
                id: VERSION_ID,
                baseModel: 'SDXL 1.0',
                model: { id: MODEL_ID, type: 'LORA' },
                files: [],
              },
            ]) as never);

      await permaDeleteModelById({ id: MODEL_ID, userId: OWNER_ID } as any);

      const deleted = fetchMock.mock.calls
        .filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')
        .map(([url]) => decodeURIComponent(new URL(url as string).pathname.split('/').pop()!));
      expect(deleted).toEqual([`urn:air:sdxl:lora:civitai:${MODEL_ID}@${VERSION_ID}`]);
    });
  });

  it('queues an Update for every collection that contained the model or its images', async () => {
    await permaDeleteModelById({ id: MODEL_ID, userId: OWNER_ID } as any);

    expect(mockCollectionsQueueUpdate).toHaveBeenCalledWith(
      expectedUpdatePayload([COLLECTION_A, COLLECTION_B])
    );
  });

  it('resolves the collections BEFORE the delete, since CollectionItem cascades away', async () => {
    const order: string[] = [];
    mockDbWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = Array.from(strings).join('?');
      if (sql.includes('"CollectionItem"')) {
        order.push('resolve');
        return [{ collectionId: COLLECTION_A }];
      }
      if (isModelDelete(sql)) {
        order.push('delete');
        return [DELETED_MODEL];
      }
      return [];
    });

    await permaDeleteModelById({ id: MODEL_ID, userId: OWNER_ID } as any);

    expect(order).toEqual(['resolve', 'delete']);
  });

  // model.service hard-deletes the model's Posts in the same transaction, and
  // CollectionItem.postId is onDelete: Cascade while the index denormalizes a post
  // item's first image — so Post-type membership rows go stale too and must be
  // resolved before the cascade removes them.
  it('resolves the posts the cascade deletes, not only the model and its images', async () => {
    await permaDeleteModelById({ id: MODEL_ID, userId: OWNER_ID } as any);

    const call = mockDbWrite.$queryRaw.mock.calls.find(([strings]: [string[]]) =>
      strings.join('?').includes('"CollectionItem"')
    );
    expect((call as unknown[])[0].join('?')).toContain('ci."postId"');
  });

  it('still deletes the model when the collections lookup fails', async () => {
    mockDbWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = Array.from(strings).join('?');
      if (isModelDelete(text)) return [DELETED_MODEL];
      if (isImageOrPostDelete(text) || text.includes('SELECT id FROM "Image"')) return [];
      throw new Error('connection reset');
    });

    await permaDeleteModelById({ id: MODEL_ID, userId: OWNER_ID } as any);

    expect(
      mockDbWrite.$queryRaw.mock.calls.some(([strings]: [string[]]) =>
        isModelDelete(strings.join('?'))
      )
    ).toBe(true);
    expect(mockCollectionsQueueUpdate).not.toHaveBeenCalled();
  });
});

describe('deleting a model with a weights-locked version', () => {
  /** The primary answers the lock lookup with a locked version. */
  const lockedOnPrimary = () =>
    mockDbWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      Array.from(strings).join('?').includes('flags &') ? [{ id: VERSION_ID }] : []
    );

  it("refuses the owner's soft delete and writes nothing", async () => {
    lockedOnPrimary();

    await expect(deleteModelById({ id: MODEL_ID, userId: OWNER_ID })).rejects.toThrow(/locked/);
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
  });

  it("lets a moderator's permanent delete remove it: the lock never blocks a removal", async () => {
    mockDbWrite.modelFile.findMany.mockResolvedValue([]);
    mockDbWrite.model.findUnique.mockResolvedValue({
      id: MODEL_ID,
      userId: OWNER_ID,
      nsfwLevel: 1,
      modelVersions: [{ id: VERSION_ID, flags: ModelVersionFlag.WeightsLocked }],
    });

    await permaDeleteModelById({ id: MODEL_ID, userId: 77 });
    expect(
      mockDbWrite.$queryRaw.mock.calls.some(([s]) => isModelDelete(Array.from(s).join('?')))
    ).toBe(true);
  });

  it("lets a moderator's soft delete through", async () => {
    lockedOnPrimary();
    mockDbWrite.model.update.mockResolvedValue({
      id: MODEL_ID,
      userId: OWNER_ID,
      nsfwLevel: 1,
      modelVersions: [{ id: VERSION_ID }],
    });

    await deleteModelById({ id: MODEL_ID, userId: 77, isModerator: true });
    expect(mockDbWrite.$transaction).toHaveBeenCalled();
  });
});
