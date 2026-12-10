import { env } from '$env/dynamic/private';
import { getSpendableBuzz } from '$lib/server/buzz';
import { mainAppOrigin } from '$lib/server/main-app';
import { allowedModelFlags } from '$lib/server/flipt';
import { ELEMENTS_UI_FLAG_KEY } from '$lib/data/trainingModels';
import type { LayoutServerLoad } from './$types';

// Header data shared by every route: the sign-out link and the user's buzz balance. Loaded here (not
// in each page load) so the 5s detail-page poll doesn't refetch buzz on every tick. Both degrade to
// null/absent rather than failing the page.
export const load: LayoutServerLoad = async ({ locals }) => ({
  logoutUrl: env.AUTH_JWT_ISSUER ? '/logout' : null,
  buzz: locals.devPreview ? null : await getSpendableBuzz(locals.user.id),
  // The dev-login stub has no real user to mint a signals token for, so it stays on polling.
  signalsEnabled: !locals.devPreview,
  // Same predicate as the main app's `isPaidMember`; the dev-login stub has no tier, so it's unknown.
  isPaidMember: locals.devPreview ? undefined : !!locals.user.tier && locals.user.tier !== 'free',
  // Auto-label runs on the main app as this user; the dev-login stub has no session to send.
  canAutoLabel: !locals.devPreview,
  // Main-app origin for the /generate hand-off links — resolved here so CIVITAI_URL stays the one
  // knob for every main-app deep link.
  civitaiUrl: mainAppOrigin(),
  // The redesign's header and banner render on every route, not only in the flow /new evaluates.
  elementsUi: locals.devPreview
    ? true
    : (await allowedModelFlags(locals.user, [ELEMENTS_UI_FLAG_KEY])).length > 0,
  // Only the dev-login preview fetches stand-in samples directly (HostContext.config.devPreview).
  devPreview: !!locals.devPreview,
  userId: locals.user.id,
});
