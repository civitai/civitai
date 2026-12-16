// Generates remix-gallery/: Node's answer to `placement.getRemixGalleryCardSummaries`, and the statements
// it sends, for the rows each fixture's replica holds (DESIGN.md §22).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the hosts cache entries and the hidden-preferences fields,
//     as packages/civitai-redis/src/client.ts writes them), the repo's `superjson` and `devalue` (the
//     two response formats, devalue-body.mjs).
//   - transcribed: the statements (getRemixEntrySummaries, getSparkStorylineSummaries and
//     queryHostsWithEntries, with the fragments they use, copied from remix-gallery.service.ts,
//     remix-gallery-hosts.cache.ts, image-visibility.ts and storyline-visibility.sql.ts) and the row
//     assembly of getRemixGalleryCardSummaries.
//
// Both transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/remix-gallery-card-summaries.feed-go-golden.test.ts runs the real
// service over each fixture's rows and requires the statements it sends (normalised) and the value it
// returns (superjson and devalue bytes) to equal the fixture's. internal/server/remixgallery_golden_test.go
// requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-remix-gallery.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'remix-gallery');
const superjson = (await importDep('superjson')).default;

// ---- the statements, as Prisma.sql builds them (one `$n` per value, in order) --------------------

class B {
  args = [];
  arg(v) {
    this.args.push(v);
    return `$${this.args.length}`;
  }
}
const SURFACE = 'remixGallery';
const TARGET_TYPE = 'image';
const NSFW_FLAG = 60; // nsfwBrowsingLevelsFlag: R | X | XXX | Blocked
const MINOR_MAX = 2; // REMIX_GALLERY_MINOR_HOST_MAX_LEVEL = MINOR_CONTENT_MAX_LEVEL
const STORYLINE_MINOR_CEILING = 2;
const DEFAULT_RULE = 'atOrBelow';
const DEFAULT_MODE = 'review';
const THUMBS = 4;
const PREVIEWS = 5;

const hostIsMinor = (alias) => {
  const t = `"${alias}"`;
  return `((${t}.minor OR ${t}."acceptableMinor" OR ${t}."needsReview" = 'minor') IS TRUE)`;
};
const imageNotRestricted = (b) =>
  `((i."nsfwLevel" & ${b.arg(NSFW_FLAG)}) = 0 OR NOT i."modelRestricted")`;
const minorHostCeiling = (b, host) => `
        AND (
          i."nsfwLevel" <= ${b.arg(MINOR_MAX)}
          OR NOT EXISTS (
            SELECT 1 FROM "Image" h WHERE h.id = ${host} AND ${hostIsMinor('h')}
          )
        )`;
const hostContentBand = (b, host) => `
        AND (
          COALESCE(
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'image'
                AND s."entityId" = ${host}),
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              JOIN "Image" hp ON hp.id = ${host}
              WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'post'
                AND s."entityId" = hp."postId"),
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              JOIN "Image" hu ON hu.id = ${host}
              WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'user'
                AND s."entityId" = hu."userId"),
            ${b.arg(DEFAULT_RULE)}
          ) = 'any'
          OR i."nsfwLevel" <= (SELECT h."nsfwLevel" FROM "Image" h WHERE h.id = ${host})
        )`;
const hostGalleryOpen = (b, host) => `
        COALESCE(
          (SELECT s.mode FROM "PlacementSpace" s
            WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'image'
              AND s."entityId" = ${host}),
          (SELECT s.mode FROM "PlacementSpace" s
            JOIN "Image" hp ON hp.id = ${host}
            WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'post'
              AND s."entityId" = hp."postId"),
          (SELECT s.mode FROM "PlacementSpace" s
            JOIN "Image" hu ON hu.id = ${host}
            WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'user'
              AND s."entityId" = hu."userId"),
          ${b.arg(DEFAULT_MODE)}
        ) <> 'off'`;
const postedImageIsVisible = (b, levels, host) => {
  const availability = b.arg('Private');
  const lv = b.arg(levels);
  return `
        AND p."publishedAt" IS NOT NULL
        AND p."publishedAt" < now()
        AND p."availability" != ${availability}::"Availability"
        AND i.ingestion = 'Scanned'
        AND i."needsReview" IS NULL
        AND NOT i."tosViolation"
        AND NOT i.minor
        AND NOT i."acceptableMinor"
        AND NOT i.poi
        AND (i."nsfwLevel" & ${lv}) != 0
        AND i."nsfwLevel" != 0
        AND ${imageNotRestricted(b)}${minorHostCeiling(b, host)}${hostContentBand(b, host)}`;
};
const entryIsVisible = (b, levels, host) => `
        AND pl.status = 'approved'${postedImageIsVisible(b, levels, host)}`;

function hostsStatement(ids) {
  const b = new B();
  const sql = `
      SELECT DISTINCT pl."targetId" AS "hostId"
      FROM "Placement" pl
      WHERE pl.surface = ${b.arg(SURFACE)}
        AND pl."targetType" = ${b.arg(TARGET_TYPE)}
        AND pl."targetId" = ANY(${b.arg(ids)}::int[])
    `;
  return { sql, args: b.args };
}

function entriesStatement(ids, levels) {
  const b = new B();
  const head = `
    WITH visible AS (
      SELECT
        pl."targetId" AS "hostId",
        i.id AS "imageId",
        i.url,
        i.type,
        i."nsfwLevel",
        u.username,
        row_number() OVER (
          PARTITION BY pl."targetId"
          ORDER BY
            (pl.data ->> 'pinnedAt' IS NOT NULL) DESC,
            COALESCE((pl.data ->> 'position')::int, 2147483647) ASC,
            pl.id DESC
        ) AS rn,
        count(*) OVER (PARTITION BY pl."targetId") AS total
      FROM "Placement" pl
      JOIN "Image" i ON i.id = (pl.data ->> 'imageId')::int
      LEFT JOIN "Post" p ON p.id = i."postId"
      LEFT JOIN "User" u ON u.id = i."userId"
      WHERE pl.surface = ${b.arg(SURFACE)}
        AND pl."targetType" = ${b.arg(TARGET_TYPE)}
        AND pl."targetId" IN (${ids.map((id) => b.arg(id)).join(',')})`;
  const visible = entryIsVisible(b, levels, 'pl."targetId"');
  const sql = `${head}${visible}
    )
    SELECT "hostId", "imageId", url, type, "nsfwLevel", username, total
    FROM visible
    WHERE rn <= ${b.arg(THUMBS)}
    ORDER BY "hostId", rn
  `;
  return { sql, args: b.args };
}

const storyLevel = `(SELECT (CASE WHEN lv.l = 0 OR lv.f = 0 THEN lv.l WHEN (lv.l & ~(lv.f - 1)) = 0 THEN lv.f ELSE lv.l & ~(lv.f - 1) END)
  FROM (SELECT COALESCE(NULLIF(NULLIF(rp."nsfwLevel", 0), 32), st."maxNsfwLevel") AS l,
    COALESCE(st."moderatorNsfwLevel", st."nsfwLevel") AS f) lv)`;
const storylineRootVisible = `(rp.id IS NOT NULL AND rc."removedAt" IS NULL
  AND rp."tosViolation" = false AND ru."bannedAt" IS NULL AND ru."deletedAt" IS NULL
  AND rp."nsfwLevel" NOT IN (0, 32) AND rp."publishedAt" < now())`;
const storylineCeiling = (b) =>
  `(CASE WHEN st."minorByScan" THEN LEAST(st."maxNsfwLevel", ${b.arg(
    STORYLINE_MINOR_CEILING
  )}) ELSE st."maxNsfwLevel" END)`;

function storylinesStatement(ids, levels, excluded) {
  const b = new B();
  let sql = `
    WITH listed AS (
      SELECT st.id AS "storylineId", st.title, st."sparkImageId" AS "hostId", u.username,
        row_number() OVER (PARTITION BY st."sparkImageId" ORDER BY st.id DESC) AS rn,
        count(*) OVER (PARTITION BY st."sparkImageId") AS total
      FROM "Storyline" st
      JOIN "Image" h ON h.id = st."sparkImageId"
      JOIN "User" u ON u.id = st."userId"
      JOIN "StorylineChapter" rc ON rc."storylineId" = st.id AND rc.depth = 0
      LEFT JOIN "Post" rp ON rp.id = rc."postId"
      LEFT JOIN "User" ru ON ru.id = rp."userId"
      WHERE st."sparkImageId" = ANY(${b.arg(ids)}::int[])
        AND st."tosViolation" = false
        AND u."bannedAt" IS NULL AND u."deletedAt" IS NULL
        AND ${storylineRootVisible}
        AND (${storyLevel} & ${b.arg(levels)}::int) <> 0
        AND st."userId" <> ALL(${b.arg(excluded)}::int[])
        AND NOT EXISTS (
          SELECT 1 FROM "UserEngagement" blk
          WHERE blk.type = 'Block'
            AND ((blk."userId" = h."userId" AND blk."targetUserId" = st."userId")
              OR (blk."userId" = st."userId" AND blk."targetUserId" = h."userId"))
        )
        AND ${hostGalleryOpen(b, 'st."sparkImageId"')}
    )
    SELECT l."storylineId", l.title, l."hostId", l.username, l.total, pv.previews
    FROM listed l
    JOIN "Storyline" st ON st.id = l."storylineId"
    CROSS JOIN LATERAL (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object('url', f.url, 'type', f.type, 'nsfwLevel', f."nsfwLevel")
        ORDER BY f.depth, f."chapterId"), '[]'::jsonb) AS previews
      FROM (
        SELECT * FROM (
          SELECT DISTINCT ON (c.id) c.id AS "chapterId", c.depth, i.url, i.type, i."nsfwLevel"
          FROM "StorylineChapter" c
          JOIN "Post" p ON p.id = c."postId"
          JOIN "User" cu ON cu.id = p."userId"
          JOIN "Image" i ON i."postId" = p.id
          WHERE c."storylineId" = st.id
            AND c."removedAt" IS NULL
            AND p."tosViolation" = false
            AND cu."bannedAt" IS NULL AND cu."deletedAt" IS NULL
            AND p."userId" <> ALL(${b.arg(excluded)}::int[])`;
  sql += `
            AND (p."nsfwLevel" & ~(${storylineCeiling(b)} * 2 - 1)) = 0`;
  sql += `
            AND (i."nsfwLevel" & ~(${storylineCeiling(b)} * 2 - 1)) = 0${postedImageIsVisible(
    b,
    levels,
    'l."hostId"'
  )}
          ORDER BY c.id, i.index NULLS LAST, i.id
        ) firsts
        ORDER BY depth, "chapterId"
        LIMIT ${b.arg(PREVIEWS)}
      ) f
    ) pv
    WHERE l.rn <= ${b.arg(THUMBS)}
    ORDER BY l."hostId", l.rn
  `;
  return { sql, args: b.args };
}

// ---- the hidden-preferences fills (createUserCache callbacks, user-preferences.service.ts) ---------
// A field of the viewer's hash that is missing is read by its callback's $queryRaw, as Prisma.sql
// flattens it (`$n` placeholders, the enum value bound), then written back (`redis.packed.hSet`).

const FILLS = {
  hidden: {
    field: 'hidden-users-5',
    db: 'read',
    sql: `
        SELECT
          ue."targetUserId" "id",
          u."username"
        FROM "UserEngagement" ue
        JOIN "User" u ON u."id" = ue."targetUserId"
        WHERE ue."userId" = $1 AND ue.type = $2::"UserEngagementType"
        ORDER BY ue."createdAt" DESC
      `,
    type: 'Hide',
  },
  blockedBy: {
    field: 'blocked-by-users-2',
    db: 'write',
    sql: `
        SELECT
          ue."userId" "id",
          u."username"
        FROM "UserEngagement" ue
        JOIN "User" u ON u."id" = ue."userId"
        WHERE ue."targetUserId" = $1 AND ue.type = $2::"UserEngagementType"
      `,
    type: 'Block',
  },
  blocked: {
    field: 'blocked-users-2',
    db: 'write',
    sql: `
        SELECT
          ue."targetUserId" "id",
          u."username"
        FROM "UserEngagement" ue
        JOIN "User" u ON u."id" = ue."targetUserId"
        WHERE ue."userId" = $1 AND ue.type = $2::"UserEngagementType"
      `,
    type: 'Block',
  },
};

// ---- the service's row assembly (getRemixEntrySummaries, getSparkStorylineSummaries,
// getRemixGalleryCardSummaries) ----------------------------------------------------------------------

function assemble(entryRows, storylineRows) {
  const summaries = {};
  for (const row of entryRows) {
    const summary = (summaries[row.hostId] ??= { count: Number(row.total), entries: [] });
    summary.entries.push({
      imageId: row.imageId,
      url: row.url,
      type: row.type,
      username: row.username,
      nsfwLevel: row.nsfwLevel,
    });
  }
  if (storylineRows) {
    const storylines = {};
    for (const row of storylineRows) {
      const summary = (storylines[row.hostId] ??= { count: Number(row.total), entries: [] });
      summary.entries.push({
        storylineId: row.storylineId,
        title: row.title,
        username: row.username,
        previews: JSON.parse(row.previews),
      });
    }
    for (const [hostId, summary] of Object.entries(storylines))
      (summaries[Number(hostId)] ??= { count: 0, entries: [] }).storylines = summary;
  }
  return summaries;
}

/** The text Postgres prints for a jsonb holding v: keys shorter first, then bytewise. */
function jsonbText(v) {
  if (Array.isArray(v)) return '[' + v.map(jsonbText).join(', ') + ']';
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) => {
      const la = Buffer.byteLength(a);
      const lb = Buffer.byteLength(b);
      return la !== lb ? la - lb : Buffer.compare(Buffer.from(a), Buffer.from(b));
    });
    return '{' + keys.map((k) => JSON.stringify(k) + ': ' + jsonbText(v[k])).join(', ') + '}';
  }
  return JSON.stringify(v);
}

const preview = (url, nsfwLevel, type = 'image') => ({ url, type, nsfwLevel });
const unique = (ids) => [...new Set(ids)];
const isPgInt4 = (id) => Number.isInteger(id) && id >= -2147483648 && id <= 2147483647;
const CACHED_AT = '2026-12-03T10:00:00.000Z';
const HOSTS_KEY = 'packed:caches:remix-gallery-hosts';

// ---- the fixtures -----------------------------------------------------------------------------------

const specs = [
  {
    // Signed out on the red domain: the cap is PG, the level absent becomes it. The hosts cache holds
    // 100 (an entry) and 200 (a notFound marker); 300 is a miss, answered from the replica; 3000000000
    // is past int4 and never read. 200 has no entry but a storyline; 100 has both.
    name: 'signed-out-mixed-cache',
    host: 'red.example.test',
    input: { imageIds: [300, 100, 200, 100, 3000000000] },
    viewer: null,
    storylines: 'everyone',
    level: 1,
    cache: { 100: 'entry', 200: 'notFound' },
    dbHosts: [300],
    entries: [
      { hostId: 100, imageId: 9001, url: '00000000-0000-4000-8000-000000009001', type: 'image', nsfwLevel: 1, username: 'alpha', total: 6 },
      { hostId: 100, imageId: 9002, url: '00000000-0000-4000-8000-000000009002', type: 'video', nsfwLevel: 1, username: null, total: 6 },
      { hostId: 300, imageId: 9003, url: '00000000-0000-4000-8000-000000009003', type: 'image', nsfwLevel: 1, username: 'gamma', total: 1 },
    ],
    storylineRows: [
      { storylineId: 71, title: 'The Long Way', hostId: 100, username: 'delta', total: 1, previews: [preview('00000000-0000-4000-8000-000000009101', 1)] },
      { storylineId: 82, title: 'Second "Spark" \\ test', hostId: 200, username: null, total: 3, previews: [] },
      { storylineId: 81, title: 'Ünïcode café', hostId: 200, username: 'epsilon', total: 3, previews: [preview('00000000-0000-4000-8000-000000009102', 1), preview('00000000-0000-4000-8000-000000009103', 1, 'video')] },
    ],
  },
  {
    // Signed in on the blue domain (mature content viewable: no cap), asking for every level. The
    // viewer's excluded users are the hidden ones, then a block either way, each once.
    name: 'signed-in-blue',
    host: 'blue.example.test',
    input: { imageIds: [500, 501], browsingLevel: 31 },
    viewer: { id: 1001, hidden: [5, 6], blockedBy: [6, 7], blocked: [8, 5] },
    storylines: 'everyone',
    level: 31,
    cache: { 500: 'entry', 501: 'entry' },
    dbHosts: [],
    entries: [
      { hostId: 500, imageId: 9203, url: '00000000-0000-4000-8000-000000009203', type: 'image', nsfwLevel: 1, username: 'eta', total: 2 },
      { hostId: 500, imageId: 9204, url: '00000000-0000-4000-8000-000000009204', type: 'image', nsfwLevel: 16, username: 'zeta', total: 2 },
      { hostId: 501, imageId: 9201, url: '00000000-0000-4000-8000-000000009201', type: 'image', nsfwLevel: 4, username: 'zeta', total: 9 },
      { hostId: 501, imageId: 9202, url: '00000000-0000-4000-8000-000000009202', type: 'image', nsfwLevel: 8, username: 'zeta', total: 9 },
    ],
    storylineRows: [
      { storylineId: 90, title: 'Night', hostId: 501, username: 'zeta', total: 1, previews: [preview('00000000-0000-4000-8000-000000009301', 4), preview('00000000-0000-4000-8000-000000009302', 1)] },
    ],
  },
  {
    // Signed in on the green domain: the cap is PG/PG13, so 31 becomes 3. Storylines are off for
    // everyone (the storylines flag reads off): no storyline statement, no member.
    name: 'signed-in-green-storylines-off',
    host: 'green.example.test',
    input: { imageIds: [700], browsingLevel: 31 },
    viewer: { id: 1002, hidden: [], blockedBy: [], blocked: [] },
    storylines: 'none',
    level: 3,
    cache: { 700: 'entry' },
    dbHosts: [],
    entries: [
      { hostId: 700, imageId: 9401, url: '00000000-0000-4000-8000-000000009401', type: 'image', nsfwLevel: 2, username: 'theta', total: 1 },
    ],
    storylineRows: null,
  },
  {
    // Nothing to show: every host a notFound marker, no storyline. The answer is `{}`.
    name: 'signed-out-empty',
    host: 'red.example.test',
    input: { imageIds: [900, 901] },
    viewer: null,
    storylines: 'everyone',
    level: 1,
    cache: { 900: 'notFound', 901: 'notFound' },
    dbHosts: [],
    entries: [],
    storylineRows: [],
  },
];

// A signed-in viewer whose hidden-preferences hash does not hold every list Node reads: each missing
// field is read from the database by its createUserCache callback (the hidden users from the replica, the
// block lists from the primary) and written back, and the excluded ids are built from what was read.
// feed-go answers these only with FEED_GO_REMIX_GALLERY_CARDS_SERVE_PREFS_MISS (remix-gallery-hidden-prefs-miss
// without; remixgallery_golden_test.go holds both). `fills` are the database's rows for each missing
// list; `extraFields` are other fields of the hash, which neither reads nor fills.
{
  const base = specs.find((s) => s.name === 'signed-in-blue');
  specs.push(
    {
      // The hidden users missing (the block lists and an unrelated hidden-tags field cached; the hidden
      // images field missing too, and never filled: these procedures do not read it).
      ...base,
      name: 'signed-in-hidden-users-miss',
      viewer: {
        id: 1011,
        hidden: null,
        blockedBy: [6, 7],
        blocked: [8, 5],
        fills: { hidden: [{ id: 5, username: 'user5' }, { id: 13, username: null }] },
        extraFields: { 'hidden-tags-4': [{ id: 301, name: 'anime' }] },
      },
    },
    {
      // Both block lists missing (the hidden users cached): read from the primary, a user who blocked
      // the viewer and one the viewer blocked both excluded.
      ...base,
      name: 'signed-in-block-lists-miss',
      viewer: {
        id: 1012,
        hidden: [5],
        blockedBy: null,
        blocked: null,
        fills: {
          blockedBy: [{ id: 9, username: 'user9' }, { id: 6, username: 'user6' }],
          blocked: [{ id: 8, username: null }],
        },
      },
    },
    {
      // No hash at all: every list read, one of them empty (written back as an empty list).
      ...base,
      name: 'signed-in-prefs-hash-absent',
      viewer: {
        id: 1013,
        hidden: null,
        blockedBy: null,
        blocked: null,
        fills: {
          hidden: [{ id: 21, username: 'user21' }],
          blockedBy: [],
          blocked: [{ id: 22, username: 'user22' }, { id: 21, username: 'user21' }],
        },
        noHash: true,
      },
    }
  );
}

// The site's tRPC client adds `authed: true` to every signed-in browser's object input
// (authedCacheBypassLink, src/utils/trpc.ts); the schema strips it. `signed-in-blue-authed` is signed-in-blue asked with
// it, the input the Go transport's signed-in cohort sends: the same statements and the same answer.
{
  const base = specs.find((s) => s.name === 'signed-in-blue');
  specs.push({ ...base, name: 'signed-in-blue-authed', input: { ...base.input, authed: true } });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const spec of specs) {
  const ids = unique(spec.input.imageIds);
  const int4 = ids.filter(isPgInt4);
  const statements = [];
  // getRemixGalleryHostsWithEntries: the cache, then the lookup over its misses (in request order).
  const misses = int4.filter((id) => !(id in spec.cache));
  if (misses.length) statements.push({ name: 'hosts', ...hostsStatement(misses), rows: spec.dbHosts.map((hostId) => ({ hostId })) });
  const withEntries = new Set([
    ...int4.filter((id) => spec.cache[id] === 'entry'),
    ...spec.dbHosts,
  ]);
  const hostIds = ids.filter((id) => withEntries.has(id));
  if (hostIds.length) statements.push({ name: 'entries', ...entriesStatement(hostIds, spec.level), rows: spec.entries });
  // Each list as getCached answers it: the cached one, else the fill's rows.
  const listOf = (k) => spec.viewer[k] ?? (spec.viewer.fills?.[k] ?? []).map((row) => row.id);
  const excluded = spec.viewer
    ? [...new Set([...listOf('hidden'), ...new Set([...listOf('blockedBy'), ...listOf('blocked')])])]
    : [];
  if (spec.storylines === 'everyone' && int4.length) {
    statements.push({
      name: 'storylines',
      ...storylinesStatement(int4, spec.level, excluded),
      rows: spec.storylineRows.map((r) => ({ ...r, previews: jsonbText(r.previews) })),
    });
  }
  const storylineRows = spec.storylines === 'everyone' ? statements.find((s) => s.name === 'storylines')?.rows ?? [] : null;
  const value = assemble(spec.entries, storylineRows);

  const hostsCache = {};
  for (const [id, kind] of Object.entries(spec.cache)) {
    const v =
      kind === 'entry'
        ? { hostId: Number(id), cachedAt: { $date: CACHED_AT } }
        : { hostId: Number(id), notFound: true, cachedAt: { $date: CACHED_AT } };
    hostsCache[`${HOSTS_KEY}:${id}`] = { value: v, packed: packMarked(v) };
  }
  let hiddenPrefs = null;
  if (spec.viewer) {
    const list = (ids) => ids.map((id) => ({ id, username: `user${id}` }));
    const v = spec.viewer;
    const fields = {};
    if (!v.noHash) {
      for (const [k, f] of Object.entries(FILLS)) if (v[k]) fields[f.field] = packMarked(list(v[k]));
      for (const [f, value] of Object.entries(v.extraFields ?? {})) fields[f] = packMarked(value);
    }
    // The fills Node runs (each missing list): its statement, its pool, its rows, what it writes back.
    const fills = Object.entries(FILLS)
      .filter(([k]) => !v[k])
      .map(([k, f]) => {
        const rows = v.fills?.[k] ?? [];
        return { list: k, field: f.field, db: f.db, sql: f.sql, args: [v.id, f.type], rows, written: { value: rows, packed: packMarked(rows) } };
      });
    hiddenPrefs = {
      key: `packed:user:${v.id}:hidden-prefs`,
      fields,
      lists: { hidden: v.hidden, blockedBy: v.blockedBy, blocked: v.blocked },
      fills,
    };
  }
  const fixture = {
    name: spec.name,
    request: {
      host: spec.host,
      input: JSON.stringify({ json: spec.input }),
      viewerId: spec.viewer?.id ?? null,
    },
    storylines: spec.storylines,
    redis: { hosts: hostsCache, hiddenPrefs },
    expect: {
      level: spec.level,
      statements,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
// The hosts cache's write-back (FEED_GO_REMIX_GALLERY_HOSTS_WRITEBACK): what createCachedObject's fetch
// writes for a looked-up miss (cached-array.ts: `{ ...result, cachedAt }` for a found id, `{ [idKey]: id,
// notFound: true, cachedAt }` for one the lookup did not find, each SET NX with EX = the ttl), packed by
// msgpackr. remixgallery's TestHostsWriteBack holds feed-go's bytes to these.
mkdirSync(join(OUT, 'writes'), { recursive: true });
const WRITTEN_AT = '2026-12-03T12:00:00.123Z';
const writes = [
  { id: 300, value: { hostId: 300, cachedAt: { $date: WRITTEN_AT } } },
  { id: 400, value: { hostId: 400, notFound: true, cachedAt: { $date: WRITTEN_AT } } },
].map(({ id, value }) => ({ key: `${HOSTS_KEY}:${id}`, ex: 86400, nx: true, value, packed: packMarked(value) }));
writeFileSync(join(OUT, 'writes', 'hosts.json'), JSON.stringify({ writtenAt: WRITTEN_AT, writes }, null, 2) + '\n');

console.log(`wrote ${specs.length} fixtures to ${OUT}`);
