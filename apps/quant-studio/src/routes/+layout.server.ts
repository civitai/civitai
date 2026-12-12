import { env } from '$env/dynamic/private';
import { getSpendableBuzz } from '$lib/server/buzz';
import { isQuantShareOn } from '$lib/server/flipt';
import { mainAppOrigin } from '$lib/server/main-app';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => ({
  username: locals.user.username ?? null,
  logoutUrl: env.AUTH_JWT_ISSUER ? '/logout' : null,
  buzz: locals.devPreview ? null : await getSpendableBuzz(locals.user.id),
  shareEnabled: locals.devPreview ? true : await isQuantShareOn(locals.user),
  civitaiUrl: mainAppOrigin(),
});
