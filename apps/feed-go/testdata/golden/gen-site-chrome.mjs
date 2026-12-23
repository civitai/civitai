// Generates site-chrome/: Node's answers to the page-chrome procedures `system.getLiveNow`
// (getLiveNow, src/server/services/system-cache.ts) and `system.getSiteStatus` (getSiteStatus,
// src/server/services/site-status.service.ts), with the cache-cluster value each reads, and
// `bug.getLatest` (getLatestBugUpdate, src/server/services/bug.service.ts), with the findFirst arguments
// it sends for the request's domain color and the row the replica answers (DESIGN.md §39).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the site-status state, as `redis.packed.set` writes it), the
//     repo's `superjson` and `devalue` (the two response formats);
//   - transcribed: getLatestBugUpdate's findFirst arguments, getLiveNow's `=== 'true'` and currentDot (src/shared/utils/site-status.ts: null
//     without a state or past SITE_STATUS_STALE_MS since checkedAt, else the state's dot).
//
// The transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/site-chrome.feed-go-golden.test.ts runs the real services over each
// fixture's value at its instant and requires the bytes to equal the fixture's.
// internal/server/sitechrome_golden_test.go requires feed-go's to equal them too.
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-site-chrome.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'site-chrome');
const superjson = (await importDep('superjson')).default;

const LIVE_NOW = 'live-now';
const SITE_STATUS = 'site-status';
const STALE_MS = 10 * 60 * 1000;
const NOW = '2026-12-23T15:00:00.000Z';
const nowMs = Date.parse(NOW);

// currentDot (src/shared/utils/site-status.ts).
function currentDot(state, now) {
  if (!state || now - state.checkedAt > STALE_MS) return null;
  return state.dot;
}

const state = (dot, overall, checkedAt) => ({
  dot,
  overall,
  yellowStreak: 0,
  easeStreak: 0,
  checkedAt,
});

const fixtures = [];

// ---- system.getLiveNow ------------------------------------------------------------------------------
for (const [name, value] of [
  ['live-now-true', 'true'],
  ['live-now-false', 'false'],
  ['live-now-missing', null],
  ['live-now-other-string', 'TRUE'],
  ['live-now-empty', ''],
]) {
  const answer = value === 'true';
  fixtures.push({
    name,
    procedure: 'system.getLiveNow',
    now: NOW,
    redis: value === null ? {} : { [LIVE_NOW]: { string: value } },
    answer,
  });
}

// ---- system.getSiteStatus ---------------------------------------------------------------------------
for (const [name, value] of [
  ['site-status-missing', null],
  ['site-status-red-fresh', state('red', 'down', nowMs - 60_000)],
  ['site-status-yellow-fresh', state('yellow', 'degraded', nowMs - 5_000)],
  ['site-status-null-dot', state(null, 'up', nowMs - 60_000)],
  // Exactly the stale window: `>` is not met, the dot still shows.
  ['site-status-red-at-stale-edge', state('red', 'down', nowMs - STALE_MS)],
  // One millisecond past it: stale, no dot.
  ['site-status-red-stale', state('red', 'down', nowMs - STALE_MS - 1)],
  // A read stamped after this instant (the poller's clock ahead): not stale.
  ['site-status-yellow-future-check', state('yellow', 'maintenance', nowMs + 30_000)],
  // A fractional stamp (msgpackr writes it as a float64) a hair past the window.
  ['site-status-fractional-stale', state('red', 'down', nowMs - STALE_MS - 0.5)],
]) {
  const answer = { dot: currentDot(value, nowMs) };
  fixtures.push({
    name,
    procedure: 'system.getSiteStatus',
    now: NOW,
    redis: value === null ? {} : { [SITE_STATUS]: { value, packed: packMarked(value) } },
    answer,
  });
}

// ---- bug.getLatest ---------------------------------------------------------------------------------
// The request's Host goes through applyRequestDomainColor (getRequestDomainColor: lower-case the host,
// then the first of green, blue, red whose primary or an alias equals it) under SERVER_DOMAINS, then
// getLatestBugUpdate's findFirst for that color ('' = none), the row the replica answers (null = no
// bug), `updatedAt.getTime()`, and the Cache-Control edgeCacheIt({ ttl: CacheTTL.xs }) gives it in
// production (buildTrpcCacheHeaders). SERVER_DOMAINS mirrors production's shape: red's primary is also
// blue's, so the walk reads it as blue.
const SERVER_DOMAINS = {
  green: { primary: 'green.example', aliases: ['www.green.example'] },
  blue: { primary: 'civitai-red.example', aliases: ['blue-alias.example'] },
  red: { primary: 'civitai-red.example', aliases: ['red-alias.example'] },
};
function requestDomainColor(host) {
  const h = host.toLowerCase();
  for (const color of ['green', 'blue', 'red']) {
    const cfg = SERVER_DOMAINS[color];
    if (cfg.primary === h || cfg.aliases.includes(h)) return color;
  }
  return '';
}
const EDGE_CACHE_CONTROL = 'public, max-age=60, s-maxage=60, stale-while-revalidate=30';
function bugArgs(domain) {
  return {
    select: { updatedAt: true },
    where: {
      disabled: false,
      publishedAt: { lte: { $date: NOW }, not: null },
      resolvedAt: null,
      domain: { hasSome: domain ? ['all', domain] : ['all'] },
    },
    orderBy: { updatedAt: 'desc' },
  };
}
for (const [name, host, updatedAt] of [
  ['bug-latest-no-domain', 'other.example', '2026-12-23T14:58:01.123Z'],
  ['bug-latest-red', 'red-alias.example', '2026-12-22T09:00:00.000Z'],
  ['bug-latest-green-none', 'WWW.Green.example', null],
  ['bug-latest-blue', 'blue-alias.example', '2026-12-01T00:00:00.001Z'],
  // Production's civitai.red shape: the red primary walks to blue.
  ['bug-latest-red-primary-walks-blue', 'civitai-red.example', '2026-12-10T12:00:00.000Z'],
]) {
  const domain = requestDomainColor(host);
  fixtures.push({
    name,
    procedure: 'bug.getLatest',
    now: NOW,
    serverDomains: SERVER_DOMAINS,
    host,
    domain,
    redis: {},
    db: {
      findFirstArgs: bugArgs(domain),
      sqlArgs: [NOW, domain ? ['all', domain] : ['all']],
      row: updatedAt === null ? null : { updatedAt },
    },
    cacheControl: EDGE_CACHE_CONTROL,
    answer: updatedAt === null ? 0 : new Date(updatedAt).getTime(),
  });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const f of fixtures) {
  const { answer, ...rest } = f;
  const out = {
    ...rest,
    expect: {
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(answer) } }),
      devalueBody: devalueBody(answer),
    },
  };
  writeFileSync(join(OUT, `${f.name}.json`), JSON.stringify(out, null, 2) + '\n');
}
console.log(`wrote ${fixtures.length} fixtures to ${OUT}`);
