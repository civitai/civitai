import { HOLD_REASON_MIN } from '~/shared/constants/publish-request-holds.constants';
import { countFlaggingFindings } from '~/shared/utils/agent-review-findings';

/**
 * Whether an on-site approve may go ahead given the request's newest agent review, read the same
 * way by the server's refusal and the review UI's disabled Approve.
 *
 * - `clear`: the newest report is complete, every analysis in it and the impersonation check
 *   produced a result, and no finding is rated medium or worse (or has no known rating).
 * - `running`: a review, or the impersonation check that follows it, is in flight; Approve waits
 *   for it, with no override.
 * - `override`: the newest report failed, stopped (cost cap, teardown), completed with an analysis
 *   or impersonation check that has no result, or with such a finding, or none exists; Approve
 *   needs a written reason.
 */
export type AgentReviewApproveGate = 'clear' | 'running' | 'override';

/**
 * The impersonation check of a complete report; null for any other report. It writes its findings
 * after the report completes, so `pending` is a report that finished recently without them, and
 * `missing` one that has waited too long for them (`agentReportImpersonationSql`).
 */
export type AgentReviewImpersonationState = 'complete' | 'failed' | 'pending' | 'missing';

type NewestAgentReview = {
  status: string;
  sectionsOk: boolean | null;
  /** Every code-review and security-audit finding's severity; null for one with none. */
  severities: (string | null)[] | null;
  impersonation: AgentReviewImpersonationState | null;
};

const reviewFinished = (
  newest: NewestAgentReview | null | undefined
): newest is NewestAgentReview => newest?.status === 'complete' && newest.sectionsOk === true;

const impersonationCheckPending = (newest: NewestAgentReview | null | undefined) =>
  newest?.status === 'complete' && newest.impersonation === 'pending';

export function agentReviewApproveGate(
  newest: NewestAgentReview | null | undefined
): AgentReviewApproveGate {
  if (newest?.status === 'running' || impersonationCheckPending(newest)) return 'running';
  if (
    reviewFinished(newest) &&
    newest.impersonation === 'complete' &&
    countFlaggingFindings(newest.severities) === 0
  )
    return 'clear';
  return 'override';
}

export function agentReviewOverrideReasonValid(reason: string | null | undefined): boolean {
  return (reason?.trim().length ?? 0) >= HOLD_REASON_MIN;
}

export const AGENT_REVIEW_RUNNING_REFUSAL =
  'The agentic review is still running. Wait for it to finish, then approve.';
export function agentReviewOverrideRefusal(newest: NewestAgentReview | null | undefined): string {
  if (!reviewFinished(newest)) return AGENT_REVIEW_OVERRIDE_REFUSAL;
  return countFlaggingFindings(newest.severities) > 0
    ? AGENT_REVIEW_FINDINGS_REFUSAL
    : AGENT_REVIEW_IMPERSONATION_REFUSAL;
}

/** What Approve says while the gate is `running`. */
export function agentReviewRunningRefusal(newest: NewestAgentReview | null | undefined): string {
  return impersonationCheckPending(newest)
    ? AGENT_REVIEW_IMPERSONATION_PENDING_REFUSAL
    : AGENT_REVIEW_RUNNING_REFUSAL;
}

export const AGENT_REVIEW_IMPERSONATION_PENDING_REFUSAL =
  'The impersonation check of this version is still running. Wait for it to finish, then approve.';
export const AGENT_REVIEW_IMPERSONATION_REFUSAL =
  'The impersonation check of this version did not complete. Re-run the review, or approve anyway with a reason.';

export const AGENT_REVIEW_FINDINGS_REFUSAL =
  'The newest agentic review of this version has findings rated medium or worse, or not rated. Read them, then approve with a reason.';
export const AGENT_REVIEW_OVERRIDE_REFUSAL =
  'The newest agentic review of this version did not complete. Re-run it, or approve anyway with a reason.';
export const AGENT_REVIEW_OVERRIDE_COLUMN_MISSING_REFUSAL =
  'Approving with a reason is unavailable until a database update is applied. Only a completed agentic review with no finding rated medium or worse can be approved.';
