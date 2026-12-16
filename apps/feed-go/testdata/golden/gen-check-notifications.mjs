// Generates check-notifications/: Node's answer to `user.checkNotifications`
// (checkUserNotificationsHandler, src/server/controllers/user.controller.ts) for a signed-in session
// that is not a moderator, the notification service's answers to its count call, the statements it
// sends to the replica and the two Prisma reads it makes (DESIGN.md §35).
//
// What is real Node code and what is transcribed:
//   - real: Kysely's Postgres compiler (the held-boxes, prizes and placements statements' text and
//     parameters), the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs);
//   - transcribed: the three Kysely builder chains (packages/civitai-db-queries hot-reads-7.db.ts,
//     hot-reads-5.db.ts, placement.db.ts), getPendingCollectionReviewCounts' Prisma.sql statement
//     (collection.service.ts, collection-review.sql.ts, image-visibility.ts,
//     minor-content-gate.sql.ts), resolveImageFeedAddonExclusions over the default addons,
//     countNotifications' attempts and map, summarizeUnreadCounts, mysteryBoxesHiddenIn and
//     countHeldMysteryBoxes, and the handler's answer.
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/check-notifications.feed-go-golden.test.ts runs the real handler over
// each fixture's answers and rows (the notification service faked at fetch) and requires the calls it
// makes and the value it returns (superjson and devalue bytes) to equal the fixture's.
// internal/server/checknotifications_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-check-notifications.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'check-notifications');
const superjson = (await importDep('superjson')).default;
const { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } =
  await importDep('kysely');

const VIEWER = 4140901;
const INPUT = JSON.stringify({ json: { authed: true } });
const REGIONS_KEY = 'mysteryBox:blockedRegions';

// ---- the Kysely statements, compiled by Kysely -------------------------------------------------------

const kysely = new Kysely({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

/** countHeldItemsByDefinitionId({ holderType: 'user', holderId, type: 'box', statuses }). */
function heldStatement(userId) {
  const { sql: text, parameters } = kysely
    .selectFrom('Item')
    .innerJoin('ItemDefinition', 'ItemDefinition.id', 'Item.itemDefinitionId')
    .select(['Item.itemDefinitionId', sql`count(*)::int`.as('count')])
    .where('Item.holderType', '=', 'user')
    .where('Item.holderId', '=', userId)
    .where('ItemDefinition.type', '=', 'box')
    .where('ItemDefinition.status', 'in', ['published', 'archived'])
    .groupBy('Item.itemDefinitionId')
    .compile();
  return { sql: text, args: [...parameters] };
}

/** countUnclaimedPrizes(userId). */
function prizesStatement(userId) {
  const { sql: text, parameters } = kysely
    .selectFrom('Prize')
    .select(sql`count(*)::int`.as('count'))
    .where('Prize.userId', '=', userId)
    .where('Prize.claimedAt', 'is', null)
    .where('Prize.voidedAt', 'is', null)
    .compile();
  return { sql: text, args: [...parameters] };
}

/** countPendingPlacementsBySurface(ownerId). */
function placementsStatement(ownerId) {
  const { sql: text, parameters } = kysely
    .selectFrom('Placement')
    .select((eb) => ['surface', eb.fn.countAll().as('count')])
    .where('ownerId', '=', ownerId)
    .where('status', '=', 'pending')
    .groupBy('surface')
    .compile();
  return { sql: text, args: [...parameters] };
}

// ---- getPendingCollectionReviewCounts' Prisma.sql statement -----------------------------------------

class B {
  args = [];
  arg(v) {
    this.args.push(v);
    return `$${this.args.length}`;
  }
}

// DEFAULT_BROWSING_SETTINGS_ADDONS (the cache cluster holds none in these fixtures).
const PEOPLE = [5161, 5162, 5188, 5249, 130818, 130820, 133182, 130401, 110980];
const CHILD = [5351, 306619, 154326, 161829, 163032];
const DEFAULT_ADDONS = [
  { type: 'none', nsfwLevels: [8, 16] },
  { type: 'some', nsfwLevels: [1, 2, 4, 8, 16], disablePoi: true, excludedTagIds: PEOPLE },
  { type: 'some', nsfwLevels: [4, 8, 16], disableMinor: true, excludedTagIds: CHILD },
];

/** resolveImageFeedAddonExclusions({ browsingLevel: levels, viewer: { id, isModerator: false } }). */
function exclusions(levels) {
  const level = (levels || 1) & 31 || 1;
  const out = { disablePoi: false, disableMinor: false, excludedTagIds: [] };
  for (const a of DEFAULT_ADDONS) {
    const mask = a.nsfwLevels.reduce((m, l) => m | l, 0);
    const inter = level & mask;
    const apply =
      (a.type === 'some' && inter !== 0) ||
      (a.type === 'all' && inter === mask) ||
      (a.type === 'none' && inter === 0);
    if (!apply) continue;
    if (a.disablePoi !== undefined) out.disablePoi = a.disablePoi;
    if (a.disableMinor !== undefined) out.disableMinor = a.disableMinor;
    out.excludedTagIds.push(...(a.excludedTagIds ?? []));
  }
  out.excludedTagIds = [...new Set(out.excludedTagIds)];
  return out;
}

const enumArg = (b, v, type) => `${b.arg(v)}::"${type}"`;
const imageReviewed = (b, alias) => {
  const t = `"${alias}"`;
  return `(
    ${t}."ingestion" = ${enumArg(b, 'Scanned', 'ImageIngestionStatus')}
    OR (
      ${t}."nsfwLevelLocked" = TRUE
      AND ${t}."ingestion" NOT IN (${enumArg(b, 'Blocked', 'ImageIngestionStatus')},${enumArg(
    b,
    'NotFound',
    'ImageIngestionStatus'
  )})
      AND NOT (
        ${t}."ingestion" = ${enumArg(b, 'Error', 'ImageIngestionStatus')}
        AND (
          COALESCE(${t}."metadata"->>'nsfwLevelReason', '') = ${b.arg('Knights Vote')}
          OR (
  COALESCE(${t}."scanJobs"->'error'->>'failureClass', '') = ${b.arg('permanent')}
  OR COALESCE(${t}."scanJobs"->'lastFailure'->>'failureClass', '') = ${b.arg('permanent')}
  OR COALESCE(${t}."scanJobs"->'permanentFailure' = 'true'::jsonb, FALSE)
)
        )
      )
    )
  )`;
};
const imageExclusions = (b, viewerId, ex) => {
  const own = (owner) => ` OR ${owner} = ${b.arg(viewerId)}`;
  const clauses = [
    `(NOT ((COALESCE(rv_i."minor", FALSE)) AND (rv_i."nsfwLevel" IS NULL OR rv_i."nsfwLevel" = 0 OR rv_i."nsfwLevel" >= ${b.arg(
      4
    )}))${own('rv_i."userId"')})`,
  ];
  if (ex.disableMinor) clauses.push(`(rv_i."minor" != TRUE${own('rv_i."userId"')})`);
  if (ex.disablePoi) clauses.push(`(rv_i."poi" != TRUE${own('rv_ip."userId"')})`);
  if (ex.excludedTagIds.length)
    clauses.push(`(NOT EXISTS (
      SELECT 1 FROM "TagsOnImageDetails" rv_toi
      WHERE rv_toi."imageId" = rv_i.id
        AND rv_toi."tagId" IN (${ex.excludedTagIds.map((id) => b.arg(id)).join(',')})
        AND rv_toi."disabled" = FALSE
    )${own('rv_i."userId"')})`);
  return clauses.join(' AND ');
};
const visibleTarget = (b, levels, viewerId, ex) => `(CASE
  WHEN ci."modelId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "ModelMetric" rv_mm
    WHERE rv_mm."modelId" = ci."modelId"
      AND rv_mm."status" = ${enumArg(b, 'Published', 'ModelStatus')}
      AND (rv_mm."nsfwLevel" & ${b.arg(levels)}) != 0
      AND (rv_mm."mode" IS NULL OR rv_mm."mode" NOT IN (
        ${enumArg(b, 'Archived', 'ModelModifier')}, ${enumArg(b, 'TakenDown', 'ModelModifier')}
      ))
      AND rv_mm."availability" != 'Private'::"Availability"
  )
  WHEN ci."postId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Post" rv_p
    WHERE rv_p.id = ci."postId"
      AND rv_p."publishedAt" <= now()
      AND rv_p."availability" != 'Private'::"Availability"
      AND NOT rv_p."tosViolation"
      AND (rv_p."nsfwLevel" & ${b.arg(levels)}) != 0
  )
  WHEN ci."imageId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Image" rv_i
    JOIN "Post" rv_ip ON rv_ip.id = rv_i."postId"
    WHERE rv_i.id = ci."imageId"
      AND ((rv_i."nsfwLevel" & ${b.arg(levels)}) != 0 OR rv_i."nsfwLevel" = 0)
      AND ((rv_i."nsfwLevel" & ${b.arg(60)}) = 0 OR NOT rv_i."modelRestricted")
      AND (rv_i."nsfwLevel" = 0 OR ${imageReviewed(b, 'rv_i')})
      AND rv_i."needsReview" IS NULL
      AND ((rv_i."nsfwLevel" != 0 AND NOT rv_i."acceptableMinor") OR ci."addedById" = rv_i."userId")
      AND rv_i."ingestion" != 'Blocked'::"ImageIngestionStatus"
      AND rv_i."blockedFor" IS NULL
      AND rv_ip."availability" != 'Private'::"Availability"
      AND rv_ip."publishedAt" <= now()
      AND rv_ip."metadata"->>'unpublishedAt' IS NULL
      AND ${imageExclusions(b, viewerId, ex)}
  )
  WHEN ci."articleId" IS NOT NULL THEN EXISTS (
    SELECT 1 FROM "Article" rv_a
    WHERE rv_a.id = ci."articleId"
      AND rv_a."status" = ${enumArg(b, 'Published', 'ArticleStatus')}
      AND rv_a."publishedAt" IS NOT NULL
      AND rv_a."ingestion" = 'Scanned'::"ArticleIngestionStatus"
      AND rv_a."availability" != 'Private'::"Availability"
      AND (rv_a."nsfwLevel" & ${b.arg(levels)}) != 0
  )
  ELSE false
END)`;

function reviewsStatement(userId, levels) {
  const b = new B();
  const text = `
    SELECT ci."collectionId", count(*)::int AS pending
    FROM "CollectionItem" ci
    WHERE ci."status" = ${enumArg(b, 'REVIEW', 'CollectionItemStatus')}
      AND ci."collectionId" IN (
        SELECT c."id" FROM "Collection" c WHERE c."userId" = ${b.arg(userId)}
        UNION
        SELECT cc."collectionId" FROM "CollectionContributor" cc
         WHERE cc."userId" = ${b.arg(userId)}
           AND ${enumArg(b, 'MANAGE', 'CollectionContributorPermission')}
               = ANY(cc."permissions")
      )
      AND ${visibleTarget(b, levels, userId, exclusions(levels))}
    GROUP BY ci."collectionId"
  `;
  return { sql: text, args: b.args };
}

// ---- the handler, transcribed -------------------------------------------------------------------------

/** countNotifications' attempts (two: 1.5 s each, one retry of a 429, 5xx or unparsable answer). */
function countRows(attempts) {
  for (let i = 0; i < attempts.length; i++) {
    const { status, body } = attempts[i];
    let retryable;
    if (status < 200 || status >= 300) retryable = status === 429 || status >= 500;
    else {
      try {
        return { rows: JSON.parse(body), used: i + 1 };
      } catch {
        retryable = true;
      }
    }
    if (!retryable || i >= 1) return { rows: [], used: i + 1, degraded: true };
  }
  throw new Error('attempts ran out before an answer or a final failure');
}

function summarize(rows) {
  const counts = { all: 0 };
  for (const { category, count } of rows) {
    counts[category.toLowerCase()] = Number(count);
    counts.all += Number(count);
  }
  return { ...counts, unreadCountsAreFloors: rows.some((row) => row.floor) ? 1 : 0 };
}

function blockedIn(country, blocked) {
  if (!blocked.length) return false;
  const code = country?.trim().toUpperCase();
  if (!code || !/^[A-Z]{2}$/.test(code) || code === 'XX') return true;
  return blocked.includes(code);
}

const isEvent = (params) =>
  !!params && typeof params === 'object' && typeof params.event === 'string';

// Each spec: the request (host, headers, flags), the count's attempts, and the replica's answers. A
// statement's `error` makes it fail (Node's `.catch` degrades its part to zero).
const specs = [
  {
    name: 'full-menu',
    host: 'red.example.test',
    canViewNsfw: true,
    headers: { 'cf-ipcountry': 'US' },
    mysteryBox: true,
    userMenuV2: true,
    attempts: [
      {
        status: 200,
        body: '[{"category":"Comment","count":"4"},{"category":"Update","count":2,"floor":true}]',
      },
    ],
    regions: null, // no KeyValue row: no country blocked
    held: [
      [4140011, 2],
      [4140012, 1],
    ],
    definitions: [
      { id: 4140011, params: { emptyRule: 'keep' } },
      { id: 4140012, params: {} },
    ],
    prizes: [[2]],
    placements: [
      ['sticker', 3],
      ['remixGallery', 1],
    ],
    reviews: [
      [4140501, 4],
      [4140502, 1],
    ],
    degraded: [],
  },
  {
    name: 'count-retried-flags-off',
    host: 'green.example.test',
    canViewNsfw: false,
    headers: {},
    mysteryBox: false,
    userMenuV2: false,
    attempts: [
      { status: 503, body: 'unavailable' },
      { status: 200, body: '[{"category":"Milestone","count":7}]' },
    ],
    placements: [],
    reviews: [],
    degraded: [],
  },
  {
    name: 'count-5xx-degraded-region-blocked',
    host: 'red.example.test',
    canViewNsfw: true,
    headers: { 'cf-ipcountry': 'DE' },
    mysteryBox: true,
    userMenuV2: true,
    attempts: [
      { status: 503, body: 'unavailable' },
      { status: 502, body: '' },
    ],
    regions: ['DE'],
    prizes: [[0]],
    placements: [['sticker', 1]],
    reviews: [[4140503, 2]],
    degraded: ['notifications'],
  },
  {
    name: 'count-4xx-degraded-country-unknown',
    host: 'red.example.test',
    canViewNsfw: true,
    headers: {},
    mysteryBox: true,
    userMenuV2: false,
    attempts: [{ status: 401, body: 'unauthorized' }],
    regions: ['DE', ' fr '],
    placements: [],
    reviews: [],
    degraded: ['notifications'],
  },
  {
    name: 'duplicate-categories-uk-blocked',
    host: 'green.example.test',
    canViewNsfw: false,
    headers: { 'cf-ipcountry': 'US', 'x-isuk': '1' },
    mysteryBox: true,
    userMenuV2: true,
    attempts: [
      {
        status: 200,
        body: '[{"category":"Comment","count":1},{"category":"Buzz","count":2,"floor":0},{"category":"comment","count":5,"floor":1}]',
      },
    ],
    regions: ['gb'],
    prizes: [[1]],
    placements: [['remixGallery', 2]],
    reviews: [[4140504, 3]],
    degraded: [],
  },
  {
    name: 'reads-degraded',
    host: 'red.example.test',
    canViewNsfw: true,
    headers: { 'cf-ipcountry': 'US' },
    mysteryBox: true,
    userMenuV2: true,
    attempts: [{ status: 200, body: '[{"category":"System","count":1}]' }],
    regions: [],
    held: 'error',
    prizes: 'error',
    placements: 'error',
    reviews: 'error',
    degraded: ['boxes', 'prizes', 'placements', 'collection-reviews'],
  },
  {
    name: 'no-held-boxes-lowercase-country',
    host: 'blue.example.test',
    canViewNsfw: true,
    headers: { 'cf-ipcountry': 'us' },
    mysteryBox: true,
    userMenuV2: true,
    attempts: [{ status: 200, body: '[]' }],
    regions: ['DE'],
    held: [],
    prizes: [[0]],
    placements: [],
    reviews: [],
    degraded: [],
  },
  {
    name: 'count-not-json-degraded',
    host: 'red.example.test',
    canViewNsfw: true,
    headers: { 'cf-ipcountry': 'US' },
    mysteryBox: false,
    userMenuV2: true,
    attempts: [
      { status: 200, body: 'not json' },
      { status: 200, body: '{"truncated":' },
    ],
    prizes: [[5]],
    placements: [['sticker', 2]],
    reviews: [],
    degraded: ['notifications'],
  },
];

const levelsOf = (spec) => (spec.canViewNsfw ? 31 : 3);
const countryOf = (headers) => {
  const uk = headers['x-isuk'];
  if (uk === 'true' || uk === '1') return 'GB';
  return headers['cf-ipcountry'] ?? null;
};

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const spec of specs) {
  const statements = [];
  const prisma = {};
  const failed = (rows) => rows === 'error';
  const statement = (name, st, columns, rows) =>
    statements.push({
      name,
      ...st,
      columns,
      ...(failed(rows) ? { error: 'statement failed', rows: [] } : { rows }),
    });

  // unopenedBoxes
  let unopenedBoxes = 0;
  if (spec.mysteryBox) {
    prisma.keyValue = {
      args: { where: { key: REGIONS_KEY }, select: { value: true } },
      row: spec.regions === null ? null : { value: spec.regions },
    };
    const blocked = (spec.regions ?? []).map((c) => c.trim().toUpperCase());
    if (!blockedIn(countryOf(spec.headers), blocked)) {
      statement('held', heldStatement(VIEWER), ['itemDefinitionId', 'count'], spec.held);
      if (!failed(spec.held) && spec.held.length) {
        const held = new Map(spec.held);
        prisma.itemDefinition = {
          ids: [...held.keys()],
          rows: spec.definitions,
        };
        for (const box of spec.definitions) {
          if (isEvent(box.params)) throw new Error(`${spec.name}: an event box is a hand-back`);
          unopenedBoxes += held.get(box.id) ?? 0;
        }
      }
    }
  }
  // unclaimedPrizes
  let unclaimedPrizes = 0;
  if (spec.userMenuV2) {
    statement('prizes', prizesStatement(VIEWER), ['count'], spec.prizes);
    if (!failed(spec.prizes)) unclaimedPrizes = spec.prizes[0][0];
  }
  // pendingPlacements
  statement('placements', placementsStatement(VIEWER), ['surface', 'count'], spec.placements);
  const bySurface = new Map(failed(spec.placements) ? [] : spec.placements);
  const sticker = bySurface.get('sticker') ?? 0;
  const remix = bySurface.get('remixGallery') ?? 0;
  // pendingCollectionReviews
  statement(
    'reviews',
    reviewsStatement(VIEWER, levelsOf(spec)),
    ['collectionId', 'pending'],
    spec.reviews
  );
  const reviews = failed(spec.reviews) ? 0 : spec.reviews.reduce((t, [, n]) => t + n, 0);
  // the count
  const { rows } = countRows(spec.attempts);
  const parsed = rows.map((c) => ({
    category: c.category,
    count: Number(c.count),
    ...(c.floor ? { floor: true } : {}),
  }));

  const value = {
    ...summarize(parsed),
    pendingPlacements: sticker + remix,
    pendingStickerPlacements: sticker,
    pendingRemixSubmissions: remix,
    pendingCollectionReviews: reviews,
    unopenedBoxes,
    unclaimedPrizes,
  };
  const fixture = {
    name: spec.name,
    viewer: { id: VIEWER },
    features: {
      mysteryBox: spec.mysteryBox,
      userMenuV2: spec.userMenuV2,
      canViewNsfw: spec.canViewNsfw,
    },
    request: { host: spec.host, headers: spec.headers, input: INPUT },
    levels: levelsOf(spec),
    notifications: {
      body: JSON.stringify({ userId: VIEWER, unread: true }),
      attempts: spec.attempts,
      used: countRows(spec.attempts).used,
    },
    prisma,
    statements,
    expect: {
      degraded: spec.degraded,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
