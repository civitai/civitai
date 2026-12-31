import React, { createContext, useContext, useMemo, useState } from 'react';
import type { AppFrameDomains } from '~/shared/constants/app-frame-hosts.constants';
import type { UserContentSettings } from '~/server/schema/user.schema';
import type { UserSettingsChat } from '~/server/schema/chat.schema';
import type { TosMeta } from '~/server/services/content.service';
import type { RegionInfo } from '~/server/utils/region-blocking';
import type { VerifiedBot } from '~/server/utils/bot-detection/verify-bot';
import type { ColorDomain, ServerDomains } from '~/shared/constants/domain.constants';
import { trpc } from '~/utils/trpc';
import type { AnnouncementsSeed } from '~/providers/announcements-seed';
import { reviveAnnouncementsSeed } from '~/providers/announcements-seed';
import type { DismissedByType } from '~/components/Announcements/announcements-dismissed-cookie';
import type { NavBanner } from '~/shared/constants/nav-banner.constants';
import type { SiteAlertsPayload } from '~/shared/constants/site-alert.constants';
import type { EventSeed } from '~/server/services/event-seeds.service';
import { EventQuerySeeds } from '~/components/Events/EventQuerySeeds';

type AppProviderProps = {
  children: React.ReactNode;
  settings: UserContentSettings;
  // Static per-domain ToS metadata (lastmod + body hash + settings field keys).
  // Exposed via context; `useToSUpdateModal` compares it against the seeded
  // `user.getSettings` to decide whether to show the ToS modal.
  tosMeta?: TosMeta;
  // SSR-computed `announcement.getAnnouncements` result (anon + authed). Carried
  // down to `useGetAnnouncements`, which seeds the query under the client's
  // `useDomainColor()` key — this provider sits above FeatureFlagsProvider so it
  // can't compute that key itself.
  announcements?: AnnouncementsSeed;
  // Server-read announcement `dismissed` state (from the `announcements-dismissed`
  // cookie, parsed in `_app`). Threaded to `useGetAnnouncements` so SSR + the first
  // client paint compute `dismissed` from the SAME value — the hydration-match
  // guarantee behind the SSR-exact feed-CLS fix. Absent → treated as empty.
  announcementsDismissed?: DismissedByType;
  // Whether the signed-in viewer switched "Site announcements" off, read by the bootstrap only when
  // there is an announcement to hide. The bell reads it instead of fetching the viewer's whole
  // notification-settings list on every page (`useNotificationAreaAnnouncements`). Absent: unknown.
  siteAnnouncementsOff?: boolean;
  // SSR-computed `event.getNavBanners` (anon + authed) and the dismissed-strip cookie, so the nav
  // announcement slot is in the server HTML and never shifts the page when it arrives.
  navBanners?: NavBanner[];
  navBannersDismissed?: string[];
  // SSR-computed `siteAlerts.getActive`, read by the alert strip as the data for its own version.
  siteAlerts?: SiteAlertsPayload;
  // SSR-computed `event.getAccess` / `event.getCosmetic` answers for the released event
  // decorations (`event-seeds.service.ts`), so the hooks asking them never fetch on a page load.
  eventSeeds?: EventSeed[];
  // SSR-computed `user.getFollowingUsers` result (logged-in only) — the list of
  // followed userIds. Seeds the query directly (fixed `undefined` key) so the
  // ambient follow/notify buttons never fire it on bootstrap.
  following?: number[];
  // SSR-computed `system.getLiveNow` global boolean (a single redis.get,
  // identical for every user). Seeds the ambient `useIsLive` query (fixed
  // `undefined` key) so it never fires on bootstrap. Public procedure → seeded
  // for everyone, no auth gate.
  liveNow: boolean;
  // SSR-computed `chat.getUserSettings` (logged-in only) — the per-user chat
  // settings (mute sounds / bad-word filter / acknowledged). Seeds the ambient
  // query (fixed `undefined` key) so the chat widget never fires it on
  // bootstrap. Static per user (only the user's own `setUserSettings` mutates
  // it, which patches the cache). Absent for anon / fail-open path.
  chatSettings?: UserSettingsChat;
  seed: number;
  canIndex: boolean;
  region?: RegionInfo;
  domain: ColorDomain;
  host: string;
  serverDomains: ServerDomains;
  /** App Block frame roots (`~/server/utils/app-frame-domains`); absent when the boot had no server props. */
  appFrameDomains?: AppFrameDomains;
  availableOAuthProviders: string[];
  verifiedBot: VerifiedBot | null;
  // Whether the request is from a logged-in user (`!!session || hasAuthCookie`,
  // computed in _app). AppProvider sits ABOVE SessionProvider so it can't use
  // `useSession()` — this prop is its only auth signal. Used to gate the ambient
  // `user.getSettings` query (a protectedProcedure) so logged-out users don't fire
  // a guaranteed-401 fetch; the SSR `initialData` still seeds the cache for them.
  isAuthed: boolean;
  /**
   * Only for an app that booted on a static shell page: `null` until its page data arrives (the
   * viewer-dependent queries below stay off and `regionPending` is true), then the viewer's
   * region, and the ToS, site-alert and announcement seeds the shell render did not carry, applied
   * once.
   */
  shell?: AppShellUpgrade | null;
};

export type AppShellUpgrade = {
  region?: RegionInfo;
  tosMeta?: TosMeta;
  siteAlerts?: SiteAlertsPayload;
  announcements?: AnnouncementsSeed;
  siteAnnouncementsOff?: boolean;
};

type AppContext = {
  seed: number;
  canIndex: boolean;
  region?: RegionInfo;
  allowMatureContent: boolean;
  domain: Record<ColorDomain, boolean>;
  host: string;
  serverDomains: ServerDomains;
  /** Read only through `useAppFrameOriginPolicy`. */
  appFrameDomains?: AppFrameDomains;
  availableOAuthProviders: string[];
  verifiedBot: VerifiedBot | null;
  announcements?: AnnouncementsSeed;
  announcementsDismissed?: DismissedByType;
  siteAnnouncementsOff?: boolean;
  navBannersDismissed?: string[];
  siteAlerts?: SiteAlertsPayload;
  tosMeta?: TosMeta;
  /** Present only on a shell boot: true until the viewer's region is known. */
  regionPending?: boolean;
};
const Context = createContext<AppContext | null>(null);
export const NAV_BANNERS_STALE_TIME = 1000 * 60 * 5;
export function useAppContext() {
  const context = useContext(Context);
  if (!context) throw new Error('missing AppProvider in tree');
  return context;
}

/**
 * 🔴 Non-throwing on purpose, and only for consumers with a correct answer without the
 * provider: component tests mount no `AppProvider`, and a throw during render empties the tree
 * into unexplained timeouts.
 */
export function useMaybeAppContext() {
  return useContext(Context);
}

/**
 * Returns the canonical (primary) host for each color. Use this for outbound
 * URL construction — never link to an alias host.
 */
export function useServerDomains(): Record<ColorDomain, string> {
  const { serverDomains } = useAppContext();
  return {
    green: serverDomains.green?.primary ?? 'civitai.green',
    blue: serverDomains.blue?.primary ?? 'civitai.com',
    red: serverDomains.red?.primary ?? 'civitai.red',
  };
}
export function AppProvider({
  children,
  settings,
  tosMeta,
  announcements,
  announcementsDismissed,
  siteAnnouncementsOff,
  navBanners,
  navBannersDismissed,
  siteAlerts,
  eventSeeds,
  following,
  liveNow,
  chatSettings,
  domain,
  host,
  serverDomains,
  appFrameDomains,
  availableOAuthProviders,
  verifiedBot,
  isAuthed,
  shell,
  ...appContext
}: AppProviderProps) {
  const shellPending = shell === null;
  // Gate on `isAuthed` — `user.getSettings` is a protectedProcedure, so firing it
  // for a logged-out user is a guaranteed 401. `initialData` still seeds the cache
  // for everyone; only the network fetch is suppressed when not logged in.
  trpc.user.getSettings.useQuery(undefined, {
    initialData: settings,
    enabled: isAuthed && !shellPending,
  });
  // Seed `user.getFollowingUsers` (the followed-userId list) from the SSR
  // snapshot so the ambient follow/notify buttons read a primed cache and never
  // fire it on bootstrap. The list only changes via the user's own follow/
  // unfollow, which `FollowUserButton` already patches via optimistic `setData`
  // — so the global `staleTime: Infinity` default is correct here (no external
  // churn to refetch for). `enabled: !!following` skips the seed (and any
  // self-heal fetch) only when there's no snapshot (anon never fires this query;
  // a failed authed snapshot falls back to the consumers' own live fetch).
  trpc.user.getFollowingUsers.useQuery(undefined, {
    initialData: following,
    enabled: !!following,
  });
  // Seed the global `system.getLiveNow` boolean from the SSR snapshot so the
  // ambient `useIsLive` consumers (header logo, social links, social home
  // block) read a primed cache and never fire the query on bootstrap. Shares
  // the fixed `undefined` query key with `useIsLive`. `staleTime` matches the
  // hook's 5-minute interval so the seed counts as fresh and no immediate
  // refetch fires; `useIsLive`'s own `refetchInterval`/`refetchOnWindowFocus`
  // still keep it current once a consumer mounts.
  trpc.system.getLiveNow.useQuery(undefined, {
    initialData: liveNow,
    staleTime: 1000 * 60 * 5,
  });
  // Seed the nav announcement slot. `staleTime` keeps the seed fresh through hydration (no refetch
  // to shift the page); after it, a refetch picks up an event opening or closing mid-session.
  trpc.event.getNavBanners.useQuery(undefined, {
    initialData: navBanners,
    staleTime: NAV_BANNERS_STALE_TIME,
    enabled: !shellPending,
  });
  // Seed `chat.getUserSettings` (per-user chat settings) from the SSR snapshot
  // so the chat widget reads a primed cache and never fires the query on
  // bootstrap (~19 req/s off api-primary). Shares the fixed `undefined` query
  // key with `ChatButton`/`ExistingChat`'s `trpc.chat.getUserSettings.useQuery`.
  // Settings are static per user — only the user's own `setUserSettings`
  // mutation changes them, and it patches the cache via `setData` — so the
  // global `staleTime: Infinity` default is correct (no external churn to poll
  // for). `enabled: !!chatSettings` skips the seed (and any self-heal fetch)
  // only when there's no snapshot: anon never fires this protected query, and a
  // failed/degraded authed snapshot falls back to the widget's own live fetch.
  trpc.chat.getUserSettings.useQuery(undefined, {
    initialData: chatSettings,
    enabled: !!chatSettings,
  });
  const [state] = useState(() => ({
    ...appContext,
    allowMatureContent: domain !== 'green',
    domain: {
      green: domain === 'green',
      blue: domain === 'blue',
      red: domain === 'red',
    },
    host,
    serverDomains,
    appFrameDomains,
    availableOAuthProviders,
    verifiedBot,
    announcements: reviveAnnouncementsSeed(announcements),
    announcementsDismissed,
    siteAnnouncementsOff,
    navBannersDismissed,
    siteAlerts,
    // All-string payload (current hash + baseline + field keys) — survives the
    // pageProps JSON round-trip as-is, no revival needed.
    tosMeta,
  }));

  const value = useMemo(
    () =>
      shell === undefined
        ? state
        : {
            ...state,
            region: shell?.region,
            tosMeta: state.tosMeta ?? shell?.tosMeta,
            siteAlerts: state.siteAlerts ?? shell?.siteAlerts,
            announcements: state.announcements ?? reviveAnnouncementsSeed(shell?.announcements),
            siteAnnouncementsOff: state.siteAnnouncementsOff ?? shell?.siteAnnouncementsOff,
            regionPending: shellPending,
          },
    [state, shell, shellPending]
  );

  return (
    <Context.Provider value={value}>
      {/* Before `children`: the seeds must be in the cache when the first consumer mounts. */}
      <EventQuerySeeds seeds={eventSeeds} />
      {children}
    </Context.Provider>
  );
}
