import type { PageServerLoad } from './$types';
import { requirePermission } from '$lib/server/api-guard';
import { getGenerationRequest } from '$lib/server/generation-request.service';

// The page grant is `/generation`'s, by longest prefix. The outputs are a user's generated media, which
// is its own permission, as on every other page that shows them.
export const load: PageServerLoad = async ({ params, locals }) => {
  requirePermission(locals, 'user.generations.view');
  return { request: await getGenerationRequest(params.workflowId), wide: true };
};
