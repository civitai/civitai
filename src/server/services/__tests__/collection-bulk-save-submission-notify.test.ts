import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpsertedCollectionItem } from '~/server/services/collection.service';
import type * as ImageVisibility from '~/server/services/image-visibility.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

// `bulkSaveItems` is the wider of the two submit paths (collection "Submit an entry", direct
// upload, post-publish-into-a-collection) and notified nobody — ClickUp 868m15nne.

const { mockCreateNotification, mockHomeBlockCacheBust, mockQueueUpdate } = vi.hoisted(() => ({
  mockCreateNotification: vi.fn(),
  mockHomeBlockCacheBust: vi.fn(),
  mockQueueUpdate: vi.fn(),
}));

type BuzzTransaction = { externalTransactionId: string; amount: number };
const submitBuzzBatch = vi.fn<(transactions: BuzzTransaction[]) => Response>();
const paidBuzzBatch = () => Response.json({ transactions: [1], conflicts: [] });

afterEach(() => vi.unstubAllGlobals());

// The paid-entry record and the unpaid-entry rollback run on the primary through Kysely.
const pg = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => pg.db);
  return { kyselyRead: db, kyselyWrite: db };
});
beforeAll(async () => {
  pg.db = new PGlite();
  await pg.db.exec(`
    CREATE TABLE "Challenge" (id int PRIMARY KEY, "prizePool" int NOT NULL DEFAULT 0);
    CREATE TABLE "CollectionItem" (id int PRIMARY KEY, "collectionId" int, "imageId" int, "addedById" int);
  `);
  await pg.db.exec(
    readFileSync(
      path.resolve(
        __dirname,
        '../../../../packages/civitai-db-schema/prisma/migrations/20280113120000_challenge_entry_fee/migration.sql'
      ),
      'utf8'
    )
  );
}, 60_000);
const contestRows = async () => ({
  items: (await pg.db.query<{ id: number }>(`SELECT id FROM "CollectionItem" ORDER BY id`)).rows,
  fees: (
    await pg.db.query<{ challengeId: number }>(
      `SELECT "challengeId" FROM "ChallengeEntryFee" ORDER BY "challengeId"`
    )
  ).rows,
});

vi.mock('~/server/services/notification.service', () => ({
  createNotification: mockCreateNotification,
}));
vi.mock('~/server/services/home-block-cache.service', () => ({
  homeBlockCacheBust: mockHomeBlockCacheBust,
}));
vi.mock('~/server/search-index', () => ({
  collectionsSearchIndex: { queueUpdate: mockQueueUpdate },
}));

// Every image here is one the submitter may see; the visibility rule has its own test.
vi.mock('~/server/services/image-visibility.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageVisibility>()),
  assertImagesVisibleToViewer: vi.fn(async () => undefined),
}));

const { bulkSaveItems, saveItemInCollections } = await import(
  '~/server/services/collection.service'
);

const COLLECTION_ID = 10;
const OWNER_ID = 999;
const MANAGER_ID = 777;
const SUBMITTER_ID = 555;
const JUDGE_USER_ID = 6235605;
const IMAGE_IDS = [42, 43, 44];

function arrangeCollection(overrides: Record<string, unknown> = {}) {
  mockDbRead.collection.findUnique.mockResolvedValue({
    id: COLLECTION_ID,
    name: 'Indie Spotlight',
    description: null,
    read: 'Public',
    write: 'Review',
    type: 'Image',
    nsfw: false,
    nsfwLevel: 0,
    image: null,
    mode: null,
    metadata: {},
    availability: 'Public',
    userId: OWNER_ID,
    tags: [],
    ...overrides,
  });
}

// `isContributor` short-circuits the follow-on-submit branch, which isn't what these tests are about.
// `writeReview` without `manage`/`isOwner`/`isCollaborator` is what puts the write into REVIEW.
function reviewPermissions() {
  return {
    collectionId: COLLECTION_ID,
    read: true,
    write: false,
    writeReview: true,
    manage: false,
    follow: true,
    isContributor: true,
    isOwner: false,
    isCollaborator: false,
  } as never;
}

function submit(permissions = reviewPermissions()) {
  return bulkSaveItems({
    input: {
      collectionId: COLLECTION_ID,
      imageIds: IMAGE_IDS,
      userId: SUBMITTER_ID,
      isModerator: false,
    } as never,
    permissions,
  });
}

async function mixedSave(contestIds: number[], itemKey: 'imageId' | 'postId' = 'imageId') {
  const targets = [
    { id: COLLECTION_ID, mode: null, metadata: { maxItemsPerUser: 2 } },
    ...contestIds.map((id) => ({ id, mode: 'Contest', metadata: {} })),
  ].map((c) => ({
    ...c,
    userId: SUBMITTER_ID,
    name: 'Collection',
    type: itemKey === 'imageId' ? 'Image' : 'Post',
    tags: [],
    read: 'Public',
    write: 'Private',
  }));
  mockDbRead.collection.findMany.mockResolvedValue(targets);
  mockDbRead.user.findUnique.mockResolvedValue({ id: SUBMITTER_ID, meta: {} });
  mockDbRead.$queryRaw.mockResolvedValue(targets);
  const writtenRows: UpsertedCollectionItem[] = targets.map(({ id }) => ({
    collectionId: id,
    id: 1000 + id,
    outcome: 'inserted',
  }));
  mockDbWrite.$queryRaw.mockResolvedValue(writtenRows);
  await pg.db.exec(`TRUNCATE "ChallengeEntryFee", "Challenge", "CollectionItem"`);
  for (const { id } of targets) {
    await pg.db.query(`INSERT INTO "Challenge" (id) VALUES ($1)`, [id + 100]);
    await pg.db.query(
      `INSERT INTO "CollectionItem" (id, "collectionId", "imageId", "addedById") VALUES ($1, $2, 42, $3)`,
      [1000 + id, id, SUBMITTER_ID]
    );
  }
  mockDbWrite.challenge.findFirst.mockImplementation(
    async ({ where }: { where: { collectionId: number; source?: string } }) =>
      where.source === 'User'
        ? {
            id: where.collectionId + 100,
            createdById: OWNER_ID,
            status: 'Active',
            entryFee: 10,
            buzzType: 'yellow',
          }
        : null
  );
  return saveItemInCollections({
    input: {
      [itemKey]: 42,
      userId: SUBMITTER_ID,
      ownerView: true,
      impersonatedBy: null,
      canAccessUserChallenges: true,
      collections: targets.map((c) => ({ collectionId: c.id })),
      removeFromCollectionIds: [],
    },
  });
}

describe('bulkSaveItems — submission notification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    arrangeCollection();
    mockDbRead.collectionItem.findMany.mockResolvedValue([]);
    mockDbWrite.collectionItem.createMany.mockResolvedValue({ count: IMAGE_IDS.length });
    mockDbRead.collectionContributor.findMany.mockResolvedValue([]);
    mockDbRead.challengeJudge.findMany.mockResolvedValue([]);
    mockDbWrite.collectionItem.findMany.mockResolvedValue([]);
    mockDbWrite.collectionItem.count.mockResolvedValue(0);
    mockDbWrite.collectionItem.deleteMany.mockResolvedValue({ count: 1 });
    mockDbWrite.challenge.findFirst.mockResolvedValue(null);
    submitBuzzBatch.mockReset().mockImplementation(paidBuzzBatch);
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      const { hostname, pathname } = new URL(url);
      if (hostname === 'mock-buzz-endpoint') {
        if ((!init?.method || init.method === 'GET') && pathname.startsWith('/transactions/'))
          return new Response(null, { status: 404 });
        if (init?.method === 'POST' && pathname === '/transactions')
          return submitBuzzBatch(JSON.parse(String(init.body)));
      }
      throw new Error(`Unexpected HTTP request: ${init?.method ?? 'GET'} ${pathname}`);
    });
  });

  it('charges the contest fee only after the mixed-save transaction commits', async () => {
    const writesFinished = Promise.withResolvers<void>();
    const allowCommit = Promise.withResolvers<void>();
    let committed = false;
    let committedAtCharge: boolean | undefined;

    mockDbWrite.$transaction.mockImplementationOnce(
      async (run: (tx: typeof mockDbWrite) => Promise<unknown>) => {
        const result = await run(mockDbWrite);
        writesFinished.resolve();
        await allowCommit.promise;
        committed = true;
        return result;
      }
    );
    submitBuzzBatch.mockImplementationOnce(() => {
      committedAtCharge = committed;
      return paidBuzzBatch();
    });

    const save = mixedSave([20]);
    try {
      const first = await Promise.race([
        writesFinished.promise.then(() => 'writes finished'),
        save.then(() => 'save finished'),
      ]);
      expect(first).toBe('writes finished');
      expect(submitBuzzBatch).not.toHaveBeenCalled();
    } finally {
      allowCommit.resolve();
      await Promise.allSettled([save]);
    }

    await expect(save).resolves.toBe('added');
    expect(committedAtCharge).toBe(true);
    expect(submitBuzzBatch).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        externalTransactionId: 'challenge-entry-house-120-42',
        amount: 10,
      }),
    ]);
  });

  it('does not charge an image entry fee for a mixed post save', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([{ id: 42, userId: SUBMITTER_ID }]);
    await expect(mixedSave([20], 'postId')).resolves.toBe('added');
    expect(submitBuzzBatch).not.toHaveBeenCalled();
  });

  it('settles every contest when one deferred fee fails and rolls back its unpaid entry', async () => {
    submitBuzzBatch.mockImplementationOnce(() =>
      Response.json({ transactions: [], conflicts: [] })
    );
    await expect(mixedSave([20, 30])).rejects.toThrow('enough Buzz');
    expect(
      submitBuzzBatch.mock.calls.flatMap(([batch]) => batch.map((tx) => tx.externalTransactionId))
    ).toEqual(['challenge-entry-house-120-42', 'challenge-entry-house-130-42']);
    // Contest 20's entry went unpaid and is removed; contest 30's paid entry and the normal
    // collection's entry stay.
    expect(await contestRows()).toEqual({
      items: [{ id: 1010 }, { id: 1030 }],
      fees: [{ challengeId: 130 }],
    });
  });

  it('refuses a third pending entry in a normal collection without writing it', async () => {
    arrangeCollection({ metadata: { maxItemsPerUser: 2 } });
    mockDbWrite.collectionItem.count.mockResolvedValue(2);
    await expect(
      bulkSaveItems({
        input: {
          collectionId: COLLECTION_ID,
          imageIds: [42],
          userId: SUBMITTER_ID,
          ownerView: true,
          impersonatedBy: null,
        },
        permissions: reviewPermissions(),
      })
    ).rejects.toThrow('maximum number');
    expect(mockDbWrite.collectionItem.createMany).not.toHaveBeenCalled();
  });

  it('does not charge a contest fee when a mixed save exceeds a normal collection quota', async () => {
    mockDbWrite.collectionItem.count.mockResolvedValue(2);
    await expect(mixedSave([20])).rejects.toThrow('maximum number');
    expect(submitBuzzBatch).not.toHaveBeenCalled();
  });

  it('accepts two distinct entries when a bulk request repeats an image', async () => {
    arrangeCollection({ metadata: { maxItemsPerUser: 2 } });
    await bulkSaveItems({
      input: {
        collectionId: COLLECTION_ID,
        imageIds: [42, 42, 43],
        userId: SUBMITTER_ID,
        ownerView: true,
        impersonatedBy: null,
      },
      permissions: reviewPermissions(),
    });
    expect(mockDbWrite.collectionItem.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ imageId: 42 }), expect.objectContaining({ imageId: 43 })],
    });
  });

  it('notifies the owner and MANAGE holders once for the whole batch', async () => {
    mockDbRead.collectionContributor.findMany.mockResolvedValue([
      { collectionId: COLLECTION_ID, userId: MANAGER_ID },
    ]);

    await submit();

    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'collection-submission-received',
        userIds: expect.arrayContaining([OWNER_ID, MANAGER_ID]),
        details: { collectionId: COLLECTION_ID, collectionName: 'Indie Spotlight' },
      })
    );
    const { userIds } = mockCreateNotification.mock.calls[0][0] as { userIds: number[] };
    expect(userIds).not.toContain(SUBMITTER_ID);
  });

  it('does not notify when the entries were accepted outright rather than queued for review', async () => {
    await submit({ ...reviewPermissions(), writeReview: true, manage: true } as never);

    expect(mockDbWrite.collectionItem.createMany).toHaveBeenCalled();
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it('does not notify when every item was already in the collection', async () => {
    mockDbRead.collectionItem.findMany.mockResolvedValue(IMAGE_IDS.map((imageId) => ({ imageId })));
    mockDbWrite.collectionItem.createMany.mockResolvedValue({ count: 0 });

    await submit();

    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it('drops a challenge judge from the recipients, leaving nothing to send', async () => {
    arrangeCollection({ userId: JUDGE_USER_ID, mode: null });
    mockDbRead.challengeJudge.findMany.mockResolvedValue([{ userId: JUDGE_USER_ID }]);

    await submit();

    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it('still reports the saved items when notifying throws', async () => {
    mockDbRead.collectionContributor.findMany.mockRejectedValue(new Error('replica hiccup'));

    await expect(submit()).resolves.toEqual(
      expect.objectContaining({ count: IMAGE_IDS.length, imageIds: IMAGE_IDS })
    );
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });
});
