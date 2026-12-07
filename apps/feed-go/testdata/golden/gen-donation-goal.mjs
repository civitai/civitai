// Generates donation-goal/: Node's answer to `modelVersion.donationGoal` (modelVersionDonationGoalHandler,
// src/server/controllers/model-version.controller.ts) for a signed-in viewer who neither owns the version's
// model nor moderates, the cache entries it reads, the rows each read answers with, and the lookup
// statements the public donation-goal cache sends for an id it does not hold (DESIGN.md §34).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the cache entries, as packages/civitai-redis/src/client.ts
//     writes them), kysely's Postgres compiler (the two lookup statements the cache's lookupFn sends
//     through Kysely), the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs);
//   - transcribed: the visibility gate (canViewModelVersionStatus, canViewPoiModel, the private check),
//     publicDonationGoalsLookupFn (src/server/redis/donation-goals-cache.ts) and its SUM statement,
//     getDonationGoals' display filters (the live timed gate, the creator opt-out), getPaidAccess's
//     cached row, and createCachedObject's read for these caches (no L1, no stale-while-revalidate, a
//     debounce marker a miss).
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/donation-goal.feed-go-golden.test.ts runs the real visibility gate and
// the real service over each fixture's cache entries and rows and requires the statements it sends
// (text and arguments) and the value it returns (superjson and devalue bytes) to equal the fixture's.
// internal/server/donationgoal_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-donation-goal.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked, revive } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'donation-goal');
const superjson = (await importDep('superjson')).default;
const kysely = await importDep('kysely');

const KEY_GOALS = 'packed:caches:model-version-public-donation-goals';
const KEY_PAID = 'packed:caches:paid-access:ModelVersion';
const KEY_MEMBER = 'packed:caches:creator-membership-valid';
const NOW = '2026-12-04T10:00:00.000Z';
const CACHED_AT = { $date: '2026-12-04T09:30:00.000Z' };
const VIEWER = 7001;

// ---- the lookup's statements --------------------------------------------------------------------------

// kysely's Postgres compiler with no connection: the text and parameters the replica client sends.
const compiler = new kysely.Kysely({
  dialect: {
    createAdapter: () => new kysely.PostgresAdapter(),
    createDriver: () => new kysely.DummyDriver(),
    createIntrospector: (db) => new kysely.PostgresIntrospector(db),
    createQueryCompiler: () => new kysely.PostgresQueryCompiler(),
  },
});

// listExistingModelVersionIds (packages/civitai-db-queries/src/hot-reads-6.db.ts).
function existsStatement(ids) {
  const q = compiler
    .selectFrom('ModelVersion')
    .select('ModelVersion.id')
    .where('ModelVersion.id', 'in', ids)
    .compile();
  return { sql: q.sql, args: [...q.parameters] };
}

// listActiveModelVersionDonationGoals (the same file).
function goalsStatement(ids) {
  const q = compiler
    .selectFrom('DonationGoal')
    .select([
      'DonationGoal.id',
      'DonationGoal.goalAmount',
      'DonationGoal.title',
      'DonationGoal.active',
      'DonationGoal.userId',
      'DonationGoal.createdAt',
      'DonationGoal.description',
      'DonationGoal.entityId',
    ])
    .where('DonationGoal.entityType', '=', 'ModelVersion')
    .where('DonationGoal.entityId', 'in', ids)
    .where('DonationGoal.active', '=', true)
    .compile();
  return { sql: q.sql, args: [...q.parameters] };
}

// publicDonationGoalsLookupFn's SUM, as Prisma.sql builds it (Prisma.join: one `$n` per goal id).
function totalsStatement(goalIds) {
  const marks = goalIds.map((_, i) => `$${i + 1}`).join(',');
  const sql = `
      SELECT
        "donationGoalId",
        SUM("amount")::int as total
      FROM "Donation"
      WHERE "donationGoalId" IN (${marks})
      GROUP BY "donationGoalId"
    `;
  return { sql, args: [...goalIds] };
}

// ---- the Node path, transcribed --------------------------------------------------------------------------

// canViewModelVersionStatus + canViewPoiModel + the private check, for a viewer who is neither the owner
// nor a moderator (filterViewableModelVersions).
function viewable(v, now) {
  const published =
    v.model.status === 'Published' &&
    v.status === 'Published' &&
    (!v.publishedAt || new Date(v.publishedAt) <= now);
  const isPrivate = v.model.availability === 'Private' || v.availability === 'Private';
  return published && !v.model.poi && !isPrivate;
}

// The cache's read of one id: an entry (a debounce marker is a miss), or nothing. Kept in its marked
// form ({"$date": …}); the answer is revived once, at the end.
function cachedEntry(spec, key) {
  const v = spec.redis[key];
  if (!v) return undefined;
  return v.debounce ? undefined : v;
}

// --- the fixtures ----------------------------------------------------------------------------------------

const goal = (id, userId, createdAt, title, description, goalAmount, total) => ({
  id,
  goalAmount,
  title,
  active: true,
  userId,
  createdAt: { $date: createdAt },
  description,
  total,
});
const goalsEntry = (modelVersionId, g) => ({ modelVersionId, goal: g, cachedAt: CACHED_AT });
const paidEntry = (entityId, ownerId, endsAt, timeframeDays) => ({
  entityId,
  ownerId,
  endsAtMs: endsAt == null ? null : new Date(endsAt).getTime(),
  timeframeDays,
  terms: { download: { price: 500 } },
  sales: [],
  cachedAt: CACHED_AT,
});
const paidNotFound = (entityId) => ({ entityId, notFound: true, cachedAt: CACHED_AT });
const version = (
  id,
  ownerId,
  { publishedAt = '2026-11-20T00:00:00.000Z', availability = 'Public' } = {}
) => ({
  id,
  status: 'Published',
  publishedAt,
  availability,
  model: { userId: ownerId, status: 'Published', availability: 'Public', poi: false },
});
const goalRow = (id, userId, createdAt, title, description, goalAmount, entityId) => ({
  id,
  goalAmount,
  title,
  active: true,
  userId,
  createdAt,
  description,
  entityId,
});

const fixtures = [
  {
    // The goal cached, its timed gate live, its owner's settings null: shown. The version is an early
    // access one (not Private), so it is visible.
    name: 'cached-goal-shown',
    id: 501,
    authed: true,
    version: version(501, 9101, { availability: 'EarlyAccess' }),
    redis: {
      [`${KEY_GOALS}:501`]: goalsEntry(
        501,
        goal(
          801,
          9101,
          '2026-11-21T08:30:00.000Z',
          'Train the next version',
          'GPU hours',
          5000,
          1250
        )
      ),
      [`${KEY_PAID}:501`]: paidEntry(501, 9101, '2026-12-10T00:00:00.000Z', 14),
    },
    users: [{ id: 9101, settings: null }],
    lookup: null,
  },
  {
    // A version with no goal: null (the gate is a notFound marker, a free version).
    name: 'cached-no-goal',
    id: 502,
    authed: false,
    version: version(502, 9102, { publishedAt: null }),
    redis: {
      [`${KEY_GOALS}:502`]: goalsEntry(502, null),
      [`${KEY_PAID}:502`]: paidNotFound(502),
    },
    users: [],
    lookup: null,
  },
  {
    // No entry: looked up (the version exists, one active goal with a null description, 640 donated).
    // The gate is not cached either (Node reads its row); its owner opted out but holds no valid
    // membership: shown.
    name: 'miss-looked-up',
    id: 503,
    authed: true,
    version: version(503, 9103),
    redis: {
      [`${KEY_MEMBER}:9103`]: false,
    },
    paidAccessRows: [
      {
        entityId: 503,
        ownerId: 9103,
        endsAt: '2026-12-08T00:00:00.000Z',
        timeframeDays: 10,
        terms: { download: { price: 300 } },
      },
    ],
    users: [{ id: 9103, settings: { hideDonationGoals: true } }],
    lookup: {
      exists: [{ id: 503 }],
      goals: [goalRow(803, 9103, '2026-11-25T12:00:00.000Z', 'Dataset cleanup', null, 2000, 503)],
      totals: [{ donationGoalId: 803, total: 640 }],
    },
  },
  {
    // A bust's debounce marker: looked up (no donation yet: total 0). The gate's window ends exactly now:
    // over, so null.
    name: 'debounce-window-ended',
    id: 504,
    authed: true,
    version: version(504, 9104),
    redis: {
      [`${KEY_GOALS}:504`]: { modelVersionId: 504, debounce: true },
      [`${KEY_PAID}:504`]: paidEntry(504, 9104, NOW, 7),
    },
    users: [],
    lookup: {
      exists: [{ id: 504 }],
      goals: [goalRow(804, 9104, '2026-11-30T00:00:00.000Z', 'Upkeep', 'monthly', 900, 504)],
      totals: [],
    },
  },
  {
    // The goal's own user (not the model's owner) opted out with a truthy non-boolean and holds a valid
    // membership: hidden, null.
    name: 'hidden-for-member',
    id: 505,
    authed: true,
    version: version(505, 9105),
    redis: {
      [`${KEY_GOALS}:505`]: goalsEntry(
        505,
        goal(805, 9115, '2026-11-22T00:00:00.000Z', 'Hidden goal', 'x', 3000, 75)
      ),
      [`${KEY_PAID}:505`]: paidEntry(505, 9105, '2026-12-12T00:00:00.000Z', 21),
      [`${KEY_MEMBER}:9115`]: true,
    },
    users: [{ id: 9115, settings: { hideDonationGoals: 'yes', theme: 'dark' } }],
    lookup: null,
  },
  {
    // No entry, and no active goal: null, no SUM sent.
    name: 'lookup-no-goal',
    id: 506,
    authed: false,
    version: version(506, 9106),
    redis: {
      [`${KEY_PAID}:506`]: paidNotFound(506),
    },
    users: [],
    lookup: { exists: [{ id: 506 }], goals: [], totals: null },
  },
  {
    // A permanent gate (no end): the goal shows only in a timed window, so null.
    name: 'permanent-gate',
    id: 507,
    authed: true,
    version: version(507, 9107),
    redis: {
      [`${KEY_GOALS}:507`]: goalsEntry(
        507,
        goal(807, 9107, '2026-11-23T00:00:00.000Z', 'Permanent', 'p', 4000, 10)
      ),
      [`${KEY_PAID}:507`]: paidEntry(507, 9107, null, null),
    },
    users: [],
    lookup: null,
  },
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const now = new Date(NOW);
for (const spec of fixtures) {
  if (!viewable(spec.version, now)) throw new Error(`${spec.name}: the version is not viewable`);
  const statements = [];
  let g = null;
  const entry = cachedEntry(spec, `${KEY_GOALS}:${spec.id}`);
  if (entry) {
    g = entry.goal ?? null;
  } else {
    const { exists, goals, totals } = spec.lookup;
    statements.push({
      name: 'exists',
      client: 'kysely',
      ...existsStatement([spec.id]),
      rows: exists,
    });
    statements.push({ name: 'goals', client: 'kysely', ...goalsStatement([spec.id]), rows: goals });
    if (goals.length) {
      statements.push({
        name: 'totals',
        client: 'prisma',
        ...totalsStatement(goals.map((x) => x.id)),
        rows: totals,
      });
      const { entityId, createdAt, ...rest } = goals[0];
      const total = totals.find((t) => t.donationGoalId === goals[0].id)?.total ?? 0;
      g = {
        id: rest.id,
        goalAmount: rest.goalAmount,
        title: rest.title,
        active: rest.active,
        userId: rest.userId,
        createdAt: { $date: createdAt },
        description: rest.description,
        total,
      };
      void entityId;
    }
  }
  let value = null;
  if (g) {
    // getPaidAccess: the cached row, else the row Node reads.
    const paid = cachedEntry(spec, `${KEY_PAID}:${spec.id}`);
    let endsAt = null;
    if (paid && !paid.notFound) endsAt = paid.endsAtMs != null ? new Date(paid.endsAtMs) : null;
    if (!paid) {
      const row = (spec.paidAccessRows ?? []).find((r) => r.entityId === spec.id);
      endsAt = row?.endsAt ? new Date(row.endsAt) : null;
    }
    const live = endsAt != null && endsAt > now;
    // getHiddenGoalOwnerIds over the goal's own user.
    const owner = spec.users.find((u) => u.id === g.userId);
    const optedOut = !!owner?.settings?.hideDonationGoals;
    const member = optedOut && spec.redis[`${KEY_MEMBER}:${g.userId}`] === true;
    value = live && !member ? g : null;
  }
  const input = { id: spec.id, ...(spec.authed ? { authed: true } : {}) };
  const redis = {};
  for (const [key, v] of Object.entries(spec.redis))
    redis[key] = { value: v, packed: packMarked(v) };
  const fixture = {
    name: spec.name,
    now: NOW,
    viewer: { id: VIEWER },
    request: { input: JSON.stringify({ json: input }) },
    redis,
    rows: {
      visibility: spec.version,
      paidAccess: spec.paidAccessRows ?? [],
      users: spec.users,
    },
    expect: {
      statements,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(revive(value)) } }),
      devalueBody: devalueBody(revive(value)),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
