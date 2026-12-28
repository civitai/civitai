import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { BLOCKED_BROWSING_TAG_IDS } from '~/shared/constants/browsing-settings-addons';

/** The /3d-models chip row lists only tags a stranger could browse to, over real rows. Ids are invented. */

const { getModel3DTags } = await import('~/server/services/model3d.service');

const OWNER = 7;
const BANNED = 8;
const BLOCKED = BLOCKED_BROWSING_TAG_IDS[0];
const [SHARED, HIDDEN_ONLY, PUBLIC_ONLY] = [1001, 1002, 1003];

// [id, owner, status, deleted, unlisted, tosViolation, availability, tagIds]
const MODELS: [number, number, string, boolean, boolean, boolean, string, number[]][] = [
  [1, OWNER, 'Published', false, false, false, 'Public', [SHARED, PUBLIC_ONLY, BLOCKED]],
  [2, OWNER, 'Published', false, false, false, 'Public', [SHARED]],
  [3, OWNER, 'Draft', false, false, false, 'Public', [SHARED, HIDDEN_ONLY]],
  [4, OWNER, 'Published', true, false, false, 'Public', [SHARED, HIDDEN_ONLY]],
  [5, OWNER, 'Published', false, true, false, 'Public', [SHARED, HIDDEN_ONLY]],
  [6, OWNER, 'Published', false, false, true, 'Public', [SHARED, HIDDEN_ONLY]],
  [7, OWNER, 'Published', false, false, false, 'Private', [SHARED, HIDDEN_ONLY]],
  [8, BANNED, 'Published', false, false, false, 'Public', [SHARED, HIDDEN_ONLY]],
];

let db: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  db = await startPglitePrisma(`
    CREATE TYPE "Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'Deleted');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "User" (id INTEGER PRIMARY KEY, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3));
    CREATE TABLE "Model3D" (
      id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL REFERENCES "User"(id),
      status "Model3DStatus" NOT NULL, "deletedAt" TIMESTAMP(3), unlisted BOOLEAN NOT NULL,
      "tosViolation" BOOLEAN NOT NULL, availability "Availability" NOT NULL
    );
    CREATE TABLE "Tag" (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE "TagsOnModel3D" (
      "model3dId" INTEGER NOT NULL REFERENCES "Model3D"(id), "tagId" INTEGER NOT NULL REFERENCES "Tag"(id),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), PRIMARY KEY ("model3dId", "tagId")
    );
    INSERT INTO "User" (id, "bannedAt", "deletedAt") VALUES (${OWNER}, NULL, NULL), (${BANNED}, now(), NULL);
    INSERT INTO "Tag" (id, name) VALUES
      (${BLOCKED}, 'blocked'), (${SHARED}, 'shared'), (${HIDDEN_ONLY}, 'hidden only'), (${PUBLIC_ONLY}, 'public only');
  `);
  for (const [id, owner, status, deleted, unlisted, tos, availability, tagIds] of MODELS) {
    await db.pg.query(
      `INSERT INTO "Model3D" VALUES ($1, $2, $3, ${deleted ? 'now()' : 'NULL'}, $4, $5, $6)`,
      [id, owner, status, unlisted, tos, availability]
    );
    for (const tagId of tagIds)
      await db.pg.query(`INSERT INTO "TagsOnModel3D" ("model3dId", "tagId") VALUES ($1, $2)`, [
        id,
        tagId,
      ]);
  }
});
afterAll(() => db.stop());

beforeEach(() => {
  dbMock.dbRead.tagsOnModel3D.groupBy.mockImplementation(((args: never) =>
    db.prisma.tagsOnModel3D.groupBy(args)) as never);
  dbMock.dbRead.tag.findMany.mockImplementation(((args: never) =>
    db.prisma.tag.findMany(args)) as never);
});

describe('getModel3DTags', () => {
  it('counts only published, listed models and never lists a blocked browsing tag', async () => {
    const { items } = await getModel3DTags({ limit: 50 });
    expect(items).toEqual([
      { id: SHARED, name: 'shared', count: 2 },
      { id: PUBLIC_ONLY, name: 'public only', count: 1 },
    ]);
  });
});
