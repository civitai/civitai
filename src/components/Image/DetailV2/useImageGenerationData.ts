import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';

/**
 * `image.getGenerationData` for the current viewer. The procedure answers signed-in users only, so
 * a signed-out viewer never sends the request: `signedOut` is true and `data` stays undefined.
 * Every reader of the procedure goes through here, so the rule lives in one place.
 */
export function useImageGenerationData(imageId: number) {
  const currentUser = useCurrentUser();
  const signedOut = !currentUser;
  const query = trpc.image.getGenerationData.useQuery({ id: imageId }, { enabled: !signedOut });
  return { ...query, signedOut };
}
