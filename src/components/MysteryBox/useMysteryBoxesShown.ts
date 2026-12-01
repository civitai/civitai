import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';

/** Client twin of `mysteryBoxesShownTo`: the `mysteryBox` flag, off for a viewer who hid boxes. */
export function useMysteryBoxesShown() {
  const features = useOptionalFeatureFlags();
  const { hideMysteryBoxes } = useCurrentUserSettings();
  return !!features?.mysteryBox && hideMysteryBoxes !== true;
}
