import { PGlite } from '@electric-sql/pglite';
import { ltree } from '@electric-sql/pglite/contrib/ltree';
import {
  type DatabaseConnection,
  type Dialect,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { blockedWords } from '@civitai/mod-utils/profanity/lists';
import { cleanWord, isUsableBlockedEntry } from '@civitai/mod-utils/profanity/word-rules';
import { createProfanityFilter } from '~/libs/profanity-simple';
import { ThreadSort } from '~/server/common/enums';
import type * as FliptClient from '~/server/flipt/client';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
import { FIXTURE, migration } from '~/server/services/__tests__/comment-v3-fixture';
import {
  type CommentV3Db,
  type CommentV3Page,
  type CommentV3Viewer,
  getCommentLock,
  getCommentReplies,
  getCommentSection,
  countSectionComments,
  getCommentThread,
  getTimedComments,
  resolveModelPageCommentId,
} from '~/server/services/commentv3/read.service';

// Against real Postgres, with CommentV3 rows as the mirror or the v3 write path stores them.
vi.setConfig({ hookTimeout: 120_000, testTimeout: 60_000 });
// Reset even when a test fails part way, so its flag and list read never reach the next test.
afterEach(() => {
  profanityFlag.on = true;
  setProfanityListReaderForTests();
});

// `profanity-managed-list` per test; every other flag as the real client answers it.
const profanityFlag = vi.hoisted(() => ({ on: true }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const original = await importOriginal<typeof FliptClient>();
  return {
    ...original,
    isFlipt: async (flag: string, ...rest: unknown[]) =>
      flag === original.FLIPT_FEATURE_FLAGS.PROFANITY_MANAGED_LIST
        ? profanityFlag.on
        : // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (original.isFlipt as any)(flag, ...rest),
  };
});

const dialect = (pg: PGlite): Dialect => {
  const connection: DatabaseConnection = {
    async executeQuery(compiled) {
      const result = await pg.query(compiled.sql, compiled.parameters as unknown[]);
      return { rows: result.rows as never[], numAffectedRows: BigInt(result.affectedRows ?? 0) };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not used');
    },
  };
  const noop = async () => undefined;
  return {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => ({
      init: noop,
      acquireConnection: async () => connection,
      beginTransaction: noop,
      commitTransaction: noop,
      rollbackTransaction: noop,
      releaseConnection: noop,
      destroy: noop,
    }),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  };
};

// Article 10, oldest first: 100 (by 2) carries the big thread, 200 (by 3), 300 (by 6, whom the viewer
// excludes), 400 (removed for ToS, with a reply 401), 500 (a tombstone with a live reply 501), 550 (a
// tombstone whose only reply 551 is removed for ToS), 600 (pinned, newest), 700 (hidden) and 800.
// Deleted after those, each holding a live reply a reader must not reach through it: 560 (above 552,
// removed for ToS, above 553), 570 (itself removed for ToS before it was deleted, above 571) and 580
// (by the excluded user 6, above 581). Under 100: 101-106; under 101: 107-115 and 116, a clamped reply answering 107.
// Under 200: 201, and 202 by user 6 with its own reply 203. Article 11 holds 900.
const at = (minute: number) =>
  `'2025-01-01 00:00:00+00'::timestamptz + interval '${minute} minutes'`;
const SETUP = `
ALTER TABLE "User" ADD COLUMN username text, ADD COLUMN "deletedAt" timestamp, ADD COLUMN image text,
  ADD COLUMN "profilePictureId" int;
ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS url text, ADD COLUMN IF NOT EXISTS "needsReview" text,
  ADD COLUMN IF NOT EXISTS ingestion text, ADD COLUMN IF NOT EXISTS "nsfwLevel" int,
  ADD COLUMN IF NOT EXISTS "blockedFor" text, ADD COLUMN IF NOT EXISTS "userId" int;
UPDATE "User" SET username = 'u' || id;
INSERT INTO "Article" VALUES (10);
INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 10);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "replyToId", "userId", content, "createdAt", "pinnedAt", hidden, "tosViolation", "deletedAt") VALUES
  (100, 'article', 10, NULL, NULL, 2, 'big thread', ${at(1)}, NULL, false, false, NULL),
  (200, 'article', 10, NULL, NULL, 3, 'small thread', ${at(2)}, NULL, false, false, NULL),
  (300, 'article', 10, NULL, NULL, 6, 'by an excluded user', ${at(3)}, NULL, false, false, NULL),
  (400, 'article', 10, NULL, NULL, 4, 'removed', ${at(4)}, NULL, false, true, NULL),
  (500, 'article', 10, NULL, NULL, 5, '', ${at(5)}, NULL, false, false, now()),
  (600, 'article', 10, NULL, NULL, 7, 'pinned', ${at(60)}, ${at(61)}, false, false, NULL),
  (700, 'article', 10, NULL, NULL, 8, 'hidden', ${at(7)}, NULL, true, false, NULL),
  (800, 'article', 10, NULL, NULL, 9, 'plain', ${at(8)}, NULL, false, false, NULL);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  SELECT 100 + g, 'article', 10, 100, 1 + g % 5, 'reply ' || (100 + g), ${at(
    10
  )} + g * interval '1 minute' FROM generate_series(1, 6) g;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  SELECT 100 + g, 'article', 10, 101, 1 + g % 5, 'reply ' || (100 + g), ${at(
    20
  )} + g * interval '1 minute' FROM generate_series(7, 15) g;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "replyToId", "userId", content, "createdAt") VALUES
  (116, 'article', 10, 101, 107, 2, 'clamped', ${at(40)}),
  (201, 'article', 10, 200, NULL, 4, 'reply 201', ${at(41)}),
  (202, 'article', 10, 200, NULL, 6, 'reply by the excluded user', ${at(42)}),
  (203, 'article', 10, 202, NULL, 4, 'under the excluded reply', ${at(43)}),
  (501, 'article', 10, 500, NULL, 4, 'under a tombstone', ${at(44)}),
  (401, 'article', 10, 400, NULL, 2, 'under a ToS removal', ${at(46)});
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "tosViolation", "deletedAt") VALUES
  (550, 'article', 10, NULL, 5, '', ${at(6)}, false, now()),
  (551, 'article', 10, 550, 4, 'removed under a tombstone', ${at(47)}, true, NULL),
  (560, 'article', 10, NULL, 5, '', ${at(50)}, false, now()),
  (552, 'article', 10, 560, 4, 'removed', ${at(51)}, true, NULL),
  (553, 'article', 10, 552, 2, 'under a removal under a tombstone', ${at(52)}, false, NULL),
  (570, 'article', 10, NULL, 5, 'removed, then deleted', ${at(53)}, true, now()),
  (571, 'article', 10, 570, 2, 'under it', ${at(54)}, false, NULL);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "deletedAt") VALUES
  (580, 'article', 10, NULL, 6, '', ${at(55)}, now()),
  (581, 'article', 10, 580, 2, 'under an excluded author', ${at(56)}, NULL);
INSERT INTO "Article" VALUES (11);
INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 11);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  VALUES (900, 'article', 11, NULL, 4, 'on another article', ${at(45)});
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction)
  SELECT 100, u, 'Like'::"ReviewReactions" FROM generate_series(1, 5) u
  UNION ALL SELECT 100, u, 'Heart'::"ReviewReactions" FROM generate_series(1, 2) u;
`;

let pg: PGlite;
let db: CommentV3Db;
beforeAll(async () => {
  pg = new PGlite({ extensions: { ltree } });
  await pg.exec(FIXTURE);
  await pg.exec(migration('20261110120000_comment_v3_schema'));
  await pg.exec(migration('20271114120000_comment_v3_metadata'));
  await pg.exec(SETUP);
  db = new Kysely({ dialect: dialect(pg) }) as unknown as CommentV3Db;
});
afterAll(async () => {
  await pg.close();
});

const ARTICLE = { entityType: 'article', entityId: 10 };
const onArticle = { sort: ThreadSort.Oldest, entity: ARTICLE };
const reader: CommentV3Viewer = { userId: 1, isModerator: false, excludedUserIds: [6] };
const moderator: CommentV3Viewer = { userId: 9, isModerator: true, excludedUserIds: [] };
const section = (
  viewer: CommentV3Viewer,
  opts: Partial<Parameters<typeof getCommentSection>[3]> = {}
) =>
  getCommentSection(db, ARTICLE, viewer, {
    sort: ThreadSort.Oldest,
    replyDepth: 10,
    budget: 12,
    repliesPerRoot: 10,
    repliesPerParent: 5,
    ...opts,
  });
const ids = (page: CommentV3Page) => page.comments.map((c) => c.id);
const item = (page: CommentV3Page, id: number) => page.comments.find((c) => c.id === id)!;

describe('getCommentSection', () => {
  it('fills a page to the budget in rendered comments, so a big thread leaves room for fewer top-level comments', async () => {
    const page = await section(reader);
    // Pinned first; then 100, which costs 11 (itself and 10 opened replies). 200 would pass 12.
    expect(page.rootIds).toEqual([600, 100]);
    expect(page.comments).toHaveLength(12);
    // Shallowest first, five per parent: 101-105 under 100, then 107-111 under 101.
    expect(page.children[100]).toEqual({
      ids: [101, 102, 103, 104, 105],
      nextCursor: expect.any(String),
    });
    expect(page.children[101].ids).toEqual([107, 108, 109, 110, 111]);
    expect(page.nextCursor).not.toBeNull();

    const next = await section(reader, { cursor: page.nextCursor! });
    // 300 (excluded author) and 400 (ToS) are left out with what is under them; 500, deleted, stays
    // for its reply; 550, deleted with nothing this reader may see below it, does not.
    expect(next.rootIds).toEqual([200, 500, 700, 800]);
    expect(ids(next)).toEqual([200, 500, 700, 800, 201, 501]);
    expect(next.nextCursor).toBeNull();
  });

  it('a large budget takes every top-level comment, and the pinned one only once', async () => {
    const page = await section(reader, { budget: 100 });
    expect(page.rootIds).toEqual([600, 100, 200, 500, 700, 800]);
    expect(page.nextCursor).toBeNull();
  });

  it('leaves a hidden top-level comment out where the surface asks, rather than folded in', async () => {
    const page = await section(reader, { budget: 100, hidden: 'exclude' });
    expect(page.rootIds).toEqual([600, 100, 200, 500, 800]);
    const asModerator = await section(moderator, { budget: 100, hidden: 'exclude' });
    expect(asModerator.rootIds).not.toContain(700);
    expect((await section(reader, { budget: 100, hidden: 'only' })).rootIds).toEqual([700]);
  });

  it('counts the top-level comments this viewer may see, apart from the hidden ones', async () => {
    // The section's own roots: an excluded author's, a ToS removal and an empty placeholder are not.
    expect(await countSectionComments(db, ARTICLE, reader)).toEqual({ visible: 5, hidden: 1 });
  });

  it('opens at most the per-root cap under one comment, shallowest first', async () => {
    const page = await section(reader, { repliesPerRoot: 7, budget: 100 });
    expect(page.children[100].ids).toEqual([101, 102, 103, 104, 105]);
    expect(page.children[101].ids).toEqual([107, 108]);
  });

  it('always shows at least one top-level comment, however big its thread', async () => {
    const page = await section(reader, { budget: 2 });
    expect(page.rootIds).toEqual([600, 100]);
  });

  it('sends every rendered comment its reply count, counting only what this viewer may see', async () => {
    const page = await section(reader, { budget: 100 });
    expect(item(page, 100).replyCount).toBe(6);
    expect(item(page, 101).replyCount).toBe(10);
    expect(item(page, 200).replyCount).toBe(1);
    expect(item(page, 800).replyCount).toBe(0);
    const mod = await section(moderator, { budget: 100 });
    expect(item(mod, 200).replyCount).toBe(2);
  });

  it('sends reaction counts and the viewer’s own reactions, never the reactors', async () => {
    const page = await section(reader);
    expect(item(page, 100).reactions).toEqual({ Like: 5, Dislike: 0, Laugh: 0, Cry: 0, Heart: 2 });
    expect(item(page, 100).myReactions.sort()).toEqual(['Heart', 'Like']);
    expect(item(page, 600).myReactions).toEqual([]);
    const signedOut = await section({ isModerator: false, excludedUserIds: [] });
    expect(item(signedOut, 100).myReactions).toEqual([]);
  });

  it('keeps hidden comments as placeholders, and shows moderators what readers do not', async () => {
    const page = await section(reader, { budget: 100 });
    expect(item(page, 700).hidden).toBe(true);
    const mod = await section(moderator, { budget: 100 });
    expect(mod.rootIds).toEqual([600, 100, 200, 300, 400, 500, 550, 700, 800, 560, 570, 580]);
    expect(ids(mod)).toEqual(expect.arrayContaining([202, 203, 401, 551]));
  });

  it('keeps a deleted comment as a placeholder for its replies, without its author or reactions', async () => {
    const page = await section(reader, { budget: 100 });
    expect(item(page, 500)).toMatchObject({
      deleted: true,
      user: null,
      content: '',
      replyCount: 1,
    });
    expect(item(page, 500).myReactions).toEqual([]);
    expect(page.children[500].ids).toEqual([501]);
    expect(item(page, 100)).toMatchObject({ deleted: false, user: { id: 2 } });
  });

  it('pairs each masked copy with its own comment, and gives a deleted one none', async () => {
    // A shipped entry read at runtime, never written down: this repository is public. The list
    // read is the shipped one.
    profanityFlag.on = true;
    setProfanityListReaderForTests({
      read: async () => ({ blocked: null, allowed: null, source: 'fallback' }),
    });
    const word = blockedWords
      .map(cleanWord)
      .find(
        (w) => isUsableBlockedEntry(w) && !w.includes('|') && createProfanityFilter().clean(w) !== w
      )!;
    await pg.query(`INSERT INTO "Article" VALUES (77)`);
    await pg.query(`INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 77)`);
    await pg.query(
      `INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "deletedAt") VALUES
        (7700, 'article', 77, NULL, 4, 'a clean first comment', now() - interval '3 minutes', NULL),
        (7701, 'article', 77, NULL, 4, $1, now() - interval '2 minutes', now()),
        (7710, 'article', 77, 7701, 2, 'a reply that keeps the deleted one', now() - interval '90 seconds', NULL),
        (7702, 'article', 77, NULL, 4, $2, now() - interval '1 minute', NULL)`,
      [`<p>${word}</p>`, `<p>then ${word}</p>`]
    );
    const page = await getCommentSection(db, { entityType: 'article', entityId: 77 }, reader, {
      sort: ThreadSort.Oldest,
      replyDepth: 10,
      budget: 100,
      repliesPerRoot: 10,
      repliesPerParent: 5,
    });
    expect(item(page, 7700).maskedContent).toBeNull();
    expect(item(page, 7701)).toMatchObject({ deleted: true, content: '', maskedContent: null });
    expect(item(page, 7702).maskedContent).toMatch(/^<p>then \*+<\/p>$/);

    // Flag off: no masked copy at all, and the text exactly as stored.
    profanityFlag.on = false;
    const off = await getCommentSection(db, { entityType: 'article', entityId: 77 }, reader, {
      sort: ThreadSort.Oldest,
      replyDepth: 10,
      budget: 100,
      repliesPerRoot: 10,
      repliesPerParent: 5,
    });
    expect([7700, 7702].map((id) => item(off, id).maskedContent)).toEqual([undefined, undefined]);
    expect(item(off, 7702).content).toBe(`<p>then ${word}</p>`);
  });

  it('never opens through a deleted comment what a ToS removal or an excluded author hid', async () => {
    const page = await section(reader, { budget: 100 });
    for (const id of [560, 553, 570, 571, 580, 581]) expect(ids(page)).not.toContain(id);
    expect(await getCommentThread(db, 571, reader, onArticle)).toBeNull();
    // A deleted row carries none of what it was: content, author, or the flags it was removed with.
    const mod = await section(moderator, { budget: 100 });
    expect(item(mod, 570)).toMatchObject({ deleted: true, content: '', tosViolation: false });
  });

  it('orders newest first and by reactions, and opens no replies at depth 0', async () => {
    expect((await section(reader, { sort: ThreadSort.Newest, budget: 100 })).rootIds).toEqual([
      600, 800, 700, 500, 200, 100,
    ]);
    expect(
      (await section(reader, { sort: ThreadSort.MostReactions, budget: 100 })).rootIds.slice(0, 2)
    ).toEqual([600, 100]);
    const flat = await section(reader, { replyDepth: 0, budget: 100 });
    expect(ids(flat)).toEqual([600, 100, 200, 500, 700, 800]);
  });

  it.each([ThreadSort.Oldest, ThreadSort.Newest, ThreadSort.MostReactions])(
    'pages through every top-level comment once in %s order',
    async (sort) => {
      const all = (await section(reader, { sort, replyDepth: 0, budget: 100 })).rootIds;
      const paged: number[] = [];
      let cursor: string | undefined;
      do {
        const next = await section(reader, { sort, replyDepth: 0, budget: 2, cursor });
        paged.push(...next.rootIds);
        cursor = next.nextCursor ?? undefined;
      } while (cursor);
      expect(paged).toEqual(all);
    }
  );

  it('refuses a malformed cursor', async () => {
    await expect(section(reader, { cursor: 'nonsense' })).rejects.toThrow('bad cursor');
  });
});

// Stored createdAt carries microseconds; a JS Date holds milliseconds. Article 13, oldest first: 1301
// and 1302 share one millisecond, 1303 carries two replies, 1304 sits on a whole second (.000000).
describe('date cursors at microsecond precision', () => {
  const ENTITY = { entityType: 'article', entityId: 13 };
  beforeAll(async () => {
    await pg.exec(`
      INSERT INTO "Article" VALUES (13);
      INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 13);
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt") VALUES
        (1301, 'article', 13, NULL, 2, 'a', '2026-11-27 17:52:15.207500+00'),
        (1302, 'article', 13, NULL, 3, 'b', '2026-11-27 17:52:15.207884+00'),
        (1303, 'article', 13, NULL, 4, 'c', '2026-11-27 17:52:16.100001+00'),
        (1304, 'article', 13, NULL, 5, 'd', '2026-11-27 17:52:17.000000+00'),
        (1305, 'article', 13, NULL, 2, 'e', '2026-11-27 17:52:18.500000+00');
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt") VALUES
        (1311, 'article', 13, 1303, 2, 'c1', '2026-11-27 17:53:00.123456+00'),
        (1312, 'article', 13, 1303, 3, 'c2', '2026-11-27 17:53:01.654321+00');
    `);
  });
  const page = (sort: ThreadSort, budget: number, cursor?: string) =>
    getCommentSection(db, ENTITY, reader, {
      sort,
      replyDepth: 1,
      budget,
      repliesPerRoot: 10,
      repliesPerParent: 5,
      cursor,
    });
  const pageAll = async (sort: ThreadSort, budget: number) => {
    const seen: number[] = [];
    let cursor: string | undefined;
    // Bounded: a cursor that repeats would otherwise loop forever.
    for (let i = 0; i < 10; i++) {
      const next = await page(sort, budget, cursor);
      seen.push(...next.rootIds);
      cursor = next.nextCursor ?? undefined;
      if (!cursor) return seen;
    }
    throw new Error(`still paging after 10 pages: ${seen.join(',')}`);
  };

  // Budget 3: the first page breaks before 1303 (itself and two replies). Resuming from 1302 must not
  // fetch 1302 again, or the page breaks after it once more and hands back the same cursor.
  it('pages Oldest past a big thread that follows a page break', async () => {
    expect(await pageAll(ThreadSort.Oldest, 3)).toEqual([1301, 1302, 1303, 1304, 1305]);
  });

  it('pages Newest without skipping a comment from the cursor row’s millisecond', async () => {
    expect(await pageAll(ThreadSort.Newest, 1)).toEqual([1305, 1304, 1303, 1302, 1301]);
  });

  it('keys cursors to the microsecond, a whole second included, for top-level comments and replies', async () => {
    const first = await page(ThreadSort.Newest, 1);
    expect(first.rootIds).toEqual([1305]);
    expect(first.nextCursor).toMatch(/^2026-11-27T17:52:18\.500000Z_1305$/);
    const second = await page(ThreadSort.Newest, 1, first.nextCursor!);
    expect(second.nextCursor).toBe('2026-11-27T17:52:17.000000Z_1304');
    expect((await page(ThreadSort.Newest, 1, second.nextCursor!)).rootIds).toEqual([1303]);

    const replies = await getCommentReplies(db, 1303, reader, {
      sort: ThreadSort.Oldest,
      limit: 1,
    });
    const rest = await getCommentReplies(db, 1303, reader, {
      sort: ThreadSort.Oldest,
      limit: 1,
      cursor: replies.children[1303].nextCursor!,
    });
    expect(ids(rest)).toEqual([1312]);
  });

  // Cursors issued before microsecond keys compare at millisecond precision for their one page. That
  // page can skip or repeat a comment sharing the cursor's millisecond; accepted for that page.
  it('continues from a millisecond cursor a client already holds without repeating its row', async () => {
    const next = await page(ThreadSort.Oldest, 3, '2026-11-27T17:52:15.207Z_1302');
    expect(next.rootIds).toEqual([1303]);
    expect(next.nextCursor).toBe('2026-11-27T17:52:16.100001Z_1303');
    const newest = await page(ThreadSort.Newest, 1, '2026-11-27T17:52:16.100Z_1303');
    expect(newest.rootIds).toEqual([1302]);
  });

  it.each([
    '2026-11-27T17:52:15.2078849Z_1',
    '2026-11-27 17:52:15Z_1',
    '2026-02-30T00:00:00.000000Z_1',
    '0000-01-01T00:00:00.000Z_1',
    'tomorrow_1',
    '_1',
  ])('refuses the malformed date cursor %s', async (cursor) => {
    await expect(page(ThreadSort.Oldest, 3, cursor)).rejects.toThrow('bad cursor');
  });
});

describe('getCommentReplies', () => {
  // A tombstone that was pinned when deleted: older rows still carry pinnedAt (the delete now clears it).
  it('treats a deleted comment as unpinned: no pin, no lead slot, no jump among replies', async () => {
    await pg.exec(`
      INSERT INTO "Article" VALUES (12);
      INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 12);
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "pinnedAt", "deletedAt") VALUES
        (1200, 'article', 12, NULL, 2, 'live', ${at(1)}, NULL, NULL),
        (1210, 'article', 12, NULL, 3, '', ${at(2)}, ${at(90)}, now()),
        (1220, 'article', 12, NULL, 4, 'pinned', ${at(3)}, ${at(80)}, NULL),
        (1230, 'article', 12, NULL, 5, 'plain', ${at(4)}, NULL, NULL);
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "pinnedAt", "deletedAt") VALUES
        (1211, 'article', 12, 1210, 2, 'under the tombstone', ${at(5)}, NULL, NULL),
        (1201, 'article', 12, 1200, 2, 'first reply', ${at(10)}, NULL, NULL),
        (1202, 'article', 12, 1200, 3, '', ${at(11)}, ${at(91)}, now());
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
        VALUES (1203, 'article', 12, 1202, 4, 'under the reply tombstone', ${at(12)});
    `);
    const entity = { entityType: 'article', entityId: 12 };
    const page = await getCommentSection(db, entity, reader, {
      sort: ThreadSort.Oldest,
      replyDepth: 10,
      budget: 100,
      repliesPerRoot: 10,
      repliesPerParent: 5,
    });
    expect(page.rootIds).toEqual([1220, 1200, 1210, 1230]);
    expect(item(page, 1210)).toMatchObject({ deleted: true, pinnedAt: null });
    expect(item(page, 1220).pinnedAt).not.toBeNull();
    expect(page.children[1200].ids).toEqual([1201, 1202]);

    const replies = await getCommentReplies(db, 1200, reader, { sort: ThreadSort.Oldest });
    expect(ids(replies).slice(0, 2)).toEqual([1201, 1202]);
    expect(item(replies, 1202)).toMatchObject({ deleted: true, pinnedAt: null });
    // A later page still reaches it: it is paged as unpinned, not left to a first page it no longer leads.
    const firstReply = await getCommentReplies(db, 1200, reader, {
      sort: ThreadSort.Oldest,
      limit: 1,
    });
    const nextReply = await getCommentReplies(db, 1200, reader, {
      sort: ThreadSort.Oldest,
      limit: 1,
      cursor: firstReply.children[1200].nextCursor!,
    });
    expect(ids(nextReply)[0]).toBe(1202);
  });

  it('pages one comment’s replies and continues where the section stopped', async () => {
    const page = await section(reader);
    const rest = await getCommentReplies(db, 101, reader, {
      sort: ThreadSort.Oldest,
      cursor: page.children[101].nextCursor!,
    });
    expect(ids(rest)).toEqual([112, 113, 114, 115, 116]);
    expect(item(rest, 116).replyToId).toBe(107);
    expect(rest.children[101].nextCursor).toBeNull();

    const first = await getCommentReplies(db, 101, reader, { sort: ThreadSort.Oldest, limit: 4 });
    expect(ids(first)).toEqual([107, 108, 109, 110]);
    const second = await getCommentReplies(db, 101, reader, {
      sort: ThreadSort.Oldest,
      limit: 4,
      cursor: first.children[101].nextCursor!,
    });
    expect(ids(second)).toEqual([111, 112, 113, 114]);
  });
});

describe('getCommentThread', () => {
  it('focuses a deep comment with the ids above it and its first replies', async () => {
    const thread = await getCommentThread(db, 101, reader, onArticle);
    expect(thread).toMatchObject({ entityType: 'article', entityId: 10, ancestorIds: [100] });
    expect(thread!.comment.id).toBe(101);
    expect(ids(thread!.replies).slice(0, 3)).toEqual([107, 108, 109]);
    expect((await getCommentThread(db, 107, reader, onArticle))!.ancestorIds).toEqual([100, 101]);
  });

  it('finds a reply under a deleted comment, and the placeholder above it', async () => {
    expect((await getCommentThread(db, 501, reader, onArticle))!.ancestorIds).toEqual([500]);
    const deleted = await getCommentThread(db, 500, reader, onArticle);
    expect(deleted!.comment).toMatchObject({ deleted: true, user: null });
    expect(ids(deleted!.replies)).toEqual([501]);
  });

  it('finds nothing removed for ToS, by someone the viewer excludes, or under either', async () => {
    expect(await getCommentThread(db, 400, reader, onArticle)).toBeNull();
    expect(await getCommentThread(db, 401, reader, onArticle)).toBeNull();
    expect(await getCommentThread(db, 300, reader, onArticle)).toBeNull();
    expect(await getCommentThread(db, 550, reader, onArticle)).toBeNull();
    expect(await getCommentThread(db, 401, moderator, onArticle)).not.toBeNull();
    expect(ids(await getCommentReplies(db, 400, reader, { sort: ThreadSort.Oldest }))).toEqual([]);
  });

  it('finds nothing when the comment belongs to another entity than the page asking', async () => {
    expect(await getCommentThread(db, 900, reader, onArticle)).toBeNull();
    expect(
      await getCommentThread(db, 900, reader, {
        sort: ThreadSort.Oldest,
        entity: { entityType: 'article', entityId: 11 },
      })
    ).not.toBeNull();
  });
});

describe('resolveModelPageCommentId', () => {
  // Model 7: 950 with old id 100 (also article comment 100's id) and 951, written since the flip.
  // Model 8: 960 with old id 950 (model 7's comment's own id).
  it('names a model comment by its old id, or by its own, never another model’s', async () => {
    await pg.exec(`
      INSERT INTO "Model" VALUES (7), (8);
      INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('model', 7), ('model', 8);
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "userId", content, "legacyV1Id") VALUES
        (950, 'model', 7, 2, 'old', 100), (951, 'model', 7, 2, 'new', NULL),
        (960, 'model', 8, 2, 'other', 950);`);
    expect(await resolveModelPageCommentId(db, 7, 951)).toBe(951);
    expect(await resolveModelPageCommentId(db, 7, 950)).toBe(950);
    expect(await resolveModelPageCommentId(db, 7, 100)).toBe(950);
    expect(await resolveModelPageCommentId(db, 8, 950)).toBe(960);
    // Not an old id on this model: taken as the comment's own, which the thread read checks.
    expect(await resolveModelPageCommentId(db, 8, 951)).toBe(951);
  });
});

describe('a locked comment', () => {
  it('says so on its item, which is what takes its Reply away, and not on its neighbours', async () => {
    await pg.exec(`UPDATE "CommentV3" SET locked = true WHERE id = 101`);
    try {
      const page = await section(reader);
      expect(item(page, 101).locked).toBe(true);
      expect(item(page, 102).locked).toBe(false);
      const thread = await getCommentThread(db, 101, reader, onArticle);
      expect(thread!.comment.locked).toBe(true);
      expect(item(thread!.replies, 107).locked).toBe(false);
    } finally {
      await pg.exec(`UPDATE "CommentV3" SET locked = false WHERE id = 101`);
    }
  });
});

describe('getCommentLock', () => {
  it('is locked by the topic, or by the comment or any ancestor', async () => {
    expect(await getCommentLock(db, ARTICLE, 107)).toEqual({ locked: false });
    await pg.exec(`UPDATE "CommentV3" SET locked = true WHERE id = 101`);
    try {
      expect(await getCommentLock(db, ARTICLE, 107)).toEqual({ locked: true });
      expect(await getCommentLock(db, ARTICLE, 102)).toEqual({ locked: false });
    } finally {
      await pg.exec(`UPDATE "CommentV3" SET locked = false WHERE id = 101`);
    }
    await pg.exec(`UPDATE "CommentTopic" SET locked = true WHERE "entityType" = 'article'`);
    try {
      expect(await getCommentLock(db, ARTICLE)).toEqual({ locked: true });
    } finally {
      await pg.exec(`UPDATE "CommentTopic" SET locked = false WHERE "entityType" = 'article'`);
    }
  });
});

// Song 20's comments: 1000 at 0:30 and 1001 at 0:05 (timed), 1002 untimed, 1003 a reply carrying a
// time, 1004 hidden, 1005 removed for ToS, 1006 deleted, 1007 by the excluded user 6.
describe('timed comments on a song', () => {
  const SONG = { entityType: 'image', entityId: 20 };
  beforeAll(async () => {
    await pg.exec(`
      INSERT INTO "Image" VALUES (20) ON CONFLICT DO NOTHING;
      INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('image', 20) ON CONFLICT DO NOTHING;
      INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, metadata, hidden, "tosViolation", "deletedAt") VALUES
        (1000, 'image', 20, NULL, 2, '<p>the <b>drop</b></p>', '{"timestampSec": 30}', false, false, NULL),
        (1001, 'image', 20, NULL, 3, '<p>intro</p>', '{"timestampSec": 5}', false, false, NULL),
        (1002, 'image', 20, NULL, 4, '<p>untimed</p>', NULL, false, false, NULL),
        (1003, 'image', 20, 1000, 4, '<p>reply</p>', '{"timestampSec": 40}', false, false, NULL),
        (1004, 'image', 20, NULL, 4, '<p>hidden</p>', '{"timestampSec": 41}', true, false, NULL),
        (1005, 'image', 20, NULL, 4, '<p>removed</p>', '{"timestampSec": 42}', false, true, NULL),
        (1006, 'image', 20, NULL, 4, '', '{"timestampSec": 43}', false, false, now()),
        (1007, 'image', 20, NULL, 6, '<p>excluded</p>', '{"timestampSec": 44}', false, false, NULL);
    `);
  });

  it('lists the live top-level timed comments this viewer may see, by time', async () => {
    const timed = await getTimedComments(db, SONG, reader);
    expect(timed).toEqual([
      {
        id: 1001,
        timestampSec: 5,
        content: '<p>intro</p>',
        user: { id: 3, username: 'u3', image: null },
      },
      {
        id: 1000,
        timestampSec: 30,
        content: '<p>the <b>drop</b></p>',
        user: { id: 2, username: 'u2', image: null },
      },
    ]);
  });

  it('stops at the cap', async () => {
    expect((await getTimedComments(db, SONG, reader, { limit: 1 })).map((c) => c.id)).toEqual([
      1001,
    ]);
  });

  it('puts the time on the comment in the section, and none on an untimed one', async () => {
    const page = await getCommentSection(db, SONG, reader, {
      sort: ThreadSort.Oldest,
      replyDepth: 0,
    });
    expect(item(page, 1000).timestampSec).toBe(30);
    expect(item(page, 1002).timestampSec).toBeNull();
  });
});

describe("a comment author's image", () => {
  const authorImage = async () => {
    const page = await getCommentSection(db, { entityType: 'article', entityId: 11 }, reader, {
      sort: ThreadSort.Oldest,
      replyDepth: 10,
    });
    return page.comments.find((comment) => comment.id === 900)?.user?.image;
  };

  it('is left out when it names the author’s held or blocked profile picture, and kept otherwise', async () => {
    await pg.exec(`
      INSERT INTO "Image" (id, url, "needsReview", "blockedFor") VALUES
        (9001, 'key-held', 'minor', NULL), (9002, 'key-blocked', NULL, 'moderated'), (9003, 'key-ok', NULL, NULL);
    `);
    try {
      for (const [pictureId, image, expected] of [
        [9001, 'https://cdn.example/key-held/width=96', null],
        [9002, 'key-blocked', null],
        [9003, 'key-ok', 'key-ok'],
        [9001, 'an-older-upload', 'an-older-upload'],
      ] as const) {
        await pg.query(`UPDATE "User" SET "profilePictureId" = $1, image = $2 WHERE id = 4`, [
          pictureId,
          image,
        ]);
        expect(await authorImage()).toBe(expected);
      }
    } finally {
      await pg.exec(`UPDATE "User" SET "profilePictureId" = NULL, image = NULL WHERE id = 4`);
    }
  });
});
