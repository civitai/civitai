/**
 * A pending app version its submitter REPLACED by sending a newer one (`submitVersion`). The row
 * goes to `withdrawn` (no new status, so no migration) and carries this marker on its
 * `file_summary`, which is how history, the CLI's submissions read and App Assistant tell a
 * replaced version from one the author withdrew.
 */
export const REPLACED_BY_KEY = 'replacedBy';

export type ReplacedBy = {
  /** The submission that replaced it. */
  publishRequestId: string;
  /** That submission's version. */
  version: string;
};

/** The marker on a request's `file_summary`, or null when it was not replaced. */
export function replacedByOf(fileSummary: unknown): ReplacedBy | null {
  if (!fileSummary || typeof fileSummary !== 'object') return null;
  const marker = (fileSummary as Record<string, unknown>)[REPLACED_BY_KEY];
  if (!marker || typeof marker !== 'object') return null;
  const { publishRequestId, version } = marker as Record<string, unknown>;
  if (typeof publishRequestId !== 'string' || typeof version !== 'string') return null;
  return { publishRequestId, version };
}

/** An approve or reject of a version that is no longer waiting for review. Moderator-facing. */
export const NO_LONGER_PENDING_REFUSAL =
  'This version is no longer waiting for review: its author replaced it with a newer submission, withdrew it, or it was already decided. Reload the queue.';

export const REPLACE_DURING_APPROVE_CODE = 'pending_version_being_approved';

/**
 * A resubmit met a moderator's approve of the version it would replace, which is not replaced
 * (`replaceOwnPendingRequest`). Both submit routes answer it 409 with {@link
 * REPLACE_DURING_APPROVE_CODE}. Author-facing.
 */
export class ReplaceDuringApproveError extends Error {
  readonly code = REPLACE_DURING_APPROVE_CODE;
  constructor(slug: string) {
    super(
      `a moderator is approving the version of ${slug} that is in review right now, so it cannot be replaced; once that finishes, submit again`
    );
    this.name = 'ReplaceDuringApproveError';
  }
}
