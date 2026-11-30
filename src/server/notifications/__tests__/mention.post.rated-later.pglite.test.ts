import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { postMentionsSql } from '~/server/notifications/mention.notifications';

vi.setConfig({ hookTimeout: 60_000 });

const { updatePostNsfwLevels } = await import('~/server/services/nsfwLevels.service');

/**
 * Publishing straight after upload is the usual flow, so a post is often live before its images are
 * rated. Its mentions must go out once the rating lands, not wait for an edit.
 */
const LAST_SENT = new Date(Date.now() - 60 * 60_000).toISOString();
const db = { pg: null as unknown as PGlite };

beforeAll(async () => {
  db.pg = new PGlite();
  await db.pg.exec(`
    CREATE TABLE "User" (
      id int PRIMARY KEY, username text, "bannedAt" timestamp(3), "deletedAt" timestamp(3),
      muted boolean NOT NULL DEFAULT false, "browsingLevel" int NOT NULL DEFAULT 1
    );
    INSERT INTO "User" (id, username) VALUES (1, 'u1'), (2, 'u2');
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, title text, detail text, "modelVersionId" int,
      "publishedAt" timestamp(3), "updatedAt" timestamp(3),
      "tosViolation" boolean NOT NULL DEFAULT false, unlisted boolean NOT NULL DEFAULT false,
      availability text NOT NULL DEFAULT 'Public', "nsfwLevel" int NOT NULL DEFAULT 0,
      "moderatorNsfwLevel" int
    );
    CREATE TABLE "Image" (id int PRIMARY KEY, "postId" int, "nsfwLevel" int NOT NULL DEFAULT 0);
    CREATE TABLE "PostText" ("postId" int, "nsfwLevel" int, refused boolean NOT NULL DEFAULT false);
    CREATE TABLE "EntityModeration" (
      "entityType" text, "entityId" int, "nsfwLevel" int, result jsonb, status text,
      "updatedAt" timestamp(3)
    );
    CREATE TABLE "TextScanHold" (
      "entityType" text, "entityId" int, label text, status text, "textHash" text, meta jsonb
    );
    ALTER TABLE "EntityModeration" ADD COLUMN "triggeredLabels" text[] NOT NULL DEFAULT '{}';
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL, poi boolean NOT NULL DEFAULT false);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type text);
    CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
  `);
  dbMock.dbWrite.$queryRaw.mockImplementation(pgliteRaw(db.pg).queryRaw as never);
});
afterAll(() => db.pg?.close());

const recipients = async () =>
  (await db.pg.query<{ ownerId: number }>(postMentionsSql(LAST_SENT))).rows.map((r) => r.ownerId);

describe('a post published before its images are rated', () => {
  it('notifies the people it names once the rating lands', async () => {
    const twoHoursAgo = `now() - interval '2 hours'`;
    await db.pg.exec(`
      INSERT INTO "Post" (id, "userId", detail, "publishedAt", "updatedAt")
      VALUES (1, 1, '<span data-id="mention:2"></span>', ${twoHoursAgo}, ${twoHoursAgo});
      INSERT INTO "Image" VALUES (10, 1, 0);
      INSERT INTO "EntityModeration" ("entityType", "entityId", status, "updatedAt")
      VALUES ('Post', 1, 'Succeeded', ${twoHoursAgo});
    `);
    expect(await recipients()).toEqual([]);

    await db.pg.exec(`UPDATE "Image" SET "nsfwLevel" = 1 WHERE id = 10`);
    await updatePostNsfwLevels([1]);

    expect(await recipients()).toEqual([2]);
  });
});
