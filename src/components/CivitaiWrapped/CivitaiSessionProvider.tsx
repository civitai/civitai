import type { Session, SessionUser } from '~/types/session';
import { useSession } from '~/providers/SessionProvider';
import { createContext, useContext, useMemo } from 'react';
import { useDomainSync } from '~/hooks/useDomainSync';
import { useAppContext } from '~/providers/AppProvider';
import type { UserMeta } from '~/server/schema/user.schema';
import { isViewerRegionRestricted } from '~/server/utils/region-blocking';
import { browsingModeDefaults } from '~/shared/constants/browsingLevel.constants';
import { md5 } from '~/shared/utils/md5';
import { sessionBrowsingPreference } from '~/components/CivitaiWrapped/session-browsing-preference';
import { sessionBlurNsfw } from '~/components/BrowsingLevel/blur-levels';
import { trpc } from '~/utils/trpc';
import {
  DEFAULT_EVENT_POINT_POPS,
  type EventPointPops,
} from '~/shared/constants/event-point-pops.constants';
// const UserBanned = dynamic(() => import('~/components/User/UserBanned'));
// const OnboardingModal = dynamic(() => import('~/components/Onboarding/OnboardingWizard'), {
//   ssr: false,
// });

export function CivitaiSessionProvider({
  children,
  disableHidden,
  showEventCosmetics,
  showGalleryCreators,
  eventPointPops,
}: {
  children: React.ReactNode;
  disableHidden?: boolean;
  /** This device's choice, from its cookie: what a signed-out viewer gets, and a fallback. */
  showEventCosmetics?: boolean;
  showGalleryCreators?: boolean;
  /** This device's choice, from its cookie, until the account's settings are read. */
  eventPointPops?: EventPointPops;
}) {
  const { data, update } = useSession();
  const user = data?.user;
  const { allowMatureContent, region, verifiedBot } = useAppContext();
  // `AppContext.region` is optional because _app's `region` PROP is SSR-only. This CONTEXT
  // read is not: AppProvider freezes its value in a `useState` initializer at mount, so it
  // holds the SSR region for the tab's lifetime. The guard is the type requirement, and a
  // runtime no-op today — `getRegionEffectiveDate` null-guards its argument (`region || {}`),
  // so `isRegionRestricted(undefined)` already answered `false`. 🔴 Note it FAILS OPEN on an
  // absent region (exactly as before, so this changes nothing), which is safe only because
  // that freeze holds and because restriction is independently enforced server-side by
  // `regionRestrictionMiddleware`. Removing the freeze would silently un-clamp this.
  const isRestricted = isViewerRegionRestricted(region, user);
  useDomainSync();
  const { data: settings } = trpc.user.getSettings.useQuery(undefined, {
    enabled: !!user,
  });
  const settingsAllowAds = settings?.allowAds;
  const settingsDisableHidden = settings?.disableHidden;
  // User-column toggles now ride the same React Query cache so
  // `BrowserSettingsProvider`'s onSuccess can patch them in-place and avoid
  // the stale-session race (where NextAuth session refresh lags behind the
  // mutation and smart-merge flips the toggle back).
  const settingsShowNsfw = settings?.showNsfw;
  const settingsBlurNsfw = settings?.blurNsfw;
  const settingsAutoplayGifs = settings?.autoplayGifs;
  const settingsShowEventCosmetics = settings?.showEventCosmetics;
  const settingsEventPointPops = settings?.eventPointPops;
  const settingsPreferredBaseModels = settings?.preferredBaseModels;

  const sessionUser = useMemo(() => {
    if (!user) {
      // On the SFW site (civitai.com), a verified bot is treated as a
      // regular public user — no special browsing-level expansion. On
      // mature-allowed domains, the bot expresses max preferences so child
      // components surface the gated content the bot is here to index.
      const bot = !!verifiedBot && allowMatureContent;
      const settings = {
        ...publicContentSettings,
        ...sessionBrowsingPreference({
          user: null,
          settingsShowNsfw: undefined,
          allowMatureContent,
          isRestricted: false,
          verifiedBot: !!verifiedBot,
        }),
        ...(bot ? { blurNsfw: false } : {}),
      };
      return {
        type: 'unauthed',
        settings: {
          ...settings,
          showEventCosmetics: showEventCosmetics ?? true,
          showGalleryCreators: showGalleryCreators ?? false,
          eventPointPops: eventPointPops ?? DEFAULT_EVENT_POINT_POPS,
        },
      } as UnauthedUser;
    }

    const isMember = user.tier != null;
    const isPaidMember = !!user.tier && user.tier !== 'free';
    const currentUser: AuthedUser = {
      type: 'authed',
      ...user,
      emailHash: user.email ? md5(user.email) : undefined,
      isMember,
      isPaidMember,
      memberInBadState: user.memberInBadState,
      refresh: update,
      tier: user.tier ?? 'free',
      settings: {
        ...sessionBrowsingPreference({
          user,
          settingsShowNsfw,
          allowMatureContent,
          isRestricted,
          verifiedBot: !!verifiedBot,
        }),
        // Until the viewer turns "Apply my filters" off, the tags they hid are hidden.
        disableHidden: settingsDisableHidden ?? disableHidden ?? false,
        allowAds: settingsAllowAds ?? !isMember ? true : false,
        autoplayGifs: settingsAutoplayGifs ?? user.autoplayGifs ?? true,
        blurNsfw: sessionBlurNsfw({ user, settingsBlurNsfw, allowMatureContent }),
        // The account's own choice once its settings are read. Before that (a degraded bootstrap)
        // this device's cookie, so an "off" viewer gets no flash of hats.
        showEventCosmetics: settings
          ? settingsShowEventCosmetics ?? true
          : showEventCosmetics ?? true,
        showGalleryCreators:
          (settings ? settings.showGalleryCreators : showGalleryCreators) ?? false,
        eventPointPops:
          (settings ? settingsEventPointPops : eventPointPops) ?? DEFAULT_EVENT_POINT_POPS,
        preferredBaseModels: settingsPreferredBaseModels ?? noPreferredBaseModels,
      },
    };
    if (!allowMatureContent)
      currentUser.settings = { ...currentUser.settings, ...browsingModeDefaults };
    return currentUser;
    // data?.expires seems not used but is needed to remotely kill sessions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    user,
    data?.expires,
    allowMatureContent,
    disableHidden,
    showEventCosmetics,
    showGalleryCreators,
    eventPointPops,
    isRestricted,
    settingsAllowAds,
    settingsDisableHidden,
    settingsShowNsfw,
    settingsBlurNsfw,
    settingsAutoplayGifs,
    settingsShowEventCosmetics,
    settingsEventPointPops,
    settingsPreferredBaseModels,
    settings,
    verifiedBot,
  ]);

  if (typeof window !== 'undefined') {
    window.isAuthed = sessionUser.type === 'authed';
  }

  return (
    <CivitaiSessionContext.Provider value={sessionUser}>{children}</CivitaiSessionContext.Provider>
  );
}

export type CivitaiSessionUser = SessionUser & {
  isMember: boolean;
  refresh: () => Promise<Session | null>;
  showNsfw: boolean;
  blurNsfw: boolean;
  disableHidden?: boolean;
  browsingLevel: number;
  meta?: UserMeta;
  isPaidMember: boolean;
  emailHash?: string;
};

type SharedUser = { settings: BrowsingSettings };
export type AuthedUser = { type: 'authed' } & SharedUser & CivitaiSessionUser;
export type UnauthedUser = { type: 'unauthed' } & SharedUser;

export type CurrentUser = Omit<
  AuthedUser,
  | 'type'
  | 'allowAds'
  | 'showNsfw'
  | 'blurNsfw'
  | 'browsingLevel'
  | 'disableHidden'
  | 'autoplayGifs'
  | 'settings'
>;

type BrowsingSettings = {
  showNsfw: boolean;
  blurNsfw: boolean;
  browsingLevel: number;
  disableHidden: boolean;
  allowAds: boolean;
  autoplayGifs: boolean;
  showEventCosmetics: boolean;
  showGalleryCreators?: boolean;
  eventPointPops: EventPointPops;
  preferredBaseModels: string[];
};

// One shared instance, so a rebuilt session merges the same array and `preferredBaseModels`
// subscribers don't re-render for a new empty list.
const noPreferredBaseModels: string[] = [];

const CivitaiSessionContext = createContext<AuthedUser | UnauthedUser | null>(null);

export const useCivitaiSessionContext = () => {
  const context = useContext(CivitaiSessionContext);
  if (!context) throw new Error('missing CivitaiSessionContext');
  return context;
};

/** The session, or `null` outside the provider, for shared UI that renders without one. */
export const useOptionalCivitaiSessionContext = () => useContext(CivitaiSessionContext);

const publicContentSettings: BrowsingSettings = {
  ...browsingModeDefaults,
  disableHidden: true,
  allowAds: true,
  autoplayGifs: true,
  showEventCosmetics: true,
  showGalleryCreators: false,
  eventPointPops: DEFAULT_EVENT_POINT_POPS,
  preferredBaseModels: noPreferredBaseModels,
};

const signedOutUser: UnauthedUser = { type: 'unauthed', settings: publicContentSettings };

/** A fixed signed-in session for harnesses with no auth hub (Ladle stories of author-only UI). */
export function FixedSessionProvider({
  user,
  children,
}: {
  /** Only the fields the story's components read; the rest are absent. */
  user: Partial<AuthedUser> & { id: number };
  children: React.ReactNode;
}) {
  const value = { settings: publicContentSettings, ...user, type: 'authed' } as AuthedUser;
  return <CivitaiSessionContext.Provider value={value}>{children}</CivitaiSessionContext.Provider>;
}

/** A fixed signed-out session for harnesses with no auth hub (Ladle). The app mounts
 * `CivitaiSessionProvider`. */
export function SignedOutSessionProvider({ children }: { children: React.ReactNode }) {
  return (
    <CivitaiSessionContext.Provider value={signedOutUser}>
      {children}
    </CivitaiSessionContext.Provider>
  );
}
