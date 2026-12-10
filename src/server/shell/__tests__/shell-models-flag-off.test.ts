/**
 * `/models/[id]/[[...slug]]` registers a static shell (`shell: 'models'`, flag `shellModels`, dark).
 * While that flag is off, every model-page response must be what the page answered before it had a
 * shell: the same `getServerSideProps` result and the same response headers as the same page
 * WITHOUT the `shell` option, through the hooks Next runs for a page request (the real `_app`, then
 * `createServerSideProps`, then the real `_document`, on one request — as in
 * `shell-headers.test.ts`, whose harness this follows).
 *
 * The flag-off cases are invariant guards (they hold at the base too, where the route has no
 * shell). The two controls at the end show the comparison CAN differ: with the flag on, the page
 * sets the route cookie, and with the cookie and the kill switch it renders the shell.
 *
 * Lives outside `src/pages`: Next treats every file there as a route.
 */
import type { AppContext } from 'next/app';
import type { GetServerSidePropsContext } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import type * as AuthSessionModule from '~/server/auth/get-server-auth-session';

const h = vi.hoisted(() => ({
  flags: {} as Record<string, boolean>,
  bootstrap: vi.fn(),
  authSession: vi.fn(),
}));

vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlagsAsync: vi.fn(async () => ({ ...h.flags })),
}));

// Wholesale on purpose, as in shell-headers.test.ts: the real module pulls the server env schema,
// the database and redis into the render.
vi.mock('~/server/services/settings-bootstrap.service', () => ({
  resolveSettingsBootstrapForRender: h.bootstrap,
  resolveShellSeeds: vi.fn(async () => ({ liveNow: false })),
}));

vi.mock('~/server/auth/get-server-auth-session', async (importOriginal) => ({
  ...(await importOriginal<typeof AuthSessionModule>()),
  getServerAuthSession: h.authSession,
}));

import AppWithTRPC from '~/pages/_app';
import AppDocument from '~/pages/_document';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { SHELL_ROUTES } from '~/server/shell/shell-mode';

const appGetInitialProps = (
  AppWithTRPC as unknown as { getInitialProps: (c: AppContext) => Promise<unknown> }
).getInitialProps;

const ROUTE = '/models/[id]/[[...slug]]';
const SESSION = { user: { id: 3171, username: 'models-flag-off' } };
const SESSION_COOKIE = '__Secure-civ-token=a.b.c';

const resolver = async () => ({ props: { id: 123 } });
const shellGssp = createServerSideProps({ useSession: true, shell: 'models', resolver });
/** The page as it was before it had a shell. */
const baseGssp = createServerSideProps({ useSession: true, resolver });

function fakeResponse() {
  const headers = new Map<string, unknown>();
  return {
    headersSent: false,
    finished: false,
    setHeader: (name: string, value: unknown) => void headers.set(name.toLowerCase(), value),
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    removeHeader: (name: string) => void headers.delete(name.toLowerCase()),
    getHeaders: () => Object.fromEntries(headers),
    writeHead: () => undefined,
    end: () => undefined,
  };
}

/** One page request through `_app`, `getServerSideProps` and `_document`, as Next runs them. */
async function request({
  page,
  url = '/models/123/lantern-glow',
  cookie = SESSION_COOKIE,
  headers = {},
}: {
  page: typeof shellGssp;
  url?: string;
  cookie?: string;
  headers?: Record<string, string>;
}) {
  const req = { method: 'GET', url, headers: { host: 'civitai.com', cookie, ...headers } };
  const res = fakeResponse();
  const [path, search] = url.split('?');
  const [, , id, ...slug] = path!.split('/');
  const query: Record<string, unknown> = { id, ...(slug.length ? { slug } : {}) };
  for (const [k, v] of new URLSearchParams(search ?? '')) query[k] = v;
  const noop = () => null;
  const app = (await appGetInitialProps({
    Component: noop,
    AppTree: noop,
    router: { asPath: url, query },
    ctx: { req, res, pathname: ROUTE, query, asPath: url, AppTree: noop },
  } as unknown as AppContext)) as { pageProps?: Record<string, unknown> };
  const result = await page({
    req,
    res,
    query,
    params: { id, slug: slug.length ? slug : undefined },
    resolvedUrl: url,
  } as unknown as GetServerSidePropsContext);
  if (!('redirect' in result)) {
    await AppDocument.getInitialProps({
      req,
      res,
      pathname: ROUTE,
      query,
      asPath: url,
      defaultGetInitialProps: async () => ({ html: '', head: [], styles: [] }),
    } as unknown as Parameters<typeof AppDocument.getInitialProps>[0]);
  }
  return { headers: res.getHeaders(), result, appShell: app.pageProps?.shell };
}

async function both(input: Omit<Parameters<typeof request>[0], 'page'>) {
  return {
    shell: await request({ ...input, page: shellGssp }),
    base: await request({ ...input, page: baseGssp }),
  };
}

beforeEach(() => {
  h.flags = {};
  h.bootstrap.mockReset();
  h.bootstrap.mockImplementation(async () => ({ session: SESSION, settings: { features: {} } }));
  h.authSession.mockReset();
  h.authSession.mockImplementation(async () => SESSION);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 }))
  );
});

describe('the model page registers a static shell', () => {
  it('as `models`, behind its own cookie, flag and kill switch, for id-plus-slug paths', () => {
    const { pagePath, ...rest } = SHELL_ROUTES[ROUTE];
    expect(rest).toEqual({
      name: 'models',
      cookie: 'civ-shell-models',
      flag: 'shellModels',
      killSwitch: 'shellModelsMaster',
    });
    expect(String(pagePath)).toBe('/^\\/models\\/[0-9]{1,16}\\/[a-z0-9-]{1,300}$/');
  });
});

describe('shellModels off: every model-page response is the page without a shell', () => {
  const signedOut = () => {
    h.bootstrap.mockImplementation(async () => ({ session: null }));
    h.authSession.mockImplementation(async () => null);
  };

  it.each<[string, Omit<Parameters<typeof request>[0], 'page'>, () => void]>([
    ['signed in, kill switch off', {}, () => undefined],
    ['signed in, kill switch on', {}, () => (h.flags.shellMaster = true)],
    ['signed in, the images shell on for them', {}, () => (h.flags.shellImages = true)],
    ['signed out', { cookie: '' }, signedOut],
    ['a bare-id URL', { url: '/models/123' }, () => undefined],
    ['a version query', { url: '/models/123/lantern-glow?modelVersionId=9' }, () => undefined],
    ['the bypass param', { url: '/models/123?civ-shell=0' }, () => undefined],
    ['a verified bot', { headers: { 'x-civitai-verified-bot': 'googlebot' } }, () => undefined],
  ])('%s: same result, same headers', async (_, input, arrange) => {
    arrange();
    const { shell, base } = await both(input);
    expect(shell.result).toEqual(base.result);
    expect(shell.headers).toEqual(base.headers);
    expect(shell.appShell).toBeUndefined();
    expect(shell.headers).not.toHaveProperty('set-cookie');
    expect(shell.headers).not.toHaveProperty('x-civ-render');
    expect(shell.headers).not.toHaveProperty('cloudflare-cdn-cache-control');
  });

  it('/models/shell — the canonical path, never a model — is bounced, private and never stored', async () => {
    // The one model-route URL whose answer changed with the canonical path: it was a 404 (not a
    // model id); unshelled it is now a 307 back to its original URL, here none, so `/models`.
    const { shell, base } = await both({ url: '/models/shell?cs=dark' });
    // Control: the page without a shell renders it (the fake resolver answers for any id).
    expect(base.result).toMatchObject({ props: { id: 123 } });
    expect(shell.result).toEqual({ redirect: { destination: '/models', permanent: false } });
    expect(shell.headers['cache-control']).toBe('private, no-store');
    expect(shell.headers['cloudflare-cdn-cache-control']).toBe('no-store');
    expect(shell.headers).not.toHaveProperty('set-cookie');
  });

  it('a request still carrying a route cookie is a full render, and the cookie is cleared', async () => {
    // Nobody holds the cookie while the flag has never been on; this is the cookie-follows-flag
    // rule, the one response that differs from the base. (With the kill switch ON a cookie alone
    // would get the shell, whose page data then 404s and sends the page to a full render that
    // clears it: the cookie, not the flag, is what `_app` reads.)
    const { shell, base } = await both({ cookie: `${SESSION_COOKIE}; civ-shell-models=1` });
    expect(shell.result).toEqual(base.result);
    expect(shell.appShell).toBeUndefined();
    expect(shell.headers['set-cookie']).toEqual([
      'civ-shell-models=; Path=/; Max-Age=0; Secure; SameSite=Lax',
    ]);
    expect(base.headers).not.toHaveProperty('set-cookie');
  });
});

describe('controls: the same comparison sees the shell once it is on', () => {
  it('the route cookie and shell-master on, but the model kill switch off: a full render', async () => {
    h.flags = { shellMaster: true, shellModels: true };
    const { headers, appShell } = await request({
      page: shellGssp,
      cookie: `${SESSION_COOKIE}; civ-shell-models=1`,
    });
    expect(appShell).toBeUndefined();
    expect(headers).not.toHaveProperty('x-civ-render');
    // Control for the last case below: the same request with the switch on IS a shell.
  });

  it('shellModels on: the page sets the route cookie, the base does not', async () => {
    h.flags.shellModels = true;
    const { shell, base } = await both({});
    expect(shell.headers['set-cookie']).toEqual([
      'civ-shell-models=1; Path=/; Max-Age=604800; Secure; SameSite=Lax',
    ]);
    expect(base.headers).not.toHaveProperty('set-cookie');
  });

  it('kill switch on and the route cookie: a shell render, never stored at the edge', async () => {
    h.flags = { shellMaster: true, shellModels: true, shellModelsMaster: true };
    const { headers, result, appShell } = await request({
      page: shellGssp,
      cookie: `${SESSION_COOKIE}; civ-shell-models=1`,
    });
    expect(appShell).toBe(true);
    expect(result).toEqual({ props: { adsGated: true } });
    expect(headers['x-civ-render']).toBe('shell');
    // No canonical path yet, so the page URL would be the edge key: explicitly not stored.
    expect(headers['cloudflare-cdn-cache-control']).toBe('no-store');
    expect(headers['cache-tag']).toMatch(/^shell,shell-models,build-[\w-]+$/);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers).not.toHaveProperty('set-cookie');
    expect(h.authSession).not.toHaveBeenCalled();
  });
});
