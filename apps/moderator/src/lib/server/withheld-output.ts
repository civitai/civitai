import { originalsToAsk } from './manager-blobs';
import { asModerator, orchestratorSignInFailure } from './moderator-orchestrator';
import {
  getUserWorkflowById,
  type GeneratedWorkflow,
  type WithheldOutput,
} from './user-workflows.service';
import { parseWorkflowId } from './workflow-id';

export type WithheldOutputResult =
  /** `output` is null for a served output (only with `includeServed`). */
  | { ok: true; output: (WithheldOutput & { id: string }) | null; ownerId: number }
  | { ok: false; status: number; error: string; signInRequired?: boolean };

export type RequestOutputsResult =
  | {
      ok: true;
      ownerId: number;
      workflow: GeneratedWorkflow;
      /** Per asked blob id: the output (null for a served one), or why it may not be touched. */
      outputs: Map<
        string,
        | { ok: true; output: (WithheldOutput & { id: string }) | null }
        | { ok: false; status: number; error: string }
      >;
    }
  | { ok: false; status: number; error: string; signInRequired?: boolean };

/**
 * The one rule for what a request's original route and its write actions may touch: each blob is one
 * of THIS workflow's outputs, read again now (once, for all of them) as the moderator. A withheld one
 * must be one `originalsToAsk` allows (never a prohibited block, never one still running); a served one
 * counts only with `includeServed` (re-rating corrects any output's rating). The caller turns a refusal
 * into `error()` or `fail()`.
 */
export async function resolveRequestOutputs(
  workflowId: string,
  blobIds: readonly string[],
  moderatorId: number,
  { includeServed = false }: { includeServed?: boolean } = {}
): Promise<RequestOutputsResult> {
  const ownerId = parseWorkflowId(workflowId)?.ownerId;
  if (!ownerId || !blobIds.length || blobIds.some((id) => !id))
    return { ok: false, status: 400, error: 'Bad request.' };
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
  const outputs: Extract<RequestOutputsResult, { ok: true }>['outputs'] = new Map();
  for (const blobId of blobIds) {
    const output = workflow.withheld.find((o) => o.id === blobId);
    if (output && originalsToAsk([output]).length)
      outputs.set(blobId, { ok: true, output: output as WithheldOutput & { id: string } });
    else if (!output && includeServed && workflow.media.some((m) => m.id === blobId))
      outputs.set(blobId, { ok: true, output: null });
    else
      outputs.set(blobId, {
        ok: false,
        status: 404,
        error: 'That output is not one this page can show or change.',
      });
  }
  return { ok: true, ownerId, workflow, outputs };
}

/** One output of a request: `resolveRequestOutputs` for a single blob. */
export async function resolveRequestOutput(
  workflowId: string,
  blobId: string,
  moderatorId: number,
  opts: { includeServed?: boolean } = {}
): Promise<WithheldOutputResult> {
  const resolved = await resolveRequestOutputs(workflowId, [blobId], moderatorId, opts);
  if (!resolved.ok) return resolved;
  const one = resolved.outputs.get(blobId);
  return one?.ok
    ? { ok: true, output: one.output, ownerId: resolved.ownerId }
    : { ok: false, status: one?.status ?? 404, error: one?.error ?? 'No such output.' };
}

/** A withheld output of this request, for the original route and the writes that only apply to one. */
export const resolveWithheldOutput = (workflowId: string, blobId: string, moderatorId: number) =>
  resolveRequestOutput(workflowId, blobId, moderatorId);
