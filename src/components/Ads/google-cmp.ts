/** Google's id in the IAB CMP list, as `__tcfapi('ping')` reports it. */
export const GOOGLE_CMP_ID = 300;

type GoogleFc = {
  callbackQueue: unknown[];
  /** Set by Google's tag once it loads. */
  showRevocationMessage?: () => void;
  usstatesoptout?: {
    overrideDnsLink?: boolean;
    openConfirmationDialog?: (callback: (optedOut: boolean) => void) => void;
  };
};

declare global {
  interface Window {
    googlefc?: GoogleFc;
  }
}

function googlefc() {
  window.googlefc = window.googlefc || { callbackQueue: [] };
  return window.googlefc;
}

/**
 * Google appends its own "Do Not Sell or Share" link after our app, below the window our layout
 * fills, where nobody can reach it. Turns it off; Google's tag reads this when it loads.
 */
export function overrideGoogleUsStatesLink() {
  const fc = googlefc();
  // Set on Google's own object once it exists: a copy would lose its methods.
  fc.usstatesoptout = fc.usstatesoptout || {};
  fc.usstatesoptout.overrideDnsLink = true;
}

/** Whether Google's tag has set up the US-state opt-out dialog the footer link opens. */
export function googleUsStatesOptOutReady() {
  return typeof window.googlefc?.usstatesoptout?.openConfirmationDialog === 'function';
}

/** Reopens Google's European consent message from the footer link. */
export function openGoogleCmpSettings() {
  googlefc().callbackQueue.push(() => window.googlefc?.showRevocationMessage?.());
}

/** Opens Google's US-state opt-out dialog ("Do Not Sell or Share") from the footer link. */
export function openGoogleUsStatesOptOut() {
  googlefc().callbackQueue.push(() =>
    window.googlefc?.usstatesoptout?.openConfirmationDialog?.(() => undefined)
  );
}
