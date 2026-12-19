/**
 * `/user/[username]`'s deferred shell (`ssrSignedInSkipPrefetchUser`'s `skip` arm), measured as a
 * page load: the real `ProfileLayout2` inside the real `AppLayout`, under the app cascade, its
 * server HTML painted, then hydrated until the full page has mounted. Only the network is
 * scripted (`installTrpcWire`); no module of this repo is mocked (`next/dynamic` is wrapped only to
 * record its imports, see `dynamicImports`). The profile and its overview are
 * seeded into the cache, as getServerSideProps's prefetch is; every other procedure (the header's,
 * the sidebar's extras) fails unanswered, which leaves the page's frame as it is.
 *
 * The claim: the main area does not move or change width between the shell and the full page.
 */
import { renderToString } from 'react-dom/server';
import { hydrateRoot, type Root } from 'react-dom/client';
import Router from 'next/router';
import { getQueryKey } from '@trpc/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type nextDynamic from 'next/dynamic';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { box, cascadeEvidence, nextLayout, observedViewport } from '../../../test/geometry-setup';
import { installTrpcWire, trpcWireTree } from '../../../test/trpcWireHarness';
import { UserProfileLayout } from '~/components/Profile/ProfileLayout2';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IsClientProvider } from '~/providers/IsClientProvider';
import { BrowserRouterProvider } from '~/components/BrowserRouter/BrowserRouterProvider';
import { BrowsingLevelProvider } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { BrowsingSettingsAddonsProvider } from '~/providers/BrowsingSettingsAddonsProvider';
import { FiltersProvider } from '~/providers/FiltersProvider';
import { AdsProvider } from '~/components/Ads/AdsProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { queryClient, trpc } from '~/utils/trpc';
import { AccountProvider } from '~/components/CivitaiWrapped/AccountProvider';

// The App Router's pathname hook has no router outside Next; the page's path is what it returns.
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  usePathname: () => '/user/maker',
}));

/**
 * Every `next/dynamic` import the tree has started. A dynamic component (the header's search is
 * one, `ssr: false`) starts its import on its first render and switches from its loading output
 * to the component when the import resolves, and that state is shared by every later render.
 * Resolving between `renderToString` and `hydrateRoot` makes hydration render what the server
 * HTML lacks: a hydration error that depends only on how fast the dev server serves the module.
 * `next/dynamic` itself is real; this only records each loader's promise so `loadPage` can wait
 * for them before the server render.
 */
const dynamicImports = vi.hoisted(() => new Set<Promise<unknown>>());
vi.mock('next/dynamic', async (importOriginal) => {
  const real = await importOriginal<{ default: typeof nextDynamic }>();
  const dynamic = real.default;
  const recording: typeof dynamic = (loader, options) =>
    dynamic(
      typeof loader === 'function'
        ? () => {
            const imported = loader();
            dynamicImports.add(Promise.resolve(imported));
            return imported;
          }
        : loader,
      options
    );
  // `next/dynamic` is CommonJS (`exports.default`, `__esModule`), and the app's
  // `import dynamic from 'next/dynamic'` goes through Vite's CJS interop, which reads `.default`
  // only off an object marked `__esModule`. Both the module and the function carry the mark, as
  // the real module's do, so the import resolves to `recording` whichever of the two it is given.
  Object.assign(recording, { __esModule: true, default: recording });
  return { ...real, __esModule: true, default: recording };
});

/**
 * Renders the tree until it starts no new dynamic import, waiting for each one, so the server
 * render and hydration see every dynamic component in the same, resolved state. A resolved
 * component can render further dynamic components, hence the loop.
 */
async function settleDynamicImports(render: () => unknown) {
  for (let round = 0; round < 10; round++) {
    const started = dynamicImports.size;
    render();
    await Promise.allSettled([...dynamicImports]);
    if (dynamicImports.size === started) return;
  }
  throw new Error('the tree kept starting new next/dynamic imports after 10 renders');
}

const DESKTOPS = [
  { width: 1366, height: 768 },
  { width: 1920, height: 1080 },
] as const;
const PHONE = { width: 390, height: 844 } as const;
/** The sidebar column's width, as a literal: the contract, not a value read back from the code. */
const SIDEBAR = 320;

const profile = {
  id: 7,
  username: 'maker',
  image: null,
  profilePicture: null,
  bannedAt: null,
  deletedAt: null,
  muted: false,
  rank: null,
  cosmetics: [],
  links: [],
  memorial: null,
  creatorShopEnabled: false,
  stats: { followerCountAllTime: 20, thumbsUpCountAllTime: 3, downloadCountAllTime: 4 },
  profile: {
    message: null,
    messageAddedAt: null,
    coverImage: null,
    bio: null,
    location: null,
    privacySettings: null,
    profileSectionsSettings: null,
  },
};
const overview = { modelCount: 2, postCount: 1, imageCount: 3 };

let wire: ReturnType<typeof installTrpcWire> | undefined;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  root?.unmount();
  host?.remove();
  wire?.restore();
  root = host = wire = undefined;
});

/** The overview page's own content. */
function Page(_: { deferredSsr?: boolean }) {
  return <div data-testid="profile-sections" style={{ height: 400 }} />;
}

function tree(viewport: { height: number }, deferredSsr: boolean) {
  const page = <Page {...(deferredSsr ? { deferredSsr } : {})} />;
  // `_app`'s providers between the session and the page, in its order.
  return trpcWireTree(
    <IsClientProvider>
      <AccountProvider>
        <BrowsingLevelProvider>
          <BrowsingSettingsAddonsProvider>
            <FiltersProvider>
              <AdsProvider>
                <HiddenPreferencesProvider>
                  <BrowserRouterProvider>
                    <IntersectionObserverProvider>
                      {/* `_app`'s column and `BaseLayout`'s `main` container, which the sidebar's
                        `@max-sm:hidden` and the header's container queries read. */}
                      <div className="flex flex-col" style={{ height: viewport.height }}>
                        <div className="flex flex-1 overflow-hidden">
                          <ContainerProvider id="main" containerName="main" className="flex-1">
                            {UserProfileLayout(page)}
                          </ContainerProvider>
                        </div>
                      </div>
                    </IntersectionObserverProvider>
                  </BrowserRouterProvider>
                </HiddenPreferencesProvider>
              </AdsProvider>
            </FiltersProvider>
          </BrowsingSettingsAddonsProvider>
        </BrowsingLevelProvider>
      </AccountProvider>
    </IsClientProvider>,
    { viewer: { id: 12, username: 'viewer' }, flags: {} }
  );
}

const main = () => document.querySelector('main')?.parentElement ?? null;

/**
 * The server HTML painted, then hydrated until the full page has mounted. Returns the main
 * scroll area's box at each point and the layout shift the browser scored from the moment the
 * server HTML was on screen.
 */
async function loadPage(viewport: { width: number; height: number }, deferredSsr: boolean) {
  await page.viewport(viewport.width, viewport.height);
  // The resize can land after `page.viewport` resolves; the server render must see the same
  // width as hydration, or width-dependent markup differs between the two.
  await expect.poll(observedViewport).toEqual(viewport);
  await nextLayout();
  // The setup file's one router object, which `useRouter` returns.
  Object.assign(Router, {
    query: { username: 'maker' },
    pathname: '/user/[username]',
    asPath: '/user/maker',
  });
  wire = installTrpcWire({ 'event.getNavBanners': () => [] });
  // What getServerSideProps prefetched (the `skip` arm keeps these), dehydrated into the cache.
  queryClient.setQueryData(
    getQueryKey(trpc.userProfile.get, { username: 'maker' }, 'query'),
    profile
  );
  queryClient.setQueryData(
    getQueryKey(trpc.userProfile.overview, { username: 'maker' }, 'query'),
    overview
  );

  await settleDynamicImports(() => renderToString(tree(viewport, deferredSsr)));
  // Control for the recorder: the header's search is a dynamic import, so an empty set means the
  // `next/dynamic` mock never applied and the wait above waited for nothing.
  expect(dynamicImports.size, 'no next/dynamic import was recorded').toBeGreaterThan(0);

  host = document.createElement('div');
  const html = renderToString(tree(viewport, deferredSsr));
  host.innerHTML = html;
  document.body.appendChild(host);
  await nextLayout();
  const server = main() && box(main()!);

  const shifts: { value: number; hadRecentInput: boolean }[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) shifts.push(e as unknown as (typeof shifts)[number]);
  });
  observer.observe({ type: 'layout-shift' });

  const hydrationErrors: string[] = [];
  root = hydrateRoot(host, tree(viewport, deferredSsr), {
    onRecoverableError: (err) => hydrationErrors.push(String(err)),
  });
  // Mounted: the full page, the loader gone.
  await expect.element(page.getByTestId('profile-sections')).toBeInTheDocument();
  for (let i = 0; i < 5; i++) await nextLayout();
  for (const e of observer.takeRecords()) shifts.push(e as unknown as (typeof shifts)[number]);
  observer.disconnect();

  return {
    observed: observedViewport(),
    cascadeLoaded: cascadeEvidence().tailwindFlexUtilityResolves,
    /** The server HTML is the shell: the page's own content is not in it. */
    shell: !html.includes('data-testid="profile-sections"'),
    hydrationErrors,
    server,
    full: box(main()!),
    sidebar: box(host.querySelector('[data-profile-sidebar]')!),
    cls: shifts.filter((s) => !s.hadRecentInput).reduce((sum, s) => sum + s.value, 0),
  };
}

describe.each(DESKTOPS)('/user shell → full page @$width (desktop)', (viewport) => {
  test('the main area keeps its place and width, and nothing shifts', async () => {
    const g = await loadPage(viewport, true);
    expect(g.observed).toEqual(viewport);
    expect(g.cascadeLoaded, 'the app cascade did not load').toBe(true);
    expect(g.shell, 'the server HTML was not the shell').toBe(true);
    expect(g.hydrationErrors).toEqual([]);
    // The full page's sidebar column is there at its real width, so "unchanged" is a real claim.
    expect(g.sidebar.width).toBe(SIDEBAR);
    expect(g.full.left).toBe(SIDEBAR);
    expect(g.cls, 'layout shift scored from the shell to the full page').toBeLessThan(0.01);
    expect({ left: g.server!.left, width: g.server!.width }).toEqual({
      left: g.full.left,
      width: g.full.width,
    });
  });
});

test('control: the full page served as it is without the shell, at 1366', async () => {
  const g = await loadPage(DESKTOPS[0], false);
  expect(g.shell).toBe(false);
  expect(g.hydrationErrors).toEqual([]);
  expect(g.full.left).toBe(SIDEBAR);
  expect(g.cls).toBeLessThan(0.01);
  expect({ left: g.server!.left, width: g.server!.width }).toEqual({
    left: g.full.left,
    width: g.full.width,
  });
});

describe('/user shell → full page (phone)', () => {
  test('no sidebar column either way, and nothing shifts', async () => {
    const g = await loadPage(PHONE, true);
    expect(g.observed).toEqual(PHONE);
    expect(g.shell).toBe(true);
    expect(g.hydrationErrors).toEqual([]);
    // `@max-sm:hidden`: the column takes no room on a phone, with or without the shell.
    expect(g.sidebar.width).toBe(0);
    expect(g.full.left).toBe(0);
    expect(g.cls).toBeLessThan(0.01);
    expect({ left: g.server!.left, width: g.server!.width }).toEqual({
      left: g.full.left,
      width: g.full.width,
    });
  });
});
