import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { generationDataSignInRequired } from '~/shared/utils/generation-data-access';

/**
 * `generationDataSignInRequired` for the current viewer: true while `generationDataRequiresLogin`
 * is on and nobody is signed in. Outside the feature-flags provider the flag reads as off.
 */
export function useGenerationDataSignInRequired() {
  const currentUser = useCurrentUser();
  const features = useOptionalFeatureFlags();
  return generationDataSignInRequired({ signedIn: !!currentUser, features });
}
