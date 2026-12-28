import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { CollectionSubmissionLimitError } from '~/server/services/collection-submission-limit';

// Publishing a post into an Image collection adds the post's images to it. Staff can publish a
// post they don't own; the add must be judged with the publisher's staff status, or an image
// that is still scanning is refused after the post has already gone live.

const POST_OWNER = 11;
const STAFF = 22;
const COLLECTION_ID = 33;
const IMAGE_ID = 44;

const { mockUpdatePost, fakeDb, mockBulkSave, mockValidateContestEntry } = vi.hoisted(() => ({
  mockUpdatePost: vi.fn(),
  mockValidateContestEntry: vi.fn(),
  fakeDb: { post: { findFirst: vi.fn() }, postTag: { findMany: vi.fn() } },
  // Stands in for bulkSaveItems' visibility check: the image is only open to staff here.
  mockBulkSave: vi.fn(
    async ({ input }: { input: { imageIds?: number[]; isModerator?: boolean } }) => {
      if (!input.isModerator)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Image not found' });
      return { imageIds: input.imageIds ?? [] };
    }
  ),
}));

vi.mock('~/server/db/db-lag-helpers', () => ({ getDbWithoutLag: async () => fakeDb }));
vi.mock('~/server/events', () => ({ eventEngine: { processEngagement: vi.fn() } }));
vi.mock('~/server/rewards', () => ({
  firstDailyPostReward: { apply: vi.fn() },
  imagePostedToModelReward: { apply: vi.fn() },
}));
vi.mock('~/server/utils/metric-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof MetricHelpers>()),
  updateEntityMetric: vi.fn(),
}));
vi.mock('~/server/services/post.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PostService>()),
  updatePost: mockUpdatePost,
}));
vi.mock('~/server/services/entity-collaborator.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CollaboratorService>()),
  sendMessagesToCollaborators: vi.fn(),
}));
vi.mock('~/server/services/collection.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CollectionService>()),
  getUserCollectionPermissionsById: vi.fn(async () => ({
    collectionId: COLLECTION_ID,
    read: true,
    write: true,
    writeReview: true,
    manage: true,
    follow: true,
    isContributor: true,
    isOwner: false,
  })),
  getCollectionById: vi.fn(async () => ({
    id: COLLECTION_ID,
    type: 'Image',
    mode: null,
    tags: [],
    metadata: {},
  })),
  bulkSaveItems: mockBulkSave,
  validateContestCollectionEntry: mockValidateContestEntry,
}));

import type * as PostService from '~/server/services/post.service';
import type * as CollaboratorService from '~/server/services/entity-collaborator.service';
import type * as CollectionService from '~/server/services/collection.service';
import type * as MetricHelpers from '~/server/utils/metric-helpers';
import type { ProtectedContext } from '~/server/createContext';
import { updatePostHandler } from '~/server/controllers/post.controller';
import { sendMessagesToCollaborators } from '~/server/services/entity-collaborator.service';
import { getCollectionById } from '~/server/services/collection.service';

const ctx = {
  user: { id: STAFF, isModerator: true },
  ip: '127.0.0.1',
  track: { post: vi.fn() },
  features: {},
} as unknown as ProtectedContext;

beforeEach(() => {
  vi.clearAllMocks();
  fakeDb.post.findFirst.mockResolvedValue({
    id: 1,
    publishedAt: null,
    collectionId: COLLECTION_ID,
  });
  fakeDb.postTag.findMany.mockResolvedValue([]);
  dbMock.dbWrite.image.findMany.mockResolvedValue([{ id: IMAGE_ID }] as never);
  mockUpdatePost.mockImplementation(async (input: { id: number; publishedAt?: Date }) => ({
    id: input.id,
    userId: POST_OWNER,
    publishedAt: input.publishedAt,
    collectionId: COLLECTION_ID,
    modelVersionId: null,
    model3dId: null,
    nsfwLevel: 1,
  }));
});

describe('updatePostHandler publishing into an Image collection', () => {
  it("adds the post's images when staff publish a post they don't own", async () => {
    // A refused add rejects the handler; it must resolve, with the images written.
    await updatePostHandler({
      input: { id: 1, publishedAt: new Date(), collectionId: COLLECTION_ID },
      ctx,
    } as unknown as Parameters<typeof updatePostHandler>[0]);
    expect(mockBulkSave).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ imageIds: [IMAGE_ID] }) })
    );
  });
});

describe('updatePostHandler when the collection entry limit refuses the publish', () => {
  // The take-back's write runs on a real Post table; the publish itself is updatePost's (mocked here).
  const pg = { db: null as unknown as PGlite };
  const STAMPS = {
    unpublishedAt: '2026-12-01T00:00:00.000Z',
    unpublishedBy: 900,
    unpublishedReason: 'tos-violation',
    prevPublishedAt: '2026-11-01T12:00:00',
  };
  const readPost = async () =>
    (await pg.db.query(`SELECT "publishedAt", metadata FROM "Post" WHERE id = 1`)).rows[0];
  const publish = () =>
    updatePostHandler({
      input: { id: 1, publishedAt: new Date(), collectionId: COLLECTION_ID },
      ctx,
    } as unknown as Parameters<typeof updatePostHandler>[0]);

  beforeAll(async () => {
    pg.db = await PGlite.create();
    await pg.db.exec(
      `CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp(3), metadata jsonb)`
    );
  });
  afterAll(async () => {
    await pg.db.close();
  });
  beforeEach(async () => {
    // As the publish left it: published, with the takedown stamps already stripped.
    await pg.db.exec(`TRUNCATE "Post"`);
    await pg.db.query(
      `INSERT INTO "Post" (id, "userId", "publishedAt", metadata) VALUES (1, $1, now(), '{}')`,
      [POST_OWNER]
    );
    dbMock.dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const q = Prisma.sql(strings, ...(values as never[]));
      if (!/"Post"/.test(q.text)) return [];
      return (await pg.db.query(q.text, q.values as unknown[])).rows;
    }) as never);
    mockBulkSave.mockRejectedValueOnce(new CollectionSubmissionLimitError());
  });

  it('puts back the takedown stamps the publish cleared, and messages no collaborator', async () => {
    mockUpdatePost.mockImplementationOnce(async (input: { id: number; publishedAt?: Date }) => ({
      id: input.id,
      userId: POST_OWNER,
      publishedAt: input.publishedAt,
      collectionId: COLLECTION_ID,
      modelVersionId: null,
      model3dId: null,
      nsfwLevel: 1,
      clearedUnpublishStamps: STAMPS,
    }));

    await expect(publish()).rejects.toThrow('maximum number');
    expect(await readPost()).toEqual({ publishedAt: null, metadata: STAMPS });
    expect(sendMessagesToCollaborators).not.toHaveBeenCalled();
  });

  it('puts an ordinary draft back as a draft, adding nothing', async () => {
    await expect(publish()).rejects.toThrow('maximum number');
    expect(await readPost()).toEqual({ publishedAt: null, metadata: {} });
    expect(sendMessagesToCollaborators).not.toHaveBeenCalled();
  });
});

describe('updatePostHandler publishing into a capped collection', () => {
  // A member at the cap is refused before updatePost, which is where a storyline publish spends
  // Buzz (createStorylinePlacement) or promotes a chapter (finishStorylinePublish).
  const COLLECTION = { id: COLLECTION_ID, type: 'Image', mode: null, tags: [] };
  const member = {
    ...ctx,
    user: { id: POST_OWNER, isModerator: false },
    features: { storylines: true },
  } as unknown as ProtectedContext;
  const publish = () =>
    updatePostHandler({
      input: { id: 1, publishedAt: new Date(), collectionId: COLLECTION_ID },
      ctx: member,
    } as unknown as Parameters<typeof updatePostHandler>[0]);
  const withCap = (metadata: object) =>
    vi.mocked(getCollectionById).mockImplementation((async () => ({
      ...COLLECTION,
      metadata,
    })) as never);

  beforeEach(() => {
    withCap({ maxItemsPerUser: 1 });
    dbMock.dbWrite.$transaction.mockImplementation((async (fn: (tx: unknown) => unknown) =>
      fn(dbMock.dbWrite)) as never);
    dbMock.dbWrite.collectionItem.findMany.mockResolvedValue([]);
    dbMock.dbWrite.collectionItem.count.mockClear();
    dbMock.dbWrite.collectionItem.createMany.mockClear();
  });
  afterEach(() => {
    withCap({});
  });

  it('refuses a member at the cap before the publish writes anything', async () => {
    dbMock.dbWrite.collectionItem.count.mockResolvedValue(1);

    await expect(publish()).rejects.toThrow('maximum number');
    expect(mockUpdatePost).not.toHaveBeenCalled();
    expect(mockBulkSave).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.collectionItem.createMany).not.toHaveBeenCalled();
  });

  it('publishes a member under the cap, with the storyline step, and the check adds no entry', async () => {
    dbMock.dbWrite.collectionItem.count.mockResolvedValue(0);
    mockBulkSave.mockResolvedValueOnce({ imageIds: [IMAGE_ID] });

    await publish();
    expect(dbMock.dbWrite.collectionItem.count).toHaveBeenCalled();
    expect(dbMock.dbWrite.collectionItem.createMany).not.toHaveBeenCalled();
    // The storyline context reaching updatePost is what lets it finish the storyline step.
    expect(mockUpdatePost).toHaveBeenCalledWith(
      expect.objectContaining({
        storyline: expect.objectContaining({ canSpend: expect.any(Boolean) }),
      })
    );
    expect(mockBulkSave).toHaveBeenCalled();
  });

  it('does not check an uncapped collection', async () => {
    withCap({});
    mockBulkSave.mockResolvedValueOnce({ imageIds: [IMAGE_ID] });

    await publish();
    expect(dbMock.dbWrite.collectionItem.count).not.toHaveBeenCalled();
    expect(mockUpdatePost).toHaveBeenCalled();
  });
});

describe('updatePostHandler publishing into a contest collection', () => {
  // The entry fee is Buzz that is never refunded, so it is charged by the entry save after the
  // publish (bulkSaveItems), never by the check before it: a publish that fails would keep it.
  beforeEach(() => {
    vi.mocked(getCollectionById).mockImplementation((async () => ({
      id: COLLECTION_ID,
      type: 'Image',
      mode: 'Contest',
      tags: [],
      metadata: {},
    })) as never);
  });
  afterEach(() => {
    vi.mocked(getCollectionById).mockImplementation((async () => ({
      id: COLLECTION_ID,
      type: 'Image',
      mode: null,
      tags: [],
      metadata: {},
    })) as never);
  });

  it('checks the entry before the publish, and leaves the fee to the entry save', async () => {
    await updatePostHandler({
      input: { id: 1, publishedAt: new Date(), collectionId: COLLECTION_ID },
      ctx,
    } as unknown as Parameters<typeof updatePostHandler>[0]);

    expect(mockValidateContestEntry).toHaveBeenCalledWith(
      expect.objectContaining({ imageIds: [IMAGE_ID], deferEntryFeeCharge: true })
    );
    const [checked] = mockValidateContestEntry.mock.invocationCallOrder;
    const [published] = mockUpdatePost.mock.invocationCallOrder;
    const [saved] = mockBulkSave.mock.invocationCallOrder;
    expect(checked).toBeLessThan(published);
    expect(published).toBeLessThan(saved);
  });

  describe("when the post continues someone else's storyline", () => {
    // updatePost charges the continuation (createStorylinePlacement) before the entry save
    // charges the fee, and the take-back restores only the post, so a contributor who cannot pay
    // the fee is refused before updatePost runs.
    // The continuation is charged from the same (yellow) account as the fee, before it.
    const ENTRY_FEE = 50;
    const PLACEMENT_PRICE = 20;
    const contributor = {
      ...ctx,
      user: { id: POST_OWNER, isModerator: false },
      features: { storylines: true },
    } as unknown as ProtectedContext;
    const publish = () =>
      updatePostHandler({
        input: {
          id: 1,
          publishedAt: new Date(),
          collectionId: COLLECTION_ID,
          expectedPrice: PLACEMENT_PRICE,
        },
        ctx: contributor,
      } as unknown as Parameters<typeof updatePostHandler>[0]);

    beforeEach(() => {
      dbMock.dbWrite.storylinePendingChapter.findUnique.mockResolvedValue({
        userId: POST_OWNER,
        parentChapterId: 7,
        storyline: { userId: 99 },
      } as never);
      dbMock.dbWrite.challenge.findFirst.mockResolvedValue({
        id: 5,
        entryFee: ENTRY_FEE,
        buzzType: 'yellow',
      } as never);
      mockBulkSave.mockResolvedValue({ imageIds: [IMAGE_ID] });
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });
    // The Buzz service's balance read, over HTTP.
    const balance = (amount: number) =>
      vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          new Response(JSON.stringify({ id: POST_OWNER, balance: amount, lifetimeBalance: amount }))
        );

    it('refuses a contributor who cannot pay the placement and the fee before the publish spends anything', async () => {
      balance(ENTRY_FEE + PLACEMENT_PRICE - 1);

      await expect(publish()).rejects.toThrow('You do not have enough Buzz to pay the entry fee.');
      expect(mockUpdatePost).not.toHaveBeenCalled();
      expect(mockBulkSave).not.toHaveBeenCalled();
    });

    it('publishes a contributor who can pay the placement and the fee', async () => {
      const read = balance(ENTRY_FEE + PLACEMENT_PRICE);

      await publish();
      expect(String(read.mock.calls[0]?.[0])).toMatch(new RegExp(`/account/\\w+/${POST_OWNER}$`));
      expect(mockUpdatePost).toHaveBeenCalled();
    });
  });

  describe('when the entry save refuses the fee', () => {
    const pg = { db: null as unknown as PGlite };
    const readPost = async () =>
      (await pg.db.query(`SELECT "publishedAt" FROM "Post" WHERE id = 1`)).rows[0];
    const publish = () =>
      updatePostHandler({
        input: { id: 1, publishedAt: new Date(), collectionId: COLLECTION_ID },
        ctx,
      } as unknown as Parameters<typeof updatePostHandler>[0]);

    beforeAll(async () => {
      pg.db = await PGlite.create();
      await pg.db.exec(
        `CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "publishedAt" timestamp(3), metadata jsonb)`
      );
    });
    afterAll(async () => {
      await pg.db.close();
    });
    beforeEach(async () => {
      await pg.db.exec(`TRUNCATE "Post"`);
      await pg.db.query(
        `INSERT INTO "Post" (id, "userId", "publishedAt", metadata) VALUES (1, $1, now(), '{}')`,
        [POST_OWNER]
      );
      dbMock.dbWrite.$queryRaw.mockImplementation((async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const q = Prisma.sql(strings, ...(values as never[]));
        if (!/"Post"/.test(q.text)) return [];
        return (await pg.db.query(q.text, q.values as unknown[])).rows;
      }) as never);
    });

    it.each([
      [
        'no Buzz for it',
        new TRPCError({
          code: 'BAD_REQUEST',
          message: 'You do not have enough Buzz to pay the entry fee.',
        }),
      ],
      ['a charge that threw', new Error('buzz service down')],
    ])('takes the publish back on %s', async (_label, error) => {
      mockBulkSave.mockRejectedValueOnce(error);

      await expect(publish()).rejects.toThrow(error.message);
      expect(await readPost()).toEqual({ publishedAt: null });
    });

    it('keeps the post published when the entry read fails', async () => {
      mockBulkSave.mockRejectedValueOnce(new Error('buzz service down'));
      dbMock.dbWrite.collectionItem.findFirst.mockRejectedValueOnce(new Error('db down'));

      await expect(publish()).rejects.toThrow('buzz service down');
      expect(await readPost()).toEqual({ publishedAt: expect.any(Date) });
    });

    it('keeps the post published when a paid entry survived a partial payment', async () => {
      mockBulkSave.mockRejectedValueOnce(new Error('You ran out of Buzz partway through'));
      dbMock.dbWrite.collectionItem.findFirst.mockResolvedValueOnce({ id: 1 } as never);

      await expect(publish()).rejects.toThrow('partway through');
      expect(await readPost()).toEqual({ publishedAt: expect.any(Date) });
      expect(dbMock.dbWrite.collectionItem.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            collectionId: COLLECTION_ID,
            OR: [{ imageId: { in: [IMAGE_ID] } }, { postId: { in: [] } }],
          }),
        })
      );
    });
  });
});
