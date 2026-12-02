// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_CMP_ID, openGoogleCmpSettings } from '~/components/Ads/google-cmp';

afterEach(() => {
  delete window.googlefc;
});

describe('Google CMP', () => {
  // A wrong id hides the "Privacy preferences" footer link with no error.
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
});
