import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { postMentionsSql } from '~/server/notifications/mention.notifications';

vi.setConfig({ hookTimeout: 60_000 });

const { postTextScanAdapter } = await import('~/server/services/text-scan/adapters');

/**
 * A post's mentions wait for its text-scan verdict. The verdict usually lands after the post's last
 * write, so recording it has to bring the post back into the mention read.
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
      availability text NOT NULL DEFAULT 'Public', "nsfwLevel" int NOT NULL DEFAULT 1
    );
    CREATE TABLE "EntityModeration" (
      "entityType" text, "entityId" int, status text, "updatedAt" timestamp(3)
    );
    CREATE TABLE "TextScanHold" (
      "entityType" text, "entityId" int, label text, status text, "textHash" text, meta jsonb
    );
    ALTER TABLE "EntityModeration" ADD COLUMN "triggeredLabels" text[] NOT NULL DEFAULT '{}',
      ADD COLUMN result jsonb;
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL, poi boolean NOT NULL DEFAULT false);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL);
    CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type text);
    CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
  `);
  const raw = pgliteRaw(db.pg);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
});
afterAll(() => db.pg?.close());

const recipients = async () =>
  (await db.pg.query<{ ownerId: number }>(postMentionsSql(LAST_SENT))).rows.map((r) => r.ownerId);

describe('a post whose text verdict lands after its last write', () => {
  it('notifies the people it names once the verdict is applied', async () => {
    const twoHoursAgo = `now() - interval '2 hours'`;
    await db.pg.exec(`
      INSERT INTO "Post" (id, "userId", detail, "publishedAt", "updatedAt")
      VALUES (1, 1, '<span data-id="mention:2"></span>', ${twoHoursAgo}, ${twoHoursAgo});
      INSERT INTO "EntityModeration" VALUES ('Post', 1, 'Succeeded', now() - interval '90 minutes');
    `);
    expect(await recipients()).toEqual([]);

    await postTextScanAdapter.applyTextScan?.({
      entityId: 1,
      workflowId: 'wf',
      outcome: { triggeredLabels: [] },
      subject: { userId: 1, fields: [] },
      textHash: 'h',
    } as never);

    expect(await recipients()).toEqual([2]);
  });

  it('a failed stamp does not fail the verdict', async () => {
    const args = {
      entityId: 1,
      workflowId: 'wf',
      outcome: { triggeredLabels: [] },
      subject: { userId: 1, fields: [] },
      textHash: 'h',
    } as never;
    const unstamped = await postTextScanAdapter.applyTextScan?.(args);
    const stamp = vi.fn();
    const raw = pgliteRaw(db.pg);
    dbMock.dbWrite.$executeRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (strings.join('?').includes('UPDATE "Post" SET "updatedAt"')) {
        stamp();
        throw new Error('db down');
      }
      return raw.executeRaw(strings, ...values);
    }) as never);

    const result = await postTextScanAdapter.applyTextScan?.(args);

    expect(stamp).toHaveBeenCalledTimes(1);
    expect(result).toEqual(unstamped);
  });
});
