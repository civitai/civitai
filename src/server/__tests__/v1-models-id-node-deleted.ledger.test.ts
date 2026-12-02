import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's implementation of `GET /api/v1/models/[id]` is deleted: the Go feed service computes it, and
 * the route forwards there (src/pages/api/v1/models/[id].ts, feed-go-forwarder.ts). The list
 * (`GET /api/v1/models`) is not deleted here: it shares the model service code with `[id]`, and has
 * its own deletion change.
 *
 * 1. Nothing calls what was deleted: each removed symbol appears nowhere in the tracked sources,
 *    outside an allowlist (the Go service, whose docs and code name the Node originals they port; and
 *    this file).
 * 2. Every cache key the deleted handler wrote or refilled (itself, or through the shared code it
 *    called), and that the Go service reads on this route, still has a writer on a surviving path, or
 *    has none and the Go service builds every miss itself.
 */

const REPO_ROOT = path.resolve(__dirname, '../../..');

/** Tracked files whose name matches `ext`, by `git ls-files`. */
function tracked(ext: RegExp): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return out
    .split('\0')
    .filter((f) => ext.test(f))
    .filter((f) => fs.existsSync(path.join(REPO_ROOT, f)));
}

/** Tracked source files. */
const trackedSources = () => tracked(/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/);

const SELF = 'src/server/__tests__/v1-models-id-node-deleted.ledger.test.ts';
/** The Go feed service: its comments, docs and golden generators name the Node functions they port. */
const ALLOWED_PREFIXES = ['apps/feed-go/'];
/** Files allowed to name one removed symbol, and why. */
const ALLOWED_PER_SYMBOL: Record<string, string[]> = {
  // Its test sets the variable to show it is inert now.
  FEED_GO_SHADOW_V1_MODELS_CREDENTIALS: ['src/server/trpc/__tests__/feed-go-shadow.test.ts'],
};

const REMOVED_SYMBOLS = [
  // src/pages/api/v1/models/[id].ts: the handler's builder, its origin cache and its listing step
  'buildPublicModelResponse',
  'fetchModelResponseCached',
  'withListableTrainingData',
  'PUBLIC_MODEL_RESPONSE_TTL',
  // feed-go-shadow.ts: [id]'s shadow sample (its compare URL and path, its credential sampling, and
  // the REST corpus-only sample only [id] sent)
  'v1ModelsIdUrl',
  'FEED_GO_SHADOW_V1_MODELS_ID_PATH',
  'v1ModelsCredentials',
  'FEED_GO_SHADOW_V1_MODELS_CREDENTIALS',
  'stripCredentialPairs',
  'decodeQuery',
  // The origin response cache's bust and key (operator 2026-12-02, "Drop the read")
  'bustPublicModelResponseCache',
  'publicModelResponseKey',
  // feed-go-shadow-credential.ts: [id]'s reading of the bearer (withBlockScope's)
  'blockCredentialDescriptor',
];

const REMOVED_FILES = [
  'src/tests/api/v1/models/id-file-download-url.test.ts',
  'src/tests/api/v1/models/id-origin-cache.test.ts',
  'src/server/services/public-model-response-cache.ts',
  'src/server/services/__tests__/bust-public-model-response-cache.service.test.ts',
  'apps/feed-go/testdata/golden/v1-models/detail-origin-cache-hit.json',
  'apps/feed-go/testdata/golden/v1-models/detail-origin-cache-no-versions.json',
  'apps/feed-go/testdata/golden/v1-models/detail-training-data-cached.json',
  'apps/feed-go/testdata/golden/v1-models-headers/detail-origin-cache-hit.json',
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

const ROUTE = 'src/pages/api/v1/models/[id].ts';

describe('the deleted Node implementation of GET /api/v1/models/[id]', () => {
  const all = trackedSources();
  const scanned = all.filter(
    (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
  );

  it('scans the tree (positive control: a surviving symbol is found, the tree is not empty)', () => {
    expect(scanned.length).toBeGreaterThan(1000);
    expect(scanned).toContain(ROUTE);
    // Kept because other code calls them (the list, the block catalogs, the model-version routes).
    expect(occurrences(scanned, /\bgetModelsWithVersions\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\btrainingDataListing\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bapiCredentialDescriptor\b/).length).toBeGreaterThan(1);
    // The per-symbol allowlist is reached: the allowed file does name its symbol.
    expect(
      occurrences(
        ['src/server/trpc/__tests__/feed-go-shadow.test.ts'],
        /\bFEED_GO_SHADOW_V1_MODELS_CREDENTIALS\b/
      ).length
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

  it('the route keeps its wrappers and its id 400, and answers everything else through the forwarder', () => {
    const route = read(ROUTE);
    expect(route).toMatch(/const baseHandler = PublicEndpoint\(forwardModel\);/);
    expect(route).toMatch(
      /export default withBlockScope\(baseHandler, \{\n {2}endpoint: 'model_detail',\n {2}requiredScope: 'models:read:self',/
    );
    expect(route).toMatch(/onApprovalLookupFailure: 'serve',/);
    expect(route).toMatch(/const parsedParams = schema\.safeParse\(req\.query\);/);
    expect(route).toMatch(
      /await serveFeedGoForwardRest\(\{\n {4}route: 'v1-models-id',\n {4}req,\n {4}res,\n {4}\.\.\.\(blockScoped\n {6}\? \{ anonymous: true, keepResponseHeaders: BLOCK_KEPT_HEADERS \}\n {6}: credentialed\n {6}\? \{ anonymous: true, keepResponseHeaders: CREDENTIALED_KEPT_HEADERS \}\n {6}: \{\}\),\n {2}\}\);/
    );
    // A block-scoped call (withBlockScope bound its claims) and any other call carrying a credential
    // are the ones forwarded anonymously.
    expect(route).toMatch(
      /const blockScoped = !!\(req as BlockScopedNextApiRequest\)\.blockClaims;/
    );
    expect(route).toMatch(
      /const credentialed = req\.headers\.authorization !== undefined \|\| requestCarriesQueryToken\(req\);/
    );
    // Its port marker is held by `node scripts/ports/generate.mjs --check` (CI's ports job).
    expect(route).not.toMatch(
      /getModelsWithVersions|trainingDataListing|feed-go-shadow|publishTrainingDataRulesLive|fetchThroughCache|redis/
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
};

/**
 * The cache keys whose writer this deletion changes, and that the Go service reads on this route.
 * The `[id]` handler is no longer one of their writers. Pinned: each surviving writer is still
 * defined and still reached from a surviving caller. The list's deletion (its own change) removes the
 * list's sites below, and must name the writer that replaces each.
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    // getModelsWithVersions (over getModelsRaw) fills these per model, version, tag or user on a miss.
    // `[id]` called it directly; runModelSearch calls it for the list and the block catalogs. The Go
    // service also computes each miss itself and writes back the ones FEED_GO_CACHE_WRITEBACK lists.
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
        file: 'src/pages/api/v1/models/index.ts',
        pattern: /\n {6}runModelSearch\(\n/,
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
  },
  {
    // The Training Data listing rule set the Node builds list by (feed-go-training-data-rules.ts):
    // the Go service lists a Training Data file on this route only while the hash's live fields are
    // exactly its own rule set. Each field lives 5 minutes after its last write. Its one writer is the
    // scheduled job of #11238 (every minute, registered in run-jobs), which removed the handlers'
    // per-request publisher calls; `[id]`'s goes with its handler here, and nothing adds one back.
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
  },
];

describe('the keys whose writer the deletion changes keep a writer', () => {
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

  // Invariant guard, not regression coverage: on this PR's base (#11238 merged) neither route calls the
  // publisher any more, so this was green before the deletion too. It keeps a per-request call from
  // coming back beside the job.
  it('invariant guard: no route publishes the rule set per request (the job is the only writer)', () => {
    expect(read(ROUTE)).not.toMatch(/publishTrainingDataRulesLive/);
    expect(read('src/pages/api/v1/models/index.ts')).not.toMatch(
      /publishTrainingDataRulesLive\(\)/
    );
  });
});

/**
 * `packed:caches:public-model-response:v2:<id>:<level>`, the `[id]` origin response cache, is gone
 * (operator 2026-12-02, "Drop the read"): its only writer was the deleted handler, so the Go service no
 * longer reads it (it builds every request) and the Node app no longer busts it. Pinned as an
 * absence over both sides: no Node source and no non-test Go source names the key, the Redis key
 * constant or the bust. The Go tests that hold the "never read" behaviour name the old key on purpose
 * (the positive control that the scan can find it).
 */
describe('the [id] origin response cache is removed, read and bust alike', () => {
  const KEY =
    /public-model-response|PUBLIC_MODEL_RESPONSE|KeyPublicModelResponse|ResponseCacheTTL|FEED_GO_MODEL_RESPONSE_CACHE/;

  it('no Node source names it', () => {
    const scanned = trackedSources().filter(
      (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
    );
    expect(occurrences(scanned, KEY)).toEqual([]);
  });

  it('no Go source names it; the Go tests pinning the never-read behaviour do (positive control)', () => {
    const go = tracked(/^apps\/feed-go\/.*\.go$/);
    const named = go.filter((f) => KEY.test(read(f)));
    expect(named.filter((f) => !f.endsWith('_test.go'))).toEqual([]);
    expect(named).toEqual(
      expect.arrayContaining([
        'apps/feed-go/internal/server/v1models_serve_test.go',
        'apps/feed-go/internal/v1models/serve_test.go',
      ])
    );
    // The env example no longer sets the switch either.
    expect(read('apps/feed-go/.env.example')).not.toMatch(KEY);
  });
});
