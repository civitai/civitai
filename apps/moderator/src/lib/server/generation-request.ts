import type { GeneratedMedia, GeneratedWorkflow } from './user-workflows.service';
import { parseWorkflowId } from './workflow-id';

/** One generation request — a workflow and every output it made — opened by its id. */
export const GENERATION_REQUEST_PATH = '/generation';

export const generationRequestUrl = (workflowId: string) =>
  `${GENERATION_REQUEST_PATH}/${encodeURIComponent(workflowId)}`;

/**
 * The first workflow id in what a moderator pasted: a bare id, or any link or text that carries one.
 * Tokens are split on everything a workflow id cannot contain, so `?workflow=<id>&…` and a sentence
 * around the id both resolve.
 */
export function extractWorkflowId(raw: string): string | null {
  for (const token of raw.split(/[^A-Za-z0-9-]+/)) {
    if (parseWorkflowId(token)) return token;
  }
  return null;
}

/** An output the owner cannot see. It carries no url: its bytes are never sent to the browser. */
export type BlockedOutput = {
  id: string | null;
  reason: string | null;
  nsfwLevel: string | null;
};

export type RequestOutputs = {
  shown: Omit<GeneratedMedia, 'blockedReason'>[];
  blocked: BlockedOutput[];
};

/**
 * Every output of a request, split by whether its owner sees it. An output the orchestrator served but
 * blocked (`blockedReason` set) joins the withheld ones here and loses its url: that url serves a
 * placeholder or a blur rather than the output, and a blocked output's real bytes are not for this page
 * until the orchestrator offers a read made for moderators.
 */
export function splitRequestOutputs(
  workflow: Pick<GeneratedWorkflow, 'media' | 'withheld'>
): RequestOutputs {
  const shown: RequestOutputs['shown'] = [];
  const blocked: BlockedOutput[] = [];
  for (const { blockedReason, ...media } of workflow.media) {
    if (blockedReason)
      blocked.push({ id: media.id, reason: blockedReason, nsfwLevel: media.nsfwLevel });
    else shown.push(media);
  }
  for (const output of workflow.withheld)
    blocked.push({ id: output.id, reason: output.reason, nsfwLevel: output.nsfwLevel });
  return { shown, blocked };
}

export type RequestOwner = {
  id: number;
  username: string | null;
  bannedAt: Date | null;
  deletedAt: Date | null;
  muted: boolean;
};

export type GenerationRequestResult =
  | { kind: 'invalid' }
  /** Past the orchestrator's retention, deleted, or never this account's. */
  | { kind: 'notFound'; ownerId: number }
  /** The orchestrator could not be asked, so whether the request exists is unknown. */
  | { kind: 'unavailable'; ownerId: number; error: string }
  | {
      kind: 'found';
      /** Without its outputs: those are `outputs`, where a blocked one has lost its url. */
      workflow: Omit<GeneratedWorkflow, 'media' | 'withheld'>;
      outputs: RequestOutputs;
      owner: RequestOwner | null;
      ownerId: number;
    };
