/**
 * The static shell of `/models/[id]/[[...slug]]` as Next actually renders it: Next's own pages
 * renderer (`renderToHTML` in `next/dist/server/render.js`) over the REAL `_app`, `_document` and
 * model page module, including its `getServerSideProps`. What is compared is the HTML string a
 * browser — and the edge cache — would receive. The `/images` twin is `shell-render.test.ts`.
 *
 * One cached object per colour scheme: the edge rewrites every eligible model URL to
 * `/models/shell?cs=<scheme>` and keys on that URL, so requests that differ in everything a viewer
 * or a URL can vary must produce the same bytes WITHIN a scheme, the schemes must differ (or the
 * `cs` key would split nothing), and a scheme's key must never hold another scheme's page. Session
 * lookups, flag evaluation and the bootstrap are stubbed with values that would be visible in the
 * HTML if they reached it.
 *
 * Lives outside `src/pages`: Next treats every file there as a route.
 */
import { renderToHTML } from 'next/dist/server/render';
import type { ComponentType } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import type * as AuthSessionModule from '~/server/auth/get-server-auth-session';
import type * as SearchApiKeyModule from '~/components/Search/search-api-key';
import type * as TrpcModule from '~/utils/trpc';

const SEEDS = vi.hoisted(() => ({
  tosMeta: { hash: 'tos-hash', baseline: 'tos-baseline', fieldKeys: { blue: 'tosBlue' } },
  browsingSettingsAddons: [],
  liveNow: false,
}));

const h = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  authSession: vi.fn(),
}));

vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  // A flag set that shows in the HTML whether it was evaluated per user or per request.
  getFeatureFlagsAsync: vi.fn(async (ctx: { user?: unknown; req?: unknown } = {}) => ({
    shellMaster: true,
    shellModels: true,
    shellModelsMaster: true,
    // `trpcPoolRoute` would set the tRPC routing cookie on a per-user full render.
    ...(ctx.user ? { perUserFlagLeak: true, trpcPoolRoute: true } : {}),
    ...(ctx.req ? { perRequestFlagLeak: true } : {}),
  })),
}));

// Wholesale on purpose, as in app-settings-bootstrap.test.ts: the real module pulls the server
// env schema, the database and redis into the render.
vi.mock('~/server/services/settings-bootstrap.service', () => ({
  resolveSettingsBootstrapForRender: h.bootstrap,
  resolveShellSeeds: vi.fn(async () => SEEDS),
}));

vi.mock('~/server/auth/get-server-auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof AuthSessionModule>()),
  getServerAuthSession: h.authSession,
}));

// The real `withTRPC` provides react-query from the copy Node resolves for `@trpc/next`, while the
// app's own `useQueryClient` reads the copy this suite's optimizer bundled, so under Next's renderer
// the two never meet (`No QueryClient set`). A production build has one copy. The shell's server
// render reads no tRPC data, so the client is the inert proxy and the provider is the app's copy.
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  const { createElement, useState } = await import('react');
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const withTRPC = (AppComponent: ComponentType<object> & { getInitialProps?: unknown }) => {
    const WithQueryClient = (props: object) => {
      const [client] = useState(() => new QueryClient());
      return createElement(QueryClientProvider, { client }, createElement(AppComponent, props));
    };
    WithQueryClient.getInitialProps = AppComponent.getInitialProps;
    return WithQueryClient;
  };
  return {
    ...(await importOriginal<typeof TrpcModule>()),
    trpc: makeTrpcProxy({}, { withTRPC }),
  };
});

// Next preloads every `dynamic()` module before rendering, and a few build a search client at module
// scope from env this suite does not set.
vi.mock('~/components/Search/search-api-key', async (importOriginal) => ({
  ...(await importOriginal<typeof SearchApiKeyModule>()),
  createInstantMeiliSearch: () => ({ search: async () => ({ results: [] }) }),
}));

import AppWithTRPC from '~/pages/_app';
import AppDocument from '~/pages/_document';
import * as ModelPage from '~/pages/models/[id]/[[...slug]]';

const ROUTE = '/models/[id]/[[...slug]]';
const BUILD_ID = 'shell-render-models-test-build';
// Pinned so the minute-bucketed seed is the same in every render of a case.
const NOW = Date.UTC(2026, 9, 23, 12, 0, 30);

const USERS: Record<string, { id: number; username: string }> = {
  'token-user-a': { id: 424242, username: 'shell-viewer-a' },
  'token-user-b': { id: 535353, username: 'shell-viewer-b' },
};

type Variant = { url: string; headers?: Record<string, string>; cookies?: string };

const BASE_COOKIES = '__Secure-civ-token=token-user-a; civ-shell-models=1';

function makeReq({ url, headers = {}, cookies = BASE_COOKIES }: Variant) {
  return {
    method: 'GET',
    url,
    headers: {
      host: 'civitai.com',
      'cf-ipcountry': 'US',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) ShellTest/1',
      'accept-language': 'en-US',
      cookie: cookies,
      ...headers,
    },
  };
}

function makeRes() {
  const headers = new Map<string, unknown>();
  return {
    statusCode: 200,
    headersSent: false,
    finished: false,
    setHeader: (name: string, value: unknown) => void headers.set(name.toLowerCase(), value),
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    removeHeader: (name: string) => void headers.delete(name.toLowerCase()),
    getHeaders: () => Object.fromEntries(headers),
    hasHeader: (name: string) => headers.has(name.toLowerCase()),
    writeHead: () => undefined,
    end: () => undefined,
  };
}

/** The route query Next hands the renderer for a URL: the dynamic params plus the search params. */
function routeQuery(url: string) {
  const [path, search = ''] = url.split('?');
  const [, , id, ...slug] = path!.split('/');
  const params = { id: id!, ...(slug.length ? { slug } : {}) };
  return { params, query: { ...Object.fromEntries(new URLSearchParams(search)), ...params } };
}

async function render(variant: Variant) {
  const req = makeReq(variant);
  const res = makeRes();
  const html = await renderPage(req, res, variant.url);
  return { html, headers: res.getHeaders(), nextData: nextDataOf(html) };
}

type Req = ReturnType<typeof makeReq>;
type Res = ReturnType<typeof makeRes>;

/** One `renderToHTML` of the model page. */
async function renderPage(req: Req, res: Res, url: string) {
  const { params, query } = routeQuery(url);
  const page = ROUTE;
  const result = await renderToHTML(
    req as never,
    res as never,
    page,
    query,
    {
      Component: ModelPage.default,
      App: AppWithTRPC,
      Document: AppDocument,
      getServerSideProps: ModelPage.getServerSideProps,
      buildManifest: {
        pages: { '/_app': [], [ROUTE]: [], '/_error': [] },
        devFiles: [],
        ampDevFiles: [],
        polyfillFiles: [],
        lowPriorityFiles: [],
        rootMainFiles: [],
        ampFirstPages: [],
      },
      reactLoadableManifest: {},
      dynamicCssManifest: [],
      pageConfig: {},
      params,
      resolvedUrl: url,
      page,
      experimental: {},
      isNextDataRequest: false,
    } as never,
    { buildId: BUILD_ID } as never,
    { isFallback: false } as never
  );
  return result.toUnchunkedString();
}

function nextDataOf(html: string) {
  const match = html.match(
    /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/
  );
  expect(match, 'the render carries __NEXT_DATA__').toBeTruthy();
  return JSON.parse(match![1]!) as {
    page: string;
    query: Record<string, unknown>;
    buildId: string;
    props: { pageProps: Record<string, unknown> };
  };
}

// Top-level `beforeAll` runs before the describe's own, which renders the base case.
beforeAll(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  h.bootstrap.mockImplementation(async () => {
    throw new Error('a shell render must not read the settings bootstrap');
  });
  h.authSession.mockImplementation(async ({ req }: { req: { headers: { cookie?: string } } }) => {
    const token = /civ(?:itai)?-token=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    const user = token ? USERS[token] : undefined;
    return user ? { user } : null;
  });
  // The hub's OAuth provider list fails open.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 }))
  );
});
afterAll(() => {
  vi.mocked(Date.now).mockRestore();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  h.bootstrap.mockClear();
  h.authSession.mockClear();
});

/** The object the edge stores for a dark-scheme viewer: the canonical path, for one model. */
const BASE: Variant = {
  url: '/models/shell?cs=dark',
  headers: { 'x-civ-shell-orig': '/models/1/lantern-glow' },
};
const LIGHT = `${BASE_COOKIES}; mantine-color-scheme=light`;
const AUTO = `${BASE_COOKIES}; mantine-color-scheme=auto`;
const OTHER_MODEL = '/models/987654321/other-name?modelVersionId=55';

describe('the /models/[id] shell is one object per colour scheme for every viewer and URL', () => {
  const withHeaders = (headers: Record<string, string>): Variant => ({
    ...BASE,
    headers: { ...BASE.headers, ...headers },
  });
  const VARIANTS: [string, Variant][] = [
    ['another viewer', { ...BASE, cookies: '__Secure-civ-token=token-user-b; civ-shell-models=1' }],
    [
      'an invalid session cookie',
      { ...BASE, cookies: '__Secure-civ-token=garbage; civ-shell-models=1' },
    ],
    [
      'the legacy session cookie',
      { ...BASE, cookies: '__Secure-civitai-token=token-user-a; civ-shell-models=1' },
    ],
    [
      'consent, referral, hidden-content and image-shell cookies',
      {
        ...BASE,
        cookies: `${BASE_COOKIES}; civitai-consent=rejected; ref_code=abc; ref_landing_page=%2Fx; disableHidden=false; apps-rail=collapsed; civ-shell-images=1`,
      },
    ],
    ['another country and region', withHeaders({ 'cf-ipcountry': 'DE', 'cf-region-code': 'BY' })],
    ['another user agent', withHeaders({ 'user-agent': 'Mozilla/5.0 (iPhone) Other/2' })],
    ['another Accept-Language', withHeaders({ 'accept-language': 'de-DE,de;q=0.9' })],
    ['an X-Forwarded-Host', withHeaders({ 'x-forwarded-host': 'elsewhere.example' })],
    [
      'the canonical path for another model, version and slug',
      { ...BASE, headers: { 'x-civ-shell-orig': OTHER_MODEL } },
    ],
    // The scheme cookie absent (BASE) or invalid: both render dark, the same object.
    [
      'an invalid colour-scheme cookie',
      { ...BASE, cookies: `${BASE_COOKIES}; mantine-color-scheme=purple` },
    ],
    // Read once through the jar the variant check reads: `%256Cight` is `%6Cight` there, so dark.
    // A second decode would render `light` into the dark key.
    [
      'a colour-scheme cookie that is a scheme only after a second decode',
      { ...BASE, cookies: `${BASE_COOKIES}; mantine-color-scheme=%256Cight` },
    ],
    // The page URL itself (no edge rewrite): the same bytes, though never stored (see below).
    ['the page URL', { url: '/models/1/lantern-glow' }],
    ['another page URL with a query', { url: OTHER_MODEL }],
  ];

  let base: Awaited<ReturnType<typeof render>>;
  beforeAll(async () => {
    base = await render(BASE);
  });

  it('renders the shell: skeleton, generic noindex head, page-data prefetch, edge headers', () => {
    expect(base.headers['x-civ-render']).toBe('shell');
    expect(base.headers['cloudflare-cdn-cache-control']).toBe(
      'public, max-age=60, stale-while-revalidate=30'
    );
    expect(base.headers['cache-tag']).toMatch(/^shell,shell-models,build-[\w-]+$/);
    expect(base.headers['cache-control']).toBe('private, no-store');
    expect(base.headers).not.toHaveProperty('set-cookie');
    expect(base.html).toContain('data-testid="model-detail-shell-skeleton"');
    expect(base.html).toContain('<meta name="robots" content="noindex,nofollow"');
    expect(base.html).toContain('window.__civShell=p');
    expect(base.nextData.page).toBe(ROUTE);
    expect(base.nextData.buildId).toBe(BUILD_ID);
    expect(base.nextData.props.pageProps.colorScheme).toBe('dark');
  });

  it.each(VARIANTS)('byte-identical for %s', async (_, variant) => {
    const other = await render(variant);
    expect(other.headers['x-civ-render']).toBe('shell');
    expect(other.html).toBe(base.html);
  });

  it('at the page URL it is never stored at the edge: that URL cannot name the scheme', async () => {
    const atPage = await render({ url: '/models/1/lantern-glow' });
    expect(atPage.headers['x-civ-render']).toBe('shell');
    expect(atPage.headers['cloudflare-cdn-cache-control']).toBe('no-store');
  });

  it('carries no route query, page data, session or viewer in its bytes', async () => {
    const other = await render({ ...BASE, headers: { 'x-civ-shell-orig': OTHER_MODEL } });
    expect(other.nextData.query).toEqual({});
    for (const leak of [
      '987654321',
      'other-name',
      'lantern-glow',
      'trpcState',
      'token-user-a',
      '424242',
      'shell-viewer-a',
      'perUserFlagLeak',
      'perRequestFlagLeak',
      'civ-shell-models',
      'ShellTest',
    ]) {
      expect(other.html, leak).not.toContain(leak);
    }
    expect(other.nextData.props.pageProps).not.toHaveProperty('session');
    expect(h.authSession).not.toHaveBeenCalled();
    expect(h.bootstrap).not.toHaveBeenCalled();
  });

  /**
   * The variant the cache key carries. Each scheme is its own object (so `cs` splits something),
   * one object for every viewer and model of that scheme, rendered for exactly the `cs` it is
   * stored under — and a request whose scheme is not that `cs` is bounced, never rendered there.
   */
  describe.each([
    ['light', LIGHT],
    ['auto', AUTO],
  ])('the %s scheme', (scheme, cookies) => {
    const at = (cookie: string | undefined, orig = '/models/1/lantern-glow') =>
      render({
        url: `/models/shell?cs=${scheme}`,
        headers: { 'x-civ-shell-orig': orig },
        cookies: cookie,
      });

    it('is a different object from dark, rendered for exactly that scheme', async () => {
      const one = await at(cookies);
      expect(one.headers['x-civ-render']).toBe('shell');
      expect(one.html).not.toBe(base.html);
      expect(one.nextData.props.pageProps.colorScheme).toBe(scheme);
    });

    it('is one object for every viewer and model of that scheme', async () => {
      const one = await at(cookies);
      const other = await at(cookies.replace('token-user-a', 'token-user-b'), OTHER_MODEL);
      expect(other.html).toBe(one.html);
    });

    it("is bounced, never stored, for a dark viewer arriving at this scheme's key", async () => {
      const req = makeReq({
        url: `/models/shell?cs=${scheme}`,
        headers: { 'x-civ-shell-orig': '/models/1/lantern-glow' },
      });
      const res = makeRes();
      const body = await renderPage(req, res, `/models/shell?cs=${scheme}`);
      expect(JSON.parse(body).pageProps).toMatchObject({
        __N_REDIRECT: '/models/1/lantern-glow?civ-shell=0',
        __N_REDIRECT_STATUS: 307,
      });
      expect(res.getHeaders()['cloudflare-cdn-cache-control']).toBe('no-store');
    });
  });
});

describe('a declined request on the canonical path', () => {
  it('is a 307 back to its original URL with civ-shell=0, rendered by nothing', async () => {
    const req = makeReq({
      url: '/models/shell?cs=dark',
      headers: { 'x-civ-shell-orig': '/models/987654321/other-name?modelVersionId=55' },
      cookies: '__Secure-civ-token=token-user-a',
    });
    const res = makeRes();
    const body = await renderPage(req, res, '/models/shell?cs=dark');
    // What Next's pages handler turns into the 307 and its Location (it sends only those for an
    // HTML request; `_app`'s own props ride along here and are not sent).
    expect(JSON.parse(body).pageProps).toMatchObject({
      __N_REDIRECT: '/models/987654321/other-name?modelVersionId=55&civ-shell=0',
      __N_REDIRECT_STATUS: 307,
    });
    const headers = res.getHeaders();
    expect(headers['cloudflare-cdn-cache-control']).toBe('no-store');
    for (const name of ['cache-tag', 'x-civ-render'])
      expect(headers, name).not.toHaveProperty(name);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers).not.toHaveProperty('set-cookie');
    // The page bounced before reading a session.
    expect(h.authSession).not.toHaveBeenCalled();
  });
});
