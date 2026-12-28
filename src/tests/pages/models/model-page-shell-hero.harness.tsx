/**
 * The model page as a signed-in full page load, for the `ssrModelShellHero` tests
 * (`model-page-shell-hero.browser.test.tsx`, `model-page-shell-hero.layoutShift.geometry.test.tsx`):
 * the real page under `_app`'s providers and the app's real tRPC client, rendered with
 * `renderToString` as the server does and hydrated with `hydrateRoot` as the client does. The
 * network is scripted (`installTrpcWire`); the only modules of this repo the tests stub are the
 * page module's server-only getServerSideProps graph, which a browser cannot load. Each test file
 * stubs those itself, so the own-module mock ratchet (`no-own-module-mock-growth.test.ts`, which
 * scans only `*.test.*` files) counts them; the App Router stub, not one of this repo's modules,
 * lives here.
 *
 * The cache starts as the `skip` arm's getServerSideProps leaves it with `ssrModelShellHero` on —
 * `model.getById`, the hidden preferences and the carousel's image list, the last under the key
 * built from the server's recorded prefetch input (`F.CAROUSEL_SERVER_INPUT`) and no other — and
 * every query the server left to the client (the carousel's own, in the loader shell) is answered
 * over the wire once the client asks.
 */
import { vi } from 'vitest';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot, type Root } from 'react-dom/client';
import Router from 'next/router';
import { getQueryKey } from '@trpc/react-query';
import { HeadManagerContext } from 'next/dist/shared/lib/head-manager-context.shared-runtime';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { installTrpcWire, trpcWireTree } from '../../../../test/trpcWireHarness';
import ModelPage from '~/pages/models/[id]/[[...slug]]';
import { IsClientProvider } from '~/providers/IsClientProvider';
import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';
import { FiltersProvider } from '~/providers/FiltersProvider';
import { AdsProvider } from '~/components/Ads/AdsProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { BrowserRouterProvider } from '~/components/BrowserRouter/BrowserRouterProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { ToursProvider } from '~/components/Tours/ToursProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { queryClient, trpc } from '~/utils/trpc';
import { DEFAULT_BROWSING_SETTINGS_ADDONS } from '~/shared/constants/browsing-settings-addons';
import * as F from './model-page-fixture';

// Hoisted above this module's imports, so it applies before the page module loads.
// The App Router's hooks have no router outside Next; the page's path and query are what they return.
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  usePathname: () => '/models/4201/lantern-glow-portrait-lora',
  useSearchParams: () => new URLSearchParams('modelVersionId=9301'),
}));

/**
 * The carousel's pictures, each a different shape and URL: the first is landscape and the second is
 * the tallest, so the first slide's picture sits in a row taller than itself — a shell that sized
 * the first slide on its own would put it somewhere else.
 */
const SHAPES = [
  [1600, 900],
  [800, 1400],
  [1000, 1000],
  [900, 1200],
] as const;
export const IMAGES = SHAPES.map(([width, height], i) => ({
  ...F.IMAGES[i],
  url: `shell-hero-${i}-4b1e`,
  width,
  height,
  metadata: { width, height },
}));
export const HERO_URL = IMAGES[0].url;

export type PageProps = { deferredSsr: boolean; shellHero?: boolean; initialMobile: boolean };

const VIEWER = { id: 5, username: 'lantern-viewer' };
const headManager = { mountedInstances: new Set(), updateHead: () => undefined };

/** What the full render prefetches and the `skip` arm leaves to the client, answered on request. */
const LEFT_TO_THE_CLIENT: Record<string, () => unknown> = {
  'user.getCreator': () => F.CREATOR,
  'model.getCollectionShowcase': () => F.SHOWCASE_COLLECTION,
  'common.getEntityAccess': () => [
    { entityId: F.VERSION_IDS[0], entityType: 'ModelVersion', hasAccess: true },
  ],
  'blocks.listForModel': () => [],
  'user.getEngagedModelVersions': () => ({ Notify: [], Downloaded: [] }),
  'resourceReview.getUserResourceReview': () => [],
};

/**
 * The viewer's reviews of the model and their engagement with its versions, as the full render
 * prefetches them one by one (above) and the client asks for them in one call.
 */
export const VIEWER_STATE = {
  resourceReviews: { status: 'ok', data: [] as unknown[] },
  engagedModelVersions: {
    status: 'ok',
    data: { Notify: [] as number[], Downloaded: [] as number[] },
  },
};

function tree(props: PageProps): ReactElement {
  const page = createElement(ModelPage as never, { id: F.MODEL_ID, ...props });
  // `_app`'s providers between the session and the page, in its order.
  return trpcWireTree(
    <HeadManagerContext.Provider value={headManager as never}>
      <IsClientProvider>
        <AccountProvider>
          <BrowsingLevelProvider>
            {/* `_app` seeds it from the server (`browsingSettingsAddons`); the default list here. */}
            <BrowsingSettingsAddonsProvider initialData={DEFAULT_BROWSING_SETTINGS_ADDONS}>
              <FiltersProvider>
                <AdsProvider>
                  <HiddenPreferencesProvider>
                    <SignalProvider>
                      <BrowserRouterProvider>
                        <IntersectionObserverProvider>
                          <ToursProvider>
                            {/* `_app`'s column and `BaseLayout`'s `main` container. */}
                            <div className="flex flex-col">
                              <ContainerProvider id="main" containerName="main" className="flex-1">
                                {page}
                              </ContainerProvider>
                            </div>
                          </ToursProvider>
                        </IntersectionObserverProvider>
                      </BrowserRouterProvider>
                    </SignalProvider>
                  </HiddenPreferencesProvider>
                </AdsProvider>
              </FiltersProvider>
            </BrowsingSettingsAddonsProvider>
          </BrowsingLevelProvider>
        </AccountProvider>
      </IsClientProvider>
    </HeadManagerContext.Provider>,
    { viewer: VIEWER, flags: { canWrite: true, collections: true, imageGeneration: true } }
  );
}

/**
 * The carousel's `image.getInfinite` requests among a wire's calls: the carousel's own query
 * (`ModelCarousel`'s `useQueryImages`) — this version, the creator prioritized, the carousel's
 * limit — whatever its filters, so a client key that differs from the server's in any filter still
 * counts here.
 */
export const carouselImageRequests = (wire: ReturnType<typeof installTrpcWire>) =>
  wire.callsTo('image.getInfinite').filter((call) => isCarouselInput(call.input));

function isCarouselInput(value: unknown) {
  const input = value as Partial<typeof F.CAROUSEL_SERVER_INPUT> | undefined;
  return (
    input?.modelVersionId === F.CAROUSEL_SERVER_INPUT.modelVersionId &&
    input?.limit === F.CAROUSEL_SERVER_INPUT.limit &&
    Array.isArray(input?.prioritizedUserIds)
  );
}

/**
 * The carousel's `image.getInfinite` entries in the query cache (the same match as
 * `carouselImageRequests`, on each entry's input): their input, when their data was last written,
 * whether a fetch is in flight, and how many components read them. A mounted component's query
 * has its cache entry from its first render, so after mount this is final for the mount: a client
 * key that differs from the seeded one is a second entry here whether or not its request has gone
 * out yet.
 */
export const carouselQueries = () =>
  queryClient
    .getQueryCache()
    .findAll({ queryKey: getQueryKey(trpc.image.getInfinite) })
    .filter((q) => isCarouselInput((q.queryKey[1] as { input?: unknown } | undefined)?.input))
    .map((q) => ({
      input: (q.queryKey[1] as { input?: unknown }).input,
      dataUpdatedAt: q.state.dataUpdatedAt,
      fetchStatus: q.state.fetchStatus,
      observers: q.getObserversCount(),
    }));

/**
 * One query procedure's entries in the query cache: input, status, fetch status and how many
 * components read them. As with `carouselQueries`, a mounted component's query has its entry from
 * its first render, so after mount a disabled query is an entry that is idle with no data, and an
 * enabled one is fetching or has data.
 */
export const procedureQueries = (path: [string, string]) =>
  queryClient
    .getQueryCache()
    .findAll({ queryKey: [path] })
    .map((q) => ({
      input: (q.queryKey[1] as { input?: unknown } | undefined)?.input,
      status: q.state.status,
      fetchStatus: q.state.fetchStatus,
      observers: q.getObserversCount(),
    }));

export type LoadedPage = {
  html: string;
  host: HTMLElement;
  hydrationErrors: string[];
  wire: ReturnType<typeof installTrpcWire>;
  /** When the carousel's image list was seeded into the cache (`dataUpdatedAt`); unset if not seeded. */
  carouselSeededAt?: number;
  unmount: () => void;
};

/**
 * The page's server HTML, in the DOM, and hydrating: `onPainted` runs between the two (the server
 * HTML on screen, nothing hydrated). Resolves once the client has mounted the full page.
 */
export async function loadModelPage(
  props: PageProps,
  onPainted?: (host: HTMLElement) => Promise<void> | void,
  /**
   * The `model.getById` payload the server left in the cache; the fixture's when omitted.
   * `responses` answers procedures in place of the harness's own answers.
   */
  {
    model = F.MODEL,
    responses = {},
  }: { model?: typeof F.MODEL; responses?: Parameters<typeof installTrpcWire>[0] } = {}
): Promise<LoadedPage> {
  // The setup file's one router object, which `useRouter` returns.
  Object.assign(Router, {
    query: { id: String(F.MODEL_ID), slug: ['lantern-glow-portrait-lora'], modelVersionId: '9301' },
    pathname: '/models/[id]/[[...slug]]',
    route: '/models/[id]/[[...slug]]',
    asPath: '/models/4201/lantern-glow-portrait-lora?modelVersionId=9301',
  });
  const wire = installTrpcWire({
    'hiddenPreferences.getHidden': () => ({}),
    'image.getInfinite': () => ({ items: IMAGES, nextCursor: undefined }),
    ...LEFT_TO_THE_CLIENT,
    'model.getViewerState': () => VIEWER_STATE,
    ...responses,
  });
  // What getServerSideProps prefetched, dehydrated into the cache.
  queryClient.setQueryData(
    getQueryKey(trpc.model.getById, { id: F.MODEL_ID, excludeTrainingData: true }, 'query'),
    model
  );
  queryClient.setQueryData(getQueryKey(trpc.hiddenPreferences.getHidden, undefined, 'query'), {});
  // The carousel's image list, under the key built from the server's own prefetch input (pinned in
  // `model-page-skip-prefetch.test.ts`) and nothing else: only the full render and the hero shell
  // prefetch it; the loader shell leaves it to the client.
  const carouselKey = getQueryKey(
    trpc.image.getInfinite,
    F.CAROUSEL_SERVER_INPUT as never,
    'infinite'
  );
  if (!props.deferredSsr || props.shellHero)
    queryClient.setQueryData(carouselKey, {
      pages: [{ items: IMAGES, nextCursor: undefined }],
      pageParams: [null],
    });
  const carouselSeededAt = queryClient.getQueryState(carouselKey)?.dataUpdatedAt;

  const host = document.createElement('div');
  const html = renderToString(tree(props));
  host.innerHTML = html;
  document.body.appendChild(host);
  await onPainted?.(host);

  const hydrationErrors: string[] = [];
  let root: Root | undefined = hydrateRoot(host, tree(props), {
    onRecoverableError: (err) => hydrationErrors.push(String(err)),
  });
  // Mounted: the below-the-fold sections render only once the client has mounted.
  for (let i = 0; i < 500 && !host.querySelector('#gallery'); i++)
    await new Promise((r) => setTimeout(r, 10));
  if (!host.querySelector('#gallery')) throw new Error('harness: the full page never mounted');

  return {
    html,
    host,
    hydrationErrors,
    wire,
    carouselSeededAt,
    unmount: () => {
      root?.unmount();
      root = undefined;
      host.remove();
      wire.restore();
    },
  };
}

/** The carousel pictures' `<img>` tags, in page order. */
export const pictures = (root: ParentNode) =>
  [...root.querySelectorAll('img')].filter((img) =>
    IMAGES.some((i) => img.getAttribute('src')?.includes(i.url))
  );

/** A server HTML string as a DOM tree. */
export const parse = (html: string) => {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div;
};

/** The page's server HTML alone (the cache seeded as for `loadModelPage`). */
export async function serverHtml(props: PageProps) {
  const page = await loadModelPage(props);
  page.unmount();
  return page.html;
}
