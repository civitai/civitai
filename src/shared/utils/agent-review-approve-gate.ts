import { HOLD_REASON_MIN } from '~/shared/constants/publish-request-holds.constants';

/**
 * Whether an on-site approve may go ahead given the request's newest agent review, read the same
 * way by the server's refusal and the review UI's disabled Approve.
 *
 * - `clear`: the newest report is complete and every analysis in it produced a result.
 * - `running`: a review is in flight; Approve waits for it, with no override.
 * - `override`: the newest report failed, stopped (cost cap, teardown), completed with an analysis
 *   that errored, or none exists; Approve needs a written reason.
 */
export type AgentReviewApproveGate = 'clear' | 'running' | 'override';

export function agentReviewApproveGate(
  newest: { status: string; sectionsOk: boolean | null } | null | undefined
): AgentReviewApproveGate {
  if (newest?.status === 'complete' && newest.sectionsOk === true) return 'clear';
  if (newest?.status === 'running') return 'running';
  return 'override';
}

export function agentReviewOverrideReasonValid(reason: string | null | undefined): boolean {
  return (reason?.trim().length ?? 0) >= HOLD_REASON_MIN;
}

export const AGENT_REVIEW_RUNNING_REFUSAL =
  'The agentic review is still running. Wait for it to finish, then approve.';
export const AGENT_REVIEW_OVERRIDE_REFUSAL =
  'The newest agentic review of this version did not complete. Re-run it, or approve anyway with a reason.';
export const AGENT_REVIEW_OVERRIDE_COLUMN_MISSING_REFUSAL =
  'Approving without a completed agentic review is unavailable until a database update is applied. Re-run the review instead.';
