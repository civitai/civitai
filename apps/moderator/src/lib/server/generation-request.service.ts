import { dbRead } from './db';
import {
  splitRequestOutputs,
  type GenerationRequestResult,
  type RequestOwner,
} from './generation-request';
import { getUserWorkflowsByIds } from './user-workflows.service';
import { parseWorkflowId } from './workflow-id';
import { nameWorkflowResources } from './workflow-resources.service';

/**
 * One generation request by its workflow id, read once.
 *
 * The owner comes from the id, and the workflow through that owner's own listing
 * (`getUserWorkflowsByIds`) — never the by-id GET, which would answer for any id alone. Blocked outputs
 * come back without a url (`splitRequestOutputs`), so nothing on the page can load their bytes.
 */
export async function getGenerationRequest(workflowId: string): Promise<GenerationRequestResult> {
  const parsed = parseWorkflowId(workflowId);
  if (!parsed) return { kind: 'invalid' };
  const { ownerId } = parsed;

  let found;
  try {
    const result = await getUserWorkflowsByIds(ownerId, workflowId);
    if (result.unchecked.length)
      return { kind: 'unavailable', ownerId, error: 'The orchestrator did not answer in time.' };
    found = result.items[0];
  } catch (e) {
    console.error('[generation-request] read failed', e);
    return { kind: 'unavailable', ownerId, error: 'Could not reach the orchestrator.' };
  }
  if (!found) return { kind: 'notFound', ownerId };

  const [[named], owner] = await Promise.all([nameWorkflowResources([found]), getOwner(ownerId)]);
  const { media, withheld, ...workflow } = named;
  return {
    kind: 'found',
    workflow,
    outputs: splitRequestOutputs({ media, withheld }),
    owner,
    ownerId,
  };
}

async function getOwner(id: number): Promise<RequestOwner | null> {
  const row = await dbRead
    .selectFrom('User')
    .select(['id', 'username', 'bannedAt', 'deletedAt', 'muted'])
    .where('id', '=', id)
    .executeTakeFirst();
  return row ?? null;
}
