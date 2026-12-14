// Generates sticker-placements/: Node's answer to `placement.getStickerPlacementsAndCounts`
// (getStickerPlacementsAndCounts, src/server/services/sticker-placement.service.ts) for a signed-in
// viewer, the statement it sends for the listing rows, the cosmetic cache entries it reads, and the
// rows of the two lookups behind the kept-off check (DESIGN.md §30).
//
// What is real Node code and what is transcribed:
//   - real: Kysely's Postgres compiler (the listing statement's text and parameters), msgpackr's
//     module-level `pack` (the cosmetic cache entries, as packages/civitai-redis/src/client.ts writes
//     them), the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs);
//   - transcribed: listStickerPlacementRows' builder chain (packages/civitai-db-queries/src/
//     placement.db.ts), parseStickerPlacementData, visibleStickerComment, keptOffPlacementIds (the
//     cosmeticCache read: no L1 (`bypassLocal`), a debounce marker a miss, a notFound marker a cosmetic
//     without a row; the image nsfwLevel read), isStickerKeptOffImage, countApprovedPlacements and
//     toStickerPlacementViews.
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/sticker-placements.feed-go-golden.test.ts runs the real service over
// each fixture's rows and entries and requires the listing statement it sends (text and parameters),
// the ids it looks up, and the value it returns (superjson and devalue bytes) to equal the fixture's.
// internal/server/stickerplacements_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-sticker-placements.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked, revive } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'sticker-placements');
const superjson = (await importDep('superjson')).default;
const { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } =
  await importDep('kysely');

const COSMETICS = 'packed:caches:cosmetics2';
const NOW = '2026-12-04T10:00:00.000Z';
const CACHED_AT = { $date: '2026-12-04T09:00:00.000Z' };
const SURFACE = 'sticker';
const TARGET_TYPE = 'image';

// ---- listStickerPlacementRows' statement, compiled by Kysely ----------------------------------------

const kysely = new Kysely({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

function listingStatement(imageIds, viewerId) {
  const { sql, parameters } = kysely
    .selectFrom('Placement')
    .select([
      'id',
      'targetId',
      'placerId',
      'ownerId',
      'status',
      'amount',
      'free',
      'data',
      'createdAt',
    ])
    .where('surface', '=', SURFACE)
    .where('targetType', '=', TARGET_TYPE)
    .where('targetId', 'in', imageIds)
    .where((eb) =>
      eb.or([
        eb('status', '=', 'approved'),
        ...(viewerId
          ? [
              eb.and([eb('status', '=', 'pending'), eb('placerId', '=', viewerId)]),
              eb.and([eb('status', '=', 'pending'), eb('ownerId', '=', viewerId)]),
            ]
          : []),
      ])
    )
    .orderBy('createdAt', 'asc')
    .compile();
  return { sql, args: [...parameters] };
}

// ---- Postgres' jsonb text: members sorted by key length, then bytes; ", " and ": " ------------------

function jsonbText(v) {
  if (Array.isArray(v)) return `[${v.map(jsonbText).join(', ')}]`;
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) => {
      const la = Buffer.byteLength(a);
      const lb = Buffer.byteLength(b);
      return la !== lb ? la - lb : Buffer.compare(Buffer.from(a), Buffer.from(b));
    });
    return `{${keys.map((k) => `${JSON.stringify(k)}: ${jsonbText(v[k])}`).join(', ')}}`;
  }
  return JSON.stringify(v);
}

// ---- the service's rules, transcribed --------------------------------------------------------------

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

// isStickerPlacementData + parseStickerPlacementData (src/shared/utils/sticker-placement.ts).
function parseData(value) {
  if (!value || typeof value !== 'object') return null;
  if (
    typeof value.cosmeticId !== 'number' ||
    !['x', 'y', 'scale', 'rotation'].every(
      (k) => typeof value[k] === 'number' && Number.isFinite(value[k])
    )
  )
    return null;
  return {
    ...value,
    cosmeticId: value.cosmeticId,
    x: clamp(value.x, 0, 1),
    y: clamp(value.y, 0, 1),
    scale: clamp(value.scale, 0.05, 0.4),
    rotation: clamp(value.rotation, -180, 180),
    flip: value.flip === true,
    opacity: clamp(
      typeof value.opacity === 'number' && Number.isFinite(value.opacity) ? value.opacity : 1,
      0.3,
      1
    ),
  };
}

// visibleStickerComment.
function visibleComment(data, isParty) {
  if (typeof data.comment !== 'string' || !data.comment) return undefined;
  return data.commentHidden === true && !isParty ? undefined : data.comment;
}

// getIsSafeBrowsingLevel: nsfwBrowsingLevelsFlag is R | X | XXX | Blocked = 60.
const isSafe = (level) => level !== 0 && (level & 60) === 0;

// isStickerKeptOffImage (src/shared/constants/cosmetic-flags.constants.ts).
function keptOffImage(flags, level) {
  if ((flags & 3) === 0) return false;
  if (!Number.isInteger(level) || level === 0) return true;
  if ((flags | 1) === flags && !isSafe(level)) return true;
  if ((flags | 2) === flags && isSafe(level)) return true;
  return false;
}

// ---- the fixtures ------------------------------------------------------------------------------------

const VIEWER = 7001;
const row = (id, targetId, placerId, ownerId, status, data, createdAt, extra = {}) => ({
  id,
  targetId,
  placerId,
  ownerId,
  status,
  amount: extra.free ? 0 : extra.amount ?? 100,
  free: extra.free ?? false,
  data: jsonbText(data),
  createdAt,
});
const geometry = (cosmeticId, more = {}) => ({
  cosmeticId,
  x: 0.25,
  y: 0.75,
  scale: 0.18,
  rotation: 15,
  flip: true,
  opacity: 0.8,
  ...more,
});
const cosmetic = (id, flags) => ({
  id,
  name: `Sticker ${id}`,
  type: 'Sticker',
  data: { url: `sticker-${id}` },
  source: 'Purchase',
  flags,
  cachedAt: CACHED_AT,
});

const fixtures = [
  {
    // The listing as a non-party and as a party sees it, from ids sent unsorted with a duplicate: a
    // full row with a note and the auto-space stamp; a row written before flip and opacity existed
    // (defaulted) whose note the owner hid (no `hasComment` for this viewer); the viewer's own pending
    // placement with a hidden note (a party: `hasComment`); a pending placement on the viewer's image;
    // geometry out of bounds (clamped); a row whose data does not parse (left out of the listing,
    // still counted); extra members (an integer-like key, a nested object, an empty note, a
    // commentHidden that is not `true`) carried through. No cosmetic is flagged, so no image is read;
    // one cosmetic is not cached and is looked up.
    name: 'viewer-mixed',
    imageIds: [12, 10, 11, 10],
    authed: true,
    rows: [
      row(
        101,
        10,
        9001,
        8001,
        'approved',
        geometry(501, { comment: 'nice one', autoSpace: true }),
        '2026-12-01T10:00:00.000Z'
      ),
      row(
        102,
        10,
        9002,
        8001,
        'approved',
        {
          cosmeticId: 502,
          x: 0.5,
          y: 0.5,
          scale: 0.2,
          rotation: 0,
          comment: 'hm',
          commentHidden: true,
        },
        '2026-12-01T11:00:00.000Z',
        { free: true }
      ),
      row(
        103,
        11,
        VIEWER,
        8002,
        'pending',
        geometry(501, { comment: 'mine', commentHidden: true }),
        '2026-12-02T09:30:00.123Z',
        { amount: 250 }
      ),
      row(104, 12, 9003, VIEWER, 'pending', geometry(503), '2026-12-02T10:00:00.000Z'),
      row(
        105,
        12,
        9001,
        8003,
        'approved',
        { cosmeticId: 502, x: 1.4, y: -0.2, scale: 0.9, rotation: -200, flip: 'yes', opacity: 0.1 },
        '2026-12-03T08:00:00.000Z'
      ),
      row(106, 11, 9004, 8002, 'approved', { x: 0.1, y: 0.1 }, '2026-12-03T09:00:00.000Z'),
      row(
        107,
        11,
        9005,
        8002,
        'approved',
        geometry(504, {
          2: 'two',
          extra: { nested: [1, 'a', null] },
          comment: '',
          commentHidden: 'false',
        }),
        '2026-12-03T10:00:00.000Z'
      ),
    ],
    cache: { 501: cosmetic(501, 0), 502: cosmetic(502, 4), 504: cosmetic(504, 0) },
    cosmeticRows: [{ id: 503, flags: 0 }],
    imageRows: [],
  },
  {
    // The kept-off check: an SFW-only sticker (flags 1) shown on a PG image and kept off an R one and an
    // unrated one; an NSFW-only sticker (flags 2, looked up) shown on an X image and kept off the PG
    // one; a withheld SFW-only sticker (5) kept off an image the replica does not have (level 0); a
    // notFound marker (no row: not flagged). Kept-off rows leave the listing and the counts, and a
    // kept-off pending row the viewer placed leaves the listing too.
    name: 'kept-off',
    imageIds: [20, 21, 22, 23, 24, 25],
    authed: true,
    rows: [
      row(201, 20, 9001, 8001, 'approved', geometry(601), '2026-12-01T10:00:00.000Z'),
      row(202, 21, 9001, 8001, 'approved', geometry(601), '2026-12-01T10:01:00.000Z'),
      row(203, 22, 9001, 8001, 'approved', geometry(601), '2026-12-01T10:02:00.000Z'),
      row(204, 23, 9002, 8001, 'approved', geometry(602), '2026-12-01T10:03:00.000Z'),
      row(205, 20, 9002, 8001, 'approved', geometry(602), '2026-12-01T10:04:00.000Z'),
      row(206, 24, 9003, 8001, 'approved', geometry(605), '2026-12-01T10:05:00.000Z'),
      row(207, 25, 9004, 8001, 'approved', geometry(603), '2026-12-01T10:06:00.000Z'),
      row(208, 21, VIEWER, 8001, 'pending', geometry(601), '2026-12-01T10:07:00.000Z'),
      row(209, 20, 9005, 8001, 'approved', geometry(606), '2026-12-01T10:08:00.000Z'),
    ],
    cache: {
      601: cosmetic(601, 1),
      603: { id: 603, notFound: true, cachedAt: CACHED_AT },
      605: cosmetic(605, 5),
      606: cosmetic(606, 0),
    },
    cosmeticRows: [{ id: 602, flags: 2 }],
    imageRows: [
      { id: 20, nsfwLevel: 1 },
      { id: 21, nsfwLevel: 4 },
      { id: 22, nsfwLevel: 0 },
      { id: 23, nsfwLevel: 8 },
    ],
  },
  {
    // Every cosmetic a miss: one with no entry, one behind a debounce marker (looked up, a flagged
    // NSFW-only sticker on a PG-13 image: kept off), one the replica does not have (flags 0).
    name: 'cosmetic-misses',
    imageIds: [30, 31],
    authed: false,
    rows: [
      row(301, 30, 9001, 8001, 'approved', geometry(701), '2026-12-02T10:00:00.000Z'),
      row(302, 31, 9002, 8001, 'approved', geometry(702), '2026-12-02T10:01:00.000Z'),
      row(303, 31, 9003, 8001, 'approved', geometry(703), '2026-12-02T10:02:00.000Z'),
    ],
    cache: { 702: { id: 702, debounce: true } },
    cosmeticRows: [
      { id: 701, flags: 0 },
      { id: 702, flags: 2 },
    ],
    imageRows: [{ id: 31, nsfwLevel: 2 }],
  },
  {
    // Images nobody has stickered: no rows, nothing else read.
    name: 'no-placements',
    imageIds: [40, 41],
    authed: true,
    rows: [],
    cache: {},
    cosmeticRows: [],
    imageRows: [],
  },
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const spec of fixtures) {
  const listing = listingStatement(spec.imageIds, VIEWER);
  const rows = spec.rows;
  const parsed = rows.map((r) => ({ row: r, data: parseData(JSON.parse(r.data)) }));

  // keptOffPlacementIds.
  const cosmeticIds = [
    ...new Set(parsed.map((p) => p.data?.cosmeticId ?? null).filter((x) => x != null)),
  ];
  const redis = {};
  const flagsOf = {};
  const misses = [];
  for (const id of cosmeticIds) {
    const v = spec.cache[id];
    if (v) redis[`${COSMETICS}:${id}`] = { value: v, packed: packMarked(v) };
    const cached = v ? revive(v) : null;
    if (!cached || cached.debounce) {
      misses.push(id);
      continue;
    }
    if (cached.notFound) continue;
    flagsOf[id] = cached.flags;
  }
  const lookups = {};
  if (misses.length) {
    const found = spec.cosmeticRows.filter((r) => misses.includes(r.id));
    lookups.cosmetics = { ids: misses, rows: found };
    for (const r of found) flagsOf[r.id] = r.flags;
  }
  const flagged = parsed.filter((p) => p.data && ((flagsOf[p.data.cosmeticId] ?? 0) & 3) !== 0);
  const keptOff = new Set();
  if (flagged.length) {
    const imageIds = [...new Set(flagged.map((p) => p.row.targetId))];
    const found = spec.imageRows.filter((r) => imageIds.includes(r.id));
    lookups.images = { ids: imageIds, rows: found };
    const levels = new Map(found.map((r) => [r.id, r.nsfwLevel]));
    for (const p of flagged)
      if (keptOffImage(flagsOf[p.data.cosmeticId] ?? 0, levels.get(p.row.targetId) ?? 0))
        keptOff.add(p.row.id);
  }

  // countApprovedPlacements.
  const counts = {};
  for (const r of rows) {
    if (r.status !== 'approved' || keptOff.has(r.id)) continue;
    counts[r.targetId] = (counts[r.targetId] ?? 0) + 1;
  }

  // toStickerPlacementViews.
  const placements = parsed.flatMap(({ row: r, data }) => {
    if (!data || keptOff.has(r.id)) return [];
    const isParty = VIEWER === r.ownerId || VIEWER === r.placerId;
    return [
      {
        id: r.id,
        imageId: r.targetId,
        placerId: r.placerId,
        ownerId: r.ownerId,
        status: r.status,
        amount: r.amount,
        free: r.free,
        placedAt: new Date(r.createdAt),
        data: { ...data, comment: undefined, commentHidden: undefined },
        isPending: r.status === 'pending',
        hasComment: !!visibleComment(data, isParty),
      },
    ];
  });

  const value = { placements, counts };
  const input = { imageIds: spec.imageIds, ...(spec.authed ? { authed: true } : {}) };
  const fixture = {
    name: spec.name,
    now: NOW,
    request: { input: JSON.stringify({ json: input }), viewerId: VIEWER },
    redis,
    expect: {
      listing: { sql: listing.sql, args: listing.args, rows },
      lookups,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
