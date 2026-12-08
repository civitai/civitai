import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { Prisma } from '@prisma/client';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as ImageVisibility from '~/server/services/image-visibility.service';
import type * as SearchIndex from '~/server/search-index';
import type * as HomeBlockCache from '~/server/services/home-block-cache.service';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

// Adding an image to a collection refuses an image the caller couldn't open, before anything is
// written or followed. The visibility rule itself is covered in
// image-ids-visible-to-viewer.behavior.test.ts. Here HIDDEN_IMAGE opens only for its owner and staff.

const HIDDEN_IMAGE = 66;
const HIDDEN_IMAGE_OWNER = 321;
const VISIBLE_IMAGE = 42;

const { assertVisible } = vi.hoisted(() => ({
  assertVisible: vi.fn(
    async ({
      ids,
      userId,
      isModerator,
    }: {
      ids: number[];
      userId?: number;
      isModerator?: boolean;
    }) => {
      if (ids.includes(66) && userId !== 321 && !isModerator)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Image not found' });
    }
  ),
}));
import { PGlite } from '@electric-sql/pglite';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { NOTHING_WITHHELD_SQL } from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

// The withheld rule reads its own database, where nothing is withheld.
const withheld = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => withheld.db);
  return { kyselyRead: db, kyselyWrite: db };
});
beforeAll(async () => {
  withheld.db = new PGlite();
  await withheld.db.exec(NOTHING_WITHHELD_SQL);
  // A moderator's ACCEPTED entries are written here, fenced against withheld in the write.
  await withheld.db.exec(`
    CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
    CREATE TYPE "CollectionItemRejectionReason" AS ENUM ('Other');
    CREATE TABLE "TagsOnCollection" (
      "collectionId" int NOT NULL, "tagId" int NOT NULL, "filterableOnly" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "CollectionItem" (
      id serial PRIMARY KEY, "collectionId" int, "addedById" int,
      status "CollectionItemStatus" NOT NULL DEFAULT 'ACCEPTED', "reviewedAt" timestamp,
      "reviewedById" int, "tagId" int, "imageId" int, "updatedAt" timestamp,
      "rejectionReason" "CollectionItemRejectionReason", "rejectionDetail" text
    );
    CREATE UNIQUE INDEX ON "CollectionItem" ("collectionId", "imageId") WHERE "imageId" IS NOT NULL;
  `);
}, 60_000);

vi.mock('~/server/services/image-visibility.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageVisibility>()),
  assertImagesVisibleToViewer: assertVisible,
}));
const { createNotification } = vi.hoisted(() => ({ createNotification: vi.fn() }));
const buzzFetch = vi.fn();
vi.mock('~/server/services/notification.service', () => ({ createNotification }));
vi.mock('~/server/search-index', async (importOriginal) => ({
  ...(await importOriginal<typeof SearchIndex>()),
  collectionsSearchIndex: { queueUpdate: vi.fn() },
}));
vi.mock('~/server/services/home-block-cache.service', async (importOriginal) => ({
  ...(await importOriginal<typeof HomeBlockCache>()),
  homeBlockCacheBust: vi.fn(),
}));

const { saveItemInCollections, bulkSaveItems, upsertCollection, updateCollectionItemsStatus } =
  await import('~/server/services/collection.service');
const { collectionsSearchIndex } = await import('~/server/search-index');

const COLLECTION_ID = 10;
const OWNER_ID = 999;
const SUBMITTER_ID = 555;

const collectionRow = {
  id: COLLECTION_ID,
  name: 'Someone else’s collection',
  description: null,
  read: 'Public',
  write: 'Public',
  type: 'Image',
  nsfw: false,
  nsfwLevel: 0,
  image: null,
  mode: null,
  metadata: {},
  availability: 'Public',
  userId: OWNER_ID,
  tags: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDbRead.collection.findMany.mockResolvedValue([collectionRow]);
  mockDbRead.collection.findUnique.mockResolvedValue(collectionRow);
  mockDbRead.collectionItem.findMany.mockResolvedValue([]);
  mockDbRead.collectionContributor.findMany.mockResolvedValue([]);
  mockDbRead.challengeJudge.findMany.mockResolvedValue([]);
  // getUserCollectionPermissionsByIds: a Public-write collection the submitter doesn't follow yet.
  mockDbRead.$queryRaw.mockResolvedValue([
    {
      id: COLLECTION_ID,
      read: 'Public',
      write: 'Public',
      userId: OWNER_ID,
      type: 'Image',
      mode: null,
      contributorPermissions: null,
      collaborationDisabledAt: null,
    },
  ]);
  mockDbWrite.collectionItem.createMany.mockResolvedValue({ count: 1 });
});

const save = (input: Record<string, unknown>) =>
  saveItemInCollections({
    input: {
      type: 'Image',
      userId: SUBMITTER_ID,
      removeFromCollectionIds: [],
      ownerView: true,
      ...input,
    } as never,
  });

describe('saveItemInCollections with an image', () => {
  it('refuses an image the caller cannot open, and writes and follows nothing', async () => {
    await expect(
      save({ imageId: HIDDEN_IMAGE, collections: [{ collectionId: COLLECTION_ID }] })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(mockDbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
    expect(mockDbWrite.collectionContributor.upsert).not.toHaveBeenCalled();
  });

  it('adds an image the caller can open', async () => {
    await expect(
      save({ imageId: VISIBLE_IMAGE, collections: [{ collectionId: COLLECTION_ID }] })
    ).resolves.toBe('added');
    expect(mockDbWrite.$transaction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['its owner', { userId: HIDDEN_IMAGE_OWNER }],
    ['staff', { isModerator: true }],
  ])('lets %s add an image others cannot open', async (_, viewer) => {
    await expect(
      save({ imageId: HIDDEN_IMAGE, collections: [{ collectionId: COLLECTION_ID }], ...viewer })
    ).resolves.toBe('added');
    expect(mockDbWrite.$transaction).toHaveBeenCalledTimes(1);
  });

  it("refuses the image's owner on a scoped key (no owner's view)", async () => {
    await expect(
      save({
        imageId: HIDDEN_IMAGE,
        collections: [{ collectionId: COLLECTION_ID }],
        userId: HIDDEN_IMAGE_OWNER,
        ownerView: false,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses before a contest is consulted', async () => {
    // A closed contest refuses with BAD_REQUEST; reaching it first would surface that instead.
    mockDbRead.collection.findMany.mockResolvedValue([
      {
        ...collectionRow,
        mode: 'Contest',
        metadata: { submissionEndDate: new Date(Date.now() - 86_400_000).toISOString() },
      },
    ]);
    await expect(
      save({ imageId: HIDDEN_IMAGE, collections: [{ collectionId: COLLECTION_ID }] })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('still removes an image that has since become hidden', async () => {
    mockDbRead.collection.findMany.mockResolvedValue([]);
    mockDbRead.collectionItem.findMany.mockResolvedValue([
      { id: 7, collectionId: COLLECTION_ID, tagId: null, addedById: SUBMITTER_ID, note: null },
    ]);
    mockDbWrite.collectionItem.deleteMany.mockReturnValue('delete' as never);

    await expect(
      save({ imageId: HIDDEN_IMAGE, collections: [], removeFromCollectionIds: [COLLECTION_ID] })
    ).resolves.toBeDefined();
    expect(mockDbWrite.collectionItem.deleteMany).toHaveBeenCalled();
  });

  it('does not fail a re-save of membership the image already has', async () => {
    // Callers send the item's whole membership; an unchanged entry writes nothing new.
    mockDbRead.collectionItem.findMany.mockResolvedValue([
      { id: 7, collectionId: COLLECTION_ID, tagId: null, addedById: SUBMITTER_ID, note: null },
    ]);

    await expect(
      save({ imageId: HIDDEN_IMAGE, collections: [{ collectionId: COLLECTION_ID }] })
    ).resolves.toBeDefined();
  });

  it('refuses a caller who cannot add to the collection the same way whether or not the image is in it', async () => {
    const privateRow = { ...collectionRow, read: 'Private', write: 'Private' };
    mockDbRead.collection.findMany.mockResolvedValue([privateRow]);
    mockDbRead.$queryRaw.mockResolvedValue([
      {
        id: COLLECTION_ID,
        read: 'Private',
        write: 'Private',
        userId: OWNER_ID,
        type: 'Image',
        mode: null,
        contributorPermissions: null,
        collaborationDisabledAt: null,
      },
    ]);
    const refusal = async (listed: boolean) => {
      mockDbRead.collectionItem.findMany.mockResolvedValue(
        listed
          ? [{ id: 7, collectionId: COLLECTION_ID, tagId: null, addedById: OWNER_ID, note: null }]
          : []
      );
      return save({ imageId: HIDDEN_IMAGE, collections: [{ collectionId: COLLECTION_ID }] }).then(
        () => 'saved',
        (error: TRPCError) => ({ code: error.code, message: error.message })
      );
    };

    const notListed = await refusal(false);
    expect(notListed).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(await refusal(true)).toEqual(notListed);
    expect(assertVisible).not.toHaveBeenCalled();
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('does not consult a contest the caller cannot add to', async () => {
    // A closed contest refuses with BAD_REQUEST, and its checks can charge an entry fee.
    mockDbRead.collection.findMany.mockResolvedValue([
      {
        ...collectionRow,
        read: 'Private',
        write: 'Private',
        mode: 'Contest',
        metadata: { submissionEndDate: new Date(Date.now() - 86_400_000).toISOString() },
      },
    ]);
    mockDbRead.$queryRaw.mockResolvedValue([
      {
        id: COLLECTION_ID,
        read: 'Private',
        write: 'Private',
        userId: OWNER_ID,
        type: 'Image',
        mode: 'Contest',
        contributorPermissions: null,
        collaborationDisabledAt: null,
      },
    ]);
    await expect(
      save({ imageId: VISIBLE_IMAGE, collections: [{ collectionId: COLLECTION_ID }] })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  describe('a contest anyone may enter but only its owner may browse', () => {
    const closedContest = {
      ...collectionRow,
      read: 'Private',
      write: 'Public',
      mode: 'Contest',
      metadata: { submissionEndDate: new Date(Date.now() - 86_400_000).toISOString() },
    };
    beforeEach(() => {
      mockDbRead.collection.findMany.mockResolvedValue([closedContest]);
      mockDbRead.$queryRaw.mockResolvedValue([
        {
          id: COLLECTION_ID,
          read: 'Private',
          write: 'Public',
          userId: OWNER_ID,
          type: 'Image',
          mode: 'Contest',
          contributorPermissions: null,
          collaborationDisabledAt: null,
        },
      ]);
    });
    const entry = (addedById: number) => [
      { id: 7, collectionId: COLLECTION_ID, tagId: null, addedById, note: null },
    ];
    const outcome = () =>
      save({ imageId: VISIBLE_IMAGE, collections: [{ collectionId: COLLECTION_ID }] }).then(
        () => 'saved',
        (error: TRPCError) => ({ code: error.code, message: error.message })
      );

    it("answers the same whether or not someone else's image is entered", async () => {
      mockDbRead.collectionItem.findMany.mockResolvedValue([]);
      const notEntered = await outcome();
      expect(notEntered).toMatchObject({ code: 'BAD_REQUEST' });
      mockDbRead.collectionItem.findMany.mockResolvedValue(entry(OWNER_ID));
      expect(await outcome()).toEqual(notEntered);
    });

    it('still lets a submitter re-save their own entry after it closes (control)', async () => {
      mockDbRead.collectionItem.findMany.mockResolvedValue(entry(SUBMITTER_ID));
      expect(await outcome()).toBe('saved');
    });
  });

  it('re-saves an entry in a contest whose items the caller can read, without its checks', async () => {
    mockDbRead.collection.findMany.mockResolvedValue([
      {
        ...collectionRow,
        mode: 'Contest',
        metadata: { submissionEndDate: new Date(Date.now() - 86_400_000).toISOString() },
      },
    ]);
    mockDbRead.collectionItem.findMany.mockResolvedValue([
      { id: 7, collectionId: COLLECTION_ID, tagId: null, addedById: OWNER_ID, note: null },
    ]);
    await expect(
      save({ imageId: VISIBLE_IMAGE, collections: [{ collectionId: COLLECTION_ID }] })
    ).resolves.toBe('added');
  });

  it("does not announce a re-save of someone else's entry as a submission", async () => {
    mockDbRead.collection.findMany.mockResolvedValue([
      { ...collectionRow, read: 'Private', write: 'Review' },
    ]);
    mockDbRead.$queryRaw.mockResolvedValue([
      {
        id: COLLECTION_ID,
        read: 'Private',
        write: 'Review',
        userId: OWNER_ID,
        type: 'Image',
        mode: null,
        contributorPermissions: null,
        collaborationDisabledAt: null,
      },
    ]);
    mockDbRead.collectionItem.findMany.mockResolvedValue([
      { id: 7, collectionId: COLLECTION_ID, tagId: null, addedById: OWNER_ID, note: null },
    ]);
    await save({ imageId: VISIBLE_IMAGE, collections: [{ collectionId: COLLECTION_ID }] });
    expect(createNotification).not.toHaveBeenCalled();

    // Control: a new entry is announced.
    mockDbRead.collectionItem.findMany.mockResolvedValue([]);
    await save({ imageId: VISIBLE_IMAGE, collections: [{ collectionId: COLLECTION_ID }] });
    expect(createNotification).toHaveBeenCalled();
  });
});

const bulk = (imageIds: number[], userId = SUBMITTER_ID, ownerView = true) =>
  bulkSaveItems({
    input: { collectionId: COLLECTION_ID, imageIds, userId, ownerView } as never,
    permissions: {
      collectionId: COLLECTION_ID,
      read: true,
      write: true,
      writeReview: false,
      manage: false,
      follow: true,
      isContributor: false,
      isOwner: false,
      isCollaborator: false,
    } as never,
  });

describe('bulkSaveItems with images', () => {
  it('refuses the batch when any image is one the caller cannot open, before following', async () => {
    await expect(bulk([VISIBLE_IMAGE, HIDDEN_IMAGE])).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(mockDbWrite.collectionItem.createMany).not.toHaveBeenCalled();
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
    expect(mockDbWrite.collectionContributor.upsert).not.toHaveBeenCalled();
  });

  it('adds images the caller can open', async () => {
    await expect(bulk([VISIBLE_IMAGE])).resolves.toMatchObject({ imageIds: [VISIBLE_IMAGE] });
  });

  it('lets staff add an image others cannot open', async () => {
    await expect(
      bulkSaveItems({
        input: {
          collectionId: COLLECTION_ID,
          imageIds: [HIDDEN_IMAGE],
          userId: SUBMITTER_ID,
          isModerator: true,
        } as never,
        permissions: {
          collectionId: COLLECTION_ID,
          read: true,
          write: true,
          writeReview: false,
          manage: false,
          follow: true,
          isContributor: true,
          isOwner: false,
          isCollaborator: false,
        } as never,
      })
    ).resolves.toMatchObject({ imageIds: [HIDDEN_IMAGE] });
  });

  it("lets the image's owner add it", async () => {
    await expect(bulk([HIDDEN_IMAGE], HIDDEN_IMAGE_OWNER)).resolves.toMatchObject({
      imageIds: [HIDDEN_IMAGE],
    });
  });

  it("refuses the image's owner on a scoped key (no owner's view)", async () => {
    await expect(bulk([HIDDEN_IMAGE], HIDDEN_IMAGE_OWNER, false)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('refuses before a contest is consulted', async () => {
    mockDbRead.collection.findUnique.mockResolvedValue({
      ...collectionRow,
      mode: 'Contest',
      metadata: { submissionEndDate: new Date(Date.now() - 86_400_000).toISOString() },
    });
    await expect(bulk([HIDDEN_IMAGE])).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('upsertCollection creating a collection with a first image', () => {
  const create = (imageId: number) =>
    upsertCollection({
      input: { name: 'Mine', type: 'Image', read: 'Public', imageId, userId: SUBMITTER_ID },
    } as never);

  it('refuses an image the caller cannot open, and creates nothing', async () => {
    await expect(create(HIDDEN_IMAGE)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockDbWrite.collection.create).not.toHaveBeenCalled();
  });

  it('creates the collection with an image the caller can open', async () => {
    mockDbWrite.collection.create.mockResolvedValue({ id: 77, userId: SUBMITTER_ID } as never);
    await create(VISIBLE_IMAGE).catch(() => undefined);
    expect(mockDbWrite.collection.create).toHaveBeenCalledTimes(1);
  });
});

// The caller's check passes, then the image is withheld (a CSAM-blocked copy of its file appears)
// before the write: each write reads withheld itself and leaves that image out.
describe("a moderator's ACCEPTED write when the image is withheld after the check", () => {
  const CLEAN = 1;
  const TARGET = 2;
  const MOD = 7;
  let race: { before: RegExp; run: () => Promise<unknown> } | null = null;
  const withholdTarget = () =>
    withheld.db.exec(
      `INSERT INTO "Image" (id, url, ingestion, "blockedFor") VALUES (99, 'key-2', 'Blocked', 'CSAM')`
    );
  const entries = async () =>
    (
      await withheld.db.query<Record<string, unknown>>(
        `SELECT "imageId", status::text, "reviewedById", "tagId", "reviewedAt" IS NOT NULL AS reviewed
         FROM "CollectionItem" ORDER BY "imageId"`
      )
    ).rows;

  beforeEach(async () => {
    race = null;
    await withheld.db.exec(`
      DELETE FROM "CollectionItem";
      DELETE FROM "Image";
      INSERT INTO "Image" (id, url) VALUES (${CLEAN}, 'key-1'), (${TARGET}, 'key-2');
    `);
    // dbWrite's raw SQL on CollectionItem runs on the same database the withheld rule reads.
    mockDbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const query = Prisma.sql(strings, ...values);
      if (!query.text.includes('"CollectionItem"')) return [];
      if (race && race.before.test(query.text)) {
        await race.run();
        race = null;
      }
      return (await withheld.db.query(query.text, query.values)).rows;
    }) as never);
  });

  describe('saveItemInCollections', () => {
    const modSave = (csamReview = false) =>
      save({
        imageId: TARGET,
        collections: [{ collectionId: COLLECTION_ID }],
        userId: MOD,
        isModerator: true,
        csamReview,
      });

    it('refuses, and writes, tags, follows and reports nothing for it', async () => {
      race = { before: /INSERT INTO "CollectionItem"/, run: withholdTarget };
      await expect(modSave()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await entries()).toEqual([]);
      expect(mockDbWrite.collectionContributor.upsert).not.toHaveBeenCalled();
      // What else the save committed (a removal in the same request) is still indexed.
      expect(collectionsSearchIndex.queueUpdate).toHaveBeenCalled();
    });

    it('adds it when nothing is withheld (control)', async () => {
      await expect(modSave()).resolves.toBe('added');
      expect(await entries()).toMatchObject([{ imageId: TARGET, status: 'ACCEPTED' }]);
    });

    it('adds it for a moderator with the grant', async () => {
      race = { before: /INSERT INTO "CollectionItem"/, run: withholdTarget };
      await expect(modSave(true)).resolves.toBe('added');
      expect(await entries()).toHaveLength(1);
    });

    describe('to a user challenge with an entry fee', () => {
      // Redis is a process boundary: the fee lock runs against this in-memory SET NX store.
      const lockStore = new Map<string, string>();
      let redisDefaults: Record<
        'set' | 'get' | 'eval',
        ((...args: never[]) => unknown) | undefined
      >;
      beforeEach(() => {
        const contest = { ...collectionRow, mode: 'Contest' };
        mockDbRead.collection.findMany.mockResolvedValue([contest]);
        mockDbRead.collection.findUnique.mockResolvedValue(contest);
        mockDbRead.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) =>
          strings.join('').includes('"CommentV3"')
            ? []
            : [
                {
                  id: COLLECTION_ID,
                  read: 'Public',
                  write: 'Public',
                  userId: OWNER_ID,
                  type: 'Image',
                  mode: 'Contest',
                  contributorPermissions: null,
                  collaborationDisabledAt: null,
                },
              ]) as never);
        mockDbRead.image.findMany.mockResolvedValue([]);
        mockDbWrite.challenge.findFirst.mockResolvedValue({
          id: 5,
          createdById: OWNER_ID,
          status: 'Active',
          entryFee: 10,
          buzzType: 'yellow',
        } as never);
        mockDbWrite.challenge.findMany.mockResolvedValue([
          { collectionId: COLLECTION_ID },
        ] as never);

        lockStore.clear();
        redisDefaults = {
          set: redisMock.redis.set.getMockImplementation(),
          get: redisMock.redis.get.getMockImplementation(),
          eval: redisMock.redis.eval.getMockImplementation(),
        };
        redisMock.redis.set.mockImplementation(
          async (key: string, value: string, opts?: { NX?: boolean }) => {
            if (opts?.NX && lockStore.has(key)) return null;
            lockStore.set(key, value);
            return 'OK';
          }
        );
        redisMock.redis.get.mockImplementation(async (key: string) => lockStore.get(key) ?? null);
        // Compare-and-delete (one argument) and compare-and-extend (two): both act on a match only.
        redisMock.redis.eval.mockImplementation(
          async (
            _script: string,
            { keys: [key], arguments: args }: { keys: string[]; arguments: string[] }
          ) => {
            if (lockStore.get(key) !== args[0]) return 0;
            if (args.length === 1) lockStore.delete(key);
            return 1;
          }
        );

        // The Buzz service is reached over HTTP. A charge fails while `failingCharges` lasts
        // (paying the legs anyway when a concurrent save did), and succeeds after; a ledger
        // read finds the legs once some charge paid them.
        ledger = {
          failingCharges: Infinity,
          paidByConcurrentSave: false,
          readsFailAfterCharge: false,
          charged: false,
          paid: false,
        };
        vi.stubGlobal('fetch', buzzFetch);
        buzzFetch.mockImplementation(async (url: string, init?: RequestInit) => {
          const isRead = (init?.method ?? 'GET').toUpperCase() === 'GET';
          if (isRead && String(url).includes('/transactions/')) {
            if (ledger.charged && ledger.readsFailAfterCharge) throw new Error('buzz unavailable');
            const paid = ledger.paid;
            const afterCharge = ledger.charged ? ledger.onReadAfterCharge : undefined;
            if (afterCharge) {
              ledger.onReadAfterCharge = undefined;
              await afterCharge();
            }
            return paid
              ? new Response(
                  JSON.stringify({
                    date: '2026-12-08T00:00:00Z',
                    type: 'Purchase',
                    fromAccountId: MOD,
                    toAccountId: 0,
                    fromAccountType: 'yellow',
                    toAccountType: 'yellow',
                    amount: 10,
                  }),
                  { status: 200 }
                )
              : new Response(null, { status: 404 });
          }
          ledger.charged = true;
          await ledger.beforeCharge?.();
          if (ledger.failingCharges > 0) {
            ledger.failingCharges--;
            if (ledger.paidByConcurrentSave) ledger.paid = true;
            throw new Error('buzz unavailable');
          }
          ledger.paid = true;
          const sent = JSON.parse(String(init?.body)) as unknown[];
          return new Response(
            JSON.stringify({ transactions: sent.map((_, i) => ({ id: `t${i}` })), conflicts: [] }),
            { status: 200 }
          );
        });
        mockDbWrite.collectionItem.deleteMany.mockImplementation((async ({
          where,
        }: {
          where: { id: { in: number[] } };
        }) => {
          const { affectedRows } = await withheld.db.query(
            `DELETE FROM "CollectionItem" WHERE id = ANY($1::int[])`,
            [where.id.in]
          );
          return { count: affectedRows ?? 0 };
        }) as never);
      });
      afterEach(() => {
        vi.unstubAllGlobals();
        redisMock.redis.set.mockImplementation(redisDefaults.set as never);
        redisMock.redis.get.mockImplementation(redisDefaults.get as never);
        redisMock.redis.eval.mockImplementation(redisDefaults.eval as never);
      });
      let ledger: {
        failingCharges: number;
        paidByConcurrentSave: boolean;
        readsFailAfterCharge: boolean;
        charged: boolean;
        paid: boolean;
        beforeCharge?: () => Promise<unknown>;
        onReadAfterCharge?: () => Promise<unknown>;
      };
      const contestSave = () =>
        save({
          imageId: TARGET,
          collections: [{ collectionId: COLLECTION_ID }],
          userId: MOD,
          isModerator: true,
          canAccessUserChallenges: true,
        });

      it('charges no fee for an entry the withheld fence left out', async () => {
        race = { before: /INSERT INTO "CollectionItem"/, run: withholdTarget };
        await expect(contestSave()).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(buzzFetch).not.toHaveBeenCalled();
      });

      it('charges once the entry lands, and removes it when the charge fails (control)', async () => {
        await expect(contestSave()).rejects.not.toMatchObject({ code: 'FORBIDDEN' });
        expect(buzzFetch).toHaveBeenCalled();
        expect(await entries()).toEqual([]);
      });

      it("keeps the entry a concurrent save of the same image inserted when this one's charge fails", async () => {
        race = {
          before: /INSERT INTO "CollectionItem"/,
          run: () =>
            withheld.db.exec(
              `INSERT INTO "CollectionItem" ("collectionId", "addedById", "imageId") VALUES (${COLLECTION_ID}, ${MOD}, ${TARGET})`
            ),
        };
        await expect(contestSave()).rejects.not.toMatchObject({ code: 'FORBIDDEN' });
        expect(buzzFetch).toHaveBeenCalled();
        expect(await entries()).toHaveLength(1);
      });

      it('keeps its own entry when a concurrent save of the image paid the fee as its charge failed', async () => {
        ledger.paidByConcurrentSave = true;
        await expect(contestSave()).resolves.toBe('added');
        expect(await entries()).toHaveLength(1);
      });

      it('keeps its entry and fails when the ledger cannot be read after the charge failed', async () => {
        ledger.readsFailAfterCharge = true;
        await expect(contestSave()).rejects.toThrow('buzz unavailable');
        expect(await entries()).toHaveLength(1);
      });

      it('makes a concurrent save of the image wait out this one, so the entry that save pays for stays', async () => {
        // This save's charge fails and its ledger re-read finds nothing; the other save starts
        // then, and pays, before this one removes its entry.
        ledger.failingCharges = 1;
        let concurrent: Promise<unknown> | undefined;
        ledger.onReadAfterCharge = async () => {
          concurrent = contestSave();
          concurrent.catch(() => undefined);
          await Promise.race([concurrent, new Promise((resolve) => setTimeout(resolve, 500))]);
        };
        await expect(contestSave()).rejects.toThrow('buzz unavailable');
        await expect(concurrent).resolves.toBe('added');
        expect(ledger.paid).toBe(true);
        expect(await entries()).toHaveLength(1);
      });

      it('writes the entry again when its charge settles after the row is gone', async () => {
        ledger.failingCharges = 0;
        ledger.beforeCharge = () => withheld.db.exec(`DELETE FROM "CollectionItem"`);
        await expect(contestSave()).resolves.toBe('added');
        expect(await entries()).toMatchObject([{ imageId: TARGET, status: 'ACCEPTED' }]);
      });

      it('does not write back a paid entry the withheld fence would now leave out', async () => {
        ledger.failingCharges = 0;
        ledger.beforeCharge = async () => {
          await withheld.db.exec(`DELETE FROM "CollectionItem"`);
          await withholdTarget();
        };
        await expect(contestSave()).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(ledger.paid).toBe(true);
        expect(await entries()).toEqual([]);
      });

      it('fails before any write or charge when the entry lock cannot be taken', async () => {
        redisMock.redis.set.mockRejectedValue(new Error('redis unavailable'));
        await expect(contestSave()).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(buzzFetch).not.toHaveBeenCalled();
        expect(await entries()).toEqual([]);
      });

      it('keeps its entry when it no longer holds the lock at rollback', async () => {
        ledger.beforeCharge = async () => lockStore.clear();
        await expect(contestSave()).rejects.toThrow('buzz unavailable');
        expect(await entries()).toHaveLength(1);
      });
    });
  });

  describe('bulkSaveItems', () => {
    const modBulk = (imageIds: number[]) =>
      bulkSaveItems({
        input: { collectionId: COLLECTION_ID, imageIds, userId: MOD, isModerator: true } as never,
        permissions: {
          collectionId: COLLECTION_ID,
          read: true,
          write: true,
          writeReview: false,
          manage: true,
          follow: false,
          isContributor: false,
          isOwner: false,
          isCollaborator: false,
        } as never,
      });

    it('adds and returns only the images that landed', async () => {
      // The visibility check runs after the withheld check and before the write.
      assertVisible.mockImplementationOnce(async () => {
        await withholdTarget();
      });
      await expect(modBulk([CLEAN, TARGET])).resolves.toEqual({ count: 1, imageIds: [CLEAN] });
      expect(await entries()).toEqual([
        { imageId: CLEAN, status: 'ACCEPTED', reviewedById: MOD, tagId: null, reviewed: true },
      ]);
    });

    it('skips an entry another save added first, instead of failing', async () => {
      await withheld.db.exec(
        `INSERT INTO "CollectionItem" ("collectionId", "addedById", "imageId") VALUES (${COLLECTION_ID}, ${MOD}, ${CLEAN})`
      );
      await expect(modBulk([CLEAN, TARGET])).resolves.toEqual({ count: 1, imageIds: [TARGET] });
    });
  });

  describe('updateCollectionItemsStatus', () => {
    beforeEach(async () => {
      await withheld.db.exec(`
        INSERT INTO "CollectionItem" (id, "collectionId", "addedById", status, "imageId")
        VALUES (11, ${COLLECTION_ID}, ${SUBMITTER_ID}, 'REVIEW', ${CLEAN}),
               (12, ${COLLECTION_ID}, ${SUBMITTER_ID}, 'REVIEW', ${TARGET});
      `);
      mockDbWrite.collection.findUnique.mockResolvedValue(collectionRow as never);
      mockDbWrite.collectionItem.findMany.mockResolvedValue([
        { id: 11, addedById: SUBMITTER_ID, status: 'REVIEW', imageId: CLEAN },
        { id: 12, addedById: SUBMITTER_ID, status: 'REVIEW', imageId: TARGET },
      ] as never);
    });
    const accept = (csamReview = false) =>
      updateCollectionItemsStatus({
        input: { collectionId: COLLECTION_ID, collectionItemIds: [11, 12], status: 'ACCEPTED' },
        userId: MOD,
        isModerator: true,
        csamReview,
      } as never);

    it('leaves its entry in review and tells only the accepted submitter', async () => {
      race = { before: /UPDATE "CollectionItem"/, run: withholdTarget };
      await expect(accept()).resolves.toMatchObject({ withheldItemIds: [12] });
      expect(await entries()).toMatchObject([
        { imageId: CLEAN, status: 'ACCEPTED' },
        { imageId: TARGET, status: 'REVIEW' },
      ]);
      expect(createNotification).toHaveBeenCalledTimes(1);
      expect(createNotification.mock.calls[0][0]).toMatchObject({
        details: { imageId: CLEAN },
      });
    });

    it('leaves it in review for the AI review too, when it is withheld after its filter', async () => {
      race = { before: /UPDATE "CollectionItem"/, run: withholdTarget };
      await expect(
        updateCollectionItemsStatus({
          input: { collectionId: COLLECTION_ID, collectionItemIds: [11, 12], status: 'ACCEPTED' },
          userId: MOD,
          isSystem: true,
        } as never)
      ).resolves.toMatchObject({ withheldItemIds: [12] });
      expect((await entries()).map((e) => e.status)).toEqual(['ACCEPTED', 'REVIEW']);
    });

    it('does not name the withheld entry to an owner who is not a moderator', async () => {
      race = { before: /UPDATE "CollectionItem"/, run: withholdTarget };
      await expect(
        updateCollectionItemsStatus({
          input: { collectionId: COLLECTION_ID, collectionItemIds: [11, 12], status: 'ACCEPTED' },
          userId: OWNER_ID,
          isModerator: false,
        } as never)
      ).resolves.toMatchObject({ withheldItemIds: [] });
      expect((await entries()).map((e) => e.status)).toEqual(['ACCEPTED', 'REVIEW']);
    });

    it('accepts it for a moderator with the grant', async () => {
      race = { before: /UPDATE "CollectionItem"/, run: withholdTarget };
      await expect(accept(true)).resolves.toMatchObject({ withheldItemIds: [] });
      expect((await entries()).map((e) => e.status)).toEqual(['ACCEPTED', 'ACCEPTED']);
    });
  });

  describe('upsertCollection with a first image', () => {
    const modCreate = () =>
      upsertCollection({
        input: {
          name: 'Mine',
          type: 'Image',
          read: 'Public',
          imageId: TARGET,
          userId: MOD,
          isModerator: true,
          ownerView: true,
        },
      } as never);

    it('refuses, rolling the create back', async () => {
      mockDbWrite.collection.create.mockImplementation((async () => {
        await withholdTarget();
        return { id: 77, userId: MOD };
      }) as never);
      await expect(modCreate()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('creates it when nothing is withheld (control)', async () => {
      mockDbWrite.collection.create.mockResolvedValue({ id: 77, userId: MOD } as never);
      const error = await modCreate().then(
        () => null,
        (e: unknown) => e
      );
      expect(error).not.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockDbWrite.collection.create).toHaveBeenCalledTimes(1);
    });
  });
});
