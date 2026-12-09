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
  '../../../../packages/civitai-db-schema/prisma/migrations/20280113120000_challenge_entry_fee/migration.sql'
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
    CREATE ROLE no_grants;
  `);
});

beforeEach(async () => {
  await db.pg.exec(`
    RESET ROLE;
    DELETE FROM "ChallengeEntryFee";
    DELETE FROM "CollectionItem";
    DELETE FROM "Challenge";
    INSERT INTO "Challenge" (id) VALUES (7), (8);
    INSERT INTO "CollectionItem" ("collectionId", "imageId") VALUES (70, 1), (70, 2), (80, 1);
    INSERT INTO "ChallengeEntryFee" ("challengeId", "imageId", "collectionId", "userId")
      VALUES (7, 1, 70, 42), (8, 1, 80, 42);
  `);
});

afterEach(async () => {
  await db.pg.exec(`RESET ROLE`);
});

const removedAt = async (imageId: number, collectionId = 70) =>
  (
    await db.pg.query<{ entryRemovedAt: Date | null }>(
      `SELECT "entryRemovedAt" FROM "ChallengeEntryFee" WHERE "imageId" = $1 AND "collectionId" = $2`,
      [imageId, collectionId]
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
    await db.pg.exec(`DELETE FROM "CollectionItem" WHERE "collectionId" = 70 AND "imageId" = 1`);
    await db.pg.exec(`RESET ROLE`);
    expect(await removedAt(1)).toBeInstanceOf(Date);
    expect(await removedAt(1, 80)).toBeNull();
  });
});

describe('ChallengeEntryFee removal trigger function', () => {
  it('runs as its owner with a pinned search_path, and no other role may call it', async () => {
    const { rows } = await db.pg.query<{
      prosecdef: boolean;
      proconfig: string[] | null;
      canExecute: boolean;
    }>(`
      SELECT p.prosecdef, p.proconfig,
        has_function_privilege('no_grants', p.oid, 'EXECUTE') AS "canExecute"
      FROM pg_proc p WHERE p.oid = 'public.challenge_entry_fee_mark_removed()'::regprocedure
    `);
    expect(rows[0]).toEqual({
      prosecdef: true,
      proconfig: ['search_path=public, pg_temp'],
      canExecute: false,
    });
  });
});
