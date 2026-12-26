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

// ─── 1. behaviour ────────────────────────────────────────────────────────────

// The rule, as a pure function of its inputs.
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

// ─── 2. reviewed code ────────────────────────────────────────────────────────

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

type Unit = { file: string; name: string; kind: 'decl' | 'statement' };
const decl = (file: string, name: string): Unit => ({ file, name, kind: 'decl' });

/**
 * Every entry, the code it runs that was reviewed for viewer dependence, and the hash of that
 * code. The procedure's own router block is always included; it is listed first.
 *
 * Review notes (what was checked, so the next reviewer knows what a re-pin claims):
 *  - none of these resolvers reads `ctx` except `ctx.cache` (to opt OUT of caching on a
 *    fail-open read); none passes `ctx` or anything from it to a service;
 *  - every service called takes no argument, or only the input/the host-derived `domain`;
 *  - the base chain (`publicProcedure`) reads the caller only to time, refuse, rate-limit or
 *    zero the TTL — a refusal is an error response, which is never edge-cached — and
 *    `applyDomainFeature` rewrites browsing-level input fields, which none of these read;
 *  - `changelog.getLatest` reads the Host header (`getRequestDomainColor`), which is part of
 *    the edge cache key.
 */
const BASE: Unit[] = [{ file: 'server/trpc.ts', name: 'publicProcedure', kind: 'statement' }];
const REVIEWED: Record<string, { units: Unit[]; hash: string }> = {
  'changelog.getLatest': {
    units: [
      decl('server/middleware.trpc.ts', 'applyRequestDomainColor'),
      decl('server/utils/server-domain.ts', 'getRequestDomainColor'),
      decl('server/services/changelog.service.ts', 'getLatestChangelog'),
      decl('server/services/changelog.service.ts', 'getLatestChangelogMemo'),
    ],
    hash: '434c2776abe34b0a',
  },
  'generation.getStatus': {
    units: [decl('server/services/generation/generation.service.ts', 'getGenerationStatusState')],
    hash: 'b39862b5368493cd',
  },
  'system.getBenignPhrases': {
    units: [decl('server/services/blocklist.service.ts', 'getClientBenignLists')],
    hash: '0f7fa0868d985bcf',
  },
  'system.getLiveNow': {
    units: [
      decl('server/services/system-cache.ts', 'getLiveNow'),
      decl('server/services/system-cache.ts', 'getLiveNowMemo'),
    ],
    hash: 'b855fa6c20f6442f',
  },
  'system.getUserMenuDefaultPins': {
    units: [decl('shared/constants/user-menu.constants.ts', 'parseUserMenuDefaultPins')],
    hash: '65caf6cc87cbd329',
  },
  'tag.getFeedTagBar': {
    units: [
      decl('server/services/system-cache.ts', 'getFeedTagBarTags'),
      decl('server/services/system-cache.ts', 'getFeedTagBarTagsMemo'),
    ],
    hash: 'ce44688ad2fd08cf',
  },
  'tag.getHomeExcluded': {
    units: [
      decl('server/controllers/tag.controller.ts', 'getHomeExcludedTagsHandler'),
      decl('server/services/system-cache.ts', 'getHomeExcludedTags'),
      decl('server/services/system-cache.ts', 'getHomeExcludedTagsMemo'),
    ],
    hash: '7899ccf4b0ab1652',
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
    const content = src(u.file);
    const text = u.kind === 'statement' ? statement(content, u.name) : declaration(content, u.name);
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
