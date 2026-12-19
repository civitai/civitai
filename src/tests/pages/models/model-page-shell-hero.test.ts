// @vitest-environment happy-dom
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Trpc from '~/utils/trpc';
import type * as FeatureFlagsProviderModule from '~/providers/FeatureFlagsProvider';
import type * as BrowserSettingsProviderModule from '~/providers/BrowserSettingsProvider';
import type * as ToursProviderModule from '~/components/Tours/ToursProvider';
import type * as AdsProviderModule from '~/components/Ads/AdsProvider';
import type * as SignalsProviderModule from '~/components/Signals/SignalsProvider';
import * as F from './model-page-fixture';

/**
 * The model page's `ssrModelShellHero` shell (`ssrSignedInSkipPrefetch`'s `skip` arm with the
 * flag on), from server HTML through hydration to the mounted page: a real `renderToString` →
 * `hydrateRoot` of the real page, as in `model-page-skip-prefetch.hydration.test.ts`, but with the
 * real carousel down to its pictures' `<img>`.
 *
 * - With `shellHero`: the server HTML has the first carousel picture (the page's most common
 *   largest paint) and no loader, and that `<img>` is byte for byte the one the full server render
 *   puts in its first slide — so it carries the full page's `src`, `srcset`, `sizes`, `loading` and
 *   `fetchpriority`. It hydrates with no mismatch, and the mounted page keeps the same node.
 * - Without it (`ssrModelShellHero` off): the loader shell, as before — no picture.
 *
 * The box the picture sits in, and that it does not move, is measured under the real cascade in
 * `model-page-shell-hero.layoutShift.geometry.test.tsx`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = vi.hoisted(() => ({
  router: {
    query: { id: '4201', slug: ['lantern-glow-portrait-lora'], modelVersionId: '9301' },
    asPath: '/models/4201/lantern-glow-portrait-lora?modelVersionId=9301',
    pathname: '/models/[id]/[[...slug]]',
    replace: async () => true,
    push: async () => true,
    events: { on: () => undefined, off: () => undefined },
    isReady: true,
  },
}));

/** Distinct URLs and shapes, so the first picture is told apart from the rest. */
const IMAGES = [
  [1600, 900],
  [800, 1400],
  [1000, 1000],
].map(([width, height], i) => ({
  ...F.IMAGES[i],
  url: `shell-hero-${i}-4b1e`,
  width,
  height,
  metadata: { width, height },
}));

vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));
// The full page reaches `Router` (the default export) through the carousel's dialog link.
vi.mock('next/router', () => ({
  __esModule: true,
  useRouter: () => m.router,
  Router: m.router,
  default: m.router,
}));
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
  const flags = () => ({ canWrite: true, collections: true, imageGeneration: true });
  return {
    ...(await importOriginal<typeof FeatureFlagsProviderModule>()),
    useFeatureFlags: flags,
    useOptionalFeatureFlags: flags,
    useFeatureFlagsReady: () => true,
  };
});
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsProviderModule>()),
  useBrowsingSettings: (select: (state: Record<string, unknown>) => unknown) =>
    select({
      showNsfw: false,
      browsingLevel: 1,
      blurNsfw: true,
      allowAds: true,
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
  useAdsContext: () => ({ adsEnabled: true, useDirectAds: false }),
}));
vi.mock('~/components/Signals/SignalsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof SignalsProviderModule>()),
  useSignalContext: () => ({ connected: false, status: 'closed', worker: null }),
  useSignalConnection: () => undefined,
  useSignalTopic: () => undefined,
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  const F = await import('./model-page-fixture');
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
  // What the `skip` arm's getServerSideProps leaves in the cache with `ssrModelShellHero` on:
  // `model.getById` and the carousel's image list (and the hidden preferences, which the proxy's
  // inert default answers as none). The other queries the full render prefetches are loading.
  const prefetched: Record<string, unknown> = {
    'model.getById': { useQuery: () => ({ data: F.MODEL, isLoading: false, isSuccess: true }) },
    'image.getInfinite': {
      useInfiniteQuery: () => ({
        data: { pages: [{ items: IMAGES, nextCursor: undefined }] },
        isLoading: false,
        isSuccess: true,
        hasNextPage: false,
        fetchNextPage: () => undefined,
      }),
    },
  };
  const leftToTheClient = [
    'user.getCreator',
    'model.getCollectionShowcase',
    'common.getEntityAccess',
    'blocks.listForModel',
    'user.getEngagedModelVersions',
    'resourceReview.getUserResourceReview',
  ];
  const procedures = new Proxy({} as Record<string, unknown>, {
    get: (_t, key: string) =>
      prefetched[key] ?? (leftToTheClient.includes(key) ? { useQuery: () => pending } : undefined),
  });
  return { ...(await importOriginal<typeof Trpc>()), trpc: makeTrpcProxy(procedures) };
});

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

/** PageLoader's root: the loader the page renders in place of its content. */
const PAGE_LOADER = '.absolute.inset-0.flex.items-center.justify-center.gap-4';

const HYDRATION_RE =
  /(Hydration failed|An error occurred during hydration|The server HTML was replaced|Expected server HTML|did not match|Text content does not match)/i;

const headManager = { mountedInstances: new Set(), updateHead: () => undefined };

type PageProps = { deferredSsr: boolean; shellHero?: boolean };

function Tree(props: PageProps): ReactElement {
  const layers: [unknown, Record<string, unknown> | null][] = [
    [HeadManagerContext.Provider, { value: headManager }],
    [QueryClientProvider, { client: new QueryClient() }],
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
    [ContainerProvider, { containerName: 'main', id: 'main' }],
    [IntersectionObserverProvider, null],
  ];
  return layers.reduceRight<ReactElement>(
    (child, [Component, p]) => createElement(Component as never, p, child),
    createElement(ModelPage as never, { id: F.MODEL_ID, initialMobile: false, ...props })
  );
}

let consoleErrors: string[] = [];
let recoverable: string[] = [];
const roots: Root[] = [];
const containers: HTMLElement[] = [];
const hydrationErrors = () => [
  ...recoverable,
  ...consoleErrors.filter((e) => HYDRATION_RE.test(e)),
];
const originalConsoleError = console.error.bind(console);

beforeEach(() => {
  consoleErrors = [];
  recoverable = [];
  // The mounted page's own client fetches (outside the tRPC hooks): left pending, as on a slow
  // network, so they change nothing here.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => undefined))
  );
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    consoleErrors.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
    originalConsoleError(...args);
  });
});

afterEach(() => {
  try {
    act(() => {
      for (const root of roots.splice(0)) root.unmount();
    });
  } finally {
    for (const container of containers.splice(0)) container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const parse = (html: string) => {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div;
};
/** The carousel pictures' `<img>` tags, in page order. */
const pictures = (root: ParentNode) =>
  [...root.querySelectorAll('img')].filter((img) =>
    IMAGES.some((i) => img.getAttribute('src')?.includes(i.url))
  );

/** The server's HTML, hydrated with the same props; returns once effects have run. */
async function hydrate(props: PageProps) {
  const html = renderToString(createElement(Tree, props));
  consoleErrors = [];
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);
  containers.push(container);
  // Hydration adopts the server's nodes: the first picture's <img> as the server sent it.
  const serverHero = pictures(container)[0] ?? null;
  await act(async () => {
    roots.push(
      hydrateRoot(container, createElement(Tree, props), {
        onRecoverableError: (err) =>
          recoverable.push(err instanceof Error ? err.message : String(err)),
      })
    );
    await flush();
  });
  return { html, container, serverHero };
}

describe('model page — ssrModelShellHero shell', () => {
  it('the server HTML is the first carousel picture, exactly as the full page renders it, and no loader', () => {
    const shell = parse(
      renderToString(createElement(Tree, { deferredSsr: true, shellHero: true }))
    );
    const full = parse(renderToString(createElement(Tree, { deferredSsr: false })));

    // Positive control: the full server render has the first picture, and only the first (the
    // others render once the carousel has measured which slides are in view).
    const [fullHero, ...fullRest] = pictures(full);
    expect(fullHero?.getAttribute('src')).toContain(IMAGES[0].url);
    expect(fullRest).toEqual([]);

    const [hero, ...rest] = pictures(shell);
    expect(hero, 'no carousel picture in the shell').toBeDefined();
    expect(rest).toEqual([]);
    expect(hero.getAttribute('src')).toContain(IMAGES[0].url);
    // The full page's own <img>: the same src, srcset, sizes, loading and fetchpriority.
    expect(hero.outerHTML).toBe(fullHero.outerHTML);
    expect(hero.getAttribute('fetchpriority')).toBe(fullHero.getAttribute('fetchpriority'));
    expect(shell.querySelector(PAGE_LOADER)).toBeNull();
  });

  it('it hydrates with no mismatch, and the mounted page keeps the same <img>', async () => {
    const { container, serverHero } = await hydrate({ deferredSsr: true, shellHero: true });

    expect(serverHero).not.toBeNull();
    expect(hydrationErrors()).toEqual([]);
    // Mounted: the full page (its below-the-fold sections render only on the client), around the
    // picture the server sent.
    expect(container.querySelector('#gallery')).not.toBeNull();
    expect(pictures(container)[0]).toBe(serverHero);
  });

  it('ssrModelShellHero off: the loader shell, with no picture, as before', async () => {
    const { html, container } = await hydrate({ deferredSsr: true });

    expect(parse(html).querySelectorAll(PAGE_LOADER)).toHaveLength(1);
    expect(pictures(parse(html))).toEqual([]);
    expect(hydrationErrors()).toEqual([]);
    // Control for `pictures`: the mounted page does have the first picture.
    expect(pictures(container)[0]?.getAttribute('src')).toContain(IMAGES[0].url);
  });
});
