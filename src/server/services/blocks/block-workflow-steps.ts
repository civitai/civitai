/**
 * The App Block step stamps and the workflow record that names a multi-step submit's steps,
 * with the readers every consumer shares. No imports: the data export reads these too, and a
 * second copy of the record format is how a reader starts showing a step that was hidden.
 */

/**
 * Orchestrator step name stamped on BOTH `kind:'step'` arms' submissions.
 *
 * 🔴 IT LIVES HERE, NOT IN `blocks.router`, BECAUSE THE EXTRACTORS READ IT. The
 * pass-through branch of `extractSnapshotStep` / `projectAppWorkflow` keys on
 * it to tell "a step THIS BRIDGE submitted" from "some other step that ended up
 * on the workflow", and a second copy of that literal is how the stamp and the
 * read stop agreeing. `WorkflowStep.name` is a REQUIRED field on the
 * orchestrator's response type, so the value we submit is the value that comes
 * back.
 */
export const BLOCK_STEP_NAME = 'block-step';

/**
 * Where a `kind:'workflow'` submit records the steps it named, on the
 * orchestrator workflow's own `metadata` (the same carrier
 * `WORKFLOW_METADATA_MODEL_SUBSTITUTIONS_KEY` uses, for the same reason: a poll
 * rebuilds the snapshot from a freshly fetched workflow and has no request
 * context). The single-step arms answer "did this bridge submit this step" with
 * one constant step name; N app-named steps cannot, so the list is recorded here.
 *
 * A block cannot write it: workflow metadata is set with the viewer's own
 * orchestrator token, which a block never holds.
 */
export const WORKFLOW_METADATA_BLOCK_STEPS_KEY = 'blockWorkflowSteps';

/**
 * The recorded steps keyed by name, or `null` when the workflow carries no
 * well-formed record — which is every workflow another kind submitted.
 */
export function readBlockWorkflowSteps(
  metadata: unknown
): Map<string, { suppressOutput: boolean }> | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const raw = (metadata as Record<string, unknown>)[WORKFLOW_METADATA_BLOCK_STEPS_KEY];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const steps = new Map<string, { suppressOutput: boolean }>();
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return null;
    const { name, suppressOutput } = entry as { name?: unknown; suppressOutput?: unknown };
    if (typeof name !== 'string' || name.length === 0) return null;
    steps.set(name, { suppressOutput: suppressOutput === true });
  }
  return steps;
}

/**
 * The recorded step an orchestrator step belongs to: itself, or — for a child a
 * `repeat` step generated, which the orchestrator names `<repeat name>.<n>` — its
 * recorded ancestor. `null` for a step this bridge did not submit.
 *
 * A recorded name can never contain a `.` (`resolveBlockWorkflowGraph` refuses
 * one), so a child name cannot collide with a recorded one.
 */
export function resolveBlockWorkflowStep(
  submitted: Map<string, { suppressOutput: boolean }>,
  stepName: unknown
): { suppressOutput: boolean } | null {
  if (typeof stepName !== 'string') return null;
  const own = submitted.get(stepName);
  if (own) return own;
  const child = /^([^.]+)((?:\.\d+)+)$/.exec(stepName);
  return child ? submitted.get(child[1]) ?? null : null;
}
