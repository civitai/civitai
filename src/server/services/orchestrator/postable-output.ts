import { colorDomainNames, type ColorDomain } from '~/shared/constants/domain.constants';
import { workflowConfigByKey } from '~/shared/generation/config/workflows';
import type { ImageBlob, StepData, VideoBlob } from '~/shared/orchestrator/workflow-data';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';
import type { NormalizedWorkflow } from '~/server/services/orchestrator/orchestration-new.service';

/**
 * A workflow as the queue shows it to its owner on `domain`, with unrated outputs held back.
 *
 * The orchestrator does not hand us the final `blockedReason`: `canUpgrade` and `siteRestricted`
 * are derived in `BlobData`'s constructor from the output's `nsfwLevel` and the request's domain
 * and mature-content setting, and `pendingRating` from `holdUnrated`. Reading the raw
 * `step.output.images[i].blockedReason` misses all three, so every server path that decides
 * whether an output may be used reads it through here (comics, `post.addGeneratedMedia`).
 */
export function toServerWorkflowData(normalized: NormalizedWorkflow, domain: ColorDomain) {
  const domainFlags = colorDomainNames.reduce(
    (acc, c) => ({ ...acc, [c]: c === domain }),
    {} as Record<ColorDomain, boolean>
  );
  return new WorkflowData(normalized as any, { domain: domainFlags, holdUnrated: true });
}

export type PostableOutput = { blob: ImageBlob | VideoBlob; step: StepData };

export type PostableOutputRefusal = {
  /**
   * `not-found`: no output with that id. `pending-rating`: it has not been rated yet.
   * `not-postable`: blocked, unavailable, hidden, an intermediate step's, not an image or video, or
   * from a workflow whose outputs cannot be posted. `unsupported-workflow`: from a workflow with no
   * config (older generations); the server does not copy those, the browser path still can.
   */
  cause: 'not-found' | 'pending-rating' | 'not-postable' | 'unsupported-workflow';
  message: string;
};

const NOT_POSTABLE = 'This output cannot be added to a post.';

/**
 * The output `blobId` of `workflow`, if its owner may post it: landed, not blocked (derived
 * blocks included), not hidden, not an intermediate step's, an image or a video, rated, and made
 * by a configured workflow whose outputs may be posted.
 */
export function resolvePostableOutput(
  workflow: WorkflowData,
  blobId: string
): { ok: true; output: PostableOutput } | ({ ok: false } & PostableOutputRefusal) {
  for (const step of workflow.steps) {
    const blob = step.output.find((o) => o.id === blobId);
    if (!blob) continue;
    if (blob.pendingRating)
      return {
        ok: false,
        cause: 'pending-rating',
        message: 'This output is still being checked. Try again shortly.',
      };
    if (!step.succeededOutput.includes(blob))
      return { ok: false, cause: 'not-postable', message: NOT_POSTABLE };
    if ((blob.type !== 'image' && blob.type !== 'video') || blob.mediaType === 'audio')
      return { ok: false, cause: 'not-postable', message: NOT_POSTABLE };
    const key = workflow.params.workflow ?? blob.params.workflow;
    if (typeof key !== 'string' || !workflowConfigByKey.has(key))
      return { ok: false, cause: 'unsupported-workflow', message: NOT_POSTABLE };
    if (!blob.canUse('post')) return { ok: false, cause: 'not-postable', message: NOT_POSTABLE };
    return { ok: true, output: { blob: blob as ImageBlob | VideoBlob, step } };
  }
  return { ok: false, cause: 'not-found', message: 'That output was not found.' };
}
