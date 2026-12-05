import type { Workflow } from '@civitai/orchestration-client';
import { isTrainingStepTypeIgnoringCase } from '~/server/services/blocks/steps/orchestrator-denylist';
import { studioWithheldWorkflowIds } from '~/server/services/orchestrator/training/studio-withheld';
import {
  trainsWeights,
  withoutTrainingWeightHandles,
} from '~/server/services/orchestrator/training/workflow-epoch-urls';

type StepLike = { $type?: string; name?: string; status?: unknown };
type WorkflowLike = { id?: string | null; steps?: StepLike[] | null };

// Any casing, as the weight-handle strip (workflow-epoch-urls) reads it.
const isTrainingStep = (step: StepLike) =>
  typeof step.$type === 'string' && isTrainingStepTypeIgnoringCase(step.$type);

// Only these survive on a withheld training step: its input, output and metadata can each carry
// the run's epoch keys and URLs.
const withheldStep = ({ $type, name, status }: StepLike) => ({ $type, name, status });

/**
 * The caller's workflows as the generic workflow reads return them, with the training-step outputs
 * (epoch weights and samples) of a withheld run removed. Moderators are withheld only a run whose
 * version is weights-locked.
 */
export async function withholdTrainingOutputs<W extends WorkflowLike>(
  user: { id: number; isModerator?: boolean },
  workflows: W[]
): Promise<W[]> {
  const ids = workflows.flatMap((w) => (w.id && w.steps?.some(isTrainingStep) ? [w.id] : []));
  if (ids.length === 0) return workflows;
  const withheld = new Set(
    await studioWithheldWorkflowIds(user.id, ids, { lockedOnly: !!user.isModerator })
  );
  if (withheld.size === 0) return workflows;
  return workflows.map((w) =>
    w.id && withheld.has(w.id)
      ? {
          ...w,
          steps: w.steps?.map((s) => (isTrainingStep(s) ? withheldStep(s) : s)),
        }
      : w
  );
}

/**
 * `withoutTrainingWeightHandles` for `user`: a moderator is named a run's weight handles unless the
 * run's version is weights-locked, which binds moderators too. A moderator with no id is not.
 */
export async function withoutTrainingWeightHandlesFor<W extends Workflow>(
  user: { id?: number; isModerator?: boolean } | undefined,
  workflows: W[]
): Promise<W[]> {
  const moderatorId = user?.isModerator ? user.id : undefined;
  const ids = moderatorId
    ? workflows.flatMap((w) => (w?.id && trainsWeights(w) ? [w.id] : []))
    : [];
  const locked = new Set(
    moderatorId && ids.length > 0
      ? await studioWithheldWorkflowIds(moderatorId, ids, { lockedOnly: true })
      : []
  );
  return workflows.map((w) =>
    withoutTrainingWeightHandles(w, {
      isModerator: !!moderatorId && !(w?.id && locked.has(w.id)),
    })
  );
}
