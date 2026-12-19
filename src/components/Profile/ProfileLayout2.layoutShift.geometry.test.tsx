/**
 * `/user/[username]`'s deferred shell (`ssrSignedInSkipPrefetchUser`'s `skip` arm), measured as a
 * page load: the real `ProfileLayout2` inside the real `AppLayout`, under the app cascade, its
 * server HTML painted, then hydrated until the full page has mounted. Only the network is
 * scripted (`installTrpcWire`); no module of this repo is mocked (`next/dynamic` is wrapped to time
 * its imports as a real load does, see `dyn`). The profile and its overview are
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
import { AutocompleteSearch } from '~/components/AutocompleteSearch/AutocompleteSearch';

// The App Router's pathname hook has no router outside Next; the page's path is what it returns.
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  usePathname: () => '/user/maker',
}));

/**
 * `next/dynamic`, real, with each loader recorded, so the server render and hydration see every
 * dynamic component in the state the real server and the real first client render do:
 *
 * - `ssr` components are rendered loaded by the real server, and the client preloads them before
 *   hydrating. `loadPage` waits for them before its server render (`settleSsrImports`).
 * - `ssr: false` components (the header's search and user menu) render their loading output on
 *   the server and on the hydrating render, then swap in once their import resolves. A loadable
 *   starts its import on its first render and keeps its state for every later render, which here
 *   includes the next test's: so each test gets fresh `ssr: false` loadables (`clientOnly.test`),
 *   whose import waits for a gate `loadPage` opens once the page has hydrated. The swap then
 *   always happens after hydration, inside the window the layout shift is scored over.
 *
 * Without this, an `ssr: false` import resolving between `renderToString` and `hydrateRoot` made
 * hydration render what the server HTML lacked: a hydration error that depended only on how fast
 * the dev server served the module.
 */
const dyn = vi.hoisted(() => {
  let open: () => void = () => {};
  const fresh = () => ({
    gate: new Promise<void>((res) => (open = res)),
    imports: new Set<Promise<unknown>>(),
    /** What each `ssr: false` import of this test resolved to. */
    resolved: [] as unknown[],
  });
  return {
    ssrImports: new Set<Promise<unknown>>(),
    clientOnly: {
      test: fresh(),
      generation: 0,
      /** Fresh `ssr: false` loadables and a closed gate, for the next page load. */
      reset() {
        this.test = fresh();
        this.generation++;
      },
      openGate: () => open(),
    },
  };
});
vi.mock('next/dynamic', async (importOriginal) => {
  const real = await importOriginal<{ default: typeof nextDynamic }>();
  const { createElement, forwardRef } = await import('react');
  const dynamic = real.default;
  type Arg = Parameters<typeof dynamic>[0];
  type Options = Parameters<typeof dynamic>[1];
  type LoaderFn = () => Promise<unknown>;
  // The loader is the first argument, or the `loader` of an options object passed first.
  const loaderOf = (arg: Arg): LoaderFn | undefined =>
    typeof arg === 'function'
      ? (arg as LoaderFn)
      : arg && typeof arg === 'object' && typeof (arg as { loader?: unknown }).loader === 'function'
      ? (arg as { loader: LoaderFn }).loader
      : undefined;
  const withLoader = (arg: Arg, loader: LoaderFn): Arg =>
    (typeof arg === 'function' ? loader : { ...(arg as object), loader }) as Arg;

  const recording = ((arg: Arg, options?: Options) => {
    const loader = loaderOf(arg);
    if (!loader) return dynamic(arg, options);
    const ssr = options?.ssr ?? (typeof arg === 'object' ? (arg as Options)?.ssr : undefined);
    if (ssr !== false) {
      return dynamic(
        withLoader(arg, () => {
          const imported = loader();
          dyn.ssrImports.add(Promise.resolve(imported));
          return imported;
        }),
        options
      );
    }
    // `ssr: false`: one real loadable per page load, its import held until the gate opens.
    let generation = -1;
    let Current: ReturnType<typeof dynamic> | undefined;
    const ClientOnly = forwardRef<unknown, object>((props, ref) => {
      if (generation !== dyn.clientOnly.generation || !Current) {
        generation = dyn.clientOnly.generation;
        Current = dynamic(
          withLoader(arg, () => {
            const t = dyn.clientOnly.test;
            const imported = t.gate.then(loader).then((loaded) => {
              t.resolved.push(loaded);
              return loaded;
            });
            t.imports.add(imported);
            return imported;
          }),
          options
        );
      }
      return createElement(Current as never, { ...props, ref });
    });
    return ClientOnly;
  }) as typeof dynamic;
  // `next/dynamic` is CommonJS (`exports.default`, `__esModule`), and the app's
  // `import dynamic from 'next/dynamic'` goes through Vite's CJS interop, which reads `.default`
  // only off an object marked `__esModule`. Both the module and the function carry the mark, as
  // the real module's do, so the import resolves to `recording` whichever of the two it is given.
  Object.assign(recording, { __esModule: true, default: recording });
  return { ...real, __esModule: true, default: recording };
});

/**
 * A resolved loadable flips its state a few microtasks after its import's promise settles, and
 * a resolved component can render further dynamic components: so each round waits a task past
 * the imports before rendering again, until a round starts no new import.
 */
async function settle(imports: Set<Promise<unknown>>, render: () => unknown) {
  for (let round = 0; round < 10; round++) {
    const started = imports.size;
    render();
    await Promise.allSettled([...imports]);
    await new Promise((r) => setTimeout(r, 0));
    if (imports.size === started) return;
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

  dyn.clientOnly.reset();
  await settle(dyn.ssrImports, () => renderToString(tree(viewport, deferredSsr)));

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
  // Hydrated: the `ssr: false` components load now and swap in, as on a real first load.
  dyn.clientOnly.openGate();
  await settle(dyn.clientOnly.test.imports, () => undefined);
  for (let i = 0; i < 5; i++) await nextLayout();
  for (const e of observer.takeRecords()) shifts.push(e as unknown as (typeof shifts)[number]);
  observer.disconnect();

  return {
    observed: observedViewport(),
    cascadeLoaded: cascadeEvidence().tailwindFlexUtilityResolves,
    /** The server HTML is the shell: the page's own content is not in it. */
    shell: !html.includes('data-testid="profile-sections"'),
    hydrationErrors,
    /** What this load's `ssr: false` imports resolved to. */
    clientOnlyLoaded: [...dyn.clientOnly.test.resolved],
    /** The header's search box (`ssr: false`), in the server HTML and on the hydrated page. */
    search: {
      server: html.includes('type="search"'),
      full: !!host.querySelector('input[type="search"]'),
    },
    server,
    full: box(main()!),
    sidebar: box(host.querySelector('[data-profile-sidebar]')!),
    cls: shifts.filter((s) => !s.hadRecentInput).reduce((sum, s) => sum + s.value, 0),
  };
}

/**
 * The `ssr: false` timing held: the header's search, loaded through the recorder, is absent from
 * the server HTML and on the page once hydrated, so its swap fell inside the scored window.
 */
function expectClientOnlySwap(g: Awaited<ReturnType<typeof loadPage>>) {
  expect(g.clientOnlyLoaded, 'the header search did not load through the recorder').toContain(
    AutocompleteSearch
  );
  expect(g.search).toEqual({ server: false, full: true });
}

describe.each(DESKTOPS)('/user shell → full page @$width (desktop)', (viewport) => {
  test('the main area keeps its place and width, and nothing shifts', async () => {
    const g = await loadPage(viewport, true);
    expect(g.observed).toEqual(viewport);
    expect(g.cascadeLoaded, 'the app cascade did not load').toBe(true);
    expect(g.shell, 'the server HTML was not the shell').toBe(true);
    expect(g.hydrationErrors).toEqual([]);
    expectClientOnlySwap(g);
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
  expectClientOnlySwap(g);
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
    expectClientOnlySwap(g);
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
