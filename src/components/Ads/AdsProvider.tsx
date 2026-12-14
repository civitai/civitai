import { useRouter } from 'next/router';
import { isAdFreeRoute, isRequestsRoute } from '~/components/Ads/ad-free-routes';
import { resolveAdState } from '~/components/Ads/ad-state';
import { overrideGoogleUsStatesLink } from '~/components/Ads/google-cmp';
import Script from 'next/script';
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { isUsingNextRouter } from '~/components/BrowserRouter/BrowserRouterProvider';
import { useThirdPartyConsent } from '~/components/Consent/consent.context';
import { selectTopDialogId, useDialogStore } from '~/components/Dialog/dialogStore';
import { detectPrivacyUi } from '~/components/Consent/privacy-ui';
import { env } from '~/env/client';
import { outwardTrafficAllowed } from '~/env/local-origin';
import { isDev } from '~/env/other';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
import { useIsClient } from '~/providers/IsClientProvider';
import { useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { isBraveBrowser } from '~/utils/device-helpers';

declare global {
  interface Window {
    __tcfapi: (...args: any[]) => void;
    googletag: any;
    _hbdbrk?: unknown[];
  }
}

/** Google's stock snippet: adds the `googlefcPresent` iframe its consent tag looks for. */
const GOOGLE_CMP_PRESENT_SNIPPET = `(function(){function s(){if(!window.frames['googlefcPresent']){if(document.body){var i=document.createElement('iframe');i.style='width:0;height:0;border:none;z-index:-1000;left:-1000px;top:-1000px;';i.style.display='none';i.name='googlefcPresent';document.body.appendChild(i);}else{setTimeout(s,0);}}}s();})();`;

let sparteoTagLoaded = false;
const GATED_RELOAD_KEY = 'civitai:gated-reload';

export const AdsContext = createContext<{
  adsBlocked?: boolean;
  adsEnabled: boolean;
  /** The ad tag may load: analytics reports an ad view only then. */
  adTagAllowed: boolean;
  useDirectAds: boolean;
  username?: string;
} | null>(null);

export function useAdsContext() {
  const context = useContext(AdsContext);
  if (!context) throw new Error('missing AdsProvider');
  return context;
}

const useAdProviderStore = create<{
  adsBlocked?: boolean;
  browserBlocked: boolean;
  gateBlocked: boolean;
  noAdPage: boolean;
  pageNsfwLevel?: number;
}>(() => ({
  // Tri-state: undefined = detection pending, false = confirmed serving (loader onLoad / direct-ad
  // probe success), true = confirmed blocked (onError / probe failure). We can't know ads are
  // blocked without attempting to load them, so while pending we render the empty reserved ad slot
  // and hold the SupportUs fallback until a block is actually confirmed. Defaulting to true showed
  // the fallback during the pending window — a flash for every user who isn't blocked.
  adsBlocked: undefined,
  browserBlocked: false,
  gateBlocked: false,
  noAdPage: false,
}));

/** Covers client-side navigation; SSR uses the `gated` prop, which lands before first paint. */
export function useAdGate(blocked: boolean) {
  useIsomorphicLayoutEffect(() => {
    if (!blocked) return;
    useAdProviderStore.setState({ gateBlocked: true });
    return () => useAdProviderStore.setState({ gateBlocked: false });
  }, [blocked]);
}

/**
 * Rendered by a page whose content must carry no ads (POI, minor, a collection that hides ads): our
 * placements already hide there, and this asks Sparteo's tag, which places its own formats, for none.
 */
export function NoAdsOnPage() {
  useIsomorphicLayoutEffect(() => {
    useAdProviderStore.setState({ noAdPage: true });
    return () => useAdProviderStore.setState({ noAdPage: false });
  }, []);
  return null;
}

/**
 * The rating of the content a page shows, sent with direct ad requests alongside the viewer's
 * browsing level (the ad server combines the two). Set by `Gated`; a store rather than context
 * because the adhesive footer renders outside the page tree. Layout effect, so it lands before
 * any ad unit's first request.
 */
export function useSetAdPageNsfwLevel(nsfwLevel: number) {
  useIsomorphicLayoutEffect(() => {
    if (!nsfwLevel) return;
    useAdProviderStore.setState({ pageNsfwLevel: nsfwLevel });
    return () => useAdProviderStore.setState({ pageNsfwLevel: undefined });
  }, [nsfwLevel]);
}

export function useAdPageNsfwLevel() {
  return useAdProviderStore((state) => state.pageNsfwLevel);
}

export function AdsProvider({
  children,
  gated = false,
}: {
  children: React.ReactNode;
  /** From `pageProps`. `Gated` mounts below this provider, so waiting for its effect would
   *  server-render an ad slot and flash it before hydration. */
  gated?: boolean;
}) {
  const ads = useAdState(gated);

  useBrowserBlockDetection();
  useRequestsRouteReload(ads.adsEnabled || ads.consentTag);
  useDirectAdsProbe(ads.directAdsProbe);
  useGatedPageReload(ads.gatedPage, ads.path);
  useSparteoPageVars(ads.sparteoTag, ads.pageType, ads.noAdPage);

  return (
    <AdsContext.Provider
      value={{
        adsBlocked: ads.adsBlocked,
        adsEnabled: ads.showAds,
        adTagAllowed: ads.adTagAllowed,
        useDirectAds: ads.useDirectAds,
        username: ads.username,
      }}
    >
      {children}
      {ads.consentTag && (
        <>
          {/* Google's consent prompt (Privacy & messaging). It can't ride in on Google's ad library:
              Sparteo loads that only once its CMP check settles, so the prompt must already be here. */}
          <Script
            id="google-cmp"
            src="https://fundingchoicesmessages.google.com/i/pub-9119132954787076?ers=1"
          />
          <Script
            id="google-cmp-present"
            dangerouslySetInnerHTML={{ __html: GOOGLE_CMP_PRESENT_SNIPPET }}
          />
          <PrivacyUiDetector />
        </>
      )}
      {/* Waits only for CIPA consent. Under GDPR the tag holds bidding itself until the CMP answers
          and passes the consent string on. */}
      {ads.sparteoTag && (
        <Script
          id="sparteo-tag"
          data-cfasync="false"
          src="https://www.flashb.id/universal/f812656a-2eb5-5363-b9fb-90c27d71eb79.js"
          onLoad={() => {
            sparteoTagLoaded = true;
            useAdProviderStore.setState({ adsBlocked: false });
          }}
          onError={() => useAdProviderStore.setState({ adsBlocked: true })}
        />
      )}
    </AdsContext.Provider>
  );
}

function useAdState(gated: boolean) {
  const router = useRouter();
  const adsBlocked = useAdProviderStore((state) => state.adsBlocked);
  const browserBlocked = useAdProviderStore((state) => state.browserBlocked);
  const gateBlocked = useAdProviderStore((state) => state.gateBlocked);
  const noAdPage = useAdProviderStore((state) => state.noAdPage);
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const consent = useThirdPartyConsent();
  const allowAds = useBrowsingSettings((x) => x.allowAds);
  // A client-only `<Gated>` sets `gateBlocked` in a layout effect below the provider, after this
  // render; waiting for the client commit keeps the tag off a page it gates.
  const mounted = useIsClient();
  const useDirectAds = features.isRed;

  return {
    ...resolveAdState({
      outwardTrafficAllowed: outwardTrafficAllowed(
        env.NEXT_PUBLIC_CIVITAI_LINK,
        env.NEXT_PUBLIC_LOCAL_ADS_ENABLED
      ),
      browserBlocked,
      isMember: currentUser?.isMember ?? false,
      allowAds,
      adFreeRoute: isAdFreeRoute(router.pathname, router.asPath),
      consent: {
        required: consent.required,
        allowed: consent.allowed,
        rejected: consent.consent === 'rejected',
      },
      useDirectAds,
      gated: gated || gateBlocked,
      mounted,
    }),
    // Hidden elements count as blocked, so .com shows support-us.
    adsBlocked: browserBlocked || adsBlocked,
    useDirectAds,
    username: currentUser?.username,
    noAdPage,
    path: router.asPath.split('?')[0],
    pageType: router.pathname.split('/')[1] || 'home',
  };
}

function PrivacyUiDetector() {
  // A layout effect runs before next/script's effect injects Google's tag, which reads the override.
  useIsomorphicLayoutEffect(overrideGoogleUsStatesLink, []);
  useEffect(() => detectPrivacyUi(), []);
  return null;
}

/** Some browsers (e.g. Brave) cosmetic-filter our ad elements even though the tag loads, so `onError`
 *  never fires and `adsBlocked` alone can't be trusted. They get no tag once detection settles, and
 *  .com shows support-us. */
function useBrowserBlockDetection() {
  useEffect(() => {
    // Shared with the web-push failure message — see `isBraveBrowser`.
    isBraveBrowser().then((isBrave) => {
      if (isBrave) useAdProviderStore.setState({ browserBlocked: true });
    });
  }, []);
}

/** Ad scripts loaded on an earlier page keep running after a client-side route change. A request page
 *  holds contact details or a case link, so reaching one that way reloads it without them. */
function useRequestsRouteReload(scriptsLoaded: boolean) {
  const router = useRouter();
  const adsLoadedBefore = useRef(false);
  useEffect(() => {
    if (scriptsLoaded) adsLoadedBefore.current = true;
  }, [scriptsLoaded]);
  useEffect(() => {
    if (adsLoadedBefore.current && isRequestsRoute(router.pathname, router.asPath))
      window.location.reload();
  }, [router.pathname, router.asPath]);
}

function useDirectAdsProbe(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const url = isDev ? 'http://localhost:5173' : 'https://advertising.civitai.com';
    fetch(`${url}/api/v1/serve?placement=probe&name=footer&container=1531&browsingLevel=1`, {
      credentials: 'include',
    })
      .then(() => useAdProviderStore.setState({ adsBlocked: false }))
      .catch(() => useAdProviderStore.setState({ adsBlocked: true }));
  }, [enabled]);
}

/**
 * A loaded tag keeps running across client-side navigation, so a gated page reached that way reloads
 * without it. Once per visit to a path: a page gated only after its data loads would otherwise loop.
 * Leaving for another page ends the visit, so coming back reloads again.
 */
function useGatedPageReload(gatedPage: boolean, path: string) {
  useEffect(() => {
    try {
      const reloadedPath = sessionStorage.getItem(GATED_RELOAD_KEY);
      if (!gatedPage) {
        if (reloadedPath && reloadedPath !== path) sessionStorage.removeItem(GATED_RELOAD_KEY);
        return;
      }
      if (!sparteoTagLoaded || reloadedPath === path) return;
      sessionStorage.setItem(GATED_RELOAD_KEY, path);
    } catch {
      return;
    }
    window.location.reload();
  }, [gatedPage, path]);
}

/** Sparteo targets by `page_type`, so this must not reuse a route's value such as `images` or `models`. */
const IMAGE_MODAL_PAGE_TYPE = 'image-modal';

/**
 * Pushes Sparteo `_vars` when the URL changes. Routed dialogs usually change it via `history`
 * directly, which `router.asPath` doesn't reflect, so this also listens for `locationchange`.
 */
function useSparteoPageVars(enabled: boolean, pageType: string, noAdPage: boolean) {
  const router = useRouter();
  const [location, setLocation] = useState<{ href: string; imageModal: boolean }>();
  // A ref, not a dep: `pageType` changes a render before `location`, so a dep would push twice per navigation.
  const pageTypeRef = useRef(pageType);
  pageTypeRef.current = pageType;

  useEffect(() => {
    if (!enabled) return;
    const update = () => {
      const href = currentHref();
      const imageModal = isImageModalUrl();
      setLocation((prev) =>
        prev?.href === href && prev.imageModal === imageModal ? prev : { href, imageModal }
      );
    };
    // A Back that Next handles fires `locationchange` before the route renders, while `pageType` is
    // still the page being left; this effect's next run covers it.
    const onLocationChange = () => {
      if (!isUsingNextRouter()) update();
    };
    update();
    addEventListener('locationchange', onLocationChange);
    return () => removeEventListener('locationchange', onLocationChange);
  }, [enabled, router.asPath]);

  // Sparteo rescans on every push, so a layer change pushes too. A task later, reading the URL and
  // top dialog then: a URL change and the dialog it opens, or a Back that updates them in separate
  // renders, push once, after the page's placements have changed. (A frame would wait for a hidden tab.)
  const frontLayer = useDialogStore(selectTopDialogId);
  const lastPushRef = useRef<string>();
  useEffect(() => {
    if (!enabled || !location) return;
    const timeout = setTimeout(() => {
      const vars = {
        page_type: isImageModalUrl() ? IMAGE_MODAL_PAGE_TYPE : pageTypeRef.current,
        // Sparteo's docs set `no_ad` only to true; other pages leave it out.
        ...(noAdPage && { no_ad: true }),
      };
      const top = selectTopDialogId(useDialogStore.getState());
      const key = JSON.stringify([currentHref(), String(top), vars]);
      if (key === lastPushRef.current) return;
      lastPushRef.current = key;
      window._hbdbrk = window._hbdbrk || [];
      window._hbdbrk.push(['_vars', vars]);
    });
    return () => clearTimeout(timeout);
  }, [enabled, location, noAdPage, frontLayer]);
}

const currentHref = () => window.location.pathname + window.location.search;

/** Routed dialogs keep their own query in `history.state.url`. */
function isImageModalUrl() {
  const routedQuery = new URLSearchParams(String(history.state?.url ?? '').split('?')[1]);
  return routedQuery.getAll('dialog').includes('imageDetail');
}
