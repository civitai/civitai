import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { generationDataSignInRequired } from '~/shared/utils/generation-data-access';

export const GENERATION_DATA_SIGN_IN_MESSAGE = 'Sign in to see generation data';

/**
 * Refuses a signed-out viewer with UNAUTHORIZED (401 on REST) while `generationDataRequiresLogin`
 * is on. Call it before any read: nothing is looked up for a refused viewer.
 */
export function assertGenerationDataAccess({
  user,
  features,
}: {
  user?: unknown;
  features: { generationDataRequiresLogin?: boolean } | null | undefined;
}) {
  if (generationDataSignInRequired({ signedIn: !!user, features }))
    throwAuthorizationError(GENERATION_DATA_SIGN_IN_MESSAGE);
}
