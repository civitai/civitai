import * as React from 'react';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { hydrateRoot } from 'react-dom/client';
import { DEFAULT_THEME, MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as TrpcModule from '~/utils/trpc';

// No explicit `test/component-setup` import (it still runs as the project's setup file): importing
// it here re-registers its `next/router` stub over the one below, and the route query is lost.

/**
 * `/user/[username]` under `ssrSignedInSkipPrefetchUser`'s `skip` arm (`deferredSsr`), across a
 * real `renderToString` → `hydrateRoot` of the real `ProfileLayout2` (as `UserProfileLayout` hands
 * it the page). Its data hooks are fixed, its sidebar and navigation are probes, the header is real
 * down to its cover's `<img>` (under the real feature-flag and hidden-preferences providers), `Meta`
 * records what the page hands its `<head>`, and `AppLayout` is reduced to its loading / NotFound /
 * slots decision, so it cannot see geometry: the shell's layout shift is pinned in
 * `ProfileLayout2.layoutShift.geometry.test.tsx`.
 *
 * - The server HTML keeps the navigation and the header with its cover (usually the page's largest
 *   paint), byte for byte as the full page renders it, a skeleton in the sidebar's column and a
 *   loader in place of the sections, with the same `<head>` as the full page; the hydrating render reproduces it, and
 *   the rest renders once the client has mounted, around the same cover `<img>`.
 * - A missing profile is NotFound and a profile whose owner blocked the viewer is the blocked panel,
 *   on the server, never the shell: the `skip` arm keeps `userProfile.get` for exactly that
 *   (`src/tests/pages/user/user-page-skip-prefetch.test.ts`).
 */

const COVER_URL = 'cover-7c3f1e.jpeg';

const user = {
  id: 7,
  username: 'maker',
  profilePicture: null,
  bannedAt: null as Date | null,
  deletedAt: null,
  muted: false,
  rank: null,
  stats: { followerCountAllTime: 20, thumbsUpCountAllTime: 3, downloadCountAllTime: 4 },
  profile: {
    message: null,
    messageAddedAt: null,
    coverImage: {
      id: 41,
      url: COVER_URL,
      name: 'cover',
      type: 'image',
      width: 1600,
      height: 400,
      hash: null,
      nsfwLevel: 1,
      userId: 7,
      tags: [],
    },
  },
};

const m = vi.hoisted(() => ({
  user: null as unknown,
  shareable: undefined as boolean | undefined,
  // ONE router object, as Next's is.
  router: { pathname: '/user/[username]', query: {} as Record<string, string> },
  meta: [] as Record<string, unknown>[],
  features: {} as Record<string, boolean>,
}));

vi.mock('next/router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => m.router,
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  usePathname: () => '/user/maker',
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: (await import('../../../test/trpcProxyStub')).makeTrpcProxy({
    'userProfile.get': { useQuery: () => ({ isInitialLoading: false, data: m.user }) },
    'userProfile.overview': { useQuery: () => ({ data: { modelCount: 2 } }) },
    'creatorJourney.isMilestoneShareable': { useQuery: () => ({ data: m.shareable }) },
  }),
}));
vi.mock('~/components/Meta/Meta', () => ({
  Meta: (props: Record<string, unknown>) => {
    m.meta.push(props);
    return null;
  },
}));
vi.mock('~/components/AppLayout/AppLayout', () => ({
  AppLayout: ({
    loading,
    notFound,
    left,
    subNav,
    children,
  }: {
    loading?: boolean;
    notFound?: boolean;
    left?: ReactNode;
    subNav?: ReactNode;
    children: ReactNode;
  }) =>
    loading ? (
      <div data-testid="layout-loading" />
    ) : notFound ? (
      <div data-testid="not-found" />
    ) : (
      <div>
        {subNav}
        {left}
        {children}
      </div>
    ),
}));
vi.mock('~/components/TrackView/TrackView', () => ({ TrackView: () => null }));
vi.mock('~/hooks/hidden-preferences', async (o) => ({
  ...(await o<object>()),
  useHiddenPreferencesData: () => ({ blockedUsers: [] }),
}));
vi.mock('~/components/PageLoader/PageLoader', () => ({
  PageLoader: () => <div data-testid="page-loader" />,
}));
vi.mock('~/components/Profile/ProfileSidebar', () => ({
  ProfileSidebar: () => <div data-testid="profile-sidebar" />,
}));
vi.mock('~/components/Profile/ProfileNavigation', () => ({
  ProfileNavigation: () => <div data-testid="profile-navigation" />,
  SubnavProfileNavigation: () => <div data-testid="profile-navigation" />,
}));
const stub = vi.hoisted(() => () => null);
vi.mock('~/components/UserAvatar/UserAvatar', async (o) => ({
  ...(await o<object>()),
  UserAvatar: stub,
}));
vi.mock('~/components/HideUserButton/BlockUserButton', async (o) => ({
  ...(await o<object>()),
  BlockUserButton: stub,
}));
vi.mock('~/components/LoginRedirect/LoginRedirect', async (o) => ({
  ...(await o<object>()),
  LoginRedirect: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const { UserProfileLayout } = await import('~/components/Profile/ProfileLayout2');
const { ContainerProvider } = await import('~/components/ContainerProvider/ContainerProvider');
const { FixedFeatureFlagsProvider } = await import('~/providers/FeatureFlagsContext');
const { BrowserSettingsProvider } = await import('~/providers/BrowserSettingsProvider');
const { HiddenPreferencesProvider } = await import(
  '~/components/HiddenPreferences/HiddenPreferencesProvider'
);

const HYDRATION_RE =
  /(Hydration failed|An error occurred during hydration|The server HTML was replaced|Expected server HTML|did not match|Text content does not match)/i;

let consoleErrors: string[] = [];
let recoverable: string[] = [];
let restoreConsole: (() => void) | null = null;
const roots: Root[] = [];
const containers: HTMLElement[] = [];

beforeEach(() => {
  viewer = DESKTOP;
  m.user = user;
  m.shareable = undefined;
  m.router.query = { username: 'maker' };
  m.meta = [];
  m.features = {};
  consoleErrors = [];
  recoverable = [];
  const original = console.error;
  console.error = ((...args: unknown[]) => {
    consoleErrors.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
    original.apply(console, args as []);
  }) as typeof console.error;
  restoreConsole = () => {
    console.error = original;
  };
});

afterEach(() => {
  restoreConsole?.();
  for (const r of roots.splice(0)) r.unmount();
  for (const c of containers.splice(0)) c.remove();
});

async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const hydrationErrors = () => [
  ...recoverable,
  ...consoleErrors.filter((e) => HYDRATION_RE.test(e)),
];

/** The overview page's own content, as a probe. */
function ProfileOverview(_: { deferredSsr?: boolean; initialMobile?: boolean }) {
  return <div data-testid="profile-sections" />;
}

/** The viewer: the app container's width, and the page props `profileLayoutSeedProps` added. */
type Viewer = { width: number; initialMobile?: boolean };
const DESKTOP: Viewer = { width: 1280 };
let viewer: Viewer = DESKTOP;

function Tree({ client, deferredSsr }: { client: QueryClient; deferredSsr: boolean }) {
  const { width, initialMobile } = viewer;
  // As `_app` does: the layout gets the page element with the page's props.
  return (
    <SignedOutSessionProvider>
      <QueryClientProvider client={client}>
        <MantineProvider theme={{ colors: { accent: DEFAULT_THEME.colors.orange } }}>
          <FixedFeatureFlagsProvider flags={m.features}>
            {/* The cover passes the viewer's hidden preferences; none are set here. */}
            <BrowserSettingsProvider>
              <HiddenPreferencesProvider>
                {/* The app's own container, which the header measures for its phone layout. */}
                <div style={{ width }}>
                  <ContainerProvider containerName="main">
                    {UserProfileLayout(
                      <ProfileOverview
                        {...(deferredSsr ? { deferredSsr } : {})}
                        {...(initialMobile !== undefined ? { initialMobile } : {})}
                      />
                    )}
                  </ContainerProvider>
                </div>
              </HiddenPreferencesProvider>
            </BrowserSettingsProvider>
          </FixedFeatureFlagsProvider>
        </MantineProvider>
      </QueryClientProvider>
    </SignedOutSessionProvider>
  );
}

/** The server render alone: its HTML and the last `Meta` props it rendered. */
function serverRender(deferredSsr: boolean) {
  m.meta = [];
  const html = renderToString(<Tree client={new QueryClient()} deferredSsr={deferredSsr} />);
  return { html, meta: m.meta.at(-1) };
}

async function serverThenHydrate(server: boolean, client = server) {
  const { html } = serverRender(server);
  // The "server" render runs in the browser, so React warns about `useLayoutEffect` in
  // `renderToString`; only the hydration is measured.
  consoleErrors = [];
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);
  containers.push(container);
  // Hydration adopts the server's nodes: the cover `<img>` as the server sent it.
  const serverCover = coverImg(container);
  roots.push(
    hydrateRoot(container, <Tree client={new QueryClient()} deferredSsr={client} />, {
      onRecoverableError: (err) =>
        recoverable.push(err instanceof Error ? err.message : String(err)),
    })
  );
  await flush();
  return { html, container, serverCover };
}

const has = (html: string, id: string) => html.includes(`data-testid="${id}"`);
const count = (html: string, id: string) => html.split(`data-testid="${id}"`).length - 1;
const CONTENT = ['profile-sidebar', 'profile-sections'];
const coverImg = (root: ParentNode) =>
  [...root.querySelectorAll('img')].find((img) => img.src.includes(COVER_URL)) ?? null;
/** The cover `<img>` tags in a server HTML string. */
const coverTags = (html: string) => {
  const root = document.createElement('div');
  root.innerHTML = html;
  return [...root.querySelectorAll('img')]
    .filter((img) => img.src.includes(COVER_URL))
    .map((img) => img.outerHTML);
};

describe('profile — deferredSsr (ssrSignedInSkipPrefetchUser skip arm)', () => {
  test('INSTRUMENT CHECK: hydrating the shell with the full page IS reported as a mismatch', async () => {
    await serverThenHydrate(true, false);
    expect(hydrationErrors().length).toBeGreaterThan(0);
  });

  test('deferredSsr false (flag off, anonymous, bots, every other profile tab): as before', async () => {
    const { html } = await serverThenHydrate(false);
    // Positive control: the probes and the cover do reach the server HTML.
    expect(CONTENT.filter((id) => !has(html, id))).toEqual([]);
    expect(coverTags(html)).toHaveLength(1);
    expect(has(html, 'page-loader')).toBe(false);
    expect(hydrationErrors()).toEqual([]);
  });

  test('server HTML is the navigation, the header and one loader; it hydrates with no mismatch, then the rest renders', async () => {
    const { html, container, serverCover } = await serverThenHydrate(true);

    expect(count(html, 'page-loader')).toBe(1);
    expect(has(html, 'profile-navigation')).toBe(true);
    expect(CONTENT.filter((id) => has(html, id))).toEqual([]);
    expect(hydrationErrors()).toEqual([]);
    // Mounted: the rest, the loader gone.
    for (const id of CONTENT)
      expect(container.querySelector(`[data-testid="${id}"]`), id).not.toBeNull();
    expect(container.querySelector('[data-testid="page-loader"]')).toBeNull();
    // The cover the server sent is the one the full page shows: not replaced by a second <img>.
    expect(serverCover).not.toBeNull();
    expect(coverImg(container)).toBe(serverCover);
  });

  // The classic cover and the redesign's are different components.
  test.each([false, true])(
    "the shell's server HTML has the cover, the page's largest paint, at high priority, exactly as the full page's (redesign %s)",
    (redesign) => {
      m.features = { profileRedesign: redesign };
      const shell = coverTags(serverRender(true).html);
      const full = coverTags(serverRender(false).html);

      expect(shell).toHaveLength(1);
      const img = document.createElement('div');
      img.innerHTML = shell[0];
      expect(img.firstElementChild?.getAttribute('fetchpriority')).toBe('high');
      expect(img.firstElementChild?.getAttribute('loading')).toBe('eager');
      expect(shell).toEqual(full);
    }
  );

  test('the shell fills <head> exactly as the full page does', () => {
    const full = serverRender(false).meta;
    const shell = serverRender(true).meta;

    expect(shell).toMatchObject({ canonical: '/user/maker', deIndex: false });
    expect(shell?.title).toEqual(expect.stringContaining('maker'));
    expect(shell).toEqual(full);
  });

  test("a shared milestone link: the shell's og:image is the card, as the full page's is", () => {
    m.router.query = { username: 'maker', milestone: 'supernova' };
    m.shareable = true;
    const full = serverRender(false).meta;
    const shell = serverRender(true).meta;

    expect(shell?.ogEndpoint).toBe('/api/og?type=milestone&id=7.supernova');
    expect(shell).toEqual(full);
  });

  test('a banned account: the shell is noindex, as the full page is', () => {
    m.user = { ...user, bannedAt: new Date('2026-10-01') };
    const full = serverRender(false).meta;
    const shell = serverRender(true).meta;

    expect(shell?.deIndex).toBe(true);
    expect(shell).toEqual(full);
  });

  test('a profile the viewer gets none of: NotFound on the server, not the shell', () => {
    m.user = null;
    const { html } = serverRender(true);

    expect(has(html, 'not-found')).toBe(true);
    expect(has(html, 'page-loader')).toBe(false);
  });

  test('a profile whose owner blocked the viewer: the blocked panel on the server, not the shell', () => {
    m.user = { ...user, blockedByThem: true };
    const { html } = serverRender(true);

    expect(html).toContain('has blocked you');
    expect(has(html, 'page-loader')).toBe(false);
  });
});

/**
 * `profileUaLayoutSeed`: the profile's phone-or-wider layout on the server and in the hydrating
 * render comes from the request's user agent (`initialMobile`, from `profileLayoutSeedProps`).
 * The server cannot measure the container, so without it a phone gets the wider layout in the
 * HTML and switches to the phone layout once measured, moving the whole page (the /user layout
 * shift on phones). Here the phone layout is told apart by the header's inline sidebar: the wider
 * layout draws the sidebar in its column only, the phone layout in the header as well.
 */
describe('profile — the layout seeded from the user agent (profileUaLayoutSeed)', () => {
  const PHONE = 390;
  /** The sidebar probes in a root: the column's, plus the header's on the phone layout. */
  const sidebars = (root: ParentNode) => [
    ...root.querySelectorAll('[data-testid="profile-sidebar"]'),
  ];
  /** Long enough for the container to be measured after mount (the INSTRUMENT CHECK proves it). */
  async function settle() {
    await flush();
    for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    await flush();
  }

  test('INSTRUMENT CHECK: a phone with no seed (flag off) renders the wider layout, then switches once measured', async () => {
    viewer = { width: PHONE };
    const { html, container } = await serverThenHydrate(false);
    await settle();

    expect(count(html, 'profile-sidebar')).toBe(1);
    expect(sidebars(container)).toHaveLength(2);
  });

  test.each([false, true])(
    'a phone seeded from its user agent: the phone layout in the server HTML, hydrated with no mismatch, and kept once measured (redesign %s)',
    async (redesign) => {
      m.features = { profileRedesign: redesign };
      viewer = { width: PHONE, initialMobile: true };
      const { html, container } = await serverThenHydrate(false);
      // The nodes hydration adopted from the server HTML.
      const adopted = sidebars(container);
      await settle();

      expect(count(html, 'profile-sidebar')).toBe(2);
      expect(hydrationErrors()).toEqual([]);
      // Measured as a phone: the adopted nodes themselves, not a remount with the same markup
      // (`toEqual` compares DOM nodes structurally, so it would pass a remount).
      const after = sidebars(container);
      expect(after).toHaveLength(adopted.length);
      adopted.forEach((node, i) => expect(after[i]).toBe(node));
    }
  );

  test('a wrong guess (a phone user agent in a wide window) is corrected once measured', async () => {
    viewer = { width: 1280, initialMobile: true };
    const { html, container } = await serverThenHydrate(false);
    await settle();

    expect(count(html, 'profile-sidebar')).toBe(2);
    expect(hydrationErrors()).toEqual([]);
    expect(sidebars(container)).toHaveLength(1);
  });

  test('a desktop user agent renders exactly what an unseeded page does', async () => {
    viewer = { width: 1280 };
    const unseeded = serverRender(false).html;
    viewer = { width: 1280, initialMobile: false };
    const seeded = serverRender(false).html;

    expect(count(seeded, 'profile-sidebar')).toBe(1);
    expect(seeded).toEqual(unseeded);
  });

  test("the deferred shell on a seeded phone: the header's phone layout on the server, hydrated with no mismatch", async () => {
    viewer = { width: PHONE, initialMobile: true };
    const { html, container } = await serverThenHydrate(true);
    await settle();

    // The column holds the skeleton; the header's inline sidebar is the phone layout's.
    expect(count(html, 'profile-sidebar')).toBe(1);
    expect(has(html, 'page-loader')).toBe(true);
    expect(hydrationErrors()).toEqual([]);
    expect(sidebars(container)).toHaveLength(2);
  });
});
