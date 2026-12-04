import { useGenerationDataSignInRequired } from '~/hooks/useGenerationDataSignInRequired';
import { trpc } from '~/utils/trpc';

/**
 * `image.getGenerationData` for the current viewer. With `generationDataRequiresLogin` on, the
 * procedure answers signed-in users only, so a signed-out viewer never sends the request:
 * `signInRequired` is true and `data` stays undefined. Every reader of the procedure goes through
 * here, so the rule lives in one place.
 */
export function useImageGenerationData(imageId: number) {
  const signInRequired = useGenerationDataSignInRequired();
  const query = trpc.image.getGenerationData.useQuery(
    { id: imageId },
    { enabled: !signInRequired }
  );
  return { ...query, signInRequired };
}
