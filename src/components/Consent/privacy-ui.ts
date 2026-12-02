import { create } from 'zustand';
import { GOOGLE_CMP_ID, googleUsStatesOptOutReady } from '~/components/Ads/google-cmp';

export type PrivacySignals = {
  cmpId: number | null;
  gdprApplies: boolean | null;
  /** IAB US Privacy string, e.g. `1YNN`; `1---` means no US privacy law applies. */
  uspString: string | null;
  /** GPP section ids; `[-1]` or `[0]` means none apply. */
  gppSections: number[] | null;
  /** Google's tag has set up its US-state opt-out dialog. */
  usStatesDialog: boolean;
};

/** GPP section ids: 2 TCF EU, 5 TCF Canada, 6 US Privacy, 7 US National, 8+ US states. Below 6 is not US. */
const FIRST_US_GPP_SECTION = 6;

export type PrivacyUi = {
  /** Google's European consent message can be reopened. */
  gdpr: boolean;
  /** Google's US-state opt-out ("Do Not Sell or Share") applies. */
  usStates: boolean;
};

const HIDDEN: PrivacyUi = { gdpr: false, usStates: false };

/** The footer links work only while Google's CMP is active, and each matters only where its law applies. */
export function resolvePrivacyUi(signals: PrivacySignals): PrivacyUi {
  if (signals.cmpId !== GOOGLE_CMP_ID) return HIDDEN;
  const { uspString, gppSections } = signals;
  return {
    gdpr: !!signals.gdprApplies,
    // A link that opens nothing is worse than none, so it also waits for Google's dialog.
    usStates:
      signals.usStatesDialog &&
      ((!!uspString && uspString.length >= 2 && uspString[1] !== '-') ||
        !!gppSections?.some((section) => section >= FIRST_US_GPP_SECTION)),
  };
}

export const usePrivacyUiStore = create<PrivacyUi>(() => HIDDEN);

type CmpWindow = Window & {
  __tcfapi?: (command: string, version: number, callback: (data: any) => void) => void;
  __uspapi?: (command: string, version: number, callback: (data: any) => void) => void;
  __gpp?: (command: string, callback: (data: any) => void) => void;
};

const ask = <T>(call: (callback: (data: T) => void) => void, timeoutMs = 1000) =>
  new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    try {
      call((data) => {
        clearTimeout(timer);
        resolve(data ?? null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });

/** Gives up after `attempts` polls, leaving the UI hidden. */
export function detectPrivacyUi({ intervalMs = 500, attempts = 60 } = {}) {
  const win = window as CmpWindow;
  let cancelled = false;

  (async () => {
    for (let i = 0; i < attempts && !cancelled; i++) {
      const ping = win.__tcfapi
        ? await ask<{ cmpLoaded?: boolean; cmpId?: number; gdprApplies?: boolean }>((cb) =>
            win.__tcfapi?.('ping', 2, cb)
          )
        : null;
      if (ping?.cmpLoaded) {
        const usp = win.__uspapi
          ? await ask<{ uspString?: string }>((cb) => win.__uspapi?.('getUSPData', 1, cb))
          : null;
        const gpp = win.__gpp
          ? await ask<{ applicableSections?: number[] }>((cb) => win.__gpp?.('ping', cb))
          : null;
        if (cancelled) return;
        usePrivacyUiStore.setState(
          resolvePrivacyUi({
            cmpId: ping.cmpId ?? null,
            gdprApplies: ping.gdprApplies ?? null,
            uspString: usp?.uspString ?? null,
            gppSections: gpp?.applicableSections ?? null,
            usStatesDialog: googleUsStatesOptOutReady(),
          })
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  })();

  // Runs when the consent tag stops rendering (a rejection, an ad-free route, ads turned off). Google's
  // tag stays loaded until the next full page load, but the links go with the tag now.
  return () => {
    cancelled = true;
    usePrivacyUiStore.setState(HIDDEN);
  };
}
