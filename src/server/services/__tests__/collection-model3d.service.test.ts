import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as SearchIndex from '~/server/search-index';
import type * as CollectionItemVisibility from '~/server/services/collection-item-visibility';
import type * as HomeBlockCache from '~/server/services/home-block-cache.service';
import type * as ImageVisibility from '~/server/services/image-visibility.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { saveCollectionItemInputSchema } from '~/server/schema/collection.schema';

const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

/** The entry upsert's call: the only raw dbWrite query that inserts into CollectionItem. */
const upsertCall = () =>
  mockDbWrite.$queryRaw.mock.calls.find((call) =>
    (call[0] as string[]).join('').includes('INSERT INTO "CollectionItem"')
  );

// Whether the item may be added is covered by collection-item-visibility's own tests.
vi.mock('~/server/services/collection-item-visibility', async (importOriginal) => ({
  ...(await importOriginal<typeof CollectionItemVisibility>()),
  assertCollectionItemsVisibleToViewer: vi.fn(async () => undefined),
}));
vi.mock('~/server/search-index', async (importOriginal) => ({
  ...(await importOriginal<typeof SearchIndex>()),
  collectionsSearchIndex: { queueUpdate: vi.fn() },
}));
// Image visibility has its own suites; here it would refuse the image-item create before the write.
vi.mock('~/server/services/image-visibility.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageVisibility>()),
  assertImagesVisibleToViewer: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/home-block-cache.service', async (importOriginal) => ({
  ...(await importOriginal<typeof HomeBlockCache>()),
  homeBlockCacheBust: vi.fn(),
}));

const {
  saveItemInCollections,
  checkUserOwnsCollectionAndItem,
  removeCollectionItem,
  upsertCollection,
} = await import('~/server/services/collection.service');

const USER_ID = 4944;
const MODEL3D_ID = 7101;
const COLLECTION_ID = 17567140;

const collectionRow = (over: Record<string, unknown> = {}) => ({
  id: COLLECTION_ID,
  name: 'My 3D models',
  userId: USER_ID,
  type: 'Model3D',
  mode: null,
  read: 'Private',
  write: 'Private',
  metadata: {},
  tags: [],
  ...over,
});

const permissionRow = {
  id: COLLECTION_ID,
  userId: USER_ID,
  write: 'Private',
  read: 'Private',
  type: 'Model3D',
};

const save = () =>
  saveItemInCollections({
    input: {
      model3dId: MODEL3D_ID,
      type: 'Model3D',
      userId: USER_ID,
      collections: [{ collectionId: COLLECTION_ID }],
      removeFromCollectionIds: [],
    },
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  mockDbRead.collectionItem.findMany.mockResolvedValue([]);
  mockDbRead.$queryRaw.mockResolvedValue([permissionRow]);
});

describe('saving a 3D model to a collection', () => {
  it('accepts a Model3D item and rejects a mismatched id', () => {
    const base = { collections: [{ collectionId: COLLECTION_ID }] };
    expect(
      saveCollectionItemInputSchema.safeParse({ ...base, type: 'Model3D', model3dId: MODEL3D_ID })
        .success
    ).toBe(true);
    expect(
      saveCollectionItemInputSchema.safeParse({ ...base, type: 'Model3D', modelId: MODEL3D_ID })
        .success
    ).toBe(false);
  });

  it('upserts the item keyed on model3dId', async () => {
    mockDbRead.collection.findMany.mockResolvedValue([collectionRow()]);

    await expect(save()).resolves.toBe('added');

    expect(upsertCall()).toBeDefined();
    const [strings, ...values] = upsertCall()! as unknown[];
    expect(JSON.stringify([strings, values])).toContain('model3dId');
    const payload = values.find((v): v is string => typeof v === 'string');
    expect(JSON.parse(payload ?? '[]')).toEqual([
      expect.objectContaining({ collectionId: COLLECTION_ID, model3dId: MODEL3D_ID }),
    ]);
  });

  it('refuses a 3D model into a collection of another type', async () => {
    mockDbRead.collection.findMany.mockResolvedValue([collectionRow({ type: 'Model' })]);

    await expect(save()).rejects.toThrow('Collection type mismatch');
    expect(upsertCall()).toBeUndefined();
  });

  it('refuses a contest collection, which has no 3D model entry checks', async () => {
    mockDbRead.collection.findMany.mockResolvedValue([collectionRow({ mode: 'Contest' })]);

    await expect(save()).rejects.toThrow('3D models cannot be entered into contest collections');
    expect(upsertCall()).toBeUndefined();
  });

  it('refuses a submission that would land in a review queue', async () => {
    mockDbRead.collection.findMany.mockResolvedValue([
      collectionRow({ userId: 999, write: 'Review', read: 'Public' }),
    ]);
    mockDbRead.$queryRaw.mockResolvedValue([
      { ...permissionRow, userId: 999, write: 'Review', read: 'Public' },
    ]);

    await expect(save()).rejects.toThrow(
      '3D models cannot be submitted to collections that review entries'
    );
    expect(upsertCall()).toBeUndefined();
  });

  it('refuses creating a contest collection of 3D models', async () => {
    await expect(
      upsertCollection({
        input: {
          name: 'Contest',
          type: 'Model3D',
          mode: 'Contest',
          model3dId: MODEL3D_ID,
          userId: USER_ID,
          isModerator: true,
        },
      } as never)
    ).rejects.toThrow('3D model collections cannot be contests');
    expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
  });
});

describe('Model3D collection ownership', () => {
  it('checkUserOwnsCollectionAndItem reads the Model3D table', async () => {
    mockDbRead.collection.findFirst.mockResolvedValue({ id: COLLECTION_ID });
    mockDbRead.model3D.findUnique.mockResolvedValue({ userId: USER_ID } as never);

    await expect(
      checkUserOwnsCollectionAndItem({
        item: { model3dId: MODEL3D_ID },
        collectionId: COLLECTION_ID,
        userId: USER_ID,
      })
    ).resolves.toBe(true);
    expect(mockDbRead.model3D.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: MODEL3D_ID } })
    );
  });

  it('checkUserOwnsCollectionAndItem answers for an item in a type-NULL folder', async () => {
    mockDbRead.collection.findFirst.mockResolvedValue({ id: COLLECTION_ID, type: null } as never);
    mockDbRead.image.findUnique.mockResolvedValueOnce({ userId: USER_ID } as never);
    mockDbRead.image.findUnique.mockResolvedValueOnce({ userId: USER_ID + 1 } as never);
    const check = () =>
      checkUserOwnsCollectionAndItem({
        item: { imageId: 42 },
        collectionId: COLLECTION_ID,
        userId: USER_ID,
      });

    await expect(check()).resolves.toBe(true);
    await expect(check()).resolves.toBe(false);
  });

  it("checkUserOwnsCollectionAndItem is false when the collection is not the caller's", async () => {
    mockDbRead.collection.findFirst.mockResolvedValue(null);
    mockDbRead.model3D.findUnique.mockResolvedValue({ userId: USER_ID } as never);

    await expect(
      checkUserOwnsCollectionAndItem({
        item: { model3dId: MODEL3D_ID },
        collectionId: COLLECTION_ID,
        userId: USER_ID,
      })
    ).resolves.toBe(false);
    expect(mockDbRead.collection.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: COLLECTION_ID, userId: USER_ID } })
    );
  });

  it('removeCollectionItem deletes by model3dId', async () => {
    mockDbRead.$queryRaw
      .mockResolvedValueOnce([permissionRow])
      .mockResolvedValueOnce([{ userId: USER_ID }]);
    mockDbWrite.$queryRaw.mockResolvedValueOnce([{ id: 555, addedById: USER_ID, note: null }]);
    mockDbRead.user.findFirst.mockResolvedValue(null);
    mockDbWrite.collectionItem.deleteMany.mockResolvedValue({ count: 1 } as never);

    await expect(
      removeCollectionItem({ userId: USER_ID, collectionId: COLLECTION_ID, itemId: MODEL3D_ID })
    ).resolves.toMatchObject({ type: 'Model3D' });
    expect(JSON.stringify(mockDbWrite.$queryRaw.mock.calls[0])).toContain('model3dId');
    expect(mockDbWrite.collectionItem.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [555] } },
    });
  });
});

describe('which item a collection save writes', () => {
  it('keys on the id that has a value, not one present as undefined', async () => {
    mockDbRead.collection.findMany.mockResolvedValue([collectionRow({ type: 'Image' })]);
    mockDbRead.$queryRaw.mockResolvedValue([{ ...permissionRow, type: 'Image' }]);

    await saveItemInCollections({
      input: {
        modelId: undefined,
        imageId: 5,
        userId: USER_ID,
        collections: [{ collectionId: COLLECTION_ID }],
      },
    } as never).catch(() => undefined);

    expect(mockDbRead.collectionItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ imageId: 5 }) })
    );
    expect(mockDbRead.collectionItem.findMany.mock.calls[0][0]?.where).not.toHaveProperty(
      'modelId'
    );
  });

  it('refuses a save with no item id', async () => {
    await expect(
      saveItemInCollections({
        input: {
          modelId: undefined,
          userId: USER_ID,
          collections: [{ collectionId: COLLECTION_ID }],
        },
      } as never)
    ).rejects.toThrow("We don't know the type of thing you're adding");
  });
});

describe('creating a collection', () => {
  const create = (item: Record<string, unknown>) =>
    upsertCollection({
      input: { name: 'Mine', type: 'Model', userId: USER_ID, ...item },
    } as never);

  beforeEach(() => {
    mockDbWrite.collection.create.mockResolvedValue({ id: COLLECTION_ID } as never);
  });

  it('writes no item when created without one', async () => {
    await create({}).catch(() => undefined);
    expect(mockDbWrite.collection.create).toHaveBeenCalled();
    expect(mockDbWrite.collection.create.mock.calls[0][0].data.items).toBeUndefined();
  });

  it.each(['modelId', 'articleId', 'postId', 'model3dId', 'imageId'])(
    'writes the item it was created with (%s)',
    async (key) => {
      await create({ [key]: 5 }).catch(() => undefined);
      expect(mockDbWrite.collection.create.mock.calls[0][0].data.items).toEqual({
        create: expect.objectContaining({ [key]: 5, addedById: USER_ID }),
      });
    }
  );
});
