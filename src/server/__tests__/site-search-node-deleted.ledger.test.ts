import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's implementation of site search (`POST /api/search/*`) is deleted: the Go feed service
 * computes it, and the route forwards there (src/pages/api/search/[...path].ts, feed-go-forwarder.ts).
 *
 * 1. Nothing calls what was deleted: each removed symbol appears nowhere in the tracked sources,
 *    outside an allowlist (the Go service, whose docs and code name the Node originals they port; and
 *    this file).
 * 2. Every cache key the deleted implementation wrote or refilled, and that the Go service reads on
 *    this route, still has a writer: a Node writer reached from a surviving path, or the Go service
 *    itself.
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

const SELF = 'src/server/__tests__/site-search-node-deleted.ledger.test.ts';
/** The Go feed service: its comments, docs and golden generators name the Node functions they port. */
const ALLOWED_PREFIXES = ['apps/feed-go/'];

/**
 * Not listed, because another feature spells the same word: `SITE_SEARCH_INDEXES` (a local constant
 * of search-token.ts), `isProfaneSearch` (a local of AutocompleteSearch.tsx), and the sampler's
 * `beginSiteSearch` / `captureSiteSearch` / `siteSearchUrl` (feed-go-shadow.test.ts asserts their
 * absence by name). Nor `SEARCH_INTERNAL_HOST`: the deleted route no longer reads it, but
 * /api/search/token's signing-key probe (`probeSearchTokenKey`, search-token.ts) does, so it stays in
 * the env schema.
 */
const REMOVED_SYMBOLS = [
  // src/pages/api/search/[...path].ts
  'createSiteSearchHandler',
  'SiteSearchRouteDeps',
  'siteSearchRouteDeps',
  // site-search.service.ts (only `shapeComicHit` and `ComicHit` stay, for the semantic comic search)
  'SiteSearchViewer',
  'collectionImageLevelFor',
  'SiteSearchError',
  'SiteSearchResponse',
  'SiteSearchUpstream',
  'SiteSearchOptions',
  'viewerSearchClauses',
  'withViewerClauses',
  'shapeModelHit',
  'shapeBountyHit',
  'shapeCollectionHit',
  'capHitAvatar',
  'hitsNeedShaping',
  'shapeHits',
  'shapeIndexHits',
  'assertSiteSearchIndex',
  'readJsonObjectBytes',
  'fetchSearchBackend',
  'postToSearch',
  'siteMultiSearch',
  'siteIndexSearch',
  'siteFacetSearch',
  'SITE_SEARCH_TIMEOUT_MS',
  'SITE_SEARCH_RETRY_AFTER_SECONDS',
  // site-search-passthrough.ts (the flag is read by the Go service itself)
  'isSiteSearchPassthroughOn',
  'resetSiteSearchPassthroughForTests',
  // profanity-list.service.ts
  'siteSearchQueries',
  // feed-go-shadow.ts: the Node shadow sample of site search
  'beginFeedGoShadowSiteSearch',
  'captureFeedGoShadowSiteSearch',
  'SiteSearchCapture',
  'siteSearchSampleBody',
  'FEED_GO_SHADOW_SITE_SEARCH_ROUTE',
  'FEED_GO_SHADOW_SITE_SEARCH_PATH',
  'enabledSiteSearch',
  // site-search.metrics.ts: site_search_backend_calls_total
  'siteSearchBackendCalls',
  // search-key-pair.ts: the deleted backend client's key pair
  'siteSearchKeys',
];

const REMOVED_FILES = [
  'src/server/services/site-search-passthrough.ts',
  'src/server/services/__tests__/site-search-passthrough.test.ts',
  'src/server/services/__tests__/site-search.meili.integration.test.ts',
  'src/server/__tests__/feed-go-site-search.golden.test.ts',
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

const ROUTE = 'src/pages/api/search/[...path].ts';

describe('the deleted Node implementation of site search', () => {
  const all = trackedSources();
  const scanned = all.filter(
    (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
  );

  it('scans the tree (positive control: a surviving symbol is found, the tree is not empty)', () => {
    expect(scanned.length).toBeGreaterThan(1000);
    expect(scanned).toContain(ROUTE);
    expect(occurrences(scanned, /\bshapeComicHit\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bcheckSiteSearchRateLimit\b/).length).toBeGreaterThan(1);
  });

  it.each(REMOVED_SYMBOLS)('%s is referenced nowhere', (symbol) => {
    expect(occurrences(scanned, new RegExp(`\\b${escape(symbol)}\\b`))).toEqual([]);
  });

  it.each(REMOVED_FILES)('%s is gone', (file) => {
    expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(false);
  });

  it('the route keeps its wrapper and the request policy, and answers through the forwarder', () => {
    const route = read(ROUTE);
    expect(route).toMatch(/export default MixedAuthEndpoint\(forwardSiteSearch, \['POST'\]\);/);
    expect(route).toMatch(/if \(applyApiRequestPolicy\(req as NextApiRequest, res\)\) return;/);
    expect(route).toMatch(/serveFeedGoForwardRest\(\{ route: 'site-search', req, res \}\)/);
    // Its port marker is held by `node scripts/ports/generate.mjs --check` (CI's ports job).
    // The rate limit is counted once, by the Go service: the route does not count it too.
    expect(route).not.toMatch(/checkSiteSearchRateLimit/);
  });
});

/** A source text that must still be there: `pattern` in `file`. */
type Site = { file: string; pattern: RegExp };
type CacheRow = {
  /** The key as the Go service reads it (without the CACHE_KEY_NAMESPACE prefix). */
  key: string;
  /** Where the entry is written once this PR is in, each one a surviving path. */
  writers: Site[];
};

/**
 * The cache keys whose writer this deletion changes: the deleted handler wrote or refilled each one,
 * and the Go service reads each one on this route. Pinned: each surviving writer is still defined and
 * still reached from a surviving caller.
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    // The deleted handler counted every request it answered (checkSiteSearchRateLimit). The Go
    // service counts every request it answers (a forwarded one included), and the token route still
    // counts its own requests in the same windows.
    key: 'site-search:rate-limit:user:<userId>, site-search:rate-limit:ip:<address>',
    writers: [
      {
        file: 'apps/feed-go/internal/server/sitesearch.go',
        pattern: /count, err := s\.Search\.Rate\.Incr\(ctx, key\)\.Result\(\)/,
      },
      {
        file: 'apps/feed-go/internal/server/sitesearch.go',
        pattern: /prefix := s\.Search\.KeyPrefix \+ "site-search:rate-limit:"/,
      },
      {
        file: 'src/server/utils/site-search-rate-limit.ts',
        pattern: /prefixCacheKey\(`site-search:rate-limit:\$\{bucket\}`\)/,
      },
      {
        file: 'src/pages/api/search/token.ts',
        pattern: /await checkSiteSearchRateLimit\(\{ req, userId: user\?\.id \}\)/,
      },
    ],
  },
  {
    // The deleted handler's profanity check (civitai.com) read both rows through the cache-aside
    // populate, so it refilled an expired key on every search it answered, a Go `list-miss` hand-back
    // included. The writer that keeps both keys present for the Go service now is the scheduled
    // profanity-blocklist-cache-writer job (every minute, registered in run-jobs); the other
    // surviving refill is the same check from the tRPC semantic searches, which runs only when one
    // of them is called.
    key: 'system:blocklist:ProfanityWord, system:blocklist:ProfanityBenignWord',
    writers: [
      {
        file: 'src/server/jobs/profanity-blocklist-cache-writer.ts',
        pattern:
          /'profanity-blocklist-cache-writer',\n\s+'\* \* \* \* \*',[\s\S]*outcome = await refreshBlocklistCache\(BlocklistType\[key\]\);/,
      },
      {
        file: 'src/pages/api/webhooks/run-jobs/[[...run]].ts',
        pattern: /^\s+profanityBlocklistCacheWriterJob,$/m,
      },
      {
        file: 'src/server/services/blocklist.service.ts',
        pattern:
          /const row = await readBlocklistRow\(type\);\n\s+return \(await setCache\(\{ type: row\.type, data: row \}\)\) \? 'wrote' : 'write_failed';/,
      },
      {
        file: 'src/server/services/blocklist.service.ts',
        pattern:
          /const result = await readBlocklistRow\(type\);\n\s+remember\(type, result\);\n\s+await setCache\(\{ type: result\.type, data: result \}\);/,
      },
      {
        file: 'src/server/services/profanity-list.service.ts',
        pattern:
          /const read = \(type: BlocklistType\) => \(readRow \?\? readBlocklistWithSource\)\(type\);/,
      },
      {
        file: 'src/server/utils/refuse-profane-search.ts',
        pattern: /if \(\(await profaneSearchCheck\(\[query\]\)\) === 'profane'\)/,
      },
      {
        file: 'src/server/routers/semantic-article-search.router.ts',
        pattern: /\.use\(refuseProfaneSearch\)/,
      },
    ],
  },
];

describe('the keys whose writer the deletion changes keep a writer', () => {
  it('names each key once', () => {
    expect(CACHE_WRITERS.map((row) => row.key)).toEqual([
      'site-search:rate-limit:user:<userId>, site-search:rate-limit:ip:<address>',
      'system:blocklist:ProfanityWord, system:blocklist:ProfanityBenignWord',
    ]);
  });

  it.each(
    CACHE_WRITERS.flatMap((row) => row.writers.map((site) => [row.key, site.file, site] as const))
  )('%s: written at %s', (_key, _file, site) => {
    expect(REMOVED_FILES).not.toContain(site.file);
    expect(site.file).not.toBe(ROUTE);
    expect(read(site.file), site.file).toMatch(site.pattern);
  });
});
