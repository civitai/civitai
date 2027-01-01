import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  authedCacheBypassLink,
  CACHEABLE_PROCEDURES,
  SHARED_EDGE_CACHE_PROCEDURES,
  withAuthedMarker,
} from '~/utils/trpc';

/**
 * `SHARED_EDGE_CACHE_PROCEDURES` lets a signed-in request share the signed-out URL — and so the
 * shared edge-cache entry — for a procedure whose answer is the same for every viewer. Getting an
 * entry wrong stores one viewer's answer where everyone is served from, so this file pins:
 *
 *  1. BEHAVIOUR of `withAuthedMarker` (and that `authedCacheBypassLink` applies it): an allowlisted path goes out with no `authed` marker
 *     and the exact input a signed-out browser sends; every other path keeps the marker; array
 *     inputs are untouched.
 *  2. The REVIEWED CODE of every allowlisted procedure: its router block, the middleware it
 *     applies, and the service functions it calls, by hash. Editing any of them fails this test
 *     until someone re-reads the path for viewer dependence and re-pins it. A scan for the
 *     ways a caller is read (`ctx.user`, session, feature flags, moderator status, cookies,
 *     headers other than host, …) runs over the same code, so a pin cannot be refreshed over an
 *     edit that introduces one without the scan failing too.
 */

const ROOT = process.cwd();
const src = (rel: string) => readFileSync(join(ROOT, 'src', rel), 'utf8');

const sent = withAuthedMarker;

describe('withAuthedMarker', () => {
  it('sends a signed-in request for an allowlisted procedure with no authed marker', () => {
    for (const path of SHARED_EDGE_CACHE_PROCEDURES) {
      expect(sent(path, undefined, true), path).toEqual({});
      expect(sent(path, { domain: 'green' }, true), path).toEqual({ domain: 'green' });
    }
  });

  it('builds the allowlisted signed-in input exactly as the signed-out one (same URL)', () => {
    for (const path of SHARED_EDGE_CACHE_PROCEDURES) {
      for (const input of [undefined, {}, { domain: 'blue' }]) {
        expect(JSON.stringify(sent(path, input, true)), path).toBe(
          JSON.stringify(sent(path, input, false))
        );
      }
    }
  });

  it.each([
    // Edge-cacheable but NOT viewer-independent, so they keep the marker.
    'cosmetic.getEventDecorationsForSearch',
    'user.getCreator',
    'nowPayments.getSupportedCurrencies',
    // Not edge-cacheable at all.
    'model.getInfinite',
  ])('still marks a signed-in request for %s', (path) => {
    expect(sent(path, undefined, true)).toEqual({ authed: true });
    expect(sent(path, { limit: 5 }, true)).toEqual({ limit: 5, authed: true });
  });

  it('never marks a signed-out or server-side request', () => {
    expect(sent('model.getInfinite', { limit: 5 }, false)).toEqual({ limit: 5 });
    expect(sent('model.getInfinite', { limit: 5 }, undefined)).toEqual({ limit: 5 });
  });

  it('passes array inputs through untouched, allowlisted or not', () => {
    const arr = [{ id: 1 }];
    expect(sent('system.getBenignPhrases', arr, true)).toBe(arr);
    expect(sent('model.getInfinite', arr, true)).toBe(arr);
  });
});

// The seam: the link the clients install reads the browser's sign-in state and applies the rule.
describe('authedCacheBypassLink', () => {
  afterEach(() => {
    delete (globalThis as any).window;
  });
  const viaLink = (path: string, input: unknown) => {
    let out: unknown;
    (authedCacheBypassLink as any)({})({
      op: { id: 1, type: 'query', path, input, context: {} },
      next: (op: { input: unknown }) => {
        out = op.input;
        return undefined;
      },
    });
    return out;
  };

  it('marks by window.isAuthed, except on an allowlisted path', () => {
    (globalThis as any).window = { isAuthed: true };
    expect(viaLink('system.getBenignPhrases', undefined)).toEqual({});
    expect(viaLink('model.getInfinite', undefined)).toEqual({ authed: true });
    (globalThis as any).window = { isAuthed: false };
    expect(viaLink('model.getInfinite', undefined)).toEqual({});
    delete (globalThis as any).window;
    expect(viaLink('model.getInfinite', undefined)).toEqual({});
  });
});

/** A procedure's block in its router: from `  name:` to the next sibling or the router's end. */
function procedureBlock(content: string, name: string): string | null {
  const lines = content.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`  ${name}:`));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^ {2}[A-Za-z_]\w*:/.test(lines[end]) && !/^\}/.test(lines[end]))
    end++;
  return lines.slice(start, end).join('\n');
}

/**
 * A top-level declaration (`function NAME`, `const NAME`), from its first line to the first
 * line that closes at column 0. Prettier formats every unit pinned below that way.
 */
function declaration(content: string, name: string): string | null {
  const lines = content.split('\n');
  const decl = new RegExp(`^(export\\s+)?(async\\s+)?(function\\s+${name}\\b|const\\s+${name}\\b)`);
  const start = lines.findIndex((l) => decl.test(l));
  if (start === -1) return null;
  // A declaration that does not open a body or an argument list ends on its own line.
  if (!/[{(=,]\s*$/.test(lines[start])) return lines[start];
  let end = start + 1;
  // `}> {` closes a return type and opens the body, so a closing line must not reopen one.
  while (end < lines.length && !/^[})][^{]*$/.test(lines[end])) end++;
  return lines.slice(start, end + 1).join('\n');
}

/** `export const publicProcedure = t.procedure .use(…)…;` — the base chain every entry runs. */
function statement(content: string, name: string): string | null {
  const re = new RegExp(`^export const ${name} = [\\s\\S]*?;$`, 'm');
  return re.exec(content)?.[0] ?? null;
}

/** Router file for a tRPC key, read from the router registration. */
function routerFileFor(key: string): string | null {
  const loaders = src('server/routers/loaders.ts');
  const m = new RegExp(`\\b${key}:\\s*\\(\\)\\s*=>\\s*import\\(['"]([^'"]+)['"]\\)`).exec(loaders);
  if (!m) return null;
  return `${m[1].replace(/^~\//, '').replace(/^\.\//, 'server/routers/')}.ts`;
}

type Unit =
  | { file: string; name: string; kind: 'decl' | 'statement' }
  /** From the line starting with `from` up to (not including) the line starting with `to`. */
  | { file: string; name: string; kind: 'slice'; from: string; to: string };
/** Paths are relative to the repo root. */
const decl = (file: string, name: string): Unit => ({ file, name, kind: 'decl' });
const readRepo = (file: string) => readFileSync(join(ROOT, file), 'utf8');

function slice(content: string, from: string, to: string): string | null {
  const lines = content.split('\n');
  const start = lines.findIndex((l) => l.startsWith(from));
  if (start === -1) return null;
  const end = lines.findIndex((l, i) => i > start && l.startsWith(to));
  return end === -1 ? null : lines.slice(start, end).join('\n');
}

function unitText(u: Unit): string | null {
  const content = readRepo(u.file);
  if (u.kind === 'statement') return statement(content, u.name);
  if (u.kind === 'slice') return slice(content, u.from, u.to);
  return declaration(content, u.name);
}

/**
 * What the hash pins, per entry: the procedure's router block, then BASE, then the entry's units.
 * The viewer-read scan runs over the router block and the entry's units, NOT over BASE (whose code
 * reads the caller on purpose — to refuse, rate-limit, or decide cacheability).
 *
 * BASE is the code every entry relies on to make a signed-in answer safe to share: the base
 * procedure chain's composition, `edgeCacheIt` and the cache-key helpers it calls, and the response
 * header logic (`buildTrpcCacheHeaders`, and `responseMeta`, which strips `Set-Cookie` and the
 * per-caller headers from a response the edge keeps). Changing any of it re-opens every entry.
 *
 * NOT pinned, so a change there does not trip this test:
 *  - the BODIES of the base chain's middlewares (`recordProcedureDuration`, `isAcceptableOrigin`,
 *    `enforceClientVersion`, `applyDomainFeature`, `enforceTokenScope`, `callerRateLimit`) — only
 *    the chain's composition is; they read the caller to refuse or rate-limit, never to change a
 *    successful body;
 *  - `createContext` (it seeds `ctx.cache`, which `edgeCacheIt` overwrites for these);
 *  - generic infrastructure below the pinned callees: the Redis / Prisma / sysRedis clients,
 *    `withSysReadDeadline`, logging;
 *  - the CDN's own configuration (cache key, bypass rules);
 *  - the Go service's port of `system.getLiveNow` (`apps/feed-go`), which a signed-in browser
 *    reaches instead when that procedure's Go-transport flag is on (a different URL from the
 *    signed-out one, so it shares no entry with it).
 *
 * Review notes (what was checked, so the next reviewer knows what a re-pin claims):
 *  - none of these resolvers reads `ctx` except `ctx.cache` (to opt OUT of caching on a
 *    fail-open read); none passes `ctx` or anything from it to a service;
 *  - every service called takes no argument, or only the input/the host-derived `domain`, and
 *    the pinned callees below them read only global state (Redis keys, DB rows, KV keys);
 *  - the base chain reads the caller only to time, refuse, rate-limit or zero the TTL — a
 *    refusal is an error response, which is never edge-cached — and `applyDomainFeature`
 *    rewrites browsing-level input fields, which none of these read;
 *  - `changelog.getLatest` and `bug.getLatest` read the Host header (`getRequestDomainColor`),
 *    which is part of the edge cache key;
 *  - `cosmetic.getSticker` reads the shared cosmetic cache by the input ids only; the cache's
 *    `createCachedObject` machinery is generic infrastructure and not pinned. The client sorts and
 *    dedupes the ids (`stickerCosmeticChunks`) so one set is one URL; the server takes any order;
 *  - `buzz.getRewardsBonus` is the site-wide part of `buzz.getUserMultipliers` (which stays
 *    per-user): the active event from a per-process list of enabled events, nothing else.
 *  - `tag.getCategories` is the category listing `tag.getAll` serves `useCategoryTags`, without
 *    the viewer's hidden tags (the client drops those, and any tag whose `Parent` is hidden, from
 *    `parentIds`) and with `includeAdminTags` never set, so no `adminOnly` tag is in it. With no
 *    `query`, `getTags` fixes `nsfwLevel` to PG for every caller. The query-cache machinery behind
 *    `getTagsListingCache` (`queryCache`) is generic infrastructure and not pinned.
 */
const BASE: Unit[] = [
  { file: 'src/server/trpc.ts', name: 'publicProcedure', kind: 'statement' },
  decl('src/server/middleware.trpc.ts', 'edgeCacheIt'),
  decl('src/server/middleware.trpc.ts', 'recordTaggedUrl'),
  decl('src/server/middleware.trpc.ts', 'isCanonicalTrpcGetUrl'),
  {
    file: 'src/server/middleware.trpc.ts',
    name: 'encodeTrpcQuery',
    kind: 'slice',
    from: 'const encodeTrpcQuery = ',
    to: '/**',
  },
  decl('src/server/trpc/edge-cache-headers.ts', 'willEdgeCache'),
  decl('src/server/trpc/edge-cache-headers.ts', 'buildTrpcCacheHeaders'),
  {
    file: 'src/pages/api/trpc/[trpc].ts',
    name: 'responseMeta',
    kind: 'slice',
    from: '  responseMeta: (',
    to: '  onError: ',
  },
];
const MEMO = 'src/server/utils/ttl-memoize.ts';
const SYSTEM_CACHE = 'src/server/services/system-cache.ts';
const BLOCKLIST = 'src/server/services/blocklist.service.ts';
const TAG_SERVICE = 'src/server/services/tag.service.ts';
const REVIEWED: Record<string, { units: Unit[]; hash: string }> = {
  'buzz.getRewardsBonus': {
    units: [
      decl('src/server/services/buzz-payout.ts', 'getRewardsBonus'),
      decl('src/server/services/buzz-payout.ts', 'rewardsBonusOf'),
      decl('src/server/services/rewards-bonus-event.service.ts', 'getActiveRewardsBonusEvent'),
      decl('src/server/services/rewards-bonus-event.service.ts', 'getEnabledEvents'),
    ],
    hash: 'e8079372cee2562f',
  },
  'changelog.getLatest': {
    units: [
      decl('src/server/middleware.trpc.ts', 'applyRequestDomainColor'),
      decl('src/server/utils/server-domain.ts', 'getRequestDomainColor'),
      decl('src/server/services/changelog.service.ts', 'getLatestChangelog'),
      decl('src/server/services/changelog.service.ts', 'getLatestChangelogMemo'),
      decl(MEMO, 'createKeyedTtlMemo'),
    ],
    hash: '16f3ce3432a10fda',
  },
  'bug.getLatest': {
    units: [
      decl('src/server/middleware.trpc.ts', 'applyRequestDomainColor'),
      decl('src/server/utils/server-domain.ts', 'getRequestDomainColor'),
      decl('src/server/services/bug.service.ts', 'getLatestBugUpdate'),
      decl('src/server/services/bug.service.ts', 'getLatestBugUpdateMemo'),
      decl(MEMO, 'createKeyedTtlMemo'),
    ],
    hash: '97a02dd0ff519e4a',
  },
  'cosmetic.getSticker': {
    units: [
      decl('src/server/services/cosmetic.service.ts', 'getStickerCosmetics'),
      decl('src/shared/utils/sticker-anchor.ts', 'parseStickerAnchor'),
      decl('src/shared/utils/sticker-anchor.ts', 'parseStickerContentScale'),
      decl('src/server/redis/caches.ts', 'cosmeticCache'),
    ],
    hash: '63ed7a52433f3a94',
  },
  'generation.getStatus': {
    units: [
      decl('src/server/services/generation/generation.service.ts', 'getGenerationStatusState'),
      decl('src/server/services/generation/generation.service.ts', 'generationStatusRead'),
      decl('src/server/services/generation/last-known-good.ts', 'lastKnownGood'),
    ],
    hash: '10fade3527f4e037',
  },
  'system.getBenignPhrases': {
    units: [
      decl(BLOCKLIST, 'getClientBenignLists'),
      decl(BLOCKLIST, 'getBlocklistData'),
      decl(BLOCKLIST, 'getBlocklistDTO'),
      decl(BLOCKLIST, 'readBlocklistWithSource'),
      decl(BLOCKLIST, 'readBlocklistRow'),
      decl(BLOCKLIST, 'readBlocklistCacheUnavailable'),
      decl(BLOCKLIST, 'remember'),
      decl(BLOCKLIST, 'setCache'),
      decl(BLOCKLIST, 'getBlocklistKey'),
    ],
    hash: '74d9fa3fcd753671',
  },
  'system.getLiveNow': {
    units: [
      decl(SYSTEM_CACHE, 'getLiveNow'),
      decl(SYSTEM_CACHE, 'getLiveNowMemo'),
      decl(MEMO, 'createTtlMemo'),
    ],
    hash: '657704d05a7cc257',
  },
  'system.getSiteStatus': {
    units: [
      decl('src/server/services/site-status.service.ts', 'getSiteStatus'),
      decl('src/server/services/site-status.service.ts', 'readState'),
      decl('src/shared/utils/site-status.ts', 'currentDot'),
    ],
    hash: 'd33c88ed5c6d8f54',
  },
  'system.getUserMenuDefaultPins': {
    units: [
      decl('src/shared/constants/user-menu.constants.ts', 'parseUserMenuDefaultPins'),
      decl('src/server/db/db-helpers.ts', 'dbKV'),
      decl('packages/civitai-db/src/kv-helpers.ts', 'makeDbKV'),
    ],
    hash: 'c9aad7c9a6f501d6',
  },
  'tag.getCategories': {
    units: [
      decl(TAG_SERVICE, 'getCategoryTagsForTarget'),
      decl(TAG_SERVICE, 'getTags'),
      decl(TAG_SERVICE, 'getTagsListingCache'),
      decl(SYSTEM_CACHE, 'getReplacedTagIds'),
      decl(SYSTEM_CACHE, 'getTagRules'),
      decl(SYSTEM_CACHE, 'getSystemTags'),
      decl(SYSTEM_CACHE, 'getSystemTagsMemo'),
      decl(MEMO, 'createTtlMemo'),
    ],
    hash: 'ff424c323b795e69',
  },
  'tag.getFeedTagBar': {
    units: [
      decl(SYSTEM_CACHE, 'getFeedTagBarTags'),
      decl(SYSTEM_CACHE, 'getFeedTagBarTagsMemo'),
      decl(MEMO, 'createTtlMemo'),
    ],
    hash: '77d23a22932bf4e6',
  },
  'tag.getHomeExcluded': {
    units: [
      decl('src/server/controllers/tag.controller.ts', 'getHomeExcludedTagsHandler'),
      decl(SYSTEM_CACHE, 'getHomeExcludedTags'),
      decl(SYSTEM_CACHE, 'getHomeExcludedTagsMemo'),
      decl(MEMO, 'createTtlMemo'),
    ],
    hash: '4b3c7041d59c4961',
  },
  'technique.getAll': {
    units: [decl('src/server/services/technique.service.ts', 'getAllTechniques')],
    hash: '186395e9fad18928',
  },
  'tool.getAll': {
    units: [decl('src/server/services/tool.service.ts', 'getAllTools')],
    hash: 'b9676fdab7d2ffd0',
  },
};

/** The router block plus every reviewed unit, in order. Throws if any unit cannot be found. */
function reviewedCode(path: string, units: Unit[]): { block: string; texts: string[] } {
  const [key, name] = path.split('.');
  const file = routerFileFor(key);
  if (!file) throw new Error(`${path}: no router registered under "${key}" in loaders.ts`);
  const block = procedureBlock(src(file), name);
  if (!block) throw new Error(`${path}: no "${name}:" block in ${file}`);
  const texts = [...BASE, ...units].map((u) => {
    const text = unitText(u);
    if (!text) throw new Error(`${path}: ${u.name} not found in ${u.file}`);
    return text;
  });
  return { block, texts };
}

const normalise = (s: string) => s.replace(/\s+/g, ' ').trim();
const hashOf = (parts: string[]) =>
  createHash('sha256').update(parts.map(normalise).join('\n---\n')).digest('hex').slice(0, 16);

/** Comments out, naively (no string awareness) — only used for the scan below. */
const withoutComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

/**
 * Ways a procedure can read WHO is asking. Not exhaustive by construction — the hash pin is the
 * primary guard — but anything on this list fails the test even after a re-pin.
 */
const VIEWER_READS: RegExp[] = [
  /\bctx\s*\??\.\s*(?!cache\b|req\b)[A-Za-z_]\w*/, // ctx.user / session / features / ip / apiKeyId …
  /\b(?:ctx|req)\s*\??\.\s*req\s*\??\.\s*(?!headers\s*\??\.\s*host\b)\w+/, // ctx.req.<anything but headers.host>
  /\breq\s*\??\.\s*(?:cookies|query|body)\b/,
  /\bheaders\s*\??\.\s*(?!host\b)\w+/,
  /\(\s*ctx\s*[,)]|,\s*ctx\s*\)|\.\.\.\s*ctx\b/, // ctx handed to a call whole, or spread
  /\b(?:event(?:Viewer|User)Of|credentialViewer|credentialViews|actsAsModerator|ownerOrModeratorViewer|getServerAuthSession|getAllHiddenForUser|resolveRequestBrowsingLevels|getFeatureFlags)\(/,
  /\b(?:isModerator|browsingLevel|userId|session|cookies)\b/,
];
const viewerReads = (text: string) =>
  VIEWER_READS.filter((re) => re.test(withoutComments(text))).map(String);

/** The procedure's own block, with `.use(name)` middleware resolved from its router file. */
function blockWithLocalMiddleware(path: string): string {
  const [key, name] = path.split('.');
  const file = routerFileFor(key)!;
  const content = src(file);
  const block = procedureBlock(content, name)!;
  const used = [...block.matchAll(/\.use\(\s*(\w+)\s*\)/g)].map((m) => declaration(content, m[1]));
  return [block, ...used.filter(Boolean)].join('\n');
}

describe('instrument controls', () => {
  it('the extractors find what they are pointed at, and nothing when the name is absent', () => {
    expect(procedureBlock(src('server/routers/system.router.ts'), 'getLiveNow')).toContain(
      'getLiveNow()'
    );
    expect(procedureBlock(src('server/routers/system.router.ts'), 'noSuchProcedure')).toBeNull();
    const memo = declaration(src('server/services/system-cache.ts'), 'getLiveNowMemo')!;
    expect(memo).toContain('REDIS_KEYS.LIVE_NOW');
    expect(memo.trim().endsWith(');')).toBe(true); // ran to its close, not one line
    expect(declaration(src('server/services/system-cache.ts'), 'noSuchFn')).toBeNull();
    // A multi-line return type (`Promise<{ … }> {`) must not end the declaration early.
    const status = declaration(
      src('server/services/generation/generation.service.ts'),
      'getGenerationStatusState'
    )!;
    expect(status).toContain('return { status: status as GenerationStatus, known: read.known };');
    expect(statement(src('server/trpc.ts'), 'publicProcedure')).toContain('.use(callerRateLimit)');
    expect(routerFileFor('changelog')).toBe('server/routers/changelog.router.ts');
    // The slices and the shared memo helper run to their real ends.
    const meta = unitText(BASE.find((u) => u.name === 'responseMeta')!)!;
    expect(meta).toContain("removeHeader('Set-Cookie')");
    expect(meta).toContain('rateLimitHeaders');
    expect(unitText(BASE.find((u) => u.name === 'encodeTrpcQuery')!)).toContain(
      'superjson.serialize(input)'
    );
    expect(unitText(decl('src/server/middleware.trpc.ts', 'edgeCacheIt'))).toContain(
      'ctx.cache.edgeTTL = reqTTL;'
    );
    expect(
      unitText(decl('src/server/utils/ttl-memoize.ts', 'createTtlMemo'))!.split('\n').length
    ).toBeGreaterThan(10);
  });

  // POSITIVE controls: procedures that DO answer differently by viewer must be caught by the
  // scan, or a clean scan of the allowlist means nothing.
  it.each([
    ['cosmetic.getEventDecorationsForSearch', 'event testers see preview hats'],
    ['user.getCreator', 'moderators skip the edge'],
  ])('the scan flags %s (%s)', (path) => {
    expect(viewerReads(blockWithLocalMiddleware(path)).length).toBeGreaterThan(0);
  });

  it('the scan flags each spelling on a synthetic fixture, and passes ctx.cache / host', () => {
    for (const bad of [
      'x(ctx.user.id)',
      'x(ctx?.features)',
      'f(ctx)',
      'f(a, ctx)',
      'g({ ...ctx })',
      'ctx.req.cookies',
      'req.headers.cookie',
      'eventViewerOf(ctx)',
      'if (isModerator) {}',
    ])
      expect(viewerReads(bad), bad).not.toEqual([]);
    expect(viewerReads('ctx.cache.skip = true; getRequestDomainColor(ctx.req)')).toEqual([]);
    expect(viewerReads('.query(async ({ input, ctx }) => { const { next, ctx } = o; })')).toEqual(
      []
    );
    expect(viewerReads('req?.headers?.host?.toLowerCase()')).toEqual([]);
  });
});

describe('SHARED_EDGE_CACHE_PROCEDURES', () => {
  it('is exactly the reviewed set', () => {
    expect([...SHARED_EDGE_CACHE_PROCEDURES].sort()).toEqual(Object.keys(REVIEWED).sort());
  });

  it.each([...SHARED_EDGE_CACHE_PROCEDURES])(
    '%s is edge-cacheable, public, and reads no viewer',
    (path) => {
      expect(CACHEABLE_PROCEDURES.has(path)).toBe(true);
      const block = blockWithLocalMiddleware(path);
      expect(block).toMatch(/^ {2}\w+: publicProcedure\b/);
      expect(block).toContain('edgeCacheIt(');
      const { texts } = reviewedCode(path, REVIEWED[path].units);
      // The base chain is pinned, not scanned: it reads the caller to refuse or rate-limit.
      for (const text of [block, ...texts.slice(BASE.length)])
        expect(viewerReads(text), `${path}:\n${text}`).toEqual([]);
    }
  );

  it.each(Object.keys(REVIEWED))('%s: reviewed code is unchanged since review', (path) => {
    const { block, texts } = reviewedCode(path, REVIEWED[path].units);
    const actual = hashOf([block, ...texts]);
    expect(
      actual,
      `${path}'s code changed since it was reviewed as viewer-independent. Re-read the router ` +
        `block, middleware and services listed in REVIEWED for any read of the caller; only ` +
        `then set its hash to ${actual}, or remove it from SHARED_EDGE_CACHE_PROCEDURES.`
    ).toBe(REVIEWED[path].hash);
  });
});
