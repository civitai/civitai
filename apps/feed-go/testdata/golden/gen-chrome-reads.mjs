// Generates free-standing/ and search-hydration/: Node's answers to two more chrome reads (DESIGN.md §42),
// `placement.getFreeStanding` (src/server/routers/placement.router.ts over getFreePlacementAllowance and
// hasUsedFreePlacementOn, src/server/services/free-placement.service.ts) and `user.getSearchHydration`
// (getUserSearchHydrationHandler, src/server/controllers/user.controller.ts, over profilePictureCache).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the profile-pictures cache entries, as
//     packages/civitai-redis/src/client.ts writes them), the repo's `superjson` and `devalue` (the two
//     response formats);
//   - transcribed: countPlacements' compiled statements (packages/civitai-db-queries/src/placement.db.ts)
//     over freePlacementsTodayWhere / freePlacementsOnWhere and the waived variants
//     (src/server/services/placement-count-predicates.ts), countFreeTier's sequence, freePlacementDayStart,
//     the router's `{ ...allowance, usedHere }`; imageForViewer's metadata strip and the fetch result's
//     ascending integer-key order.
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/chrome-reads.feed-go-golden.test.ts runs the real routers (their whole
// middleware chain) over each fixture's rows or cache entries and requires the statements they send and
// the bytes they answer to equal the fixture's. internal/server/chromereads_golden_test.go requires
// feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-chrome-reads.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked, revive } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const superjson = (await importDep('superjson')).default;
const VIEWER = 7001;

const write = (dir, fixtures) => {
  const out = join(HERE, dir);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const f of fixtures) {
    const { answer, ...rest } = f;
    const body = {
      ...rest,
      expect: {
        superjsonBody: JSON.stringify({ result: { data: superjson.serialize(answer) } }),
        devalueBody: devalueBody(answer),
      },
    };
    writeFileSync(join(out, `${f.name}.json`), JSON.stringify(body, null, 2) + '\n');
  }
  console.log(`wrote ${fixtures.length} fixtures to ${out}`);
};

// ---- placement.getFreeStanding ------------------------------------------------------------------------
const FREE_PLACEMENTS_PER_DAY = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
const dayStart = (now) => new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);

// countPlacements(db, where) as Kysely compiles it: each condition in the object's key order, a Date
// bound as `>= $n::timestamp` over its ISO string, a waiver as `"data"->>$n = $m`.
function countSql(where, waiver) {
  const args = [];
  const arg = (v) => {
    args.push(v);
    return `$${args.length}`;
  };
  const conds = where.map(([col, v, gte]) =>
    gte ? `"${col}" >= ${arg(v)}::timestamp` : `"${col}" = ${arg(v)}`
  );
  if (waiver) conds.push(`"data"->>${arg('waiver')} = ${arg(waiver)}`);
  return { sql: `select count(*) as "count" from "Placement" where ${conds.join(' and ')}`, args };
}

// One chain of countFreeTier: the base count, then (only when it is not zero) the team- and
// event-waived counts.
function chain(prefix, where, [all, team, event]) {
  const st = [{ name: prefix, ...countSql(where, ''), rows: [{ count: String(all) }] }];
  if (all) {
    st.push({
      name: `${prefix}-team`,
      ...countSql(where, 'team'),
      rows: [{ count: String(team) }],
    });
    st.push({
      name: `${prefix}-event`,
      ...countSql(where, 'event'),
      rows: [{ count: String(event) }],
    });
  }
  return { statements: st, count: all ? all - team - event : 0 };
}

const freeStanding = [];
for (const [name, now, input, today, here] of [
  [
    'none',
    '2026-12-23T15:00:00.000Z',
    { surface: 'sticker', targetType: 'image', targetId: 501 },
    [0],
    [0],
  ],
  [
    'used-here-today',
    '2026-12-23T15:00:00.000Z',
    { surface: 'sticker', targetType: 'image', targetId: 502 },
    [1, 0, 0],
    [1, 0, 0],
  ],
  // Waived rows spend none of the tier: two today, one team and one event, so nothing is used; the
  // target's one row is team-waived, so it is not used here.
  [
    'waived',
    '2026-12-23T15:00:00.000Z',
    { surface: 'sticker', targetType: 'image', targetId: 503 },
    [2, 1, 1],
    [1, 1, 0],
  ],
  // More than the allowance (a past cap, or a race): remaining floors at 0.
  [
    'over-allowance',
    '2026-12-23T15:00:00.000Z',
    { surface: 'sticker', targetType: 'image', targetId: 504 },
    [3, 0, 0],
    [0],
  ],
  // The last millisecond of a day and the first of the next: the day start, and resetsAt, move.
  [
    'last-ms-of-day',
    '2026-12-23T23:59:59.999Z',
    { surface: 'sticker', targetType: 'image', targetId: 505 },
    [1, 0, 1],
    [0],
  ],
  [
    'midnight',
    '2026-12-24T00:00:00.000Z',
    { surface: 'sticker', targetType: 'image', targetId: 505 },
    [0],
    [0],
  ],
  // Another surface and target the schema takes (no per-viewer gate on either).
  [
    'remix-gallery-model',
    '2026-12-23T15:00:00.000Z',
    { surface: 'remixGallery', targetType: 'model', targetId: 77 },
    [1, 0, 0],
    [1, 0, 0],
  ],
]) {
  const start = dayStart(new Date(now));
  const t = chain(
    'today',
    [
      ['placerId', VIEWER],
      ['free', true],
      ['createdAt', start.toISOString(), true],
    ],
    today
  );
  const h = chain(
    'here',
    [
      ['placerId', VIEWER],
      ['free', true],
      ['surface', input.surface],
      ['targetType', input.targetType],
      ['targetId', input.targetId],
    ],
    here
  );
  freeStanding.push({
    name,
    procedure: 'placement.getFreeStanding',
    now,
    userId: VIEWER,
    input,
    // feed-go's order: the allowance's chain, then the target's (Node runs the two chains in parallel).
    statements: [...t.statements, ...h.statements],
    answer: {
      used: t.count,
      remaining: Math.max(FREE_PLACEMENTS_PER_DAY - t.count, 0),
      resetsAt: new Date(start.getTime() + 24 * 3_600_000),
      usedHere: h.count > 0,
    },
  });
}
write('free-standing', freeStanding);

// ---- user.getSearchHydration --------------------------------------------------------------------------
const KEY = 'packed:caches:profile-pictures:v5';
const CACHED_AT = { $date: '2026-12-23T14:00:00.000Z' };
// isServerOwnedMetadataKey's set (src/shared/utils/block-provenance-metadata.ts), the keys used here.
const SERVER_OWNED = new Set([
  'ruleId',
  'ruleReason',
  'csamHold',
  'blockPublishedAppId',
  'keptHide',
]);
const picture = (userId, extra = {}) => ({
  id: 9000 + userId,
  name: `avatar-${userId}.png`,
  url: `avatar-${userId}-uuid`,
  nsfwLevel: 1,
  hash: 'U5Gb~*00-;~q',
  userId,
  ingestion: 'Scanned',
  type: 'image',
  width: 512,
  height: 512,
  metadata: { hash: 'U5Gb~*00-;~q', size: 40211, width: 512, height: 512 },
  ...extra,
  cachedAt: CACHED_AT,
});
const notFound = (userId) => ({ userId, notFound: true, cachedAt: CACHED_AT });
// imageForViewer(picture, false) on a fetched record: `cachedAt` stripped by the fetch, then the
// metadata without its server-owned keys (a new object only when one is there).
function viewed(entry) {
  const { cachedAt: _c, ...rec } = revive(entry);
  const md = rec.metadata;
  if (md && typeof md === 'object' && Object.keys(md).some((k) => SERVER_OWNED.has(k)))
    rec.metadata = Object.fromEntries(Object.entries(md).filter(([k]) => !SERVER_OWNED.has(k)));
  return rec;
}

const searchHydration = [];
for (const [name, ids, entries] of [
  // Ascending id order whatever the input's, duplicates once.
  ['three-hits', [30, 7, 12, 7], [picture(7), picture(12), picture(30)]],
  ['one-hit', [41], [picture(41)]],
  // A user with no servable picture is a notFound marker: absent from the answer.
  ['hit-and-not-found-marker', [52, 51], [picture(51), notFound(52)]],
  ['all-not-found', [61, 62], [notFound(61), notFound(62)]],
  // The server-owned metadata keys are stripped in place, the others kept in their order; a null
  // metadata and one with no server-owned key are kept as they are.
  [
    'metadata-strip',
    [71, 72, 73],
    [
      picture(71, {
        metadata: {
          ruleId: 'r-1',
          hash: 'U5Gb',
          csamHold: true,
          width: 64,
          keptHide: 1,
          height: 64,
        },
      }),
      picture(72, { metadata: null }),
      picture(73, { metadata: { width: 1, height: 2 } }),
    ],
  ],
  // Values the writers escape: a name with quotes, a backslash and a non-ASCII letter.
  ['escaped-name', [81], [picture(81, { name: 'a "quoted"\\ naïve.png' })]],
]) {
  const redis = {};
  for (const e of entries) redis[`${KEY}:${e.userId}`] = { value: e, packed: packMarked(e) };
  const profilePictures = {};
  for (const id of [...new Set(ids)].sort((a, b) => a - b)) {
    const e = entries.find((x) => x.userId === id);
    if (e && !e.notFound) profilePictures[id] = viewed(e);
  }
  searchHydration.push({
    name,
    procedure: 'user.getSearchHydration',
    input: { ids },
    redis,
    answer: { profilePictures },
  });
}
write('search-hydration', searchHydration);
