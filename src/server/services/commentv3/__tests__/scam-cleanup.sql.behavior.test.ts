import { PGlite } from '@electric-sql/pglite';
import { ltree } from '@electric-sql/pglite/contrib/ltree';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { ThreadSort } from '~/server/common/enums';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
import type { CommentV3Db, CommentV3Viewer } from '~/server/services/commentv3/read.service';
import { FIXTURE, migration } from '~/server/services/__tests__/comment-v3-fixture';

// The scam cleanup's `comments` kind against real Postgres: which CommentV3 comments a mute hides,
// and which the overturn brings back.

vi.setConfig({ hookTimeout: 120_000, testTimeout: 60_000 });

const { restoreScamCase, runScamCleanup } = await import('~/server/services/scam-cleanup.service');
const { setCommentFlags } = await import('~/server/services/commentv3/write.service');
const { getCommentReplies, getCommentSection, countSectionComments } = await import(
  '~/server/services/commentv3/read.service'
);

let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite({ extensions: { ltree } });
  await pg.exec(FIXTURE);
  await pg.exec(migration('20261110120000_comment_v3_schema'));
  await pg.exec(migration('20261120120000_comment_v3_mirror'));
  await pg.exec(migration('20261210120000_comment_v3_mirror_changed_columns'));
  await pg.exec(migration('20270101120000_comment_v3_old_table_triggers_off'));
  await pg.exec(migration('20270102120000_comment_v3_teardown'));
  await pg.exec(migration('20271114120000_comment_v3_metadata'));
  await pg.exec(migration('20271125130000_comment_v3_hidden_at'));
  // The author columns the read service selects.
  await pg.exec(`
    ALTER TABLE "User" ADD COLUMN username text, ADD COLUMN "deletedAt" timestamp, ADD COLUMN image text,
      ADD COLUMN "profilePictureId" int, ADD COLUMN muted boolean NOT NULL DEFAULT false;
    ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS url text, ADD COLUMN IF NOT EXISTS "needsReview" text,
      ADD COLUMN IF NOT EXISTS ingestion text, ADD COLUMN IF NOT EXISTS "nsfwLevel" int,
      ADD COLUMN IF NOT EXISTS "blockedFor" text, ADD COLUMN IF NOT EXISTS "userId" int;
  `);
  setProfanityListReaderForTests({
    read: async () => ({ blocked: null, allowed: null, source: 'fallback' }),
  });

  const toSql = (first: TemplateStringsArray | Prisma.Sql, values: unknown[]) =>
    Array.isArray(first)
      ? Prisma.sql(first as TemplateStringsArray, ...(values as never[]))
      : (first as Prisma.Sql);
  dbMock.dbWrite.$queryRaw.mockImplementation((async (first: never, ...values: unknown[]) => {
    const sql = toSql(first, values);
    return (await pg.query(sql.text, sql.values as unknown[])).rows;
  }) as never);
  dbMock.dbWrite.$executeRaw.mockImplementation((async (first: never, ...values: unknown[]) => {
    const sql = toSql(first, values);
    return (await pg.query(sql.text, sql.values as unknown[])).affectedRows ?? 0;
  }) as never);
  dbMock.dbWrite.$queryRawUnsafe.mockImplementation(
    (async (sql: string, ...params: unknown[]) => (await pg.query(sql, params)).rows) as never
  );
});
afterAll(async () => {
  setProfanityListReaderForTests();
  await pg.close();
});

const SCAMMER = 5;
const OTHER = 6;

// 41, 42 and 46 are the scammer's live comments, on an article and a model; 43 is already hidden,
// 44 deleted. 45 is someone else's.
beforeEach(async () => {
  await pg.exec(`
    DELETE FROM "CommentV3"; DELETE FROM "CommentTopic"; UPDATE "User" SET muted = false;
    INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 1), ('model', 1);
    INSERT INTO "CommentV3"(id, "entityType", "entityId", "userId", content, hidden, "deletedAt") VALUES
      (41, 'article', 1, ${SCAMMER}, 'one', false, NULL),
      (42, 'article', 1, ${SCAMMER}, 'two', false, NULL),
      (43, 'article', 1, ${SCAMMER}, 'hidden already', true, NULL),
      (44, 'article', 1, ${SCAMMER}, '', false, now()),
      (45, 'article', 1, ${OTHER}, 'someone else', false, NULL),
      (46, 'model', 1, ${SCAMMER}, 'on a model', false, NULL);
  `);
});

// A record written before `hiddenAt` existed, and its cleanup's own write a second later: those
// rows have no stamp, so the restore matches them by that write.
const LEGACY_AT = '2026-11-01T00:00:00.000Z';
const CLEANUP_WRITE = `'2026-11-01T00:00:01Z'`;

const setFlags = (ids: number[], flags: Parameters<typeof setCommentFlags>[2]) =>
  setCommentFlags(
    { query: async (sql, params) => (await pg.query(sql, params)) as never },
    ids,
    flags
  );

const hidden = async () =>
  (await pg.query<{ id: number }>(`SELECT id FROM "CommentV3" WHERE hidden ORDER BY id`)).rows.map(
    (r) => r.id
  );

describe('scam cleanup of comments', () => {
  it('hides the scammer’s live comments on every surface, and nobody else’s', async () => {
    const record = await runScamCleanup('comments', SCAMMER);
    expect(record).toMatchObject({ kind: 'comments', count: 3, truncated: false });
    expect([...(record?.ids ?? [])].sort()).toEqual([41, 42, 46]);
    // The deleted 44 and the other user's 45 stay as they were.
    expect(await hidden()).toEqual([41, 42, 43, 46]);
  });

  it('brings back exactly what it hid when the mute is overturned', async () => {
    const record = await runScamCleanup('comments', SCAMMER);
    // A comment of someone else's under a recorded id is never touched.
    await pg.exec(`UPDATE "CommentV3" SET hidden = true WHERE id = 45`);
    dbMock.dbWrite.userRestriction.findUnique.mockResolvedValueOnce({
      userId: SCAMMER,
      type: 'scam',
      triggers: [{ cleanup: { ...record, ids: [...(record?.ids ?? []), 45] } }],
    } as never);

    expect(await restoreScamCase(1)).toEqual({ restored: 3 });
    // 43 was hidden before the cleanup and is not in the record.
    expect(await hidden()).toEqual([43, 45]);
  });

  it('restores a `commentsV2` record, written before Phase 5, by its CommentV3 ids', async () => {
    // 60 is the scammer's comment that cleanup hid; 61 is someone else's. A `Comment` trigger wrote
    // `commentsV2` records too, and those ids are CommentV3 ids all the same.
    await pg.exec(`
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "userId", content, hidden, "legacyV1Id", "updatedAt") VALUES
        (60, 'model', 1, ${SCAMMER}, 'pre-flip', true, 31, ${CLEANUP_WRITE}),
        (61, 'model', 1, ${OTHER}, 'someone else', true, 32, ${CLEANUP_WRITE});
    `);
    dbMock.dbWrite.userRestriction.findUnique.mockResolvedValueOnce({
      userId: SCAMMER,
      type: 'scam',
      triggers: [
        {
          entityType: 'Comment',
          cleanup: {
            kind: 'commentsV2',
            at: LEGACY_AT,
            count: 2,
            ids: [60, 61],
            truncated: false,
          },
        },
      ],
    } as never);

    // 61 is someone else's comment under a recorded id: never touched.
    expect(await restoreScamCase(1)).toEqual({ restored: 1 });
    expect(await hidden()).not.toContain(60);
    expect(await hidden()).toContain(61);
  });

  it('restores a v1-era `comments` record on a `Comment` trigger through legacyV1Id', async () => {
    // 62 is the scammer's comment with v1 id 31; 31 is theirs too, a CommentV3 id of that number.
    await pg.exec(`
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "userId", content, hidden, "legacyV1Id", "updatedAt") VALUES
        (62, 'model', 1, ${SCAMMER}, 'v1', true, 31, ${CLEANUP_WRITE}),
        (31, 'model', 1, ${SCAMMER}, 'same number', true, NULL, ${CLEANUP_WRITE});
    `);
    const record = {
      kind: 'comments',
      at: LEGACY_AT,
      count: 1,
      ids: [31],
      truncated: false,
    };
    dbMock.dbWrite.userRestriction.findUnique.mockResolvedValueOnce({
      userId: SCAMMER,
      type: 'scam',
      triggers: [{ entityType: 'Comment', entityId: 31, cleanup: record }],
    } as never);

    expect(await restoreScamCase(1)).toEqual({ restored: 1 });
    expect(await hidden()).toContain(31);
    expect(await hidden()).not.toContain(62);

    // Once the stored-records SQL has mapped it (`migrated`), its ids are CommentV3 ids.
    await pg.exec(
      `UPDATE "CommentV3" SET hidden = true, "updatedAt" = ${CLEANUP_WRITE} WHERE id = 62`
    );
    dbMock.dbWrite.userRestriction.findUnique.mockResolvedValueOnce({
      userId: SCAMMER,
      type: 'scam',
      triggers: [
        { entityType: 'Comment', entityId: 31, cleanup: { ...record, ids: [62], migrated: true } },
      ],
    } as never);
    expect(await restoreScamCase(1)).toEqual({ restored: 1 });
    expect(await hidden()).not.toContain(62);
  });

  it('a restore passes by a row re-stamped after its record', async () => {
    const record = await runScamCleanup('comments', SCAMMER);
    // A moderator shows 42, then hides it again for their own reason: a new stamp.
    await setFlags([42], { hidden: false });
    await setFlags([42], { hidden: true });
    dbMock.dbWrite.userRestriction.findUnique.mockResolvedValueOnce({
      userId: SCAMMER,
      type: 'scam',
      triggers: [{ cleanup: record }],
    } as never);

    expect(await restoreScamCase(1)).toEqual({ restored: 2 });
    expect(await hidden()).toEqual([42, 43]);
  });

  describe('a record from before hide stamps', () => {
    const restoreLegacy = (ids: number[]) => {
      dbMock.dbWrite.userRestriction.findUnique.mockResolvedValueOnce({
        userId: SCAMMER,
        type: 'scam',
        triggers: [
          {
            cleanup: { kind: 'comments', at: LEGACY_AT, count: ids.length, ids, truncated: false },
          },
        ],
      } as never);
      return restoreScamCase(1);
    };
    const legacyRow = (id: number, updatedAt: string) =>
      pg.exec(`
        INSERT INTO "CommentV3"(id, "entityType", "entityId", "userId", content, hidden, "updatedAt")
        VALUES (${id}, 'model', 1, ${SCAMMER}, 'legacy', true, ${updatedAt})`);

    it('matches an unstamped row last written inside the record window', async () => {
      await legacyRow(70, CLEANUP_WRITE);
      expect(await restoreLegacy([70])).toEqual({ restored: 1 });
      expect(await hidden()).not.toContain(70);
    });

    it('passes by an unstamped row written after the window', async () => {
      await legacyRow(71, `'2026-11-01T00:11:00Z'`);
      expect(await restoreLegacy([71])).toEqual({ restored: 0 });
      expect(await hidden()).toContain(71);
    });

    it('passes by an unstamped row written before the window', async () => {
      await legacyRow(72, `'2026-10-31T23:59:59Z'`);
      expect(await restoreLegacy([72])).toEqual({ restored: 0 });
      expect(await hidden()).toContain(72);
    });
  });
});

describe('what other readers see of a cleaned-up comment', () => {
  const db = pgliteKysely(() => pg) as unknown as CommentV3Db;
  const ARTICLE = { entityType: 'article', entityId: 1 };
  const reader: CommentV3Viewer = { userId: OTHER, isModerator: false, excludedUserIds: [] };
  const moderator: CommentV3Viewer = { userId: 1, isModerator: true, excludedUserIds: [] };

  // 47 is the scammer's reply under 45.
  const seen = async (viewer: CommentV3Viewer) => {
    const options = { sort: ThreadSort.Oldest, replyDepth: 2 };
    const section = await getCommentSection(db, ARTICLE, viewer, options);
    const hiddenOnly = await getCommentSection(db, ARTICLE, viewer, { ...options, hidden: 'only' });
    const replies = await getCommentReplies(db, 45, viewer, { sort: ThreadSort.Oldest });
    const counts = await countSectionComments(db, ARTICLE, viewer);
    return {
      section: section.comments.map((c) => c.id).sort(),
      hiddenOnly: hiddenOnly.comments.map((c) => c.id).sort(),
      replies: replies.comments.map((c) => c.id),
      replyCount: section.comments.find((c) => c.id === 45)?.replyCount,
      counts,
    };
  };

  it('is withheld from all but moderators while the mute stands, and shown again on overturn', async () => {
    await pg.exec(`
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content) VALUES
        (47, 'article', 1, 45, ${SCAMMER}, 'phishing reply');
      UPDATE "User" SET muted = true WHERE id = ${SCAMMER};
    `);
    const record = await runScamCleanup('comments', SCAMMER);

    expect(await seen(reader)).toEqual({
      section: [45],
      hiddenOnly: [],
      replies: [],
      replyCount: 0,
      counts: { visible: 1, hidden: 0 },
    });
    expect((await seen(moderator)).replies).toEqual([47]);
    expect((await seen(moderator)).hiddenOnly).toEqual([41, 42, 43]);

    // The overturn unmutes the account and restores what the cleanup hid.
    await pg.exec(`UPDATE "User" SET muted = false WHERE id = ${SCAMMER}`);
    dbMock.dbWrite.userRestriction.findUnique.mockResolvedValueOnce({
      userId: SCAMMER,
      type: 'scam',
      triggers: [{ cleanup: record }],
    } as never);
    await restoreScamCase(1);

    expect(await seen(reader)).toEqual({
      section: [41, 42, 43, 45, 47],
      hiddenOnly: [43],
      replies: [47],
      replyCount: 1,
      counts: { visible: 3, hidden: 1 },
    });
  });
});
