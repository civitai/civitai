import { BLOCK_READY_TIMEOUT_MS } from '~/shared/constants/block-ready.constants';
import { HOLD_REASON_MIN } from '~/shared/constants/publish-request-holds.constants';

/**
 * App Block review BOOT CHECK — the shared half (server and moderator UI).
 *
 * A review build is marked `preview-live` once its preview answers over HTTP. That proves the
 * files are served, not that the app starts: an app whose ES modules are served with a
 * non-JavaScript type answers 200 and never sends `BLOCK_READY`. The boot check loads the preview
 * the way a host does and records whether `BLOCK_READY` arrived within the host's own window
 * (`BLOCK_READY_TIMEOUT_MS`), on the preview's detail as `bootCheck`.
 *
 * The rollout flag decides what a result does (`FLIPT_FEATURE_FLAGS.APP_BLOCKS_REVIEW_BOOT_CHECK`, a variant flag):
 *   - `off` (or absent): no check runs, nothing is recorded.
 *   - `shadow`: the result is recorded with `mode: 'shadow'` and changes nothing.
 *   - `enforce`: `failed` is the APP's own build failure under the build gate
 *     (`~/shared/constants/app-review-build-gate`): the request goes to `preview-build-failed`
 *     (its earlier pass is dropped), leaves the moderator queue, and Approve is refused by the
 *     gate; the author is shown the browser error as the failure's excerpt, which no moderator
 *     read returns. `unavailable` (the checker could not run) leaves the preview live and Approve
 *     enabled, with a notice to the moderator. A `passed` check clears a boot-check REVIEW HOLD
 *     (`BOOT_CHECK_HOLD_LABEL`) that an earlier version of this code placed on a failure; a failure
 *     places none now.
 *
 * Every result, any mode, is also logged and stored as its own `KeyValue` row
 * (`recordBootCheckResult` in `review-boot-check.service`), which no later writer of the detail
 * (a rebuild, a teardown, the approve, a production deploy) reaches.
 *
 * Records written before the gate took over the failure (an enforced failure on a `preview-failed`
 * row, and the hold) still refuse Approve until a moderator gives an override reason
 * (`bootCheckOverrideMissing`, and the ordinary hold check). The predicates read the RECORDED
 * mode, so a shadow result never refuses or shows as a failure.
 */

export type ReviewBootCheckMode = 'off' | 'shadow' | 'enforce';
/** The modes a recorded result can carry (an `off` check records nothing). */
export type ReviewBootCheckRecordedMode = Exclude<ReviewBootCheckMode, 'off'>;

export const REVIEW_BOOT_CHECK_RESULTS = ['passed', 'failed', 'unavailable'] as const;
export type ReviewBootCheckResult = (typeof REVIEW_BOOT_CHECK_RESULTS)[number];

/** What a boot check stores on the review preview's detail (`deploy_detail.bootCheck`). */
export type ReviewBootCheckRecord = {
  result: ReviewBootCheckResult;
  /** How long the check took, as the checker reported it; null when it did not answer. */
  ms: number | null;
  /** The host-protocol messages the app sent during the check (e.g. `BLOCK_HELLO`). */
  messagesSeen: string[];
  /** The first console error, else the first module served as something other than JavaScript. */
  firstError: string | null;
  checkedAt: string;
  mode: ReviewBootCheckRecordedMode;
};

/** The part of a record the queue, the review page and the approve gate read. */
export type ReviewBootCheckSummary = {
  result: ReviewBootCheckResult;
  mode: ReviewBootCheckRecordedMode;
};

function isResult(v: unknown): v is ReviewBootCheckResult {
  return typeof v === 'string' && (REVIEW_BOOT_CHECK_RESULTS as readonly string[]).includes(v);
}

/**
 * The boot check recorded on a publish request's review preview, or null when there is none.
 * Only a `preview-*` row carries a review preview detail; any other value of the column is a
 * production deploy's and is never read as one. A malformed record reads as none.
 */
export function reviewBootCheckSummary(
  deployState: string | null | undefined,
  detail: unknown
): ReviewBootCheckSummary | null {
  if (typeof deployState !== 'string' || !deployState.startsWith('preview-')) return null;
  if (!detail || typeof detail !== 'object') return null;
  const raw = (detail as { bootCheck?: unknown }).bootCheck;
  if (!raw || typeof raw !== 'object') return null;
  const { result, mode } = raw as { result?: unknown; mode?: unknown };
  if (!isResult(result)) return null;
  if (mode !== 'shadow' && mode !== 'enforce') return null;
  return { result, mode };
}

/**
 * True when an ENFORCED boot check found that the build never reached `BLOCK_READY`. Since the
 * build gate took the failure over, such a row is `preview-build-failed` and the gate's refusal is
 * what a moderator sees (`ReviewActionBar` shows boot-check notices only for a build the gate
 * passed); a `preview-failed` row recorded before that still reads true here.
 */
export function bootCheckFailed(summary: ReviewBootCheckSummary | null | undefined): boolean {
  return summary?.mode === 'enforce' && summary.result === 'failed';
}

/**
 * 🔴 THE detail-based half of the approve gate, ONE predicate for the server refusal and the
 * review action bar: the current preview records an ENFORCED failure and no override reason (of a
 * hold's minimum length) was given. The same reason that overrides the app's holds passes it.
 */
export function bootCheckOverrideMissing(
  summary: ReviewBootCheckSummary | null | undefined,
  overrideReason: string | null | undefined
): boolean {
  return bootCheckFailed(summary) && (overrideReason ?? '').trim().length < HOLD_REASON_MIN;
}

/** The server's refusal when `bootCheckOverrideMissing` holds. */
export const BOOT_CHECK_DETAIL_REFUSAL =
  'The boot check found that this build never finishes loading (no BLOCK_READY). To approve ' +
  'anyway, give an override reason.';

/** An enforced boot check could not run. Approve stays enabled; the moderator is told. */
export function bootCheckUnavailable(summary: ReviewBootCheckSummary | null | undefined): boolean {
  return summary?.mode === 'enforce' && summary.result === 'unavailable';
}

/** The host's BLOCK_READY window, in whole seconds, as every boot-check text states it. */
export const BOOT_CHECK_READY_WINDOW_SECONDS = Math.round(BLOCK_READY_TIMEOUT_MS / 1000);

const NO_ERROR_CAUSE =
  'No console error was reported: check that the app completes the SDK handshake when it loads.';

/**
 * The `detail.error` an enforced boot-check failure STORED before the build gate took the failure
 * over (it quotes `firstError`). Nothing writes it now; rows that carry it are still recognised, so
 * every author-facing exit replaces it through `redactDeployDetailForAuthor`.
 */
export function bootCheckFailureError(firstError: string | null): string {
  // A browser error usually ends in its own full stop; drop it so the sentence ends in one.
  const cause = firstError ? `First error: ${firstError.replace(/[.\s]+$/, '')}.` : NO_ERROR_CAUSE;
  return `Boot check: the app loaded but never sent BLOCK_READY within ${BOOT_CHECK_READY_WINDOW_SECONDS}s. ${cause} Fix and resubmit.`;
}

/**
 * Matches every string `bootCheckFailureError` has produced, under any window length: the fixed
 * opening it always starts with. Used to find a boot-check `error` wherever it sits in a detail,
 * including one carried forward next to a later result.
 */
const BOOT_CHECK_FAILURE_ERROR_RE =
  /^Boot check: the app loaded but never sent BLOCK_READY within \d+s\. /;

/**
 * What a moderator is told beside a failed enforced boot check recorded before the build gate took
 * the failure over (such a failure placed the hold this names). Approve is refused by that hold
 * (shown in the holds panel), not by this text.
 */
export const BOOT_CHECK_APPROVE_REFUSAL =
  'The boot check found that this build never finishes loading (no BLOCK_READY), and placed a ' +
  'boot-check hold on the app. The hold stays until a build of this app passes the boot check; ' +
  'rebuilding or tearing down the preview does not remove it. To approve before that, override ' +
  'the hold with a written reason.';

/** The `placed_by_label` of the boot check's review hold (placed by the system user). */
export const BOOT_CHECK_HOLD_LABEL = 'Boot check';

/** The clear reason recorded when a passed boot check lifts the hold. */
export const BOOT_CHECK_HOLD_CLEAR_REASON = 'A later build of this app passed the boot check.';

/**
 * 🔴 AUTHOR VIEW OF A BOOT CHECK. The stored record carries text the app itself produced while it
 * ran in the checker's browser (`messagesSeen`, `firstError`, and `firstError` quoted in the failed
 * preview's `error`). The record itself is never shown raw: an author is given a FIXED reason,
 * derived from the recorded `result` and from whether an error was recorded at all, and a
 * moderator read drops `firstError` and `messagesSeen` (`reviewDetailForModerator`). The one place
 * an author reads what the check saw is an ENFORCED failure's redacted excerpt
 * (`buildFailure.excerpt`, cause `app`, written by `bootCheckFailureExcerpt`), which no moderator
 * read returns. `ms` and `checkedAt` are dropped too, since the app can
 * influence how long the check takes. This does NOT remove every timing signal: the row's
 * `deployUpdatedAt`, returned beside the detail, still records when the result was written (out of
 * scope here).
 *
 *   - `passed`: the app sent BLOCK_READY within the window.
 *   - `no-ready-signal`: it did not, and no error was recorded.
 *   - `page-error`: it did not, and an error was recorded (a console error, or a script served
 *     with a non-JavaScript type).
 *   - `unavailable`: the checker could not run.
 */
export const REVIEW_BOOT_CHECK_AUTHOR_REASONS = [
  'passed',
  'no-ready-signal',
  'page-error',
  'unavailable',
] as const;
export type ReviewBootCheckAuthorReason = (typeof REVIEW_BOOT_CHECK_AUTHOR_REASONS)[number];

/** What an author is shown of a boot check, in place of the stored record. */
export type ReviewBootCheckAuthorView = {
  result: ReviewBootCheckResult;
  mode: ReviewBootCheckRecordedMode;
  reason: ReviewBootCheckAuthorReason;
};

/** The fixed author reason of a recorded result. */
export function bootCheckAuthorReason(
  result: ReviewBootCheckResult,
  firstError: unknown
): ReviewBootCheckAuthorReason {
  if (result === 'passed') return 'passed';
  if (result === 'unavailable') return 'unavailable';
  return typeof firstError === 'string' && firstError.trim().length > 0
    ? 'page-error'
    : 'no-ready-signal';
}

/** The author view of a stored record, or null when the record is malformed. */
export function bootCheckAuthorView(raw: unknown): ReviewBootCheckAuthorView | null {
  if (!raw || typeof raw !== 'object') return null;
  const { result, mode, firstError } = raw as {
    result?: unknown;
    mode?: unknown;
    firstError?: unknown;
  };
  if (!isResult(result)) return null;
  if (mode !== 'shadow' && mode !== 'enforce') return null;
  return { result, mode, reason: bootCheckAuthorReason(result, firstError) };
}

/** The failed preview's `error` as an author sees it: fixed text per reason, no app output. */
export function bootCheckAuthorError(reason: 'no-ready-signal' | 'page-error'): string {
  const cause =
    reason === 'page-error'
      ? 'An error was reported while it loaded (a console error, or a script served with a non-JavaScript type): open the app and check the browser console.'
      : NO_ERROR_CAUSE;
  return `Boot check: the app loaded but never sent BLOCK_READY within ${BOOT_CHECK_READY_WINDOW_SECONDS}s. ${cause} Fix and resubmit.`;
}

/**
 * The author's text for a stored boot-check `error`, read from the error itself rather than from
 * the record beside it: writers carry the previous detail forward, so a failed check's error can sit
 * next to a later `passed` or `unavailable` record. Null when the string is not a boot-check error
 * (a build or deploy failure), which is left as it is.
 */
function authorBootCheckErrorFor(error: string): string | null {
  if (!BOOT_CHECK_FAILURE_ERROR_RE.test(error)) return null;
  return bootCheckAuthorError(
    error.endsWith(` ${NO_ERROR_CAUSE} Fix and resubmit.`) ? 'no-ready-signal' : 'page-error'
  );
}

/**
 * 🔴 THE ONE author-facing redaction of a publish request's `deploy_detail`, applied at every exit
 * that returns the column to its author (GET /api/v1/blocks/submissions,
 * `blocks.listMyPublishRequests`, the listing History tab, the personal-data export). In a JSON
 * detail:
 *   - a `bootCheck` record is replaced by its author view (dropped when malformed);
 *   - an `error` produced by `bootCheckFailureError` is replaced by fixed text, whatever record (if
 *     any) sits beside it;
 *   - a review build's `buildFailure` keeps its build-log excerpt ONLY when the failure was the
 *     app's own (`cause: 'app'`, the build gate): a platform build's log is not the author's to
 *     read, and is not shown as if it were their problem.
 * Anything else (a plain-text build failure, a build or deploy `error`, the other preview fields)
 * is returned unchanged. Moderator reads never call this.
 */
export function redactDeployDetailForAuthor(deployDetail: string | null): string | null {
  if (!deployDetail) return deployDetail;
  let parsed: unknown;
  try {
    parsed = JSON.parse(deployDetail);
  } catch {
    return deployDetail;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return deployDetail;
  const out: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  let changed = false;
  if (Object.prototype.hasOwnProperty.call(out, 'bootCheck')) {
    const view = bootCheckAuthorView(out.bootCheck);
    if (view) out.bootCheck = view;
    else delete out.bootCheck;
    changed = true;
  }
  const failure = out.buildFailure;
  if (failure && typeof failure === 'object' && !Array.isArray(failure)) {
    const f = failure as Record<string, unknown>;
    if (f.cause !== 'app' && 'excerpt' in f) {
      const rest = { ...f };
      delete rest.excerpt;
      out.buildFailure = rest;
      changed = true;
    }
  }
  // The review-build digest history and its non-determinism warning are moderator-side records
  // (`~/shared/utils/app-artifact-digest`); an author is shown only their approved digest.
  for (const key of ['buildDigests', 'nondeterministicBuild']) {
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      delete out[key];
      changed = true;
    }
  }
  if (typeof out.error === 'string') {
    const authorError = authorBootCheckErrorFor(out.error);
    if (authorError !== null) {
      out.error = authorError;
      changed = true;
    }
  }
  return changed ? JSON.stringify(out) : deployDetail;
}

/**
 * Under a CURRENT `enforce` flag: this pending request has no enforced `passed` check, so nobody
 * has confirmed its app finishes loading. Approve stays enabled (nothing is blocked
 * retroactively); the moderator is told.
 */
export function bootCheckNotVerified(
  currentMode: ReviewBootCheckMode,
  summary: ReviewBootCheckSummary | null | undefined
): boolean {
  if (currentMode !== 'enforce') return false;
  return !(summary?.mode === 'enforce' && summary.result === 'passed');
}

/** The moderator notice for a pending request `bootCheckNotVerified` holds for. */
export const BOOT_CHECK_NOT_RUN_NOTICE =
  'Boot check not run: this build has not passed the boot check, so nobody has confirmed the ' +
  'app finishes loading. Check that the preview starts before you approve.';

/** The moderator notice for a boot check that could not run. */
export const BOOT_CHECK_UNAVAILABLE_NOTICE =
  "Boot check couldn't run for this build, so nobody has confirmed the app finishes loading. " +
  'Check that the preview starts before you approve.';
