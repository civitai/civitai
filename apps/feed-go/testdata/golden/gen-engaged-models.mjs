// Generates engaged-models/: Node's answer to `user.getEngagedModelsByIds` (getUserEngagedModelsByIds,
// src/server/services/user.service.ts) and the two statements it sends, for the rows each fixture's
// replica holds (DESIGN.md §33).
//
// What is real Node code and what is transcribed:
//   - real: the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs);
//   - transcribed: the two statements as Kysely compiles them (listModelEngagements in
//     packages/civitai-db-queries/src/model.db.ts, listUserRecommendedReviews in
//     packages/civitai-db-queries/src/hot-reads-6.db.ts) and getUserEngagedModelsByIds' reduce.
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/engaged-models.feed-go-golden.test.ts runs the real service (through
// the real Kysely query functions) over each fixture's rows and requires the statements it sends (text
// and arguments) and the value it returns (superjson and devalue bytes) to equal the fixture's.
// internal/server/engagedmodels_golden_test.go requires feed-go's to equal them too.
//
//   GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-engaged-models.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'engaged-models');
const superjson = (await importDep('superjson')).default;

const USER = 7001;

// ---- the two statements, as Kysely's Postgres compiler writes them ----------------------------------

const marks = (first, n) => Array.from({ length: n }, (_, i) => `$${first + i}`).join(', ');

function engagementStatement(userId, modelIds) {
  return {
    sql: `select "modelId", "type" from "ModelEngagement" where "userId" = $1 and "modelId" in (${marks(
      2,
      modelIds.length
    )})`,
    args: [userId, ...modelIds],
  };
}

function reviewStatement(userId, modelIds) {
  return {
    sql: `select "ResourceReview"."modelId", "ResourceReview"."modelVersionId" from "ResourceReview" where "ResourceReview"."userId" = $1 and "ResourceReview"."recommended" = $2 and "ResourceReview"."modelId" in (${marks(
      3,
      modelIds.length
    )})`,
    args: [userId, true, ...modelIds],
  };
}

// ---- getUserEngagedModelsByIds' reduce ---------------------------------------------------------------

function answer(engagements, reviews) {
  const engagedModels = engagements.reduce((acc, { type, modelId }) => {
    if (!acc[type]) acc[type] = [];
    acc[type].push(modelId);
    return acc;
  }, {});
  engagedModels.Recommended = reviews
    .map((r) => r.modelId)
    .filter((x) => x !== undefined && x !== null);
  return engagedModels;
}

// ---- the fixtures ------------------------------------------------------------------------------------

const eng = (modelId, type) => ({ modelId, type });
const rev = (modelId, modelVersionId) => ({ modelId, modelVersionId });

// 200 ids (the schema's max): the int4 bounds, 0 and a negative id (bound and matching nothing), then
// 4..199.
const bounds = [0, -3, 2147483647, -2147483648, ...Array.from({ length: 196 }, (_, i) => i + 4)];

const fixtures = [
  {
    // Types keyed in the order the rows first name them (Hide before Favorite), each list in row order;
    // a duplicate id and an id without rows; a model recommended under two versions is listed twice.
    name: 'mixed',
    modelIds: [103, 101, 102, 999, 101],
    authed: true,
    engagements: [eng(102, 'Hide'), eng(101, 'Favorite'), eng(103, 'Hide')],
    reviews: [rev(101, 1011), rev(103, 1031), rev(101, 1012)],
  },
  {
    // No rows: `Recommended` alone, empty.
    name: 'no-rows',
    modelIds: [5],
    authed: true,
    engagements: [],
    reviews: [],
  },
  {
    // Every engagement type, Notify first and met again last; no recommendation. No `authed` key (a
    // client other than the web app's link).
    name: 'every-type',
    modelIds: [11, 12, 13, 14, 15],
    authed: false,
    engagements: [
      eng(14, 'Notify'),
      eng(13, 'Mute'),
      eng(11, 'Favorite'),
      eng(12, 'Hide'),
      eng(15, 'Notify'),
    ],
    reviews: [],
  },
  {
    // Recommendations only, in row order.
    name: 'recommended-only',
    modelIds: [21, 22],
    authed: true,
    engagements: [],
    reviews: [rev(22, 221), rev(21, 211)],
  },
  {
    // The schema's 200 ids, the int4 bounds among them, bound as they are.
    name: 'bounds',
    modelIds: bounds,
    authed: true,
    engagements: [eng(2147483647, 'Favorite'), eng(7, 'Mute')],
    reviews: [rev(7, 71)],
  },
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

for (const spec of fixtures) {
  const e = engagementStatement(USER, spec.modelIds);
  const r = reviewStatement(USER, spec.modelIds);
  const value = answer(spec.engagements, spec.reviews);
  const input = { modelIds: spec.modelIds, ...(spec.authed ? { authed: true } : {}) };
  const fixture = {
    name: spec.name,
    userId: USER,
    request: { input: JSON.stringify({ json: input }) },
    expect: {
      statements: [
        { name: 'engagements', sql: e.sql, args: e.args, rows: spec.engagements },
        { name: 'reviews', sql: r.sql, args: r.args, rows: spec.reviews },
      ],
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
