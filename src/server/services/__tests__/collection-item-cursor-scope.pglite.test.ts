import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollectionItemSort } from '~/server/common/enums';
import type * as ImageService from '~/server/services/image.service';
import { CollectionType } from '~/shared/utils/prisma/enums';

/**
 * The page cursor of `collection.getAllCollectionItems` names an item; the page continues after
 * that item's position. Select mode reads the same procedure in the collection page's sort. The
 * item query runs against PGlite; the collection's permission row and the image hydration are
 * stubbed. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { mockGetAllImages } = vi.hoisted(() => ({ mockGetAllImages: vi.fn() }));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getAllImages: mockGetAllImages,
}));

const { dbMock } = await import('~/__tests__/mocks/db.mock');
const { collectionItemSortSql, getCollectionItemsByCollectionId } = await import(
  '~/server/services/collection.service'
);

const COLLECTION_ID = 7;
const OTHER_COLLECTION_ID = 8;
const OWNER = 9;
const SUBMITTER = { id: 77, isModerator: false };
const OTHER_SUBMITTER = 500;

// Items are listed newest first. Image id = item id + 100.
// 1 (oldest) and 3 are the submitter's; 2, between them, is someone else's; 4 is in another
// collection, also between them.
const ITEMS = [
  { id: 1, collectionId: COLLECTION_ID, addedById: SUBMITTER.id, at: '2026-01-01' },
  { id: 2, collectionId: COLLECTION_ID, addedById: OTHER_SUBMITTER, at: '2026-01-02' },
  { id: 4, collectionId: OTHER_COLLECTION_ID, addedById: OTHER_SUBMITTER, at: '2026-01-02' },
  { id: 3, collectionId: COLLECTION_ID, addedById: SUBMITTER.id, at: '2026-01-03' },
];

let pg: PGlite;
let collectionRead = 'Private';
let collection = { id: COLLECTION_ID, type: 'Image', mode: null as string | null };

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "Image" (id int PRIMARY KEY, ingestion text NOT NULL);
    CREATE TABLE "CollectionItem" (
      id int PRIMARY KEY,
      "collectionId" int NOT NULL,
      "addedById" int,
      "imageId" int,
      "modelId" int,
      "postId" int,
      "articleId" int,
      "tagId" int,
      "reviewedById" int,
      status text NOT NULL,
      "createdAt" timestamp
    );
  `);
  for (const item of ITEMS) {
    await pg.query(`INSERT INTO "Image" VALUES ($1, 'Scanned')`, [item.id + 100]);
    await pg.query(
      `INSERT INTO "CollectionItem" (id, "collectionId", "addedById", "imageId", status, "createdAt")
       VALUES ($1, $2, $3, $4, 'ACCEPTED', $5)`,
      [item.id, item.collectionId, item.addedById, item.id + 100, item.at]
    );
  }
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  collectionRead = 'Private';
  collection = { id: COLLECTION_ID, type: 'Image', mode: null };
  const route = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = Prisma.sql(strings, ...(values as never[]));
    if (sql.text.includes('FROM "CollectionItem" ci'))
      return (await pg.query(sql.text, sql.values as unknown[])).rows;
    if (sql.text.includes('FROM "Collection" c'))
      return [
        {
          id: collection.id,
          read: collectionRead,
          write: 'Public',
          userId: OWNER,
          type: collection.type,
          mode: collection.mode,
          collaborationDisabledAt: null,
          contributorPermissions: null,
          hasAcceptedSeat: false,
        },
      ];
    return [];
  }) as never;
  vi.mocked(dbMock.dbRead.$queryRaw).mockImplementation(route);
  vi.mocked(dbMock.dbWrite.$queryRaw).mockImplementation(route);
  for (const db of [dbMock.dbRead, dbMock.dbWrite])
    vi.mocked(db.collection.findUniqueOrThrow).mockImplementation(
      async () => ({ ...collection, userId: OWNER } as never)
    );
  mockGetAllImages.mockImplementation(async ({ ids }: { ids: number[] }) => ({
    items: ids.map((id) => ({ id })),
  }));
});

const itemIdsAfter = async (cursor: number, user: object = SUBMITTER, sort?: string) =>
  (
    await getCollectionItemsByCollectionId({
      input: {
        collectionId: COLLECTION_ID,
        limit: 10,
        browsingLevel: 3,
        cursor: String(cursor),
        sort,
      },
      user: user as never,
      requireRead: true,
    } as never)
  ).items.map((item) => (item as unknown as { data: { id: number } }).data.id - 100);

describe('the page cursor', () => {
  it("continues after one of the viewer's own items (control)", async () => {
    expect(await itemIdsAfter(3)).toEqual([1]);
  });

  it("answers a submitter's cursor naming someone else's item as one naming no item", async () => {
    // A Private collection the viewer may only submit to: they list their own items.
    expect(await itemIdsAfter(2)).toEqual(await itemIdsAfter(999));
  });

  it("answers a submitter's sorted cursor naming someone else's item as one naming no item", async () => {
    expect(await itemIdsAfter(2, SUBMITTER, 'Recently Added')).toEqual(
      await itemIdsAfter(999, SUBMITTER, 'Recently Added')
    );
  });

  it("answers a cursor naming another collection's item as one naming no item", async () => {
    collectionRead = 'Public';
    expect(await itemIdsAfter(4)).toEqual(await itemIdsAfter(999));
  });

  it("continues after someone else's item for a viewer who may read the collection (control)", async () => {
    collectionRead = 'Public';
    expect(await itemIdsAfter(2)).toEqual([1]);
  });
});

describe('select mode', () => {
  const OWNER_USER = { id: OWNER, isModerator: false };
  const ALL_STATUSES = ['ACCEPTED', 'REVIEW', 'REJECTED'];
  const IMAGES = 17;
  const OTHER = 18;
  const MODELS = 20;
  const POSTS = 21;
  const ARTICLES = 22;
  const MAX_PAGES = 10;

  // In added order (item id); image ids chosen so added order, image id order and status all
  // disagree.
  const IMAGE_ITEMS = [
    { id: 101, imageId: 230, status: 'ACCEPTED' },
    { id: 102, imageId: 210, status: 'REVIEW' },
    { id: 103, imageId: 250, status: 'REJECTED' },
    { id: 104, imageId: 220, status: 'ACCEPTED' },
    { id: 105, imageId: 240, status: 'ACCEPTED' },
  ];

  beforeAll(async () => {
    await pg.exec(`
      CREATE TABLE "ModelMetric" ("modelId" int PRIMARY KEY, "lastVersionAt" timestamp(3));
      CREATE TABLE "Post" (id int PRIMARY KEY, "publishedAt" timestamp(3), "collectionId" int);
      CREATE TABLE "Article" (id int PRIMARY KEY, "publishedAt" timestamp(3));
    `);
    const addItem = (
      id: number,
      collectionId: number,
      column: string,
      entityId: number,
      status = 'ACCEPTED'
    ) =>
      pg.query(
        `INSERT INTO "CollectionItem" (id, "collectionId", "${column}", status, "createdAt")
         VALUES ($1, $2, $3, $4, '2026-01-01'::timestamp + $1::int * interval '1 day')`,
        [id, collectionId, entityId, status]
      );
    for (const item of IMAGE_ITEMS) {
      await pg.query(`INSERT INTO "Image" VALUES ($1, 'Scanned')`, [item.imageId]);
      await addItem(item.id, IMAGES, 'imageId', item.imageId, item.status);
    }
    await pg.query(`INSERT INTO "Image" VALUES (260, 'Scanned')`);
    await addItem(106, OTHER, 'imageId', 260);

    // Models 1 and 4 tie on lastVersionAt; model 2 has none.
    const models = [
      [1, '2026-03-01'],
      [2, null],
      [3, '2026-05-01'],
      [4, '2026-03-01'],
    ] as const;
    for (const [modelId, at] of models) {
      await pg.query(`INSERT INTO "ModelMetric" VALUES ($1, $2)`, [modelId, at]);
      await addItem(120 + modelId, MODELS, 'modelId', modelId);
    }

    // Posts 1 and 4 tie on publishedAt; post 2 is unpublished.
    const posts = [
      [1, '2026-02-01'],
      [2, null],
      [3, '2026-01-01'],
      [4, '2026-02-01'],
    ] as const;
    for (const [postId, at] of posts) {
      await pg.query(`INSERT INTO "Post" VALUES ($1, $2, NULL)`, [postId, at]);
      await addItem(130 + postId, POSTS, 'postId', postId);
    }

    const articles = [
      [1, '2026-02-01'],
      [2, '2026-03-01'],
      [3, '2026-01-01'],
    ] as const;
    for (const [articleId, at] of articles) {
      await pg.query(`INSERT INTO "Article" VALUES ($1, $2)`, [articleId, at]);
      await addItem(140 + articleId, ARTICLES, 'articleId', articleId);
    }
  });

  beforeEach(() => {
    collection = { id: IMAGES, type: 'Image', mode: null };
  });

  type Page = Awaited<ReturnType<typeof getCollectionItemsByCollectionId>>;
  const readPage = (input: Record<string, unknown>): Promise<Page> =>
    getCollectionItemsByCollectionId({
      input: { collectionId: collection.id, limit: 2, browsingLevel: 3, ...input },
      user: OWNER_USER as never,
      requireRead: true,
    } as never);

  const imageIds = (page: Page) => page.items.map((item) => (item.data as { id: number }).id);

  const readAllImageIds = async (input: Record<string, unknown>) => {
    const ids: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await readPage({ ...input, cursor });
      ids.push(...imageIds(page));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < MAX_PAGES);
    expect(pages).toBeLessThan(MAX_PAGES);
    return ids;
  };

  it.each([
    [CollectionItemSort.RecentlyAdded, [240, 220, 250, 210, 230]],
    [CollectionItemSort.Newest, [250, 240, 230, 220, 210]],
    [CollectionItemSort.Oldest, [210, 220, 230, 240, 250]],
  ])('pages an image collection by %s in the page order', async (sort, expected) => {
    expect(await readAllImageIds({ sort, statuses: ALL_STATUSES })).toEqual(expected);
  });

  it('gives a contest a stable order when a sort is named', async () => {
    collection = { id: IMAGES, type: 'Image', mode: 'Contest' };
    const input = { sort: CollectionItemSort.Newest, statuses: ALL_STATUSES };
    const first = await readAllImageIds(input);
    expect(first).toEqual([250, 240, 230, 220, 210]);
    expect(await readAllImageIds(input)).toEqual(first);
  });

  it("answers a sorted cursor naming another collection's item as one naming no item", async () => {
    const input = { sort: CollectionItemSort.Newest, statuses: ALL_STATUSES };
    expect(imageIds(await readPage({ ...input, cursor: '106' }))).toEqual(
      imageIds(await readPage({ ...input, cursor: '999' }))
    );
    // Control: an item of this collection continues after its position.
    expect(imageIds(await readPage({ ...input, cursor: '105' }))).toEqual([230, 220]);
  });

  it('marks pending and rejected items when they are asked for', async () => {
    const page = await readPage({
      sort: CollectionItemSort.RecentlyAdded,
      statuses: ALL_STATUSES,
      limit: 10,
    });
    expect(page.items.map((item) => [(item.data as { id: number }).id, item.status])).toEqual([
      [240, 'ACCEPTED'],
      [220, 'ACCEPTED'],
      [250, 'REJECTED'],
      [210, 'REVIEW'],
      [230, 'ACCEPTED'],
    ]);
  });

  it('carries no status on an accepted-only read', async () => {
    const page = await readPage({ limit: 10 });
    expect(page.items).toHaveLength(3);
    for (const item of page.items) expect(item.status).toBeUndefined();
  });

  // Model, post and article hydration reads tables this harness does not have, so these read
  // the order straight off the sort's SQL.
  type Row = {
    id: number;
    modelId: number | null;
    postId: number | null;
    articleId: number | null;
  };
  const readAllRows = async (
    collectionId: number,
    type: CollectionType,
    sort: CollectionItemSort
  ) => {
    const rows: Row[] = [];
    let cursorId: number | undefined;
    for (let pages = 1; pages < MAX_PAGES; pages++) {
      const { join, orderBy, cursorCondition } = collectionItemSortSql({
        type,
        sort,
        cursorId,
        cursorScope: Prisma.sql`AND ci."collectionId" = ${collectionId}`,
      });
      const sql = Prisma.sql`
        SELECT ci.id, ci."modelId", ci."postId", ci."articleId"
        FROM "CollectionItem" ci ${join}
        WHERE ci."collectionId" = ${collectionId} ${cursorCondition}
        ORDER BY ${orderBy}
        LIMIT 2`;
      const page = (await pg.query<Row>(sql.text, sql.values as unknown[])).rows;
      rows.push(...page);
      if (page.length < 2) return rows;
      cursorId = page[page.length - 1].id;
    }
    throw new Error(`still paging after ${MAX_PAGES} pages`);
  };

  it.each([
    [MODELS, CollectionType.Model, 'modelId', CollectionItemSort.Newest, [3, 4, 1, 2]],
    [MODELS, CollectionType.Model, 'modelId', CollectionItemSort.Oldest, [1, 4, 3, 2]],
    [MODELS, CollectionType.Model, 'modelId', CollectionItemSort.RecentlyAdded, [4, 3, 2, 1]],
    [POSTS, CollectionType.Post, 'postId', CollectionItemSort.Newest, [2, 4, 1, 3]],
    [POSTS, CollectionType.Post, 'postId', CollectionItemSort.Oldest, [3, 1, 4, 2]],
    [ARTICLES, CollectionType.Article, 'articleId', CollectionItemSort.Newest, [2, 1, 3]],
  ] as const)(
    'pages collection %i (%s) by %s#%s in the page order',
    async (id, type, column, sort, expected) => {
      const rows = await readAllRows(id, type, sort);
      expect(rows.map((row) => row[column])).toEqual(expected);
    }
  );
});
