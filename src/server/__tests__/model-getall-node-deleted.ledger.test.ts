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
  /** Where the entry is built and written once this PR is in. */
  writer: Site;
  /** What calls the writer on a schedule, when no surviving request path dependably does. */
  scheduledBy?: Site;
};

const JOB = 'src/server/jobs/model-feed-cache-writers.ts';

/**
 * The cache keys whose writer this deletion changes or depends on: the ones the deleted code wrote
 * and nothing else in the Node app dependably writes. Every other key the deleted code rebuilt on a
 * miss keeps its writers on surviving paths (listed in the PR body), and is not pinned here.
 *
 * The first and third keys' writers are called by the `model-feed-cache-writers` job, every 3
 * minutes; the job's own test pins what it writes, this ledger pins that it still calls them.
 */
const CACHE_WRITERS: CacheRow[] = [
  {
    key: 'packed:caches:personal-hot-lead-candidates',
    writer: {
      file: 'src/server/services/model.service.ts',
      pattern: /export async function refreshPersonalLeadCandidates\(\)/,
    },
    scheduledBy: {
      file: JOB,
      pattern:
        /outcomes\['personal-hot-lead-candidates'\] = await refreshPersonalLeadCandidates\(\);/,
    },
  },
  {
    // The Go service writes it on page 1. Node's getPersonalLeadModelIds still writes it too, for its
    // surviving caller (the models landing For-You shelf), which is not a dependable writer: it runs
    // only behind `modelsLanding`, for a viewer in the lead's cohort.
    key: 'packed:caches:personal-hot-lead:<userId>:<browsingLevel>',
    writer: {
      file: 'apps/feed-go/internal/modelfeed/personal_lead_page1.go',
      pattern: /p\.Cache\.WriteLead\(ctx, userID, level, out\.ids, personalLeadTTL\)/,
    },
  },
  {
    key: 'packed:caches:new-creators:new_creators, packed:caches:new-creators:new_creators-red',
    writer: {
      file: 'src/server/services/new-creators.service.ts',
      pattern: /export function refreshNewCreatorBoard\(\n\s+boardId: FeedNewCreatorBoard\n\)/,
    },
    scheduledBy: {
      file: JOB,
      pattern:
        /for \(const boardId of FEED_NEW_CREATOR_BOARDS\) \{\n\s+try \{\n\s+outcomes\[`new-creators:\$\{boardId\}`\] = await refreshNewCreatorBoard\(boardId\);/,
    },
  },
];

/**
 * The personal Hot lead's compute stays in Node: model.getAll's lead went to the Go service, but the
 * models landing For-You shelf (model-landing.service.ts) calls getPersonalLeadModelIds. The pair is
 * pinned as a relationship: the shelf imports it from model.service.ts, and model.service.ts still
 * exports it and the compute it runs. Deleting the compute breaks the shelf; this names why.
 */
const KEPT_LEAD_EXPORTS = [
  'getPersonalLeadModelIds',
  'computePersonalLead',
  'pickPersonalLead',
  'leadDecay',
  'PersonalLeadStake',
  'PersonalLeadFollow',
];

describe('the personal Hot lead compute is kept for its surviving Node caller', () => {
  it('the landing shelf imports getPersonalLeadModelIds from model.service.ts', () => {
    expect(read('src/server/services/model-landing.service.ts')).toMatch(
      /import \{[^}]*\bgetPersonalLeadModelIds\b[^}]*\} from '~\/server\/services\/model\.service';/
    );
  });

  it.each(KEPT_LEAD_EXPORTS)('model.service.ts still exports %s', (symbol) => {
    expect(read('src/server/services/model.service.ts')).toMatch(
      new RegExp(`^export (?:async function|function|type) ${escape(symbol)}\\b`, 'm')
    );
  });
});

describe('the keys whose writer the deletion changes keep a writer', () => {
  it('names each key once', () => {
    expect(CACHE_WRITERS.map((row) => row.key)).toEqual([
      'packed:caches:personal-hot-lead-candidates',
      'packed:caches:personal-hot-lead:<userId>:<browsingLevel>',
      'packed:caches:new-creators:new_creators, packed:caches:new-creators:new_creators-red',
    ]);
  });

  it.each(CACHE_WRITERS.map((row) => [row.key, row] as const))(
    '%s: the writer is defined, and scheduled where no request path writes it',
    (_key, row) => {
      expect(REMOVED_FILES).not.toContain(row.writer.file);
      expect(read(row.writer.file), row.writer.file).toMatch(row.writer.pattern);
      if (row.scheduledBy) {
        expect(read(row.scheduledBy.file), row.scheduledBy.file).toMatch(row.scheduledBy.pattern);
      }
    }
  );

  it('the job is scheduled, and its board list holds both models boards', () => {
    expect(read(JOB)).toMatch(
      /createJob\(\n\s+'model-feed-cache-writers',\n\s+'\*\/3 \* \* \* \*',/
    );
    const service = read('src/server/services/new-creators.service.ts');
    expect(service).toMatch(
      /export const MODEL_NEW_CREATOR_BOARDS = \['new_creators', 'new_creators-red'\] as const;/
    );
    expect(service).toMatch(
      /export const FEED_NEW_CREATOR_BOARDS = \[\n\s+\.\.\.MODEL_NEW_CREATOR_BOARDS,/
    );
  });
});
