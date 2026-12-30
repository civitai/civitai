/**
 * `anon_shell_reach_total` counts signed-out HTML documents of the static-shell routes, beside
 * `page_render_total`. Each case replays the hook sequence Next runs for that response, as in
 * `page-render-metric.test.ts` (normal render: `_app`, `_document`; `/_next/data` for a
 * getServerSideProps page: `_app` only). The same request object flows through every hook.
 */
import { instrumentationRegistry } from '@civitai/telemetry/client';
import type * as CookiesNext from 'cookies-next';
import type { AppContext } from 'next/app';
import type client from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANON_SHELL_REACH_METRIC } from '~/server/prom/anon-shell-reach.metrics';
import { PAGE_RENDER_METRIC } from '~/server/prom/route-traffic.metrics';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import { usePagesManifestFixture } from '~/server/utils/__tests__/pages-manifest.fixture';

const h = vi.hoisted(() => ({
  jar: {} as Record<string, string>,
  bootstrap: vi.fn<(req: unknown) => Promise<unknown>>(),
}));

vi.mock('cookies-next', async (importOriginal) => ({
  ...(await importOriginal<typeof CookiesNext>()),
  getCookie: vi.fn(() => 'dark'),
  getCookies: vi.fn(() => h.jar),
  deleteCookie: vi.fn(),
}));

vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlagsAsync: vi.fn(async () => ({})),
}));

// Wholesale on purpose, as in page-render-metric.test.ts: the real module pulls the server env
// schema, the database and redis into the render.
vi.mock('~/server/services/settings-bootstrap.service', () => ({
  resolveSettingsBootstrapForRender: h.bootstrap,
}));

import AppWithTRPC from '~/pages/_app';
import AppDocument from '~/pages/_document';

const appGetInitialProps = (
  AppWithTRPC as unknown as { getInitialProps: (c: AppContext) => Promise<unknown> }
).getInitialProps;

type Req = { headers: Record<string, string>; url: string };

const MODELS = '/models/[id]/[[...slug]]';
const IMAGES = '/images/[imageId]';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BOT_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

function runApp(req: Req, pathname: string) {
  const noop = () => null;
  return appGetInitialProps({
    Component: noop,
    AppTree: noop,
    router: {},
    ctx: { req, pathname, query: {}, asPath: req.url, AppTree: noop },
  } as unknown as AppContext);
}

function runDocument(req: Req, pathname: string) {
  return AppDocument.getInitialProps({
    req,
    pathname,
    defaultGetInitialProps: async () => ({ html: '', head: [], styles: [] }),
  } as unknown as Parameters<typeof AppDocument.getInitialProps>[0]);
}

/** A full HTML render: `_app`, then `_document`. */
async function render(url: string, pathname: string, headers: Record<string, string> = {}) {
  const req = { headers: { 'user-agent': BROWSER_UA, ...headers }, url };
  await runApp(req, pathname);
  await runDocument(req, pathname);
}

async function rowsOf(name: string) {
  const metric = instrumentationRegistry.getSingleMetric(name) as
    | client.Counter<string>
    | undefined;
  return metric ? (await metric.get()).values : [];
}
const rows = () => rowsOf(ANON_SHELL_REACH_METRIC);

const signedIn = () =>
  h.bootstrap.mockImplementation(async () => ({
    session: { user: { id: 7 } },
    settings: { features: {} },
  }));
const anonymous = () => h.bootstrap.mockImplementation(async () => ({ session: null }));

beforeEach(() => {
  usePagesManifestFixture();
  for (const name of [ANON_SHELL_REACH_METRIC, PAGE_RENDER_METRIC]) {
    (instrumentationRegistry.getSingleMetric(name) as client.Counter | undefined)?.reset();
  }
  h.jar = {};
  h.bootstrap.mockReset();
  anonymous();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 }))
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('anon_shell_reach_total counts signed-out shell-route documents', () => {
  it('a signed-out first visit counts once, returning=false', async () => {
    await render('/models/1/slug', MODELS);
    expect(await rows()).toEqual([
      {
        value: 1,
        labels: { route: MODELS, returning: 'false', automated: 'false', cookie_shell: 'false' },
      },
    ]);
    // Beside page_render_total, one for one.
    expect((await rowsOf(PAGE_RENDER_METRIC)).map((r) => r.value)).toEqual([1]);
  });

  it('a signed-out request carrying an app cookie is returning=true', async () => {
    h.jar = { _ga: 'GA1.1.1.1' };
    await render('/images/123', IMAGES);
    expect(await rows()).toEqual([
      {
        value: 1,
        labels: { route: IMAGES, returning: 'true', automated: 'false', cookie_shell: 'false' },
      },
    ]);
  });

  it('an app-written interaction cookie also reads returning=true', async () => {
    h.jar = { 'civitai-consent': 'accepted' };
    await render('/images/123', IMAGES);
    expect((await rows())[0]?.labels.returning).toBe('true');
  });

  it('a cookie the app does not write leaves returning=false', async () => {
    h.jar = { __cf_bm: 'edge' };
    await render('/images/123', IMAGES);
    expect((await rows())[0]?.labels.returning).toBe('false');
  });

  it("cookie_shell=true when the route's shell cookie is present (and it counts as returning)", async () => {
    h.jar = { 'civ-shell-models': '1' };
    await render('/models/1/slug', MODELS);
    expect(await rows()).toEqual([
      {
        value: 1,
        labels: { route: MODELS, returning: 'true', automated: 'false', cookie_shell: 'true' },
      },
    ]);
  });

  it('an automated User-Agent is automated=true', async () => {
    await render('/images/123', IMAGES, { 'user-agent': BOT_UA });
    expect(await rows()).toEqual([
      {
        value: 1,
        labels: { route: IMAGES, returning: 'false', automated: 'true', cookie_shell: 'false' },
      },
    ]);
  });
});

describe('anon_shell_reach_total does not count', () => {
  it('a signed-in request', async () => {
    h.jar = { '__Secure-civ-token': 'token' };
    signedIn();
    await render('/models/1/slug', MODELS);
    expect(await rows()).toEqual([]);
    expect((await rowsOf(PAGE_RENDER_METRIC)).map((r) => r.value)).toEqual([1]);
  });

  it('a verified bot', async () => {
    await render('/images/123', IMAGES, {
      'user-agent': BOT_UA,
      'x-civitai-verified-bot': 'googlebot',
    });
    expect(await rows()).toEqual([]);
    expect((await rowsOf(PAGE_RENDER_METRIC)).map((r) => r.value)).toEqual([1]);
  });

  it('a route without a shell', async () => {
    await render('/images', '/images');
    expect(await rows()).toEqual([]);
    expect((await rowsOf(PAGE_RENDER_METRIC)).map((r) => r.value)).toEqual([1]);
  });

  it('a model page path the shell does not serve (bare id)', async () => {
    await render('/models/1', MODELS);
    expect(await rows()).toEqual([]);
  });

  it('a /_next/data request: _app alone records nothing', async () => {
    await runApp({ headers: {}, url: '/_next/data/build/images/123.json' }, IMAGES);
    expect(await rows()).toEqual([]);
  });

  // Next does not call _document for a getServerSideProps page's data request; this pins that the
  // counter refuses one even if it did.
  it('a /_next/data request that reaches _document', async () => {
    await render('/_next/data/build/images/123.json', IMAGES);
    await render('/images/123', IMAGES, { 'x-nextjs-data': '1' });
    expect(await rows()).toEqual([]);
  });
});
