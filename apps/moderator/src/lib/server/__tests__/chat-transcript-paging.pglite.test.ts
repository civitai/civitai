import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import type { Reader } from '../chat-read-audit';

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));
vi.mock('../clickhouse', () => ({ getClickhouse: () => ({ insert: async () => undefined }) }));

const { getTranscript, transcriptPosition } = await import('../chat-audit.service');

const READER = 99 as Reader;
let db: PGlite;

beforeEach(async () => {
  db = await freshPglite();
  // Chat 1 holds messages 1-7 from two members; 4 and 5 share a timestamp, so only the id orders them.
  await db.exec(`
    CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "username" TEXT, "bannedAt" TIMESTAMP,
      "deletedAt" TIMESTAMP);
    CREATE TABLE "ModActivity" ("id" INTEGER, "userId" INTEGER, "entityType" TEXT, "activity" TEXT,
      "entityId" INTEGER);
    CREATE TABLE "ChatMessage" ("id" INTEGER PRIMARY KEY, "chatId" INTEGER NOT NULL,
      "userId" INTEGER NOT NULL, "content" TEXT NOT NULL, "editedAt" TIMESTAMP, "deletedAt" TIMESTAMP,
      "createdAt" TIMESTAMP NOT NULL);
    CREATE TABLE "ChatMessageReaction" ("messageId" INTEGER NOT NULL, "userId" INTEGER NOT NULL,
      "reaction" TEXT NOT NULL, "createdAt" TIMESTAMP NOT NULL, "removedAt" TIMESTAMP,
      PRIMARY KEY ("messageId", "userId", "reaction"));
    INSERT INTO "User" ("id","username") VALUES (-1,'system'), (10,'alice'), (11,'bob');
    INSERT INTO "ChatMessage" ("id","chatId","userId","content","createdAt") VALUES
      (1, 1, 10, 'm1', '2026-11-01 00:01'), (2, 1, 11, 'm2', '2026-11-01 00:02'),
      (3, 1, 10, 'm3', '2026-11-01 00:03'), (4, 1, 11, 'm4', '2026-11-01 00:04'),
      (5, 1, 10, 'm5', '2026-11-01 00:04'), (6, 1, 11, 'm6', '2026-11-01 00:06'),
      (7, 1, 10, 'm7', '2026-11-01 00:07'), (8, 2, 10, 'other chat', '2026-11-01 00:08');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterEach(async () => {
  dbHandle.current = null;
  await db.close();
});

const ids = (t: { rows: { id: number }[] }) => t.rows.map((r) => r.id);

describe('a transcript longer than one page', () => {
  it('opens on the newest page, in reading order, saying older messages exist', async () => {
    const t = await getTranscript(READER, 1, {}, 3);
    expect(ids(t)).toEqual([5, 6, 7]);
    expect([t.hasOlder, t.hasNewer]).toEqual([true, false]);
  });

  it('walks back to the first message without skipping the ones that share a timestamp', async () => {
    const seen: number[] = [];
    let t = await getTranscript(READER, 1, {}, 3);
    seen.unshift(...ids(t));
    for (let i = 0; t.hasOlder && i < 10; i++) {
      t = await getTranscript(READER, 1, { before: t.rows[0].id }, 3);
      seen.unshift(...ids(t));
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(t.hasNewer).toBe(true);
  });

  it('walks forward again from an older page back to the newest', async () => {
    let t = await getTranscript(READER, 1, { before: 3 }, 3);
    expect(ids(t)).toEqual([1, 2]);
    t = await getTranscript(READER, 1, { after: t.rows.at(-1)!.id }, 3);
    expect(ids(t)).toEqual([3, 4, 5]);
    expect([t.hasOlder, t.hasNewer]).toEqual([true, true]);
    t = await getTranscript(READER, 1, { after: t.rows.at(-1)!.id }, 3);
    expect(ids(t)).toEqual([6, 7]);
    expect(t.hasNewer).toBe(false);
  });

  it('opens on a message with it in the middle, and pages on from either side of it', async () => {
    const t = await getTranscript(READER, 1, { around: 4 }, 3);
    expect(ids(t)).toEqual([3, 4, 5]);
    expect([t.hasOlder, t.hasNewer]).toEqual([true, true]);
    expect(ids(await getTranscript(READER, 1, { before: 3 }, 3))).toEqual([1, 2]);
    expect(ids(await getTranscript(READER, 1, { after: 5 }, 3))).toEqual([6, 7]);
  });

  it('says where a page sits in the chat', async () => {
    expect(await transcriptPosition(1, 4)).toEqual({ before: 3, total: 7 });
    expect(await transcriptPosition(1, 5)).toEqual({ before: 4, total: 7 });
  });

  it("opens the newest page for a cursor that is another chat's message", async () => {
    for (const cursor of [{ before: 8 }, { around: 8 }]) {
      const t = await getTranscript(READER, 1, cursor, 3);
      expect(ids(t)).toEqual([5, 6, 7]);
      expect(t.hasNewer).toBe(false);
    }
  });
});

describe('reactions in a transcript', () => {
  it('lists who reacted, taken-back ones and ones on a deleted message included', async () => {
    await db.exec(`
      UPDATE "ChatMessage" SET "deletedAt" = '2026-11-01 01:00' WHERE id = 7;
      INSERT INTO "ChatMessageReaction" VALUES
        (6, 10, 'sticker:42', '2026-11-01 00:20', NULL),
        (6, 11, '🔥', '2026-11-01 00:10', '2026-11-01 00:11'),
        (7, 11, '👎', '2026-11-01 00:30', NULL),
        (8, 11, '🎉', '2026-11-01 00:30', NULL);
    `);
    const t = await getTranscript(READER, 1, {}, 3);

    expect(Object.keys(t.reactions)).toEqual(['6', '7']);
    expect(t.reactions[6].map((r) => [r.userId, r.reaction, !!r.removedAt])).toEqual([
      [11, '🔥', true],
      [10, 'sticker:42', false],
    ]);
    expect(t.reactions[7].map((r) => r.reaction)).toEqual(['👎']);
    expect(t.reactionsPartial).toBe(false);
  });

  it('over the cap, keeps what members still see and says some are missing', async () => {
    await db.exec(`
      INSERT INTO "ChatMessageReaction" VALUES (5, 11, '👎', '2026-10-01', NULL);
      INSERT INTO "ChatMessageReaction"
        SELECT 6, 10, 'r' || n, '2026-11-02', timestamp '2026-11-02' + n * interval '1 second'
        FROM generate_series(1, 5000) n;
    `);
    const t = await getTranscript(READER, 1, {}, 3);

    expect(t.reactions[5].map((r) => r.reaction)).toEqual(['👎']);
    expect(t.reactions[6]).toHaveLength(4999);
    expect(t.reactions[6].some((r) => r.reaction === 'r1')).toBe(false);
    expect(t.reactionsPartial).toBe(true);
  });

  it('still opens, and says so, when the reactions cannot be read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await db.exec(`DROP TABLE "ChatMessageReaction"`);
    const t = await getTranscript(READER, 1, {}, 3);

    expect(ids(t)).toEqual([5, 6, 7]);
    expect([t.reactions, t.reactionsPartial]).toEqual([{}, true]);
    logged.mockRestore();
  });
});
