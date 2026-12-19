import type { Actions, PageServerLoad } from './$types';
import { viewingOutputs } from '$lib/server/viewing-outputs';
import { releaseAction, rerateAction, reviewAction } from '$lib/server/blob-action-requests';
import { requirePermission } from '$lib/server/api-guard';
import { refundAction } from '$lib/server/workflow-refund-request';
import { getGenerationRequest } from '$lib/server/generation-request.service';
import { asModerator } from '$lib/server/moderator-orchestrator';
import { orchestratorSignInExpiresAt } from '$lib/server/orchestrator-sign-in-expiry';

// The page grant is `/generation`'s, by longest prefix. The outputs are a user's generated media, which
// is its own permission, as on every other page that shows them. The read is made as the moderator,
// signed in to the orchestrator as themselves, not with the app's own credential.
export const load: PageServerLoad = async ({ params, locals, url, setHeaders }) => {
  requirePermission(locals, 'user.generations.view');
  const [request, signInExpiresAt] = await Promise.all([
    getGenerationRequest(params.workflowId, asModerator(locals.user.id)),
    orchestratorSignInExpiresAt(locals.user.id),
  ]);
  // The originals' links are short-lived and must not outlive this page in any cache.
  setHeaders({ 'cache-control': 'no-store' });
  // The path alone: this page reads nothing from its query string.
  return { request, signInExpiresAt, returnTo: url.pathname, wide: true };
};

// Writes on an output: the page's own grant (by path) and their own permission, composed here.
export const actions: Actions = {
  release: viewingOutputs('generation.output.moderate', releaseAction),
  review: viewingOutputs('generation.output.moderate', reviewAction),
  rerate: viewingOutputs('generation.output.moderate', rerateAction),
  refund: viewingOutputs('generation.refund', refundAction),
};
