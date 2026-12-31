// @vitest-environment happy-dom
import { dehydrate, QueryClient } from '@tanstack/react-query';
import { getQueryKey } from '@trpc/react-query';
import { getCookies } from 'cookies-next';
import type * as NextRouterModule from 'next/router';
import type { ComponentType, ReactNode } from 'react';
import { act, createElement as h, StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BrowserSettingsModule from '~/providers/BrowserSettingsProvider';
import type * as DeviceHelpersModule from '~/utils/device-helpers';
import type * as PrivacyUiModule from '~/components/Consent/privacy-ui';
import type * as CookiesHelpersModule from '~/utils/cookies-helpers';

/**
 * The shell boot (`useShellBootstrap` + the providers' shell paths), driven through the real
 * providers `_app` wires it into, on the REAL tRPC client with only `fetch` stubbed: every request
 * a run makes is counted, and every cache entry is read under tRPC's own keys.
 *
 * `ShellApp` below is `_app`'s wiring reduced to those providers. That it matches `_app` is pinned
 * by `src/tests/pages/app-shell-wiring.test.ts`.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The page's route query as the router holds it once restored (a shell render's own is empty; see
// `shell-route-query.ts`). Reset before each test.
const router = {
  asPath: '/images/101',
  query: { imageId: '101' } as Record<string, string>,
  pathname: '/images/[imageId]',
};
/** Every cookie the referral provider writes, in order. */
const { cookieWrites } = vi.hoisted(() => ({ cookieWrites: [] as [string, unknown][] }));
/** Faro's pause, observed: an abandoned shell must stop its RUM beacons before it leaves. */
const { pauseRum } = vi.hoisted(() => ({ pauseRum: vi.fn() }));
vi.mock('~/utils/faro/pauseRum', () => ({ pauseRum }));
vi.mock('~/utils/cookies-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof CookiesHelpersModule>();
  return {
    ...actual,
    setCookie: (key: string, data: unknown, expires?: Date) => {
      cookieWrites.push([key, data]);
      return actual.setCookie(key, data, expires);
    },
  };
});
vi.mock('next/router', async (importOriginal) => ({
  ...(await importOriginal<typeof NextRouterModule>()),
  useRouter: () => router,
}));
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsModule>()),
  useBrowsingSettings: (select: (s: { allowAds: boolean }) => unknown) =>
    select({ allowAds: true }),
}));
vi.mock('~/utils/device-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DeviceHelpersModule>()),
  isBraveBrowser: async () => false,
}));
// Its real module opens the signals worker.
vi.mock('~/components/Signals/SignalsProvider', () => ({
  useSignalContext: () => ({ worker: null }),
}));
vi.mock('~/components/Consent/privacy-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof PrivacyUiModule>()),
  detectPrivacyUi: () => undefined,
}));
/** Every ad script `AdsProvider` has Next load, by id or src. Inline ones run, as Next runs them. */
const { adScripts } = vi.hoisted(() => ({ adScripts: [] as string[] }));
vi.mock('next/script', async () => {
  const { useEffect } = await import('react');
  return {
    default: function ScriptRecorder(props: {
      id?: string;
      src?: string;
      dangerouslySetInnerHTML?: { __html: string };
    }) {
      useEffect(() => {
        adScripts.push(props.id ?? props.src ?? '(anonymous)');
        if (props.dangerouslySetInnerHTML) new Function(props.dangerouslySetInnerHTML.__html)();
      }, []); // eslint-disable-line react-hooks/exhaustive-deps
      return null;
    },
  };
});

const { trpc, queryClient } = await import('~/utils/trpc');
const { AppProvider, useAppContext } = await import('~/providers/AppProvider');
const { SessionProvider, useSession } = await import('~/providers/SessionProvider');
const { FeatureFlagsProvider, useFeatureFlags, useFeatureFlagsReady } = await import(
  '~/providers/FeatureFlagsProvider'
);
const { ThirdPartyConsentProvider } = await import(
  '~/components/Consent/ThirdPartyConsentProvider'
);
const { useThirdPartyConsent } = await import('~/components/Consent/consent.context');
const { CivitaiSessionProvider, useCivitaiSessionContext } = await import(
  '~/components/CivitaiWrapped/CivitaiSessionProvider'
);
const { IsClientProvider } = await import('~/providers/IsClientProvider');
const { ReferralsProvider } = await import('~/components/Referrals/ReferralsProvider');
const { AdsProvider, useAdsContext } = await import('~/components/Ads/AdsProvider');
const { ShellBootstrapProvider, useShellBootstrap, useShellReady } = await import(
  '~/components/Shell/ShellBootstrapProvider'
);
const { shellFallbackUrl, shellNavigation } = await import('~/components/Shell/shell-page-data');
const { parseCookies } = await import('~/shared/utils/cookies');
const { BrowsingSettingsAddonsProvider } = await import(
  '~/providers/BrowsingSettingsAddonsProvider'
);
const { useSiteAlerts } = await import('~/components/SiteAlerts/SiteAlertStrips');
const { useEventPromos } = await import('~/components/Events/useEventPromos');
const { useQueryHiddenPreferences } = await import(
  '~/hooks/hidden-preferences/useHiddenPreferences'
);
const { useGetAnnouncements } = await import('~/components/Announcements/announcements.utils');
const { useNotificationAreaAnnouncements, useQueryNotificationsCount } = await import(
  '~/components/Notifications/notifications.utils'
);
const { clientTransformer } = await import('~/shared/utils/trpc-union-transformer');

// ── Fixtures ────────────────────────────────────────────────────────────────────────────────────

const OWNER = {
  id: 7,
  username: 'owner',
  isModerator: false,
  tier: 'free',
  createdAt: '2024-01-02T03:04:05.000Z',
};
const SESSION = { user: OWNER, expires: '2026-11-21T00:00:00.000Z' };
const SETTINGS = {
  features: { chat: false },
  chat: { muteSounds: true, acknowledged: true },
  allowAds: true,
  disableHidden: false,
};
const FOLLOWING = [11, 12];
const CHAT_SETTINGS = { muteSounds: true, replaceBadWords: false, acknowledged: true };
const NAV_BANNERS = [{ id: 'event:fixture', title: 'Fixture event', href: '/events/fixture' }];
const EVENT_COSMETIC = {
  available: true,
  obtained: true,
  equipped: false,
  data: {},
  cosmetic: null,
};
const EVENT_SEEDS = [
  { event: 'fixture', access: 'open', cosmetic: EVENT_COSMETIC },
  // No cosmetic read: its query is left for the client.
  { event: 'other', access: 'closed' },
];
// The overlay overrides one host flag (`chat`), so a merge in the wrong order shows.
const FLAGS = { shellImages: true, canViewNsfw: false, chat: true };
const USER_FLAGS = { chat: false, fixtureToggle: true };
const TEXAS = { countryCode: 'US', regionCode: 'TX', fullLocationCode: 'US:TX' };
const CALIFORNIA = { countryCode: 'US', regionCode: 'CA', fullLocationCode: 'US:CA' };
const TOS_META = { hash: 'tos-hash', baseline: 'tos-baseline', fieldKeys: { blue: 'tosBlue' } };
const SITE_ALERTS = {
  version: 3,
  alerts: [
    {
      id: 9,
      severity: 'warning',
      title: 'Fixture incident',
      message: null,
      paths: ['/images'],
      surfaces: ['everywhere'],
      domains: ['blue'],
      startsAt: '2026-10-22T00:00:00.000Z',
      endsAt: '2026-10-23T00:00:00.000Z',
      dismissible: true,
    },
  ],
};
// As the page data carries it: JSON, so the dates are strings.
const ANNOUNCEMENTS = [
  {
    id: 41,
    title: 'Fixture announcement',
    content: 'Fixture content',
    emoji: null,
    color: 'blue',
    metadata: {},
    createdAt: '2026-10-20T00:00:00.000Z',
    startsAt: '2026-10-20T00:00:00.000Z',
    endsAt: null,
  },
];
const BROWSING_SETTINGS_ADDONS = [
  { type: 'all', nsfwLevels: [], excludedTags: [], generationDefaultValues: {} },
];
const HIDDEN_PREFERENCES = { hiddenTags: [], hiddenUsers: [], hiddenModels: [], hiddenImages: [] };
const IMAGE = { id: 101, nsfwLevel: 4, userId: 7, createdAt: new Date('2025-05-06T07:08:09.000Z') };

const imageKey = getQueryKey(trpc.image.get, { id: 101 }, 'query');
const liveNowKey = getQueryKey(trpc.system.getLiveNow, undefined, 'query');
const hiddenKey = getQueryKey(trpc.hiddenPreferences.getHidden, undefined, 'query');

/** `trpcState` as `createServerSideProps` dehydrates it: the server transformer's serialize. */
function trpcStateFor(image: typeof IMAGE) {
  const qc = new QueryClient();
  qc.setQueryData(imageKey, image);
  // Both page resolvers prefetch the viewer's hidden preferences (a NotFound for a blocked creator).
  qc.setQueryData(hiddenKey, HIDDEN_PREFERENCES);
  return JSON.parse(JSON.stringify(clientTransformer.output.serialize(dehydrate(qc))));
}

/** A 200 body shaped like `GET /api/page-data/images/[imageId]`'s (`ShellPageData`). */
function payload(over: Record<string, unknown> = {}) {
  return {
    session: SESSION,
    settings: SETTINGS,
    tosMeta: TOS_META,
    siteAlerts: SITE_ALERTS,
    announcements: ANNOUNCEMENTS,
    // The viewer has not switched site announcements off.
    siteAnnouncementsOff: false,
    browsingSettingsAddons: BROWSING_SETTINGS_ADDONS,
    following: FOLLOWING,
    liveNow: true,
    navBanners: NAV_BANNERS,
    eventSeeds: EVENT_SEEDS,
    flags: FLAGS,
    userFeatureFlags: USER_FLAGS,
    chatSettings: CHAT_SETTINGS,
    region: TEXAS,
    adsGated: true,
    trpcState: trpcStateFor(IMAGE),
    ...over,
  };
}

const SERVER_DOMAINS = {
  green: { primary: 'civitai.green', aliases: [] },
  blue: { primary: 'civitai.com', aliases: [] },
  red: { primary: 'civitai.red', aliases: [] },
};

/** The props a static-shell server render hands `_app`: nothing viewer-dependent. */
function shellPageProps(over: Record<string, unknown> = {}) {
  return {
    shell: true,
    cookies: parseCookies({}),
    hasAuthCookie: true,
    flags: { shellImages: true },
    // Viewer-independent, so the shell render itself carries it (`_app`'s shell seeds).
    browsingSettingsAddons: BROWSING_SETTINGS_ADDONS,
    liveNow: true,
    verifiedBot: null,
    ...over,
  };
}

/** The props a full server render of the same page hands `_app` for the same viewer. */
function fullRenderPageProps(data: ReturnType<typeof payload>) {
  return {
    session: data.session,
    cookies: parseCookies(getCookies()),
    hasAuthCookie: true,
    flags: data.flags,
    userFeatureFlags: data.userFeatureFlags,
    settings: data.settings,
    following: data.following,
    chatSettings: data.chatSettings,
    navBanners: data.navBanners,
    eventSeeds: data.eventSeeds,
    tosMeta: data.tosMeta,
    siteAlerts: data.siteAlerts,
    announcements: data.announcements,
    siteAnnouncementsOff: data.siteAnnouncementsOff,
    browsingSettingsAddons: data.browsingSettingsAddons,
    liveNow: data.liveNow,
    region: data.region,
    verifiedBot: null,
    adsGated: data.adsGated,
    trpcState: data.trpcState,
  };
}

// ── Harness ─────────────────────────────────────────────────────────────────────────────────────

type Observed = {
  session: unknown;
  sessionStatus: string;
  flags: Record<string, unknown>;
  flagsReady: boolean;
  region: unknown;
  verifiedBot: unknown;
  regionPending: unknown;
  tosMeta: unknown;
  siteAlerts: unknown;
  consent: { required: boolean; allowed: boolean; consent: unknown };
  consentCookie: unknown;
  disableHidden: boolean;
  adsGated: boolean;
  shellReady: boolean;
};

/** Every committed render's view, in order. */
const commits: Observed[] = [];
const last = () => commits[commits.length - 1];
/** `useAdsContext().adsEnabled` at every commit: what decides whether an ad slot renders. */
const adsEnabledCommits: boolean[] = [];

function AdsReader() {
  const { adsEnabled } = useAdsContext();
  useEffect(() => {
    adsEnabledCommits.push(adsEnabled);
  });
  return null;
}

function ImageConsumer() {
  trpc.image.get.useQuery({ id: 101 });
  return null;
}

/** `useQueryHiddenPreferences().isLoading` at every commit of the app-shell consumers. */
const hiddenLoadingCommits: boolean[] = [];
/** The announcement ids the notification area shows, at every commit of the app-shell consumers. */
const areaCommits: number[][] = [];

/**
 * The app-shell queries a page's layout and `_app` read on EVERY page, from the first render — the
 * header's site-alert and nav-banner strips (`NavAnnouncementSlot`), the hidden preferences
 * (`HiddenPreferencesProvider`), the announcements and the bell's count. Mounted, like `AppLayout`
 * mounts them, whether or not the shell is ready.
 */
function AppShellConsumers() {
  useSiteAlerts();
  useEventPromos();
  const { isLoading: hiddenLoading } = useQueryHiddenPreferences();
  useEffect(() => {
    hiddenLoadingCommits.push(hiddenLoading);
  });
  useGetAnnouncements();
  const { data: areaAnnouncements } = useNotificationAreaAnnouncements();
  useEffect(() => {
    areaCommits.push(areaAnnouncements.map((a) => a.id));
  });
  useQueryNotificationsCount();
  return null;
}

function Probe({
  adsGated,
  consentCookie,
  withAds,
  withAppShell,
}: {
  adsGated: boolean;
  consentCookie: unknown;
  withAds: boolean;
  withAppShell: boolean;
}) {
  const session = useSession();
  const flags = useFeatureFlags();
  const flagsReady = useFeatureFlagsReady();
  const app = useAppContext();
  const consent = useThirdPartyConsent();
  const civitai = useCivitaiSessionContext();
  const shellReady = useShellReady();
  const view: Observed = {
    session: session.data,
    sessionStatus: session.status,
    flags,
    flagsReady,
    region: app.region,
    verifiedBot: app.verifiedBot,
    regionPending: app.regionPending,
    tosMeta: app.tosMeta,
    siteAlerts: app.siteAlerts,
    consent: { required: consent.required, allowed: consent.allowed, consent: consent.consent },
    consentCookie,
    disableHidden: civitai.settings.disableHidden,
    adsGated,
    shellReady,
  };
  useEffect(() => {
    commits.push(view);
  });
  // A shell page renders its content only once the shell is ready.
  return h(
    'div',
    null,
    shellReady ? h(ImageConsumer) : null,
    withAds ? h(AdsReader) : null,
    withAppShell ? h(AppShellConsumers) : null
  );
}

type PageProps = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** `_app`'s shell wiring, reduced to the providers it touches. */
function ShellApp({
  pageProps,
  withAds = false,
  withAppShell = false,
}: {
  pageProps: PageProps;
  withAds?: boolean;
  withAppShell?: boolean;
}) {
  const {
    session,
    cookies: pageCookies,
    flags,
    userFeatureFlags,
    settings,
    following,
    liveNow = false,
    chatSettings,
    navBanners,
    eventSeeds,
    tosMeta,
    siteAlerts,
    announcements,
    siteAnnouncementsOff,
    browsingSettingsAddons,
    region,
    verifiedBot = null,
    hasAuthCookie: pageHasAuthCookie,
    adsGated: pageAdsGated = false,
    shell,
  } = pageProps;
  const [bootedShell] = useState(() => shell === true);
  const {
    cookies,
    hasAuthCookie,
    adsGated,
    sessionSeed,
    flagsSeed,
    appShell,
    referralsPending,
    status,
  } = useShellBootstrap(bootedShell, {
    onShellPage: shell === true,
    cookies: pageCookies,
    hasAuthCookie: pageHasAuthCookie,
    adsGated: pageAdsGated,
  });

  const probed = h(Probe, { adsGated, consentCookie: cookies.consent, withAds, withAppShell });
  // As `_app` wraps the page: the provider seeded from the page's `browsingSettingsAddons`.
  const probe = withAppShell
    ? h(BrowsingSettingsAddonsProvider, { initialData: browsingSettingsAddons } as never, probed)
    : probed;
  const app = h(
    AppProvider,
    {
      seed: 1,
      canIndex: false,
      settings,
      following,
      liveNow,
      chatSettings,
      navBanners,
      eventSeeds,
      tosMeta,
      siteAlerts,
      announcements,
      siteAnnouncementsOff,
      region,
      domain: 'blue',
      host: 'civitai.com',
      serverDomains: SERVER_DOMAINS,
      availableOAuthProviders: [],
      verifiedBot,
      isAuthed: !!session || hasAuthCookie,
      shell: appShell,
    } as never,
    h(
      ThirdPartyConsentProvider,
      { initialConsent: cookies.consent, loggedIn: !!session || hasAuthCookie } as never,
      h(
        SessionProvider,
        {
          session: session ? session : !hasAuthCookie ? null : undefined,
          seed: sessionSeed,
          refetchOnWindowFocus: false,
        } as never,
        h(
          IsClientProvider,
          null,
          h(
            FeatureFlagsProvider,
            { flags, userFlags: userFeatureFlags, seed: flagsSeed } as never,
            h(
              CivitaiSessionProvider,
              { disableHidden: cookies.disableHidden } as never,
              h(
                ReferralsProvider,
                { ...cookies.referrals, pending: referralsPending } as never,
                withAds ? h(AdsProvider, { gated: adsGated } as never, probe) : probe
              )
            )
          )
        )
      )
    )
  );
  return status ? h(ShellBootstrapProvider, { status } as never, app) : app;
}

const Wrapped = trpc.withTRPC(ShellApp as never) as unknown as ComponentType<{
  pageProps: PageProps;
  withAds?: boolean;
  withAppShell?: boolean;
}>;

// ── Transport ───────────────────────────────────────────────────────────────────────────────────

/** Every request the run made: path + query. */
const requests: string[] = [];
let pageDataAnswer: () => Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stubFetch() {
  requests.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const raw = input instanceof Request ? input.url : String(input);
      const url = new URL(raw, 'http://localhost');
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname.startsWith('/api/page-data')) return pageDataAnswer();
      if (url.pathname === '/api/auth/session') return json({});
      return json({ error: 'unexpected request in test' }, 500);
    })
  );
}

const trpcRequests = () => requests.filter((r) => r.startsWith('/api/trpc'));
/** The procedures the run's tRPC requests asked for, batched ones split, sorted. */
const trpcProcedures = () =>
  trpcRequests()
    .flatMap((r) => r.split('?')[0].slice('/api/trpc/'.length).split(','))
    .sort();

/** A `window.__civShell` the test resolves when it chooses. */
function deferredShell() {
  let resolve!: (res: Response) => void;
  window.__civShell = new Promise<Response>((r) => {
    resolve = r;
  });
  return resolve;
}

let root: Root | undefined;

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** The same tree again with new props, as Next re-renders `_app` when the router changes. */
async function rerender(pageProps: PageProps) {
  await act(async () => {
    root?.render(h(Wrapped, { pageProps }));
  });
  await settle();
}

async function render(
  pageProps: PageProps,
  { withAds = false, strict = false, withAppShell = false } = {}
) {
  const tree: ReactNode = h(Wrapped, { pageProps, withAds, withAppShell });
  root = createRoot(document.createElement('div'));
  await act(async () => {
    root?.render(strict ? h(StrictMode, null, tree) : tree);
  });
  await settle();
}

const cached = () => ({
  getSettings: queryClient.getQueryData(getQueryKey(trpc.user.getSettings, undefined, 'query')),
  getFeatureFlags: queryClient.getQueryData(
    getQueryKey(trpc.user.getFeatureFlags, undefined, 'query')
  ),
  getFollowingUsers: queryClient.getQueryData(
    getQueryKey(trpc.user.getFollowingUsers, undefined, 'query')
  ),
  chatGetUserSettings: queryClient.getQueryData(
    getQueryKey(trpc.chat.getUserSettings, undefined, 'query')
  ),
  getNavBanners: queryClient.getQueryData(
    getQueryKey(trpc.event.getNavBanners, undefined, 'query')
  ),
  eventGetAccess: ['fixture', 'other'].map((event) =>
    queryClient.getQueryData(getQueryKey(trpc.event.getAccess, { event }, 'query'))
  ),
  eventGetCosmetic: ['fixture', 'other'].map((event) =>
    queryClient.getQueryData(getQueryKey(trpc.event.getCosmetic, { event }, 'query'))
  ),
  imageGet: queryClient.getQueryData(imageKey),
});

function clearCookies() {
  for (const name of Object.keys(parseCookiesRaw()))
    document.cookie = `${name}=; Path=/; Max-Age=0`;
}
function parseCookiesRaw() {
  return Object.fromEntries(
    document.cookie
      .split(';')
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => [c.split('=')[0], decodeURIComponent(c.split('=').slice(1).join('='))])
  );
}

let navigate: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  router.asPath = '/images/101';
  router.query = { imageId: '101' };
  cookieWrites.length = 0;
  queryClient.clear();
  commits.length = 0;
  areaCommits.length = 0;
  adsEnabledCommits.length = 0;
  adScripts.length = 0;
  clearCookies();
  delete window.__civShell;
  window.history.replaceState(null, '', '/images/101');
  pageDataAnswer = async () => json(payload());
  stubFetch();
  navigate = vi.spyOn(shellNavigation, 'replace').mockImplementation(() => undefined);
  pauseRum.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  navigate.mockRestore();
  vi.unstubAllGlobals();
  delete window.__civShell;
});

// ── Adoption ────────────────────────────────────────────────────────────────────────────────────

describe('a shell boot adopts the page data into the state a full render would have', () => {
  it('ends with the session, flags, region, adsGated and caches of a full render for the same viewer', async () => {
    document.cookie = 'civitai-consent=accepted; Path=/';
    const data = payload();

    await render(fullRenderPageProps(data));
    const fullRender = { view: last(), cache: cached(), trpc: trpcRequests() };
    act(() => root?.unmount());
    queryClient.clear();
    commits.length = 0;
    requests.length = 0;

    const resolve = deferredShell();
    await render(shellPageProps());
    resolve(json(data));
    await settle();
    const shell = { view: last(), cache: cached(), trpc: trpcRequests() };

    // `regionPending` is the one difference by design: a shell boot's context carries it.
    const { regionPending: shellRegionPending, ...shellView } = shell.view;
    const { regionPending: fullRegionPending, ...fullView } = fullRender.view;
    expect({ ...shell, view: shellView }).toEqual({ ...fullRender, view: fullView });
    expect(shellRegionPending).toBe(false);
    expect(fullRegionPending).toBeUndefined();
    // Pinned literally as well, so the equality cannot pass on two equally empty runs.
    expect(shellView).toEqual({
      session: SESSION,
      sessionStatus: 'authenticated',
      flags: { shellImages: true, canViewNsfw: false, chat: false, fixtureToggle: true },
      flagsReady: true,
      region: TEXAS,
      verifiedBot: null,
      tosMeta: TOS_META,
      siteAlerts: SITE_ALERTS,
      consent: { required: false, allowed: true, consent: null },
      consentCookie: 'accepted',
      disableHidden: false,
      adsGated: true,
      shellReady: true,
    });
    expect(shell.cache).toEqual({
      getSettings: SETTINGS,
      getFeatureFlags: USER_FLAGS,
      getFollowingUsers: FOLLOWING,
      chatGetUserSettings: CHAT_SETTINGS,
      getNavBanners: NAV_BANNERS,
      eventGetAccess: ['open', 'closed'],
      eventGetCosmetic: [EVENT_COSMETIC, undefined],
      imageGet: IMAGE,
    });
    // Revived by the client transformer, not left as the JSON string.
    expect((shell.cache.imageGet as typeof IMAGE).createdAt).toBeInstanceOf(Date);
    // Seeded before any query that reads them was enabled: nothing reached the network.
    expect(shell.trpc).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('holds every viewer-dependent value fail-closed until the page data arrives', async () => {
    deferredShell();
    await render(shellPageProps());

    expect(last()).toEqual({
      session: undefined,
      sessionStatus: 'loading',
      flags: { shellImages: true },
      flagsReady: false,
      region: undefined,
      verifiedBot: null,
      regionPending: true,
      tosMeta: undefined,
      siteAlerts: undefined,
      consent: { required: false, allowed: false, consent: null },
      consentCookie: null,
      disableHidden: true,
      adsGated: true,
      shellReady: false,
    });
    // No session fetch, no settings / nav-banner fetch, no page-data fetch of its own.
    expect(requests).toEqual([]);
  });

  it('adopts an in-flight window.__civShell rather than fetching', async () => {
    window.__civShell = Promise.resolve(json(payload()));
    await render(shellPageProps());
    expect(last().shellReady).toBe(true);
    expect(requests).toEqual([]);
  });

  it('fetches /api/page-data with the page path and query when no request is in flight', async () => {
    window.history.replaceState(null, '', '/images/101?collectionId=5');
    await render(shellPageProps());
    expect(requests).toEqual(['/api/page-data/images/101?collectionId=5']);
    expect(last().shellReady).toBe(true);
  });

  it('a shell render that left hasAuthCookie false still adopts the signed-in session', async () => {
    window.__civShell = Promise.resolve(json(payload()));
    await render(shellPageProps({ hasAuthCookie: false }));
    expect(last()).toMatchObject({ session: SESSION, sessionStatus: 'authenticated' });
    expect(commits.map((c) => c.sessionStatus)).not.toContain('unauthenticated');
    expect(requests).toEqual([]);
  });

  it('a page-data answer without liveNow keeps the shell value', async () => {
    window.__civShell = Promise.resolve(json(payload({ liveNow: undefined })));
    await render(shellPageProps({ liveNow: true }));
    expect(queryClient.getQueryData(liveNowKey)).toBe(true);
  });

  it.each([
    [true, false],
    [false, true],
  ])(
    'the page data’s liveNow (%s) replaces the shell’s (%s), which the edge may have held',
    async (fromPageData, fromShell) => {
      window.__civShell = Promise.resolve(json(payload({ liveNow: fromPageData })));
      await render(shellPageProps({ liveNow: fromShell }));
      expect(last().shellReady).toBe(true);
      expect(queryClient.getQueryData(liveNowKey)).toBe(fromPageData);
      expect(requests).toEqual([]);
    }
  );

  it('a signed-out answer renders anonymous and does not fetch the session', async () => {
    window.__civShell = Promise.resolve(
      json(
        payload({
          session: null,
          settings: undefined,
          following: undefined,
          chatSettings: undefined,
          userFeatureFlags: undefined,
        })
      )
    );
    await render(shellPageProps());
    expect(last()).toMatchObject({
      session: null,
      sessionStatus: 'unauthenticated',
      flags: FLAGS,
      flagsReady: true,
    });
    expect(requests).toEqual([]);
  });
});

// ── App-shell queries ───────────────────────────────────────────────────────────────────────────

/**
 * What every page's layout reads, and a full render seeds from the settings bootstrap or the
 * page's `trpcState`. On a shell boot the same values arrive in the page data, which is shared by
 * every shell route (`shellPageDataBody`), so this holds for the image and model shells alike.
 * `user.getNotificationSettings` is here because the bell used to fetch the whole list on every
 * page with an active announcement, only to learn whether site announcements are switched off;
 * the bootstrap now carries that one bit (`siteAnnouncementsOff`).
 */
const APP_SHELL_PROCEDURES = [
  'siteAlerts.getActive',
  'event.getNavBanners',
  'hiddenPreferences.getHidden',
  'announcement.getAnnouncements',
  'user.getNotificationSettings',
  // Seeded by the shell render itself (global, viewer-independent): never asked for at the base
  // either, kept so a change that stops seeding it shows here.
  'system.getBrowsingSettingAddons',
];

describe('the app-shell queries on a shell boot', () => {
  const answerTrpc = () => {
    // Every tRPC query answers an empty list (or `{}` for the bell's counts), so a run that does
    // reach the network renders on rather than throwing.
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const raw = input instanceof Request ? input.url : String(input);
      const url = new URL(raw, 'http://localhost');
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname.startsWith('/api/page-data')) return pageDataAnswer();
      if (url.pathname === '/api/auth/session') return json({});
      const procedures = url.pathname.slice('/api/trpc/'.length).split(',');
      const results = procedures.map((p) => ({
        result: { data: { json: p === 'user.checkNotifications' ? {} : [] } },
      }));
      return json(url.searchParams.get('batch') ? results : results[0]);
    });
  };

  it('asks for none of them while the page data is pending', async () => {
    answerTrpc();
    deferredShell();
    await render(shellPageProps(), { withAppShell: true });

    expect(last().shellReady).toBe(false);
    expect(trpcProcedures()).toEqual([]);
  });

  it('keeps the hidden preferences loading while they are held, and settles them on adoption', async () => {
    answerTrpc();
    hiddenLoadingCommits.length = 0;
    const resolve = deferredShell();
    await render(shellPageProps(), { withAppShell: true });

    // Held, not settled: the hidden filters must not read as applied before the viewer's are in.
    expect(last().shellReady).toBe(false);
    expect(hiddenLoadingCommits.length).toBeGreaterThan(0);
    expect(hiddenLoadingCommits.every((loading) => loading)).toBe(true);

    resolve(json(payload()));
    await settle();
    expect(last().shellReady).toBe(true);
    expect(hiddenLoadingCommits[hiddenLoadingCommits.length - 1]).toBe(false);
    expect(trpcProcedures().filter((p) => APP_SHELL_PROCEDURES.includes(p))).toEqual([]);
  });

  it('asks the network for exactly what a full render of the same page asks for, and none of them', async () => {
    answerTrpc();
    const data = payload();

    await render(fullRenderPageProps(data), { withAppShell: true });
    const fullRender = trpcProcedures();
    act(() => root?.unmount());
    queryClient.clear();
    commits.length = 0;
    requests.length = 0;

    const resolve = deferredShell();
    await render(shellPageProps(), { withAppShell: true });
    resolve(json(data));
    await settle();

    expect(last().shellReady).toBe(true);
    expect(trpcProcedures()).toEqual(fullRender);
    // Pinned literally too, so the equality cannot pass on two runs that both fetch them.
    expect(trpcProcedures().filter((p) => APP_SHELL_PROCEDURES.includes(p))).toEqual([]);
  });

  it('reads the page data’s values, under the keys the consumers read', async () => {
    answerTrpc();
    window.__civShell = Promise.resolve(json(payload()));
    await render(shellPageProps(), { withAppShell: true });

    expect(last().shellReady).toBe(true);
    const announcements = queryClient.getQueryData(
      getQueryKey(trpc.announcement.getAnnouncements, { domain: 'blue' }, 'query')
    ) as { id: number; createdAt: unknown }[];
    expect(announcements.map((a) => a.id)).toEqual([41]);
    // Revived as a full render's seed is.
    expect(announcements[0].createdAt).toBeInstanceOf(Date);
    expect(
      queryClient.getQueryData(
        getQueryKey(trpc.system.getBrowsingSettingAddons, undefined, 'query')
      )
    ).toEqual(BROWSING_SETTINGS_ADDONS);
    expect(queryClient.getQueryData(hiddenKey)).toEqual(HIDDEN_PREFERENCES);
    expect(
      queryClient.getQueryData(getQueryKey(trpc.siteAlerts.getActive, { v: 3 }, 'query'))
    ).toEqual(SITE_ALERTS);
    expect(trpcProcedures().filter((p) => APP_SHELL_PROCEDURES.includes(p))).toEqual([]);
  });
});

// ── Site announcements in the notification area ─────────────────────────────────────────────────

/**
 * The bell hides homepage announcements from a viewer who switched "Site announcements" off. It
 * learns that from the bootstrap's `siteAnnouncementsOff` bit (full render: pageProps; shell boot:
 * page data), so no page load asks for the viewer's whole notification-settings list. Without the
 * bit it still asks, and hides the announcements until the answer is in: fail-closed either way.
 */
describe('the notification area’s site announcements', () => {
  const SETTINGS_KEY = getQueryKey(trpc.user.getNotificationSettings, undefined, 'query');
  const OPTED_OUT = [{ id: 3, type: 'site-announcement', disabledAt: '2026-10-01T00:00:00.000Z' }];
  let notificationSettings: unknown[] = [];

  beforeEach(() => {
    notificationSettings = [];
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const raw = input instanceof Request ? input.url : String(input);
      const url = new URL(raw, 'http://localhost');
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname.startsWith('/api/page-data')) return pageDataAnswer();
      if (url.pathname === '/api/auth/session') return json({});
      const procedures = url.pathname.slice('/api/trpc/'.length).split(',');
      const results = procedures.map((p) => ({
        result: {
          data: {
            json:
              p === 'user.checkNotifications'
                ? {}
                : p === 'user.getNotificationSettings'
                ? notificationSettings
                : [],
          },
        },
      }));
      return json(url.searchParams.get('batch') ? results : results[0]);
    });
  });

  const settingsRequests = () =>
    trpcProcedures().filter((p) => p === 'user.getNotificationSettings');

  async function boot(mode: 'full' | 'shell', data: ReturnType<typeof payload>) {
    if (mode === 'full') return render(fullRenderPageProps(data), { withAppShell: true });
    const resolve = deferredShell();
    await render(shellPageProps(), { withAppShell: true });
    resolve(json(data));
    await settle();
    expect(last().shellReady).toBe(true);
  }

  it.each(['full', 'shell'] as const)(
    '%s: a viewer who left them on sees them, and the settings list is never fetched',
    async (mode) => {
      await boot(mode, payload({ siteAnnouncementsOff: false }));
      expect(areaCommits[areaCommits.length - 1]).toEqual([41]);
      expect(settingsRequests()).toEqual([]);
    }
  );

  it.each(['full', 'shell'] as const)(
    '%s: a viewer who switched them off never sees one, and the settings list is never fetched',
    async (mode) => {
      await boot(mode, payload({ siteAnnouncementsOff: true }));
      // Control: the announcement is there to hide.
      expect(
        queryClient.getQueryData(
          getQueryKey(trpc.announcement.getAnnouncements, { domain: 'blue' }, 'query')
        )
      ).toHaveLength(1);
      expect(areaCommits.length).toBeGreaterThan(0);
      expect(areaCommits.filter((ids) => ids.length > 0)).toEqual([]);
      expect(settingsRequests()).toEqual([]);
    }
  );

  it.each(['full', 'shell'] as const)(
    '%s: without the bit it falls back to the settings list, hidden until it answers',
    async (mode) => {
      notificationSettings = OPTED_OUT;
      await boot(mode, payload({ siteAnnouncementsOff: undefined }));
      expect(settingsRequests()).toEqual(['user.getNotificationSettings']);
      expect(areaCommits.length).toBeGreaterThan(0);
      expect(areaCommits.filter((ids) => ids.length > 0)).toEqual([]);
    }
  );

  it('control: without the bit, a viewer who left them on sees them once the list answers', async () => {
    notificationSettings = [];
    await boot('full', payload({ siteAnnouncementsOff: undefined }));
    expect(settingsRequests()).toEqual(['user.getNotificationSettings']);
    // Hidden while unknown, then shown.
    expect(areaCommits[0]).toEqual([]);
    expect(areaCommits[areaCommits.length - 1]).toEqual([41]);
  });

  // The bit is the signed-in viewer's: with no viewer (signed out since the page loaded) it no
  // longer applies, and a signed-out visitor sees the announcements, as before.
  it('does not hide them once there is no signed-in viewer', async () => {
    await render(
      {
        ...fullRenderPageProps(payload({ siteAnnouncementsOff: true })),
        session: null,
        hasAuthCookie: false,
      },
      { withAppShell: true }
    );
    expect(last().sessionStatus).toBe('unauthenticated');
    expect(areaCommits[areaCommits.length - 1]).toEqual([41]);
    expect(settingsRequests()).toEqual([]);
  });

  // The account page's toggle writes the list into the cache (`useToggleNotificationSetting`); the
  // bell follows that, not the page-load bit.
  it('switching them off later in the session hides them at once', async () => {
    await boot('full', payload({ siteAnnouncementsOff: false }));
    expect(areaCommits[areaCommits.length - 1]).toEqual([41]);
    await act(async () => {
      queryClient.setQueryData(SETTINGS_KEY, OPTED_OUT);
    });
    await settle();
    expect(areaCommits[areaCommits.length - 1]).toEqual([]);
    expect(settingsRequests()).toEqual([]);
  });

  it('switching them back on later in the session shows them at once', async () => {
    await boot('shell', payload({ siteAnnouncementsOff: true }));
    expect(areaCommits[areaCommits.length - 1]).toEqual([]);
    await act(async () => {
      queryClient.setQueryData(SETTINGS_KEY, []);
    });
    await settle();
    expect(areaCommits[areaCommits.length - 1]).toEqual([41]);
    expect(settingsRequests()).toEqual([]);
  });
});

// ── Cookies ─────────────────────────────────────────────────────────────────────────────────────

describe('cookie-derived values on a shell boot', () => {
  it('are read after hydration, never during render', async () => {
    document.cookie = 'civitai-consent=rejected; Path=/';
    deferredShell();
    await render(shellPageProps());
    // The first commit renders the server's (empty) cookies, as hydration must; the jar is read
    // in an effect after it.
    expect(commits[0].consentCookie).toBeNull();
    expect(last().consentCookie).toBe('rejected');
  });

  it('are not read during render when the shell render omitted them', async () => {
    document.cookie = 'civitai-consent=rejected; Path=/';
    deferredShell();
    await render(shellPageProps({ cookies: undefined }));
    expect(commits[0].consentCookie).toBeNull();
    expect(last().consentCookie).toBe('rejected');
  });

  it('do not overwrite the referral landing page before the cookies are read', async () => {
    document.cookie = 'ref_landing_page=%2Flanding; Path=/';
    window.__civShell = Promise.resolve(json(payload()));
    await render(shellPageProps());
    expect(last().shellReady).toBe(true);
    expect(parseCookiesRaw().ref_landing_page).toBe('/landing');
  });

  it('a referral in the URL is recorded once, even when the page data lands before the route query is restored', async () => {
    // The shell's own (empty) route query; the inline script's page data is already in.
    router.query = {};
    router.asPath = '/images/101?ref_code=abc';
    window.history.replaceState(null, '', '/images/101?ref_code=abc');
    window.__civShell = Promise.resolve(json(payload()));
    await render(shellPageProps());
    expect(last().shellReady).toBe(true);
    // What the router holds once `syncShellRouteQuery` lands.
    router.query = { imageId: '101', ref_code: 'abc' };
    await rerender(shellPageProps());
    await rerender(shellPageProps());
    expect(cookieWrites.filter(([key]) => key === 'ref_code')).toEqual([['ref_code', 'abc']]);
    expect(cookieWrites.filter(([key]) => key === 'ref_landing_page')).toEqual([
      ['ref_landing_page', '/images/101?ref_code=abc'],
    ]);
  });

  it('control: with no landing page cookie the provider does record one', async () => {
    window.__civShell = Promise.resolve(json(payload()));
    await render(shellPageProps());
    expect(parseCookiesRaw().ref_landing_page).toBe('/images/101');
  });
});

// ── Consent ─────────────────────────────────────────────────────────────────────────────────────

describe('consent on a shell boot fails closed until the region is known', () => {
  it('a consent-required region: closed while pending, then the gate, with the cookie decision', async () => {
    document.cookie = 'civitai-consent=rejected; Path=/';
    const resolve = deferredShell();
    await render(shellPageProps());
    expect(last().consent).toEqual({ required: false, allowed: false, consent: null });

    resolve(json(payload({ region: CALIFORNIA })));
    await settle();

    expect(last().consent).toEqual({ required: true, allowed: false, consent: 'rejected' });
    expect(commits.every((c) => !c.consent.allowed)).toBe(true);
  });

  it('a consent-required region with no cookie: a signed-in viewer has accepted', async () => {
    window.__civShell = Promise.resolve(json(payload({ region: CALIFORNIA })));
    await render(shellPageProps());
    expect(last().consent).toEqual({ required: true, allowed: true, consent: 'accepted' });
  });

  it('a region that needs no consent: closed while pending, then open', async () => {
    const resolve = deferredShell();
    await render(shellPageProps());
    expect(last().consent.allowed).toBe(false);

    resolve(json(payload({ region: TEXAS })));
    await settle();
    expect(last().consent).toEqual({ required: false, allowed: true, consent: null });
  });
});

// ── Ads ─────────────────────────────────────────────────────────────────────────────────────────

describe('ads on a shell boot', () => {
  it('an R-rated image: no ad script before the verdict, never the tag, and never a slot', async () => {
    const resolve = deferredShell();
    await render(shellPageProps(), { withAds: true });
    expect(adScripts).toEqual([]);
    expect(adsEnabledCommits.length).toBeGreaterThan(0);
    expect(adsEnabledCommits).not.toContain(true);

    resolve(json(payload({ adsGated: true })));
    await settle();

    expect(last()).toMatchObject({ shellReady: true, adsGated: true });
    expect(adsEnabledCommits).not.toContain(true);
    expect(adScripts).toContain('google-cmp');
    expect(adScripts).not.toContain('sparteo-tag');
  });

  it('control: a PG image enables ads once its verdict arrives, and not before', async () => {
    const resolve = deferredShell();
    await render(shellPageProps(), { withAds: true });
    expect(adsEnabledCommits).not.toContain(true);
    expect(adScripts).toEqual([]);

    resolve(json(payload({ adsGated: false })));
    await settle();

    expect(last()).toMatchObject({ shellReady: true, adsGated: false });
    expect(adsEnabledCommits[adsEnabledCommits.length - 1]).toBe(true);
    expect(adScripts).toEqual(expect.arrayContaining(['google-cmp', 'sparteo-tag']));
  });

  it('a consent-required region after a rejection: the slots, and neither tag', async () => {
    document.cookie = 'civitai-consent=rejected; Path=/';
    const resolve = deferredShell();
    await render(shellPageProps(), { withAds: true });

    resolve(json(payload({ adsGated: false, region: CALIFORNIA })));
    await settle();

    expect(last().consent).toMatchObject({ required: true, allowed: false, consent: 'rejected' });
    expect(adsEnabledCommits[adsEnabledCommits.length - 1]).toBe(true);
    expect(adScripts).not.toContain('google-cmp');
    expect(adScripts).not.toContain('sparteo-tag');
  });
});

// ── Fallback ────────────────────────────────────────────────────────────────────────────────────

describe('a page-data answer other than 200 leaves the shell exactly once', () => {
  it.each([
    [500, '/images/101?civ-shell=0'],
    [451, '/region-blocked'],
  ])('%s → %s', async (status, to) => {
    window.history.replaceState(null, '', '/images/101');
    pageDataAnswer = async () => json({ error: 'x' }, status);
    await render(shellPageProps(), { strict: true });
    expect(navigate.mock.calls).toEqual([[to]]);
    expect(last().shellReady).toBe(false);
    // RUM is paused once, BEFORE the navigation, so the abandoned shell sends no more beacons.
    expect(pauseRum).toHaveBeenCalledTimes(1);
    expect(pauseRum.mock.invocationCallOrder[0]).toBeLessThan(navigate.mock.invocationCallOrder[0]);
  });

  it('a network failure falls back like a 5xx', async () => {
    pageDataAnswer = async () => {
      throw new TypeError('Failed to fetch');
    };
    await render(shellPageProps());
    expect(navigate.mock.calls).toEqual([['/images/101?civ-shell=0']]);
  });

  it('a 200 without a region falls back, so consent cannot open on a missing region', async () => {
    window.__civShell = Promise.resolve(json(payload({ region: undefined })));
    await render(shellPageProps());
    expect(navigate.mock.calls).toEqual([['/images/101?civ-shell=0']]);
    expect(commits.every((c) => !c.consent.allowed)).toBe(true);
  });

  it('a payload the cache cannot take falls back instead of staying pending', async () => {
    window.__civShell = Promise.resolve(
      json(payload({ trpcState: { json: { queries: 'not-a-list', mutations: [] } } }))
    );
    await render(shellPageProps());
    expect(navigate.mock.calls).toEqual([['/images/101?civ-shell=0']]);
    expect(last()).toMatchObject({ shellReady: false, adsGated: true });
  });

  it('never builds a fallback URL that leaves the origin', () => {
    expect(shellFallbackUrl(500, 'http://localhost//evil.example/images/101')).toBe(
      '/evil.example/images/101?civ-shell=0'
    );
    expect(shellFallbackUrl(404, 'http://localhost///evil.example/x?a=1')).toBe(
      '/evil.example/x?a=1&civ-shell=0'
    );
    // Control: an ordinary path is kept as it is.
    expect(shellFallbackUrl(500, 'http://localhost/images/101')).toBe('/images/101?civ-shell=0');
  });

  it('does not reload a page that already carries the bypass: no loop', async () => {
    window.history.replaceState(null, '', '/images/101?civ-shell=0');
    pageDataAnswer = async () => json({}, 500);
    await render(shellPageProps());
    expect(navigate).not.toHaveBeenCalled();
    // The page stays, so its RUM keeps running.
    expect(pauseRum).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ shellReady: false, adsGated: true, flagsReady: false });
    expect(last().consent.allowed).toBe(false);
  });
});

// ── Inactive ────────────────────────────────────────────────────────────────────────────────────

describe('without pageProps.shell nothing of the shell runs', () => {
  it('makes no page-data request, never reads window.__civShell, and mounts no shell provider', async () => {
    let reads = 0;
    Object.defineProperty(window, '__civShell', {
      configurable: true,
      get: () => {
        reads += 1;
        return undefined;
      },
    });
    const data = payload();
    await render(fullRenderPageProps(data));

    expect(reads).toBe(0);
    expect(requests.filter((r) => r.startsWith('/api/page-data'))).toEqual([]);
    expect(navigate).not.toHaveBeenCalled();
    expect(last()).toEqual({
      session: SESSION,
      sessionStatus: 'authenticated',
      flags: { shellImages: true, canViewNsfw: false, chat: false, fixtureToggle: true },
      flagsReady: true,
      region: TEXAS,
      verifiedBot: null,
      regionPending: undefined,
      tosMeta: TOS_META,
      siteAlerts: SITE_ALERTS,
      consent: { required: false, allowed: true, consent: null },
      consentCookie: null,
      disableHidden: false,
      adsGated: true,
      // No shell provider in the tree.
      shellReady: true,
    });
    Object.defineProperty(window, '__civShell', { configurable: true, value: undefined });
  });

  it('an unknown session is fetched once on mount, as before', async () => {
    await render({ cookies: parseCookies({}), hasAuthCookie: true, flags: FLAGS, region: TEXAS });
    expect(requests.filter((r) => r === '/api/auth/session')).toHaveLength(1);
    expect(requests.filter((r) => r.startsWith('/api/page-data'))).toEqual([]);
    expect(last().sessionStatus).toBe('unauthenticated');
  });

  it('an absent region still opens consent, as before', async () => {
    await render({ cookies: parseCookies({}), hasAuthCookie: false, session: null, flags: FLAGS });
    expect(last().consent).toEqual({ required: false, allowed: true, consent: null });
    expect(last().regionPending).toBeUndefined();
  });

  it('a consent-required region gates from the first commit, as before', async () => {
    await render({
      cookies: parseCookies({ 'civitai-consent': 'rejected' }),
      hasAuthCookie: false,
      session: null,
      flags: FLAGS,
      region: CALIFORNIA,
    });
    expect(commits[0].consent).toEqual({ required: true, allowed: false, consent: 'rejected' });
  });
});

describe('"Apply my filters" for a signed-in viewer', () => {
  // Policy pin: matches the server's absent-cookie default (resolveHiddenPreferenceExclusions).
  it('is on until the viewer turns it off, so the tags they hid are hidden', async () => {
    const { disableHidden: _, ...settings } = SETTINGS;
    await render(fullRenderPageProps(payload({ settings })));
    expect(last().disableHidden).toBe(false);
  });
});
