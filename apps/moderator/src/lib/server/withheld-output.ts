import { originalsToAsk } from './manager-blobs';
import { asModerator, orchestratorSignInFailure } from './moderator-orchestrator';
import { getUserWorkflowById, type WithheldOutput } from './user-workflows.service';
import { parseWorkflowId } from './workflow-id';

export type WithheldOutputResult =
  /** `output` is null for a served output (only with `includeServed`). */
  | { ok: true; output: (WithheldOutput & { id: string }) | null; ownerId: number }
  | { ok: false; status: number; error: string; signInRequired?: boolean };

/**
 * The one rule for what a request's original route and its write actions may touch: the blob is one of
 * THIS workflow's outputs, read again now as the moderator. A withheld one must be one `originalsToAsk`
 * allows (never a prohibited block, never one still running); a served one counts only with
 * `includeServed` (re-rating corrects any output's rating). The caller turns a refusal into `error()`
 * or `fail()`.
 */
export async function resolveRequestOutput(
  workflowId: string,
  blobId: string,
  moderatorId: number,
  { includeServed = false }: { includeServed?: boolean } = {}
): Promise<WithheldOutputResult> {
  const ownerId = parseWorkflowId(workflowId)?.ownerId;
  if (!ownerId || !blobId) return { ok: false, status: 400, error: 'Bad request.' };
  let workflow;
  try {
    workflow = await getUserWorkflowById(ownerId, workflowId, asModerator(moderatorId));
  } catch (e) {
    const signIn = orchestratorSignInFailure(e);
    if (signIn) return { ok: false, ...signIn };
    console.error('[withheld-output] workflow read failed', e);
    return { ok: false, status: 502, error: 'Could not reach the orchestrator.' };
  }
  if (!workflow) return { ok: false, status: 404, error: 'No such request.' };
  const output = workflow.withheld.find((o) => o.id === blobId);
  if (output && originalsToAsk([output]).length)
    return { ok: true, output: output as WithheldOutput & { id: string }, ownerId };
  if (!output && includeServed && workflow.media.some((m) => m.id === blobId))
    return { ok: true, output: null, ownerId };
  return { ok: false, status: 404, error: 'That output is not one this page can show or change.' };
}

/** A withheld output of this request, for the original route and the writes that only apply to one. */
export const resolveWithheldOutput = (workflowId: string, blobId: string, moderatorId: number) =>
  resolveRequestOutput(workflowId, blobId, moderatorId);
