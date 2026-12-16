import type { Actions, PageServerLoad } from './$types';
import { requiresGrant } from '$lib/server/access';
import { releaseAction, rerateAction, reviewAction } from '$lib/server/blob-action-requests';
import { requirePermission } from '$lib/server/api-guard';
import { refundAction } from '$lib/server/workflow-refund-request';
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

// Writes on an output: the page's own grant (by path) and their own permission, composed here.
export const actions: Actions = {
  release: requiresGrant('generation.output.moderate', releaseAction),
  review: requiresGrant('generation.output.moderate', reviewAction),
  rerate: requiresGrant('generation.output.moderate', rerateAction),
  refund: requiresGrant('generation.refund', refundAction),
};
