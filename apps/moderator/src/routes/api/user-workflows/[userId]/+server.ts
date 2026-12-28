import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { RESTRICTION_PAGES } from '$lib/restriction-types';
import { canAccess } from '$lib/server/access';
import { requireIdParam, requirePermission } from '$lib/server/api-guard';
import { GENERATION_REQUEST_PATH } from '$lib/server/generation-request';
import {
  asModerator,
  OrchestratorSignInNotConfigured,
  OrchestratorSignInRequired,
  OrchestratorSignInUnavailable,
  requireOrchestratorSignIn,
} from '$lib/server/moderator-orchestrator';
import { ORCHESTRATOR_SIGN_IN_REQUIRED } from '$lib/orchestrator-sign-in';
import {
  ORCHESTRATOR_TIMEOUT_MS,
  getUserGeneratedWorkflows,
  getUserWorkflowsByIds,
  isWorkflowSource,
  type GeneratedWorkflow,
} from '$lib/server/user-workflows.service';
import { nameWorkflowResources } from '$lib/server/workflow-resources.service';

// The pages that mount the panel. This read is wider than any page's own content — an account's full
// off-site generation history, prompts and signed media included, for work never published to the site
// — so the grant list names consumers that exist, not consumers that might. Add a path here when a page
// actually mounts the panel.
const PAGES = [...RESTRICTION_PAGES, '/retool/user-lookup'];

export const GET: RequestHandler = async ({ params, url, locals }) => {
  const userId = requireIdParam(locals, params.userId, PAGES, 'userId');
  requirePermission(locals, 'user.generations.view');
  // Read as the moderator, signed in to the orchestrator as themselves. Checked up front: the by-id read
  // fans out into calls that swallow their errors, which would turn a missing sign-in into "unchecked".
  const moderatorId = locals.user.id;
  try {
    await requireOrchestratorSignIn(moderatorId);
  } catch (e) {
    if (e instanceof OrchestratorSignInRequired)
      return json({ error: e.message, code: ORCHESTRATOR_SIGN_IN_REQUIRED }, { status: 401 });
    console.error('[user-workflows] orchestrator sign-in unavailable', e);
    return json(
      {
        error:
          e instanceof OrchestratorSignInUnavailable || e instanceof OrchestratorSignInNotConfigured
            ? e.message
            : 'Could not sign you in to the orchestrator.',
      },
      { status: 503 }
    );
  }
  const fetchManager = asModerator(moderatorId);
  const canOpenRequest = canAccess(locals.user, GENERATION_REQUEST_PATH);
  const present = async (items: GeneratedWorkflow[]) =>
    (await nameWorkflowResources(items)).map((w) =>
      canOpenRequest ? w : { ...w, requestUrl: null }
    );
  // Present, even empty or all junk, means the moderator asked for a narrowed view: it must never fall
  // through to the account's whole history.
  const ids = url.searchParams.get('ids');
  if (ids !== null) {
    try {
      const result = await getUserWorkflowsByIds(userId, ids, fetchManager);
      return json({ ...result, items: await present(result.items) });
    } catch (e) {
      console.error('[user-workflows] by-id query failed', e);
      return json({ error: 'Could not reach the orchestrator.' }, { status: 503 });
    }
  }
  const cursor = url.searchParams.get('cursor');
  // An absent `take` must stay absent, not become `Number(null)` === 0 — the service clamps to a
  // minimum of 1, so an omitted param would read as an account that generated almost nothing.
  const takeParam = url.searchParams.get('take');
  const take = takeParam === null ? undefined : Number(takeParam);
  // An unrecognised source falls back to the default (all sources) rather than erroring: it is a tab
  // name, and the tab that exists is the honest answer to one that does not.
  const sourceParam = url.searchParams.get('source');
  const source = isWorkflowSource(sourceParam) ? sourceParam : undefined;

  try {
    const page = await getUserGeneratedWorkflows(userId, {
      take: take !== undefined && Number.isInteger(take) ? take : undefined,
      cursor,
      source,
      fetchManager,
    });
    return json({ ...page, items: await present(page.items) });
  } catch (e) {
    console.error('[user-workflows] query failed', e);
    const timedOut = e instanceof Error && e.name === 'TimeoutError';
    // Never 502 or 504: Cloudflare replaces an origin 502/504 with its own HTML page, so the panel
    // would get `<!DOCTYPE` instead of this message.
    return json(
      {
        error: timedOut
          ? `The orchestrator did not answer within ${ORCHESTRATOR_TIMEOUT_MS / 1000} seconds.`
          : 'Could not reach the orchestrator.',
      },
      { status: 503 }
    );
  }
};
