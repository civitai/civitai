import type { PageServerLoad } from './$types';
import { requirePermission } from '$lib/server/api-guard';
import { getGenerationRequest } from '$lib/server/generation-request.service';
import { moderatorOrchestratorFetch } from '$lib/server/moderator-orchestrator';

// The page grant is `/generation`'s, by longest prefix. The outputs are a user's generated media, which
// is its own permission, as on every other page that shows them. The read is made as the moderator,
// signed in to the orchestrator as themselves, not with the app's own credential.
export const load: PageServerLoad = async ({ params, locals, url }) => {
  requirePermission(locals, 'user.generations.view');
  const userId = locals.user.id;
  const request = await getGenerationRequest(params.workflowId, (path, init) =>
    moderatorOrchestratorFetch(userId, path, init)
  );
  return { request, returnTo: url.pathname, wide: true };
};
