// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_CMP_ID } from '~/components/Ads/google-cmp';
import {
  detectPrivacyUi,
  resolvePrivacyUi,
  usePrivacyUiStore,
  type PrivacySignals,
} from '~/components/Consent/privacy-ui';

const OTHER_CMP_ID = 9;
const none: PrivacySignals = {
  cmpId: GOOGLE_CMP_ID,
  gdprApplies: false,
  uspString: '1---',
  gppSections: [-1],
  usStatesDialog: true,
};

describe('resolvePrivacyUi', () => {
  it('shows nothing when no law applies', () => {
    expect(resolvePrivacyUi(none)).toEqual({ gdpr: false, usStates: false });
  });

  it('shows nothing when the CMP gave no signals at all', () => {
    expect(
      resolvePrivacyUi({
        cmpId: null,
        gdprApplies: null,
        uspString: null,
        gppSections: null,
        usStatesDialog: false,
      })
    ).toEqual({ gdpr: false, usStates: false });
  });

  it('offers the European message under GDPR, and not the US opt-out', () => {
    expect(resolvePrivacyUi({ ...none, gdprApplies: true, gppSections: [2] })).toEqual({
      gdpr: true,
      usStates: false,
    });
  });

  it('offers the US opt-out when the US Privacy string records a notice', () => {
    expect(resolvePrivacyUi({ ...none, uspString: '1YNN' })).toEqual({
      gdpr: false,
      usStates: true,
    });
  });

  it('offers the US opt-out for a US GPP section (national, or a state)', () => {
    expect(resolvePrivacyUi({ ...none, gppSections: [6] }).usStates).toBe(true);
    expect(resolvePrivacyUi({ ...none, gppSections: [7] }).usStates).toBe(true);
    expect(resolvePrivacyUi({ ...none, gppSections: [8] }).usStates).toBe(true);
  });

  it("hides the US opt-out until Google's dialog is there to open", () => {
    expect(resolvePrivacyUi({ ...none, gppSections: [8], usStatesDialog: false }).usStates).toBe(
      false
    );
  });

  it('does not treat the EU or Canadian TCF GPP sections as US', () => {
    expect(resolvePrivacyUi({ ...none, gppSections: [2, 5] }).usStates).toBe(false);
  });

  it('hides both while another CMP is active, even where a law applies', () => {
    expect(
      resolvePrivacyUi({ ...none, cmpId: OTHER_CMP_ID, gdprApplies: true, uspString: '1YNN' })
    ).toEqual({ gdpr: false, usStates: false });
  });
});

describe('detectPrivacyUi', () => {
  afterEach(() => {
    vi.useRealTimers();
    usePrivacyUiStore.setState({ gdpr: false, usStates: false });
    delete (window as { __tcfapi?: unknown }).__tcfapi;
    delete (window as { __gpp?: unknown }).__gpp;
    delete window.googlefc;
  });

  it('shows the links once the CMP answers, and hides them when stopped', async () => {
    vi.useFakeTimers();
    Object.assign(window, {
      __tcfapi: (_c: string, _v: number, cb: (d: unknown) => void) =>
        cb({ cmpLoaded: true, cmpId: GOOGLE_CMP_ID, gdprApplies: false }),
      __gpp: (_c: string, cb: (d: unknown) => void) => cb({ applicableSections: [8] }),
      googlefc: { callbackQueue: [], usstatesoptout: { openConfirmationDialog: () => undefined } },
    });

    const stop = detectPrivacyUi();
    await vi.runAllTimersAsync();
    expect(usePrivacyUiStore.getState()).toEqual({ gdpr: false, usStates: true });

    stop();
    expect(usePrivacyUiStore.getState()).toEqual({ gdpr: false, usStates: false });
  });

  it("keeps the US opt-out hidden while Google's dialog is missing", async () => {
    vi.useFakeTimers();
    Object.assign(window, {
      __tcfapi: (_c: string, _v: number, cb: (d: unknown) => void) =>
        cb({ cmpLoaded: true, cmpId: GOOGLE_CMP_ID, gdprApplies: false }),
      __gpp: (_c: string, cb: (d: unknown) => void) => cb({ applicableSections: [8] }),
      googlefc: { callbackQueue: [] },
    });

    const stop = detectPrivacyUi();
    await vi.runAllTimersAsync();
    expect(usePrivacyUiStore.getState()).toEqual({ gdpr: false, usStates: false });
    stop();
  });
});
