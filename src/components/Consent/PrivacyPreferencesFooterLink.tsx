import { Button } from '@mantine/core';
import { openGoogleCmpSettings } from '~/components/Ads/google-cmp';
import { ShellButton } from '~/components/AppLayout/ShellDs/ShellDs';
import { usePrivacyUiStore } from '~/components/Consent/privacy-ui';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

export function PrivacyPreferencesFooterLink() {
  const visible = usePrivacyUiStore((state) => state.visible);
  const features = useFeatureFlags();
  if (!visible) return null;

  if (features.shellDesignSystemMarkup)
    return (
      <ShellButton
        onClick={openGoogleCmpSettings}
        className="px-2.5 @max-sm:px-1"
        size="xs"
        variant="subtle-gray"
      >
        Privacy Preferences
      </ShellButton>
    );

  return (
    <Button
      onClick={openGoogleCmpSettings}
      className="px-2.5 @max-sm:px-1"
      size="xs"
      variant="subtle"
      color="gray"
    >
      Privacy Preferences
    </Button>
  );
}
