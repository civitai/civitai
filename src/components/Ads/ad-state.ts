export type AdStateInput = {
  /** False on a local origin that hasn't opted into ads. */
  outwardTrafficAllowed: boolean;
  /** A browser that hides ad elements even though the tag loads (e.g. Brave). */
  browserBlocked: boolean;
  isMember: boolean;
  /** A member's browsing setting; non-members always get ads. */
  allowAds: boolean;
  adFreeRoute: boolean;
  consent: { required: boolean; allowed: boolean };
  /** .red serves direct ads; .com serves Sparteo. */
  useDirectAds: boolean;
  /** The page's content carries no ads (SSR `gated` prop or a client-side `Gated`). */
  gated: boolean;
  /** One commit after mount, so a client-only `Gated` has had its chance to set `gated`. */
  mounted: boolean;
  isDev: boolean;
};

/** Every rule that decides which ad scripts load and whether placements render. */
export function resolveAdState(input: AdStateInput) {
  const eligible =
    input.outwardTrafficAllowed &&
    !input.browserBlocked &&
    (input.allowAds || !input.isMember) &&
    !input.adFreeRoute;
  // Where CIPA consent is required, ads wait for it.
  const adsEnabled = !input.isDev && eligible && input.consent.allowed;
  const gatedPage = input.gated && !input.useDirectAds;
  const sparteo = !input.useDirectAds;

  return {
    /** Ad scripts may run on this page view (before the page's own gate). */
    adsEnabled,
    /** Placements render. */
    showAds: adsEnabled && !gatedPage,
    gatedPage,
    /**
     * Google's consent tag doesn't wait for CIPA consent, since Sparteo needs it wherever it may run,
     * but it does wait for the region (neither required nor allowed while the region is pending). It
     * still loads on gated pages, and in dev so its prompt can be tried (`?fc=alwaysshow&fctype=gdpr`).
     */
    consentTag: sparteo && eligible && (input.consent.required || input.consent.allowed),
    sparteoTag: sparteo && input.mounted && adsEnabled && !gatedPage,
    /** .red never loads the Sparteo tag, so a probe request reports whether ads are blocked. */
    directAdsProbe: input.useDirectAds && adsEnabled,
  };
}
