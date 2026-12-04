import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { generationDataSignInRequired } from '~/shared/utils/generation-data-access';
import { trpc } from '~/utils/trpc';

/**
 * `image.getGenerationData` for the current viewer. With `generationDataRequiresLogin` on, the
 * procedure answers signed-in users only, so a signed-out viewer never sends the request:
 * `signInRequired` is true and `data` stays undefined. Every reader of the procedure goes through
 * here, so the rule lives in one place.
 */
export function useImageGenerationData(imageId: number) {
  const currentUser = useCurrentUser();
  // Outside the provider (no flags), the flag reads as off: today's behaviour.
  const features = useOptionalFeatureFlags();
  const signInRequired = generationDataSignInRequired({ signedIn: !!currentUser, features });
  const query = trpc.image.getGenerationData.useQuery(
    { id: imageId },
    { enabled: !signInRequired }
  );
  return { ...query, signInRequired };
}
