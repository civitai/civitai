import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type { SessionUser } from '~/types/session';

vi.setConfig({ hookTimeout: 60_000 });

/**
 * A draft is not scanned, so its stored floor can lag an edit. Scheduling or publishing rescans it,
 * and the submit skips text it already scanned, so the floor follows the text the post goes live with.
 */

vi.mock('~/server/services/image.service', () => ({ queueImageSearchIndexUpdate: vi.fn() }));
vi.mock('~/server/redis/caches', () => ({
  userPostCountCache: { refresh: vi.fn() },
  userImageVideoCountCaches: { refresh: vi.fn() },
}));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedUserContent: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/text-scan/submit', () => ({ scanEntityInBackground: vi.fn() }));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  preventReplicationLag: vi.fn(async () => undefined),
}));

const { updatePost } = await import('~/server/services/post.service');
const { scanEntityInBackground } = await import('~/server/services/text-scan/submit');
const { postMentionsSql } = await import('~/server/notifications/mention.notifications');

const OWNER = 10;
const owner = { id: OWNER, isModerator: false } as SessionUser;
const pg = { db: null as unknown as PGlite };

beforeAll(async () => {
  pg.db = await PGlite.create();
  await pg.db.exec(`
    CREATE TABLE "Post" (
      id int PRIMARY KEY,
      "userId" int NOT NULL,
      "modelVersionId" int,
      "publishedAt" timestamp(3),
      metadata jsonb
    );
    CREATE TABLE "Model" (id int PRIMARY KEY, status text NOT NULL, "userId" int);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, status text NOT NULL);
  `);
});

afterAll(async () => {
  await pg.db.close();
});

const storedPublishedAt = async () =>
  (await pg.db.query<{ publishedAt: Date | null }>(`SELECT "publishedAt" FROM "Post" WHERE id = 5`))
    .rows[0].publishedAt;

beforeEach(async () => {
  vi.clearAllMocks();
  await pg.db.exec(`TRUNCATE "Post"`);
  await pg.db.query(`INSERT INTO "Post" (id, "userId", "publishedAt") VALUES (5, $1, NULL)`, [
    OWNER,
  ]);
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = Prisma.sql(strings, ...(values as never[]));
    return pg.db.query(q.text, q.values as unknown[]);
  };
  dbMock.dbWrite.$queryRaw.mockImplementation(
    (async (...a: Parameters<typeof run>) => (await run(...a)).rows) as never
  );
  dbMock.dbWrite.$transaction.mockImplementation((async (fn: (tx: unknown) => unknown) =>
    fn(dbMock.dbWrite)) as never);
  dbMock.dbWrite.post.update.mockImplementation((async () => ({
    id: 5,
    userId: OWNER,
    publishedAt: await storedPublishedAt(),
  })) as never);
  dbMock.dbWrite.image.findMany.mockResolvedValue([]);
});

describe('post text scan triggers', () => {
  it('does not scan a draft text edit, and scans once the edited draft is scheduled', async () => {
    await updatePost({ id: 5, user: owner, title: 'Edited', detail: 'Edited detail' });
    expect(scanEntityInBackground).not.toHaveBeenCalled();

    await updatePost({ id: 5, user: owner, publishedAt: new Date(Date.now() + 86_400_000) });
    expect(await storedPublishedAt()).not.toBeNull();
    expect(scanEntityInBackground).toHaveBeenCalledTimes(1);
    expect(scanEntityInBackground).toHaveBeenCalledWith({ entityType: 'Post', entityId: 5 });
  });

  it('scans a text edit on a scheduled post', async () => {
    await pg.db.exec(`UPDATE "Post" SET "publishedAt" = now() + interval '1 day' WHERE id = 5`);
    await updatePost({ id: 5, user: owner, detail: 'Edited detail' });
    expect(scanEntityInBackground).toHaveBeenCalledWith({ entityType: 'Post', entityId: 5 });
  });
});

// The rescan is fire-and-forget (mocked out here, as if it never ran), so the edit itself has to
// stop the old verdict vouching for the new text.
describe('an edit to a scanned, published post', () => {
  const LAST_SENT = new Date(Date.now() - 60 * 60_000).toISOString();
  const mention = '<span data-type="mention" data-id="mention:2">@u2</span>';

  beforeAll(async () => {
    await pg.db.exec(`
      ALTER TABLE "Post" ADD COLUMN title text, ADD COLUMN detail text,
        ADD COLUMN "updatedAt" timestamp(3), ADD COLUMN "nsfwLevel" int NOT NULL DEFAULT 1,
        ADD COLUMN "tosViolation" boolean NOT NULL DEFAULT false,
        ADD COLUMN unlisted boolean NOT NULL DEFAULT false,
        ADD COLUMN availability text NOT NULL DEFAULT 'Public';
      ALTER TABLE "Model" ADD COLUMN poi boolean NOT NULL DEFAULT false;
      CREATE TABLE "User" (
        id int PRIMARY KEY, username text, "bannedAt" timestamp(3), "deletedAt" timestamp(3),
        muted boolean NOT NULL DEFAULT false, "browsingLevel" int NOT NULL DEFAULT 1
      );
      INSERT INTO "User" (id, username) VALUES (${OWNER}, 'owner'), (2, 'u2');
      CREATE TABLE "EntityModeration" (
        "entityType" text, "entityId" int, status text, "updatedAt" timestamp(3)
      );
      CREATE TABLE "TextScanHold" (
        "entityType" text, "entityId" int, label text, status text, "textHash" text, meta jsonb
      );
      ALTER TABLE "EntityModeration" ADD COLUMN "triggeredLabels" text[] NOT NULL DEFAULT '{}',
        ADD COLUMN result jsonb, ADD COLUMN "workflowId" text;
      CREATE TABLE "UserEngagement" ("userId" int, "targetUserId" int, type text);
      CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
    `);
  });

  beforeEach(async () => {
    await pg.db.exec(`
      TRUNCATE "EntityModeration";
      UPDATE "Post" SET "publishedAt" = now() - interval '1 day', detail = '<p>hello</p>',
        "updatedAt" = now() - interval '1 day' WHERE id = 5;
      INSERT INTO "EntityModeration" ("entityType", "entityId", status, "updatedAt", "workflowId")
      VALUES ('Post', 5, 'Succeeded', now() - interval '1 day', 'wf-old');
    `);
    dbMock.dbWrite.$executeRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const q = Prisma.sql(strings, ...(values as never[]));
      return (await pg.db.query(q.text, q.values as unknown[])).affectedRows ?? 0;
    }) as never);
    dbMock.dbWrite.post.findUnique.mockImplementation(
      (async () =>
        (await pg.db.query(`SELECT title, detail FROM "Post" WHERE id = 5`)).rows[0]) as never
    );
    dbMock.dbWrite.post.update.mockImplementation(
      (async ({ data }: { data: { title?: string | null; detail?: string | null } }) =>
        (
          await pg.db.query(
            `UPDATE "Post" SET title = COALESCE($1, title), detail = COALESCE($2, detail),
             "updatedAt" = now() WHERE id = 5 RETURNING *`,
            [data.title ?? null, data.detail ?? null]
          )
        ).rows[0]) as never
    );
  });

  const recipients = async () =>
    (await pg.db.query<{ ownerId: number }>(postMentionsSql(LAST_SENT))).rows.map((r) => r.ownerId);

  it('a mention added by the edit is not sent under the old verdict', async () => {
    await updatePost({ id: 5, user: owner, detail: `<p>hello ${mention}</p>` });
    expect(await recipients()).toEqual([]);
  });

  it("the old text's workflow cannot settle the row again after the edit", async () => {
    const { recordTextScanSuccess } = await import('~/server/services/text-scan/record');
    // Prisma's updateMany as recordTextScanSuccess calls it: matched on the workflow (or its marker).
    dbMock.dbWrite.entityModeration.updateMany.mockImplementation((async ({
      where,
      data,
    }: {
      where: { entityType: string; entityId: number; workflowId: string | { in: string[] } };
      data: { status: string };
    }) => {
      const ids = typeof where.workflowId === 'string' ? [where.workflowId] : where.workflowId.in;
      const { affectedRows } = await pg.db.query(
        `UPDATE "EntityModeration" SET status = $1
         WHERE "entityType" = $2 AND "entityId" = $3 AND "workflowId" = ANY($4)`,
        [data.status, where.entityType, where.entityId, ids]
      );
      return { count: affectedRows ?? 0 };
    }) as never);
    await updatePost({ id: 5, user: owner, detail: `<p>hello ${mention}</p>` });

    const recorded = await recordTextScanSuccess({
      entityType: 'Post',
      entityId: 5,
      workflowId: 'wf-old',
      outcome: { triggeredLabels: [] },
      output: {},
      promptIds: {},
      model: 'm',
    } as never);

    expect(recorded).toBe(false);
    expect(await recipients()).toEqual([]);
  });

  it('a markup-only edit keeps the verdict, since the scanned text is the same', async () => {
    await pg.db.exec(`UPDATE "Post" SET detail = '<p>hello ${mention}</p>' WHERE id = 5`);
    await updatePost({ id: 5, user: owner, detail: `<div>hello ${mention}</div>` });
    expect(await recipients()).toEqual([2]);
  });
});
