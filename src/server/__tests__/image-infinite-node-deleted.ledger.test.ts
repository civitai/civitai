import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's `image.getInfinite` implementation is deleted: the Go feed service computes the image feed,
 * and the procedure forwards there (image.router.ts, feed-go-forwarder.ts).
 *
 * 1. Nothing calls what was deleted: each removed symbol appears nowhere in the tracked sources,
 *    outside an allowlist (the Go service, whose docs and code name the Node originals they
 *    transcribe; and this file).
 * 2. Every cache key the deleted implementation wrote or rebuilt on a miss, that the Go service reads,
 *    and whose writers this deletion changes, still has a writer: a Node writer reached from a
 *    surviving path. A key whose only writer went with the handler would leave the Go service handing
 *    back (now a 503) on every miss of it.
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

const SELF = 'src/server/__tests__/image-infinite-node-deleted.ledger.test.ts';
/** The Go feed service: its comments, docs and golden generators name the Node functions they port. */
const ALLOWED_PREFIXES = ['apps/feed-go/'];

const REMOVED_SYMBOLS = [
  // image.controller.ts
  'getInfiniteImagesHandler',
  'isScopedImageFeed',
  // packages/civitai-telemetry: the handler's Node-only counter
  'imagesFeedWithoutIndexCounter',
  // feed-go-shadow.ts: the Node shadow sample, Go-first probe, corpus-only and page-prefetch samples
  'FEED_GO_SHADOW_INFINITE_PROCEDURE',
  'FEED_GO_SHADOW_INFINITE_PATH',
  'FEED_GO_PROBE_INFINITE_PATH',
  'infiniteUrl',
  'probeInfiniteUrl',
  'enabledInfinite',
  'sampleSsrPrefetch',
  'sampleFeedGoShadowSsrPrefetch',
  'ssrBuckets',
  // feed-go-ssr-prefetch.ts and its metrics: the pages' prefetch through the internal SSR endpoint
  'prefetchImageInfiniteForSsr',
  'createFeedGoSsrPrefetch',
  'readFeedGoSsrPrefetchConfig',
  'resetFeedGoSsrPrefetchForTests',
  'FEED_GO_SSR_SERVE_INFINITE_PATH',
  'FEED_GO_SSR_PREFETCH_INFINITE',
  'FEED_GO_SSR_PREFETCH_OUTCOMES',
  'recordFeedGoSsrPrefetch',
  'observeFeedGoSsrCall',
];

const REMOVED_FILES = [
  'src/server/trpc/feed-go-ssr-prefetch.ts',
  'src/server/trpc/__tests__/feed-go-ssr-prefetch.test.ts',
  'src/server/prom/feed-go-ssr-prefetch.metrics.ts',
  'src/server/prom/__tests__/feed-go-ssr-prefetch.metrics.test.ts',
  'src/server/controllers/__tests__/image.controller.feed-source.test.ts',
  'src/server/controllers/__tests__/image.controller.hat-turf.test.ts',
  'src/server/controllers/__tests__/post-images-event-decoration-viewer.test.ts',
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

describe('the deleted Node implementation of image.getInfinite', () => {
  const all = trackedSources();
  const scanned = all.filter(
    (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
  );

  it('scans the tree (positive control: a surviving symbol is found, the tree is not empty)', () => {
    expect(scanned.length).toBeGreaterThan(1000);
    expect(scanned).toContain('src/server/routers/image.router.ts');
    expect(occurrences(scanned, /\bgetImagesForModelVersionHandler\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bgetAllImagesIndex\b/).length).toBeGreaterThan(1);
  });

  it.each(REMOVED_SYMBOLS)('%s is referenced nowhere', (symbol) => {
    expect(occurrences(scanned, new RegExp(`\\b${escape(symbol)}\\b`))).toEqual([]);
  });

  it.each(REMOVED_FILES)('%s is gone', (file) => {
    expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(false);
  });

  it('the procedure is kept, with its middleware, and answers through the forwarder', () => {
    const router = read('src/server/routers/image.router.ts');
    expect(router).toMatch(
      /getInfinite: heavyProcedure\n\s+\.meta\(\{ requiredScope: TokenScope\.MediaRead \}\)\n\s+\.input\(getInfiniteImagesSchema\)\n\s+\.use\(noEdgeCacheWhen\(isViewerScopedInfiniteFeed\)\)/
    );
    expect(router).toMatch(/procedure: 'image\.getInfinite'/);
    expect(router).toMatch(/callFeedGoForwardTrpc\(/);
    // The app's other callers of the deleted handler go through one helper, or keep their own read.
    expect(read('src/server/controllers/image.controller.ts')).toMatch(
      /export function getInfiniteImagesFromFeedGo\(/
    );
    expect(read('src/server/controllers/resourceReview.controller.ts')).toMatch(
      /getInfiniteImagesFromFeedGo\(feedInput,/
    );
    expect(read('src/server/controllers/civitai-embed.controller.ts')).toMatch(
      /async function getImagesByIdForAnyone\(/
    );
  });
});

/** A source text that must still be there: `pattern` in `file`. */
type Site = { file: string; pattern: RegExp };
type CacheRow = {
  /** The key as the Go service reads it. */
  key: string;
  /** Where the entry is built and written once this PR is in. */
  writer: Site;
};

/**
 * The cache keys whose writers this deletion changes: the deleted handler was one of their Node
 * writers (through `getAllImagesIndex` / `getAllImages`, `getUserFollows`, `getHeldGalleryLevel`).
 * Every other key it rebuilt on a miss keeps its writers on surviving paths unchanged (listed in the
 * PR body), and is not pinned here.
 *
 * The first row's surviving writer is the `model-feed-cache-writers` job (#11177, every 3 minutes):
 * the deleted handler's `newCreators` read was the only other Node path that refilled the images
 * boards. Pinned here: the job's loop over FEED_NEW_CREATOR_BOARDS, which holds both images boards
 * (IMAGE_NEW_CREATOR_BOARDS), and its run-jobs registration.
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    key: 'packed:caches:new-creators:images-new, packed:caches:new-creators:images-new-red',
    writer: {
      file: 'src/server/jobs/model-feed-cache-writers.ts',
      pattern:
        /for \(const boardId of FEED_NEW_CREATOR_BOARDS\) \{[\s\S]*?await refreshNewCreatorBoard\(boardId\)/,
    },
  },
  {
    // Every signed-in session's settings bootstrap reads (and so refills) the viewer's follow list.
    key: 'packed:caches:user-follows:<userId>',
    writer: {
      file: 'src/server/services/settings-bootstrap.service.ts',
      pattern: /getUserFollows\(session\.user\.id\)/,
    },
  },
  {
    // The REST images route's gallery hold rebuilds an absent settings key, as the handler's did.
    key: 'model:gallery-settings:<modelId>',
    writer: {
      file: 'src/pages/api/v1/images/index.ts',
      pattern: /await getHeldGalleryLevel\(data\)/,
    },
  },
];

describe('the keys whose writers the deletion changes keep a writer', () => {
  it('names each key once', () => {
    expect(CACHE_WRITERS.map((row) => row.key)).toEqual([
      'packed:caches:new-creators:images-new, packed:caches:new-creators:images-new-red',
      'packed:caches:user-follows:<userId>',
      'model:gallery-settings:<modelId>',
    ]);
  });

  it.each(CACHE_WRITERS.map((row) => [row.key, row] as const))(
    '%s: the writer is defined',
    (_key, row) => {
      expect(REMOVED_FILES).not.toContain(row.writer.file);
      expect(read(row.writer.file), row.writer.file).toMatch(row.writer.pattern);
    }
  );

  it('the job writes both images boards, and the job runs', () => {
    const service = read('src/server/services/new-creators.service.ts');
    expect(service).toMatch(
      /export const IMAGE_NEW_CREATOR_BOARDS = \['images-new', 'images-new-red'\] as const;/
    );
    expect(service).toMatch(
      /export const FEED_NEW_CREATOR_BOARDS = \[\s*\.\.\.MODEL_NEW_CREATOR_BOARDS,\s*\.\.\.IMAGE_NEW_CREATOR_BOARDS,/
    );
    expect(service).toMatch(/export function refreshNewCreatorBoard\(/);
    expect(read('src/pages/api/webhooks/run-jobs/[[...run]].ts')).toMatch(
      /^\s+modelFeedCacheWritersJob,$/m
    );
  });
});
