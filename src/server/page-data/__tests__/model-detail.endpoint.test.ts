import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import type * as SettingsBootstrapService from '~/server/services/settings-bootstrap.service';
import type * as ServerSideHelpers from '~/server/utils/server-side-helpers';
import type * as ModelDetail from '~/server/page-data/model-detail';
import { fakeResponse } from '~/server/page-data/__tests__/image-detail.fixtures';
import {
  SHELL_MAIN_IMAGE_HEADER,
  SHELL_MAIN_IMAGE_SRCSET_HEADER,
  SHELL_PAGE_DATA_REQUIRED_KEYS,
} from '~/components/Shell/shell-page-data';
import {
  CAROUSEL_CREATOR_ID,
  CAROUSEL_IMAGES,
  carouselImage,
  firstSlideSrc,
  firstSlideSrcSet,
  NOTHING_HIDDEN,
  secondSlideSrc,
} from '~/components/Model/ModelCarousel/__tests__/model-carousel-main-image.fixtures';
import { env } from '~/env/client';
import { instrumentationRegistry } from '@civitai/telemetry/client';
import type client from 'prom-client';
import { SHELL_MAIN_IMAGE_METRIC } from '~/server/prom/shell-main-image.metrics';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

/**
 * `GET /api/page-data/models/[id]/[[...slug]]`: what the model page's static shell (dark,
 * `shellModels`) reads instead of a per-viewer render. Contracts:
 *
 *  1. FLAG — `shell-models` off ⇒ 404 after the session lookup alone: no seed and no page data read.
 *  2. DATA — the page's own resolver, with `pageData`, for the URL's id, slug and query; its 404 is a
 *     404 and its slug redirect a 409, so the shell falls back to a full render that decides.
 *  3. BODY — the members the shared shell boot requires, `adsGated` from the page's gating.
 *  4. HEADERS — `private, no-store` on every answer, errors included; the route cookie follows.
 *  5. MAIN IMAGE — the request of the page's first carousel slide for this viewer, in headers
 *     flushed before the body; none when the page would not make it.
 *
 * The resolver itself is pinned against the page in `model-page-skip-prefetch.test.ts`; here it is
 * a mock, so every assertion is about the endpoint around it.
 */

const SESSION = { user: { id: 5, username: 'lantern-viewer', isModerator: false } };
const TRPC_STATE = { queries: [{ queryKey: [['model', 'getById'], { input: { id: 4201 } }] }] };

// As in production: civitai.com is green (no mature content), civitai.red is blue and red.
vi.hoisted(() => {
  vi.stubEnv('SERVER_DOMAIN_GREEN', 'civitai.com');
  vi.stubEnv('SERVER_DOMAIN_BLUE', 'civitai.red');
  vi.stubEnv('SERVER_DOMAIN_RED', 'civitai.red');
  // A test-only country (`cf-ipcountry: ZZ`) restricted since 2020: it browses SFW only.
  vi.stubEnv('REGION_RESTRICTION_CONFIG', 'ZZ:2020-01-01');
});

const h = vi.hoisted(() => ({
  session: null as unknown,
  flags: {} as Record<string, boolean>,
  seeds: vi.fn(),
  contentSettings: vi.fn(),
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
  readBootstrapContentSettings: h.contentSettings,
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
  h.contentSettings.mockReset();
  h.contentSettings.mockImplementation(async () => ({ features: {} }));
  h.resolver.mockReset();
  h.resolver.mockImplementation(async () => PAGE);
  h.ssg.mockReset();
  h.ssg.mockImplementation(async () => ({ dehydrate: () => TRPC_STATE }));
});

function start({
  url = '/api/page-data/models/4201/lantern-glow?modelVersionId=9301',
  method = 'GET',
  cookie = '__Secure-civ-token=a.b.c; civ-shell-models=1',
  userAgent,
  host = 'civitai.com',
  country,
}: {
  url?: string;
  method?: string;
  cookie?: string;
  userAgent?: string;
  host?: string;
  /** `cf-ipcountry`, the header `getRegion` reads. */
  country?: string;
} = {}) {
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
  const headers: Record<string, string> = { host, cookie };
  if (userAgent) headers['user-agent'] = userAgent;
  if (country) headers['cf-ipcountry'] = country;
  const req = { method, url, query, headers, cookies };
  const res = fakeResponse();
  const done = handler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return { res, done };
}

async function call(args: Parameters<typeof start>[0] = {}) {
  const { res, done } = start(args);
  await done;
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
  ])('%s is a %i, private, with no page data and no seed', async (_, result, status) => {
    h.resolver.mockImplementation(async () => result);
    const { res, body, headers } = await call();
    expect(res.statusCode).toBe(status);
    expect(body).not.toHaveProperty('trpcState');
    expect(body).not.toHaveProperty('session');
    // The seeds are read in parallel with the page data, and discarded here.
    expect(body).not.toHaveProperty('following');
    expect(body).not.toHaveProperty('settings');
    expect(headers['cache-control']).toBe('private, no-store');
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
    // Known before the flush (see "flushes its headers before the body" for a later failure).
    expect(res.statusCode).toBe(500);
    expect(res.flushed).toBeUndefined();
    expect(body).not.toHaveProperty('session');
    expect(body).not.toHaveProperty('trpcState');
  });

  it('reads the seeds in parallel with the page data, not after it', async () => {
    let resolverDone = false;
    let seedsStartedBeforeResolverDone: boolean | undefined;
    const answer = h.seeds.getMockImplementation()!;
    h.seeds.mockImplementationOnce(async (...args: unknown[]) => {
      seedsStartedBeforeResolverDone = !resolverDone;
      return answer(...args);
    });
    h.resolver.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      resolverDone = true;
      return PAGE;
    });
    const { res } = await call();
    expect(res.statusCode).toBe(200);
    expect(seedsStartedBeforeResolverDone).toBe(true);
  });

  it('a non-GET is a 405 before anything is read', async () => {
    const { res } = await call({ method: 'POST' });
    expect(res.statusCode).toBe(405);
    expect(h.resolver).not.toHaveBeenCalled();
  });
});

/**
 * The page data names the request of the model page's main image — its carousel's first slide —
 * for THIS viewer, for the shell's head script to preload; nothing when the page will not make
 * that request on its first render. Expected values are the fixture's literals, which
 * `ModelCarousel.mainImageUrl.browser.test.tsx` pins the real carousel's first `<img>` to.
 */
const MODEL = {
  id: 4201,
  name: 'Lantern Glow',
  status: 'Published',
  deletedAt: null,
  mode: null,
  poi: false,
  minor: false,
  nsfw: false,
  nsfwLevel: 1,
  hasSfwFace: false,
  user: { id: CAROUSEL_CREATOR_ID },
  modelVersions: [
    { id: 9301, status: 'Published', baseModel: 'SDXL 1.0' },
    { id: 9302, status: 'Published', baseModel: 'SDXL 1.0' },
  ],
};
const FILTERS = {
  browsingLevel: sfwBrowsingLevelsFlag,
  excludedTagIds: [] as number[],
  disablePoi: false,
  disableMinor: false,
};
const mainImage = (
  overrides: Partial<{
    model: Record<string, unknown>;
    images: unknown[];
    hiddenPreferences: Record<string, unknown>;
  }> = {}
) => {
  const model = { ...MODEL, ...overrides.model };
  return {
    model,
    version: model.modelVersions[0],
    browsingLevel: FILTERS.browsingLevel,
    filters: FILTERS,
    images: overrides.images ?? CAROUSEL_IMAGES,
    hiddenPreferences: { ...NOTHING_HIDDEN, ...overrides.hiddenPreferences },
    readFailed: false,
  };
};
const withMainImage = (overrides?: Parameters<typeof mainImage>[0]) =>
  h.resolver.mockImplementation(async () => ({ ...PAGE, mainImage: mainImage(overrides) }));

const LOCATION = env.NEXT_PUBLIC_IMAGE_LOCATION;
const headerOf = (headers: Record<string, unknown>, name: string) => {
  const value = headers[name.toLowerCase()];
  return value === undefined ? undefined : decodeURIComponent(String(value));
};

// The model page renders a phone, an Android tablet and a desktop layout; the carousel sits in a
// different column on each but asks for the same 800-wide slide on all of them.
const USER_AGENTS = [
  [
    'desktop',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  ],
  [
    'phone',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  ],
  [
    'Android tablet',
    'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  ],
] as const;

describe('page-data main image preload', () => {
  it.each(USER_AGENTS)(
    '%s: the first slide’s src, header-safe, and not in the body',
    async (_, userAgent) => {
      withMainImage();
      const { res, body, headers } = await call({ userAgent });
      expect(res.statusCode).toBe(200);
      expect(headerOf(headers, SHELL_MAIN_IMAGE_HEADER)).toBe(firstSlideSrc(LOCATION));
      // The name has spaces; the raw value must still be a legal header value.
      expect(String(headers[SHELL_MAIN_IMAGE_HEADER.toLowerCase()])).toMatch(/^[\x21-\x7e]+$/);
      // No `hiDpiPreviews`: the `<img>` has no srcset, so neither does the preload.
      expect(headers[SHELL_MAIN_IMAGE_SRCSET_HEADER.toLowerCase()]).toBeUndefined();
      expect(body).not.toHaveProperty('mainImage');
    }
  );

  it.each(USER_AGENTS)(
    '%s, under hiDpiPreviews: the src and the srcset the <img> carries',
    async (_, userAgent) => {
      h.flags = { shellModels: true, hiDpiPreviews: true };
      withMainImage();
      const { headers } = await call({ userAgent });
      expect(headerOf(headers, SHELL_MAIN_IMAGE_HEADER)).toBe(firstSlideSrc(LOCATION));
      expect(headerOf(headers, SHELL_MAIN_IMAGE_SRCSET_HEADER)).toBe(firstSlideSrcSet(LOCATION));
    }
  );

  it('an image the viewer hid is not the first slide: the next one is named', async () => {
    withMainImage({ hiddenPreferences: { hiddenImages: [{ id: 4101, hidden: true }] } });
    const { headers } = await call();
    expect(headerOf(headers, SHELL_MAIN_IMAGE_HEADER)).toBe(secondSlideSrc(LOCATION));
  });

  it('a creator in a block with the viewer: none (the page is a NotFound)', async () => {
    withMainImage({
      // Community images: the block hides the creator's own images from the carousel too, so only
      // these tell the page's NotFound from an empty carousel.
      images: [carouselImage(4101, { userId: 88 }), carouselImage(4102, { userId: 88 })],
      hiddenPreferences: { blockedUsers: [{ id: CAROUSEL_CREATOR_ID, username: 'x' }] },
    });
    const { res, headers } = await call();
    expect(res.statusCode).toBe(200);
    expect(headers[SHELL_MAIN_IMAGE_HEADER.toLowerCase()]).toBeUndefined();
  });

  it.each<[string, Parameters<typeof mainImage>[0]]>([
    ['a video first slide (no <img>)', { images: [carouselImage(4101, { type: 'video' })] }],
    // Too long to autoplay, so its URL does not depend on autoplayGifs: only its type says no.
    [
      'a long video first slide (no <img>)',
      {
        images: [
          carouselImage(4101, {
            type: 'video',
            metadata: { width: 2048, height: 3072, duration: 600 },
          }),
        ],
      },
    ],
    [
      'a model its owner deleted (the page says so)',
      { model: { status: 'Deleted', deletedAt: '2026-10-01T00:00:00.000Z' } },
    ],
    // Its URL depends on the viewer's autoplayGifs setting (a short one animates by default).
    [
      'an animated first image',
      {
        images: [
          carouselImage(4101, { metadata: { width: 2048, height: 3072, duration: 3 } }),
          CAROUSEL_IMAGES[1],
        ],
      },
    ],
    // With the viewer's hidden tags on it is hidden; with them off (`disableHidden`) it is first.
    [
      'a first image with a tag the viewer hides',
      {
        images: [carouselImage(4101, { tagIds: [55] }), CAROUSEL_IMAGES[1]],
        hiddenPreferences: { hiddenTags: [{ id: 55, name: 'spiders', hidden: true }] },
      },
    ],
    ['an R-rated model on .com (the gate redirects)', { model: { nsfwLevel: 4 } }],
    ['a taken-down model (no carousel)', { model: { mode: 'TakenDown' } }],
    [
      'an audio version (its showcase may open on its songs)',
      {
        model: {
          modelVersions: [{ id: 9301, status: 'Published', baseModel: 'ACE Audio' }],
        },
      },
    ],
    ['a POI model, to anyone but its creator', { model: { poi: true } }],
    ['no carousel images', { images: [] }],
  ])('none for %s', async (_, overrides) => {
    withMainImage(overrides);
    const { res, headers } = await call();
    expect(res.statusCode).toBe(200);
    expect(headers[SHELL_MAIN_IMAGE_HEADER.toLowerCase()]).toBeUndefined();
    expect(headers[SHELL_MAIN_IMAGE_SRCSET_HEADER.toLowerCase()]).toBeUndefined();
  });

  it('an R-rated first image on .red: none, as the viewer’s blur settings decide it', async () => {
    h.flags = { shellModels: true, canViewNsfw: true };
    const level = sfwBrowsingLevelsFlag | 4; // PG, PG13 and R
    h.resolver.mockImplementation(async () => ({
      ...PAGE,
      mainImage: {
        ...mainImage({ images: [carouselImage(4101, { nsfwLevel: 4 }), CAROUSEL_IMAGES[1]] }),
        browsingLevel: level,
        filters: { ...FILTERS, browsingLevel: level },
      },
    }));
    const { headers } = await call();
    expect(headers[SHELL_MAIN_IMAGE_HEADER.toLowerCase()]).toBeUndefined();
  });

  // The preload rule for NSFW first slides, from civitai#13152: sent only when the viewer's own
  // settings leave the slide unblurred (green domain, restricted region and unread settings withhold).
  describe('an NSFW first image, by the viewer’s blur settings', () => {
    const R = 4;
    const X = 8;
    const browsed = sfwBrowsingLevelsFlag | R; // PG, PG13 and R
    // The carousel keeps `slideLevel` (its filter is not under test): only the guard decides.
    const withRatedFirst = (slideLevel: number) => {
      h.flags = { shellModels: true, canViewNsfw: true };
      const carouselLevel = browsed | slideLevel;
      h.resolver.mockImplementation(async () => ({
        ...PAGE,
        mainImage: {
          ...mainImage({
            images: [carouselImage(4101, { nsfwLevel: slideLevel }), CAROUSEL_IMAGES[1]],
          }),
          browsingLevel: carouselLevel,
          filters: { ...FILTERS, browsingLevel: carouselLevel },
        },
      }));
    };
    const VIEWER = { ...SESSION.user, showNsfw: true, blurNsfw: true, browsingLevel: browsed };
    const settingsRead = (settings: Record<string, unknown> | undefined) =>
      h.contentSettings.mockImplementation(async () => settings);
    const mainImageHeader = async (host = 'civitai.red', country?: string) => {
      const { headers } = await call({ host, country });
      return headerOf(headers, SHELL_MAIN_IMAGE_HEADER);
    };

    it('R, blur off and R browsed (settings), on .red: the first slide is named', async () => {
      h.session = { user: VIEWER };
      settingsRead({ blurNsfw: false, showNsfw: true });
      withRatedFirst(R);
      expect(await mainImageHeader()).toBe(firstSlideSrc(LOCATION));
    });

    it('X, blur off but X not browsed: none', async () => {
      h.session = { user: VIEWER };
      settingsRead({ blurNsfw: false, showNsfw: true });
      withRatedFirst(X);
      expect(await mainImageHeader()).toBeUndefined();
    });

    it('X, blur off and X browsed: the first slide is named', async () => {
      h.session = { user: { ...VIEWER, browsingLevel: browsed | X } };
      settingsRead({ blurNsfw: false, showNsfw: true });
      withRatedFirst(X);
      expect(await mainImageHeader()).toBe(firstSlideSrc(LOCATION));
    });

    it('blur on (settings), though the session says off: none', async () => {
      h.session = { user: { ...VIEWER, blurNsfw: false } };
      settingsRead({ blurNsfw: true, showNsfw: true });
      withRatedFirst(R);
      expect(await mainImageHeader()).toBeUndefined();
    });

    it('NSFW off (settings), though the session says on: none', async () => {
      h.session = { user: VIEWER };
      settingsRead({ blurNsfw: false, showNsfw: false });
      withRatedFirst(R);
      expect(await mainImageHeader()).toBeUndefined();
    });

    it('settings unread (failed or past the deadline): none, though the session says blur off', async () => {
      h.session = { user: { ...VIEWER, blurNsfw: false } };
      settingsRead(undefined);
      withRatedFirst(R);
      expect(await mainImageHeader()).toBeUndefined();
    });

    it('on green (no mature content) a viewer with blur off still blurs: none', async () => {
      h.session = { user: VIEWER };
      settingsRead({ blurNsfw: false, showNsfw: true });
      withRatedFirst(R);
      expect(await mainImageHeader('civitai.com')).toBeUndefined();
    });

    it('in a restricted region (SFW only), blur off and R browsed: none', async () => {
      h.session = { user: VIEWER };
      settingsRead({ blurNsfw: false, showNsfw: true });
      withRatedFirst(R);
      expect(await mainImageHeader('civitai.red', 'ZZ')).toBeUndefined();
    });

    it('a moderator in that region is not restricted: the first slide is named', async () => {
      h.session = { user: { ...VIEWER, isModerator: true } };
      settingsRead({ blurNsfw: false, showNsfw: true });
      withRatedFirst(R);
      expect(await mainImageHeader('civitai.red', 'ZZ')).toBe(firstSlideSrc(LOCATION));
    });

    it('control: the same viewer outside the region is named', async () => {
      h.session = { user: VIEWER };
      settingsRead({ blurNsfw: false, showNsfw: true });
      withRatedFirst(R);
      expect(await mainImageHeader('civitai.red', 'US')).toBe(firstSlideSrc(LOCATION));
    });

    it('reads the settings once, and hands that read to the seeds the body is built from', async () => {
      h.session = { user: VIEWER };
      withRatedFirst(R);
      await call({ host: 'civitai.red' });
      expect(h.contentSettings).toHaveBeenCalledTimes(1);
      expect(h.contentSettings).toHaveBeenCalledWith(SESSION.user.id);
      expect(h.seeds.mock.calls[0]?.[3]?.contentSettings).toBe(
        h.contentSettings.mock.results[0]?.value
      );
    });
  });

  it('an R-rated first image on .com is not in the carousel: the next one is named', async () => {
    withMainImage({ images: [carouselImage(4101, { nsfwLevel: 4 }), CAROUSEL_IMAGES[1]] });
    const { headers } = await call();
    expect(headerOf(headers, SHELL_MAIN_IMAGE_HEADER)).toBe(secondSlideSrc(LOCATION));
  });

  it('a first image with a tag the viewer lists but does not hide: the first slide', async () => {
    // No hidden tag, so `disableHidden` cannot change the first slide (one pass decides it).
    withMainImage({
      images: [carouselImage(4101, { tagIds: [55] }), CAROUSEL_IMAGES[1]],
      hiddenPreferences: { hiddenTags: [{ id: 55, name: 'spiders', hidden: false }] },
    });
    const { headers } = await call();
    expect(headerOf(headers, SHELL_MAIN_IMAGE_HEADER)).toBe(firstSlideSrc(LOCATION));
  });

  it('control for "none": the same fixture with nothing changed names the first slide', async () => {
    withMainImage({});
    const { headers } = await call();
    expect(headerOf(headers, SHELL_MAIN_IMAGE_HEADER)).toBe(firstSlideSrc(LOCATION));
  });
});

/**
 * EARLY HEADERS, as the image page's endpoint: the main image is in headers the endpoint FLUSHES
 * as soon as the page data is resolved — before the bootstrap seeds (held open here) are read — so
 * the shell's head script can start the image while the body is still being computed.
 */
describe('page-data flushes its headers before the body', () => {
  function holdSeeds() {
    let release!: () => void;
    let fail!: (e: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    const answer = h.seeds.getMockImplementation();
    if (!answer) throw new Error('no seeds implementation to hold');
    h.seeds.mockImplementationOnce(async (...args: unknown[]) => {
      await gate;
      return answer(...args);
    });
    return { release, fail };
  }

  async function untilFlushed(res: ReturnType<typeof fakeResponse>) {
    for (let i = 0; i < 200 && !res.events.includes('flush'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(res.events).toContain('flush');
  }

  const flushed = (res: ReturnType<typeof fakeResponse>, name: string) =>
    res.flushed?.headers[name.toLowerCase()];

  it('flushes the main image, private no-store and the route cookie while the seeds are pending', async () => {
    withMainImage();
    const seeds = holdSeeds();
    const { res, done } = start();
    await untilFlushed(res);

    expect(h.seeds).toHaveBeenCalledTimes(1);
    expect(res.writableEnded).toBe(false);
    expect(res.flushed?.statusCode).toBe(200);
    expect(decodeURIComponent(String(flushed(res, SHELL_MAIN_IMAGE_HEADER)))).toBe(
      firstSlideSrc(LOCATION)
    );
    expect(flushed(res, 'cache-control')).toBe('private, no-store');
    expect(String(flushed(res, 'content-type'))).toMatch(/^application\/json/);
    expect(([] as unknown[]).concat(flushed(res, 'set-cookie') ?? []).map(String)).toEqual([
      'civ-shell-models=1; Path=/; Max-Age=604800; Secure; SameSite=Lax',
    ]);

    seeds.release();
    await done;
    expect(res.events).toEqual(['flush', 'end']);
    const body = JSON.parse(res.wire!);
    for (const key of SHELL_PAGE_DATA_REQUIRED_KEYS) expect(body, key).toHaveProperty(key);
    expect(body.trpcState).toEqual(TRPC_STATE);
  });

  it('a shared-cache header written before the flush does not go out with it', async () => {
    h.resolver.mockImplementation(
      async (args: { ctx: { res: { setHeader: (name: string, value: string) => void } } }) => {
        args.ctx.res.setHeader('Cache-Control', 'public, s-maxage=300');
        return { ...PAGE, mainImage: mainImage() };
      }
    );
    const seeds = holdSeeds();
    const { res, done } = start();
    await untilFlushed(res);
    // Positive control: it was written onto this response before the flush.
    expect(res.headerWrites).toContainEqual(['cache-control', 'public, s-maxage=300']);
    expect(flushed(res, 'cache-control')).toBe('private, no-store');
    seeds.release();
    await done;
  });

  it('a 404 is not flushed early and names no main image', async () => {
    h.resolver.mockImplementation(async () => ({ notFound: true }));
    const { res } = await call();
    expect(res.statusCode).toBe(404);
    expect(res.events).toEqual(['end']);
    expect(res.flushed).toBeUndefined();
    expect(res.getHeader(SHELL_MAIN_IMAGE_HEADER)).toBeUndefined();
  });

  it('a failure after the flush ends the 200 with no body', async () => {
    withMainImage();
    const seeds = holdSeeds();
    const { res, done } = start();
    await untilFlushed(res);
    seeds.fail(new Error('bootstrap seeds failed late'));
    await done;
    expect(res.flushed?.statusCode).toBe(200);
    expect(res.events).toEqual(['flush', 'end']);
    expect(res.wire).toBeUndefined();
  });
});

/**
 * Every 200 counts whether the main image was named and, if not, why — so a read-back that broke
 * (`read_failed`) is told apart from the conservative "none" outcomes; its outcome set is pinned.
 */
describe('page-data main image outcome metric', () => {
  type Row = { value: number; labels: Record<string, string> };
  const counter = () =>
    instrumentationRegistry.getSingleMetric(SHELL_MAIN_IMAGE_METRIC) as
      | client.Counter<string>
      | undefined;
  const outcomes = async () => ((await counter()?.get())?.values ?? []) as Row[];
  beforeEach(() => counter()?.reset());

  it.each<[string, () => void, string, string?]>([
    ['the first slide named', () => withMainImage(), 'sent'],
    [
      'an R-rated first image on .red',
      () => {
        h.flags = { shellModels: true, canViewNsfw: true };
        const level = sfwBrowsingLevelsFlag | 4;
        h.resolver.mockImplementation(async () => ({
          ...PAGE,
          mainImage: {
            ...mainImage({ images: [carouselImage(4101, { nsfwLevel: 4 })] }),
            browsingLevel: level,
            filters: { ...FILTERS, browsingLevel: level },
          },
        }));
      },
      'nsfw',
    ],
    [
      'a read-back that found nothing',
      () =>
        h.resolver.mockImplementation(async () => ({
          ...PAGE,
          mainImage: { ...mainImage(), images: null, readFailed: true },
        })),
      'read_failed',
    ],
    [
      'unreadable hidden preferences',
      () =>
        h.resolver.mockImplementation(async () => ({
          ...PAGE,
          mainImage: { ...mainImage(), hiddenPreferences: null, readFailed: true },
        })),
      'read_failed',
    ],
    [
      'a first image only some hidden-tag settings hide',
      () =>
        withMainImage({
          images: [carouselImage(4101, { tagIds: [55] }), CAROUSEL_IMAGES[1]],
          hiddenPreferences: { hiddenTags: [{ id: 55, name: 'spiders', hidden: true }] },
        }),
      'hidden_setting',
    ],
    ['an R-rated model on .com', () => withMainImage({ model: { nsfwLevel: 4 } }), 'gated'],
    [
      'an R-rated first image on .red, for a viewer who does not blur R',
      () => {
        h.flags = { shellModels: true, canViewNsfw: true };
        const level = sfwBrowsingLevelsFlag | 4;
        h.session = {
          user: { ...SESSION.user, showNsfw: true, blurNsfw: false, browsingLevel: level },
        };
        h.contentSettings.mockImplementation(async () => ({ blurNsfw: false, showNsfw: true }));
        h.resolver.mockImplementation(async () => ({
          ...PAGE,
          mainImage: {
            ...mainImage({ images: [carouselImage(4101, { nsfwLevel: 4 })] }),
            browsingLevel: level,
            filters: { ...FILTERS, browsingLevel: level },
          },
        }));
      },
      'sent',
      'civitai.red',
    ],
  ])('%s counts once as %s', async (_, arrange, outcome, host) => {
    arrange();
    await call({ host });
    expect(await outcomes()).toEqual([
      { value: 1, labels: { route: '/models/[id]/[[...slug]]', outcome } },
    ]);
  });

  it('a 404 is not counted', async () => {
    h.resolver.mockImplementation(async () => ({ notFound: true }));
    await call();
    expect(await outcomes()).toEqual([]);
  });
});
