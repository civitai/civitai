import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node's `model.getAll` implementation is deleted: the Go feed service computes the models feed, and
 * the procedure forwards there (model.router.ts, feed-go-forwarder.ts).
 *
 * 1. Nothing calls what was deleted: each removed symbol and module path appears nowhere in the
 *    tracked sources, outside an allowlist (the Go service, whose docs and code name the Node
 *    originals they transcribe; and this file).
 * 2. Every cache key the deleted implementation wrote or rebuilt on a miss, and that the Go service
 *    reads on this route, still has a writer: a Node writer reached from a surviving path, or the Go
 *    service itself. A key whose only writer went with the handler would leave the Go service handing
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

const SELF = 'src/server/__tests__/model-getall-node-deleted.ledger.test.ts';
/** The Go feed service: its comments, docs and golden generators name the Node functions they port. */
const ALLOWED_PREFIXES = ['apps/feed-go/'];

const REMOVED_SYMBOLS = [
  // model.controller.ts
  'getModelsInfiniteHandler',
  'GetModelsInfiniteReturnType',
  'getPersonalLeadIdsForFeed',
  // model.service.ts: the personal Hot lead's compute (the Go service computes it now)
  'getPersonalLeadModelIds',
  'computePersonalLead',
  'pickPersonalLead',
  'personalLeadSources',
  'getPersonalLeadCandidates',
  'candidatesL1',
  'candidatesRefreshing',
  'PERSONAL_LEAD_K',
  'PERSONAL_LEAD_STAKE_LIMIT',
  'PERSONAL_LEAD_BUDGET_MS',
  'PERSONAL_LEAD_TTL_S',
  'PERSONAL_LEAD_TIMEOUT_TTL_S',
  'PERSONAL_LEAD_CANDIDATES_FRESH_MS',
  'PERSONAL_LEAD_CANDIDATES_L1_MS',
  'PersonalLeadStake',
  // feed-go-shadow.ts: the Node shadow sample and Go-first probe of model.getAll
  'FEED_GO_SHADOW_MODEL_GET_ALL_PROCEDURE',
  'FEED_GO_SHADOW_MODEL_GET_ALL_PATH',
  'FEED_GO_PROBE_MODEL_GET_ALL_PATH',
  'modelGetAllUrl',
  'probeModelGetAllUrl',
  'enabledModelGetAll',
];

const REMOVED_FILES = [
  'src/server/controllers/__tests__/model.hot-official-pin.test.ts',
  'src/server/routers/__tests__/model.router.getall-browsing-level.test.ts',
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

describe('the deleted Node implementation of model.getAll', () => {
  const all = trackedSources();
  const scanned = all.filter(
    (f) => f !== SELF && !ALLOWED_PREFIXES.some((prefix) => f.startsWith(prefix))
  );

  it('scans the tree (positive control: a surviving symbol is found, the tree is not empty)', () => {
    expect(scanned.length).toBeGreaterThan(1000);
    expect(scanned).toContain('src/server/routers/model.router.ts');
    expect(occurrences(scanned, /\bgetModelsFeed\b/).length).toBeGreaterThan(1);
    expect(occurrences(scanned, /\bgetModelsWithImagesAndModelVersions\b/).length).toBeGreaterThan(
      1
    );
  });

  it.each(REMOVED_SYMBOLS)('%s is referenced nowhere', (symbol) => {
    expect(occurrences(scanned, new RegExp(`\\b${escape(symbol)}\\b`))).toEqual([]);
  });

  it.each(REMOVED_FILES)('%s is gone', (file) => {
    expect(fs.existsSync(path.join(REPO_ROOT, file))).toBe(false);
  });

  it('the procedure is kept, with its middleware, and answers through the forwarder', () => {
    const router = read('src/server/routers/model.router.ts');
    expect(router).toMatch(
      /getAll: publicProcedure\n\s+\.meta\(\{ requiredScope: TokenScope\.ModelsRead \}\)\n\s+\.input\(getAllModelsInputSchema\)\n\s+\.use\(skipEdgeCache\)\n\s+\.use\(edgeCacheIt\(\{ ttl: 60 \}\)\)/
    );
    expect(router).toMatch(/procedure: 'model\.getAll'/);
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
  /** Surviving callers that reach the writer (none of them the deleted implementation). */
  survivingCallers: Site[];
};

const MODEL_SERVICE = 'src/server/services/model.service.ts';

/**
 * The Node paths that still run the models feed's shared read (`getModelsWithImagesAndModelVersions`
 * over `getModelsRaw`), and with it every hydration writer in the rows that name it.
 */
const SHARED_READ_CALLERS: Site[] = [
  // The home page's model Feed and Featured Model Version blocks.
  {
    file: 'src/server/services/home-block.service.ts',
    pattern: /const \{ items \} = await getModelsWithImagesAndModelVersions\(\{/,
  },
  // The models search's hydration (semantic-model-search.router.ts).
  {
    file: 'src/server/services/semantic-model-search.service.ts',
    pattern: /getModelsWithImagesAndModelVersions\(args\)/,
  },
  // The embed availability check (content.router.ts), through getModelsFeed.
  { file: 'src/server/controllers/civitai-embed.controller.ts', pattern: /\? getModelsFeed\(/ },
  {
    file: 'src/server/controllers/model.controller.ts',
    pattern: /const result = await getModelsWithImagesAndModelVersions\(\{/,
  },
  // model.getAssociatedResourcesCardData reads getModelsRaw directly.
  { file: 'src/server/controllers/model.controller.ts', pattern: /\? await getModelsRaw\(\{/ },
  // getModelsWithImagesAndModelVersions is getModelsRaw plus the images.
  {
    file: MODEL_SERVICE,
    pattern: /const \{ items, isPrivate, nextCursor \} = await getModelsRaw\(\{/,
  },
];

/** The job that keeps the two keys whose only Node writer was model.getAll's. */
const CACHE_WRITERS_JOB: Site[] = [
  {
    file: 'src/server/jobs/model-feed-cache-writers.ts',
    pattern: /createJob\(\s*'model-feed-cache-writers',\s*'\*\/3 \* \* \* \*'/,
  },
  {
    file: 'src/pages/api/webhooks/run-jobs/[[...run]].ts',
    pattern: /^\s+modelFeedCacheWritersJob,$/m,
  },
];

/**
 * The cache keys the deleted implementation wrote or rebuilt on a miss (directly, or through the
 * shared read above) that the Go feed service reads on this route. Literal: a writer or caller that
 * moves must be moved here too.
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    // Only the personal Hot lead's compute refreshed it, and only model.getAll ran that compute.
    key: 'packed:caches:personal-hot-lead-candidates',
    writer: {
      file: MODEL_SERVICE,
      pattern: /export async function refreshPersonalLeadCandidates\(/,
    },
    survivingCallers: [
      {
        file: 'src/server/jobs/model-feed-cache-writers.ts',
        pattern: /refreshPersonalLeadCandidates\(\)/,
      },
      ...CACHE_WRITERS_JOB,
    ],
  },
  {
    // Node wrote it in getPersonalLeadModelIds (deleted); the Go service writes it on page 1.
    key: 'packed:caches:personal-hot-lead:<userId>:<browsingLevel>',
    writer: {
      file: 'apps/feed-go/internal/modelfeed/personal_lead_page1.go',
      pattern: /func \(p \*PackedPersonalLeads\) WriteLead\(/,
    },
    survivingCallers: [
      {
        file: 'apps/feed-go/internal/modelfeed/personal_lead_page1.go',
        pattern: /p\.Cache\.WriteLead\(ctx, userID, level, out\.ids, personalLeadTTL\)/,
      },
    ],
  },
  {
    // getModelsRaw's `newCreators` read rebuilt it; model.getAll was its main reader.
    key: 'packed:caches:new-creators:new_creators, packed:caches:new-creators:new_creators-red',
    writer: {
      file: 'src/server/services/new-creators.service.ts',
      pattern: /export async function refreshModelNewCreatorBoards\(/,
    },
    survivingCallers: [
      {
        file: 'src/server/jobs/model-feed-cache-writers.ts',
        pattern: /refreshModelNewCreatorBoards\(\)/,
      },
      ...CACHE_WRITERS_JOB,
      // A home Feed block with `newCreators` reads (and rebuilds) it too.
      { file: MODEL_SERVICE, pattern: /getNewCreatorUserIds\(\{ entity: 'models', domain \}\)/ },
      {
        file: 'src/server/services/home-block.service.ts',
        pattern: /newCreators: feed\.newCreators,/,
      },
    ],
  },
  {
    // With model tags and tags by id, through its lookup.
    key: 'packed:caches:data-for-model-2:<modelId>',
    writer: {
      file: 'src/server/redis/caches.ts',
      pattern: /export const dataForModelsCache = createCachedObject/,
    },
    survivingCallers: [{ file: MODEL_SERVICE, pattern: /dataForModelsCache\.fetch\(modelIds\)/ }],
  },
  {
    key: 'packed:caches:cosmetics2:Model:<modelId>',
    writer: {
      file: 'src/server/services/cosmetic.service.ts',
      pattern: /export async function getCosmeticsForEntity\(/,
    },
    survivingCallers: [
      {
        file: MODEL_SERVICE,
        pattern: /getCosmeticsForEntity\(\{ ids: modelIds, entity: 'Model' \}\)/,
      },
    ],
  },
  {
    key: 'packed:caches:cosmetics2:event:v2:Model:<modelId>',
    writer: {
      file: 'src/server/services/cosmetic.service.ts',
      pattern: /export async function getEventDecorationsForEntity\(/,
    },
    survivingCallers: [{ file: MODEL_SERVICE, pattern: /getEventDecorationsForEntity\(\{/ }],
  },
  {
    key: 'packed:caches:basic-users:<userId>',
    writer: { file: 'src/server/redis/caches.ts', pattern: /export const userBasicCache = / },
    survivingCallers: [{ file: MODEL_SERVICE, pattern: /userBasicCache\.fetch\(userIds\)/ }],
  },
  {
    key: 'packed:caches:profile-pictures:v4:<userId>',
    writer: {
      file: 'src/server/services/user.service.ts',
      pattern: /export async function getProfilePicturesForUsers\(/,
    },
    survivingCallers: [{ file: MODEL_SERVICE, pattern: /getProfilePicturesForUsers\(userIds\)/ }],
  },
  {
    key: 'packed:caches:user-cosmetics:<userId>',
    writer: {
      file: 'src/server/services/user.service.ts',
      pattern: /export async function getCosmeticsForUsers\(/,
    },
    survivingCallers: [{ file: MODEL_SERVICE, pattern: /getCosmeticsForUsers\(userIds\)/ }],
  },
  {
    // With the showcase images' tag ids (packed:caches:tag-ids-for-images:<imageId>), through its lookup.
    key: 'packed:caches:images-for-model-version-2:<versionId>',
    writer: {
      file: 'src/server/services/image.service.ts',
      pattern: /export const imagesForModelVersionsCache = createCachedObject/,
    },
    survivingCallers: [
      { file: MODEL_SERVICE, pattern: /getImagesForModelVersionCache\(modelVersionIds\)/ },
      // image.getModelVersionImages-style callers on the image router.
      {
        file: 'src/server/controllers/image.controller.ts',
        pattern: /getImagesForModelVersionCache\(\[input\.id\]\)/,
      },
    ],
  },
  {
    key: 'packed:caches:user-metric-privacy-defaults:<userId>',
    writer: {
      file: 'src/server/services/creator-membership.service.ts',
      pattern: /export async function getUserMetricPrivacyDefaultsMap\(/,
    },
    survivingCallers: [
      { file: MODEL_SERVICE, pattern: /getUserMetricPrivacyDefaultsMap\(feedOwnerIds\)/ },
      {
        file: 'src/server/controllers/model.controller.ts',
        pattern: /getUserMetricPrivacyDefaultsMap\(assocOwnerIds\)/,
      },
    ],
  },
  {
    key: 'packed:caches:creator-membership-valid:<userId>',
    writer: {
      file: 'src/server/services/creator-membership.service.ts',
      pattern: /export async function getValidCreatorMembershipMap\(/,
    },
    survivingCallers: [
      {
        file: MODEL_SERVICE,
        pattern: /getValidCreatorMembershipMap\(\[\.\.\.membershipCandidates\]\)/,
      },
      {
        file: 'src/server/controllers/model.controller.ts',
        pattern: /getValidCreatorMembershipMap\(\[\.\.\.assocMembershipCandidates\]\)/,
      },
    ],
  },
  {
    // The showcase hold reads it; a miss is rebuilt by getShowcaseHeldLevels.
    key: 'model:gallery-settings:<modelId>',
    writer: { file: MODEL_SERVICE, pattern: /export async function getShowcaseHeldLevels\(/ },
    survivingCallers: [
      { file: MODEL_SERVICE, pattern: /holdForViewer\(modelVersionImages, items, holdExempt\)/ },
      { file: 'src/server/controllers/image.controller.ts', pattern: /getHeldGalleryLevel\(/ },
    ],
  },
  {
    // The official-checkpoint pin's ids. The deleted getModelsFeed pin read them; the resource picker
    // still does.
    key: 'packed:caches:official-models',
    writer: {
      file: 'src/server/services/resource-select.service.ts',
      pattern: /export async function getOfficialModelIds\(\)/,
    },
    survivingCallers: [
      {
        file: 'src/server/services/resource-select.service.ts',
        pattern: /\(await getOfficialModelIds\(\)\) \?\? \[\]/,
      },
    ],
  },
  {
    key: 'packed:featured-models-2',
    writer: { file: MODEL_SERVICE, pattern: /export const getFeaturedModels = async/ },
    survivingCallers: [
      { file: 'src/server/routers/model.router.ts', pattern: /getFeaturedModels/ },
      {
        file: 'src/pages/api/v1/model-versions/mini/[id].ts',
        pattern: /await getFeaturedModels\(\)/,
      },
    ],
  },
  {
    // The personal Hot lead's compute read the viewer's follows; the image feed still does.
    key: 'packed:caches:user-follows:<userId>',
    writer: {
      file: 'src/server/redis/caches.ts',
      pattern: /export async function getUserFollows\(userId: number\)/,
    },
    survivingCallers: [
      { file: 'src/server/services/image.service.ts', pattern: /getUserFollows\(userId\)/ },
      {
        file: 'src/server/controllers/user.controller.ts',
        pattern: /getUserFollows\(ctx\.user\.id\)/,
      },
    ],
  },
  {
    // The personal Hot lead's compute read the viewer's hidden lists; every tRPC request's hidden
    // preferences still do.
    key: 'packed:user:<userId>:hidden-prefs',
    writer: {
      file: 'src/server/services/user-preferences.service.ts',
      pattern: /export (async function|const) getAllHiddenForUser/,
    },
    survivingCallers: [
      { file: 'src/server/middleware.trpc.ts', pattern: /await getAllHiddenForUser\(\{/ },
    ],
  },
  {
    key: 'system:browsing-setting-addons, system:blocked-browsing-tags',
    writer: {
      file: 'src/server/services/blocked-browsing-tags.service.ts',
      pattern: /export async function enforceBlockedBrowsingTagsForModels\(/,
    },
    survivingCallers: [
      { file: MODEL_SERVICE, pattern: /await enforceBlockedBrowsingTagsForModels\(/ },
    ],
  },
];

describe('every cache key the deleted implementation rebuilt keeps a writer', () => {
  it('names each key once', () => {
    expect(CACHE_WRITERS.map((row) => row.key)).toEqual([
      'packed:caches:personal-hot-lead-candidates',
      'packed:caches:personal-hot-lead:<userId>:<browsingLevel>',
      'packed:caches:new-creators:new_creators, packed:caches:new-creators:new_creators-red',
      'packed:caches:data-for-model-2:<modelId>',
      'packed:caches:cosmetics2:Model:<modelId>',
      'packed:caches:cosmetics2:event:v2:Model:<modelId>',
      'packed:caches:basic-users:<userId>',
      'packed:caches:profile-pictures:v4:<userId>',
      'packed:caches:user-cosmetics:<userId>',
      'packed:caches:images-for-model-version-2:<versionId>',
      'packed:caches:user-metric-privacy-defaults:<userId>',
      'packed:caches:creator-membership-valid:<userId>',
      'model:gallery-settings:<modelId>',
      'packed:caches:official-models',
      'packed:featured-models-2',
      'packed:caches:user-follows:<userId>',
      'packed:user:<userId>:hidden-prefs',
      'system:browsing-setting-addons, system:blocked-browsing-tags',
    ]);
  });

  it.each(CACHE_WRITERS.map((row) => [row.key, row] as const))(
    '%s: the writer is defined and a surviving caller reaches it',
    (_key, row) => {
      expect(read(row.writer.file), row.writer.file).toMatch(row.writer.pattern);
      expect(row.survivingCallers.length).toBeGreaterThan(0);
      for (const caller of row.survivingCallers) {
        expect(REMOVED_FILES).not.toContain(caller.file);
        expect(read(caller.file), caller.file).toMatch(caller.pattern);
      }
    }
  );

  it.each(SHARED_READ_CALLERS.map((site) => [site.file, site] as const))(
    'the shared read still runs on a surviving path: %s',
    (_file, site) => {
      expect(read(site.file)).toMatch(site.pattern);
    }
  );

  // The two keys only model.getAll's Node code wrote are written by the job: it is scheduled (in the
  // run-jobs list the scheduler reads) at a cadence inside the Go service's 5-minute freshness window.
  it('the job that writes them is scheduled every 3 minutes', () => {
    for (const site of CACHE_WRITERS_JOB) expect(read(site.file), site.file).toMatch(site.pattern);
  });
});
