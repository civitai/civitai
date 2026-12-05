import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { PrismaClient } from '@prisma/client';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { IMAGE_WRITE_TABLES_SQL, withholdImageSql } from '~/__tests__/pglite-image-writes';

/**
 * A moderator's ACCEPTED collection entry makes an image visible, so both collection writers
 * re-check withheld inside the INSERT: an image withheld after the caller's check stays out.
 * Here the image is withheld before the write runs, which is the same state the write sees.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ pg: null as unknown as PGlite }));

vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.pg);
  return { kyselyRead: db, kyselyWrite: db };
});

const COLLECTION = 10;
const MOD = 5;
const CLEAN = 1;
const WITHHELD = 2;

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  harness = await startPglitePrisma(`
    ${IMAGE_WRITE_TABLES_SQL}
    CREATE TYPE "CollectionItemStatus" AS ENUM ('ACCEPTED', 'REVIEW', 'REJECTED');
    CREATE TABLE "TagsOnCollection" (
      "collectionId" int NOT NULL, "tagId" int NOT NULL, "filterableOnly" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "CollectionItem" (
      id serial PRIMARY KEY, "collectionId" int NOT NULL, "addedById" int NOT NULL,
      status "CollectionItemStatus" NOT NULL, "imageId" int, "tagId" int,
      "reviewedAt" timestamp, "reviewedById" int
    );
    CREATE UNIQUE INDEX ON "CollectionItem" ("collectionId", "imageId") WHERE "imageId" IS NOT NULL;
  `);
  holder.pg = harness.pg;
}, 60_000);

afterAll(async () => {
  await harness?.stop();
});

beforeEach(async () => {
  await harness.pg.exec(`
    DELETE FROM "CollectionItem";
    DELETE FROM "Image";
    INSERT INTO "Image" (id, url) VALUES (${CLEAN}, 'key-clean'), (${WITHHELD}, 'key-withheld');
    ${withholdImageSql(WITHHELD)}
  `);
});

const { insertAcceptedImageItemsNotWithheld, upsertCollectionItemsQuery } = await import(
  '~/server/services/collection.service'
);

const entries = async () =>
  (
    await harness.pg.query<{ imageId: number; status: string }>(
      `SELECT "imageId", status::text FROM "CollectionItem" ORDER BY "imageId"`
    )
  ).rows;

describe('bulkSaveItems, a moderator adding ACCEPTED images', () => {
  const insert = (csamReview: boolean) =>
    insertAcceptedImageItemsNotWithheld({
      collectionId: COLLECTION,
      userId: MOD,
      imageIds: [CLEAN, WITHHELD],
      csamReview,
    });

  it('adds the clean image and leaves out the withheld one', async () => {
    expect(await insert(false)).toEqual([CLEAN]);
    expect(await entries()).toEqual([{ imageId: CLEAN, status: 'ACCEPTED' }]);
  });

  it('adds both for a moderator with the grant', async () => {
    expect((await insert(true)).sort()).toEqual([CLEAN, WITHHELD]);
    expect(await entries()).toHaveLength(2);
  });
});

describe('saveItemInCollections, a moderator saving an image', () => {
  const upsert = (status: 'ACCEPTED' | 'REVIEW', csamReview: boolean) =>
    upsertCollectionItemsQuery(
      {
        itemKey: 'imageId',
        data: [CLEAN, WITHHELD].map((imageId) => ({
          collectionId: COLLECTION,
          addedById: MOD,
          status,
          imageId,
          tagId: null,
        })),
        managedCollectionIds: [],
        withheld: { csamReview },
      },
      harness.prisma as unknown as PrismaClient as never
    );

  it('leaves out an ACCEPTED entry for the withheld image', async () => {
    expect(await upsert('ACCEPTED', false)).toEqual([{ collectionId: COLLECTION }]);
    expect(await entries()).toEqual([{ imageId: CLEAN, status: 'ACCEPTED' }]);
  });

  it('writes it for a moderator with the grant', async () => {
    expect(await upsert('ACCEPTED', true)).toEqual([]);
    expect(await entries()).toHaveLength(2);
  });

  it('does not count an entry already in the collection as left out', async () => {
    await harness.pg.exec(
      `INSERT INTO "CollectionItem" ("collectionId", "addedById", status, "imageId") VALUES (${COLLECTION}, ${MOD}, 'ACCEPTED', ${WITHHELD})`
    );
    expect(await upsert('ACCEPTED', false)).toEqual([]);
    expect(await entries()).toHaveLength(2);
  });

  it('writes a REVIEW entry, which shows nothing', async () => {
    expect(await upsert('REVIEW', false)).toEqual([]);
    expect(await entries()).toHaveLength(2);
  });
});
