import type { RefundState } from '$lib/workflow-refund';
import type { OutputHistoryEntry, RequestHistoryEntry } from './generation-output-history';
import type { BlobView } from './manager-blobs';
import type { GeneratedWorkflow } from './user-workflows.service';
import type { UserSummary } from './users.service';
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

export type RequestOwner = Omit<UserSummary, 'muted'> & { id: number; muted: boolean };

export type GenerationRequestResult =
  | { kind: 'invalid' }
  /** Past the orchestrator's retention, deleted, or never this account's. */
  | { kind: 'notFound'; ownerId: number }
  /** The orchestrator could not be asked, so whether the request exists is unknown. */
  | { kind: 'unavailable'; ownerId: number; error: string }
  /** The moderator has not signed in to the orchestrator as themselves; nothing was read. */
  | { kind: 'signInRequired'; ownerId: number }
  | {
      kind: 'found';
      workflow: GeneratedWorkflow;
      /** What each output's blob offers a moderator (withheld and served), by blob id. Carries no link. */
      originals: Record<string, BlobView>;
      /** What moderators did to each output, newest first, by blob id; `unavailable` when the log
       *  could not be read. */
      history: {
        entries: Record<string, OutputHistoryEntry[]>;
        /** Actions on the whole request (refunds), newest first. */
        request: RequestHistoryEntry[];
        unavailable: boolean;
      };
      /** Whether the request's Buzz can be refunded, and what is already given back. */
      refund: RefundState;
      owner: RequestOwner | null;
      ownerId: number;
    };
