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
 * the base its paths are under. The routes found are pinned per service (a ledger), so a path the
 * extraction misses, or a service added or removed, fails as well.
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
    const { root, route } = ROUTERS[new URL((e.body as Body).endpoint).origin];
    const { endpoint, paths } = routesOf(e);
    // The endpoint: a route, or the directory its paths are under.
    const endpointSegs = segmentsOf(endpoint);
    expect(
      route(root, endpointSegs) !== null || isDir(path.join(root, ...endpointSegs)),
      `endpoint ${endpoint} is neither a route nor a directory of routes under ${root}`
    ).toBe(true);
    const unresolved = paths.filter((p) => route(root, segmentsOf(p)) === null);
    expect(unresolved, `advertised routes with no route file under ${root}`).toEqual([]);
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
