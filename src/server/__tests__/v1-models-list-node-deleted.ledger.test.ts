import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's implementation of the `GET /api/v1/models` list is deleted: the Go feed service computes it,
 * and the route forwards there (src/pages/api/v1/models/index.ts, feed-go-forwarder.ts).
 * `GET /api/v1/models/[id]` and `GET /api/v1/images` were deleted before it, each by its own change
 * (their ledgers: v1-models-id-node-deleted.ledger.test.ts, v1-images-node-deleted.ledger.test.ts), so
 * the list's sample was the shadow sampler's last REST sample: it goes with it, the REST sampling it
 * alone still used goes too, and so does the Node golden test that ran the list's fixtures.
 *
 * 1. Nothing calls what was deleted: each removed symbol appears nowhere in the tracked sources,
 *    outside an allowlist (the Go service, whose docs and code name the Node originals they port; and
 *    this file).
 * 2. Every cache key the deleted handler wrote or refilled (through the shared code it called), and
 *    that the Go service reads on this route, still has a writer: the same shared code reached from a
 *    surviving route, or a scheduled job. Each row pins its surviving writer sites, and an exact set
 *    of the non-test files that reach the write the row names, which fails when one is added or
 *    removed. For the model-data row that set is the miss-fill call set (`getModelsWithVersions` /
 *    `runModelSearch` calls) only: those keys have other writers (a cache `refresh`, a bust) that
 *    the deleted handler never reached and this ledger does not pin. For the rule-set row it is
 *    every writer: the key, its write function, the job and the old per-request publisher.
 */

const REPO_ROOT = path.resolve(__dirname, '../../..');

/** Tracked source files, by `git ls-files`. */
function trackedSources(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return out
    .split('\0')
    .filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(f))
    .filter((f) => fs.existsSync(path.join(REPO_ROOT, f)));
}

const SELF = 'src/server/__tests__/v1-models-list-node-deleted.ledger.test.ts';
/** The Go feed service: its comments, docs and golden generators name the Node functions they port. */
const ALLOWED_PREFIXES = ['apps/feed-go/'];
/** Files allowed to name one removed symbol, and why. */
const ALLOWED_PER_SYMBOL: Record<string, string[]> = {
  // Its test sets the variable to show it is inert now.
  FEED_GO_SHADOW_V1_MODELS_QUERY: ['src/server/trpc/__tests__/feed-go-shadow.test.ts'],
  // Its test asserts the sampler no longer has them.
  beginRest: ['src/server/trpc/__tests__/feed-go-shadow.test.ts'],
  captureRest: ['src/server/trpc/__tests__/feed-go-shadow.test.ts'],
};

const REMOVED_SYMBOLS = [
  // src/pages/api/v1/models/index.ts: the handler's own helpers. (Its `searchViewer` is not listed:
  // semantic-query-guard.ts exports an unrelated function of that name; the route test below holds
  // the route free of it.)
  'TextSearchError',
  'TEXT_SEARCH_ROUNDS',
  'authedOnlyOptions',
  // src/server/auth/session-scope.ts: the handler was its only caller (the own-list 401)
  'requestHoldsScope',
  // feed-go-shadow.ts: the list's shadow sample, the last model-route one (`[id]`'s went first): its
  // entry point, compare URL and path, text-search switch, flag reader, and the Training Data header
  // only the model samples carried
  'beginFeedGoShadowV1Models',
  'v1ModelsUrl',
  'v1ModelsQuery',
  'FEED_GO_SHADOW_V1_MODELS_QUERY',
  'FEED_GO_SHADOW_V1_MODELS_ROUTE',
  'FEED_GO_SHADOW_V1_MODELS_PATH',
  'enabledV1Models',
  'modelSampleHeaders',
  'FEED_GO_TRAINING_DATA_SQL_HEADER',
  // feed-go-shadow.ts: the REST sampling, which only the list still used (`[id]`'s and the images
  // route's samples went with their own deletions): its entry point and body capture, their module
  // export, the REST endpoint set, the REST response-header list and the sample's marker for it
  'beginRest',
  'captureRest',
  'captureFeedGoShadowRest',
  'RestEndpoint',
  'REST_ENDPOINTS',
  'isRestEndpoint',
  'restRoutes',
  'FEED_GO_COMPARED_REST_RESPONSE_HEADERS',
];

const REMOVED_FILES = [
  'src/tests/api/v1/models/index-feed-go-shadow.test.ts',
  'src/tests/api/v1/models/index-refactor.test.ts',
  'src/tests/api/v1/models/transient-503.test.ts',
  // The Node golden test of the v1-models fixtures: it ran the list's only, after `[id]`'s deletion.
  // Its constant checks live on in feed-go-v1-models-constants.test.ts.
  'src/server/__tests__/feed-go-v1-models.golden.test.ts',
  // The REST sample's ETag test: it ran the list's sample through Next's resolver.
  'src/server/__tests__/feed-go-shadow-rest-etag.test.ts',
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function occurrences(files: string[], pattern: RegExp) {
  const hits: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    for (const [i, line] of text.split('\n').entries()) {
      if (pattern.test(line)) hits.push(`${file}:${i + 1}`);
    }
  }
  return hits;
}

const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');

const ROUTE = 'src/pages/api/v1/models/index.ts';

describe('the deleted Node implementation of GET /api/v1/models (the list)', () => {
  const all = trackedSources();
  const scanned = all.filter(
    (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
  );

  it('scans the tree (positive control: a surviving symbol is found, the tree is not empty)', () => {
    expect(scanned.length).toBeGreaterThan(1000);
    expect(scanned).toContain(ROUTE);
    // Kept because other code calls them (the block catalogs, the model-version routes).
    expect(occurrences(scanned, /\brunModelSearch\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bresolveModelSearchIds\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bgetModelsWithVersions\b/).length).toBeGreaterThan(1);
    // The shadow sampler's tRPC entry stays (the infinite and model-associated samples).
    expect(occurrences(scanned, /\bbeginFeedGoShadow\b/).length).toBeGreaterThan(1);
    // The per-symbol allowlist is reached: the allowed file does name each of its symbols.
    for (const [symbol, files] of Object.entries(ALLOWED_PER_SYMBOL))
      expect(
        occurrences(files, new RegExp(`\\b${escape(symbol)}\\b`)).length,
        symbol
      ).toBeGreaterThan(0);
  });

  it.each(REMOVED_SYMBOLS)('%s is referenced nowhere', (symbol) => {
    const allowed = ALLOWED_PER_SYMBOL[symbol] ?? [];
    const files = scanned.filter((f) => !allowed.includes(f));
    expect(occurrences(files, new RegExp(`\\b${escape(symbol)}\\b`))).toEqual([]);
  });

  it.each(REMOVED_FILES)('%s is gone', (file) => {
    expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(false);
  });

  it('the route keeps its wrapper and answers through the forwarder', () => {
    const route = read(ROUTE);
    expect(route).toMatch(
      /export default MixedAuthEndpoint\(forwardModels, \['GET'\], \{ scope: MODEL_VIEW_SCOPE \}\);/
    );
    expect(route).toMatch(/await serveFeedGoForwardRest\(\{ route: 'v1-models', req, res \}\);/);
    // Its port marker is held by `node scripts/ports/generate.mjs --check` (CI's ports job).
    expect(route).not.toMatch(
      /runModelSearch|resolveModelSearchIds|getUserBookmarkCollections|searchViewer|feed-go-shadow|publishTrainingDataRulesLive/
    );
  });
});

/** A source text that must still be there: `pattern` in `file`. */
type Site = { file: string; pattern: RegExp };
type CacheRow = {
  /** The keys as the Go service reads them (without the CACHE_KEY_NAMESPACE prefix). */
  key: string;
  /** Where the entries are written once this change is in, each one a surviving path. */
  writers: Site[];
  /**
   * What reaching the row's write looks like in a source line. Every non-test source file with such a
   * line (outside the Go service) must be one of `writers`' files, and every one of those files must
   * have one, so a new file reaching it or a lost one fails. It is exactly as wide as this pattern:
   * the model-data row's is the miss-fill call set, not every writer of those keys.
   */
  reach: RegExp;
};

/**
 * The cache keys whose writer this deletion changes: the deleted handler wrote or refilled each one
 * (through shared code it called), and the Go service reads each one on this route. The handler is no
 * longer one of their writers. Pinned: each surviving writer site is still defined and still reached,
 * and the files reaching the row's write (`reach`) are exactly these: the miss-fill call set for the
 * model-data row, every writer for the rule-set row. (`[id]`'s sites went with its own deletion,
 * before this one.)
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    // getModelsWithVersions (over getModelsRaw) fills these per model, version, tag or user on a miss.
    // runModelSearch is its one caller in the app, and the two block catalogs are runModelSearch's
    // callers; the Go service also computes each miss itself and writes back the ones
    // FEED_GO_CACHE_WRITEBACK lists. Pinned here: the miss-fill call set only. Other writers of these
    // keys (e.g. dataForModelsCache.refresh, the cache busts) are not the handler's and are not pinned.
    key:
      'packed:caches:data-for-model-2:<modelId>, packed:caches:model-tags:<modelId>, ' +
      'packed:caches:basic-tags:<tagId>, packed:caches:files-for-model-version-2:<versionId>, ' +
      'packed:caches:images-for-model-version-2:<versionId>, ' +
      'packed:caches:paid-access:ModelVersion:<versionId>, ' +
      'packed:caches:user-metric-privacy-defaults:<userId>, ' +
      'packed:caches:creator-membership-valid:<userId>, model:gallery-settings:<modelId>',
    writers: [
      {
        file: 'src/server/services/model-search.service.ts',
        pattern: /const \{ items, nextCursor \} = await getModelsWithVersions\(\{/,
      },
      {
        file: 'src/pages/api/v1/blocks/models.ts',
        pattern: /const \{ items, nextCursor \} = await runModelSearch\(/,
      },
      {
        file: 'src/pages/api/v1/blocks/tools.ts',
        pattern: /const \{ items \} = await runModelSearch\(/,
      },
    ],
    // A call of either function (its definition is not a call).
    reach: /^(?!.*\bfunction\b).*\b(?:getModelsWithVersions|runModelSearch)\(/,
  },
  {
    // The Training Data listing rule set the Node builds list by (feed-go-training-data-rules.ts):
    // the Go service lists a Training Data file on this route only while the hash's live fields are
    // exactly its own rule set. Each field lives 5 minutes after its last write. Its one writer is the
    // scheduled job of #11238 (every minute, registered in run-jobs), which removed the handlers'
    // per-request publisher calls, the list's included; `publishTrainingDataRulesLive` is gone with
    // them. The job's own test pins every file naming the key.
    key: 'feed-go:training-data-rules-live',
    writers: [
      {
        file: 'src/server/jobs/training-data-rules-live-writer.ts',
        pattern:
          /export const trainingDataRulesLiveWriterJob = createJob\(\n {2}'training-data-rules-live-writer',\n {2}'\* \* \* \* \*',/,
      },
      {
        file: 'src/pages/api/webhooks/run-jobs/[[...run]].ts',
        pattern: /\n {2}trainingDataRulesLiveWriterJob,\n/,
      },
      {
        file: 'src/server/services/feed-go-training-data-rules.ts',
        pattern:
          /hSetWithTTL\(redis, REDIS_KEYS\.FEED_GO\.TRAINING_DATA_RULES_LIVE, field, '1', ttlMs\)/,
      },
    ],
    // The write's key, its one exported write function, the job that calls it, or the old
    // per-request publisher.
    reach:
      /\bREDIS_KEYS\.FEED_GO\.TRAINING_DATA_RULES_LIVE\b|\b(?:refreshTrainingDataRulesLive|trainingDataRulesLiveWriterJob|publishTrainingDataRulesLive)\b/,
  },
];

/** A test file: never a writer. */
const TEST_PATH = /(^|\/)(__tests__|__mocks__|tests)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

/** A comment line (`//`, or a line of a block comment): it names a writer, it does not reach one. */
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

/** The non-test source files (outside the Go service) with a code line matching `reach`, sorted. */
function reachingFiles(files: string[], reach: RegExp): string[] {
  return files
    .filter((f) => !TEST_PATH.test(f))
    .filter((f) =>
      read(f)
        .split('\n')
        .some((line) => !COMMENT_LINE.test(line) && reach.test(line))
    )
    .sort();
}

describe('the keys whose writer the deletion changes keep a writer', () => {
  const scanned = trackedSources().filter(
    (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
  );

  it('names each key row once', () => {
    expect(CACHE_WRITERS.map((row) => row.key)).toEqual([
      'packed:caches:data-for-model-2:<modelId>, packed:caches:model-tags:<modelId>, ' +
        'packed:caches:basic-tags:<tagId>, packed:caches:files-for-model-version-2:<versionId>, ' +
        'packed:caches:images-for-model-version-2:<versionId>, ' +
        'packed:caches:paid-access:ModelVersion:<versionId>, ' +
        'packed:caches:user-metric-privacy-defaults:<userId>, ' +
        'packed:caches:creator-membership-valid:<userId>, model:gallery-settings:<modelId>',
      'feed-go:training-data-rules-live',
    ]);
  });

  it.each(
    CACHE_WRITERS.flatMap((row) => row.writers.map((site) => [row.key, site.file, site] as const))
  )('%s: written at %s', (_key, _file, site) => {
    expect(REMOVED_FILES).not.toContain(site.file);
    expect(site.file).not.toBe(ROUTE);
    expect(read(site.file), site.file).toMatch(site.pattern);
  });

  // The relationship, not one side of it: the files that reach each row's write (`reach`) are exactly
  // the row's writer files. A caller added anywhere (a route calling runModelSearch, a handler
  // publishing the rule set again) or lost (a block catalog dropping its search) fails. For the
  // model-data row this is the miss-fill call set, not every writer of those keys.
  it.each(CACHE_WRITERS.map((row) => [row.key, row] as const))(
    '%s: the files reaching the row write are exactly its writer files',
    (_key, row) => {
      const declared = [...new Set(row.writers.map((site) => site.file))].sort();
      expect(reachingFiles(scanned, row.reach)).toEqual(declared);
    }
  );

  it('the reach patterns see what they must, and not what they must not (controls)', () => {
    const [models, rules] = CACHE_WRITERS.map((row) => row.reach);
    expect('    const { items } = await runModelSearch(').toMatch(models);
    expect('  const page = await getModelsWithVersions({ ids });').toMatch(models);
    expect('export async function runModelSearch(').not.toMatch(models);
    expect("import { runModelSearch } from '~/server/services/model-search.service';").not.toMatch(
      models
    );
    expect('  void publishTrainingDataRulesLive();').toMatch(rules);
    expect(
      "  await hSetWithTTL(redis, REDIS_KEYS.FEED_GO.TRAINING_DATA_RULES_LIVE, id, '1', 1);"
    ).toMatch(rules);
    expect('TRAINING_DATA_RULES_LIVE_WRITE_OUTCOMES').not.toMatch(rules);
    // A comment naming the write is not a writer; the same text as code is.
    expect(COMMENT_LINE.test('// (`refreshTrainingDataRulesLive`) takes no lock.')).toBe(true);
    expect(COMMENT_LINE.test(' * runs `refreshTrainingDataRulesLive` every minute')).toBe(true);
    expect(COMMENT_LINE.test('  () => refreshTrainingDataRulesLive(),')).toBe(false);
    // The scan reads test files out: a test calling runModelSearch is not a writer.
    expect(TEST_PATH.test('src/server/services/__tests__/model-search.minor-gate.test.ts')).toBe(
      true
    );
    expect(TEST_PATH.test('src/pages/api/v1/blocks/models.ts')).toBe(false);
  });

  // Invariant guard, not regression coverage: on this base (#11238 merged) the list no longer called
  // the publisher before its deletion either. It keeps a per-request call from coming back.
  it('invariant guard: the list does not write the rule set (the row above names its writer)', () => {
    expect(read(ROUTE)).not.toMatch(/publishTrainingDataRulesLive/);
  });
});
