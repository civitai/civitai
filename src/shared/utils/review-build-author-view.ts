import {
  BUILD_STEP_LABELS,
  isBuildPipelineStep,
} from '~/shared/constants/app-block-build.constants';
import {
  parseGateDetail,
  reviewBuildGateOf,
  type ReviewBuildGate,
} from '~/shared/constants/app-review-build-gate';

/**
 * What an app's AUTHOR is told about a pending version's build check (the build gate,
 * `~/shared/constants/app-review-build-gate`). One projection for every author surface: the app's
 * history on /apps/build, the CLI's `GET /api/v1/blocks/submissions`, and App Assistant's
 * `get_review_feedback` (which reads the history).
 *
 * 🔴 ONLY THE APP'S OWN FAILURE IS THE AUTHOR'S. A build that failed for any other reason, or
 * that is still being retried, reads as "checking": the author is never asked to fix something
 * that is not theirs. The excerpt is shown ONLY for the app's own failure; it was redacted when
 * stored (`redactBuildFailureExcerpt`), and it is the app's own build output, so a surface renders
 * it as text.
 */
export type ReviewBuildAuthorState = 'checking' | 'passed' | 'failed';

export type ReviewBuildAuthorView = {
  state: ReviewBuildAuthorState;
  headline: string;
  guidance: string;
  /** Product words for the step that failed (`failed` only), else null. */
  failedStepLabel: string | null;
  /** The redacted build-log excerpt (`failed` only), else null. App-produced text. */
  excerpt: string | null;
};

export const REVIEW_BUILD_CHECKING_HEADLINE = 'Checking that your app builds';
export const REVIEW_BUILD_CHECKING_GUIDANCE =
  "Every version is built before a moderator reviews it. This usually takes a few minutes; you don't need to do anything.";
export const REVIEW_BUILD_PLATFORM_GUIDANCE =
  "We had a problem on our side checking this build, and our team will re-run it. It isn't a problem with your app, so you don't need to change anything.";
export const REVIEW_BUILD_PASSED_HEADLINE = 'Build check passed — waiting for a moderator';
export const REVIEW_BUILD_FAILED_HEADLINE = 'The build failed — a fix is needed in your app';
export const REVIEW_BUILD_FAILED_GUIDANCE =
  "Moderators won't review this version, and it doesn't count as a rejection. Fix the error below and submit a new version (it replaces this one), or withdraw it.";

type ParsedFailure = { failedStep?: unknown; excerpt?: unknown };

/** The author's view of a request's build check, or `null` when the request is not pending. */
export function reviewBuildAuthorView(row: {
  status: string;
  deployState: string | null | undefined;
  deployDetail: string | null | undefined;
}): ReviewBuildAuthorView | null {
  if (row.status !== 'pending') return null;
  const detail = parseGateDetail(row.deployDetail) as ReturnType<typeof parseGateDetail> & {
    buildFailure?: ParsedFailure;
  };
  const gate: ReviewBuildGate = reviewBuildGateOf(row.deployState, detail);
  switch (gate) {
    case 'verified':
      return {
        state: 'passed',
        headline: REVIEW_BUILD_PASSED_HEADLINE,
        guidance: 'A moderator will review it next.',
        failedStepLabel: null,
        excerpt: null,
      };
    case 'build-failed': {
      const failure = detail.buildFailure ?? {};
      const step = failure.failedStep;
      return {
        state: 'failed',
        headline: REVIEW_BUILD_FAILED_HEADLINE,
        guidance: REVIEW_BUILD_FAILED_GUIDANCE,
        failedStepLabel: isBuildPipelineStep(step) ? BUILD_STEP_LABELS[step] : null,
        excerpt: typeof failure.excerpt === 'string' && failure.excerpt ? failure.excerpt : null,
      };
    }
    case 'needs-attention':
      return {
        state: 'checking',
        headline: REVIEW_BUILD_CHECKING_HEADLINE,
        guidance: REVIEW_BUILD_PLATFORM_GUIDANCE,
        failedStepLabel: null,
        excerpt: null,
      };
    case 'verifying':
    case 'awaiting-build':
      return {
        state: 'checking',
        headline: REVIEW_BUILD_CHECKING_HEADLINE,
        guidance: REVIEW_BUILD_CHECKING_GUIDANCE,
        failedStepLabel: null,
        excerpt: null,
      };
  }
}

/**
 * The same view for a reader who is NOT on the app's team (a moderator reading its history): the
 * build-log excerpt is the author's alone (operator decision), so it is withheld; the state, step
 * and wording stay.
 */
export function withoutBuildExcerpt(
  view: ReviewBuildAuthorView | null
): ReviewBuildAuthorView | null {
  return view && view.excerpt !== null ? { ...view, excerpt: null } : view;
}
