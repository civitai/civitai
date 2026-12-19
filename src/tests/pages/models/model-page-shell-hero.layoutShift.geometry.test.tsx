/**
 * `/models/[id]`'s `ssrModelShellHero` shell (`ssrSignedInSkipPrefetch`'s `skip` arm), measured as
 * a page load: the real model page under the app cascade, its server HTML painted, hydrated until
 * the full page has mounted, and then the queries the `skip` arm leaves to the client landed.
 *
 * The data is what the `skip` arm's getServerSideProps leaves in the cache with `ssrModelShellHero`
 * on: `model.getById`, the hidden preferences and the carousel's image list. Every other query is
 * loading until the client "lands" it (a re-render with its data), as after a real hydration.
 *
 * The claim: the first carousel picture (the page's most common largest paint) is in the server
 * HTML, and its box does not move or change size from the shell to the hydrated page to the page
 * with every query landed — it is the same `<img>` node throughout — and the browser scores no
 * layout shift for it.
 *
 * Only parts that are identical in both arms and not under test are stubbed (the below-the-fold
 * sections, ads, the App Blocks slot); the header, the version list, the grid and the carousel are
 * the real ones.
 */
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { Viewport } from '../../../../test/geometry-setup';
import {
  box,
  cascadeEvidence,
  nextLayout,
  observedViewport,
} from '../../../../test/geometry-setup';
import type * as Trpc from '~/utils/trpc';
import type * as FeatureFlagsProviderModule from '~/providers/FeatureFlagsProvider';
import type * as BrowserSettingsProviderModule from '~/providers/BrowserSettingsProvider';
import type * as ToursProviderModule from '~/components/Tours/ToursProvider';
import type * as AdsProviderModule from '~/components/Ads/AdsProvider';
import type * as SignalsProviderModule from '~/components/Signals/SignalsProvider';
import * as F from '~/tests/pages/models/model-page-fixture';

const m = vi.hoisted(() => ({
  /** The queries the `skip` arm leaves to the client have landed. */
  landed: false,
  router: {
    query: { id: '4201', slug: ['lantern-glow-portrait-lora'], modelVersionId: '9301' },
    asPath: '/models/4201/lantern-glow-portrait-lora?modelVersionId=9301',
    pathname: '/models/[id]/[[...slug]]',
    route: '/models/[id]/[[...slug]]',
    basePath: '',
    replace: async () => true,
    push: async () => true,
    prefetch: async () => undefined,
    back: () => undefined,
    events: { on: () => undefined, off: () => undefined, emit: () => undefined },
    isReady: true,
    isFallback: false,
  },
}));

/**
 * The carousel's pictures, each a different shape: the first is landscape and the second is the
 * tallest, so the first slide's picture sits inside a row taller than itself — a shell that sized
 * the first slide on its own would put it somewhere else.
 */
const SHAPES = [
  [1600, 900],
  [800, 1400],
  [1000, 1000],
  [900, 1200],
] as const;
const IMAGES = SHAPES.map(([width, height], i) => ({
  ...F.IMAGES[i],
  url: `shell-hero-${i}-4b1e`,
  width,
  height,
  metadata: { width, height },
}));
const HERO_URL = IMAGES[0].url;

vi.mock('next/router', () => ({
  __esModule: true,
  useRouter: () => m.router,
  Router: m.router,
  default: m.router,
}));
// The page module's `getServerSideProps` imports; never called here.
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));
vi.mock('~/server/services/common.service', () => ({ hasEntityAccess: vi.fn() }));
vi.mock('~/server/services/model-version.service', () => ({ getDefaultModelVersion: vi.fn() }));
vi.mock('~/server/trpc/feed-go-ssr-prefetch', () => ({
  prefetchImageInfiniteForSsr: vi.fn(),
  prefetchUserCreatorForSsr: vi.fn(),
  prefetchHiddenPreferencesForSsr: vi.fn(),
}));
// The `skip` arm is signed-in viewers only.
vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({
    id: 5,
    username: 'lantern-viewer',
    isModerator: false,
    muted: false,
    bannedAt: null,
    tier: 'free',
    filePreferences: {},
  }),
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => {
  const flags = () => ({
    canWrite: true,
    collections: true,
    imageGeneration: true,
    air: true,
    cosmeticShop: true,
  });
  return {
    ...(await importOriginal<typeof FeatureFlagsProviderModule>()),
    useFeatureFlags: flags,
    useOptionalFeatureFlags: flags,
    useFeatureFlagsReady: () => true,
  };
});
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsProviderModule>()),
  useBrowsingSettings: (select: (s: Record<string, unknown>) => unknown) =>
    select({
      showNsfw: false,
      browsingLevel: 1,
      blurNsfw: true,
      allowAds: false,
      disableHidden: false,
      autoplayGifs: true,
      setState: () => undefined,
    }),
}));
vi.mock('~/components/Tours/ToursProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof ToursProviderModule>()),
  useTourContext: () => ({ activeTour: null, running: false, runTour: () => undefined }),
}));
vi.mock('~/components/Ads/AdsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AdsProviderModule>()),
  useAdsContext: () => ({ adsEnabled: false, useDirectAds: false }),
}));
vi.mock('~/components/Signals/SignalsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof SignalsProviderModule>()),
  useSignalContext: () => ({ connected: false, status: 'closed', worker: null }),
  useSignalConnection: () => undefined,
  useSignalTopic: () => undefined,
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  const F = await import('~/tests/pages/models/model-page-fixture');
  const pending = {
    data: undefined,
    isLoading: true,
    isPending: true,
    isFetching: true,
    isSuccess: false,
    isError: false,
    error: null,
    refetch: () => undefined,
  };
  const loaded = (data: unknown) => ({
    data,
    isLoading: false,
    isPending: false,
    isFetching: false,
    isSuccess: true,
    isError: false,
    error: null,
    refetch: () => undefined,
  });
  // What the `skip` arm's getServerSideProps prefetched with `ssrModelShellHero` on.
  const prefetched: Record<string, unknown> = {
    'model.getById': { useQuery: () => loaded(F.MODEL) },
    'image.getInfinite': {
      useInfiniteQuery: () => ({
        ...loaded({ pages: [{ items: IMAGES, nextCursor: undefined }] }),
        hasNextPage: false,
        fetchNextPage: () => undefined,
      }),
    },
  };
  // What the full render prefetches and the `skip` arm leaves to the client.
  const later: Record<string, () => unknown> = {
    'user.getCreator': () => F.CREATOR,
    'model.getCollectionShowcase': () => F.SHOWCASE_COLLECTION,
    'common.getEntityAccess': () => [
      { entityId: F.VERSION_IDS[0], entityType: 'ModelVersion', hasAccess: true },
    ],
    'blocks.listForModel': () => [],
    'user.getEngagedModelVersions': () => ({ Notify: [], Downloaded: [] }),
    'resourceReview.getUserResourceReview': () => [],
  };
  const procedures = new Proxy({} as Record<string, unknown>, {
    get: (_t, key: string) => {
      if (key in prefetched) return prefetched[key];
      if (key in later)
        return {
          useQuery: () => (m.landed ? loaded(later[key]()) : pending),
          useInfiniteQuery: () => ({ ...pending, hasNextPage: false }),
        };
      return undefined;
    },
    has: (_t, key: string) => key in prefetched || key in later,
  });
  return { ...(await importOriginal<typeof Trpc>()), trpc: makeTrpcProxy(procedures) };
});

function stub(name: string, height = 0) {
  function Stub() {
    return <div data-stub={name} style={{ height }} />;
  }
  Stub.displayName = `Stub(${name})`;
  return Stub;
}
vi.mock('~/components/Model/Discussion/ModelDiscussion', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ModelDiscussion: stub('discussion'),
}));
vi.mock('~/components/Model/Gallery/ModelGallery', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ModelGallery: stub('gallery'),
}));
vi.mock('~/components/AssociatedModels/AssociatedModels', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  AssociatedModels: stub('associated'),
}));
vi.mock('~/components/Ads/AdPlacements', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  AdSideTall: stub('ad'),
  AdSideTallComOnly: stub('ad'),
  AdSide: stub('ad'),
  AdBanner: stub('ad'),
}));
vi.mock('~/components/AppBlocks/BlockSlot', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  BlockSlot: stub('block-slot'),
}));

const { default: ModelPage } = await import('~/pages/models/[id]/[[...slug]]');
const { ThemeProvider } = await import('~/providers/ThemeProvider');
const { AppProvider } = await import('~/providers/AppProvider');
const { IsClientProvider } = await import('~/providers/IsClientProvider');
const { HiddenPreferencesProvider } = await import(
  '~/components/HiddenPreferences/HiddenPreferencesProvider'
);
const { BrowserRouterProvider } = await import('~/components/BrowserRouter/BrowserRouterProvider');
const { ContainerProvider } = await import('~/components/ContainerProvider/ContainerProvider');
const { IntersectionObserverProvider } = await import(
  '~/components/IntersectionObserver/IntersectionObserverProvider'
);
const { HeadManagerContext } = await import(
  'next/dist/shared/lib/head-manager-context.shared-runtime'
);
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

const DESKTOPS: Viewport[] = [
  { width: 1366, height: 768 },
  // At and above 1440 the ad rail's column is reserved beside the content.
  { width: 1920, height: 1080 },
];
const PHONE: Viewport = { width: 390, height: 844 };

const headManager = { mountedInstances: new Set(), updateHead: () => undefined };

type PageProps = { deferredSsr: boolean; shellHero?: boolean; initialMobile: boolean };

function Tree({ props, client }: { props: PageProps; client: InstanceType<typeof QueryClient> }) {
  const layers: Array<[unknown, Record<string, unknown> | null]> = [
    [HeadManagerContext.Provider, { value: headManager }],
    [QueryClientProvider, { client }],
    [ThemeProvider, { colorScheme: 'dark' }],
    [
      AppProvider,
      {
        settings: {},
        seed: 1,
        canIndex: true,
        allowMatureContent: false,
        domain: 'blue',
        host: 'civitai.com',
        serverDomains: {},
        availableOAuthProviders: [],
        verifiedBot: null,
        isAuthed: true,
      },
    ],
    [IsClientProvider, null],
    [HiddenPreferencesProvider, null],
    [BrowserRouterProvider, null],
    [ContainerProvider, { containerName: 'main', id: 'main', style: { width: '100%' } }],
    [IntersectionObserverProvider, null],
  ];
  return layers.reduceRight<ReactElement>(
    (child, [Component, p]) => createElement(Component as never, p, child),
    createElement(ModelPage as never, { id: F.MODEL_ID, ...props })
  );
}

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  root?.unmount();
  host?.remove();
  root = host = undefined;
  m.landed = false;
});

/** The first carousel picture's `<img>`. */
const hero = (el: ParentNode) =>
  [...el.querySelectorAll('img')].find((img) => img.src.includes(HERO_URL)) ?? null;
/**
 * The box the first carousel picture fills: its slide's aspect-ratio frame. The `<img>` itself has
 * no height until the picture loads, and nothing loads here (the CDN is not reachable).
 */
const frame = (img: HTMLImageElement) => {
  let el: HTMLElement | null = img;
  while (el && !el.style.aspectRatio) el = el.parentElement;
  if (!el) throw new Error('the first carousel picture has no aspect-ratio frame');
  return el;
};

/**
 * Where the picture is: its frame's whole box, and the `<img>`'s place and width (its height is the
 * broken-image placeholder's until a load that never comes, and changes when the load fails).
 */
const measure = (img: HTMLImageElement) => {
  const { top, left, width } = box(img);
  return { img: { top, left, width }, frame: box(frame(img)) };
};

/**
 * The server HTML painted, hydrated until the full page has mounted, then the client's queries
 * landed. Returns the first carousel picture's box at each point, whether it stayed the same node,
 * and the layout shift the browser scored from the moment the server HTML was on screen.
 */
async function loadPage(viewport: Viewport, props: PageProps) {
  await page.viewport(viewport.width, viewport.height);
  // The resize can land after `page.viewport` resolves; the server render must see the same width
  // as hydration.
  await expect.poll(observedViewport).toEqual(viewport);
  await nextLayout();
  m.landed = false;
  const client = new QueryClient();

  host = document.createElement('div');
  const html = renderToString(<Tree props={props} client={client} />);
  host.innerHTML = html;
  document.body.appendChild(host);
  await nextLayout();
  const serverImg = hero(host);
  const server = serverImg && measure(serverImg);

  const shifts: { value: number; hadRecentInput: boolean }[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) shifts.push(e as unknown as (typeof shifts)[number]);
  });
  observer.observe({ type: 'layout-shift' });

  const hydrationErrors: string[] = [];
  root = hydrateRoot(host, <Tree props={props} client={client} />, {
    onRecoverableError: (err) => hydrationErrors.push(String(err)),
  });
  // Mounted: the below-the-fold sections render only on the client.
  await expect.poll(() => !!host?.querySelector('[data-stub="discussion"]')).toBe(true);
  for (let i = 0; i < 5; i++) await nextLayout();
  const mountedImg = hero(host);
  const mounted = mountedImg && measure(mountedImg);

  // The queries the `skip` arm left to the client land.
  m.landed = true;
  root.render(<Tree props={props} client={client} />);
  for (let i = 0; i < 10; i++) await nextLayout();
  const landedImg = hero(host);
  const landed = landedImg && measure(landedImg);

  for (const e of observer.takeRecords()) shifts.push(e as unknown as (typeof shifts)[number]);
  observer.disconnect();

  return {
    observed: observedViewport(),
    cascadeLoaded: cascadeEvidence().tailwindFlexUtilityResolves,
    /** The server HTML is a shell: the below-the-fold sections are not in it. */
    shell: props.deferredSsr && !html.includes('data-stub="discussion"'),
    hydrationErrors,
    server,
    mounted,
    landed,
    sameNode: !!serverImg && serverImg === mountedImg && mountedImg === landedImg,
    cls: shifts.filter((s) => !s.hadRecentInput).reduce((sum, s) => sum + s.value, 0),
  };
}

function expectNoMove(g: Awaited<ReturnType<typeof loadPage>>) {
  expect(g.server, 'the first carousel picture is not in the server HTML').not.toBeNull();
  // A real box, so "unchanged" is a claim about a picture on screen.
  expect(g.server!.frame.width).toBeGreaterThan(100);
  expect(g.server!.frame.height).toBeGreaterThan(50);
  // The frame is the first picture's own shape (1600x900), not the row's.
  expect(Math.abs(g.server!.frame.width / g.server!.frame.height - 1600 / 900)).toBeLessThan(0.01);
  expect(g.mounted).toEqual(g.server);
  expect(g.landed).toEqual(g.server);
  expect(g.sameNode, 'the <img> was replaced, not kept').toBe(true);
  expect(g.cls, 'layout shift scored from the server HTML to the landed page').toBeLessThan(0.01);
}

describe.each(DESKTOPS)('/models shell with the hero → full page @$width (desktop)', (viewport) => {
  test('the first carousel picture is in the server HTML, and it does not move', async () => {
    const g = await loadPage(viewport, {
      deferredSsr: true,
      shellHero: true,
      initialMobile: false,
    });
    expect(g.observed).toEqual(viewport);
    expect(g.cascadeLoaded, 'the app cascade did not load').toBe(true);
    expect(g.shell, 'the server HTML was not the shell').toBe(true);
    expect(g.hydrationErrors).toEqual([]);
    expectNoMove(g);
  });
});

describe('/models shell with the hero → full page (phone)', () => {
  test('the first carousel picture is in the server HTML, and it does not move', async () => {
    const g = await loadPage(PHONE, { deferredSsr: true, shellHero: true, initialMobile: true });
    expect(g.observed).toEqual(PHONE);
    expect(g.shell).toBe(true);
    expect(g.hydrationErrors).toEqual([]);
    expectNoMove(g);
  });
});

test('control: the full server render (no shell) at 1366 — the same picture, unmoved', async () => {
  const g = await loadPage(DESKTOPS[0], { deferredSsr: false, initialMobile: false });
  expect(g.shell).toBe(false);
  expect(g.hydrationErrors).toEqual([]);
  expectNoMove(g);
});

test('control: the loader shell (ssrModelShellHero off) has no picture in its server HTML', async () => {
  const g = await loadPage(DESKTOPS[0], { deferredSsr: true, initialMobile: false });
  expect(g.shell).toBe(true);
  expect(g.hydrationErrors).toEqual([]);
  expect(g.server).toBeNull();
  // Positive control for `hero`: the picture is on the page once it has mounted.
  expect(g.mounted).not.toBeNull();
});
