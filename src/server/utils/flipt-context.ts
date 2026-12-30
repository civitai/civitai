import { buildFliptContext as buildSharedFliptContext } from '@civitai/flipt/context';
import { OnboardingSteps } from '~/server/common/enums';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import { Flags } from '~/shared/utils/flags';
import type { SessionUser } from '~/types/session';

/**
 * `domain` is the site's color from getRequestBoardDomainColor (green|blue|red); omitted when the
 * host resolves to no color.
 */
export function buildFliptContext(user?: SessionUser, host?: string): Record<string, string> {
  const domain = host ? getRequestBoardDomainColor({ headers: { host } }) : undefined;
  const extra: Record<string, string> = {
    // Creator Program membership is recorded as an onboarding-step bit (set on join in
    // creator-program.service, cleared on leave) — the bit lives in the app, not the package.
    ...(user
      ? {
          isInCreatorProgram: String(
            Flags.hasFlag(user.onboarding, OnboardingSteps.CreatorProgram)
          ),
        }
      : {}),
    ...(domain ? { domain } : {}),
  };
  return buildSharedFliptContext(user, Object.keys(extra).length ? extra : undefined);
}
