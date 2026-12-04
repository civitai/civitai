import clsx from 'clsx';
import React, { createContext, useContext, useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import { AppFooter } from '~/components/AppLayout/AppFooter';
import type { RenderSearchComponentProps } from '~/components/AppLayout/AppHeader/AppHeader';
import { AppHeader } from '~/components/AppLayout/AppHeader/AppHeader';
import { NotFound } from '~/components/AppLayout/NotFound';
import { SubNav2 } from '~/components/AppLayout/SubNav';
import { PageLoader } from '~/components/PageLoader/PageLoader';
import { ScrollArea } from '~/components/ScrollArea/ScrollArea';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';
import type { ScrollAreaProps } from '~/components/ScrollArea/ScrollArea';
import { AdhesiveAd } from '~/components/Ads/AdhesiveAd';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useHideOnScroll } from '~/hooks/useHideOnScroll';
import { openReadOnlyModal } from '~/components/Dialog/triggers/read-only';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useIsMounted } from '~/hooks/useIsMounted';
import { ChatPortal } from '~/components/Chat/ChatPortal';
import { NavAnnouncementSlot } from '~/components/AppLayout/NavAnnouncementSlot/NavAnnouncementSlot';
import { VerifyEmailBanner } from '~/components/User/VerifyEmailBanner';
import { useRegionWarning } from '~/components/RegionBlock/useRegionWarning';
import { useRegionRedirectDetection } from '~/components/RegionBlock/useRegionRedirectDetection';
import { useToSUpdateModal } from '~/hooks/useToSUpdateModal';
import { useTosReacceptancePrompt } from '~/hooks/useTosReacceptancePrompt';
import { useMusicPlayerActive } from '~/store/music-player.store';

let shownReadonly = false;
const readonlyAlertCutoff = Date.now() - 1000 * 60 * 30; // 30 minutes

/** Site-wide prompts. A layout that renders without `AppLayout` must call this itself. */
export function useAppLayoutPrompts() {
  const isMounted = useIsMounted();
  const features = useFeatureFlags();
  useRegionWarning();
  useRegionRedirectDetection();
  useToSUpdateModal();
  useTosReacceptancePrompt();

  useEffect(() => {
    if (isMounted() && !features.canWrite && !shownReadonly) {
      const lastReadOnly = Number(localStorage.getItem('lastReadOnlyNotice') ?? '0');
      if (lastReadOnly < readonlyAlertCutoff) {
        openReadOnlyModal();
        localStorage.setItem('lastReadOnlyNotice', Date.now().toString());
        shownReadonly = true;
      }
    }
  }, [isMounted, features.canWrite]);
}

export function AppLayout({
  children,
  renderSearchComponent,
  header = <AppHeader renderSearchComponent={renderSearchComponent} />,
  subNav = <SubNav2 />,
  pageNav,
  left,
  right,
  scrollable = true,
  footer = <AppFooter />,
  loading,
  notFound,
  announcements,
}: {
  children: React.ReactNode;
  renderSearchComponent?: (opts: RenderSearchComponentProps) => React.ReactElement;
  subNav?: React.ReactNode | null;
  /**
   * The page's OWN navigation, on its own row inside the same sticky bar: beside the
   * site tabs it reads as another one of them. Rendered bare — the row styles itself,
   * so one that hides at a breakpoint leaves no empty bar behind.
   */
  pageNav?: React.ReactNode;
  left?: React.ReactNode;
  right?: React.ReactNode;
  header?: React.ReactNode | null;
  scrollable?: boolean;
  footer?: React.ReactNode | null;
  loading?: boolean;
  notFound?: boolean;
  announcements?: React.ReactNode;
}) {
  useAppLayoutPrompts();

  return (
    <div className="flex h-full flex-1 flex-col">
      {header}
      {loading ? (
        <PageLoader />
      ) : notFound ? (
        <NotFound />
      ) : (
        <div className="flex flex-1 overflow-hidden">
          {left}
          <MainContent
            subNav={subNav}
            pageNav={pageNav}
            scrollable={scrollable}
            footer={footer}
            announcements={announcements}
          >
            {children}
          </MainContent>
          {right && (
            <aside className="scroll-area relative border-l border-gray-3 dark:border-dark-4">
              {right}
            </aside>
          )}
        </div>
      )}
      <ChatPortal showFooter={false} />
      {footer && <AdhesiveFooter />}
    </div>
  );
}

export function AdhesiveFooter() {
  const currentUser = useCurrentUser();
  const router = useRouter();
  // The music player takes the ad's place at the bottom while it is active.
  const musicPlayerActive = useMusicPlayerActive();

  if (musicPlayerActive || currentUser?.isPaidMember || router.asPath.includes('/moderator'))
    return null;
  // Reserve the bar's height for logged-out users so it doesn't shove content when it fills.
  return <AdhesiveAd preserveLayout={!currentUser} />;
}

const CollapseSubnavContext = createContext<((collapse: boolean) => void) | null>(null);

export function MainContent({
  children,
  subNav = <SubNav2 />,
  pageNav,
  footer = <AppFooter />,
  scrollable = true,
  announcements,
  ...props
}: {
  children: React.ReactNode;
  subNav?: React.ReactNode | null;
  pageNav?: React.ReactNode;
  scrollable?: boolean;
  footer?: React.ReactNode | null;
  announcements?: React.ReactNode;
} & ScrollAreaProps) {
  const [collapseSubnav, setCollapseSubnav] = useState(false);
  return (
    <CollapseSubnavContext.Provider value={setCollapseSubnav}>
      {scrollable ? (
        <ScrollArea {...props}>
          <main className="min-w-0 flex-1">
            {subNav || pageNav ? (
              <SubNav collapseWhenHidden={collapseSubnav}>
                <VerifyEmailBanner />
                <NavAnnouncementSlot />
                {subNav}
                {pageNav}
              </SubNav>
            ) : (
              <>
                <VerifyEmailBanner />
                <NavAnnouncementSlot />
              </>
            )}
            {announcements}
            {children}
          </main>
          {footer}
        </ScrollArea>
      ) : (
        <div className="no-scroll group flex flex-1 flex-col overflow-hidden">
          <main className="flex flex-1 flex-col overflow-hidden">
            {subNav || pageNav ? (
              <SubNav collapseWhenHidden={collapseSubnav}>
                <VerifyEmailBanner />
                <NavAnnouncementSlot />
                {subNav}
                {pageNav}
              </SubNav>
            ) : (
              <>
                <VerifyEmailBanner />
                <NavAnnouncementSlot />
              </>
            )}
            {children}
          </main>
          {footer}
        </div>
      )}
    </CollapseSubnavContext.Provider>
  );
}

/**
 * Asks the surrounding layout to collapse its subnav when it hides (`SubNav`'s
 * `collapseWhenHidden`) for as long as the calling page is mounted with `enabled`. For a page sized
 * to fill the screen, which never scrolls. The layout persists across client navigations, so the
 * opt-in lives in the page: unmounting it, or turning it off, turns the collapse off and shows the bar.
 */
export function useCollapseSubnavWhenHidden(enabled: boolean) {
  const setCollapse = useContext(CollapseSubnavContext);
  useEffect(() => {
    if (!enabled || !setCollapse) return;
    setCollapse(true);
    return () => setCollapse(false);
  }, [enabled, setCollapse]);
}

export function SubNav({
  children,
  className,
  visible,
  collapseWhenHidden,
  ...props
}: {
  children: React.ReactNode;
  visible?: boolean;
  /**
   * Hidden, the bar gives up its layout box instead of keeping it. For a page sized to fill the
   * scroller (the App Assistant on `/apps/build`): nothing there scrolls, so a bar that only slid
   * away would never be scrolled back and would leave its height as an empty band for good.
   * Collapsing moves the content up, so it is no transition. Set through
   * `useCollapseSubnavWhenHidden`; the bar comes back when that opt-in ends.
   */
  collapseWhenHidden?: boolean;
} & React.HTMLProps<HTMLDivElement>) {
  // `visible` brings it back; a later scroll down can hide it again. So does a change of
  // `collapseWhenHidden` (it re-runs the hook): the layout persists across client navigations and
  // the opt-in ends when the page that asked for it unmounts, so the next page must not inherit a
  // bar hidden there. Collapsed, it stays hidden until then: collapsing grows the content, which can
  // clamp the scroller that hid it back under `topZone`, and that scroll alone would show it again.
  const hidden = useHideOnScroll(useScrollAreaRef(), {
    resetKey: visible,
    stayHidden: collapseWhenHidden,
  });

  return (
    <div
      {...props}
      // Read by anything that pins itself below the subnav: it keeps its layout box while hidden,
      // so a fixed offset leaves a gap once it retracts. See `useSubnavBottom`, which also has to
      // re-measure on this element's `transitionend` — the slide outlives the scroll that caused it —
      // and on its resize, for the `collapseWhenHidden` case, which has no slide.
      data-subnav=""
      className={clsx(
        'sticky inset-x-0 top-0 z-50 mb-3 bg-gray-1 shadow transition-transform dark:bg-dark-6',
        className
      )}
      style={
        hidden
          ? collapseWhenHidden
            ? { display: 'none' }
            : { transform: 'translateY(-200%)' }
          : undefined
      }
    >
      {children}
    </div>
  );
}
