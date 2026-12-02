export type AdStateInput = {
  /** False on a local origin that hasn't opted into ads. */
  outwardTrafficAllowed: boolean;
  /** A browser that hides ad elements even though the tag loads (e.g. Brave). */
  browserBlocked: boolean;
  isMember: boolean;
  /** A member's browsing setting; non-members always get ads. */
  allowAds: boolean;
  adFreeRoute: boolean;
  consent: { required: boolean; allowed: boolean; rejected: boolean };
  /** .red serves direct ads; .com serves Sparteo. */
  useDirectAds: boolean;
  /** The page's content carries no ads (SSR `gated` prop or a client-side `Gated`). */
  gated: boolean;
  /** One commit after mount, so a client-only `Gated` has had its chance to set `gated`. */
  mounted: boolean;
};

/** Every rule that decides which ad scripts load and whether placements render. */
export function resolveAdState(input: AdStateInput) {
  const placementsAllowed = (input.allowAds || !input.isMember) && !input.adFreeRoute;
  const eligible = input.outwardTrafficAllowed && !input.browserBlocked && placementsAllowed;
  // Ads wait for consent where CIPA requires it, and while the region is unknown.
  const adsEnabled = eligible && input.consent.allowed;
  const gatedPage = input.gated && !input.useDirectAds;
  const regionKnown = input.consent.required || input.consent.allowed;
  const sparteo = !input.useDirectAds;

  return {
    /** Ad scripts may run on this page view (before the page's own gate). */
    adsEnabled,
    /**
     * Placements render. On .com: a member hasn't turned ads off, the region is known and the page
     * isn't gated. The box holds the ad, the support-us message when blocked, or nothing until
     * consent. .red's direct units request an ad on render, so they wait for every rule.
     */
    showAds: sparteo ? placementsAllowed && regionKnown && !gatedPage : adsEnabled,
    adTagAllowed: adsEnabled && !gatedPage,
    gatedPage,
    /**
     * Google's consent tag skips the CIPA wait, since Sparteo needs it wherever it may run, but waits
     * for the region. It still loads on gated pages, and stops once a visitor rejects consent.
     */
    consentTag: sparteo && eligible && regionKnown && !input.consent.rejected,
    sparteoTag: sparteo && input.mounted && adsEnabled && !gatedPage,
    /** .red never loads the Sparteo tag, so a probe request reports whether ads are blocked. */
    directAdsProbe: input.useDirectAds && adsEnabled,
  };
}

/** The ad status a page view reports. Direct ads on .red are tracked separately. */
export function getAdViewStatus(ads: {
  useDirectAds: boolean;
  adsEnabled: boolean;
  adsBlocked?: boolean;
  adTagAllowed: boolean;
}) {
  if (ads.useDirectAds || !ads.adsEnabled) return 'Off';
  if (ads.adsBlocked) return 'Blocked';
  return ads.adTagAllowed ? 'Served' : 'Off';
}
