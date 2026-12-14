import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import type * as SettingsBootstrapService from '~/server/services/settings-bootstrap.service';
import type * as ServerSideHelpers from '~/server/utils/server-side-helpers';
import type * as ModelDetail from '~/server/page-data/model-detail';
import { fakeResponse } from '~/server/page-data/__tests__/image-detail.fixtures';
import { SHELL_PAGE_DATA_REQUIRED_KEYS } from '~/components/Shell/shell-page-data';

/**
 * `GET /api/page-data/models/[id]/[[...slug]]`: what the model page's static shell (dark,
 * `shellModels`) reads instead of a per-viewer render. Contracts:
 *
 *  1. FLAG — `shell-models` off ⇒ 404 after the session lookup alone: no seed and no page data read.
 *  2. DATA — the page's own resolver, with `pageData`, for the URL's id, slug and query; its 404 is a
 *     404 and its slug redirect a 409, so the shell falls back to a full render that decides.
 *  3. BODY — the members the shared shell boot requires, `adsGated` from the page's gating.
 *  4. HEADERS — `private, no-store` on every answer, errors included; the route cookie follows.
 *
 * The resolver itself is pinned against the page in `model-page-skip-prefetch.test.ts`; here it is
 * a mock, so every assertion is about the endpoint around it.
 */

const SESSION = { user: { id: 5, username: 'lantern-viewer', isModerator: false } };
const TRPC_STATE = { queries: [{ queryKey: [['model', 'getById'], { input: { id: 4201 } }] }] };

const h = vi.hoisted(() => ({
  session: null as unknown,
  flags: {} as Record<string, boolean>,
  seeds: vi.fn(),
  resolver: vi.fn(),
  ssg: vi.fn(),
}));

vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () => h.session),
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlagsAsync: vi.fn(async () => ({ ...h.flags })),
  getFliptGatedEligibility: vi.fn(() => ({})),
}));
vi.mock('~/server/services/settings-bootstrap.service', async (importOriginal) => ({
  ...(await importOriginal<typeof SettingsBootstrapService>()),
  resolveSettingsBootstrapSeeds: h.seeds,
}));
vi.mock('~/server/utils/server-side-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof ServerSideHelpers>()),
  getServerProxySSGHelpers: h.ssg,
}));
vi.mock('~/server/page-data/model-detail', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelDetail>()),
  resolveModelDetailPageData: h.resolver,
}));

const handler = (await import('~/pages/api/page-data/models/[id]/[[...slug]]')).default;

let previousBaseUrl: string | undefined;
beforeAll(() => {
  previousBaseUrl = process.env.NEXTAUTH_URL_INTERNAL;
  process.env.NEXTAUTH_URL_INTERNAL = 'http://bootstrap.test:3000';
});
afterAll(() => {
  if (previousBaseUrl === undefined) delete process.env.NEXTAUTH_URL_INTERNAL;
  else process.env.NEXTAUTH_URL_INTERNAL = previousBaseUrl;
});

const PAGE = {
  props: { id: 4201, initialMobile: false, deferredSsr: true },
  gating: { contentNsfwLevel: 1, nsfw: false },
  suppressAds: false,
};

beforeEach(() => {
  h.session = SESSION;
  h.flags = { shellModels: true };
  h.seeds.mockReset();
  h.seeds.mockImplementation(async () => ({
    settings: { features: {}, chat: { muteSounds: true, acknowledged: true } },
    tosMeta: null,
    announcements: null,
    following: [1, 2],
    browsingSettingsAddons: null,
    liveNow: false,
    navBanners: null,
    siteAlerts: null,
    eventSeeds: null,
  }));
  h.resolver.mockReset();
  h.resolver.mockImplementation(async () => PAGE);
  h.ssg.mockReset();
  h.ssg.mockImplementation(async () => ({ dehydrate: () => TRPC_STATE }));
});

async function call({
  url = '/api/page-data/models/4201/lantern-glow?modelVersionId=9301',
  method = 'GET',
  cookie = '__Secure-civ-token=a.b.c; civ-shell-models=1',
}: { url?: string; method?: string; cookie?: string } = {}) {
  const [path, search] = url.split('?');
  const [, , , , id, ...slug] = path!.split('/');
  const query: Record<string, unknown> = { id, ...(slug.length ? { slug } : {}) };
  for (const [k, v] of new URLSearchParams(search ?? '')) query[k] = v;
  // As Next parses them: `req.cookies` is what the cookie helpers read.
  const cookies = Object.fromEntries(
    cookie
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)])
  );
  const req = { method, url, query, headers: { host: 'civitai.com', cookie }, cookies };
  const res = fakeResponse();
  await handler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  const body = res.wire === undefined ? undefined : JSON.parse(res.wire);
  return { res, body, headers: res.getHeaders() as Record<string, unknown> };
}

const setCookies = (headers: Record<string, unknown>) =>
  ([] as unknown[]).concat(headers['set-cookie'] ?? []).map(String);

describe('shell-models off', () => {
  it('404, private, and reads no seed and no page data', async () => {
    h.flags = { shellImages: true };
    const { res, headers } = await call();
    expect(res.statusCode).toBe(404);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(h.seeds).not.toHaveBeenCalled();
    expect(h.ssg).not.toHaveBeenCalled();
    expect(h.resolver).not.toHaveBeenCalled();
    // The viewer stops being considered for the shell.
    expect(setCookies(headers)).toEqual([
      'civ-shell-models=; Path=/; Max-Age=0; Secure; SameSite=Lax',
    ]);
  });
});

describe('shell-models on', () => {
  it('runs the page resolver in page-data mode for the URL', async () => {
    await call();
    expect(h.resolver).toHaveBeenCalledTimes(1);
    const args = h.resolver.mock.calls[0]![0] as {
      pageData: boolean;
      session: unknown;
      features: Record<string, boolean>;
      ctx: { params: unknown; query: Record<string, unknown> };
    };
    expect(args.pageData).toBe(true);
    expect(args.session).toEqual(SESSION);
    expect(args.features.shellModels).toBe(true);
    expect(args.ctx.params).toEqual({ id: '4201', slug: ['lantern-glow'] });
    expect(args.ctx.query).toMatchObject({ id: '4201', modelVersionId: '9301' });
  });

  it('a 200 with every member the shell boot requires, private, the cookie refreshed', async () => {
    const { res, body, headers } = await call();
    expect(res.statusCode).toBe(200);
    for (const key of SHELL_PAGE_DATA_REQUIRED_KEYS) expect(body, key).toHaveProperty(key);
    expect(body.session).toEqual(SESSION);
    expect(body.trpcState).toEqual(TRPC_STATE);
    expect(body.adsGated).toBe(false);
    expect(body.following).toEqual([1, 2]);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(setCookies(headers)).toEqual([
      'civ-shell-models=1; Path=/; Max-Age=604800; Secure; SameSite=Lax',
    ]);
  });

  it('adsGated follows the page: an unpublished model suppresses ads', async () => {
    h.resolver.mockImplementation(async () => ({ ...PAGE, suppressAds: true }));
    const { body } = await call();
    expect(body.adsGated).toBe(true);
  });

  it.each<[string, unknown, number]>([
    ['a 404 page', { notFound: true }, 404],
    ['a slug redirect', { redirect: { destination: '/models/4201/x', permanent: true } }, 409],
  ])('%s is a %i, private, with no page data and no seed read', async (_, result, status) => {
    h.resolver.mockImplementation(async () => result);
    const { res, body, headers } = await call();
    expect(res.statusCode).toBe(status);
    expect(body).not.toHaveProperty('trpcState');
    expect(body).not.toHaveProperty('session');
    expect(headers['cache-control']).toBe('private, no-store');
    // The bootstrap seeds are read only for a page that renders.
    expect(h.seeds).not.toHaveBeenCalled();
  });

  it('a failure is a 500, private', async () => {
    h.resolver.mockImplementation(async () => {
      throw new Error('db down');
    });
    const { res, body, headers } = await call();
    expect(res.statusCode).toBe(500);
    expect(headers['cache-control']).toBe('private, no-store');
    expect(body).not.toHaveProperty('session');
    expect(body).not.toHaveProperty('trpcState');
  });

  it('a failed bootstrap is a 500, not a body without it', async () => {
    h.seeds.mockImplementation(async () => {
      throw new Error('seeds failed');
    });
    const { res, body } = await call();
    expect(res.statusCode).toBe(500);
    expect(body).not.toHaveProperty('session');
    expect(body).not.toHaveProperty('trpcState');
  });

  it('a non-GET is a 405 before anything is read', async () => {
    const { res } = await call({ method: 'POST' });
    expect(res.statusCode).toBe(405);
    expect(h.resolver).not.toHaveBeenCalled();
  });
});
