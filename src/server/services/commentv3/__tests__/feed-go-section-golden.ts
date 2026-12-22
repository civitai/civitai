/**
 * The comment-section goldens feed-go's commentv3 port is held to
 * (apps/feed-go/internal/commentv3): every case runs the REAL read service (`read.service.ts`) on
 * PGlite over one seed, and records each statement it sent (SQL text, parameters, the rows it got
 * back) and its answer.
 *
 * - `apps/feed-go/testdata/golden/gen-comment-section.mjs` writes `comment-section/seed.sql` and
 *   `comment-section/cases.json` from this module.
 * - `src/server/__tests__/feed-go-comment-section.test.ts` recomputes both in the Node the app's
 *   tests run on, so a change to the read service's SQL or its page assembly fails there first.
 * - feed-go's unit test answers each recorded statement with its recorded rows and requires the
 *   same statements (SQL and parameters) and the same answer; its integration test runs the same
 *   cases on real Postgres over the same seed.
 *
 * Masking is stubbed to clean text here (every `maskedContent` is null): a blocked word may not be
 * written into this public repository, and the mask is held to Node by the profanity-mask goldens.
 */
import type { PGlite } from '@electric-sql/pglite';
import {
  type DatabaseConnection,
  type Dialect,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { ThreadSort } from '~/server/common/enums';
import { FIXTURE, migration } from '~/server/services/__tests__/comment-v3-fixture';
import {
  type CommentV3Db,
  type CommentV3Viewer,
  type SectionOptions,
  countSectionComments,
  getCommentLock,
  getCommentSection,
} from '~/server/services/commentv3/read.service';

export const GOLDEN_DIR = 'apps/feed-go/testdata/golden/comment-section';

// Microseconds on every time, so a millisecond truncation (or rounding) shows; 2025-01-01 00:00 UTC.
const at = (minute: number) =>
  `'2025-01-01 00:00:00.123987+00'::timestamptz + interval '${minute} minutes'`;
const DELETED = `'2025-03-01 00:00:00.456789+00'::timestamptz`;

/** The rows every case reads: article 10 (the read tests' tree), image 12 and model 3. */
const DATA = `
ALTER TABLE "User" ADD COLUMN username text, ADD COLUMN "deletedAt" timestamp(3), ADD COLUMN image text,
  ADD COLUMN "profilePictureId" int, ADD COLUMN muted boolean NOT NULL DEFAULT false;
ALTER TABLE "Image" ADD COLUMN url text, ADD COLUMN "needsReview" text, ADD COLUMN ingestion text,
  ADD COLUMN "nsfwLevel" int, ADD COLUMN "blockedFor" text, ADD COLUMN "userId" int;
UPDATE "User" SET username = 'u' || id;
UPDATE "User" SET image = 'https://img.example.test/avatar-2.jpeg' WHERE id = 2;
-- User 3's image names their own upload held for review: read as null. User 7's is not held.
INSERT INTO "Image"(id, url, "needsReview", "userId") VALUES (30, '00000000-0000-4000-8000-000000000003', 'minor', 3);
INSERT INTO "Image"(id, url, "userId") VALUES (31, '00000000-0000-4000-8000-000000000007', 7);
UPDATE "User" SET image = 'https://img.example.test/00000000-0000-4000-8000-000000000003/x.jpeg' WHERE id = 3;
UPDATE "User" SET image = '00000000-0000-4000-8000-000000000007' WHERE id = 7;
UPDATE "User" SET username = NULL, "deletedAt" = '2025-02-01 10:20:30.456' WHERE id = 5;

INSERT INTO "Article" VALUES (10);
INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 10);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "replyToId", "userId", content, "createdAt", "pinnedAt", hidden, "tosViolation", "deletedAt") VALUES
  (100, 'article', 10, NULL, NULL, 2, 'big thread', ${at(1)}, NULL, false, false, NULL),
  (200, 'article', 10, NULL, NULL, 3, 'small thread', ${at(2)}, NULL, false, false, NULL),
  (300, 'article', 10, NULL, NULL, 6, 'by an excluded user', ${at(3)}, NULL, false, false, NULL),
  (400, 'article', 10, NULL, NULL, 4, 'removed', ${at(4)}, NULL, false, true, NULL),
  (500, 'article', 10, NULL, NULL, 5, '', ${at(5)}, NULL, false, false, ${DELETED}),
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
  (550, 'article', 10, NULL, 5, '', ${at(6)}, false, ${DELETED}),
  (551, 'article', 10, 550, 4, 'removed under a tombstone', ${at(47)}, true, NULL),
  (560, 'article', 10, NULL, 5, '', ${at(50)}, false, ${DELETED}),
  (552, 'article', 10, 560, 4, 'removed', ${at(51)}, true, NULL),
  (553, 'article', 10, 552, 2, 'under a removal under a tombstone', ${at(52)}, false, NULL),
  (570, 'article', 10, NULL, 5, 'removed, then deleted', ${at(53)}, true, ${DELETED}),
  (571, 'article', 10, 570, 2, 'under it', ${at(54)}, false, NULL),
  (580, 'article', 10, NULL, 6, '', ${at(55)}, false, ${DELETED}),
  (581, 'article', 10, 580, 2, 'under an excluded author', ${at(56)}, false, NULL);
-- 204: hidden, by a muted author, as the scam cleanup leaves it.
UPDATE "User" SET muted = true WHERE id = 10;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", hidden) VALUES
  (204, 'article', 10, 200, 10, 'hidden, by a muted author', ${at(48)}, true);
INSERT INTO "Article" VALUES (11);
INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('article', 11);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  VALUES (900, 'article', 11, NULL, 4, 'on another article', ${at(45)});
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction)
  SELECT 100, u, 'Like'::"ReviewReactions" FROM generate_series(1, 5) u
  UNION ALL SELECT 100, u, 'Heart'::"ReviewReactions" FROM generate_series(1, 2) u;
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction) VALUES
  (101, 1, 'Laugh'), (200, 3, 'Cry'), (500, 2, 'Like'), (800, 1, 'Dislike');
UPDATE "CommentV3" SET "reactionCount" = 7 WHERE id = 100;
UPDATE "CommentV3" SET "reactionCount" = 3 WHERE id IN (200, 800);
UPDATE "CommentV3" SET "reactionCount" = 1 WHERE id IN (101, 700);
UPDATE "CommentV3" SET locked = true WHERE id = 200;

INSERT INTO "CommentTopic"("entityType", "entityId") VALUES ('image', 12);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "pinnedAt", hidden, metadata) VALUES
  (1200, 'image', 12, NULL, 2, '<p>first on the image</p>', ${at(100)}, NULL, false, NULL),
  (1201, 'image', 12, NULL, 3, '<p>at twelve and a half seconds</p>', ${at(
    101
  )}, NULL, false, '{"timestampSec": 12.5}'),
  (1202, 'image', 12, NULL, 7, '<p>pinned on the image</p>', ${at(102)}, ${at(110)}, false, NULL),
  (1203, 'image', 12, NULL, 6, '<p>by the excluded user</p>', ${at(103)}, NULL, false, NULL),
  (1204, 'image', 12, NULL, 4, '<p>hidden on the image</p>', ${at(104)}, NULL, true, NULL),
  (1205, 'image', 12, NULL, 8, '<p>at three seconds</p>', ${at(
    105
  )}, NULL, false, '{"timestampSec": 3}');
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  SELECT 1205 + g, 'image', 12, NULL, 1 + g % 9, '<p>image comment ' || (1205 + g) || '</p>', ${at(
    110
  )} + g * interval '1 minute' FROM generate_series(1, 10) g;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt") VALUES
  (1220, 'image', 12, 1200, 1, '<p>the viewer''s own reply</p>', ${at(130)}),
  (1221, 'image', 12, 1220, 4, '<p>depth two</p>', ${at(131)}),
  (1222, 'image', 12, 1221, 2, '<p>depth three</p>', ${at(132)}),
  (1223, 'image', 12, 1200, 9, '<p>a second reply</p>', ${at(133)}),
  (1230, 'image', 12, NULL, 2, '<p>same millisecond, first</p>', '2025-01-01 02:00:00.500100+00'),
  (1231, 'image', 12, NULL, 3, '<p>same millisecond, second</p>', '2025-01-01 02:00:00.500900+00');
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "pinnedAt", "deletedAt") VALUES
  (1240, 'image', 12, NULL, 4, '', ${at(140)}, ${at(141)}, ${DELETED});
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt") VALUES
  (1241, 'image', 12, 1240, 2, '<p>under a deleted pinned comment</p>', ${at(142)});
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction) VALUES
  (1200, 1, 'Like'), (1201, 1, 'Cry'), (1201, 2, 'Heart'), (1220, 1, 'Laugh'), (1201, 4, 'Heart');
UPDATE "CommentV3" SET "reactionCount" = 1 WHERE id IN (1200, 1220);
UPDATE "CommentV3" SET "reactionCount" = 3 WHERE id = 1201;
UPDATE "CommentV3" SET "reactionCount" = 2 WHERE id IN (1208, 1230, 1231);

INSERT INTO "CommentTopic"("entityType", "entityId", locked) VALUES ('model', 3, true);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", hidden, "tosViolation", locked) VALUES
  (1300, 'model', 3, NULL, 2, '<p>a model comment</p>', ${at(200)}, false, false, false),
  (1301, 'model', 3, NULL, 3, '<p>hidden by the owner</p>', ${at(201)}, true, false, false),
  (1302, 'model', 3, NULL, 4, '<p>hidden and removed</p>', ${at(202)}, true, true, false),
  (1303, 'model', 3, NULL, 9, '<p>locked</p>', ${at(203)}, false, false, true),
  (1304, 'model', 3, NULL, 6, '<p>hidden, by the excluded user</p>', ${at(
    204
  )}, true, false, false);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", hidden) VALUES
  (1310, 'model', 3, 1300, 4, '<p>a hidden reply still shows</p>', ${at(210)}, true),
  (1311, 'model', 3, 1301, 2, '<p>under the hidden one</p>', ${at(211)}, false);
-- Post 40 (owned by user 7): a pinned, a hidden (folded in on a post) and a removed comment, one by
-- each excluded kind of user, the owner's own, a reply (no reply levels open on a post), and enough
-- more for a second page. Post 41 holds one comment, post 44's thread is locked.
INSERT INTO "Post" VALUES (40), (41), (44);
INSERT INTO "CommentTopic"("entityType", "entityId", locked) VALUES ('post', 40, false), ('post', 41, false), ('post', 44, true);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt", "pinnedAt", hidden, "tosViolation") VALUES
  (1400, 'post', 40, NULL, 2, '<p>first on the post</p>', ${at(400)}, NULL, false, false),
  (1401, 'post', 40, NULL, 3, '<p>pinned on the post</p>', ${at(401)}, ${at(410)}, false, false),
  (1402, 'post', 40, NULL, 4, '<p>hidden on the post</p>', ${at(402)}, NULL, true, false),
  (1403, 'post', 40, NULL, 6, '<p>by the hidden user</p>', ${at(403)}, NULL, false, false),
  (1404, 'post', 40, NULL, 8, '<p>by the blocked user</p>', ${at(404)}, NULL, false, false),
  (1405, 'post', 40, NULL, 9, '<p>removed on the post</p>', ${at(405)}, NULL, false, true),
  (1406, 'post', 40, NULL, 7, '<p>by the post owner</p>', ${at(406)}, NULL, false, false);
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt")
  SELECT 1406 + g, 'post', 40, NULL, 1 + g % 5, '<p>post comment ' || (1406 + g) || '</p>', ${at(
    420
  )} + g * interval '1 minute' FROM generate_series(1, 12) g;
INSERT INTO "CommentV3"(id, "entityType", "entityId", "parentId", "userId", content, "createdAt") VALUES
  (1430, 'post', 40, 1400, 9, '<p>a reply on the post</p>', ${at(440)}),
  (1450, 'post', 41, NULL, 2, '<p>on an unpublished post</p>', ${at(450)}),
  (1460, 'post', 44, NULL, 3, '<p>on a locked post thread</p>', ${at(460)});
INSERT INTO "CommentV3Reaction"("commentId", "userId", reaction) VALUES
  (1400, 1, 'Heart'), (1400, 3, 'Like'), (1406, 2, 'Laugh');
UPDATE "CommentV3" SET "reactionCount" = 2 WHERE id = 1400;
UPDATE "CommentV3" SET "reactionCount" = 1 WHERE id = 1406;
-- Pinned replies: they lead their parent's replies, and a parent's next-page cursor skips them.
UPDATE "CommentV3" SET "pinnedAt" = ${at(300)} WHERE id IN (105, 1223);
-- Fixed, so the recorded rows do not move from run to run (the column defaults to now()).
UPDATE "CommentV3" SET "updatedAt" = "createdAt" + interval '90.000777 seconds';
`;

/** The seed both sides load: the read tests' fixture, the CommentV3 migrations, then DATA. */
export const goldenSeed = () =>
  [
    '-- Written by apps/feed-go/testdata/golden/gen-comment-section.mjs; do not edit.',
    FIXTURE,
    migration('20261110120000_comment_v3_schema'),
    migration('20271114120000_comment_v3_metadata'),
    DATA,
  ].join('\n');

const reader: CommentV3Viewer = { userId: 1, isModerator: false, excludedUserIds: [6] };
const twoExcluded: CommentV3Viewer = { userId: 1, isModerator: false, excludedUserIds: [6, 4] };
const moderator: CommentV3Viewer = { userId: 9, isModerator: true, excludedUserIds: [] };
const signedOut: CommentV3Viewer = { isModerator: false, excludedUserIds: [] };

const ARTICLE = { entityType: 'article', entityId: 10 };
const IMAGE = { entityType: 'image', entityId: 12 };
const MODEL = { entityType: 'model', entityId: 3 };

const base: SectionOptions = {
  sort: ThreadSort.Oldest,
  replyDepth: 10,
  budget: 12,
  repliesPerRoot: 10,
  repliesPerParent: 5,
};
const onImage: SectionOptions = { ...base, replyDepth: 2, budget: 10 };
const onModel: SectionOptions = { ...base, replyDepth: 1, budget: 8 };

type Entity = { entityType: string; entityId: number };
export type GoldenCase =
  | {
      name: string;
      call: 'section';
      entity: Entity;
      viewer: CommentV3Viewer;
      options: SectionOptions;
      /** Takes `cursor` from this earlier case's `nextCursor`. */
      cursorFrom?: string;
    }
  | { name: string; call: 'count'; entity: Entity; viewer: CommentV3Viewer }
  | { name: string; call: 'lock'; entity: Entity };

const section = (
  name: string,
  entity: Entity,
  viewer: CommentV3Viewer,
  options: SectionOptions,
  cursorFrom?: string
): GoldenCase => ({ name, call: 'section', entity, viewer, options, cursorFrom });

export const GOLDEN_CASES: GoldenCase[] = [
  section('article-oldest-budget-12', ARTICLE, reader, base),
  section('article-oldest-budget-12-page-2', ARTICLE, reader, base, 'article-oldest-budget-12'),
  section('article-newest-budget-5', ARTICLE, reader, {
    ...base,
    sort: ThreadSort.Newest,
    budget: 5,
  }),
  section(
    'article-newest-budget-5-page-2',
    ARTICLE,
    reader,
    { ...base, sort: ThreadSort.Newest, budget: 5 },
    'article-newest-budget-5'
  ),
  section('article-reactions-budget-4', ARTICLE, reader, {
    ...base,
    sort: ThreadSort.MostReactions,
    budget: 4,
  }),
  section(
    'article-reactions-budget-4-page-2',
    ARTICLE,
    reader,
    { ...base, sort: ThreadSort.MostReactions, budget: 4 },
    'article-reactions-budget-4'
  ),
  section('article-moderator', ARTICLE, moderator, { ...base, budget: 100 }),
  section('article-signed-out', ARTICLE, signedOut, { ...base, budget: 100 }),
  section('article-two-excluded', ARTICLE, twoExcluded, { ...base, budget: 100 }),
  section('article-hidden-exclude', ARTICLE, reader, { ...base, budget: 100, hidden: 'exclude' }),
  section('article-hidden-only', ARTICLE, reader, { ...base, budget: 100, hidden: 'only' }),
  section('article-budget-2', ARTICLE, reader, { ...base, budget: 2 }),
  section('article-depth-0', ARTICLE, reader, { ...base, replyDepth: 0 }),
  section('article-per-root-7', ARTICLE, reader, { ...base, budget: 100, repliesPerRoot: 7 }),
  section('article-cursor-start', ARTICLE, reader, { ...base, budget: 100, cursor: 'start' }),
  section('article-cursor-millisecond', ARTICLE, reader, {
    ...base,
    budget: 100,
    cursor: '2025-01-01T00:02:00.123Z_200',
  }),
  section('article-cursor-reactions-literal', ARTICLE, moderator, {
    ...base,
    sort: ThreadSort.MostReactions,
    budget: 100,
    cursor: '3_800',
  }),
  section('article-newest-cursor-millisecond', ARTICLE, reader, {
    ...base,
    sort: ThreadSort.Newest,
    budget: 100,
    cursor: '2025-01-01T00:08:00.123Z_800',
  }),
  section('article-pinned-reply-per-parent-2', ARTICLE, reader, {
    ...base,
    budget: 100,
    repliesPerParent: 2,
  }),
  section('article-pinned-reply-only', ARTICLE, reader, {
    ...base,
    budget: 100,
    repliesPerParent: 1,
  }),
  section('article-cursor-garbage', ARTICLE, reader, { ...base, cursor: 'garbage' }),
  section('article-cursor-no-such-date', ARTICLE, reader, {
    ...base,
    cursor: '2025-02-30T00:00:00.000000Z_1',
  }),
  section('article-empty', { entityType: 'article', entityId: 3 }, reader, base),
  section('image-oldest', IMAGE, reader, onImage),
  section('image-oldest-page-2', IMAGE, reader, onImage, 'image-oldest'),
  section('image-oldest-page-3', IMAGE, reader, onImage, 'image-oldest-page-2'),
  section('image-newest-signed-out', IMAGE, signedOut, { ...onImage, sort: ThreadSort.Newest }),
  section('image-reactions', IMAGE, reader, { ...onImage, sort: ThreadSort.MostReactions }),
  section('image-moderator', IMAGE, moderator, { ...onImage, budget: 100 }),
  // The handler's own options: the reply caps unset, so Node's defaults apply.
  section('image-handler-defaults', IMAGE, reader, {
    sort: ThreadSort.Oldest,
    replyDepth: 2,
    budget: 10,
  }),
  section('model-hidden-exclude', MODEL, reader, { ...onModel, hidden: 'exclude' }),
  section('model-hidden-only', MODEL, reader, { ...onModel, hidden: 'only' }),
  section('model-hidden-only-moderator', MODEL, moderator, { ...onModel, hidden: 'only' }),
  { name: 'count-article-reader', call: 'count', entity: ARTICLE, viewer: reader },
  { name: 'count-article-moderator', call: 'count', entity: ARTICLE, viewer: moderator },
  { name: 'count-article-signed-out', call: 'count', entity: ARTICLE, viewer: signedOut },
  { name: 'count-model-reader', call: 'count', entity: MODEL, viewer: reader },
  { name: 'count-model-moderator', call: 'count', entity: MODEL, viewer: moderator },
  { name: 'lock-article', call: 'lock', entity: ARTICLE },
  { name: 'lock-model', call: 'lock', entity: MODEL },
  { name: 'lock-image-no-topic', call: 'lock', entity: { entityType: 'image', entityId: 13 } },
];

export type RecordedQuery = {
  /** Index into `GoldenFile.statements`: the SQL text, as Kysely compiled it. */
  statement: number;
  parameters: unknown[];
  columns: string[];
  rows: unknown[][];
};
export type GoldenResult = {
  name: string;
  call: GoldenCase['call'];
  entity: Entity;
  viewer?: CommentV3Viewer;
  options?: SectionOptions;
  queries: RecordedQuery[];
  result?: unknown;
  error?: string;
};
export type GoldenFile = { statements: string[]; cases: GoldenResult[] };

/** A row value as JSON carries it: a Date as its ISO string, a bigint as a number. */
const plain = (v: unknown): unknown =>
  v instanceof Date ? v.toISOString() : typeof v === 'bigint' ? Number(v) : v;

/** A Kysely over PGlite that records every statement it runs. */
export function recordingDb(pg: PGlite, log: RecordedQuery[], statements: string[]): CommentV3Db {
  const connection: DatabaseConnection = {
    async executeQuery(compiled) {
      const result = await pg.query<Record<string, unknown>>(
        compiled.sql,
        compiled.parameters as unknown[]
      );
      const columns = result.fields.map((f) => f.name);
      let statement = statements.indexOf(compiled.sql);
      if (statement < 0) statement = statements.push(compiled.sql) - 1;
      log.push({
        statement,
        parameters: compiled.parameters.map(plain),
        columns,
        rows: result.rows.map((r) => columns.map((c) => plain(r[c]))),
      });
      return { rows: result.rows as never[], numAffectedRows: BigInt(result.affectedRows ?? 0) };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not used');
    },
  };
  const noop = async () => undefined;
  const dialect: Dialect = {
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
  return new Kysely({ dialect }) as unknown as CommentV3Db;
}

/** Runs every case on a PGlite already holding the seed, in order. JSON-ready. */
export async function runGoldenCases(pg: PGlite): Promise<GoldenFile> {
  const out: GoldenResult[] = [];
  const statements: string[] = [];
  const nextCursorOf = new Map<string, string | null>();
  for (const c of GOLDEN_CASES) {
    const queries: RecordedQuery[] = [];
    const db = recordingDb(pg, queries, statements);
    const record: GoldenResult = { name: c.name, call: c.call, entity: c.entity, queries };
    const options = c.call === 'section' ? { ...c.options } : undefined;
    if (c.call === 'section' && c.cursorFrom) {
      // Outside the try: a case that lost its next page is a broken fixture, never a recorded error.
      const cursor = nextCursorOf.get(c.cursorFrom);
      if (!cursor) throw new Error(`${c.name}: ${c.cursorFrom} has no next page`);
      options!.cursor = cursor;
    }
    try {
      if (c.call === 'section' && options) {
        record.viewer = c.viewer;
        record.options = options;
        const page = await getCommentSection(db, c.entity, c.viewer, options);
        nextCursorOf.set(c.name, page.nextCursor);
        record.result = JSON.parse(JSON.stringify(page));
      } else if (c.call === 'count') {
        record.viewer = c.viewer;
        record.result = await countSectionComments(db, c.entity, c.viewer);
      } else {
        record.result = await getCommentLock(db, c.entity);
      }
    } catch (e) {
      record.error = (e as Error).message;
    }
    out.push(record);
  }
  return { statements, cases: out };
}
