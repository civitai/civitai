// Generates active-sales/: Node's answer to `model.getActiveSales` (getActiveSalesForModels,
// src/server/services/paid-access.service.ts), the sale-window cache entries it reads, and the lookup
// statement it sends for the ids that cache does not answer, for the rows each fixture's replica holds
// (DESIGN.md §28).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the cache entries, as packages/civitai-redis/src/client.ts
//     writes them), the repo's `superjson` and `devalue` (the two response formats, devalue-body.mjs);
//   - transcribed: querySalesForModels' statement and row assembly, gatePrices / saleAnchorPrice,
//     createCachedObject's read for this cache (no L1, no stale-while-revalidate, notFound markers live,
//     a debounce marker a miss) and getActiveSalesForModels' pick (saleDiscountFor, deepest wins).
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/active-sales.feed-go-golden.test.ts runs the real service over each
// fixture's cache entries and rows and requires the statement it sends (text and arguments) and the
// value it returns (superjson and devalue bytes) to equal the fixture's.
// internal/server/activesales_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-active-sales.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked, revive } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'active-sales');
const superjson = (await importDep('superjson')).default;

const KEY = 'packed:caches:paid-access:ModelSales:v2';
const NOW = '2026-12-04T10:00:00.000Z';
const CACHED_AT = { $date: '2026-12-04T09:59:30.000Z' };
const ms = (iso) => new Date(iso).getTime();

// ---- querySalesForModels' statement, as Prisma.sql builds it (Prisma.join: one `$n` per id) ----------

function lookupStatement(ids, now) {
  const marks = ids.map((_, i) => `$${i + 1}`).join(',');
  const n = ids.length;
  const sql = `
    SELECT
      mv."modelId" AS "modelId", s.id AS "saleId", m."userId" AS "ownerId",
      pa.terms AS "terms",
      s."startsAt" AS "startsAt", s."endsAt" AS "endsAt",
      s."discountType" AS "discountType", s."discountAmount" AS "discountAmount"
    FROM "ModelVersionSaleItem" si
    JOIN "ModelVersionSale" s ON s.id = si."saleId"
    JOIN "ModelVersion" mv ON mv.id = si."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    JOIN "PaidAccess" pa ON pa."entityType" = 'ModelVersion' AND pa."entityId" = mv.id
    WHERE mv."modelId" IN (${marks})
      AND mv.status = 'Published'::"ModelStatus"
      AND pa."timeframeDays" IS NULL
      AND s."userId" = m."userId"
      AND s."endsAt" > $${n + 1}
      AND (s."canceledAt" IS NULL OR s."canceledAt" > $${n + 2})
    ORDER BY mv."modelId", s."endsAt"
  `;
  return { sql, args: [...ids, now, now] };
}

// ---- gatePrices / saleAnchorPrice (packages/civitai-buzz/src/paid-access.ts) -------------------------

function anchorPrice(terms) {
  if (!terms) return 0;
  const gen = terms?.generation && !('free' in terms.generation) ? terms.generation : undefined;
  return Math.max(terms?.download?.price ?? 0, gen?.price ?? 0);
}

// querySalesForModels' row assembly.
function assemble(rows) {
  const byModel = new Map();
  for (const r of rows) {
    const terms = JSON.parse(r.terms);
    const anchor = terms ? anchorPrice(terms) : 0;
    const entry = byModel.get(r.modelId) ?? { modelId: r.modelId, sales: [] };
    const existing = entry.sales.find((s) => s.saleId === r.saleId);
    if (existing) existing.anchorPrice = Math.max(existing.anchorPrice, anchor);
    else
      entry.sales.push({
        saleId: r.saleId,
        startsAtMs: ms(r.startsAt),
        endsAtMs: ms(r.endsAt),
        discountType: r.discountType,
        discountAmount: r.discountAmount,
        anchorPrice: anchor,
      });
    byModel.set(r.modelId, entry);
  }
  return byModel;
}

// saleDiscountFor.
function saleDiscountFor(price, sale) {
  if (price <= 0) return 0;
  const off =
    sale.discountType === 'Percent'
      ? Math.floor((price * sale.discountAmount) / 100)
      : sale.discountAmount;
  return Math.max(0, Math.min(price, off));
}

// getActiveSalesForModels' pick over the rows it holds (cache hits and looked-up misses).
function pick(rowsByModel, now) {
  const out = {};
  for (const row of Object.values(rowsByModel)) {
    let best;
    let bestOff = 0;
    for (const sale of row.sales ?? []) {
      if (sale.startsAtMs > now.getTime() || sale.endsAtMs <= now.getTime()) continue;
      const off = saleDiscountFor(sale.anchorPrice, sale);
      if (off > bestOff) {
        best = sale;
        bestOff = off;
      }
    }
    if (!best) continue;
    out[row.modelId] = {
      endsAt: new Date(best.endsAtMs),
      discountType: best.discountType,
      discountAmount: best.discountAmount,
    };
  }
  return out;
}

// ---- the fixtures ------------------------------------------------------------------------------------

const window = (saleId, startsAt, endsAt, discountType, discountAmount, anchorPrice) => ({
  saleId,
  startsAtMs: ms(startsAt),
  endsAtMs: ms(endsAt),
  discountType,
  discountAmount,
  anchorPrice,
});
const hit = (modelId, sales) => ({ modelId, sales, cachedAt: CACHED_AT });
const notFound = (modelId) => ({ modelId, notFound: true, cachedAt: CACHED_AT });
const debounce = (modelId) => ({ modelId, debounce: true });
const row = (
  modelId,
  saleId,
  terms,
  startsAt,
  endsAt,
  discountType,
  discountAmount,
  ownerId = 9001
) => ({
  modelId,
  saleId,
  ownerId,
  terms: JSON.stringify(terms),
  startsAt,
  endsAt,
  discountType,
  discountAmount,
});

const fixtures = [
  {
    // Every id answered by the cache: no statement. A duplicate id, ids out of order (the answer is
    // ascending), a notFound marker, and model 30's four windows: one not started, one ended, a 20%
    // and a 300 Buzz fixed one at a 1000 Buzz anchor (the 300 is the deeper: Percent takes 200).
    name: 'all-cached',
    ids: [30, 10, 20, 10],
    authed: true,
    cache: {
      10: hit(10, [
        window(101, '2026-12-01T00:00:00.000Z', '2026-12-08T00:00:00.000Z', 'Percent', 25, 800),
      ]),
      20: notFound(20),
      30: hit(30, [
        window(301, '2026-12-05T00:00:00.000Z', '2026-12-09T00:00:00.000Z', 'Percent', 90, 1000),
        window(302, '2026-11-20T00:00:00.000Z', '2026-12-04T10:00:00.000Z', 'Percent', 90, 1000),
        window(303, '2026-12-01T00:00:00.000Z', '2026-12-10T00:00:00.000Z', 'Percent', 20, 1000),
        window(304, '2026-12-02T00:00:00.000Z', '2026-12-06T00:00:00.000Z', 'Fixed', 300, 1000),
      ]),
    },
    rows: [],
  },
  {
    // Misses looked up: 41 absent (two versions under one sale: the dearest version's price is the
    // anchor), 42 a debounce marker with no rows (no badge), 43 absent with a sale not started yet; 40
    // a hit. The statement names the misses in the ids' order.
    name: 'misses-looked-up',
    ids: [40, 41, 42, 43],
    authed: true,
    cache: {
      40: hit(40, [
        window(401, '2026-12-03T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 'Fixed', 50, 200),
      ]),
      42: debounce(42),
    },
    rows: [
      row(
        41,
        411,
        { download: { price: 300 } },
        '2026-12-01T00:00:00.000Z',
        '2026-12-05T12:00:00.000Z',
        'Percent',
        33
      ),
      row(
        41,
        411,
        { download: { price: 500 }, generation: { price: 700 } },
        '2026-12-01T00:00:00.000Z',
        '2026-12-05T12:00:00.000Z',
        'Percent',
        33
      ),
      row(
        43,
        431,
        { download: { price: 500 } },
        '2026-12-06T00:00:00.000Z',
        '2026-12-08T00:00:00.000Z',
        'Percent',
        50
      ),
    ],
  },
  {
    // gatePrices' shapes, one model each: a free generation grant (only the download counts); a
    // generation price alone; terms with no price (anchor 0: nothing taken off, no badge); a fixed
    // discount above the price (held to the price); a percent floored (33% of 33 takes 10); a null
    // download price with a generation price.
    name: 'terms-shapes',
    ids: [51, 52, 53, 54, 55, 56],
    authed: false,
    cache: {},
    rows: [
      row(
        51,
        511,
        { download: { price: 400 }, generation: { free: true, price: 900 } },
        '2026-12-01T00:00:00.000Z',
        '2026-12-09T00:00:00.000Z',
        'Percent',
        10
      ),
      row(
        52,
        521,
        { generation: { price: 250, trialLimit: 3 } },
        '2026-12-01T00:00:00.000Z',
        '2026-12-09T00:00:00.000Z',
        'Percent',
        40
      ),
      row(53, 531, {}, '2026-12-01T00:00:00.000Z', '2026-12-09T00:00:00.000Z', 'Percent', 50),
      row(
        54,
        541,
        { download: { price: 120 } },
        '2026-12-01T00:00:00.000Z',
        '2026-12-09T00:00:00.000Z',
        'Fixed',
        500
      ),
      row(
        55,
        551,
        { download: { price: 33 } },
        '2026-12-01T00:00:00.000Z',
        '2026-12-09T00:00:00.000Z',
        'Percent',
        33
      ),
      row(
        56,
        561,
        { download: { price: null }, generation: { price: 60 } },
        '2026-12-01T00:00:00.000Z',
        '2026-12-09T00:00:00.000Z',
        'Fixed',
        15
      ),
    ],
  },
  {
    // Two sales taking the same amount off: the first in row order (the earlier end) is badged.
    name: 'equal-discounts-first-wins',
    ids: [61],
    authed: true,
    cache: {},
    rows: [
      row(
        61,
        611,
        { download: { price: 1000 } },
        '2026-12-01T00:00:00.000Z',
        '2026-12-05T00:00:00.000Z',
        'Percent',
        10
      ),
      row(
        61,
        612,
        { download: { price: 1000 } },
        '2026-12-02T00:00:00.000Z',
        '2026-12-07T00:00:00.000Z',
        'Fixed',
        100
      ),
    ],
  },
  {
    // No ids: `{}` before anything is read.
    name: 'no-ids',
    ids: [],
    authed: true,
    cache: {},
    rows: [],
  },
];

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const now = new Date(NOW);
for (const spec of fixtures) {
  const distinct = [...new Set(spec.ids)];
  const redis = {};
  const held = {};
  const misses = [];
  for (const id of distinct) {
    const v = spec.cache[id];
    if (v) redis[`${KEY}:${id}`] = { value: v, packed: packMarked(v) };
    const cached = v ? revive(v) : null;
    if (!cached || cached.debounce) {
      if (spec.ids.length) misses.push(id);
      continue;
    }
    if (cached.notFound) continue;
    delete cached.cachedAt;
    held[String(cached.modelId)] = cached;
  }
  const statements = [];
  if (misses.length) {
    const st = lookupStatement(misses, now);
    statements.push({
      name: 'lookup',
      sql: st.sql,
      args: JSON.parse(JSON.stringify(st.args)),
      rows: spec.rows,
    });
    for (const [id, entry] of assemble(spec.rows)) held[String(id)] = entry;
  }
  // createCachedObject's fetch returns `Object.fromEntries(... [modelId, x])`: integer keys ascending.
  const byModel = Object.fromEntries(Object.entries(held));
  const value = spec.ids.length ? pick(byModel, now) : {};
  const input = { ids: spec.ids, ...(spec.authed ? { authed: true } : {}) };
  const fixture = {
    name: spec.name,
    now: NOW,
    request: { input: JSON.stringify({ json: input }) },
    redis,
    expect: {
      statements,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
