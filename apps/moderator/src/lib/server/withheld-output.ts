import { originalsToAsk } from './manager-blobs';
import {
  asModerator,
  OrchestratorSignInRequired,
  OrchestratorSignInUnavailable,
} from './moderator-orchestrator';
import { getUserWorkflowById, type WithheldOutput } from './user-workflows.service';
import { parseWorkflowId } from './workflow-id';

export type WithheldOutputResult =
  | { ok: true; output: WithheldOutput & { id: string }; ownerId: number }
  | { ok: false; status: number; error: string };

/**
 * The one rule for what a request's original route and its write actions may touch: the blob is one of
 * THIS workflow's withheld outputs, read again now as the moderator, and one `originalsToAsk` allows
 * (never a prohibited block, never one still running). The caller turns a refusal into `error()` or
 * `fail()`.
 */
export async function resolveWithheldOutput(
  workflowId: string,
  blobId: string,
  moderatorId: number
): Promise<WithheldOutputResult> {
  const ownerId = parseWorkflowId(workflowId)?.ownerId;
  if (!ownerId || !blobId) return { ok: false, status: 400, error: 'Bad request.' };
  let workflow;
  try {
    workflow = await getUserWorkflowById(ownerId, workflowId, asModerator(moderatorId));
  } catch (e) {
    if (e instanceof OrchestratorSignInRequired)
      return { ok: false, status: 401, error: e.message };
    if (e instanceof OrchestratorSignInUnavailable)
      return { ok: false, status: 503, error: e.message };
    console.error('[withheld-output] workflow read failed', e);
    return { ok: false, status: 502, error: 'Could not reach the orchestrator.' };
  }
  if (!workflow) return { ok: false, status: 404, error: 'No such request.' };
  const output = workflow.withheld.find((o) => o.id === blobId);
  if (!output || !originalsToAsk([output]).length)
    return {
      ok: false,
      status: 404,
      error: 'That output is not one this page can show or change.',
    };
  return { ok: true, output: output as WithheldOutput & { id: string }, ownerId };
}
