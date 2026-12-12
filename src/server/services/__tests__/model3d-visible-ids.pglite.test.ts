import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HotReads5 from '@civitai/db-queries/hot-reads-5';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * The 3D model id an image payload carries is kept only where `canServeModel3DById` would answer
 * the viewer, over real rows. Ids are invented.
 */

const h = vi.hoisted(() => ({ getPostModel3d: vi.fn() }));
vi.mock('@civitai/db-queries/hot-reads-5', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads5>()),
  getPostModel3d: h.getPostModel3d,
}));

const { canServeModel3DById, getVisibleModel3DIdForPost, getVisibleModel3DIds } = await import(
  '~/server/services/model3d.service'
);

const OWNER = 7;
const BANNED = 8;
const GONE = 9;
const STRANGER = 99;

// [id, label, owner, status, deleted, nsfwLevel, tosViolation, poi, availability]
const ROWS: [number, string, number, string, boolean, number, boolean, boolean, string][] = [
  [1, 'published', OWNER, 'Published', false, 1, false, false, 'Public'],
  [2, 'draft', OWNER, 'Draft', false, 1, false, false, 'Public'],
  [3, 'deleted', OWNER, 'Published', true, 1, false, false, 'Public'],
  [4, 'Blocked level', OWNER, 'Published', false, 32, false, false, 'Public'],
  [5, 'ToS violation', OWNER, 'Published', false, 1, true, false, 'Public'],
  [6, 'Private', OWNER, 'Published', false, 1, false, false, 'Private'],
  [7, 'POI', OWNER, 'Published', false, 1, false, true, 'Public'],
  [8, 'banned owner', BANNED, 'Published', false, 1, false, false, 'Public'],
  [9, 'deleted owner', GONE, 'Published', false, 1, false, false, 'Public'],
];
const ALL = ROWS.map(([id]) => id);

let db: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  db = await startPglitePrisma(`
    CREATE TYPE "Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'Deleted');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "User" (id INTEGER PRIMARY KEY, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3));
    CREATE TABLE "Model3D" (
      id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL REFERENCES "User"(id),
      status "Model3DStatus" NOT NULL, "deletedAt" TIMESTAMP(3), "nsfwLevel" INTEGER NOT NULL,
      "tosViolation" BOOLEAN NOT NULL, poi BOOLEAN NOT NULL, availability "Availability" NOT NULL
    );
    INSERT INTO "User" (id, "bannedAt", "deletedAt") VALUES
      (${OWNER}, NULL, NULL), (${BANNED}, now(), NULL), (${GONE}, NULL, now());
  `);
  for (const [id, , owner, status, deleted, level, tos, poi, availability] of ROWS)
    await db.pg.query(
      `INSERT INTO "Model3D" VALUES ($1, $2, $3, ${deleted ? 'now()' : 'NULL'}, $4, $5, $6, $7)`,
      [id, owner, status, level, tos, poi, availability]
    );
});
afterAll(() => db.stop());

beforeEach(() => {
  dbMock.dbRead.model3D.findMany.mockImplementation(((args: never) =>
    db.prisma.model3D.findMany(args)) as never);
  dbMock.dbRead.model3D.findFirst.mockImplementation(((args: never) =>
    db.prisma.model3D.findFirst(args)) as never);
});

const visible = async (viewer: { userId?: number; isModerator?: boolean }) =>
  [...(await getVisibleModel3DIds({ model3dIds: ALL, ...viewer }))].sort((a, b) => a - b);

describe('getVisibleModel3DIds', () => {
  it('keeps for a stranger only the published model every by-id rule passes', async () => {
    expect(await visible({ userId: STRANGER })).toEqual([1]);
    expect(await visible({})).toEqual([1]);
  });

  it("keeps the owner's own models, except a deleted owner's or a banned owner's", async () => {
    expect(await visible({ userId: OWNER })).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('keeps every model that exists for a moderator', async () => {
    expect(
      await getVisibleModel3DIds({ model3dIds: [...ALL, 404], userId: 1, isModerator: true })
    ).toEqual(new Set(ALL));
  });

  it('answers each row as canServeModel3DById does', async () => {
    for (const userId of [undefined, STRANGER, OWNER]) {
      const served = [];
      for (const id of ALL) if (await canServeModel3DById(id, { userId })) served.push(id);
      expect(await visible({ userId })).toEqual(served);
    }
  });

  it('does not query for no ids', async () => {
    dbMock.dbRead.model3D.findMany.mockClear();
    expect(await getVisibleModel3DIds({ model3dIds: [], userId: STRANGER })).toEqual(new Set());
    expect(dbMock.dbRead.model3D.findMany).not.toHaveBeenCalled();
  });
});

describe('getVisibleModel3DIdForPost', () => {
  const linkPost = (model3dId: number | null) =>
    h.getPostModel3d.mockResolvedValueOnce({
      postId: 9,
      model3dRowId: model3dId,
      model3dUserId: model3dId ? OWNER : null,
      model3dStatus: model3dId ? 'Published' : null,
      model3dDeletedAt: null,
    });

  it.each(ROWS.filter(([id]) => id !== 1).map(([id, label]) => [label, id] as const))(
    'gives a stranger no id for a post linked to a %s model',
    async (_label, id) => {
      linkPost(id);
      await expect(getVisibleModel3DIdForPost({ postId: 9, userId: STRANGER })).resolves.toBeNull();
    }
  );

  it('gives a stranger the id of a published model, and the owner their draft', async () => {
    linkPost(1);
    await expect(getVisibleModel3DIdForPost({ postId: 9, userId: STRANGER })).resolves.toBe(1);
    linkPost(2);
    await expect(getVisibleModel3DIdForPost({ postId: 9, userId: OWNER })).resolves.toBe(2);
  });

  it('gives a moderator a deleted model', async () => {
    linkPost(3);
    await expect(
      getVisibleModel3DIdForPost({ postId: 9, userId: 1, isModerator: true })
    ).resolves.toBe(3);
  });

  it('gives null for a post with no 3D model, or no post', async () => {
    linkPost(null);
    await expect(getVisibleModel3DIdForPost({ postId: 9, userId: OWNER })).resolves.toBeNull();
    h.getPostModel3d.mockResolvedValueOnce(undefined);
    await expect(getVisibleModel3DIdForPost({ postId: 9, userId: OWNER })).resolves.toBeNull();
  });
});
