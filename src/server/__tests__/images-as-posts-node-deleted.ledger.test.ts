import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's `image.getImagesAsPostsInfinite` implementation is deleted: the Go feed service computes
 * the Gallery, and the procedure forwards there (image.router.ts, feed-go-forwarder.ts).
 *
 * 1. Nothing calls what was deleted: each removed symbol and module path appears nowhere in the
 *    tracked sources, outside an allowlist (the Go service, whose docs and golden generator name
 *    the Node originals they transcribe; and this file).
 * 2. Every cache key the deleted implementation wrote or rebuilt on a miss, and that the Go service
 *    reads, still has a Node writer on a surviving path: the writer is defined, and a surviving
 *    caller still calls it. A key whose only writer went with the handler would leave the Go
 *    service falling back (now a 503) on every miss of it.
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

const SELF = 'src/server/__tests__/images-as-posts-node-deleted.ledger.test.ts';
/** The Go feed service: its comments and golden generator name the Node functions they port. */
const ALLOWED_PREFIXES = ['apps/feed-go/'];

const REMOVED_SYMBOLS = [
  'getImagesAsPostsInfiniteHandler',
  'packPostCompletions',
  'getReactionTotals',
  'COMPLETION_POSTS_PER_FETCH',
  'COMPLETION_ROWS_PER_FETCH',
  'buildPostImagesWire',
  'stripImageForAsPostsWire',
  'sliceImagesForPost',
  'IMAGES_AS_POSTS_DROPPED_IMAGE_FIELDS',
  'GALLERY_POST_IMAGE_SLICE',
  'getPostImageCounts',
  'getSponsoredGalleryPost',
  'sponsoredBrowsingLevel',
  'serveImagesAsPostsStandalone',
  'STANDALONE_PROCEDURE',
  'FEED_GO_SHADOW_PROCEDURE',
  'FEED_GO_SHADOW_PATH',
  'FEED_GO_PROBE_PATH',
];

const REMOVED_MODULES = [
  'server/utils/images-as-posts-wire',
  'server/feed-bench/images-as-posts-standalone',
  'pages/api/internal/feed-bench',
  'feed-bench/server.cjs',
];

const REMOVED_FILES = [
  'src/server/utils/images-as-posts-wire.ts',
  'src/server/feed-bench/images-as-posts-standalone.ts',
  'src/pages/api/internal/feed-bench.ts',
  'scripts/feed-bench/server.cjs',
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

describe('the deleted Node implementation of image.getImagesAsPostsInfinite', () => {
  const all = trackedSources();
  const scanned = all.filter(
    (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
  );

  it('scans the tree (positive control: a surviving symbol is found, the tree is not empty)', () => {
    expect(scanned.length).toBeGreaterThan(1000);
    expect(scanned).toContain('src/server/routers/image.router.ts');
    expect(occurrences(scanned, /\bgetInfiniteImagesHandler\b/).length).toBeGreaterThan(1);
  });

  it.each(REMOVED_SYMBOLS)('%s is referenced nowhere', (symbol) => {
    expect(occurrences(scanned, new RegExp(`\\b${escape(symbol)}\\b`))).toEqual([]);
  });

  it.each(REMOVED_MODULES)('%s is imported nowhere', (mod) => {
    expect(occurrences(scanned, new RegExp(escape(mod)))).toEqual([]);
  });

  it.each(REMOVED_FILES)('%s is gone', (file) => {
    expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(false);
  });

  it('the procedure is kept, and answers through the forwarder', () => {
    const router = fs.readFileSync(
      path.join(REPO_ROOT, 'src/server/routers/image.router.ts'),
      'utf8'
    );
    expect(router).toMatch(/getImagesAsPostsInfinite: heavyProcedure/);
    expect(router).toMatch(/procedure: 'image\.getImagesAsPostsInfinite'/);
    expect(router).toMatch(/callFeedGoForwardTrpc\(/);
  });
});

/** A source text that must still be there: `pattern` in `file`. */
type Site = { file: string; pattern: RegExp };
type CacheRow = {
  /** The key as the Go service reads it. */
  key: string;
  /** Where the entry is built and written. */
  writer: Site;
  /** Surviving callers that reach the writer (none of them the deleted handler). */
  survivingCallers: Site[];
};

/**
 * The cache keys the deleted handler wrote or rebuilt on a miss (directly, or through the
 * getAllImages / getAllImagesIndex hydration it shared with image.getInfinite) that the Go feed
 * service reads on this route. Literal: a writer or caller that moves must be moved here too.
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    key: 'model:gallery-settings:<modelId>',
    writer: {
      file: 'src/server/services/model.service.ts',
      pattern: /export const getGallerySettingsByModelId = async/,
    },
    survivingCallers: [
      // model.getGallerySettings, which the Gallery page queries itself (gallery.utils.ts).
      {
        file: 'src/server/controllers/model.controller.ts',
        pattern: /await getGallerySettingsByModelId\(\{ id: input\.id \}\)/,
      },
      {
        file: 'src/server/routers/model.router.ts',
        pattern: /\.query\(getModelGallerySettingsHandler\)/,
      },
      {
        file: 'src/components/Image/AsPosts/gallery.utils.ts',
        pattern: /trpc\.model\.getGallerySettings\.useQuery\(/,
      },
      // getShowcaseHeldLevels' rebuild of an absent key, under getHeldGalleryLevel (image.getInfinite).
      {
        file: 'src/server/services/model.service.ts',
        pattern: /: await getGallerySettingsByModelId\(\{ id \}\)/,
      },
    ],
  },
  {
    key: 'model:gallery-settings:post-version:<postId>',
    writer: {
      file: 'src/server/services/model.service.ts',
      pattern: /key: `\$\{REDIS_KEYS\.MODEL\.GALLERY_SETTINGS\}:post-version`/,
    },
    survivingCallers: [
      {
        file: 'src/server/controllers/image.controller.ts',
        pattern: /getGalleryPostIds\(input, galleryOwnerId\(ctx\)\)/,
      },
      {
        file: 'src/server/controllers/image.controller.ts',
        pattern: /getHeldGalleryLevel\(scopedInput\)/,
      },
    ],
  },
  {
    key: 'model:gallery-settings:version-model:<versionId>',
    writer: {
      file: 'src/server/services/model.service.ts',
      pattern: /key: `\$\{REDIS_KEYS\.MODEL\.GALLERY_SETTINGS\}:version-model`/,
    },
    survivingCallers: [
      {
        file: 'src/server/controllers/image.controller.ts',
        pattern: /getHeldGalleryLevel\(scopedInput\)/,
      },
    ],
  },
  {
    key: 'system:browsing-setting-addons',
    writer: {
      file: 'src/server/services/system-cache.ts',
      pattern: /export async function getBrowsingSettingAddons\(\)/,
    },
    survivingCallers: [
      {
        file: 'src/server/controllers/image.controller.ts',
        pattern: /await getBrowsingSettingAddons\(\)/,
      },
    ],
  },
  {
    key: 'system:blocked-browsing-tags',
    writer: {
      file: 'src/server/services/system-cache.ts',
      pattern: /export async function getBlockedBrowsingTags\(\)/,
    },
    survivingCallers: [
      { file: 'src/server/redis/image-tag-gate-ids.ts', pattern: /getBlockedBrowsingTags\(\)/ },
    ],
  },
  {
    key: 'packed:caches:basic-users:<userId>',
    writer: {
      file: 'src/server/services/user.service.ts',
      pattern: /export async function getBasicDataForUsers\(/,
    },
    survivingCallers: [
      { file: 'src/server/services/image.service.ts', pattern: /getBasicDataForUsers\(userIds\)/ },
    ],
  },
  {
    key: 'packed:caches:user-cosmetics:<userId>',
    writer: {
      file: 'src/server/services/user.service.ts',
      pattern: /export async function getCosmeticsForUsers\(/,
    },
    survivingCallers: [
      { file: 'src/server/services/image.service.ts', pattern: /getCosmeticsForUsers\(userIds\)/ },
    ],
  },
  {
    key: 'packed:caches:profile-pictures:v5:<userId>',
    writer: {
      file: 'src/server/services/user.service.ts',
      pattern: /export async function getProfilePicturesForUsers\(/,
    },
    survivingCallers: [
      {
        file: 'src/server/services/image.service.ts',
        pattern: /getProfilePicturesForUsers\(userIds\)/,
      },
    ],
  },
  {
    key: 'packed:caches:cosmetics2:Image:<imageId>',
    writer: {
      file: 'src/server/services/cosmetic.service.ts',
      pattern: /export async function getCosmeticsForEntity\(/,
    },
    survivingCallers: [
      {
        file: 'src/server/services/image.service.ts',
        pattern: /getCosmeticsForEntity\(\{ ids: imageIds, entity: 'Image' \}\)/,
      },
    ],
  },
  {
    key: 'packed:caches:cosmetics2:event:v2:Image:<imageId>',
    writer: {
      file: 'src/server/services/cosmetic.service.ts',
      pattern: /export async function getEventDecorationsForEntity\(/,
    },
    survivingCallers: [
      { file: 'src/server/services/image.service.ts', pattern: /getEventDecorationsForEntity\(\{/ },
    ],
  },
  {
    key: 'packed:caches:thumbnails:<imageId>',
    writer: {
      file: 'src/server/services/image.service.ts',
      pattern: /return thumbnailCache\.fetch\(imageIds\)/,
    },
    survivingCallers: [
      {
        file: 'src/server/services/image.service.ts',
        pattern: /getThumbnailsForImages\(videoIds\)/,
      },
    ],
  },
  {
    key: 'packed:caches:tag-ids-for-images:<imageId>',
    writer: {
      file: 'src/server/redis/caches.ts',
      pattern: /export const tagIdsForImagesCache = createCachedObject/,
    },
    survivingCallers: [
      {
        file: 'src/server/services/image.service.ts',
        pattern: /tagIdsForImagesCache\.fetch\(imageIds, \{ writeBack: cacheWriteBack \}\)/,
      },
    ],
  },
  {
    key: 'metrics:Image:<imageId>',
    writer: {
      file: 'src/server/services/image.service.ts',
      pattern: /export const getImageMetricsObject = async/,
    },
    survivingCallers: [
      {
        file: 'src/server/services/image.service.ts',
        pattern: /getImageMetricsObject\(rawImages\)/,
      },
    ],
  },
  // Read by the Go service on a version's gallery since #11718 (the post cards' resource icons). The
  // deleted handler filled it through getAllImages with includeBaseModel; a miss the Go service does
  // not compute is now the hand-back-off 503 (feed-go DESIGN.md, `image-resources-miss`).
  {
    key: 'packed:caches:image-resources:<imageId>',
    writer: {
      file: 'src/server/redis/caches.ts',
      pattern: /export const imageResourcesCache = createCachedObject<ImageResourcesCacheItem>\(\{/,
    },
    survivingCallers: [
      // getAllImages' hydration with includeBaseModel (image.getInfinite asks for it).
      {
        file: 'src/server/services/image.service.ts',
        pattern: /imageResourcesCache\.fetch\(imageIds, \{ writeBack: cacheWriteBack \}\)/,
      },
      // A post's resource write refreshes the entries of its images.
      {
        file: 'src/server/services/post.service.ts',
        pattern:
          /await imageResourcesCache\.refresh\(createdResources\.map\(\(x\) => x\.imageId\)\)/,
      },
    ],
  },
];

/** The surviving route the shared hydration above runs on: image.getInfinite. */
const SURVIVING_PATH: Site[] = [
  { file: 'src/server/routers/image.router.ts', pattern: /await getInfiniteImagesHandler\(opts\)/ },
  {
    file: 'src/server/controllers/image.controller.ts',
    pattern: /export const getInfiniteImagesHandler = async/,
  },
  { file: 'src/server/controllers/image.controller.ts', pattern: /await getAllImagesIndex\(\{/ },
  { file: 'src/server/controllers/image.controller.ts', pattern: /await getAllImages\(\{/ },
];

const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');

describe('every cache key the deleted handler rebuilt keeps a Node writer', () => {
  it('names each key once', () => {
    expect(CACHE_WRITERS.map((row) => row.key)).toEqual([
      'model:gallery-settings:<modelId>',
      'model:gallery-settings:post-version:<postId>',
      'model:gallery-settings:version-model:<versionId>',
      'system:browsing-setting-addons',
      'system:blocked-browsing-tags',
      'packed:caches:basic-users:<userId>',
      'packed:caches:user-cosmetics:<userId>',
      'packed:caches:profile-pictures:v5:<userId>',
      'packed:caches:cosmetics2:Image:<imageId>',
      'packed:caches:cosmetics2:event:v2:Image:<imageId>',
      'packed:caches:thumbnails:<imageId>',
      'packed:caches:tag-ids-for-images:<imageId>',
      'metrics:Image:<imageId>',
      'packed:caches:image-resources:<imageId>',
    ]);
  });

  it.each(CACHE_WRITERS.map((row) => [row.key, row] as const))(
    '%s: the writer is defined and a surviving caller reaches it',
    (_key, row) => {
      expect(read(row.writer.file)).toMatch(row.writer.pattern);
      expect(row.survivingCallers.length).toBeGreaterThan(0);
      for (const caller of row.survivingCallers) {
        expect(REMOVED_FILES).not.toContain(caller.file);
        expect(read(caller.file), caller.file).toMatch(caller.pattern);
      }
    }
  );

  it.each(SURVIVING_PATH.map((site) => [site.file, site] as const))(
    'the shared hydration still runs on image.getInfinite: %s',
    (_file, site) => {
      expect(read(site.file)).toMatch(site.pattern);
    }
  );
});
