import { S3Client } from '@aws-sdk/client-s3';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import type * as RedisCaches from '~/server/redis/caches';
import type * as TextScanSubmit from '~/server/services/text-scan/submit';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { imageUrlOwnersFake } from '~/server/services/__tests__/image-url-ownership.fake';
import { redisMock } from '~/__tests__/mocks/redis.mock';
// Axiom: the only outside sign that a new cover was queued for ingestion.
import { loggingMock } from '~/__tests__/mocks/logging.mock';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

const { mockCountCacheRefresh } = vi.hoisted(() => ({
  mockCountCacheRefresh: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/search-index', () => ({ collectionsSearchIndex: { queueUpdate: vi.fn() } }));

// `upsertCollection` refreshes the collection-count cache once the transaction commits, and that
// talks to redis. Unmocked it resolves on a machine with a local redis and blocks to the suite
// timeout on one without — so this passed for anyone running it by hand and failed only in CI,
// as eight identical 60s timeouts carrying no assertion.
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof RedisCaches>()),
  userCollectionCountCache: { refresh: mockCountCacheRefresh },
}));

vi.mock('~/server/services/text-scan/submit', async (importOriginal) => ({
  ...(await importOriginal<typeof TextScanSubmit>()),
  scanEntityInBackground: vi.fn(),
}));

vi.mock('~/server/services/job-queue.service', () => ({
  enqueueJobs: vi.fn(async () => undefined),
}));

const { upsertCollection } = await import('~/server/services/collection.service');
const { resetUploadBytesCheckMemo } = await import('~/server/services/upload-bytes-check');
const { enqueueJobs } = await import('~/server/services/job-queue.service');
const { scanEntityInBackground } = await import('~/server/services/text-scan/submit');

const COLLECTION_ID = 10;
const OWNER_ID = 999;
const MANAGER_ID = 777;

// The transaction's own client, apart from `dbWrite`, so a read made outside it is not answered.
const txImageFindUnique = vi.fn();
const txQueryRaw = vi.fn();

function arrange({
  actorId,
  currentWrite = 'Private',
}: {
  actorId: number;
  currentWrite?: 'Public' | 'Review' | 'Private';
}) {
  mockDbRead.$queryRaw.mockReset();
  mockDbRead.$queryRaw.mockResolvedValue([
    {
      id: COLLECTION_ID,
      read: 'Public',
      write: currentWrite,
      userId: OWNER_ID,
      type: 'Image',
      mode: null,
      contributorPermissions: actorId === OWNER_ID ? null : ['VIEW', 'ADD', 'MANAGE'],
      collaborationDisabledAt: null,
    },
  ]);
  mockDbWrite.collection.findUnique.mockResolvedValue({
    id: COLLECTION_ID,
    read: 'Public',
    write: currentWrite,
    mode: null,
    createdAt: new Date('2026-01-01'),
    image: null,
  });
  txImageFindUnique.mockReset().mockResolvedValue(null);
  txQueryRaw.mockReset().mockResolvedValue([]);
  mockDbWrite.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({
      collection: { update: mockDbWrite.collection.update, create: mockDbWrite.collection.create },
      image: { findUnique: txImageFindUnique },
      $queryRaw: txQueryRaw,
      tagsOnCollection: { deleteMany: vi.fn(), createMany: vi.fn() },
    })
  );
  mockDbWrite.collection.update.mockResolvedValue({ id: COLLECTION_ID });
  mockDbWrite.collectionInvite.findMany.mockResolvedValue([]);
}

// The resync writes the POST-update row's grant onto every follower row, so it has to be
// keyed off the PRE-update values; `arrangeDowngrade` sets both sides explicitly.
function arrangeDowngrade({ currentWrite = 'Public' as const, nextWrite = 'Private' as const }) {
  arrange({ actorId: OWNER_ID, currentWrite });
  mockDbWrite.collection.update.mockResolvedValue({
    id: COLLECTION_ID,
    read: 'Public',
    write: nextWrite,
    userId: OWNER_ID,
    mode: null,
    image: null,
  });
}

describe('upsertCollection authorization', () => {
  beforeEach(() => vi.clearAllMocks());

  it('strips read/write/mode when a non-owner manager submits them', async () => {
    arrange({ actorId: MANAGER_ID });
    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Renamed',
        read: 'Private',
        write: 'Public',
        mode: 'Contest',
        userId: MANAGER_ID,
        isMember: true,
      },
    } as never);

    const updateArgs = mockDbWrite.collection.update.mock.calls[0][0];
    expect(updateArgs.data.name).toBe('Renamed');
    expect(updateArgs.data.read).toBeUndefined();
    expect(updateArgs.data.write).toBeUndefined();
    expect(updateArgs.data.mode).toBeUndefined();
  });

  describe('collection mode', () => {
    const created = { id: COLLECTION_ID, name: 'New', read: 'Private', userId: OWNER_ID };
    const create = (actor: { isModerator?: boolean }) =>
      upsertCollection({
        input: {
          ownerView: true,
          name: 'New',
          read: 'Private',
          type: 'Image',
          mode: 'Contest',
          userId: OWNER_ID,
          isMember: true,
          ...actor,
        },
      } as never);
    const update = (actor: { userId: number; isModerator?: boolean }) =>
      upsertCollection({
        input: {
          ownerView: true,
          id: COLLECTION_ID,
          name: 'Mine',
          mode: 'Contest',
          isMember: true,
          ...actor,
        },
      } as never);

    it('is not set on create by a non-moderator', async () => {
      mockDbWrite.collection.create.mockResolvedValue(created as never);
      await create({});
      expect(mockDbWrite.collection.create.mock.calls[0][0].data.mode).toBeUndefined();
    });

    it('is not changed on update by a non-moderator owner', async () => {
      arrange({ actorId: OWNER_ID });
      await update({ userId: OWNER_ID });
      expect(mockDbWrite.collection.update.mock.calls[0][0].data.mode).toBeUndefined();
    });

    it('is set on create by a moderator', async () => {
      mockDbWrite.collection.create.mockResolvedValue(created as never);
      await create({ isModerator: true });
      expect(mockDbWrite.collection.create.mock.calls[0][0].data.mode).toBe('Contest');
    });

    it('is changed on update by a moderator who does not own the collection', async () => {
      arrange({ actorId: MANAGER_ID });
      await update({ userId: MANAGER_ID, isModerator: true });
      expect(mockDbWrite.collection.update.mock.calls[0][0].data.mode).toBe('Contest');
    });
  });

  describe('the cover image', () => {
    const KEY = '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e34';
    const OTHER_ID = 555;
    const saveCover = (
      cover: { image?: Record<string, unknown>; imageId?: number },
      actor: { userId?: number; isModerator?: boolean } = {}
    ) =>
      upsertCollection({
        input: {
          ownerView: true,
          id: COLLECTION_ID,
          name: 'Mine',
          userId: OWNER_ID,
          isMember: true,
          ...cover,
          ...actor,
        },
      } as never);
    // Answers from these rows and the bound values, so a wrong key set or userId is seen.
    const withRows = (
      rows: { id: number; url: string; userId: number }[],
      issuedTo: number = OWNER_ID
    ) => {
      redisMock.redis.mGet.mockResolvedValue([String(issuedTo)] as never);
      txQueryRaw.mockImplementation(imageUrlOwnersFake(rows));
      txImageFindUnique.mockImplementation(
        (async ({ where }: { where: { id: number } }) =>
          rows.find((r) => r.id === where.id) ?? null) as never
      );
    };
    const imageWrite = () => mockDbWrite.collection.update.mock.calls[0][0].data.image;
    it('is refused, before writing, when its url is owned by another user', async () => {
      arrange({ actorId: OWNER_ID });
      withRows([{ id: 1, url: KEY, userId: OTHER_ID }]);

      await expect(saveCover({ image: { url: KEY, type: 'image' } })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(mockDbWrite.collection.update).not.toHaveBeenCalled();
    });

    it('is refused, before writing, when its key was issued to another user', async () => {
      arrange({ actorId: OWNER_ID });
      withRows([], OTHER_ID);

      await expect(saveCover({ image: { url: KEY, type: 'image' } })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(mockDbWrite.collection.update).not.toHaveBeenCalled();
    });

    it('reads its key issue record before opening the transaction', async () => {
      arrange({ actorId: OWNER_ID });
      withRows([]);

      await saveCover({ image: { url: KEY, type: 'image' } });

      expect(redisMock.redis.mGet).toHaveBeenCalledTimes(1);
      expect(redisMock.redis.mGet.mock.invocationCallOrder[0]).toBeLessThan(
        mockDbWrite.$transaction.mock.invocationCallOrder[0]
      );
      expect(imageWrite()).toEqual({
        create: expect.objectContaining({ url: KEY, userId: OWNER_ID }),
      });
    });

    it('is created from a url no row has, or one the caller owns', async () => {
      for (const rows of [[], [{ id: 1, url: KEY, userId: OWNER_ID }]]) {
        vi.clearAllMocks();
        arrange({ actorId: OWNER_ID });
        withRows(rows);

        await saveCover({ image: { url: KEY, type: 'image' } });

        expect(imageWrite()).toEqual({
          create: expect.objectContaining({ url: KEY, userId: OWNER_ID }),
        });
      }
    });

    it("is refused when an id that names no row carries another user's url", async () => {
      arrange({ actorId: OWNER_ID });
      withRows([{ id: 1, url: KEY, userId: OTHER_ID }]);

      await expect(
        saveCover({ image: { id: 404, url: KEY, type: 'image' } })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockDbWrite.collection.update).not.toHaveBeenCalled();
    });

    it('is refused when an id that names no row carries a key issued to another user', async () => {
      arrange({ actorId: OWNER_ID });
      withRows([], OTHER_ID);

      await expect(
        saveCover({ image: { id: 404, url: KEY, type: 'image' } })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(redisMock.redis.mGet).toHaveBeenCalledTimes(1);
      expect(mockDbWrite.collection.update).not.toHaveBeenCalled();
    });

    // The checks inside the transaction get `tx`, which the upload bytes check never reads with.
    it('reads the upload bytes of an id that names no row before the transaction, not in it', async () => {
      arrange({ actorId: OWNER_ID });
      withRows([]);
      redisMock.redis.mGet.mockImplementation((async (keys: string[]) =>
        keys.map((k) => (k.includes('upload-key-owner') ? String(OWNER_ID) : null))) as never);
      resetUploadBytesCheckMemo();
      envMock.set({
        S3_IMAGE_B2_ACCESS_KEY: 'test-access',
        S3_IMAGE_B2_SECRET_KEY: 'test-secret',
        S3_IMAGE_B2_ENDPOINT: 'https://store.invalid',
      });
      const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation((async () => ({
        Body: { transformToByteArray: async () => new TextEncoder().encode('<html>') },
        ETag: '"e"',
      })) as never);
      try {
        await saveCover({ image: { id: 404, url: KEY, type: 'image' } });

        expect(imageWrite()).toEqual({
          create: expect.objectContaining({ url: KEY, userId: OWNER_ID }),
        });
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        expect(send.mock.calls[0][0].input).toMatchObject({ Key: KEY });
      } finally {
        send.mockRestore();
        envMock.reset();
      }
    });

    it("connects the caller's own image by id, without checking the url it carries", async () => {
      arrange({ actorId: OWNER_ID });
      withRows([
        { id: 55, url: 'own-key', userId: OWNER_ID },
        { id: 1, url: KEY, userId: OTHER_ID },
      ]);

      await saveCover({ image: { id: 55, url: KEY, type: 'image' } });

      expect(imageWrite()).toEqual({ connect: { id: 55 } });
    });

    it("refuses to connect another user's image by id", async () => {
      for (const cover of [{ imageId: 1 }, { image: { id: 1, url: KEY, type: 'image' } }]) {
        vi.clearAllMocks();
        arrange({ actorId: OWNER_ID });
        withRows([{ id: 1, url: KEY, userId: OTHER_ID }]);

        await expect(saveCover(cover)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(mockDbWrite.collection.update).not.toHaveBeenCalled();
      }
    });

    it("keeps another user's image that is already the cover", async () => {
      arrange({ actorId: OWNER_ID });
      withRows([{ id: 1, url: KEY, userId: OTHER_ID }]);
      mockDbWrite.collection.findUnique.mockResolvedValue({
        id: COLLECTION_ID,
        read: 'Public',
        write: 'Private',
        mode: null,
        image: { id: 1 },
      } as never);

      await saveCover({ image: { id: 1, url: KEY, type: 'image' } });
      expect(imageWrite()).toEqual({ connect: { id: 1 } });
    });

    it("lets a moderator connect another user's image", async () => {
      arrange({ actorId: OWNER_ID });
      withRows([{ id: 1, url: KEY, userId: OTHER_ID }]);
      await saveCover({ imageId: 1 }, { isModerator: true });
      expect(imageWrite()).toEqual({ connect: { id: 1 } });
    });
  });

  it('lets the owner change write when they are a member', async () => {
    arrange({ actorId: OWNER_ID });
    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        write: 'Review',
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    const updateArgs = mockDbWrite.collection.update.mock.calls[0][0];
    expect(updateArgs.data.write).toBe('Review');
  });

  it('refuses to open submissions for a non-member owner', async () => {
    arrange({ actorId: OWNER_ID });
    await expect(
      upsertCollection({
        input: {
          ownerView: true,
          id: COLLECTION_ID,
          name: 'Mine',
          write: 'Review',
          userId: OWNER_ID,
          isMember: false,
        },
      } as never)
    ).rejects.toThrow();
  });

  it('lets a non-member owner keep an already-open collection', async () => {
    arrange({ actorId: OWNER_ID, currentWrite: 'Review' });
    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Renamed',
        write: 'Review',
        userId: OWNER_ID,
        isMember: false,
      },
    } as never);

    expect(mockDbWrite.collection.update).toHaveBeenCalled();
  });

  // I1: the condition compared the requested value with the POST-update row, so it was false
  // exactly when the value changed — followers kept the ADD they were granted while the
  // collection was open, which both let them keep writing and made the whole follower list
  // read as elevated collaborators to getCollaborators.
  it('resyncs follower permissions when write is downgraded Public -> Private', async () => {
    arrangeDowngrade({ currentWrite: 'Public', nextWrite: 'Private' });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        write: 'Private',
        userId: OWNER_ID,
        isMember: false,
      },
    } as never);

    expect(mockDbWrite.collectionContributor.updateMany).toHaveBeenCalledTimes(1);
    const args = mockDbWrite.collectionContributor.updateMany.mock.calls[0][0];
    expect(args.data.permissions).toEqual(['VIEW']);
    expect(args.where.userId.notIn).toContain(OWNER_ID);
  });

  it('leaves seated collaborators out of the resync, Accepted or still-Pending', async () => {
    arrangeDowngrade({ currentWrite: 'Public', nextWrite: 'Private' });
    mockDbWrite.collectionInvite.findMany.mockResolvedValue([{ userId: MANAGER_ID }]);

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        write: 'Private',
        userId: OWNER_ID,
        isMember: false,
      },
    } as never);

    const args = mockDbWrite.collectionContributor.updateMany.mock.calls[0][0];
    expect(args.where.userId.notIn).toEqual(expect.arrayContaining([OWNER_ID, MANAGER_ID]));
    // Same seat definition the caps and the roster use — a re-invited collaborator's invite is
    // flipped back to Pending, and must stay protected for that window.
    const inviteQuery = mockDbWrite.collectionInvite.findMany.mock.calls[0][0];
    expect(inviteQuery.where.OR).toEqual([
      { status: 'Accepted' },
      { status: 'Pending', createdAt: { gte: expect.any(Date) } },
    ]);
  });

  // The resync has never run in production, so the stored rows assume it never will: rows
  // granted by anything other than following (the contest-manager join URL, historical staff
  // rows) must be untouchable by it. Matching the OLD free grant exactly is what guarantees
  // that — a granted row holds something the free grant never contained.
  it('only re-derives rows that are exactly the previous free grant', async () => {
    arrangeDowngrade({ currentWrite: 'Public', nextWrite: 'Private' });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        write: 'Private',
        userId: OWNER_ID,
        isMember: false,
      },
    } as never);

    const { where, data } = mockDbWrite.collectionContributor.updateMany.mock.calls[0][0];
    expect(where.permissions).toEqual({ equals: ['VIEW', 'ADD'] });

    // Apply the clause to the row shapes that actually exist on the dev clone.
    const matches = (row: { userId: number; permissions: string[] }) =>
      !where.userId.notIn.includes(row.userId) &&
      row.permissions.length === where.permissions.equals.length &&
      row.permissions.every((p, i) => p === where.permissions.equals[i]);

    expect(matches({ userId: 1, permissions: ['VIEW', 'ADD'] })).toBe(true); // plain follower
    expect(matches({ userId: 2, permissions: ['VIEW', 'ADD', 'MANAGE'] })).toBe(false); // staff/judge
    expect(matches({ userId: 3, permissions: ['ADD', 'MANAGE', 'VIEW'] })).toBe(false); // join-as-manager
    expect(data.permissions).toEqual(['VIEW']);
  });

  it('does not resync when neither read nor write changed', async () => {
    arrangeDowngrade({ currentWrite: 'Public', nextWrite: 'Public' });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Renamed',
        write: 'Public',
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(mockDbWrite.collectionContributor.updateMany).not.toHaveBeenCalled();
  });

  it('lets a non-member owner close their collection', async () => {
    arrange({ actorId: OWNER_ID, currentWrite: 'Review' });
    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        write: 'Private',
        userId: OWNER_ID,
        isMember: false,
      },
    } as never);

    expect(mockDbWrite.collection.update).toHaveBeenCalled();
  });

  it('scans a Private collection made Public after the transaction commits', async () => {
    arrange({ actorId: OWNER_ID });
    const current = { name: 'Mine', description: null, availability: 'Public' };
    mockDbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      read: 'Private',
      write: 'Private',
      mode: null,
      createdAt: new Date('2026-01-01'),
      image: null,
      ...current,
    });
    mockDbWrite.collection.update.mockResolvedValue({
      id: COLLECTION_ID,
      read: 'Public',
      write: 'Private',
      userId: OWNER_ID,
      mode: null,
      image: null,
      ...current,
    });
    let committed = false;
    mockDbWrite.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
      const result = await fn({
        collection: {
          update: mockDbWrite.collection.update,
          create: mockDbWrite.collection.create,
        },
        tagsOnCollection: { deleteMany: vi.fn(), createMany: vi.fn() },
      });
      committed = true;
      return result;
    });
    let committedAtScan: boolean | undefined;
    let committedAtEnqueue: boolean | undefined;
    vi.mocked(scanEntityInBackground).mockImplementation(() => {
      committedAtScan = committed;
    });
    vi.mocked(enqueueJobs).mockImplementation(async () => {
      committedAtEnqueue = committed;
    });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        read: 'Public',
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(committedAtScan).toBe(true);
    expect(committedAtEnqueue).toBe(true);

    expect(scanEntityInBackground).toHaveBeenCalledWith({
      entityType: 'Collection',
      entityId: COLLECTION_ID,
    });
    // Queued, not run inline: the recompute can time out on a huge collection.
    expect(enqueueJobs).toHaveBeenCalledWith([
      { entityType: 'Collection', entityId: COLLECTION_ID, type: 'UpdateNsfwLevel' },
    ]);
  });

  it('saves a Private → Public flip even when queueing the recompute fails', async () => {
    arrange({ actorId: OWNER_ID });
    mockDbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      name: 'Mine',
      description: null,
      read: 'Private',
      write: 'Private',
      availability: 'Public',
      mode: null,
      createdAt: new Date('2026-01-01'),
      image: null,
    });
    mockDbWrite.collection.update.mockResolvedValue({
      id: COLLECTION_ID,
      name: 'Mine',
      description: null,
      read: 'Public',
      write: 'Private',
      availability: 'Public',
      userId: OWNER_ID,
      mode: null,
      image: null,
    });
    vi.mocked(enqueueJobs).mockRejectedValueOnce(new Error('db down'));

    await expect(
      upsertCollection({
        input: {
          ownerView: true,
          id: COLLECTION_ID,
          name: 'Mine',
          read: 'Public',
          userId: OWNER_ID,
          isMember: true,
        },
      } as never)
    ).resolves.toMatchObject({ id: COLLECTION_ID });
    expect(scanEntityInBackground).toHaveBeenCalled();
  });

  it('scans a text edit of a visible collection without queueing a recompute', async () => {
    arrange({ actorId: OWNER_ID, currentWrite: 'Public' });
    const visible = { description: null, read: 'Public', availability: 'Public' };
    mockDbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      name: 'Mine',
      write: 'Public',
      mode: null,
      createdAt: new Date('2026-01-01'),
      image: null,
      ...visible,
    });
    mockDbWrite.collection.update.mockResolvedValue({
      id: COLLECTION_ID,
      name: 'Renamed',
      write: 'Public',
      userId: OWNER_ID,
      mode: null,
      image: null,
      ...visible,
    });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Renamed',
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(scanEntityInBackground).toHaveBeenCalledWith({
      entityType: 'Collection',
      entityId: COLLECTION_ID,
    });
    expect(enqueueJobs).not.toHaveBeenCalled();
  });

  it('does not scan an edit that leaves text and visibility alone', async () => {
    arrange({ actorId: OWNER_ID, currentWrite: 'Public' });
    const row = { name: 'Mine', description: null, read: 'Public', availability: 'Public' };
    mockDbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      write: 'Public',
      mode: null,
      createdAt: new Date('2026-01-01'),
      image: null,
      ...row,
    });
    mockDbWrite.collection.update.mockResolvedValue({
      id: COLLECTION_ID,
      write: 'Public',
      userId: OWNER_ID,
      mode: null,
      image: null,
      ...row,
    });
    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        write: 'Public',
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(scanEntityInBackground).not.toHaveBeenCalled();
  });

  // The pin reads the stored blob off the primary row `upsertCollection` loads for the update.
  const storedMetadata = (metadata: Record<string, unknown>) =>
    mockDbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      read: 'Public',
      write: 'Private',
      mode: null,
      createdAt: new Date('2026-01-01'),
      image: null,
      metadata,
    } as never);
  const writtenMetadata = () => mockDbWrite.collection.update.mock.calls[0][0].data.metadata;

  it('pins forcedBrowsingLevel to the stored value for a non-moderator', async () => {
    arrange({ actorId: OWNER_ID });
    storedMetadata({ forcedBrowsingLevel: 1 });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        metadata: { forcedBrowsingLevel: 31 },
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(writtenMetadata().forcedBrowsingLevel).toBe(1);
  });

  it('keeps the stored forcedBrowsingLevel and autoTagId when a non-moderator sends no metadata', async () => {
    arrange({ actorId: MANAGER_ID });
    storedMetadata({ forcedBrowsingLevel: 1, autoTagId: 5 });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Renamed',
        userId: MANAGER_ID,
        isMember: true,
      },
    } as never);

    expect(writtenMetadata()).toEqual({ forcedBrowsingLevel: 1, autoTagId: 5 });
    expect(mockDbRead.collection.findUnique).not.toHaveBeenCalled();
  });

  it('drops forcedBrowsingLevel from a non-moderator when none is stored', async () => {
    arrange({ actorId: OWNER_ID });
    storedMetadata({});

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        metadata: { forcedBrowsingLevel: 31 },
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(writtenMetadata()).not.toHaveProperty('forcedBrowsingLevel');
  });

  it('drops forcedBrowsingLevel from a non-moderator creating a collection', async () => {
    mockDbWrite.collection.create.mockResolvedValue({
      id: COLLECTION_ID,
      name: 'New',
      description: null,
      read: 'Private',
      availability: 'Public',
      userId: OWNER_ID,
    } as never);

    await upsertCollection({
      input: {
        ownerView: true,
        name: 'New',
        read: 'Private',
        type: 'Image',
        metadata: { forcedBrowsingLevel: 31 },
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    const createArgs = mockDbWrite.collection.create.mock.calls[0][0];
    expect(createArgs.data.metadata).not.toHaveProperty('forcedBrowsingLevel');
  });

  it('lets a moderator change forcedBrowsingLevel', async () => {
    arrange({ actorId: MANAGER_ID });
    storedMetadata({ forcedBrowsingLevel: 1 });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        metadata: { forcedBrowsingLevel: 31 },
        userId: MANAGER_ID,
        isModerator: true,
        isMember: true,
      },
    } as never);

    expect(writtenMetadata().forcedBrowsingLevel).toBe(31);
  });

  it('lets a moderator clear forcedBrowsingLevel', async () => {
    arrange({ actorId: MANAGER_ID });
    storedMetadata({ forcedBrowsingLevel: 1 });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        metadata: {},
        userId: MANAGER_ID,
        isModerator: true,
        isMember: true,
      },
    } as never);

    expect(writtenMetadata()).not.toHaveProperty('forcedBrowsingLevel');
  });
});

describe('upsertCollection create-path scan', () => {
  beforeEach(() => vi.clearAllMocks());

  const created = (read: 'Public' | 'Private') => ({
    id: COLLECTION_ID,
    name: 'New',
    description: null,
    read,
    write: 'Private',
    availability: 'Public',
    userId: OWNER_ID,
    mode: null,
    image: null,
  });

  it('scans a new public collection', async () => {
    mockDbWrite.collection.create.mockResolvedValue(created('Public') as never);

    await upsertCollection({
      input: {
        ownerView: true,
        name: 'New',
        read: 'Public',
        type: 'Image',
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(scanEntityInBackground).toHaveBeenCalledWith({
      entityType: 'Collection',
      entityId: COLLECTION_ID,
    });
    expect(enqueueJobs).not.toHaveBeenCalled();
  });

  it('does not scan a new private collection', async () => {
    mockDbWrite.collection.create.mockResolvedValue(created('Private') as never);

    await upsertCollection({
      input: {
        ownerView: true,
        name: 'New',
        read: 'Private',
        type: 'Image',
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(mockDbWrite.collection.create).toHaveBeenCalled();
    expect(scanEntityInBackground).not.toHaveBeenCalled();
    expect(enqueueJobs).not.toHaveBeenCalled();
  });

  it('creates a collection with its first item, writing only item columns', async () => {
    const MODEL_ID = 3_058_152;
    mockDbRead.$queryRaw.mockReset().mockResolvedValue([{ id: MODEL_ID, userId: OWNER_ID }]);
    mockDbWrite.collection.create.mockResolvedValue(created('Private') as never);

    await upsertCollection({
      input: {
        ownerView: true,
        name: 'New',
        read: 'Private',
        type: 'Model',
        modelId: MODEL_ID,
        userId: OWNER_ID,
        isModerator: true,
        isMember: true,
      },
    } as never);

    const { data } = mockDbWrite.collection.create.mock.calls[0][0];
    expect(data.items.create).toEqual({ modelId: MODEL_ID, addedById: OWNER_ID });
  });

  it('does not scan a Public → Private edit', async () => {
    arrange({ actorId: OWNER_ID });
    const row = { name: 'Mine', description: null, availability: 'Public' };
    mockDbWrite.collection.findUnique.mockResolvedValue({
      id: COLLECTION_ID,
      read: 'Public',
      write: 'Private',
      mode: null,
      createdAt: new Date('2026-01-01'),
      image: null,
      ...row,
    });
    mockDbWrite.collection.update.mockResolvedValue({
      id: COLLECTION_ID,
      read: 'Private',
      write: 'Private',
      userId: OWNER_ID,
      mode: null,
      image: null,
      ...row,
    });

    await upsertCollection({
      input: {
        ownerView: true,
        id: COLLECTION_ID,
        name: 'Mine',
        read: 'Private',
        userId: OWNER_ID,
        isMember: true,
      },
    } as never);

    expect(mockDbWrite.collection.update).toHaveBeenCalled();
    expect(scanEntityInBackground).not.toHaveBeenCalled();
    expect(enqueueJobs).not.toHaveBeenCalled();
  });
});

describe('upsertCollection cover image', () => {
  beforeEach(() => vi.clearAllMocks());

  const COVER_KEY = '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33';
  const EXISTING_IMAGE = 4_321;

  const save = (image: Record<string, unknown>, actorId = MANAGER_ID, ownerView = true) =>
    upsertCollection({
      input: {
        ownerView,
        id: COLLECTION_ID,
        name: 'Covered',
        image,
        userId: actorId,
        isMember: true,
      },
    } as never);

  it('points the cover at an existing image by id', async () => {
    arrange({ actorId: MANAGER_ID });
    txImageFindUnique.mockResolvedValueOnce({
      id: EXISTING_IMAGE,
      userId: MANAGER_ID,
    } as never);

    await save({ id: EXISTING_IMAGE, url: COVER_KEY, type: 'image' });

    const { image } = mockDbWrite.collection.update.mock.calls[0][0].data;
    expect(image).toEqual({ connect: { id: EXISTING_IMAGE } });
  });

  it("refuses the editor's own image as the cover on a scoped key (no owner's view)", async () => {
    arrange({ actorId: MANAGER_ID });
    txImageFindUnique.mockResolvedValueOnce({
      id: EXISTING_IMAGE,
      userId: MANAGER_ID,
    } as never);

    await expect(
      save({ id: EXISTING_IMAGE, url: COVER_KEY, type: 'image' }, MANAGER_ID, false)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockDbWrite.collection.update).not.toHaveBeenCalled();
  });

  it('creates a new cover from client columns only', async () => {
    arrange({ actorId: MANAGER_ID });
    redisMock.redis.mGet.mockResolvedValue([String(MANAGER_ID)] as never);

    await save({ url: COVER_KEY, type: 'image', width: 10, postId: 9_001, index: 2 });

    const { image } = mockDbWrite.collection.update.mock.calls[0][0].data;
    expect(image.create).toMatchObject({
      url: COVER_KEY,
      width: 10,
      userId: MANAGER_ID,
    });
    expect(image.create).not.toHaveProperty('postId');
    expect(image.create).not.toHaveProperty('index');
  });
});

describe('upsertCollection create with a cover image', () => {
  const KEY = '7a1d5e02-4c3b-4f9e-8d61-0b2e9c7f4a18';
  const OTHER_ID = 555;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbWrite.collection.create.mockResolvedValue({
      id: COLLECTION_ID,
      read: 'Private',
      write: 'Private',
      userId: OWNER_ID,
      mode: null,
      image: null,
    } as never);
  });

  // Answers from these rows and the bound values, so a wrong key set or userId is seen.
  const withRows = (
    rows: {
      id: number;
      url: string;
      userId: number;
      ingestion?: string;
      blockedFor?: string | null;
    }[],
    issuedTo: number = OWNER_ID
  ) => {
    redisMock.redis.mGet.mockResolvedValue([String(issuedTo)] as never);
    mockDbWrite.$queryRaw.mockImplementation(imageUrlOwnersFake(rows));
    mockDbWrite.image.findUnique.mockImplementation(
      (async ({ where }: { where: { id: number } }) =>
        rows.find((r) => r.id === where.id) ?? null) as never
    );
  };
  const create = (image?: Record<string, unknown>, ownerView = true) =>
    upsertCollection({
      input: {
        ownerView,
        name: 'New',
        type: 'Image',
        userId: OWNER_ID,
        isMember: true,
        image,
      },
    } as never);
  const imageWrite = () => mockDbWrite.collection.create.mock.calls[0][0].data.image;

  it('saves a newly uploaded cover with the collection, from client columns only', async () => {
    withRows([]);

    await create({ id: undefined, url: KEY, type: 'image', width: 10, postId: 9_001, index: 2 });

    const { create: row } = imageWrite() as { create: Record<string, unknown> };
    // Prisma takes a nested image write only on the relation form of the owner.
    const { data } = mockDbWrite.collection.create.mock.calls[0][0];
    expect(data.user).toEqual({ connect: { id: OWNER_ID } });
    expect(data).not.toHaveProperty('userId');
    expect(row).toMatchObject({ url: KEY, width: 10, userId: OWNER_ID });
    expect(row.id).toBeUndefined();
    expect(row).not.toHaveProperty('postId');
    expect(row).not.toHaveProperty('index');
  });

  it("refuses the caller's own image when it is blocked, before creating anything", async () => {
    withRows([
      { id: 55, url: 'own-key', userId: OWNER_ID, ingestion: 'Blocked', blockedFor: null },
    ]);

    await expect(create({ id: 55, url: 'own-key', type: 'image' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
  });

  it("lets a moderator use another user's image", async () => {
    withRows([{ id: 1, url: KEY, userId: OTHER_ID, ingestion: 'Scanned', blockedFor: null }]);

    await upsertCollection({
      input: {
        ownerView: true,
        name: 'New',
        type: 'Image',
        userId: OWNER_ID,
        isMember: true,
        isModerator: true,
        image: { id: 1, url: KEY, type: 'image' },
      },
    } as never);

    expect(imageWrite()).toEqual({ connect: { id: 1 } });
  });

  it("connects the caller's own image by id", async () => {
    withRows([{ id: 55, url: 'own-key', userId: OWNER_ID }]);

    await create({ id: 55, url: 'own-key', type: 'image' });

    expect(imageWrite()).toEqual({ connect: { id: 55 } });
  });

  it("refuses the caller's own image as the cover on a scoped key (no owner's view)", async () => {
    withRows([{ id: 55, url: 'own-key', userId: OWNER_ID }]);

    await expect(create({ id: 55, url: 'own-key', type: 'image' }, false)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
  });

  it("refuses another user's image, before creating anything", async () => {
    for (const image of [
      { id: 1, url: KEY, type: 'image' },
      { url: KEY, type: 'image' },
    ]) {
      vi.clearAllMocks();
      withRows([{ id: 1, url: KEY, userId: OTHER_ID }]);

      await expect(create(image)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
    }
  });

  it('refuses a new upload whose key was issued to another user', async () => {
    withRows([], OTHER_ID);

    await expect(create({ url: KEY, type: 'image' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
  });

  it.each([
    ['queues a new Pending cover for ingestion', 'Pending', [[99]]],
    ['control: leaves an already-scanned cover alone', 'Scanned', []],
  ])('%s', async (_, ingestion, queued) => {
    withRows([]);
    mockDbWrite.collection.create.mockResolvedValue({
      id: COLLECTION_ID,
      read: 'Private',
      write: 'Private',
      userId: OWNER_ID,
      mode: null,
      image: { id: 99, url: KEY, ingestion, type: 'image' },
    } as never);

    await create({ url: KEY, type: 'image' });

    expect(
      loggingMock.logToAxiom.mock.calls
        .map(([entry]) => entry as { name?: string; imageIds?: number[]; userId?: number })
        .filter((entry) => entry.name === 'collection-image-ingest:enqueue')
        .map((entry) => [entry.imageIds?.[0]])
    ).toEqual(queued);
  });

  it('writes no cover when none was picked', async () => {
    withRows([]);

    await create();

    expect(imageWrite()).toBeUndefined();
  });
});
