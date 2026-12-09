import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Booting PGlite (WASM Postgres) can exceed the default hook timeout on a contended runner.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * The CollectionItem removal trigger from the committed migration, run unmodified on an in-process
 * Postgres. The trigger fires on every DELETE statement on CollectionItem, so a role that may
 * delete collection items but holds no rights on ChallengeEntryFee must still be able to delete.
 */

const MIGRATION = path.resolve(
  __dirname,
  '../../../../packages/civitai-db-schema/prisma/migrations/20280112120000_challenge_entry_fee/migration.sql'
);

const db = { pg: null as unknown as PGlite };

beforeAll(async () => {
  db.pg = await PGlite.create();
  await db.pg.exec(`
    CREATE TABLE "Challenge" (id int PRIMARY KEY, "prizePool" int NOT NULL DEFAULT 0);
    CREATE TABLE "CollectionItem" (id serial PRIMARY KEY, "collectionId" int, "imageId" int);
  `);
  await db.pg.exec(readFileSync(MIGRATION, 'utf8'));
  await db.pg.exec(`
    CREATE ROLE collection_item_deleter;
    GRANT SELECT, DELETE ON "CollectionItem" TO collection_item_deleter;
  `);
});

beforeEach(async () => {
  await db.pg.exec(`
    RESET ROLE;
    DELETE FROM "ChallengeEntryFee";
    DELETE FROM "CollectionItem";
    DELETE FROM "Challenge";
    INSERT INTO "Challenge" (id) VALUES (7);
    INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES (70, 1), (70, 2);
    INSERT INTO "ChallengeEntryFee" ("challengeId", "imageId", "collectionId", "userId")
      VALUES (7, 1, 70, 42);
  `);
});

afterEach(async () => {
  await db.pg.exec(`RESET ROLE`);
});

const removedAt = async (imageId: number) =>
  (
    await db.pg.query<{ entryRemovedAt: Date | null }>(
      `SELECT "entryRemovedAt" FROM "ChallengeEntryFee" WHERE "imageId" = $1`,
      [imageId]
    )
  ).rows[0]?.entryRemovedAt ?? null;

describe('ChallengeEntryFee removal trigger, deleting as a role with no rights on ChallengeEntryFee', () => {
  it('lets a delete that matches no rows succeed', async () => {
    await db.pg.exec(`SET ROLE collection_item_deleter`);
    await expect(db.pg.exec(`DELETE FROM "CollectionItem" WHERE false`)).resolves.toBeDefined();
  });

  it('lets a delete of an unpaid entry succeed and leaves the paid record alone', async () => {
    await db.pg.exec(`SET ROLE collection_item_deleter`);
    await db.pg.exec(`DELETE FROM "CollectionItem" WHERE "imageId" = 2`);
    await db.pg.exec(`RESET ROLE`);
    expect(await removedAt(1)).toBeNull();
  });

  it('still stamps entryRemovedAt when that role deletes a paid entry', async () => {
    await db.pg.exec(`SET ROLE collection_item_deleter`);
    await db.pg.exec(`DELETE FROM "CollectionItem" WHERE "imageId" = 1`);
    await db.pg.exec(`RESET ROLE`);
    expect(await removedAt(1)).toBeInstanceOf(Date);
  });
});
