import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { NOTHING_WITHHELD_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { SONGS_UNAVAILABLE_MESSAGE } from '~/shared/form-graph/generation/audio/song-metadata';
import type * as ItemVisibility from '~/server/services/collection-item-visibility';
import type * as SearchIndex from '~/server/search-index';
import type * as HomeBlockCache from '~/server/services/home-block-cache.service';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

// Posts, articles and models are refused on every add path when the caller couldn't see them.
// The per-type rule is covered in collection-item-visibility.behavior.test.ts; here id 66 is
// hidden whatever its type.

const HIDDEN = 66;

// Hidden only under the key the test names, so a list checked under the wrong type passes.
const { assertVisible, hiddenKey } = vi.hoisted(() => ({
  hiddenKey: { value: '' },
  assertVisible: vi.fn(async ({ itemKey, ids }: { itemKey: string; ids: number[] }) => {
    if (itemKey === hiddenKey.value && ids.includes(66))
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Item not found' });
  }),
}));
vi.mock('~/server/services/collection-item-visibility', async (importOriginal) => ({
  ...(await importOriginal<typeof ItemVisibility>()),
  assertCollectionItemsVisibleToViewer: assertVisible,
}));
// A moderator's save re-reads the withheld rule on its own database, where nothing is withheld.
const withheld = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => withheld.db);
  return { kyselyRead: db, kyselyWrite: db };
});
beforeAll(async () => {
  withheld.db = new PGlite();
  await withheld.db.exec(NOTHING_WITHHELD_SQL);
}, 60_000);
afterAll(() => withheld.db.close());
vi.mock('~/server/search-index', async (importOriginal) => ({
  ...(await importOriginal<typeof SearchIndex>()),
  collectionsSearchIndex: { queueUpdate: vi.fn() },
  imagesSearchIndex: { queueUpdate: vi.fn() },
}));
vi.mock('~/server/services/home-block-cache.service', async (importOriginal) => ({
  ...(await importOriginal<typeof HomeBlockCache>()),
  homeBlockCacheBust: vi.fn(),
}));

const { saveItemInCollections, bulkSaveItems, upsertCollection, updateCollectionCoverImage } =
  await import('~/server/services/collection.service');

const COLLECTION_ID = 10;
const OWNER_ID = 999;
const SUBMITTER_ID = 555;

const collectionRow = (type: string) => ({
  id: COLLECTION_ID,
  name: 'Someone else’s collection',
  description: null,
  read: 'Public',
  write: 'Public',
  type,
  nsfw: false,
  nsfwLevel: 0,
  image: null,
  mode: null,
  metadata: {},
  availability: 'Public',
  userId: OWNER_ID,
  tags: [],
});

const TYPES = [
  ['Image', 'imageId', 'imageIds'],
  ['Post', 'postId', 'postIds'],
  ['Article', 'articleId', 'articleIds'],
  ['Model', 'modelId', 'modelIds'],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  hiddenKey.value = '';
  mockDbRead.collectionItem.findMany.mockResolvedValue([]);
  mockDbRead.collectionContributor.findMany.mockResolvedValue([]);
  mockDbRead.challengeJudge.findMany.mockResolvedValue([]);
  mockDbWrite.$executeRaw.mockReturnValue('insert' as never);
  mockDbWrite.$transaction.mockResolvedValue([]);
});

const arrange = (type: string) => {
  mockDbRead.collection.findMany.mockResolvedValue([collectionRow(type)]);
  mockDbRead.collection.findUnique.mockResolvedValue(collectionRow(type));
  mockDbRead.$queryRaw.mockResolvedValue([
    {
      id: COLLECTION_ID,
      read: 'Public',
      write: 'Public',
      userId: OWNER_ID,
      type,
      mode: null,
      contributorPermissions: null,
      collaborationDisabledAt: null,
    },
  ]);
};

describe.each(TYPES)('adding a %s', (type, key, bulkKey) => {
  beforeEach(() => {
    hiddenKey.value = key;
  });

  it('refuses one the caller cannot see, through saveItemInCollections', async () => {
    arrange(type);
    await expect(
      saveItemInCollections({
        input: {
          type,
          [key]: HIDDEN,
          userId: SUBMITTER_ID,
          collections: [{ collectionId: COLLECTION_ID }],
          removeFromCollectionIds: [],
        } as never,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
    expect(assertVisible).toHaveBeenCalledTimes(1);
  });

  it('adds one the caller can see, through saveItemInCollections', async () => {
    arrange(type);
    await expect(
      saveItemInCollections({
        input: {
          type,
          [key]: 5,
          userId: SUBMITTER_ID,
          collections: [{ collectionId: COLLECTION_ID }],
          removeFromCollectionIds: [],
        } as never,
      })
    ).resolves.toBe('added');
  });

  it('refuses one the caller cannot see, through bulkSaveItems', async () => {
    arrange(type);
    await expect(
      bulkSaveItems({
        input: { collectionId: COLLECTION_ID, [bulkKey]: [HIDDEN], userId: SUBMITTER_ID } as never,
        permissions: { write: true, isContributor: true, isOwner: false } as never,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbWrite.collectionItem.createMany).not.toHaveBeenCalled();
    expect(assertVisible).toHaveBeenCalledWith(expect.objectContaining({ itemKey: key }));
  });

  it('refuses one the caller cannot see as the first item of a new collection', async () => {
    await expect(
      upsertCollection({
        input: { name: 'Mine', type, read: 'Public', [key]: HIDDEN, userId: SUBMITTER_ID },
      } as never)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
  });
});

it('refuses a hidden 3D model as the first item of a new collection', async () => {
  hiddenKey.value = 'model3dId';
  await expect(
    upsertCollection({
      input: { name: 'Mine', type: 'Model3D', read: 'Public', model3dId: HIDDEN, userId: 1 },
    } as never)
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
});

it('passes the item type and the caller to the check', async () => {
  arrange('Article');
  await saveItemInCollections({
    input: {
      type: 'Article',
      articleId: 5,
      userId: SUBMITTER_ID,
      isModerator: true,
      collections: [{ collectionId: COLLECTION_ID }],
      removeFromCollectionIds: [],
    } as never,
  }).catch(() => undefined);
  expect(assertVisible).toHaveBeenCalledWith({
    itemKey: 'articleId',
    ids: [5],
    userId: SUBMITTER_ID,
    isModerator: true,
  });
});

it('judges the item that was sent, when other item fields arrive empty', async () => {
  hiddenKey.value = 'postId';
  arrange('Post');
  await expect(
    saveItemInCollections({
      input: {
        type: 'Post',
        imageId: undefined,
        modelId: undefined,
        articleId: undefined,
        postId: HIDDEN,
        userId: SUBMITTER_ID,
        collections: [{ collectionId: COLLECTION_ID }],
        removeFromCollectionIds: [],
      } as never,
    })
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
});

it('does not check an item already in the collection that writes nothing new', async () => {
  hiddenKey.value = 'postId';
  arrange('Post');
  mockDbRead.collectionItem.findMany.mockResolvedValue([
    { id: 7, collectionId: COLLECTION_ID, tagId: null, addedById: SUBMITTER_ID, note: null },
  ]);
  await expect(
    saveItemInCollections({
      input: {
        type: 'Post',
        postId: HIDDEN,
        userId: SUBMITTER_ID,
        collections: [{ collectionId: COLLECTION_ID }],
        removeFromCollectionIds: [],
      } as never,
    })
  ).resolves.toBeDefined();
  expect(assertVisible).not.toHaveBeenCalled();
});

describe('songs and playlists', () => {
  const SONG = 21;
  const PICTURE = 22;
  beforeEach(() => {
    mockDbRead.image.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: number };
    }) => ({ type: where.id === SONG ? 'audio' : 'image' })) as never);
  });
  const save = (imageId: number, canUseMusic = true) =>
    saveItemInCollections({
      input: {
        imageId,
        userId: SUBMITTER_ID,
        canUseMusic,
        collections: [{ collectionId: COLLECTION_ID }],
        removeFromCollectionIds: [],
      } as never,
    });

  it('saves a song to a playlist', async () => {
    arrange('Music');
    await expect(save(SONG)).resolves.toBe('added');
  });

  it('refuses a song in an image collection, and a picture in a playlist', async () => {
    arrange('Image');
    await expect(save(SONG)).rejects.toThrow('Collection type mismatch');
    arrange('Music');
    await expect(save(PICTURE)).rejects.toThrow('Collection type mismatch');
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('keeps a picture going to an image collection', async () => {
    arrange('Image');
    await expect(save(PICTURE)).resolves.toBe('added');
  });

  it('bulk-adds only the songs to a playlist', async () => {
    arrange('Music');
    mockDbRead.image.findMany.mockResolvedValue([{ id: SONG }] as never);
    mockDbWrite.collectionItem.createMany.mockResolvedValue({ count: 1 } as never);
    await bulkSaveItems({
      input: {
        collectionId: COLLECTION_ID,
        imageIds: [SONG, PICTURE],
        userId: SUBMITTER_ID,
        canUseMusic: true,
      },
      permissions: { write: true, isContributor: true, isOwner: false } as never,
    } as never);
    const rows = mockDbWrite.collectionItem.createMany.mock.calls[0]?.[0]?.data as {
      imageId: number;
    }[];
    expect(rows.map((r) => r.imageId)).toEqual([SONG]);
  });

  it('starts a playlist only with a song, and never as a contest', async () => {
    await expect(
      upsertCollection({
        input: {
          name: 'Mine',
          type: 'Music',
          read: 'Public',
          imageId: PICTURE,
          userId: 1,
          canUseMusic: true,
        },
      } as never)
    ).rejects.toThrow('Collection type mismatch');
    await expect(
      upsertCollection({
        input: {
          name: 'Mine',
          type: 'Music',
          mode: 'Contest',
          read: 'Public',
          userId: 1,
          // Only a moderator's mode is kept.
          isModerator: true,
          canUseMusic: true,
        },
      } as never)
    ).rejects.toThrow('Playlists cannot be contests');
    expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
  });

  describe('without the music flag', () => {
    it('refuses a song as the new cover of an edited collection, and keeps an existing one', async () => {
      arrange('Image');
      mockDbRead.image.findFirst.mockResolvedValue({ id: SONG } as never);
      const edit = (imageId: number, current: number | null) => {
        mockDbWrite.collection.findUnique.mockResolvedValue({
          ...collectionRow('Image'),
          image: current ? { id: current } : null,
        } as never);
        return upsertCollection({
          input: { id: COLLECTION_ID, name: 'Renamed', read: 'Public', imageId, userId: OWNER_ID },
        } as never);
      };
      await expect(edit(SONG, null)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: SONGS_UNAVAILABLE_MESSAGE,
      });
      expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
      // The kept cover is not re-judged: whatever the edit does next, it is not refused for the song.
      const kept = await edit(SONG, SONG).catch((error: Error) => error);
      expect((kept as Error | undefined)?.message).not.toBe(SONGS_UNAVAILABLE_MESSAGE);
    });

    it('refuses bulk-adding a song to an image or untyped collection', async () => {
      for (const type of ['Image', null]) {
        arrange(type as never);
        mockDbRead.image.findFirst.mockResolvedValue({ id: SONG } as never);
        await expect(
          bulkSaveItems({
            input: { collectionId: COLLECTION_ID, imageIds: [PICTURE, SONG], userId: SUBMITTER_ID },
            permissions: { write: true, isContributor: true, isOwner: false } as never,
          } as never)
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: SONGS_UNAVAILABLE_MESSAGE });
      }
      expect(mockDbWrite.collectionItem.createMany).not.toHaveBeenCalled();
    });

    it('still bulk-adds pictures to an image collection', async () => {
      arrange('Image');
      mockDbRead.image.findFirst.mockResolvedValue(null);
      mockDbWrite.collectionItem.createMany.mockResolvedValue({ count: 1 } as never);
      await bulkSaveItems({
        input: { collectionId: COLLECTION_ID, imageIds: [PICTURE], userId: SUBMITTER_ID },
        permissions: { write: true, isContributor: true, isOwner: false } as never,
      } as never);
      expect(mockDbWrite.collectionItem.createMany).toHaveBeenCalled();
    });

    it('refuses a song as the first item of an untyped collection', async () => {
      mockDbRead.image.findFirst.mockResolvedValue({ id: SONG } as never);
      await expect(
        upsertCollection({
          input: { name: 'Mine', read: 'Public', imageId: SONG, userId: 1 },
        } as never)
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: SONGS_UNAVAILABLE_MESSAGE });
      expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
    });

    it('refuses a song as a cover, and any cover for a playlist', async () => {
      arrange('Image');
      mockDbRead.image.findFirst.mockResolvedValue({ id: SONG } as never);
      const setCover = (imageId: number) =>
        updateCollectionCoverImage({
          input: { id: COLLECTION_ID, imageId, userId: OWNER_ID, ownerView: true },
        });
      await expect(setCover(SONG)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      arrange('Music');
      mockDbRead.image.findFirst.mockResolvedValue(null);
      await expect(setCover(PICTURE)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: SONGS_UNAVAILABLE_MESSAGE,
      });
      expect(mockDbWrite.collection.update).not.toHaveBeenCalled();
    });

    it('lets a moderator save a song and edit a playlist', async () => {
      arrange('Music');
      await expect(
        saveItemInCollections({
          input: {
            imageId: SONG,
            userId: SUBMITTER_ID,
            isModerator: true,
            collections: [{ collectionId: COLLECTION_ID }],
            removeFromCollectionIds: [],
          } as never,
        })
      ).resolves.toBe('added');
    });

    it('refuses saving a song, and saving into a playlist', async () => {
      arrange('Music');
      await expect(save(SONG, false)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: SONGS_UNAVAILABLE_MESSAGE,
      });
      arrange('Image');
      await expect(save(SONG, false)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
    });

    it('still saves a picture to an image collection', async () => {
      arrange('Image');
      await expect(save(PICTURE, false)).resolves.toBe('added');
    });

    it('refuses bulk-adding to a playlist', async () => {
      arrange('Music');
      await expect(
        bulkSaveItems({
          input: { collectionId: COLLECTION_ID, imageIds: [SONG], userId: SUBMITTER_ID },
          permissions: { write: true, isContributor: true, isOwner: false } as never,
        } as never)
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: SONGS_UNAVAILABLE_MESSAGE });
      expect(mockDbWrite.collectionItem.createMany).not.toHaveBeenCalled();
    });

    it('refuses creating a playlist', async () => {
      await expect(
        upsertCollection({
          input: { name: 'Mine', type: 'Music', read: 'Public', imageId: SONG, userId: 1 },
        } as never)
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: SONGS_UNAVAILABLE_MESSAGE });
      expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
    });

    it('refuses editing a playlist', async () => {
      arrange('Music');
      mockDbWrite.collection.findUnique.mockResolvedValue(collectionRow('Music') as never);
      await expect(
        upsertCollection({
          input: { id: COLLECTION_ID, name: 'Renamed', read: 'Public', userId: OWNER_ID },
        } as never)
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: SONGS_UNAVAILABLE_MESSAGE });
      expect(mockDbWrite.collection.update).not.toHaveBeenCalled();
    });
  });
});
