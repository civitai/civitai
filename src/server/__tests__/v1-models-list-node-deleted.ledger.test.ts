import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's implementation of the `GET /api/v1/models` list is deleted: the Go feed service computes it,
 * and the route forwards there (src/pages/api/v1/models/index.ts, feed-go-forwarder.ts).
 * `GET /api/v1/models/[id]` is NOT deleted here: it shares the model service code with the list, and
 * has its own deletion change.
 *
 * 1. Nothing calls what was deleted: each removed symbol appears nowhere in the tracked sources,
 *    outside an allowlist (the Go service, whose docs and code name the Node originals they port; and
 *    this file).
 * 2. Every cache key the deleted handler wrote or refilled (through the shared code it called), and
 *    that the Go service reads on this route, still has a writer: the same shared code reached from a
 *    surviving route.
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
};

const REMOVED_SYMBOLS = [
  // src/pages/api/v1/models/index.ts: the handler's own helpers
  'TextSearchError',
  'TEXT_SEARCH_ROUNDS',
  'authedOnlyOptions',
  'searchViewer',
  // src/server/auth/session-scope.ts: the handler was its only caller (the own-list 401)
  'requestHoldsScope',
  // feed-go-shadow.ts: the list's shadow sample (its compare URL and its text-search switch)
  'v1ModelsUrl',
  'v1ModelsQuery',
  'FEED_GO_SHADOW_V1_MODELS_QUERY',
];

const REMOVED_FILES = [
  'src/tests/api/v1/models/index-feed-go-shadow.test.ts',
  'src/tests/api/v1/models/index-refactor.test.ts',
  'src/tests/api/v1/models/transient-503.test.ts',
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
    // Kept because other code calls them (the block catalogs, `[id]`).
    expect(occurrences(scanned, /\brunModelSearch\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bresolveModelSearchIds\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bbeginFeedGoShadowV1Models\b/).length).toBeGreaterThan(1);
    // The per-symbol allowlist is reached: the allowed file does name its symbol.
    expect(
      occurrences(
        ['src/server/trpc/__tests__/feed-go-shadow.test.ts'],
        /\bFEED_GO_SHADOW_V1_MODELS_QUERY\b/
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

  it('the route keeps its wrapper and answers through the forwarder', () => {
    const route = read(ROUTE);
    expect(route).toMatch(
      /export default MixedAuthEndpoint\(forwardModels, \['GET'\], \{ scope: MODEL_VIEW_SCOPE \}\);/
    );
    expect(route).toMatch(/await serveFeedGoForwardRest\(\{ route: 'v1-models', req, res \}\);/);
    // Its port marker is held by `node scripts/ports/generate.mjs --check` (CI's ports job).
    expect(route).not.toMatch(
      /runModelSearch|resolveModelSearchIds|getUserBookmarkCollections|feed-go-shadow|publishTrainingDataRulesLive/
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
 * The cache keys whose writer this deletion changes: the deleted handler wrote or refilled each one
 * (through shared code it called), and the Go service reads each one on this route. The handler is no
 * longer one of their writers; pinned: each surviving writer is still defined and still reached from a
 * surviving caller. The `[id]` route's deletion removes the `[id]` sites below, and must name the
 * writer that replaces each.
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    // getModelsWithVersions (over getModelsRaw) fills these per model, version, tag or user on a miss.
    // runModelSearch calls it for the block catalogs, and `[id]` calls it directly; the Go service
    // also computes each miss itself and writes back the ones FEED_GO_CACHE_WRITEBACK lists.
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
      {
        file: 'src/pages/api/v1/models/[id].ts',
        pattern: /const \{ items \} = await getModelsWithVersions\(\{/,
      },
    ],
  },
  {
    // The Training Data listing rule set the Node builds list by (feed-go-training-data-rules.ts):
    // the Go service lists a Training Data file on this route only while the hash's live fields are
    // exactly its own rule set. Each field lives 5 minutes after its last write. The list wrote it on
    // every request; `[id]` still does.
    key: 'feed-go:training-data-rules-live',
    writers: [
      {
        file: 'src/pages/api/v1/models/[id].ts',
        pattern: /\n {2}publishTrainingDataRulesLive\(\);\n/,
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

  it('the deleted list no longer writes the rule set (the row above names its surviving writer)', () => {
    expect(read(ROUTE)).not.toMatch(/publishTrainingDataRulesLive/);
  });
});
