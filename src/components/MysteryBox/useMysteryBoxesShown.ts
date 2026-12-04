import { useOptionalCivitaiSessionContext } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { trpc } from '~/utils/trpc';

/**
 * Client twin of `mysteryBoxesShownTo`: the `mysteryBox` flag, off for a viewer who hid boxes.
 * Reads the optional session so the shared box sections still render outside the providers.
 */
export function useMysteryBoxesShown() {
  const features = useOptionalFeatureFlags();
  const session = useOptionalCivitaiSessionContext();
  const { data } = trpc.user.getSettings.useQuery(undefined, {
    enabled: session?.type === 'authed' && !!features?.mysteryBox,
  });
  return !!features?.mysteryBox && data?.hideMysteryBoxes !== true;
}
