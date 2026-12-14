import type { NormalizedStep } from '~/server/services/orchestrator/orchestration-new.service';
import type { TextToImageStepImageMetadata } from '~/server/schema/orchestrator/textToImage.schema';
import { orchestratorCompletedStatuses } from '~/shared/constants/generation.constants';
import { isStepOutputSuppressed } from '~/shared/orchestrator/workflow-data';

type OutputMeta = Record<string, TextToImageStepImageMetadata>;

const mergedOutputMeta = (metadata: NormalizedStep['metadata'] | undefined): OutputMeta => {
  const merged: OutputMeta = { ...metadata?.images };
  for (const [id, meta] of Object.entries(metadata?.output ?? {}))
    merged[id] = { ...merged[id], ...meta };
  return merged;
};

/**
 * Whether this update leaves the workflow with nothing to show, so `updateImages` deletes the whole
 * workflow on the orchestrator instead of patching it. That delete is permanent, so it needs a hide
 * of an output this copy of the workflow actually lists: a like or favorite must never reach it.
 */
export function hidesLastVisibleOutput({
  steps,
  stepName,
  stepMeta,
  hiddenIds,
}: {
  steps: NormalizedStep[];
  stepName: string;
  /** The patched step's per-output metadata after this update, legacy and current keys merged. */
  stepMeta: OutputMeta;
  /** Ids this update hides. */
  hiddenIds: string[];
}): boolean {
  const target = steps.find((s) => s.name === stepName);
  if (!target || !hiddenIds.length) return false;
  if (!hiddenIds.every((id) => target.output.some((o) => o.id === id))) return false;

  return steps.every((s, index) => {
    if (isStepOutputSuppressed(steps, index)) return true;
    // A step still running may yet produce output; a stale cached copy shows it with none.
    if (!s.output.length) return !!s.status && orchestratorCompletedStatuses.includes(s.status);
    const meta = s.name === stepName ? stepMeta : mergedOutputMeta(s.metadata);
    return s.output.every((o) => meta[o.id]?.hidden);
  });
}
