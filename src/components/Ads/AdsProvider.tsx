import { useRouter } from 'next/router';
import { isAdFreeRoute, isRequestsRoute } from '~/components/Ads/ad-free-routes';
import Script from 'next/script';
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useThirdPartyConsent } from '~/components/Consent/consent.context';
import { detectPrivacyUi } from '~/components/Consent/privacy-ui';
import { env } from '~/env/client';
import { outwardTrafficAllowed } from '~/env/local-origin';
import { isDev } from '~/env/other';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsomorphicLayoutEffect } from '~/hooks/useIsomorphicLayoutEffect';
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
  const router = useRouter();
  const adsBlocked = useAdProviderStore((state) => state.adsBlocked);
  const browserBlocked = useAdProviderStore((state) => state.browserBlocked);
  const gateBlocked = useAdProviderStore((state) => state.gateBlocked);
  const noAdPage = useAdProviderStore((state) => state.noAdPage);
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const { allowed: consentAllowed, required: consentRequired } = useThirdPartyConsent();

  // derived value from browsingMode and nsfwOverride
  const isMember = currentUser?.isMember ?? false;
  const allowAds = useBrowsingSettings((x) => x.allowAds);
  // .com (isGreen) → Sparteo programmatic ads. .red (isRed) → CivitaiAdUnit direct ads only.
  // adsEnabled is domain-agnostic; useDirectAds chooses which ad system to render.
  const useDirectAds = features.isRed;
  // Some browsers (e.g. Brave) cosmetic-filter our ad elements even though the tag loads, so
  // `onError` never fires and `adsBlocked` alone can't be trusted. Disable ads for those browsers.
  const adsAllowedBeforeConsent =
    outwardTrafficAllowed(env.NEXT_PUBLIC_CIVITAI_LINK, env.NEXT_PUBLIC_LOCAL_ADS_ENABLED) &&
    !browserBlocked &&
    (allowAds || !isMember) &&
    !isAdFreeRoute(router.pathname, router.asPath);
  // Where CIPA consent is required, the ad tag waits for it.
  const adsAllowed = adsAllowedBeforeConsent && consentAllowed;
  const adsEnabled = !isDev && adsAllowed;
  // Google's consent tag doesn't wait for CIPA consent, since Sparteo needs it wherever it may run, but
  // it does wait for the region (neither required nor allowed while the region is pending). Dev loads
  // it too, so its prompt can be tried locally (`?fc=alwaysshow&fctype=gdpr`).
  const consentTagEnabled =
    adsAllowedBeforeConsent && (consentRequired || consentAllowed) && !useDirectAds;

  // Ad scripts loaded on an earlier page keep running after a client-side route change. A request page
  // holds contact details or a case link, so reaching one that way reloads it without them.
  const adsLoadedBefore = useRef(false);
  useEffect(() => {
    if (adsEnabled) adsLoadedBefore.current = true;
  }, [adsEnabled]);
  useEffect(() => {
    if (adsLoadedBefore.current && isRequestsRoute(router.pathname, router.asPath))
      window.location.reload();
  }, [router.pathname, router.asPath]);

  function handleLoadedError() {
    useAdProviderStore.setState({ adsBlocked: true });
  }

  function handleTagLoaded() {
    sparteoTagLoaded = true;
    useAdProviderStore.setState({ adsBlocked: false });
  }

  // .red never loads the Sparteo tag, so its onLoad/onError can't report blocking.
  useEffect(() => {
    if (!useDirectAds || !adsEnabled) return;
    const url = isDev ? 'http://localhost:5173' : 'https://advertising.civitai.com';
    fetch(`${url}/api/v1/serve?placement=probe&name=footer&container=1531&browsingLevel=1`, {
      credentials: 'include',
    })
      .then(() => useAdProviderStore.setState({ adsBlocked: false }))
      .catch(() => useAdProviderStore.setState({ adsBlocked: true }));
  }, [useDirectAds, adsEnabled]);

  useEffect(() => {
    // Shared with the web-push failure message — see `isBraveBrowser`. This used to open-code the
    // same detection with no rejection handling, which left an unhandled rejection on any Brave
    // build whose `isBrave()` rejects.
    isBraveBrowser().then((isBrave) => {
      if (isBrave) useAdProviderStore.setState({ browserBlocked: true });
    });
  }, []);

  // A client-only `<Gated>` sets `gateBlocked` in a layout effect below this provider, after this
  // render; waiting one commit keeps the tag off a page it gates.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const gatedPage = (gated || gateBlocked) && !useDirectAds;
  const sparteoTagEnabled = mounted && adsEnabled && !useDirectAds && !gatedPage;
  const pageType = router.pathname.split('/')[1] || 'home';
  const path = router.asPath.split('?')[0];

  // A loaded tag keeps running across client-side navigation, so a gated page reached that way
  // reloads without it. Once per visit to a path: a page gated only after its data loads would
  // otherwise loop. Leaving for another page ends the visit, so coming back reloads again.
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

  // Sparteo asks a single-page app to push `_vars` on every route change.
  useEffect(() => {
    if (!sparteoTagEnabled) return;
    window._hbdbrk = window._hbdbrk || [];
    window._hbdbrk.push(['_vars', { page_type: pageType, no_ad: noAdPage }]);
  }, [sparteoTagEnabled, pageType, path, noAdPage]);

  return (
    <AdsContext.Provider
      value={{
        adsBlocked,
        // Gated here, not on the local `adsEnabled`: the consent tag must still mount on gated pages.
        adsEnabled: adsEnabled && !gatedPage,
        useDirectAds,
        username: currentUser?.username,
      }}
    >
      {children}
      {consentTagEnabled && (
        <>
          {/* Google's consent prompt (Privacy & messaging). It can't ride in on Google's ad library:
              Sparteo loads that only once its CMP check settles, so the prompt must already be here. */}
          <Script
            id="google-cmp"
            src="https://fundingchoicesmessages.google.com/i/pub-8459181330193198?ers=1"
          />
          <Script
            id="google-cmp-present"
            dangerouslySetInnerHTML={{ __html: GOOGLE_CMP_PRESENT_SNIPPET }}
          />
        </>
      )}
      {/* Not gated on consent here: where GDPR applies, the tag holds bidding until the CMP answers
          (or times out) and passes the consent string on. */}
      {sparteoTagEnabled && (
        <Script
          id="sparteo-tag"
          data-cfasync="false"
          src="https://www.flashb.id/universal/f812656a-2eb5-5363-b9fb-90c27d71eb79.js"
          onLoad={handleTagLoaded}
          onError={handleLoadedError}
        />
      )}
      {consentTagEnabled && <PrivacyUiDetector />}
    </AdsContext.Provider>
  );
}

function PrivacyUiDetector() {
  useEffect(() => detectPrivacyUi(), []);
  return null;
}
