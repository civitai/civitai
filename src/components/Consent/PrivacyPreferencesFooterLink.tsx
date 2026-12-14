import { openGoogleCmpSettings, openGoogleUsStatesOptOut } from '~/components/Ads/google-cmp';
import { ConsentFooterButton } from '~/components/Consent/ConsentFooterButton';
import { useThirdPartyConsent } from '~/components/Consent/consent.context';
import { usePrivacyUiStore } from '~/components/Consent/privacy-ui';

export function PrivacyPreferencesFooterLink() {
  const { gdpr, usStates } = usePrivacyUiStore();
  // Where our banner asks for consent (California), its "Manage cookies" link is the one privacy item:
  // rejecting there stops every ad and analytics script, which covers the opt-out.
  const { required: bannerRegion } = useThirdPartyConsent();

  return (
    <>
      {gdpr && (
        <ConsentFooterButton onClick={openGoogleCmpSettings}>
          Privacy Preferences
        </ConsentFooterButton>
      )}
      {usStates && !bannerRegion && (
        <ConsentFooterButton onClick={openGoogleUsStatesOptOut}>
          Do Not Sell or Share My Personal Information
        </ConsentFooterButton>
      )}
    </>
  );
}
