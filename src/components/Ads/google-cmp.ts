/** Google's id in the IAB CMP list, as `__tcfapi('ping')` reports it. */
export const GOOGLE_CMP_ID = 300;

declare global {
  interface Window {
    googlefc?: { callbackQueue: unknown[]; showRevocationMessage: () => void };
  }
}

/** Reopens Google's consent message from the footer link. */
export function openGoogleCmpSettings() {
  window.googlefc = window.googlefc || ({ callbackQueue: [] } as unknown as Window['googlefc']);
  window.googlefc!.callbackQueue.push(() => window.googlefc!.showRevocationMessage());
}
