import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ModelVersionService from '~/server/services/model-version.service';
import type * as CommonService from '~/server/services/common.service';
import type * as SystemCache from '~/server/services/system-cache';
import {
  SSR_PREFETCH_COHORT_REQ_KEY,
  SSR_PREFETCH_ROUTE_REQ_KEY,
} from '~/shared/constants/ssr-prefetch-cohort.constants';
import { BOT_CACHE_REQ_KEY } from '~/shared/constants/bot-cache.constants';
import * as F from './model-page-fixture';

/**
 * The model page's `getServerSideProps` under `ssrSignedInSkipPrefetch`.
 *
 * `createServerSideProps` is replaced by one that hands back the page's own resolver, which is then
 * driven with a recording `ssg` helper, as in `model-page-defer-prefetch.test.ts` — so every
 * assertion is over exactly the calls the resolver makes and exactly what it returns.
 *
 * - Flag ON + signed in: only `model.getById` (the data the 404, slug redirect, ad gating and
 *   `<head>` need) and `hiddenPreferences.getHidden` (a blocked creator's page is NotFound on the
 *   server); the page gets `deferredSsr: true`.
 * - Flag OFF, or anonymous, a verified bot, a bot-cache candidate or a `/_next/data` request: the
 *   full prefetch set, `deferredSsr: false`.
 * - Every 404 and redirect outcome is the same literal result in every arm.
 */

const m = vi.hoisted(() => ({
  version: null as null | Record<string, unknown>,
  hasAccess: true,
  malformedAddons: false,
}));

vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: ({ resolver }: { resolver: unknown }) => resolver,
}));
vi.mock('~/server/services/model-version.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelVersionService>()),
  getDefaultModelVersion: async () => m.version,
}));
vi.mock('~/server/services/common.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CommonService>()),
  hasEntityAccess: async ({ entityIds }: { entityIds: number[] }) =>
    entityIds.map((entityId) => ({ entityId, hasAccess: m.hasAccess })),
}));
// The carousel prefetch's filters come from the real `getServerImageQueryFilters`, over the
// default addon list `_app` and the client provider also use, so the input it records is the one
// production sends (`CAROUSEL_SERVER_INPUT`). `malformedAddons` hands it a stored payload that is
// not a list (nothing validates it), so resolving the addons throws inside the prefetch.
vi.mock('~/server/services/system-cache', async (importOriginal) => {
  const { DEFAULT_BROWSING_SETTINGS_ADDONS } = await import(
    '~/shared/constants/browsing-settings-addons'
  );
  return {
    ...(await importOriginal<typeof SystemCache>()),
    getBrowsingSettingAddons: async () =>
      m.malformedAddons ? { entries: 'not a list' } : DEFAULT_BROWSING_SETTINGS_ADDONS,
  };
});

const { getServerSideProps } = await import('~/pages/models/[id]/[[...slug]]');
const { resolveModelDetailPageData } = await import('~/server/page-data/model-detail');

const PUBLIC_VERSION = {
  id: F.VERSION_IDS[0],
  status: 'Published',
  availability: 'Public',
  trainingStatus: null,
  model: { id: F.MODEL_ID, userId: F.CREATOR_ID, availability: 'Public' },
};

const SLUG = 'lantern-glow-portrait-lora';
const SIGNED_IN = { user: { id: 5, username: 'lantern-viewer', isModerator: false } };

type Call = { proc: string; method: string; input: unknown };
type GetById = 'model' | 'not-found';

/** What the recording `ssg`'s cache answers when the resolver reads a prefetch back. */
const CACHED_CAROUSEL = F.IMAGES.slice(0, 3);
const CACHED_HIDDEN = { hiddenImages: [], hiddenTags: [], hiddenUsers: [], blockedUsers: [] };

/** What a prefetch of each procedure leaves in the recording `ssg`'s cache. */
const PREFETCHED: Record<string, unknown> = {
  'image.getInfinite': { pages: [{ items: CACHED_CAROUSEL }] },
  'hiddenPreferences.getHidden': CACHED_HIDDEN,
};

/**
 * An `ssg` helper that records every `<router>.<procedure>.<method>(input)` call. Like the real
 * helpers, a prefetch stores its answer (`PREFETCHED`) in the cache under its FULL query key —
 * procedure and input — and `queryClient.getQueryData` answers only that exact key, so a read-back
 * under any other key finds nothing. `storedKeyDrift` makes every prefetch store under a key that
 * differs from the one `queryOptions`/`infiniteQueryOptions` build, to prove that.
 */
function recordingSsg(
  calls: Call[],
  getById: GetById,
  model: unknown = F.MODEL,
  { storedKeyDrift = false }: { storedKeyDrift?: boolean } = {}
) {
  const keyOf = (proc: string, input?: unknown) => [proc, input ?? null];
  const cache = new Map<string, unknown>();
  const store = (proc: string, input: unknown) => {
    if (!(proc in PREFETCHED)) return;
    const key = keyOf(proc, storedKeyDrift ? { drift: true, input: input ?? null } : input);
    cache.set(JSON.stringify(key), PREFETCHED[proc]);
  };
  const queryClient = {
    getQueryData: (key: unknown) => cache.get(JSON.stringify(key)),
  };
  return new Proxy(
    {},
    {
      get: (_t, router: string) =>
        router === 'queryClient'
          ? queryClient
          : new Proxy(
              {},
              {
                get: (_t2, proc: string) => ({
                  fetch: async (input: unknown) => {
                    calls.push({ proc: `${router}.${proc}`, method: 'fetch', input });
                    if (router === 'model' && proc === 'getById') {
                      if (getById === 'not-found') throw { code: 'NOT_FOUND' };
                      return model;
                    }
                    return null;
                  },
                  prefetch: async (input: unknown) => {
                    calls.push({ proc: `${router}.${proc}`, method: 'prefetch', input });
                    store(`${router}.${proc}`, input);
                  },
                  prefetchInfinite: async (input: unknown) => {
                    calls.push({ proc: `${router}.${proc}`, method: 'prefetchInfinite', input });
                    store(`${router}.${proc}`, input);
                  },
                  queryOptions: (input?: unknown) => ({
                    queryKey: keyOf(`${router}.${proc}`, input),
                  }),
                  infiniteQueryOptions: (input: unknown) => ({
                    queryKey: keyOf(`${router}.${proc}`, input),
                  }),
                }),
              }
            ),
    }
  );
}

type Viewer = 'signed-in' | 'anonymous';

async function run({
  flag,
  viewer = 'signed-in',
  slug = [SLUG],
  query = {},
  headers = {},
  reqMarks = {},
  url = `/models/${F.MODEL_ID}/${SLUG}`,
  getById = 'model',
  id = String(F.MODEL_ID),
  pageData = false,
  hero = false,
  bareInPlace = false,
  model,
  storedKeyDrift = false,
}: {
  flag: boolean;
  viewer?: Viewer;
  /** `null`: the bare-id URL, with no slug segment. */
  slug?: string[] | null;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  /** Properties `_app` sets on the request before getServerSideProps runs. */
  reqMarks?: Record<string, unknown>;
  url?: string;
  getById?: GetById;
  id?: string;
  /** Drive the shared resolver as the static shell's page-data endpoint does. */
  pageData?: boolean;
  /** `ssrModelShellHero`. */
  hero?: boolean;
  /** `modelBareUrlInPlace`. */
  bareInPlace?: boolean;
  /** What `model.getById` returns (default `F.MODEL`). */
  model?: unknown;
  /** See `recordingSsg`. */
  storedKeyDrift?: boolean;
}) {
  const calls: Call[] = [];
  const req: Record<string, unknown> = { url, headers, ...reqMarks };
  const resolver = (pageData
    ? (args: Parameters<typeof resolveModelDetailPageData>[0]) =>
        resolveModelDetailPageData({ ...args, pageData: true })
    : getServerSideProps) as unknown as (args: unknown) => Promise<unknown>;
  const result = await resolver({
    ssg: recordingSsg(calls, getById, model, { storedKeyDrift }),
    ctx: {
      params: { id, slug: slug ?? undefined },
      query: { id, ...(slug ? { slug } : {}), ...query },
      req,
      res: {},
    },
    session: viewer === 'signed-in' ? SIGNED_IN : null,
    features: {
      ssrSignedInSkipPrefetch: flag,
      ...(hero ? { ssrModelShellHero: true } : {}),
      ...(bareInPlace ? { modelBareUrlInPlace: true } : {}),
    },
  });
  return {
    result,
    calls,
    procs: calls.map((c) => `${c.method} ${c.proc}`).sort(),
    cohort: req[SSR_PREFETCH_COHORT_REQ_KEY],
    route: req[SSR_PREFETCH_ROUTE_REQ_KEY],
  };
}

// No `common.getEntityAccess`: `F.MODEL`'s versions have no paid-access gate, and it is prefetched
// only behind a live one (`model-page-entity-access-prefetch.test.ts`).
const FULL_SIGNED_IN = [
  'fetch model.getById',
  'prefetch blocks.listForModel',
  'prefetch hiddenPreferences.getHidden',
  'prefetch model.getCollectionShowcase',
  'prefetch resourceReview.getUserResourceReview',
  'prefetch user.getCreator',
  'prefetch user.getEngagedModelVersions',
  'prefetchInfinite image.getInfinite',
];
// The anonymous set has no per-user queries.
const FULL_ANONYMOUS = FULL_SIGNED_IN.filter(
  (p) =>
    p !== 'prefetch resourceReview.getUserResourceReview' &&
    p !== 'prefetch user.getEngagedModelVersions'
);

// The static shell's page data: the `skip` arm's two, and the carousel the shell renders.
const PAGE_DATA_PROCS = [
  'fetch model.getById',
  'prefetch hiddenPreferences.getHidden',
  'prefetchInfinite image.getInfinite',
];
const withoutMainImage = (result: unknown) => {
  const { mainImage: _, ...rest } = result as Record<string, unknown>;
  return rest;
};

const page = (deferredSsr: boolean) => ({
  props: { id: F.MODEL_ID, initialMobile: false, deferredSsr },
  gating: { contentNsfwLevel: 1, nsfw: false },
  suppressAds: false,
});

beforeEach(() => {
  m.version = PUBLIC_VERSION;
  m.hasAccess = true;
  m.malformedAddons = false;
});

describe('model page getServerSideProps — ssrSignedInSkipPrefetch', () => {
  it('ON + signed in: only model.getById and the hidden preferences, and the page renders its shell', async () => {
    const { result, procs, cohort, route } = await run({ flag: true });

    expect(procs).toEqual(['fetch model.getById', 'prefetch hiddenPreferences.getHidden']);
    expect(result).toEqual(page(true));
    expect(cohort).toBe('skip');
    expect(route).toBe('/models/[id]/[[...slug]]');
  });

  it('OFF + signed in: the full prefetch set, unchanged', async () => {
    const { result, procs, cohort } = await run({ flag: false });

    expect(procs).toEqual(FULL_SIGNED_IN);
    expect(result).toEqual(page(false));
    expect(cohort).toBe('full');
  });

  it.each([false, true])('anonymous (flag %s): the full anonymous prefetch set', async (flag) => {
    const { result, procs, cohort } = await run({ flag, viewer: 'anonymous' });

    expect(procs).toEqual(FULL_ANONYMOUS);
    expect(result).toEqual(page(false));
    expect(cohort).toBeUndefined();
  });

  it('ON + signed in, but a verified bot: the full prefetch set', async () => {
    const { result, procs, cohort } = await run({
      flag: true,
      headers: { 'x-civitai-verified-bot': 'googlebot' },
    });

    expect(procs).toEqual(FULL_SIGNED_IN);
    expect(result).toEqual(page(false));
    expect(cohort).toBeUndefined();
  });

  it('ON + signed in, but a bot-cache candidate: the full prefetch set', async () => {
    const { result, procs, cohort } = await run({
      flag: true,
      reqMarks: { [BOT_CACHE_REQ_KEY]: 'models' },
    });

    expect(procs).toEqual(FULL_SIGNED_IN);
    expect(result).toEqual(page(false));
    expect(cohort).toBeUndefined();
  });

  it('ON + signed in, but a /_next/data request: never in the trial', async () => {
    const { result, procs, cohort } = await run({
      flag: true,
      url: `/_next/data/build-id/models/${F.MODEL_ID}/${SLUG}.json`,
    });

    expect(procs).toEqual(FULL_SIGNED_IN);
    expect(result).toEqual(page(false));
    expect(cohort).toBeUndefined();
  });
});

/**
 * `ssrModelShellHero`: the `skip` arm's shell renders the carousel, so it also prefetches the
 * carousel's image list — under exactly the full render's input, so the client finds it in the
 * cache — and tells the page so. It changes nothing outside the `skip` arm.
 */
describe('model page getServerSideProps — ssrModelShellHero', () => {
  it('ON + skip + signed in: model.getById, the hidden preferences and the carousel images; the page renders its hero shell', async () => {
    const { result, procs, cohort } = await run({ flag: true, hero: true });

    expect(procs).toEqual([
      'fetch model.getById',
      'prefetch hiddenPreferences.getHidden',
      'prefetchInfinite image.getInfinite',
    ]);
    expect(result).toEqual({
      ...page(true),
      props: { ...page(true).props, shellHero: true },
    });
    expect(cohort).toBe('skip');
  });

  it("the shell prefetches the carousel with the full render's exact input", async () => {
    const shell = (await run({ flag: true, hero: true })).calls;
    const full = (await run({ flag: false })).calls;
    const images = (calls: Call[]) => calls.filter((c) => c.proc === 'image.getInfinite');

    expect(images(shell)).toHaveLength(1);
    expect(images(shell)).toEqual(images(full));
    // The whole input, filters included, as a literal: the shell-hero harness seeds the client
    // cache under the key built from this alone, and asserts the client never asks for it again.
    expect(images(shell)[0].input).toEqual(F.CAROUSEL_SERVER_INPUT);
  });

  it('prefetches the image carousel an audio version asks for, without its songs', async () => {
    const model = {
      ...F.MODEL,
      modelVersions: F.MODEL.modelVersions.map((v) => ({ ...v, baseModel: 'ACE Audio' })),
    };
    const { calls } = await run({ flag: false, model });
    expect(calls.find((c) => c.proc === 'image.getInfinite')?.input).toEqual({
      ...F.CAROUSEL_SERVER_INPUT,
      types: ['image', 'video'],
    });
  });

  // An error anywhere in the carousel prefetch (here the addons/filters step, before
  // `prefetchImageInfiniteForSsr`) must not fail getServerSideProps: the page renders, and the
  // client fetches the carousel itself.
  it.each([
    ['ON + skip, hero shell', { flag: true, hero: true }, { shellHero: true as const }, true],
    ['OFF, full render', { flag: false }, {}, false],
  ])(
    'a carousel prefetch that throws before the query (%s) still renders the page',
    async (_, args, extraProps, deferredSsr) => {
      m.malformedAddons = true;
      const { result, procs } = await run(args);

      expect(procs).not.toContain('prefetchInfinite image.getInfinite');
      expect(result).toEqual({
        ...page(deferredSsr),
        props: { ...page(deferredSsr).props, ...extraProps },
      });
    }
  );

  it('OFF (the trial off): the full prefetch set and props, as without it', async () => {
    const { result, procs, cohort } = await run({ flag: false, hero: true });

    expect(procs).toEqual(FULL_SIGNED_IN);
    expect(result).toEqual(page(false));
    expect(cohort).toBe('full');
  });

  it('anonymous: the full anonymous prefetch set, as without it', async () => {
    const { result, procs } = await run({ flag: true, hero: true, viewer: 'anonymous' });

    expect(procs).toEqual(FULL_ANONYMOUS);
    expect(result).toEqual(page(false));
  });

  it("the static shell's page data: the skip set and the carousel, no hero", async () => {
    const { result, procs } = await run({ flag: true, hero: true, pageData: true });

    expect(procs).toEqual(PAGE_DATA_PROCS);
    expect(withoutMainImage(result)).toEqual(page(true));
  });

  it('a taken-down model: the hero shell, with no carousel images (they are withheld)', async () => {
    const { result, procs } = await run({
      flag: true,
      hero: true,
      model: { ...F.MODEL, mode: 'TakenDown' },
    });

    expect(procs).toEqual(['fetch model.getById', 'prefetch hiddenPreferences.getHidden']);
    expect(result).toEqual({ ...page(true), props: { ...page(true).props, shellHero: true } });
  });
});

// Every arm the trial can put a request in, including the ones outside it.
const ARMS: { name: string; flag: boolean; viewer: Viewer }[] = [
  { name: 'ON + signed in', flag: true, viewer: 'signed-in' },
  { name: 'OFF + signed in', flag: false, viewer: 'signed-in' },
  { name: 'ON + anonymous', flag: true, viewer: 'anonymous' },
];

describe.each(ARMS)('model page 404 and redirect outcomes — $name', ({ flag, viewer }) => {
  it('a model getById refuses is a 404, before any other prefetch', async () => {
    const { result, procs, cohort } = await run({ flag, viewer, getById: 'not-found' });

    expect(result).toEqual({ notFound: true });
    expect(procs).toEqual(['fetch model.getById']);
    // A 404 is not a render of this page, so it is never counted in the A/B.
    expect(cohort).toBeUndefined();
  });

  it('a model with no version is a 404', async () => {
    m.version = null;
    const { result, procs } = await run({ flag, viewer });

    expect(result).toEqual({ notFound: true });
    expect(procs).toEqual([]);
  });

  it('a non-numeric id is a 404', async () => {
    const { result, procs } = await run({ flag, viewer, id: 'abc' });

    expect(result).toEqual({ notFound: true });
    expect(procs).toEqual([]);
  });

  it('a private model the viewer has no access to is a 404', async () => {
    m.version = {
      ...PUBLIC_VERSION,
      model: { ...PUBLIC_VERSION.model, availability: 'Private' },
    };
    m.hasAccess = false;
    const { result, procs } = await run({ flag, viewer });

    expect(result).toEqual({ notFound: true });
    expect(procs).toEqual([]);
  });

  it('a bare id redirects permanently to the canonical slug', async () => {
    const { result, procs, cohort } = await run({ flag, viewer, slug: null });

    expect(result).toEqual({
      redirect: { destination: `/models/${F.MODEL_ID}/${SLUG}`, permanent: true },
    });
    expect(procs).toEqual(['fetch model.getById']);
    expect(cohort).toBeUndefined();
  });

  it('a stale slug with a query redirects temporarily, keeping the query', async () => {
    const { result } = await run({
      flag,
      viewer,
      slug: ['old-name'],
      query: { modelVersionId: String(F.VERSION_IDS[0]) },
    });

    expect(result).toEqual({
      redirect: {
        destination: `/models/${F.MODEL_ID}/${SLUG}?modelVersionId=${F.VERSION_IDS[0]}`,
        permanent: false,
      },
    });
  });
});

/**
 * `modelBareUrlInPlace`: a person's `/models/<id>` (no slug segment, any query) renders the page in
 * place rather than redirecting to `/models/<id>/<slug>` — the same render as at the slug URL.
 * Crawlers (verified, bot-cache candidates, automated User-Agents), a wrong slug and the static
 * shell's page data keep the redirect. Flag OFF is the `ARMS` cases above: the redirect.
 */
describe('model page getServerSideProps — modelBareUrlInPlace', () => {
  const BROWSER_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
  const BARE_URL = `/models/${F.MODEL_ID}`;
  const REDIRECT = {
    redirect: { destination: `/models/${F.MODEL_ID}/${SLUG}`, permanent: true },
  };

  it('ON + anonymous, bare id: renders in place with the full anonymous prefetch set', async () => {
    const { result, procs } = await run({
      flag: false,
      viewer: 'anonymous',
      slug: null,
      url: BARE_URL,
      headers: { 'user-agent': BROWSER_UA },
      bareInPlace: true,
    });

    expect(result).toEqual(page(false));
    expect(procs).toEqual(FULL_ANONYMOUS);
  });

  it('ON + signed in, bare id: renders in place, in whichever trial arm it falls', async () => {
    const full = await run({
      flag: false,
      slug: null,
      url: BARE_URL,
      headers: { 'user-agent': BROWSER_UA },
      bareInPlace: true,
    });
    expect(full.result).toEqual(page(false));
    expect(full.procs).toEqual(FULL_SIGNED_IN);

    const skip = await run({
      flag: true,
      slug: null,
      url: BARE_URL,
      headers: { 'user-agent': BROWSER_UA },
      bareInPlace: true,
    });
    expect(skip.result).toEqual(page(true));
    expect(skip.cohort).toBe('skip');
  });

  it('ON + anonymous, bare id with a query: renders in place (it was a 307)', async () => {
    const { result, procs } = await run({
      flag: false,
      viewer: 'anonymous',
      slug: null,
      url: `${BARE_URL}?modelVersionId=${F.VERSION_IDS[1]}`,
      query: { modelVersionId: String(F.VERSION_IDS[1]) },
      headers: { 'user-agent': BROWSER_UA },
      bareInPlace: true,
    });

    expect(result).toEqual(page(false));
    expect(procs).toEqual(FULL_ANONYMOUS);
  });

  it('ON, a wrong slug: still redirects, keeping the query', async () => {
    const { result } = await run({
      flag: false,
      viewer: 'anonymous',
      slug: ['old-name'],
      query: { modelVersionId: String(F.VERSION_IDS[0]) },
      headers: { 'user-agent': BROWSER_UA },
      bareInPlace: true,
    });

    expect(result).toEqual({
      redirect: {
        destination: `/models/${F.MODEL_ID}/${SLUG}?modelVersionId=${F.VERSION_IDS[0]}`,
        permanent: false,
      },
    });
  });

  it.each<[string, Record<string, string>, Record<string, unknown>]>([
    ['a verified bot', { 'user-agent': BROWSER_UA, 'x-civitai-verified-bot': 'googlebot' }, {}],
    ['a bot-cache candidate', { 'user-agent': BROWSER_UA }, { [BOT_CACHE_REQ_KEY]: 'models' }],
    [
      'an unverified crawler User-Agent',
      { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
      {},
    ],
    ['a link-preview fetcher', { 'user-agent': 'Discordbot/2.0' }, {}],
  ])('ON, but %s: the permanent redirect, as with the flag off', async (_, headers, reqMarks) => {
    const { result, procs } = await run({
      flag: false,
      viewer: 'anonymous',
      slug: null,
      url: BARE_URL,
      headers,
      reqMarks,
      bareInPlace: true,
    });

    expect(result).toEqual(REDIRECT);
    expect(procs).toEqual(['fetch model.getById']);
  });

  it("ON, the static shell's page data: the redirect answer, unchanged", async () => {
    const { result } = await run({
      flag: false,
      slug: null,
      url: BARE_URL,
      headers: { 'user-agent': BROWSER_UA },
      pageData: true,
      bareInPlace: true,
    });

    expect(result).toEqual(REDIRECT);
  });
});

/**
 * The static shell's page data (`GET /api/page-data/models/[id]/[[...slug]]`, behind the dark
 * `shellModels`) calls the page's own resolver with `pageData`: the `skip` arm's two queries, in
 * any trial state, and no cohort mark — the request renders no page, so the A/B must not count it.
 */
describe('model page resolver — pageData (static shell page data)', () => {
  it.each<[string, boolean, Viewer]>([
    ['trial OFF, signed in', false, 'signed-in'],
    ['trial ON, signed in', true, 'signed-in'],
    ['trial OFF, anonymous', false, 'anonymous'],
  ])(
    '%s: model.getById, the hidden preferences and the carousel, no cohort',
    async (_, flag, viewer) => {
      const { result, procs, cohort, route } = await run({ flag, viewer, pageData: true });

      expect(procs).toEqual(PAGE_DATA_PROCS);
      expect(withoutMainImage(result)).toEqual(page(true));
      expect(cohort).toBeUndefined();
      expect(route).toBeUndefined();
    }
  );

  it('the carousel: the full render’s exact input, for the version the page shows', async () => {
    const { calls } = await run({ flag: false, pageData: true });
    const images = calls.filter((c) => c.proc === 'image.getInfinite');
    expect(images).toHaveLength(1);
    expect(images[0].input).toEqual(F.CAROUSEL_SERVER_INPUT);
  });

  it('?modelVersionId of a version the page does not list: the carousel of the one it shows', async () => {
    // The server's default-version lookup answers the URL's id; the page lists only published
    // versions to a viewer who is not the owner, so it shows the first of those instead.
    const model = {
      ...F.MODEL,
      modelVersions: F.MODEL.modelVersions.map((v, i) => (i === 1 ? { ...v, status: 'Draft' } : v)),
    };
    const { calls, result } = await run({
      flag: false,
      pageData: true,
      model,
      query: { modelVersionId: String(F.VERSION_IDS[1]) },
    });
    expect(calls.find((c) => c.proc === 'image.getInfinite')?.input).toEqual({
      ...F.CAROUSEL_SERVER_INPUT,
      modelVersionId: F.VERSION_IDS[0],
    });
    expect((result as { mainImage: { version: { id: number } } }).mainImage.version.id).toBe(
      F.VERSION_IDS[0]
    );
  });

  it('hands the endpoint what the main image is decided from, read back from the cache', async () => {
    const { result } = await run({ flag: false, pageData: true });
    const { mainImage } = result as { mainImage: Record<string, unknown> };
    expect(mainImage).toEqual({
      model: F.MODEL,
      version: F.MODEL.modelVersions[0],
      browsingLevel: 3,
      filters: {
        browsingLevel: 3,
        excludedTagIds: F.CAROUSEL_SERVER_INPUT.excludedTagIds,
        disablePoi: true,
        disableMinor: false,
      },
      images: CACHED_CAROUSEL,
      hiddenPreferences: CACHED_HIDDEN,
      readFailed: false,
    });
  });

  it('a read-back under a key other than the one the prefetch stored: nothing, and readFailed', async () => {
    // The cache holds the answers, under keys the resolver does not build: the read-back must not
    // find them (and the endpoint then counts `read_failed` rather than sending a header).
    const { result } = await run({ flag: false, pageData: true, storedKeyDrift: true });
    const { mainImage } = result as {
      mainImage: { images: unknown; hiddenPreferences: unknown; readFailed: boolean };
    };
    expect(mainImage.images).toBeNull();
    expect(mainImage.hiddenPreferences).toBeNull();
    expect(mainImage.readFailed).toBe(true);
  });

  it('a taken-down model: no carousel to prefetch, and nothing to decide from', async () => {
    const { result, procs } = await run({
      flag: false,
      pageData: true,
      model: { ...F.MODEL, mode: 'TakenDown' },
    });
    expect(procs).toEqual(['fetch model.getById', 'prefetch hiddenPreferences.getHidden']);
    const { mainImage } = result as { mainImage: { images: unknown; readFailed: boolean } };
    expect(mainImage.images).toBeNull();
    // No carousel was prefetched, so none failed to read back.
    expect(mainImage.readFailed).toBe(false);
  });

  it('the same 404 as the page', async () => {
    const { result, procs } = await run({ flag: false, getById: 'not-found', pageData: true });
    expect(result).toEqual({ notFound: true });
    expect(procs).toEqual(['fetch model.getById']);
  });

  it('the same slug redirect as the page', async () => {
    const { result } = await run({ flag: false, slug: null, pageData: true });
    expect(result).toEqual({
      redirect: { destination: `/models/${F.MODEL_ID}/${SLUG}`, permanent: true },
    });
  });
});
