import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's implementation of `GET /api/v1/images` is deleted: the Go feed service computes it, and the
 * route forwards there (src/pages/api/v1/images/index.ts, feed-go-forwarder.ts).
 *
 * 1. Nothing calls what was deleted: each removed symbol appears nowhere in the tracked sources,
 *    outside an allowlist (the Go service, whose docs and code name the Node originals they port; and
 *    this file).
 * 2. Every cache key the deleted handler wrote or refilled (through the shared code it called), and
 *    that the Go service reads on this route, still has a writer: the same shared code reached from a
 *    surviving route, or the Go service itself.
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

const SELF = 'src/server/__tests__/v1-images-node-deleted.ledger.test.ts';
/** The Go feed service: its comments, docs and golden generators name the Node functions they port. */
const ALLOWED_PREFIXES = ['apps/feed-go/'];

const REMOVED_SYMBOLS = [
  // src/pages/api/v1/images/index.ts
  'handleImagesRequest',
  // feed-go-shadow.ts: the Node shadow sample and Go-first probe of the route
  'beginFeedGoShadowV1Images',
  'captureFeedGoShadowV1Images',
  'beginV1Images',
  'captureV1Images',
  'enabledV1Images',
  'v1ImagesUrl',
  'v1ImagesCredentials',
  'probeV1ImagesUrl',
  'probeV1ImagesRate',
  'FEED_GO_SHADOW_V1_IMAGES_ROUTE',
  'FEED_GO_SHADOW_V1_IMAGES_PATH',
  'FEED_GO_PROBE_V1_IMAGES_PATH',
  'FEED_GO_SHADOW_V1_IMAGES_CREDENTIALS',
  // feed-go-shadow.ts / feed-go-shadow.metrics.ts: the route's shape counter
  'feedGoV1ShapeClass',
  'FeedGoV1ShapeInput',
  'V1_ACCEPTED_KEYS',
  'recordFeedGoV1Shape',
  'FEED_GO_V1_SHAPE_CLASSES',
  'FeedGoV1ShapeClass',
  'v1ShapeCounter',
  'civitai_app_feed_go_v1_shape_total',
  // feed-go-shadow-credential.ts: the route's credential description for its shadow sample. With
  // `[id]`'s gone too (#11251), no REST sample is described any more, so the module and the
  // sampler's credential header and options went with it.
  'apiCredentialDescriptor',
  'FEED_GO_SAMPLE_CREDENTIAL_HEADER',
  'RestSampleOptions',
  // feed-image-existence-check.metrics.ts: the route's timer bundle (images_search_*), no other caller
  'ensureRegisterFeedImageExistenceCheckMetrics',
];

const REMOVED_FILES = [
  'src/server/metrics/feed-image-existence-check.metrics.ts',
  'src/server/__tests__/v1-images-feed-go-shadow.test.ts',
  'src/tests/api/v1/images/feed-service.test.ts',
  'src/tests/api/v1/images/ids-batch.test.ts',
  'src/tests/api/v1/images/index-refactor.test.ts',
  'src/tests/api/v1/images/index.test.ts',
  'src/tests/api/v1/images/region-cache.test.ts',
  'src/server/trpc/feed-go-shadow-credential.ts',
  'src/server/trpc/__tests__/feed-go-shadow-credential.test.ts',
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

const ROUTE = 'src/pages/api/v1/images/index.ts';

describe('the deleted Node implementation of GET /api/v1/images', () => {
  const all = trackedSources();
  const scanned = all.filter(
    (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
  );

  it('scans the tree (positive control: a surviving symbol is found, the tree is not empty)', () => {
    expect(scanned.length).toBeGreaterThan(1000);
    expect(scanned).toContain(ROUTE);
    expect(occurrences(scanned, /\brunImageSearch\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bserveFeedGoForwardRest\b/).length).toBeGreaterThan(1);
  });

  it.each(REMOVED_SYMBOLS)('%s is referenced nowhere', (symbol) => {
    expect(occurrences(scanned, new RegExp(`\\b${escape(symbol)}\\b`))).toEqual([]);
  });

  it.each(REMOVED_FILES)('%s is gone', (file) => {
    expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(false);
  });

  it('the route keeps its wrapper and answers through the forwarder', () => {
    const route = read(ROUTE);
    expect(route).toMatch(/export default PublicEndpoint\(forwardImages\);/);
    expect(route).toMatch(/await serveFeedGoForwardRest\(\{ route: 'v1-images', req, res \}\);/);
    // Its port marker is held by `node scripts/ports/generate.mjs --check` (CI's ports job).
    expect(route).not.toMatch(/runImageSearch|getApiAuthSession|feed-go-shadow/);
  });
});

/** A source text that must still be there: `pattern` in `file`. */
type Site = { file: string; pattern: RegExp };
type CacheRow = {
  /** The keys as the Go service reads them (without the CACHE_KEY_NAMESPACE prefix). */
  key: string;
  /** Where the entries are written once this PR is in, each one a surviving path. */
  writers: Site[];
};

/**
 * The cache keys whose writer this deletion changes: the deleted handler wrote or refilled each one
 * (through shared code it called), and the Go service reads each one on this route. The handler is no
 * longer one of their writers; pinned: each surviving writer is still defined and still reached from a
 * surviving caller.
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    // runImageSearch's page hydration (the feed path and the legacy path) and its meta and thumbnail
    // reads fill these per image or per user on a miss. The same function serves the block catalog
    // and the post route, which stay in the app.
    key:
      'packed:caches:image-resources:<imageId>, packed:caches:basic-users:<userId>, ' +
      'packed:caches:image-tags:<imageId>, packed:caches:image-meta:<imageId>, ' +
      'packed:caches:thumbnails:<imageId>, metrics:Image:<imageId>',
    writers: [
      {
        file: 'src/server/services/image-search.service.ts',
        pattern:
          /\? await getAllImages\(dbQuery\)\n\s+: await getImagesFromFeedServiceForRest\(\n\s+\{ \.\.\.searchQuery, headers: \{ src: '\/api\/v1\/images' \} \},\n\s+\{ \.\.\.dbQuery, cacheWriteBack \}\n\s+\);/,
      },
      {
        file: 'src/server/services/image-search.service.ts',
        pattern: /imageMetas = await imageMetaCache\.fetch\(/,
      },
      {
        file: 'src/server/services/image-search.service.ts',
        pattern: /servableThumbnails\(await thumbnailCache\.fetch\(videoIds\)\)/,
      },
      {
        file: 'src/pages/api/v1/blocks/images.ts',
        pattern: /const \{ items: found, nextCursor \} = await runImageSearch\(/,
      },
      {
        file: 'src/pages/api/v1/posts/[id].ts',
        pattern: /const \{ items: images, nextCursor \} = await runImageSearch\(/,
      },
    ],
  },
  {
    // The gallery gates (getHeldGalleryLevel / isModelGalleryWithheld, and withoutHeldImages' per-post
    // hold) rebuild these on a miss. The block catalog and the post route still call them, and the
    // Go service rebuilds and writes a missing gallery-settings entry itself
    // (FEED_GO_V1_IMAGES_SERVE_GALLERY_SETTINGS_MISS with gallery-settings in FEED_GO_CACHE_WRITEBACK).
    key:
      'model:gallery-settings:<modelId>, model:gallery-settings:post-version:<postId>, ' +
      'model:gallery-settings:version-model:<versionId>',
    writers: [
      {
        file: 'src/pages/api/v1/blocks/images.ts',
        pattern: /const heldLevel = await getHeldGalleryLevel\(data\);/,
      },
      {
        file: 'src/pages/api/v1/blocks/images.ts',
        pattern: /const items = await withoutHeldImages\(found\);/,
      },
      {
        file: 'src/pages/api/v1/posts/[id].ts',
        pattern: /getHeldGalleryLevel\(\{ postId: post\.id \}\),/,
      },
      {
        file: 'apps/feed-go/internal/hydrate/gallerysettings.go',
        pattern: /entries, holds, err := s\.gallerySettingsEntries\(ctx, ids, flagged\)/,
      },
    ],
  },
];

describe('the keys whose writer the deletion changes keep a writer', () => {
  it('names each key row once', () => {
    expect(CACHE_WRITERS.map((row) => row.key)).toEqual([
      'packed:caches:image-resources:<imageId>, packed:caches:basic-users:<userId>, ' +
        'packed:caches:image-tags:<imageId>, packed:caches:image-meta:<imageId>, ' +
        'packed:caches:thumbnails:<imageId>, metrics:Image:<imageId>',
      'model:gallery-settings:<modelId>, model:gallery-settings:post-version:<postId>, ' +
        'model:gallery-settings:version-model:<versionId>',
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
