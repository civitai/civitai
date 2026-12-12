import type { GenerationRequestResult, RequestOwner } from './generation-request';
import {
  OrchestratorSignInNotConfigured,
  OrchestratorSignInRequired,
  OrchestratorSignInUnavailable,
} from './moderator-orchestrator';
import { getUserWorkflowById, type ManagerFetch } from './user-workflows.service';
import { getBlobOriginals, originalsToAsk } from './manager-blobs';
import { usersByIds } from './users.service';
import { parseWorkflowId } from './workflow-id';
import { nameWorkflowResources } from './workflow-resources.service';

/**
 * One generation request by its workflow id, read once.
 *
 * The owner comes from the id, and the workflow through that owner's own listing
 * (`getUserWorkflowById`) — never the by-id GET, which would answer for any id alone — made through
 * `fetchManager`, which the page binds to the signed-in moderator. The reader keeps every output that
 * does not serve itself as withheld, without its url. A withheld output's original comes separately,
 * from the manager blob route, which never answers one for a moderation-blocked or CSAM-reviewed blob —
 * and is never asked for a prohibited block (`originalsToAsk`).
 */
export async function getGenerationRequest(
  workflowId: string,
  fetchManager: ManagerFetch
): Promise<GenerationRequestResult> {
  const parsed = parseWorkflowId(workflowId);
  if (!parsed) return { kind: 'invalid' };
  const { ownerId } = parsed;

  let found;
  try {
    found = await getUserWorkflowById(ownerId, workflowId, fetchManager);
  } catch (e) {
    if (e instanceof OrchestratorSignInRequired) return { kind: 'signInRequired', ownerId };
    // The orchestrator was never asked: say what failed instead.
    if (e instanceof OrchestratorSignInUnavailable || e instanceof OrchestratorSignInNotConfigured)
      return { kind: 'unavailable', ownerId, error: e.message };
    console.error('[generation-request] read failed', e);
    return {
      kind: 'unavailable',
      ownerId,
      error:
        e instanceof Error && e.name === 'TimeoutError'
          ? 'The orchestrator did not answer in time.'
          : 'The orchestrator could not be reached, or refused the read.',
    };
  }
  if (!found) return { kind: 'notFound', ownerId };

  const [[workflow], owner, originals] = await Promise.all([
    nameWorkflowResources([found]),
    getOwner(ownerId),
    // With the app's credential: the manager blob route is the service's, not the moderator's.
    getBlobOriginals(originalsToAsk(found.withheld)),
  ]);
  return { kind: 'found', workflow, owner, ownerId, originals };
}

async function getOwner(id: number): Promise<RequestOwner | null> {
  const user = (await usersByIds([id])).get(id);
  return user ? { id, ...user, muted: !!user.muted } : null;
}
