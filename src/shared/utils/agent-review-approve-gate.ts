import { HOLD_REASON_MIN } from '~/shared/constants/publish-request-holds.constants';
import { countFlaggingFindings } from '~/shared/utils/agent-review-findings';

/**
 * Whether an on-site approve may go ahead given the request's newest agent review, read the same
 * way by the server's refusal and the review UI's disabled Approve.
 *
 * - `clear`: the newest report is complete, every analysis in it produced a result, and no finding
 *   is rated medium or worse (or has no known rating).
 * - `running`: a review is in flight; Approve waits for it, with no override.
 * - `override`: the newest report failed, stopped (cost cap, teardown), completed with an analysis
 *   that errored or with such a finding, or none exists; Approve needs a written reason. A finding
 *   an earlier version's report already had counts too: it is still open in the version approved.
 */
export type AgentReviewApproveGate = 'clear' | 'running' | 'override';

type NewestAgentReview = {
  status: string;
  sectionsOk: boolean | null;
  /** Every code-review and security-audit finding's severity; null for one with none. */
  severities: (string | null)[] | null;
};

const reviewFinished = (
  newest: NewestAgentReview | null | undefined
): newest is NewestAgentReview => newest?.status === 'complete' && newest.sectionsOk === true;

export function agentReviewApproveGate(
  newest: NewestAgentReview | null | undefined
): AgentReviewApproveGate {
  if (reviewFinished(newest) && countFlaggingFindings(newest.severities) === 0) return 'clear';
  if (newest?.status === 'running') return 'running';
  return 'override';
}

export function agentReviewOverrideReasonValid(reason: string | null | undefined): boolean {
  return (reason?.trim().length ?? 0) >= HOLD_REASON_MIN;
}

export const AGENT_REVIEW_RUNNING_REFUSAL =
  'The agentic review is still running. Wait for it to finish, then approve.';
/** What the server says when an `override` gate gets no valid reason. */
export function agentReviewOverrideRefusal(newest: NewestAgentReview | null | undefined): string {
  return reviewFinished(newest) ? AGENT_REVIEW_FINDINGS_REFUSAL : AGENT_REVIEW_OVERRIDE_REFUSAL;
}

export const AGENT_REVIEW_FINDINGS_REFUSAL =
  'The newest agentic review of this version has findings rated medium or worse, or not rated. Read them, then approve with a reason.';
export const AGENT_REVIEW_OVERRIDE_REFUSAL =
  'The newest agentic review of this version did not complete. Re-run it, or approve anyway with a reason.';
export const AGENT_REVIEW_OVERRIDE_COLUMN_MISSING_REFUSAL =
  'Approving with a reason is unavailable until a database update is applied. Only a completed agentic review with no finding rated medium or worse can be approved.';
