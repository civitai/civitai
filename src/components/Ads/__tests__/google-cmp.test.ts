// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GOOGLE_CMP_ID,
  openGoogleCmpSettings,
  openGoogleUsStatesOptOut,
  overrideGoogleUsStatesLink,
} from '~/components/Ads/google-cmp';

afterEach(() => {
  delete window.googlefc;
});

describe('Google CMP', () => {
  // A wrong id hides the privacy footer links with no error.
  it("pins Google's IAB CMP id", () => {
    expect(GOOGLE_CMP_ID).toBe(300);
  });

  it('queues a call that reopens the consent message, for the tag to run once loaded', () => {
    openGoogleCmpSettings();
    const queue = window.googlefc!.callbackQueue as Array<() => void>;
    expect(queue).toHaveLength(1);

    const showRevocationMessage = vi.fn();
    window.googlefc!.showRevocationMessage = showRevocationMessage;
    queue[0]();
    expect(showRevocationMessage).toHaveBeenCalledTimes(1);
  });

  it('queues a call that opens the US-state opt-out dialog', () => {
    openGoogleUsStatesOptOut();
    const queue = window.googlefc!.callbackQueue as Array<() => void>;
    expect(queue).toHaveLength(1);

    const openConfirmationDialog = vi.fn();
    window.googlefc!.usstatesoptout = { openConfirmationDialog };
    queue[0]();
    expect(openConfirmationDialog).toHaveBeenCalledTimes(1);
  });

  it("sets Google's overrideDnsLink flag without dropping what is already queued", () => {
    openGoogleCmpSettings();
    overrideGoogleUsStatesLink();
    expect(window.googlefc!.usstatesoptout?.overrideDnsLink).toBe(true);
    expect(window.googlefc!.callbackQueue).toHaveLength(1);
  });

  // The detector remounts after Google's tag has loaded; replacing its object would drop the dialog.
  it("sets the flag on Google's own opt-out object once it exists", () => {
    const usstatesoptout = { openConfirmationDialog: vi.fn() };
    window.googlefc = { callbackQueue: [], showRevocationMessage: vi.fn(), usstatesoptout };
    overrideGoogleUsStatesLink();
    expect(window.googlefc.usstatesoptout).toBe(usstatesoptout);
    expect(usstatesoptout).toMatchObject({ overrideDnsLink: true });
  });
});
