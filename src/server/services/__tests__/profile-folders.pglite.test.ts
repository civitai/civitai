import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';

/**
 * Profile folders against real tables: the migration as written, the showcase order, and the
 * collected count's folder exclusion. Ids are invented. The folder row lock is not exercised: this
 * harness runs each statement on its own, so two writes cannot contend for it here.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let pg: PGlite;
vi.mock('~/server/db/kyselyDb', () => ({ kyselyWrite: pgliteKysely(() => pg) }));

const { setFolderShowcase } = await import('~/server/services/profile-folder-showcase.service');
const { collectionItemCountSql } = await import('~/server/metrics/collection-item-counts');

const MIGRATION = readFileSync(
  path.resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20271124120000_profile_folders/migration.sql'
  ),
  'utf8'
);

const OWNER = 5;
const STRANGER = 6;
const FOLDER = 10;
const COLLECTION = 11;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "CollectionMode" AS ENUM ('Contest', 'Bookmark');
    CREATE TABLE "Collection" (id int PRIMARY KEY, "userId" int NOT NULL, mode "CollectionMode");
    CREATE TABLE "CollectionItem" (
      id int PRIMARY KEY,
      "collectionId" int NOT NULL,
      "addedById" int,
      "modelId" int,
      "imageId" int,
      "articleId" int,
      "postId" int,
      status text NOT NULL DEFAULT 'ACCEPTED'
    );
    CREATE TABLE "UserProfile" ("userId" int PRIMARY KEY);
  `);
  // The file's two parts as the applier runs them: part 1, then the CONCURRENTLY index on its own.
  const [part1, part2] = MIGRATION.split(/^-- Part 2.*$/m);
  await pg.exec(part1);
  await pg.exec(part2);
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await pg.exec(`DELETE FROM "CollectionItem"; DELETE FROM "Collection";`);
  await pg.query(`INSERT INTO "Collection" VALUES ($1, $2, 'Folder'), ($3, $2, NULL)`, [
    FOLDER,
    OWNER,
    COLLECTION,
  ]);
  for (let id = 1; id <= 10; id++)
    await pg.query(
      `INSERT INTO "CollectionItem" (id, "collectionId", "addedById", "modelId") VALUES ($1, $2, $3, $1)`,
      [id, FOLDER, OWNER]
    );
});

const showcasedCount = async () =>
  Number(
    (
      await pg.query<{ n: number }>(
        `SELECT count(*) AS n FROM "CollectionItem" WHERE "collectionId" = $1 AND "showcasedAt" IS NOT NULL`,
        [FOLDER]
      )
    ).rows[0].n
  );

describe('the migration', () => {
  it('adds the columns, the enum value and a valid partial index', async () => {
    const index = await pg.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'CollectionItem_showcase_idx'`
    );
    expect(index.rows[0]?.indexdef).toContain('WHERE ("showcasedAt" IS NOT NULL)');
    const folders = await pg.query(`SELECT 1 FROM "Collection" WHERE mode = 'Folder'`);
    expect(folders.rows).toHaveLength(1);
  });
});

// Fails on a tie: the order lives only in distinct timestamps.
const showcaseOrder = async () => {
  const { rows } = await pg.query<{ id: number; at: Date }>(
    `SELECT id, "showcasedAt" AS at FROM "CollectionItem"
     WHERE "collectionId" = $1 AND "showcasedAt" IS NOT NULL ORDER BY "showcasedAt" ASC`,
    [FOLDER]
  );
  for (let i = 1; i < rows.length; i++)
    expect(new Date(rows[i].at).getTime()).toBeGreaterThan(new Date(rows[i - 1].at).getTime());
  return rows.map(({ id }) => id);
};

describe('setFolderShowcase', () => {
  it('saves the card in the order given, the first item as its cover', async () => {
    await setFolderShowcase({ userId: OWNER, folderId: FOLDER, collectionItemIds: [7, 2, 5] });
    expect(await showcaseOrder()).toEqual([7, 2, 5]);
  });

  it('reorders and replaces an earlier showcase whole', async () => {
    await setFolderShowcase({ userId: OWNER, folderId: FOLDER, collectionItemIds: [1, 2, 3] });
    await setFolderShowcase({ userId: OWNER, folderId: FOLDER, collectionItemIds: [3, 9, 1] });
    expect(await showcaseOrder()).toEqual([3, 9, 1]);
    await setFolderShowcase({ userId: OWNER, folderId: FOLDER, collectionItemIds: [] });
    expect(await showcasedCount()).toBe(0);
  });

  it("refuses someone else's folder, a collection that is not a folder, or another folder's item", async () => {
    await expect(
      setFolderShowcase({ userId: STRANGER, folderId: FOLDER, collectionItemIds: [1] })
    ).rejects.toThrow(/not found/i);
    await pg.query(
      `INSERT INTO "CollectionItem" (id, "collectionId", "addedById", "modelId") VALUES (99, $1, $2, 99)`,
      [COLLECTION, OWNER]
    );
    await pg.query(
      `INSERT INTO "CollectionItem" (id, "collectionId", "addedById", "modelId", status)
       VALUES (98, $1, $2, 98, 'REJECTED')`,
      [FOLDER, OWNER]
    );
    await expect(
      setFolderShowcase({ userId: OWNER, folderId: FOLDER, collectionItemIds: [98] })
    ).rejects.toThrow(/not found/i);
    await expect(
      setFolderShowcase({ userId: OWNER, folderId: COLLECTION, collectionItemIds: [99] })
    ).rejects.toThrow(/not found/i);
    await setFolderShowcase({ userId: OWNER, folderId: FOLDER, collectionItemIds: [1] });
    await expect(
      setFolderShowcase({ userId: OWNER, folderId: FOLDER, collectionItemIds: [2, 99] })
    ).rejects.toThrow(/not found/i);
    expect(await showcaseOrder()).toEqual([1]);
  });
});

it('a folder card holds up to 8 items', async () => {
  const { setFolderShowcaseInput } = await import('~/server/schema/profile-folders.schema');
  const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  expect(
    setFolderShowcaseInput.safeParse({ folderId: FOLDER, collectionItemIds: ids(8) }).success
  ).toBe(true);
  expect(
    setFolderShowcaseInput.safeParse({ folderId: FOLDER, collectionItemIds: ids(9) }).success
  ).toBe(false);
});

describe('collected count', () => {
  it('does not count an owner filing their own model in a folder', async () => {
    // Model 1 sits in the owner's folder (from beforeEach) and in a stranger's normal collection.
    await pg.query(`INSERT INTO "Collection" VALUES (12, $1, NULL)`, [STRANGER]);
    await pg.query(
      `INSERT INTO "CollectionItem" (id, "collectionId", "addedById", "modelId") VALUES (50, 12, $1, 1)`,
      [STRANGER]
    );
    const rows = (
      await pg.query<{ id: number; n: number }>(collectionItemCountSql('Model'), [[1], []])
    ).rows;
    expect(rows).toEqual([{ id: 1, n: 1 }]);
  });
});
