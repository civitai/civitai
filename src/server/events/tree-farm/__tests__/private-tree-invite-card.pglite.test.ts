import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { getPrivateTreeInviteCard } from '~/server/events/tree-farm/private-tree.read';
import { TREE_FARM_2026_EVENT as EVENT } from '~/shared/constants/treefarm2026.constants';

/**
 * The signed-out invite preview's privacy rules, on a real Postgres: who may be named, which
 * picture may be shown, and which trees have a preview at all. Ids invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const SPONSOR = 1;
const PICTURE = 900;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "User" (
      id INT PRIMARY KEY, username TEXT, "deletedAt" TIMESTAMP(3), "bannedAt" TIMESTAMP(3),
      muted BOOLEAN NOT NULL DEFAULT false, "profilePictureId" INT
    );
    CREATE TABLE "Image" (
      id INT PRIMARY KEY, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "nsfwLevel" INT NOT NULL DEFAULT 1, "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false,
      "needsReview" TEXT, "tosViolation" BOOLEAN NOT NULL DEFAULT false, "blockedFor" TEXT,
      "modelRestricted" BOOLEAN NOT NULL DEFAULT false, metadata JSONB NOT NULL DEFAULT '{}', "scanJobs" JSONB
    );
    CREATE TABLE "EventTree" (
      id SERIAL PRIMARY KEY, event TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
      "imageId" INT, "sponsorId" INT, "inviteCode" TEXT
    );
    CREATE TABLE "EventTreeMember" (
      "treeId" INT NOT NULL, "userId" INT NOT NULL, "removedAt" TIMESTAMP(3)
    );
    CREATE TABLE "Placement" (
      id SERIAL PRIMARY KEY, surface TEXT NOT NULL, "targetType" TEXT NOT NULL,
      "targetId" INT NOT NULL, status TEXT NOT NULL
    );
  `);
  dbMock.dbRead.$queryRaw.mockImplementation(((...args: never[]) =>
    (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
});

afterAll(async () => {
  await h?.stop();
});

beforeEach(async () => {
  await h.pg.exec(`
    TRUNCATE "User", "Image", "EventTree", "EventTreeMember", "Placement";
    INSERT INTO "User" (id, username, "profilePictureId") VALUES (${SPONSOR}, 'sponsor', ${PICTURE});
    INSERT INTO "Image" (id) VALUES (${PICTURE});
  `);
});

async function tree(code: string, over: { event?: string; kind?: string; status?: string } = {}) {
  await h.pg.query(
    `INSERT INTO "EventTree" (event, kind, status, "imageId", "sponsorId", "inviteCode")
     VALUES ($1, $2, $3, 700, $4, $5)`,
    [over.event ?? EVENT, over.kind ?? 'private', over.status ?? 'private_open', SPONSOR, code]
  );
}

describe('getPrivateTreeInviteCard', () => {
  it('names the inviter and shows a servable picture on an open tree', async () => {
    await tree('open');
    await h.pg.exec(`
      INSERT INTO "Placement" (surface, "targetType", "targetId", status)
        VALUES ('sticker', 'image', 700, 'approved'), ('sticker', 'image', 700, 'pending');
      INSERT INTO "EventTreeMember" ("treeId", "userId", "removedAt")
        VALUES (1, 2, NULL), (1, 3, now());
    `);
    expect(await getPrivateTreeInviteCard('open')).toMatchObject({
      username: 'sponsor',
      open: true,
      ornaments: 1,
      members: 1,
      pictureId: PICTURE,
    });
  });

  it('counts a full private tree as open', async () => {
    await tree('full', { status: 'private_full' });
    expect((await getPrivateTreeInviteCard('full'))?.open).toBe(true);
  });

  it.each([
    ['banned', `UPDATE "User" SET "bannedAt" = now()`],
    ['muted', `UPDATE "User" SET muted = true`],
    ['deleted', `UPDATE "User" SET "deletedAt" = now()`],
  ])('has no preview for a %s inviter', async (_, sql) => {
    await tree('code');
    await h.pg.exec(sql);
    expect(await getPrivateTreeInviteCard('code')).toBeNull();
  });

  it.each([
    ['unscanned', `UPDATE "Image" SET ingestion = 'Pending'`],
    ['a TOS violation', `UPDATE "Image" SET "tosViolation" = true`],
    ['held for review', `UPDATE "Image" SET "needsReview" = 'minor'`],
    ['blocked', `UPDATE "Image" SET "blockedFor" = 'tos'`],
    ['unrated', `UPDATE "Image" SET "nsfwLevel" = 0`],
  ])('drops a picture that is %s', async (_, sql) => {
    await tree('code');
    await h.pg.exec(sql);
    const card = await getPrivateTreeInviteCard('code');
    expect(card?.username).toBe('sponsor');
    expect(card?.pictureId).toBeNull();
  });

  it.each([
    ['a line tree', { kind: 'line' }],
    ["another event's tree", { event: 'other-event' }],
  ])('has no preview for %s', async (_, over) => {
    await tree('code', over);
    expect(await getPrivateTreeInviteCard('code')).toBeNull();
  });

  it('marks a shipped private tree not open', async () => {
    await tree('code', { status: 'shipped' });
    expect((await getPrivateTreeInviteCard('code'))?.open).toBe(false);
  });
});
