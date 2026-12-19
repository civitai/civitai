/**
 * The model page as a signed-in full page load, for the `ssrModelShellHero` tests
 * (`model-page-shell-hero.browser.test.tsx`, `model-page-shell-hero.layoutShift.geometry.test.tsx`):
 * the real page under `_app`'s providers and the app's real tRPC client, rendered with
 * `renderToString` as the server does and hydrated with `hydrateRoot` as the client does. The
 * network is scripted (`installTrpcWire`); the only modules of this repo the tests stub are the
 * page module's server-only getServerSideProps graph, which a browser cannot load.
 *
 * The cache starts as the `skip` arm's getServerSideProps leaves it with `ssrModelShellHero` on —
 * `model.getById`, the hidden preferences and the carousel's image list — and every query the full
 * render would also have prefetched is answered over the wire once the client asks.
 */
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import Router from 'next/router';
import { getQueryKey } from '@trpc/react-query';
import type { QueryKey } from '@tanstack/react-query';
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

let imageKeys: QueryKey[] | undefined;

/**
 * Every `image.getInfinite` query the page reads under this viewer's settings (the carousel's and
 * the page's own), from one client render, so the cache can be seeded under exactly the keys the
 * server's prefetch fills (the prefetch's input is pinned in `model-page-skip-prefetch.test.ts`).
 */
async function learnImageKeys() {
  if (imageKeys) return imageKeys;
  const wire = installTrpcWire({
    'model.getById': () => F.MODEL,
    'hiddenPreferences.getHidden': () => ({}),
    'image.getInfinite': () => ({ items: IMAGES, nextCursor: undefined }),
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(tree({ deferredSsr: false, initialMobile: false }));
  try {
    for (let i = 0; i < 200 && !host.querySelector('#gallery'); i++)
      await new Promise((r) => setTimeout(r, 10));
    const keys = queryClient
      .getQueryCache()
      .findAll({ queryKey: [['image', 'getInfinite']] })
      .map((q) => q.queryKey);
    if (!keys.length) throw new Error('harness: the page never asked for the carousel images');
    imageKeys = keys;
    return keys;
  } finally {
    root.unmount();
    host.remove();
    wire.restore();
  }
}

export type LoadedPage = {
  html: string;
  host: HTMLElement;
  hydrationErrors: string[];
  wire: ReturnType<typeof installTrpcWire>;
  unmount: () => void;
};

/**
 * The page's server HTML, in the DOM, and hydrating: `onPainted` runs between the two (the server
 * HTML on screen, nothing hydrated). Resolves once the client has mounted the full page.
 */
export async function loadModelPage(
  props: PageProps,
  onPainted?: (host: HTMLElement) => Promise<void> | void
): Promise<LoadedPage> {
  const keys = await learnImageKeys();
  // The setup file's one router object, which `useRouter` returns.
  Object.assign(Router, {
    query: { id: String(F.MODEL_ID), slug: ['lantern-glow-portrait-lora'], modelVersionId: '9301' },
    pathname: '/models/[id]/[[...slug]]',
    route: '/models/[id]/[[...slug]]',
    asPath: '/models/4201/lantern-glow-portrait-lora?modelVersionId=9301',
  });
  const wire = installTrpcWire({
    'hiddenPreferences.getHidden': () => ({}),
    ...LEFT_TO_THE_CLIENT,
  });
  // What getServerSideProps prefetched, dehydrated into the cache.
  queryClient.setQueryData(
    getQueryKey(trpc.model.getById, { id: F.MODEL_ID, excludeTrainingData: true }, 'query'),
    F.MODEL
  );
  queryClient.setQueryData(getQueryKey(trpc.hiddenPreferences.getHidden, undefined, 'query'), {});
  for (const key of keys)
    queryClient.setQueryData(key, {
      pages: [{ items: IMAGES, nextCursor: undefined }],
      pageParams: [null],
    });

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
