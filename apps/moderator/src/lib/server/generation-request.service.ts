import type { GenerationRequestResult, RequestOwner } from './generation-request';
import { getUserWorkflowsByIds } from './user-workflows.service';
import { usersByIds } from './users.service';
import { parseWorkflowId } from './workflow-id';
import { nameWorkflowResources } from './workflow-resources.service';

/**
 * One generation request by its workflow id, read once.
 *
 * The owner comes from the id, and the workflow through that owner's own listing
 * (`getUserWorkflowsByIds`) — never the by-id GET, which would answer for any id alone. The reader
 * keeps every output that does not serve itself as withheld, without its url, so nothing on the page can
 * load a blocked output's bytes.
 */
export async function getGenerationRequest(workflowId: string): Promise<GenerationRequestResult> {
  const parsed = parseWorkflowId(workflowId);
  if (!parsed) return { kind: 'invalid' };
  const { ownerId } = parsed;

  let found;
  try {
    const result = await getUserWorkflowsByIds(ownerId, workflowId);
    if (result.unchecked.length)
      return {
        kind: 'unavailable',
        ownerId,
        error: 'The orchestrator did not answer, or refused the read.',
      };
    found = result.items[0];
  } catch (e) {
    console.error('[generation-request] read failed', e);
    return { kind: 'unavailable', ownerId, error: 'Could not reach the orchestrator.' };
  }
  if (!found) return { kind: 'notFound', ownerId };

  const [[workflow], owner] = await Promise.all([
    nameWorkflowResources([found]),
    getOwner(ownerId),
  ]);
  return { kind: 'found', workflow, owner, ownerId };
}

async function getOwner(id: number): Promise<RequestOwner | null> {
  const user = (await usersByIds([id])).get(id);
  return user ? { id, ...user, muted: !!user.muted } : null;
}
