import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's implementation of `GET /api/v1/model-versions/[id]` is deleted: the Go feed service computes
 * it (apps/feed-go DESIGN.md §37, §20.8), and the route forwards there
 * (src/pages/api/v1/model-versions/[id].ts, feed-go-forwarder.ts). What was deleted is the handler
 * itself: the version statement, its moderator view (unpublished versions) and its owner-or-moderator
 * viewer read. The response shaping it called (`resModelVersionDetails` and the helpers below it)
 * stays in the same file, because the by-hash routes still answer through it.
 *
 * 1. The route is the forwarder: its wrapper, its id 400s, its forward, and none of the handler's reads.
 * 2. The shaping it leaves behind keeps exactly the callers it has (a ledger: it fails when the set of
 *    importers grows OR shrinks, so a by-hash change that drops the last caller is seen here).
 * 3. Every cache key the deleted handler refilled (through that shaping) and the Go service reads on
 *    this route still has a writer, reached from a surviving route.
 */

const REPO_ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');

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

const ROUTE = 'src/pages/api/v1/model-versions/[id].ts';
const BY_HASH_ONE = 'src/pages/api/v1/model-versions/by-hash/[hash].ts';
const BY_HASH_BATCH = 'src/pages/api/v1/model-versions/by-hash/index.ts';

const REMOVED_FILES = [
  // It drove the deleted handler's version statement (overrideName, the model flags, the moderator's
  // unpublished view) through the route's default export.
  'src/tests/api/v1/model-versions/id-sql-override-name.test.ts',
];

describe('the deleted Node implementation of GET /api/v1/model-versions/[id]', () => {
  it('the route keeps its wrapper and its id 400s, and answers through the forwarder', () => {
    const route = read(ROUTE);
    expect(route).toMatch(
      /export default MixedAuthEndpoint\(forwardModelVersion, \['GET'\], \{ scope: MODEL_VIEW_SCOPE \}\);/
    );
    expect(route).toMatch(
      /await serveFeedGoForwardRest\(\{ route: 'v1-model-versions', req, res \}\);/
    );
    expect(route).toMatch(
      /return res\.status\(400\)\.json\(\{ error: 'Missing modelVersionId' \}\);/
    );
  });

  it.each([
    ['the version statement', /\$queryRaw/],
    ['the moderator view of unpublished versions', /restModeratorViewer|ModelStatus\.Published/],
    ['the owner-or-moderator viewer read', /restOwnerOrModeratorViewer/],
    ["the handler's own error log", /api-model-version-details/],
  ])('the route no longer holds %s', (_what, pattern) => {
    expect(read(ROUTE)).not.toMatch(pattern);
  });

  it.each(REMOVED_FILES)('%s is gone', (file) => {
    expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(false);
  });
});

describe('the shaping the deleted handler leaves behind keeps exactly its callers', () => {
  const KEPT = [
    'resModelVersionDetails',
    'prepareModelVersionResponse',
    'getVersionShowcaseImages',
    'showcaseVariesByRegion',
  ];

  it.each(KEPT)('%s is still exported by the route file', (name) => {
    expect(read(ROUTE)).toMatch(new RegExp(`export async function ${name}\\(`));
  });

  it('is imported by the by-hash routes and by tests only (the set, both ways)', () => {
    const importers = trackedSources().filter(
      (f) =>
        f !== ROUTE &&
        !/(^|\/)(__tests__|tests)\//.test(f) &&
        !/\.test\.[cm]?[jt]sx?$/.test(f) &&
        /from '~\/pages\/api\/v1\/model-versions\/\[id\]'/.test(read(f))
    );
    // Default sort: `[` (0x5b) before `i`.
    expect(importers.sort()).toEqual([BY_HASH_ONE, BY_HASH_BATCH]);
  });

  it('the by-hash routes still call it', () => {
    expect(read(BY_HASH_ONE)).toMatch(/await resModelVersionDetails\(req, res, servable, /);
    expect(read(BY_HASH_BATCH)).toMatch(
      /const images = await getVersionShowcaseImages\(modelVersionIds, browsingLevel\);/
    );
    expect(read(BY_HASH_BATCH)).toMatch(/\n\s+prepareModelVersionResponse\(\n/);
    expect(read(BY_HASH_BATCH)).toMatch(
      /\n\s+showcaseVariesByRegion\(file\.modelVersion\.nsfwLevel, /
    );
  });
});

/** A source text that must still be there: `pattern` in `file`. */
type Site = { file: string; pattern: RegExp };
type CacheRow = {
  /** The keys as the Go service reads them on this route (without the CACHE_KEY_NAMESPACE prefix). */
  key: string;
  /** Where the entries are refilled on a miss once this change is in. */
  writers: Site[];
};

/**
 * The cache keys whose writer this deletion changes: the deleted handler refilled each one on a miss
 * (through the shaping it called), and the Go service reads each one on this route. The handler is no
 * longer one of their writers; pinned: each surviving writer is still there. The shaping's writer
 * sites sit in the route file but outside the forwarder, and are reached from the by-hash routes
 * (the block above).
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    key: 'packed:caches:paid-access:ModelVersion:<versionId>',
    writers: [
      {
        file: ROUTE,
        pattern: /\(await getPaidAccess\('ModelVersion', \[version\.id\]\)\)\[version\.id\]/,
      },
    ],
  },
  {
    key: 'packed:caches:version-showcase:<versionId>',
    writers: [
      {
        file: ROUTE,
        pattern:
          /await curate\(\{ \[version\.id\]: \{ images \} \}, showcaseSiteForBrowsingLevel\(browsingLevel\)\)/,
      },
      { file: ROUTE, pattern: /\(await hasCuratedShowcase\(\[modelVersion\.id\]\)\)/ },
    ],
  },
  {
    key: 'model:gallery-settings:<modelId>',
    writers: [{ file: ROUTE, pattern: /await holdShowcaseImages\(\n/ }],
  },
  {
    key: 'packed:caches:creator-membership-valid:<userId>',
    writers: [
      {
        file: ROUTE,
        pattern: /\? await hasValidCreatorMembershipCached\(privacy\.model\.userId\)/,
      },
    ],
  },
  {
    key: 'system:browsing-setting-addons, system:blocked-browsing-tags',
    writers: [
      {
        file: ROUTE,
        pattern: /resolveShowcaseExclusions\(\{ browsingLevel: sfwBrowsingLevelsFlag \}\)/,
      },
      {
        file: ROUTE,
        pattern: /const shows = await getShowcaseImageFilterByImageLevel\(\{ browsingLevel \}\);/,
      },
    ],
  },
  {
    // The Training Data listing rule set (feed-go-training-data-rules.ts): the Go service lists a
    // Training Data file only while the hash's live fields are exactly its own rule set. Its one writer
    // is the scheduled job of #11238; the deleted handler never published it.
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
      'packed:caches:paid-access:ModelVersion:<versionId>',
      'packed:caches:version-showcase:<versionId>',
      'model:gallery-settings:<modelId>',
      'packed:caches:creator-membership-valid:<userId>',
      'system:browsing-setting-addons, system:blocked-browsing-tags',
      'feed-go:training-data-rules-live',
    ]);
  });

  it.each(
    CACHE_WRITERS.flatMap((row) => row.writers.map((site) => [row.key, site.file, site] as const))
  )('%s: written at %s', (_key, _file, site) => {
    expect(REMOVED_FILES).not.toContain(site.file);
    const text = read(site.file);
    expect(text, site.file).toMatch(site.pattern);
    if (site.file === ROUTE) {
      // In the kept shaping, never in the forwarder (which reads no cache).
      const at = text.search(site.pattern);
      expect(at).toBeGreaterThan(text.indexOf('export default MixedAuthEndpoint('));
    }
  });
});
