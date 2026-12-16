// Generates votable-tags/: Node's answer to `tag.getVotableTags` for an image (getVotableTagsHandler
// over getVotableTags, src/server/services/tag.service.ts) for a signed-in session that is not a
// moderator, the statements it sends and the cache entries it reads, per fixture (DESIGN.md §31).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the cache entries and the hidden-preferences field, as
//     packages/civitai-redis/src/client.ts writes them), the repo's `superjson` and `devalue` (the two
//     response formats, devalue-body.mjs), and the image visibility statement's text, read from
//     comment-section-route/cases.json (written from the real assertImageVisibleToViewer);
//   - transcribed: the visibility statement's arguments for `{ id, userId, isModerator: false,
//     ownerSeesHeld: true, music }`, amIBlockedByUser over the blocked-by list, imageTagsCache's read
//     (a notFound marker no tags, a debounce marker or no key a lookup), listImageTagsForImages' and
//     listImageTagVotes' statements as Kysely compiles them, and getVotableTags' image branch (the
//     slice, the Rekognition filter, the rename, the vote merge, the filter).
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/votable-tags.feed-go-golden.test.ts runs the real handler over each
// fixture's entries and rows at its instant and requires the statements it sends (text and
// arguments), the NOT_FOUND it throws, and the value it returns (superjson and devalue bytes) to equal
// the fixture's. internal/server/votabletags_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-votable-tags.mjs
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked, revive } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'votable-tags');
const superjson = (await importDep('superjson')).default;

const KEY = 'packed:caches:image-tags';
const NOW = '2026-12-04T12:00:00.000Z';
const CACHED_AT = { $date: '2026-12-04T11:30:00.000Z' };
const VOTE_DURATION = 1000 * 60 * 60 * 24; // constants.tagVoting.voteDuration
const VIEWER = 7001;
const BLOCKED_BY_FIELD = 'blocked-by-users-2';
const ALWAYS_INCLUDE = ['anime', 'cartoon', 'comics', 'manga', 'man', 'woman', 'men', 'women'];

// ---- the statements ----------------------------------------------------------------------------------

// assertImageVisibleToViewer's statement, as the comment-section-route golden holds it (music on: no
// songs clause; off: `AND (i."type" != 'audio' OR i."userId" = $31)`).
const routeGolden = JSON.parse(
  readFileSync(join(HERE, 'comment-section-route', 'cases.json'), 'utf8')
);
const visibilityTexts = routeGolden.statements.filter((s) =>
  s.startsWith(
    '\n    SELECT i.id, i."userId", i."nsfwLevel", i."postId", i.ingestion::text AS ingestion,'
  )
);
const visibilityText = (music) => {
  const found = visibilityTexts.filter((s) => s.includes(`i."type" != 'audio'`) !== music);
  if (found.length !== 1)
    throw new Error(`${found.length} visibility statements for music=${music}`);
  return found[0];
};

// imageVisibilityConditions' arguments for a session that is not a moderator (ownerSeesHeld true).
function visibilityStatement(imageId, viewerId, music) {
  const v = viewerId;
  const args = [
    imageId,
    v,
    'Scanned',
    'Blocked',
    'NotFound',
    'Error',
    'Knights Vote',
    'permanent',
    'permanent',
    v,
    v,
    v,
    v,
    v,
    v,
    v,
    v,
    v,
    32,
    v,
    v,
    v,
    'csam',
    'minor',
    v,
    4,
    v,
    v,
    60,
    v,
  ];
  if (!music) args.push(v);
  return { sql: visibilityText(music), args };
}

const LOOKUP_SQL =
  'select "ImageTag"."imageId", "ImageTag"."tagId", "ImageTag"."tagName", "ImageTag"."tagType", "ImageTag"."score", "ImageTag"."upVotes", "ImageTag"."downVotes", "ImageTag"."tagNsfwLevel", "ImageTag"."automated", "ImageTag"."needsReview", "ImageTag"."concrete", "ImageTag"."lastUpvote", "ImageTag"."source" from "ImageTag" where "ImageTag"."imageId" in ($1) order by "ImageTag"."score" desc, "ImageTag"."tagId" asc';
const LOOKUP_COLUMNS = [
  'imageId',
  'tagId',
  'tagName',
  'tagType',
  'score',
  'upVotes',
  'downVotes',
  'tagNsfwLevel',
  'automated',
  'needsReview',
  'concrete',
  'lastUpvote',
  'source',
];
const VOTES_SQL =
  'select "tagId", "vote" from "TagsOnImageVote" where "imageId" = $1 and "userId" = $2';
const VOTES_COLUMNS = ['tagId', 'vote'];

// ---- the fixtures' building blocks -------------------------------------------------------------------

// One ImageTag record as the cache holds it (imageTagCompositeSelect's keys, in the lookup's order).
const tag = (tagId, tagName, tagType, source, o = {}) => ({
  tagId,
  tagName,
  tagType,
  score: o.score ?? 5,
  upVotes: o.upVotes ?? 1,
  downVotes: o.downVotes ?? 0,
  tagNsfwLevel: o.nsfwLevel ?? 1,
  automated: o.automated ?? true,
  needsReview: o.needsReview ?? false,
  concrete: o.concrete ?? true,
  lastUpvote: o.lastUpvote === undefined ? null : o.lastUpvote,
  source,
});
const entry = (imageId, tags) => ({ imageId, tags, cachedAt: CACHED_AT });
const notFound = (imageId) => ({ imageId, notFound: true, cachedAt: CACHED_AT });
const debounce = (imageId) => ({ imageId, debounce: true });
const date = (iso) => ({ $date: iso });

const fixtures = [
  {
    // Cached, the image another user's (the blocked-by list read, the owner not on it), music on. WD14
    // tagged it, so of the Rekognition tags only the Moderation one and `woman` are kept; a User tag
    // that is not concrete is kept for its upvote after now + 24 h; one neither concrete, upvoted nor
    // voted is dropped; the viewer upvoted a tag that is not concrete (kept, vote 1) and downvoted a
    // concrete one (kept, vote -1); a vote on a tag the image does not have changes nothing.
    name: 'cached-wd-filter',
    imageId: 4310001,
    owner: 9001,
    music: true,
    blockedBy: [9002],
    cache: entry(4310001, [
      tag(101, 'portrait', 'UserGenerated', 'WD14', { score: 12.5, upVotes: 3 }),
      tag(102, 'outdoors', 'Label', 'Rekognition'),
      tag(103, 'suggestive', 'Moderation', 'Rekognition', { nsfwLevel: 4 }),
      tag(104, 'woman', 'Label', 'Rekognition'),
      tag(105, 'sunset', 'UserGenerated', 'User', {
        concrete: false,
        automated: false,
        lastUpvote: date('2026-12-06T00:00:00.000Z'),
      }),
      tag(106, 'blurry', 'UserGenerated', 'User', {
        concrete: false,
        lastUpvote: date('2026-12-04T11:00:00.000Z'),
      }),
      tag(107, 'cat', 'UserGenerated', 'User', { concrete: false, score: 0 }),
      tag(108, 'dog', 'UserGenerated', 'WD14', { downVotes: 2, score: -1.5 }),
    ]),
    votes: [
      { tagId: 107, vote: 2 },
      { tagId: 108, vote: -1 },
      { tagId: 999, vote: 1 },
    ],
  },
  {
    // No cache entry: the viewer's own image (the blocked-by list never read, though it is not
    // cached), music off (the songs clause). The lookup's rows in its order: numeric scores, int8
    // counts, a lastUpvote, Rekognition kept (no WD14 tag).
    name: 'miss-looked-up-own-image',
    imageId: 4310002,
    owner: VIEWER,
    music: false,
    blockedBy: null,
    cache: null,
    lookupRows: [
      tag(201, 'landscape', 'Label', 'Rekognition', { score: 9.25, upVotes: 4, downVotes: 1 }),
      tag(202, 'mountain', 'UserGenerated', 'User', {
        score: 3,
        lastUpvote: date('2026-12-01T08:30:15.250Z'),
      }),
      tag(203, 'snow', 'UserGenerated', 'User', { score: 1, concrete: false, automated: false }),
    ],
    votes: [{ tagId: 203, vote: 1 }],
  },
  {
    // A debounce marker (a bust's window) is a miss: looked up, here with no rows. No tags.
    name: 'debounce-no-rows',
    imageId: 4310003,
    owner: 9001,
    music: true,
    blockedBy: [],
    cache: debounce(4310003),
    lookupRows: [],
    votes: [],
  },
  {
    // A notFound marker: no lookup, no tags; the votes are still read.
    name: 'not-found-marker',
    imageId: 4310004,
    owner: 9001,
    music: false,
    blockedBy: [9003],
    cache: notFound(4310004),
    votes: [{ tagId: 5, vote: 1 }],
  },
  {
    // 101 tags: the slice keeps the first 100, so the WD14 tag at 101 does not count and every
    // Rekognition tag before it is kept.
    name: 'slice-before-wd-check',
    imageId: 4310005,
    owner: 9001,
    music: true,
    blockedBy: [],
    cache: entry(4310005, [
      ...Array.from({ length: 100 }, (_, i) =>
        tag(1000 + i, `label-${i}`, 'Label', 'Rekognition', { score: 200 - i })
      ),
      tag(1100, 'late', 'UserGenerated', 'WD14', { score: 1 }),
    ]),
    votes: [],
  },
  {
    // No row the viewer may see: NOT_FOUND before the cache or the votes are read.
    name: 'not-visible',
    imageId: 4310006,
    owner: null,
    music: true,
    blockedBy: [],
    cache: entry(4310006, [tag(1, 'x', 'Label', 'WD14')]),
    votes: [],
    error: 'NOT_FOUND',
  },
  {
    // The owner blocked the viewer: NOT_FOUND.
    name: 'owner-blocked',
    imageId: 4310007,
    owner: 9004,
    music: false,
    blockedBy: [9010, 9004],
    cache: entry(4310007, [tag(1, 'x', 'Label', 'WD14')]),
    votes: [],
    error: 'NOT_FOUND',
  },
];

// ---- getVotableTags' image branch ------------------------------------------------------------------

function answer(tags, votes, now) {
  const voteCutoff = new Date(now.getTime() + VOTE_DURATION);
  const sliced = tags.slice(0, 100);
  const hasWDTags = sliced.some((x) => x.source === 'WD14');
  let results = sliced
    .filter((x) => {
      if (x.source === 'Rekognition' && hasWDTags) {
        if (x.tagType === 'Moderation') return true;
        if (ALWAYS_INCLUDE.includes(x.tagName)) return true;
        return false;
      }
      return true;
    })
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    .map(({ tagId, tagName, tagType, tagNsfwLevel, source, ...rest }) => ({
      ...rest,
      id: tagId,
      type: tagType,
      nsfwLevel: tagNsfwLevel,
      name: tagName,
    }));
  for (const t of results) {
    const v = votes.find((x) => x.tagId === t.id);
    if (v) t.vote = v.vote > 0 ? 1 : -1;
  }
  results = results.filter(
    (t) => t.concrete || (t.lastUpvote && t.lastUpvote > voteCutoff) || (t.vote && t.vote > 0)
  );
  return results;
}

// ---- write -------------------------------------------------------------------------------------------

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const now = new Date(NOW);
const rowOf = (imageId, t) =>
  LOOKUP_COLUMNS.map((c) => {
    if (c === 'imageId') return imageId;
    const v = t[c];
    return v && typeof v === 'object' && '$date' in v ? v.$date : v;
  });

for (const spec of fixtures) {
  const redis = {};
  if (spec.cache)
    redis[`${KEY}:${spec.imageId}`] = { value: spec.cache, packed: packMarked(spec.cache) };
  const hiddenPrefs = { key: `packed:user:${VIEWER}:hidden-prefs`, fields: {} };
  if (spec.blockedBy)
    hiddenPrefs.fields[BLOCKED_BY_FIELD] = packMarked(
      spec.blockedBy.map((id) => ({ id, username: `user${id}` }))
    );

  const vis = visibilityStatement(spec.imageId, VIEWER, spec.music);
  const statements = [
    {
      name: 'visibility',
      sql: vis.sql,
      args: vis.args,
      columns: [
        'id',
        'userId',
        'nsfwLevel',
        'postId',
        'ingestion',
        'blockedFor',
        'visibleSignedOut',
      ],
      rows:
        spec.owner == null ? [] : [[spec.imageId, spec.owner, 1, 4319000, 'Scanned', null, null]],
    },
  ];
  let value;
  if (!spec.error) {
    const cached = spec.cache ? revive(spec.cache) : null;
    let tags = [];
    if (!cached || cached.debounce) {
      statements.push({
        name: 'lookup',
        sql: LOOKUP_SQL,
        args: [spec.imageId],
        columns: LOOKUP_COLUMNS,
        rows: spec.lookupRows.map((t) => rowOf(spec.imageId, t)),
      });
      tags = spec.lookupRows.map((t) => revive(t));
    } else if (!cached.notFound) {
      tags = cached.tags;
    }
    statements.push({
      name: 'votes',
      sql: VOTES_SQL,
      args: [spec.imageId, VIEWER],
      columns: VOTES_COLUMNS,
      rows: spec.votes.map((v) => [v.tagId, v.vote]),
    });
    value = answer(tags, spec.votes, now);
  }
  const input = { id: spec.imageId, type: 'image', authed: true };
  const fixture = {
    name: spec.name,
    now: NOW,
    viewer: { id: VIEWER },
    music: spec.music,
    request: { input: JSON.stringify({ json: input }) },
    redis: { packed: redis, hiddenPrefs },
    blockedBy: spec.blockedBy,
    statements,
    expect: spec.error
      ? { error: spec.error }
      : {
          superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
          devalueBody: devalueBody(value),
        },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
