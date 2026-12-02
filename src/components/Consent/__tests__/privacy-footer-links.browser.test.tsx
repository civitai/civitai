import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

import { PrivacyPreferencesFooterLink } from '~/components/Consent/PrivacyPreferencesFooterLink';
import {
  CONSENT_NOT_REQUIRED,
  ThirdPartyConsentContext,
} from '~/components/Consent/consent.context';
import { usePrivacyUiStore, type PrivacyUi } from '~/components/Consent/privacy-ui';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

const DNS = 'Do Not Sell or Share My Personal Information';
const PREFERENCES = 'Privacy Preferences';

afterEach(() => {
  cleanup();
  usePrivacyUiStore.setState({ gdpr: false, usStates: false });
  delete window.googlefc;
});

async function renderLinks(ui: PrivacyUi, { california = false } = {}) {
  usePrivacyUiStore.setState(ui);
  const consent = california ? { ...CONSENT_NOT_REQUIRED, required: true } : CONSENT_NOT_REQUIRED;
  const { container } = await renderWithProviders(
    // FeatureFlagsProvider's per-user flags query never answers, so the host flags stand.
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={{} as FeatureAccess}>
        <ThirdPartyConsentContext.Provider value={consent}>
          <PrivacyPreferencesFooterLink />
        </ThirdPartyConsentContext.Provider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
  return [...container.querySelectorAll('button')];
}

/** Clicks the link and runs what it queued for Google's tag, against stubbed Google calls. */
function clickAndRunQueue(button: HTMLButtonElement) {
  const showRevocationMessage = vi.fn();
  const openConfirmationDialog = vi.fn();
  button.click();
  window.googlefc!.showRevocationMessage = showRevocationMessage;
  window.googlefc!.usstatesoptout = { openConfirmationDialog };
  for (const callback of window.googlefc!.callbackQueue as Array<() => void>) callback();
  return { showRevocationMessage, openConfirmationDialog };
}

describe('privacy footer links', () => {
  it('shows nothing where no law applies', async () => {
    expect(await renderLinks({ gdpr: false, usStates: false })).toHaveLength(0);
  });

  it('offers the European message under GDPR, and the link reopens it', async () => {
    const buttons = await renderLinks({ gdpr: true, usStates: false });
    expect(buttons.map((b) => b.textContent)).toEqual([PREFERENCES]);
    const calls = clickAndRunQueue(buttons[0]);
    expect(calls.showRevocationMessage).toHaveBeenCalledTimes(1);
    expect(calls.openConfirmationDialog).not.toHaveBeenCalled();
  });

  it('offers the US-state opt-out, and the link opens its dialog', async () => {
    const buttons = await renderLinks({ gdpr: false, usStates: true });
    expect(buttons.map((b) => b.textContent)).toEqual([DNS]);
    const calls = clickAndRunQueue(buttons[0]);
    expect(calls.openConfirmationDialog).toHaveBeenCalledTimes(1);
    expect(calls.showRevocationMessage).not.toHaveBeenCalled();
  });

  // Policy: docs/features/ad-placements.md (California's one footer privacy item is "Manage cookies").
  it('leaves the opt-out out where our consent banner is required', async () => {
    expect(await renderLinks({ gdpr: false, usStates: true }, { california: true })).toHaveLength(
      0
    );
  });
});
