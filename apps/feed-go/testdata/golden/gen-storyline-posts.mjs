// Generates storyline-posts/: Node's answer to `storyline.getForPosts` (getStorylinesForPosts,
// src/server/services/storyline.service.ts) for a signed-in viewer who is not a moderator, the level it
// is called with, the statements it sends with `kysely-hot-reads-8` on (the four Kysely reads of
// readStorylineChaptersForPostsViaKysely, then getParticipatingStorylineIds' statement), and the
// viewer's hidden-preferences hash it reads (DESIGN.md §29).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the hash fields, as packages/civitai-redis/src/client.ts
//     writes them), the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs);
//   - transcribed: the statements' text as Kysely and Prisma.sql write them, the chapter read's row
//     assembly, the router's level (applyDomainFeature, storylineReaderLevel), isStorylineHidden,
//     getParticipatingStorylineIds' selection, isStorylineOutsideLevel, storylineCeiling,
//     storylineLevelAllowed and the loop.
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/storyline-for-posts.feed-go-golden.test.ts runs the real middleware
// level functions, storylineReaderLevel and getStorylinesForPosts over each fixture's rows and hash and
// requires the level, the statements it sends (text and arguments) and the value it returns (superjson
// and devalue bytes) to equal the fixture's. internal/server/storylineposts_golden_test.go requires
// feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-storyline-posts.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'storyline-posts');
const superjson = (await importDep('superjson')).default;

const NOW = '2026-12-04T10:00:00.000Z';
const VIEWER = 7001;
const PUBLISHED = '2026-11-01T00:00:00.000Z';

// Levels (NsfwLevel) and the browsing-level flags.
const PG = 1;
const PG13 = 2;
const R = 4;
const X = 8;
const XXX = 16;
const BLOCKED = 32;
const ALL = PG | PG13 | R | X | XXX;
const SFW = PG | PG13;
const PUBLIC = PG;
const MINOR_CEILING = PG13;

// The hosts the fixtures are served on, and the features createContext reads off each (the Go test's
// host colors: green is the SFW domain, blue and red allow mature content).
const HOSTS = {
  blue: { host: 'blue.example.test', canViewNsfw: true, isGreen: false },
  red: { host: 'red.example.test', canViewNsfw: true, isGreen: false },
  green: { host: 'green.example.test', canViewNsfw: false, isGreen: true },
};

// ---- the statements ---------------------------------------------------------------------------------

const inList = (ids, first) => `(${ids.map((_, i) => `$${first + i}`).join(', ')})`;

const statement = {
  chapters: (postIds) => ({
    sql:
      'select "StorylineChapter"."id", "StorylineChapter"."postId", "StorylineChapter"."depth", "StorylineChapter"."removedAt", "StorylineChapter"."storylineId" from "StorylineChapter" where "StorylineChapter"."postId" in ' +
      inList(postIds, 1),
    args: [...postIds],
  }),
  storylines: (ids) => ({
    sql:
      'select "Storyline"."id", "Storyline"."title", "Storyline"."userId", "Storyline"."maxNsfwLevel", "Storyline"."minorByScan", "Storyline"."tosViolation", "Storyline"."nsfwLevel", "Storyline"."moderatorNsfwLevel", "User"."bannedAt" as "ownerBannedAt", "User"."deletedAt" as "ownerDeletedAt" from "Storyline" inner join "User" on "User"."id" = "Storyline"."userId" where "Storyline"."id" in ' +
      inList(ids, 1),
    args: [...ids],
  }),
  roots: (ids) => ({
    sql:
      'select "StorylineChapter"."id", "StorylineChapter"."postId", "StorylineChapter"."removedAt", "StorylineChapter"."storylineId" from "StorylineChapter" where "StorylineChapter"."depth" = $1 and "StorylineChapter"."storylineId" in ' +
      inList(ids, 2),
    args: [0, ...ids],
  }),
  posts: (ids) => ({
    sql:
      'select "Post"."id", "Post"."nsfwLevel", "Post"."userId", "Post"."tosViolation", "Post"."publishedAt", "User"."bannedAt" as "authorBannedAt", "User"."deletedAt" as "authorDeletedAt" from "Post" inner join "User" on "User"."id" = "Post"."userId" where "Post"."id" in ' +
      inList(ids, 1),
    args: [...ids],
  }),
  // getParticipatingStorylineIds: Prisma.sql, the viewer bound at both uses, the ids one array value.
  participating: (ids, viewerId) => ({
    sql: `
    SELECT t.id AS "storylineId" FROM unnest($1::int[]) AS t(id)
    WHERE (EXISTS (
    SELECT 1 FROM "StorylineCollaborator" psc
    WHERE psc."storylineId" = t.id AND psc."userId" = $2
      AND psc."acceptedAt" IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM "StorylineChapter" psch
    WHERE psch."storylineId" = t.id AND psch."userId" = $3
      AND psch."removedAt" IS NULL AND EXISTS (
    SELECT 1 FROM "Post" pp WHERE pp.id = psch."postId" AND pp."tosViolation" = false
  )
  ))
  `,
    args: [ids, viewerId, viewerId],
  }),
};

const uniq = (xs) => [...new Set(xs)];

// ---- the level (applyDomainFeature, then storylineReaderLevel), for a non-moderator session --------

function readerLevel(requested, features, user) {
  let level = requested;
  // stripBlockedForNonModerator
  if (level !== undefined) level = level & ALL;
  // requestDomainBrowsingLevelCap (signed in): PG/PG13 where NSFW is not viewable, else none.
  const cap = features.canViewNsfw ? undefined : SFW;
  const clamp = (v) => (v ?? 0) & cap || cap;
  if (cap !== undefined) level = clamp(level);
  // resolveRequestBrowsingLevels: the saved level (getServerBrowsingLevel) when none was sent.
  if (level === undefined) {
    const saved = user.browsingLevel ? user.browsingLevel & ALL : user.browsingLevel;
    level = !features.canViewNsfw ? SFW : user.showNsfw && saved ? saved : PUBLIC;
  }
  if (cap !== undefined) level = clamp(level);
  // viewerBrowsingLevel
  return features.isGreen ? level & SFW : level;
}

// ---- the service ------------------------------------------------------------------------------------

const removedChapter = (post, removed) =>
  removed || post.tosViolation || !!post.user.bannedAt || !!post.user.deletedAt;

function rootHiddenReason(root, now) {
  if (!root) return null;
  const post = root.post;
  if (!post || removedChapter(post, !!root.removedAt) || post.nsfwLevel === BLOCKED)
    return 'removed';
  if (!post.publishedAt || !(new Date(post.publishedAt) < now)) return 'unpublished';
  if (!post.nsfwLevel) return 'pendingRating';
  return null;
}

const outside = (nsfwLevel, browsingLevel) => nsfwLevel !== 0 && (nsfwLevel & browsingLevel) === 0;
const raise = (level, floor) => (!level || !floor ? level : level & ~(floor - 1) || floor);
const rootLevel = (level) => (level === BLOCKED ? 0 : level ?? 0);
const ceiling = (s) => (s.minorByScan ? Math.min(s.maxNsfwLevel, MINOR_CEILING) : s.maxNsfwLevel);
const severity = [BLOCKED, XXX, X, R, PG13, PG];
function levelAllowed(postLevel, maxNsfwLevel) {
  if (!postLevel) return false;
  const highest = severity.find((bit) => (postLevel & bit) !== 0) ?? 0;
  if (!highest || highest === BLOCKED) return false;
  return highest <= maxNsfwLevel;
}

/** readStorylineChaptersForPostsViaKysely over the fixture's tables; the statements it sends. */
function readChapters(spec, statements) {
  const postIds = spec.input.postIds;
  const st = statement.chapters(postIds);
  const chapterRows = spec.chapters.filter((c) => postIds.includes(c.postId));
  statements.push({ name: 'chapters', ...st, rows: chapterRows });
  if (!chapterRows.length) return [];
  const storylineIds = uniq(chapterRows.map((c) => c.storylineId));
  const storylineRows = spec.storylines.filter((s) => storylineIds.includes(s.id));
  const rootRows = spec.roots.filter((r) => storylineIds.includes(r.storylineId));
  statements.push({
    name: 'storylines',
    ...statement.storylines(storylineIds),
    rows: storylineRows,
  });
  statements.push({ name: 'roots', ...statement.roots(storylineIds), rows: rootRows });
  const readPostIds = uniq(
    [...chapterRows.map((c) => c.postId), ...rootRows.map((r) => r.postId)].filter(
      (id) => id != null
    )
  );
  const postRows = spec.posts.filter((p) => readPostIds.includes(p.id));
  if (readPostIds.length)
    statements.push({ name: 'posts', ...statement.posts(readPostIds), rows: postRows });
  const postById = new Map(postRows.map((p) => [p.id, p]));
  const storylineById = new Map(storylineRows.map((s) => [s.id, s]));
  const rootBy = new Map(rootRows.map((r) => [r.storylineId, r]));
  const asPost = (p) =>
    p && {
      nsfwLevel: p.nsfwLevel,
      userId: p.userId,
      tosViolation: p.tosViolation,
      publishedAt: p.publishedAt,
      user: { bannedAt: p.authorBannedAt, deletedAt: p.authorDeletedAt },
    };
  return chapterRows.flatMap((c) => {
    const s = storylineById.get(c.storylineId);
    if (!s) return [];
    const root = rootBy.get(c.storylineId);
    return [
      {
        id: c.id,
        postId: c.postId,
        depth: c.depth,
        removedAt: c.removedAt,
        post: c.postId != null ? asPost(postById.get(c.postId)) ?? null : null,
        storyline: {
          ...s,
          user: { bannedAt: s.ownerBannedAt, deletedAt: s.ownerDeletedAt },
          chapters: root
            ? [
                {
                  ...root,
                  post: root.postId != null ? asPost(postById.get(root.postId)) ?? null : null,
                },
              ]
            : [],
        },
      },
    ];
  });
}

function getStorylinesForPosts(spec, level, now, statements) {
  const postIds = spec.input.postIds;
  if (!postIds.length) return {};
  const chapters = readChapters(spec, statements);
  const blocked = new Set([
    ...spec.viewer.hidden,
    ...spec.viewer.blockedBy,
    ...spec.viewer.blocked,
  ]);
  const candidates = uniq(
    chapters
      .map((c) => c.storyline)
      .filter((s) => s.userId !== VIEWER && rootHiddenReason(s.chapters[0], now))
      .map((s) => s.id)
  );
  const participating = new Set();
  if (candidates.length) {
    const rows = (spec.participating ?? []).filter((id) => candidates.includes(id));
    statements.push({
      name: 'participating',
      ...statement.participating(candidates, VIEWER),
      rows: rows.map((storylineId) => ({ storylineId })),
    });
    for (const id of rows) participating.add(id);
  }
  const byPost = {};
  for (const c of chapters) {
    if (c.postId == null || !c.post) continue;
    if (removedChapter(c.post, !!c.removedAt)) continue;
    const s = c.storyline;
    if (s.userId !== VIEWER) {
      const hidden =
        !s.chapters.length ||
        s.tosViolation ||
        !!s.user.bannedAt ||
        !!s.user.deletedAt ||
        blocked.has(s.userId) ||
        (!!rootHiddenReason(s.chapters[0], now) && !participating.has(s.id));
      if (hidden) continue;
      const storyLevel = raise(
        rootLevel(s.chapters[0]?.post?.nsfwLevel) || s.maxNsfwLevel,
        s.moderatorNsfwLevel ?? s.nsfwLevel
      );
      if (outside(storyLevel, level)) continue;
    }
    const isAuthor = VIEWER === c.post.userId;
    if (
      !isAuthor &&
      (!c.post.nsfwLevel ||
        outside(c.post.nsfwLevel, level) ||
        !levelAllowed(c.post.nsfwLevel, ceiling(s)))
    )
      continue;
    byPost[c.postId] = { chapterId: c.id, depth: c.depth, storylineId: s.id, title: s.title };
  }
  return byPost;
}

// ---- the tables -------------------------------------------------------------------------------------

const ch = (id, postId, depth, storylineId, removedAt = null) => ({
  id,
  postId,
  depth,
  removedAt,
  storylineId,
});
const sl = (id, userId, title, maxNsfwLevel, o = {}) => ({
  id,
  title,
  userId,
  maxNsfwLevel,
  minorByScan: o.minorByScan ?? false,
  tosViolation: o.tosViolation ?? false,
  nsfwLevel: o.nsfwLevel ?? PG,
  moderatorNsfwLevel: o.moderatorNsfwLevel ?? null,
  ownerBannedAt: o.ownerBannedAt ?? null,
  ownerDeletedAt: o.ownerDeletedAt ?? null,
});
const rt = (id, postId, storylineId, removedAt = null) => ({ id, postId, removedAt, storylineId });
const po = (id, nsfwLevel, userId, o = {}) => ({
  id,
  nsfwLevel,
  userId,
  tosViolation: o.tosViolation ?? false,
  publishedAt: o.publishedAt === undefined ? PUBLISHED : o.publishedAt,
  authorBannedAt: o.authorBannedAt ?? null,
  authorDeletedAt: o.authorDeletedAt ?? null,
});
const viewer = (o = {}) => ({
  hidden: o.hidden ?? [9801],
  blockedBy: o.blockedBy ?? [9802],
  blocked: o.blocked ?? [9803],
  browsingLevel: o.browsingLevel ?? ALL,
  showNsfw: o.showNsfw ?? true,
});
const empty = { chapters: [], storylines: [], roots: [], posts: [] };

const fixtures = [
  {
    // No post is a chapter: the one statement Node sends, and `{}`. The hash is read by Node, not here.
    name: 'no-chapters',
    host: 'blue',
    input: { postIds: [501, 502], browsingLevel: ALL },
    viewer: viewer(),
    ...empty,
  },
  {
    // No ids: `{}` before anything is read.
    name: 'no-ids',
    host: 'blue',
    input: { postIds: [], browsingLevel: ALL },
    viewer: viewer(),
    ...empty,
  },
  {
    // Three chapters in two storylines, one a chapter 1 itself; ids out of order and one twice (bound
    // twice), a post that is no chapter. The answer is ascending.
    name: 'visible-ordered',
    host: 'blue',
    input: { postIds: [612, 611, 613, 699, 611], browsingLevel: ALL },
    viewer: viewer(),
    chapters: [ch(6102, 612, 2, 61), ch(6101, 611, 1, 61), ch(6203, 613, 0, 62)],
    storylines: [sl(61, 9001, 'The Long Road', XXX), sl(62, 9002, 'Second "Story" — ünïcode', R)],
    roots: [rt(6100, 610, 61), rt(6203, 613, 62)],
    posts: [po(611, PG, 9003), po(612, PG13, 9001), po(613, R, 9002), po(610, PG, 9001)],
  },
  {
    // Every reason a chapter is left out but the levels: a removed chapter, a taken-down post, a banned
    // post author, a missing post, a storyline taken down, its owner deleted, its owner banned (chapter
    // 1 by someone else, so only the owner's ban hides it), blocked by the viewer, blocking the viewer,
    // hidden by the viewer, a storyline with no chapter 1, and one gone between statements. Post 710 is
    // the control that is shown.
    name: 'removed-and-hidden',
    host: 'blue',
    input: {
      postIds: [701, 702, 703, 704, 705, 706, 707, 708, 709, 710, 711, 712, 713],
      browsingLevel: ALL,
    },
    viewer: viewer({ hidden: [9105], blockedBy: [9107], blocked: [9104] }),
    chapters: [
      ch(7001, 701, 1, 71, '2026-12-01T00:00:00.000Z'),
      ch(7002, 702, 1, 71),
      ch(7003, 703, 1, 71),
      ch(7004, 704, 1, 72),
      ch(7005, 705, 1, 73),
      ch(7006, 706, 1, 74),
      ch(7007, 707, 1, 75),
      ch(7008, 708, 1, 76),
      ch(7009, 709, 1, 71),
      ch(7010, 710, 2, 71),
      ch(7011, 711, 1, 77),
      ch(7012, 712, 1, 78),
      ch(7013, 713, 1, 79),
    ],
    storylines: [
      sl(71, 9101, 'Seventy-one', XXX),
      sl(72, 9102, 'Taken down', XXX, { tosViolation: true }),
      sl(73, 9103, 'Owner gone', XXX, { ownerDeletedAt: '2026-11-20T00:00:00.000Z' }),
      sl(74, 9104, 'Owner blocked', XXX),
      sl(75, 9105, 'Owner hidden', XXX),
      sl(76, 9106, 'No chapter one', XXX),
      sl(77, 9107, 'Owner blocks viewer', XXX),
      sl(79, 9109, 'Owner banned', XXX, { ownerBannedAt: '2026-11-25T00:00:00.000Z' }),
    ],
    roots: [
      rt(7100, 7100, 71),
      rt(7200, 7200, 72),
      rt(7300, 7300, 73),
      rt(7400, 7400, 74),
      rt(7500, 7500, 75),
      rt(7700, 7700, 77),
      rt(7800, 7800, 78),
      rt(7900, 7900, 79),
    ],
    posts: [
      po(701, PG, 9201),
      po(702, PG, 9201, { tosViolation: true }),
      po(703, PG, 9202, { authorBannedAt: '2026-11-15T00:00:00.000Z' }),
      po(704, PG, 9201),
      po(705, PG, 9201),
      po(706, PG, 9201),
      po(707, PG, 9201),
      po(708, PG, 9201),
      po(710, PG, 9201),
      po(711, PG, 9201),
      po(712, PG, 9201),
      po(713, PG, 9201),
      po(7100, PG, 9101),
      po(7200, PG, 9102),
      po(7300, PG, 9103),
      po(7400, PG, 9104),
      po(7500, PG, 9105),
      po(7700, PG, 9107),
      po(7800, PG, 9108),
      po(7900, PG, 9110),
    ],
  },
  {
    // The reader's level (PG and PG13 sent): a post outside it, an unrated post, a story whose chapter 1
    // is outside it, one whose title rating raises it outside, one whose title rating keeps it inside,
    // the viewer's own post outside it (told), and a story the viewer owns rated outside it (told).
    name: 'levels',
    host: 'blue',
    input: { postIds: [801, 802, 803, 804, 806, 807, 808, 811], browsingLevel: SFW },
    viewer: viewer(),
    chapters: [
      ch(8001, 801, 1, 81),
      ch(8002, 802, 2, 81),
      ch(8003, 803, 3, 81),
      ch(8004, 804, 1, 82),
      ch(8006, 806, 1, 84),
      ch(8007, 807, 1, 85),
      ch(8008, 808, 4, 81),
      ch(8011, 811, 1, 87),
    ],
    storylines: [
      sl(81, 9301, 'Eighty-one', XXX),
      sl(82, 9302, 'Rated X at the start', XXX),
      sl(84, 9304, 'Moderator rated R', XXX, { moderatorNsfwLevel: R }),
      sl(85, 9305, 'Title PG13', XXX, { nsfwLevel: PG13 }),
      sl(87, VIEWER, 'The viewer’s own', XXX),
    ],
    roots: [
      rt(8100, 8100, 81),
      rt(8200, 8200, 82),
      rt(8400, 8400, 84),
      rt(8500, 8500, 85),
      rt(8700, 8700, 87),
    ],
    posts: [
      po(801, R, 9401),
      po(802, PG, 9401),
      po(803, 0, 9401),
      po(804, PG, 9401),
      po(806, PG, 9401),
      po(807, PG, 9401),
      po(808, R, VIEWER),
      po(811, PG, 9401),
      po(8100, PG, 9301),
      po(8200, X, 9302),
      po(8400, PG, 9304),
      po(8500, PG, 9305),
      po(8700, XXX, VIEWER),
    ],
  },
  {
    // The storyline's ceiling (every level read): a minor-flagged storyline held to PG13 (an R post out,
    // a PG13 post in), a post whose most severe image is above the ceiling, one holding Blocked, one at
    // the ceiling, and one of a level no rating names.
    name: 'ceilings',
    host: 'red',
    input: { postIds: [901, 902, 903, 904, 905, 906], browsingLevel: ALL },
    viewer: viewer(),
    chapters: [
      ch(9001, 901, 1, 91),
      ch(9002, 902, 2, 91),
      ch(9003, 903, 1, 92),
      ch(9004, 904, 2, 92),
      ch(9005, 905, 3, 92),
      ch(9006, 906, 4, 92),
    ],
    storylines: [
      sl(91, 9501, 'Minor-flagged', XXX, { minorByScan: true }),
      sl(92, 9502, 'Rated R', R),
    ],
    roots: [rt(9100, 9100, 91), rt(9200, 9200, 92)],
    posts: [
      po(901, R, 9601),
      po(902, PG13, 9601),
      po(903, X | PG, 9601),
      po(904, BLOCKED | PG, 9601),
      po(905, R, 9601),
      po(906, 64, 9601),
      po(9100, PG, 9501),
      po(9200, PG, 9502),
    ],
  },
  {
    // Chapter 1 hides its storyline: unpublished (the viewer participates: shown), unrated (not:
    // hidden), published after now (hidden), removed in the viewer's own storyline (not asked about:
    // shown), Blocked (participates: shown, the story judged at its ceiling), its post gone (hidden).
    name: 'root-hidden-participating',
    host: 'blue',
    input: { postIds: [1001, 1002, 1003, 1004, 1005, 1006], browsingLevel: ALL },
    viewer: viewer(),
    chapters: [
      ch(10001, 1001, 1, 101),
      ch(10002, 1002, 1, 102),
      ch(10003, 1003, 1, 103),
      ch(10004, 1004, 1, 104),
      ch(10005, 1005, 1, 105),
      ch(10006, 1006, 1, 106),
    ],
    storylines: [
      sl(101, 9701, 'Draft start', XXX),
      sl(102, 9702, 'Unrated start', XXX),
      sl(103, 9703, 'Scheduled start', XXX),
      sl(104, VIEWER, 'Own, start removed', XXX),
      sl(105, 9705, 'Blocked start', R),
      sl(106, 9706, 'Start deleted', XXX),
    ],
    roots: [
      rt(10100, 10100, 101),
      rt(10200, 10200, 102),
      rt(10300, 10300, 103),
      rt(10400, 10400, 104, '2026-11-30T00:00:00.000Z'),
      rt(10500, 10500, 105),
      rt(10600, null, 106),
    ],
    participating: [101, 105],
    posts: [
      po(1001, PG, 9801),
      po(1002, PG, 9801),
      po(1003, PG, 9801),
      po(1004, PG, 9801),
      po(1005, PG, 9801),
      po(1006, PG, 9801),
      po(10100, PG, 9701, { publishedAt: null }),
      po(10200, 0, 9702),
      po(10300, PG, 9703, { publishedAt: '2026-12-05T00:00:00.000Z' }),
      po(10400, PG, VIEWER),
      po(10500, BLOCKED, 9705),
      po(10600, PG, 9706),
    ],
  },
  {
    // No level sent where nothing caps it: the viewer's saved level (PG and PG13).
    name: 'level-absent-saved',
    host: 'blue',
    input: { postIds: [1101, 1102] },
    viewer: viewer({ browsingLevel: SFW, showNsfw: true }),
    chapters: [ch(11001, 1101, 1, 111), ch(11002, 1102, 2, 111)],
    storylines: [sl(111, 9901, 'Saved level', XXX)],
    roots: [rt(11100, 11100, 111)],
    posts: [po(1101, R, 9902), po(1102, PG13, 9902), po(11100, PG, 9901)],
  },
  {
    // The green domain: every level sent is held to PG and PG13.
    name: 'green-domain',
    host: 'green',
    input: { postIds: [1201, 1202], browsingLevel: ALL },
    viewer: viewer(),
    chapters: [ch(12001, 1201, 1, 121), ch(12002, 1202, 2, 121)],
    storylines: [sl(121, 9911, 'Green', XXX)],
    roots: [rt(12100, 12100, 121)],
    posts: [po(1201, R, 9912), po(1202, PG, 9912), po(12100, PG, 9911)],
  },
];

// The site's tRPC client adds `authed: true` to every signed-in browser's object input
// (authedCacheBypassLink, src/utils/trpc.ts); the schema strips it. `visible-ordered-authed` is visible-ordered asked with
// it, the input the Go transport's signed-in cohort sends: the same statements and the same answer.
{
  const base = fixtures.find((s) => s.name === 'visible-ordered');
  fixtures.push({
    ...base,
    name: 'visible-ordered-authed',
    input: { ...base.input, authed: true },
  });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const now = new Date(NOW);
for (const spec of fixtures) {
  const features = HOSTS[spec.host];
  const level = readerLevel(spec.input.browsingLevel, features, spec.viewer);
  const statements = [];
  const value = getStorylinesForPosts(spec, level, now, statements);
  const list = (ids) => ids.map((id) => ({ id, username: `user${id}` }));
  const fixture = {
    name: spec.name,
    now: NOW,
    request: {
      host: features.host,
      input: JSON.stringify({ json: spec.input }),
      viewer: {
        id: VIEWER,
        browsingLevel: spec.viewer.browsingLevel,
        showNsfw: spec.viewer.showNsfw,
      },
    },
    features: { canViewNsfw: features.canViewNsfw, isGreen: features.isGreen },
    redis: {
      hiddenPrefs: {
        key: `packed:user:${VIEWER}:hidden-prefs`,
        fields: {
          'hidden-users-5': packMarked(list(spec.viewer.hidden)),
          'blocked-by-users-2': packMarked(list(spec.viewer.blockedBy)),
          'blocked-users-2': packMarked(list(spec.viewer.blocked)),
        },
        lists: {
          hidden: spec.viewer.hidden,
          blockedBy: spec.viewer.blockedBy,
          blocked: spec.viewer.blocked,
        },
      },
    },
    expect: {
      level,
      statements,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
