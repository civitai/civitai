/**
 * Every route a service entity advertises is a real route of this repo, so the advertisement cannot
 * drift from the code it describes: a route renamed, moved or removed fails here instead of being
 * published to the registry.
 *
 * A service's routes are its `endpoint`, every absolute URL among its `parameters`, and every path
 * its text names: each token of its description or of a parameter's text that starts with `/`, read
 * under the endpoint (`/` is the endpoint itself). Each must resolve to a route file: a Next.js
 * route under `src/pages` for the site's services, a SvelteKit `+server.ts` under
 * `apps/auth/src/routes` for the hub's. The endpoint itself may instead be a directory of routes,
 * the base its paths are under. The site's document store is one catch-all file, so a storage path
 * must also be a path of `matchStorageRoute`. The routes found are pinned per service (a ledger), so
 * a path the extraction misses, or a service added or removed, fails as well.
 *
 * Every `METHOD /path` a text names must be a method its route answers: for a storage path,
 * `matchStorageRoute`'s; for any other route, the methods its file's source accepts (its
 * `req.method` guard, `MixedAuthEndpoint`'s methods, or a SvelteKit endpoint's exported handlers).
 * Those pairs are pinned per service too.
 *
 * App search and app data are the one exception: their endpoints are separate services
 * (`apps/app-index-go`, `apps/app-data-go`), at a URL this repo does not route; the test pins that
 * they are the only services outside the two routers.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { blockTokenExchangeEndpoint, buildEntities } from '~/server/registry-adapter/entities';
import type { Entity } from '~/server/registry-adapter/protocol';
import { matchStorageRoute } from '~/server/services/apps/doc-store-api';

const SERVICE = 'urn:schema:apps.civitai.com:service@v1';
const SITE = 'https://site.example';
const HUB = 'https://hub.example';
const REPO = path.resolve(__dirname, '../../../..');

const ROUTE_EXT = ['ts', 'tsx'];
const isDir = (p: string) => fs.existsSync(p) && fs.statSync(p).isDirectory();
const isTemplate = (seg: string) => /^\{[^{}]+\}$/.test(seg);
const DYNAMIC = /^\[[^.[\]][^[\]]*\](\.tsx?)?$/;
const CATCH_ALL = /^\[\.\.\.[^[\]]+\]\.tsx?$/;
const OPTIONAL_CATCH_ALL = /^\[\[\.\.\.[^[\]]+\]\]\.tsx?$/;

/**
 * The Next.js route file `segs` resolves to under `dir`, as Next matches it: a literal segment by
 * its own file or directory first, then a dynamic `[x]`, then a catch-all. A `{param}` segment
 * matches only a dynamic one.
 */
function nextRoute(dir: string, segs: string[]): string | null {
  if (!isDir(dir)) return null;
  const entries = fs.readdirSync(dir);
  if (segs.length === 0) {
    for (const ext of ROUTE_EXT)
      if (entries.includes(`index.${ext}`)) return path.join(dir, `index.${ext}`);
    const optional = entries.find((e) => OPTIONAL_CATCH_ALL.test(e));
    return optional ? path.join(dir, optional) : null;
  }
  const [seg, ...rest] = segs;
  if (!isTemplate(seg)) {
    if (rest.length === 0) {
      for (const ext of ROUTE_EXT) {
        if (entries.includes(`${seg}.${ext}`)) return path.join(dir, `${seg}.${ext}`);
      }
    }
    if (entries.includes(seg)) {
      const found = nextRoute(path.join(dir, seg), rest);
      if (found) return found;
    }
  }
  for (const e of entries.filter((x) => DYNAMIC.test(x))) {
    const full = path.join(dir, e);
    if (isDir(full)) {
      const found = nextRoute(full, rest);
      if (found) return found;
    } else if (rest.length === 0) return full;
  }
  const catchAll = entries.find((e) => CATCH_ALL.test(e) || OPTIONAL_CATCH_ALL.test(e));
  return catchAll ? path.join(dir, catchAll) : null;
}

/** The SvelteKit endpoint `segs` resolves to under `dir`: its `+server.ts`. */
function svelteKitRoute(dir: string, segs: string[]): string | null {
  if (!isDir(dir)) return null;
  if (segs.length === 0) {
    const server = path.join(dir, '+server.ts');
    return fs.existsSync(server) ? server : null;
  }
  const [seg, ...rest] = segs;
  const entries = fs.readdirSync(dir);
  if (!isTemplate(seg) && entries.includes(seg)) {
    const found = svelteKitRoute(path.join(dir, seg), rest);
    if (found) return found;
  }
  for (const e of entries.filter((x) => /^\[[^[\]]+\]$/.test(x))) {
    const found = svelteKitRoute(path.join(dir, e), rest);
    if (found) return found;
  }
  return null;
}

const ROUTERS: Record<
  string,
  { root: string; route: (dir: string, segs: string[]) => string | null }
> = {
  [SITE]: { root: path.join(REPO, 'src/pages'), route: nextRoute },
  [HUB]: { root: path.join(REPO, 'apps/auth/src/routes'), route: svelteKitRoute },
};

const segmentsOf = (pathname: string) => pathname.split('/').filter((s) => s !== '');

/** Every `/`-leading token of `text`, without trailing sentence punctuation. */
const pathTokens = (text: string) =>
  [...text.matchAll(/(?:^|\s)(\/[^\s,;)]*)/g)].map((m) => m[1].replace(/[.:]+$/, ''));

type Body = { endpoint: string; description?: string; parameters?: Record<string, string> };

/** A service's routes, as URL paths, `endpoint` first ({@link pathTokens} under it after). */
function routesOf(e: Entity): { endpoint: string; paths: string[] } {
  const body = e.body as Body;
  const endpoint = new URL(body.endpoint).pathname.replace(/\/+$/, '');
  const texts = [body.description ?? '', ...Object.values(body.parameters ?? {})];
  const paths = new Set<string>();
  for (const value of Object.values(body.parameters ?? {})) {
    if (/^https?:\/\//.test(value)) paths.add(decodeURI(new URL(value).pathname));
  }
  for (const text of texts) {
    for (const token of pathTokens(text))
      paths.add(token === '/' ? endpoint : `${endpoint}${token}`);
  }
  return { endpoint, paths: [...paths] };
}

/*
 * The site's document store is one optional catch-all route file
 * (`src/pages/api/v1/blocks/storage/[[...path]].ts`), so resolving a file proves nothing about a
 * storage path: the paths, and the method each answers, are `matchStorageRoute`'s. A `{param}`
 * segment is filled with a sample value before it is asked.
 */
const STORAGE_FILE = path.join(REPO, 'src/pages/api/v1/blocks/storage/[[...path]].ts');
const STORAGE_PREFIX = ['api', 'v1', 'blocks', 'storage'];
const SAMPLE: Record<string, string> = { collection: 'c', key: 'k', parent: 'p' };
const storageSegs = (segs: string[]) =>
  segs.slice(STORAGE_PREFIX.length).map((s) => {
    if (!isTemplate(s)) return s;
    const sample = SAMPLE[s.slice(1, -1)];
    if (sample === undefined) throw new Error(`no sample value for storage path segment ${s}`);
    return sample;
  });

/** The route file of `p`, or null; a storage path only when the store has that path. */
function resolve(origin: string, p: string): string | null {
  const { root, route } = ROUTERS[origin];
  const segs = segmentsOf(p);
  const file = route(root, segs);
  if (file === STORAGE_FILE && matchStorageRoute('GET', storageSegs(segs)) === null) return null;
  return file;
}

const HTTP_METHOD = '(?:GET|POST|PUT|PATCH|DELETE)';
const ADVERTISED_ROUTE = new RegExp(
  `\\b(${HTTP_METHOD}(?:(?:, | and )${HTTP_METHOD})*) (\\/[^\\s,;)]*)((?: (?:and|or) \\/[^\\s,;)]*)*)`,
  'g'
);

/**
 * Every `METHOD /path` a service's text names, as `METHOD /url/path` under its endpoint: `GET, PUT
 * and DELETE /a and /b` is all six pairs.
 */
function methodsOf(e: Entity): string[] {
  const body = e.body as Body;
  const endpoint = new URL(body.endpoint).pathname.replace(/\/+$/, '');
  const pairs = new Set<string>();
  for (const text of [body.description ?? '', ...Object.values(body.parameters ?? {})]) {
    for (const m of text.matchAll(ADVERTISED_ROUTE)) {
      const methods = m[1].split(/, | and /);
      const tokens = [m[2], ...[...m[3].matchAll(/\/[^\s,;)]*/g)].map((x) => x[0])];
      for (const token of tokens) {
        const p = token.replace(/[.:]+$/, '');
        for (const method of methods) pairs.add(`${method} ${p === '/' ? endpoint : endpoint + p}`);
      }
    }
  }
  return [...pairs];
}

/**
 * The methods a route file answers, read from its source: a Next.js handler's
 * `req.method !== 'X'` guards, a `MixedAuthEndpoint` handler's methods (`GET` when it passes none,
 * as `endpoint-helpers.ts` defaults them), or a SvelteKit endpoint's exported method handlers.
 * Throws on a file of any other shape, so a route whose methods this cannot read is not passed.
 */
function fileMethods(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8');
  if (file.endsWith('+server.ts')) {
    return [
      ...src.matchAll(
        new RegExp(`^export (?:const|(?:async )?function) (${HTTP_METHOD})\\b`, 'gm')
      ),
    ].map((m) => m[1]);
  }
  const guarded = [...src.matchAll(new RegExp(`req\\.method !== '(${HTTP_METHOD})'`, 'g'))];
  if (guarded.length > 0) return [...new Set(guarded.map((m) => m[1]))];
  if (/^export default MixedAuthEndpoint\(/m.test(src)) {
    const explicit = src.match(/\}\s*,\s*\[([^\]]*)\]\s*\);\s*$/);
    return explicit ? [...explicit[1].matchAll(/'([A-Z]+)'/g)].map((m) => m[1]) : ['GET'];
  }
  throw new Error(`cannot read the methods of ${path.relative(REPO, file)}`);
}

/** Whether the route `p` answers `method` (`resolve` found its file). */
function accepts(origin: string, method: string, p: string): boolean {
  const file = resolve(origin, p);
  if (file === null) return false;
  if (file === STORAGE_FILE) {
    const m = matchStorageRoute(method, storageSegs(segmentsOf(p)));
    return m !== null && 'route' in m;
  }
  return fileMethods(file).includes(method);
}

const SETS = buildEntities([], {
  baseUrl: SITE,
  appSearchUrl: 'https://search.example/search',
  appDataUrl: 'https://data.example/data/v1',
  blockTokenExchangeUrl: blockTokenExchangeEndpoint(HUB),
});
const SERVICES = SETS.get(SERVICE) ?? [];
const ROUTED = SERVICES.filter((e) => new URL((e.body as Body).endpoint).origin in ROUTERS);

describe('every advertised route resolves to a route of this repo', () => {
  it('🔴 the routed services, and only app search and app data outside them', () => {
    expect(ROUTED.map((e) => e.urn)).toEqual([
      'urn:apps.civitai.com:runtime/iframe@1',
      'urn:apps.civitai.com:service/app-catalog@1',
      'urn:apps.civitai.com:service/app-storage@1',
      'urn:apps.civitai.com:service/app-workflows@1',
      'urn:apps.civitai.com:service/app-submit@1',
      'urn:apps.civitai.com:service/block-token-exchange@1',
    ]);
    expect(SERVICES.filter((e) => !ROUTED.includes(e)).map((e) => e.urn)).toEqual([
      'urn:apps.civitai.com:service/app-search@1',
      'urn:apps.civitai.com:service/app-data@1',
    ]);
  });

  // The ledger: what the extraction finds in each body. A path added to or dropped from a body
  // changes this as well as being resolved below.
  it('🔴 the routes each service names', () => {
    expect(Object.fromEntries(ROUTED.map((e) => [e.urn, routesOf(e)]))).toEqual({
      'urn:apps.civitai.com:runtime/iframe@1': {
        endpoint: '/apps',
        paths: ['/apps/run/{slug}', '/apps/submit'],
      },
      'urn:apps.civitai.com:service/app-catalog@1': {
        endpoint: '/api/v1/apps',
        paths: ['/api/v1/apps', '/api/v1/apps/{slug}'],
      },
      'urn:apps.civitai.com:service/app-storage@1': {
        endpoint: '/api/v1/blocks/storage',
        paths: [
          '/api/v1/blocks/storage',
          '/api/v1/blocks/storage/{collection}',
          '/api/v1/blocks/storage/_get/{collection}',
          '/api/v1/blocks/storage/{collection}/{key}',
          '/api/v1/blocks/storage/{collection}/@me',
          '/api/v1/blocks/storage/{collection}/@me/{parent}',
        ],
      },
      'urn:apps.civitai.com:service/app-workflows@1': {
        endpoint: '/api/v1/blocks/workflows',
        paths: [
          '/api/v1/blocks/workflows/estimate',
          '/api/v1/blocks/workflows/submit',
          '/api/v1/blocks/workflows/poll',
          '/api/v1/blocks/workflows/cancel',
          '/api/v1/blocks/workflows/query',
        ],
      },
      'urn:apps.civitai.com:service/app-submit@1': {
        endpoint: '/api/v1/blocks',
        paths: ['/api/v1/blocks/submit-version', '/api/v1/blocks/submissions'],
      },
      'urn:apps.civitai.com:service/block-token-exchange@1': {
        endpoint: '/api/auth/oauth/token',
        paths: ['/api/auth/oauth/token'],
      },
    });
  });

  it.each(ROUTED.map((e) => [e.urn, e] as const))('🔴 %s', (_urn, e) => {
    const origin = new URL((e.body as Body).endpoint).origin;
    const { root, route } = ROUTERS[origin];
    const { endpoint, paths } = routesOf(e);
    // The endpoint: a route, or the directory its paths are under.
    const endpointSegs = segmentsOf(endpoint);
    expect(
      route(root, endpointSegs) !== null || isDir(path.join(root, ...endpointSegs)),
      `endpoint ${endpoint} is neither a route nor a directory of routes under ${root}`
    ).toBe(true);
    const unresolved = paths.filter((p) => resolve(origin, p) === null);
    expect(unresolved, `advertised routes with no route under ${root}`).toEqual([]);
  });

  // The method ledger: every `METHOD /path` each body names. The runtime record names no method.
  it('🔴 the methods each service names', () => {
    expect(Object.fromEntries(ROUTED.map((e) => [e.urn, methodsOf(e)]))).toEqual({
      'urn:apps.civitai.com:runtime/iframe@1': [],
      'urn:apps.civitai.com:service/app-catalog@1': ['GET /api/v1/apps', 'GET /api/v1/apps/{slug}'],
      'urn:apps.civitai.com:service/app-storage@1': [
        'GET /api/v1/blocks/storage',
        'GET /api/v1/blocks/storage/{collection}',
        'POST /api/v1/blocks/storage/{collection}',
        'POST /api/v1/blocks/storage/_get/{collection}',
        'GET /api/v1/blocks/storage/{collection}/{key}',
        'PUT /api/v1/blocks/storage/{collection}/{key}',
        'DELETE /api/v1/blocks/storage/{collection}/{key}',
        'GET /api/v1/blocks/storage/{collection}/@me',
        'PUT /api/v1/blocks/storage/{collection}/@me',
        'DELETE /api/v1/blocks/storage/{collection}/@me',
        'GET /api/v1/blocks/storage/{collection}/@me/{parent}',
        'PUT /api/v1/blocks/storage/{collection}/@me/{parent}',
        'DELETE /api/v1/blocks/storage/{collection}/@me/{parent}',
      ],
      'urn:apps.civitai.com:service/app-workflows@1': [
        'POST /api/v1/blocks/workflows/estimate',
        'POST /api/v1/blocks/workflows/submit',
        'POST /api/v1/blocks/workflows/poll',
        'POST /api/v1/blocks/workflows/cancel',
        'POST /api/v1/blocks/workflows/query',
      ],
      'urn:apps.civitai.com:service/app-submit@1': [
        'POST /api/v1/blocks/submit-version',
        'GET /api/v1/blocks/submissions',
      ],
      'urn:apps.civitai.com:service/block-token-exchange@1': ['POST /api/auth/oauth/token'],
    });
  });

  it.each(ROUTED.map((e) => [e.urn, e] as const))(
    '🔴 %s answers the methods it names',
    (_urn, e) => {
      const origin = new URL((e.body as Body).endpoint).origin;
      const refused = methodsOf(e).filter((pair) => {
        const [method, p] = pair.split(' ');
        return !accepts(origin, method, p);
      });
      expect(refused, 'advertised METHOD /path pairs the route does not answer').toEqual([]);
    }
  );

  it('the method readers find real methods and refuse made-up ones', () => {
    const file = (...p: string[]) => path.join(REPO, ...p);
    expect(fileMethods(file('src/pages/api/v1/blocks/workflows/cancel.ts'))).toEqual(['POST']);
    expect(fileMethods(file('src/pages/api/v1/blocks/submissions.ts'))).toEqual(['GET']);
    expect(fileMethods(file('src/pages/api/v1/apps/index.ts'))).toEqual(['GET']);
    expect(fileMethods(file('apps/auth/src/routes/api/auth/oauth/token/+server.ts'))).toEqual([
      'POST',
    ]);
    expect(accepts(SITE, 'GET', '/api/v1/blocks/workflows/submit')).toBe(false);
    expect(accepts(SITE, 'POST', '/api/v1/blocks/submissions')).toBe(false);
    expect(accepts(SITE, 'POST', '/api/v1/apps')).toBe(false);
    expect(accepts(HUB, 'GET', '/api/auth/oauth/token')).toBe(false);
    // The store: a path it has, at a method it does not answer; and a path it does not have.
    expect(accepts(SITE, 'POST', '/api/v1/blocks/storage/_get/{collection}')).toBe(true);
    expect(accepts(SITE, 'GET', '/api/v1/blocks/storage/_get/{collection}')).toBe(false);
    expect(accepts(SITE, 'PATCH', '/api/v1/blocks/storage/{collection}/{key}')).toBe(false);
    expect(resolve(SITE, '/api/v1/blocks/storage/_batch/{collection}')).toBeNull();
    expect(resolve(SITE, '/api/v1/blocks/storage/{collection}/{key}/x/y/z')).toBeNull();
  });

  // Positive and negative controls on the resolvers themselves, so the green above is not a
  // resolver that answers yes to everything (or no to the catch-alls it must accept).
  it('the resolvers find real routes and refuse made-up ones', () => {
    const next = ROUTERS[SITE];
    const rel = (p: string | null) => (p === null ? null : path.relative(REPO, p));
    expect(rel(next.route(next.root, ['api', 'v1', 'blocks', 'workflows', 'cancel']))).toBe(
      'src/pages/api/v1/blocks/workflows/cancel.ts'
    );
    expect(rel(next.route(next.root, ['api', 'v1', 'apps', '{slug}']))).toBe(
      'src/pages/api/v1/apps/[slug].ts'
    );
    expect(rel(next.route(next.root, ['api', 'v1', 'blocks', 'storage']))).toBe(
      'src/pages/api/v1/blocks/storage/[[...path]].ts'
    );
    expect(next.route(next.root, ['api', 'v1', 'blocks', 'workflows', 'abort'])).toBeNull();
    expect(next.route(next.root, ['api', 'v1', 'blocks', 'workflows'])).toBeNull();
    expect(next.route(next.root, ['api', 'v1', 'blocks', 'no-such-route'])).toBeNull();
    const hub = ROUTERS[HUB];
    expect(rel(hub.route(hub.root, ['api', 'auth', 'oauth', 'token']))).toBe(
      'apps/auth/src/routes/api/auth/oauth/token/+server.ts'
    );
    expect(hub.route(hub.root, ['api', 'auth', 'oauth', 'exchange'])).toBeNull();
  });
});

/*
 * A service's `health.url` is a route of this repo too, and one a caller can reach without a
 * credential: it resolves to a route file like any advertised path, and that file is not wrapped
 * in one of the token-gated endpoint helpers (the probe-token routes `/api/live`, `/api/ready` and
 * `/api/health` are). The URL each service names, and the file it resolves to, are pinned.
 */
const TOKEN_GATED = /\b(?:ProbeEndpoint|WebhookEndpoint|TokenSecuredEndpoint|AuthedEndpoint)\(/;
const tokenGated = (file: string) => TOKEN_GATED.test(fs.readFileSync(file, 'utf8'));

/** The route file a health URL resolves to, relative to the repo; throws off the two routers. */
function healthRoute(url: string): string | null {
  const u = new URL(url);
  if (!(u.origin in ROUTERS)) throw new Error(`health URL ${url} is not on a router of this repo`);
  const file = resolve(u.origin, u.pathname);
  return file === null ? null : path.relative(REPO, file);
}

describe('every health URL resolves to an unauthenticated route of this repo', () => {
  const HEALTH = SERVICES.flatMap((e) => {
    const health = (e.body as { health?: { url: string } }).health;
    return health ? [[e.urn, health.url] as const] : [];
  });

  it('🔴 the health URL each service names, and the route file it resolves to', () => {
    expect(Object.fromEntries(HEALTH.map(([urn, url]) => [urn, [url, healthRoute(url)]]))).toEqual({
      'urn:apps.civitai.com:runtime/iframe@1': [
        'https://site.example/api/readyz',
        'src/pages/api/readyz.ts',
      ],
      'urn:apps.civitai.com:service/app-catalog@1': [
        'https://site.example/api/readyz',
        'src/pages/api/readyz.ts',
      ],
      'urn:apps.civitai.com:service/app-storage@1': [
        'https://site.example/api/readyz',
        'src/pages/api/readyz.ts',
      ],
      'urn:apps.civitai.com:service/app-workflows@1': [
        'https://site.example/api/readyz',
        'src/pages/api/readyz.ts',
      ],
      'urn:apps.civitai.com:service/app-submit@1': [
        'https://site.example/api/readyz',
        'src/pages/api/readyz.ts',
      ],
      'urn:apps.civitai.com:service/block-token-exchange@1': [
        'https://hub.example/api/health',
        'apps/auth/src/routes/api/health/+server.ts',
      ],
    });
  });

  it.each(HEALTH)('🔴 %s: its health route answers GET without a token', (_urn, url) => {
    const file = healthRoute(url);
    expect(file, `health URL ${url} has no route`).not.toBeNull();
    const full = path.join(REPO, file!);
    expect(tokenGated(full), `${file} is token-gated`).toBe(false);
    // A SvelteKit endpoint answers only the methods it exports; the Next.js routes here answer any.
    if (full.endsWith('+server.ts')) expect(fileMethods(full)).toContain('GET');
  });

  // Controls on the two checks: the token-gated probe routes are caught, and a made-up health
  // path resolves to nothing.
  it('the gate check finds the token-gated probes, and a made-up health path has no route', () => {
    for (const p of ['src/pages/api/live.ts', 'src/pages/api/ready.ts', 'src/pages/api/health.ts'])
      expect(tokenGated(path.join(REPO, p)), p).toBe(true);
    expect(tokenGated(path.join(REPO, 'src/pages/api/readyz.ts'))).toBe(false);
    expect(healthRoute(`${SITE}/api/healthz`)).toBeNull();
    expect(healthRoute(`${HUB}/api/healthz`)).toBeNull();
    expect(() => healthRoute('https://elsewhere.example/healthz')).toThrow(/not on a router/);
  });
});
