import type { PageServerLoad } from './$types';
import { requirePermission } from '$lib/server/api-guard';
import { getGenerationRequest } from '$lib/server/generation-request.service';
import { asModerator } from '$lib/server/moderator-orchestrator';

// The page grant is `/generation`'s, by longest prefix. The outputs are a user's generated media, which
// is its own permission, as on every other page that shows them. The read is made as the moderator,
// signed in to the orchestrator as themselves, not with the app's own credential.
export const load: PageServerLoad = async ({ params, locals, url, setHeaders }) => {
  requirePermission(locals, 'user.generations.view');
  const request = await getGenerationRequest(params.workflowId, asModerator(locals.user.id));
  // The originals' links are short-lived and must not outlive this page in any cache.
  setHeaders({ 'cache-control': 'no-store' });
  // The path alone: this page reads nothing from its query string.
  return { request, returnTo: url.pathname, wide: true };
};
