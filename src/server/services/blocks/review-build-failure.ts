import { deriveFailureClass } from '~/server/services/blocks/build-signals';
import {
  isBuildPrecheckErrorExcerpt,
  type BuildFailedStep,
} from '~/shared/constants/app-block-build.constants';

/**
 * WHOSE FAULT A FAILED REVIEW BUILD IS, and what happens next. Pure (no DB, no env): the review
 * build callback, the stalled-build sweep and their tests all load it directly.
 *
 * 🔴 BUILT ON THE ONE STEP CLASSIFIER, NOT BESIDE IT. The step + Tekton reason → class mapping is
 * `deriveFailureClass` (`build-signals.ts`); this maps its class onto the build gate's three causes
 * and adds only what that function deliberately leaves open: reading the redacted excerpt of a
 * BUILD-step failure it calls `unknown`. The author text rule there is the shared
 * `isBuildPrecheckErrorExcerpt` (the one `describeBuildFailure` uses), so the author UI and this
 * classifier cannot disagree about a pre-check failure.
 *
 * | deriveFailureClass        | then                                               | cause    | retry |
 * |---------------------------|----------------------------------------------------|----------|-------|
 * | author (validate ran+failed) | —                                               | app      | no    |
 * | platform (clone)          | —                                                  | platform | yes   |
 * | transient (build timeout, push) | —                                            | platform | yes   |
 * | unknown, step `build`     | the shared pre-check `ERROR:` rule (first)         | app      | no    |
 * | unknown, step `build`     | excerpt matches a PLATFORM pattern                 | platform | yes   |
 * | unknown, step `build`     | an APP pattern                                     | app      | no    |
 * | unknown, step `build`     | neither                                            | unknown  | yes   |
 * | unknown, step `scan`      | —                                                  | unknown  | no    |
 * | unknown, any other step / no step reported | —                                 | unknown  | yes   |
 * | (no callback)             | the build stalled past the slot window             | platform | yes   |
 * | (start)                   | the build could not be started                     | platform | yes   |
 * | (boot check)              | an ENFORCED boot check found the app never loads   | app      | no    |
 *
 * - `app` is the only cause that blames the author, and every `app` row needs POSITIVE evidence.
 *   Platform patterns are checked before the app patterns, so `npm ERR! network ETIMEDOUT` is
 *   ours, not the app's (only the shared pre-check rule, which the author UI applies too, wins over
 *   them).
 * - `unknown` is treated like platform: retried, then shown to moderators as build trouble, never
 *   to the author as their fault.
 * - `scan` is not retried: the same image scans the same way. It goes straight to moderators.
 */

export type ReviewBuildFailureCause = 'app' | 'platform' | 'unknown';

export type ReviewBuildFailureClassification = {
  cause: ReviewBuildFailureCause;
  /** Whether an automatic retry can help (the attempt bound still applies). */
  retryable: boolean;
  /** Which row of the table above decided it, for logs and tests. */
  rule: string;
};

/** Where a failure was observed, beyond the pipeline's own steps. */
export type ReviewBuildFailureSource =
  | { kind: 'callback'; failedStep?: BuildFailedStep; failedReason?: string; excerpt?: string }
  | { kind: 'stalled' }
  | { kind: 'start' }
  /**
   * The build passed and its preview answered, but an ENFORCED review boot check came back
   * `failed`: the app loaded and never sent BLOCK_READY (`review-boot-check.service`). Only a clean
   * `failed` result is this source; a check that could not run (`unavailable`) never is, and a
   * shadow-mode result is never a failure at all. `excerpt` is the redacted browser error for the
   * author (`bootCheckFailureExcerpt`).
   */
  | { kind: 'boot-check'; excerpt?: string };

/**
 * Failures of the machinery around the app: the network, the registry, the builder's disk or
 * memory. Checked before the app patterns.
 */
export const PLATFORM_EXCERPT_PATTERNS: readonly RegExp[] = [
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)\b/,
  /\bsocket hang up\b/i,
  /\b(?:429 Too Many Requests|toomanyrequests)\b/i,
  /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out)\b/i,
  /\bno space left on device\b/i,
  /\b(?:OOMKilled|JavaScript heap out of memory|Cannot allocate memory)\b/i,
  /\b(?:TLS handshake timeout|i\/o timeout|context deadline exceeded)\b/i,
  /\b(?:error pulling image|failed to pull|manifest unknown|unauthorized: authentication required)\b/i,
];

/**
 * Errors in the app's own code, dependencies or build script, beyond the shared pre-check rule.
 * A match is the author's to fix. Anchored where the tool anchors them.
 */
export const APP_EXCERPT_PATTERNS: readonly RegExp[] = [
  // `npm ci` and a lockfile that does not match package.json.
  /^npm (?:ERR!|error) Missing: .+ from lock file/m,
  /^npm (?:ERR!|error) .*`npm ci` can only install packages when your package\.json and package-lock\.json/m,
  /^npm (?:ERR!|error) code (?:EUSAGE|ERESOLVE|ETARGET|E404|EJSONPARSE|ELIFECYCLE)\b/m,
  // The app's build script exited non-zero.
  /^npm (?:ERR!|error) (?:Lifecycle script `[^`]+` failed|command failed)/m,
  // TypeScript and bundler errors in the app's sources.
  /\berror TS\d{3,5}:/,
  /^\s*(?:x |✘ )?\[ERROR\] /m,
  /\[vite\]: Rollup failed to resolve import\b/,
  /^error during build:/m,
  /\bCould not resolve "[^"]+" from "[^"]+"/,
  /\bModule not found: (?:Error: )?Can't resolve\b/,
];

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((p) => p.test(text));
}

/** Classify one failed review build. Total: every input has a row. */
export function classifyReviewBuildFailure(
  source: ReviewBuildFailureSource
): ReviewBuildFailureClassification {
  if (source.kind === 'stalled') return { cause: 'platform', retryable: true, rule: 'stalled' };
  if (source.kind === 'start') return { cause: 'platform', retryable: true, rule: 'start' };
  // The checker ran the app and it did not start: positive evidence, and the same bytes would
  // fail the same way, so no retry.
  if (source.kind === 'boot-check') return { cause: 'app', retryable: false, rule: 'boot-check' };
  const { failedStep, failedReason, excerpt } = source;
  const derived = deriveFailureClass(failedStep ?? 'none', failedReason);
  switch (derived) {
    case 'author':
      return { cause: 'app', retryable: false, rule: 'derived-author' };
    case 'platform':
      return { cause: 'platform', retryable: true, rule: 'derived-platform' };
    case 'transient':
      return { cause: 'platform', retryable: true, rule: 'derived-transient' };
    case 'unknown':
      break;
  }
  if (failedStep === 'build') {
    const text = excerpt ?? '';
    // First, and before the platform patterns: the author UI attributes this one to the author
    // whatever else the log says, and the two must agree.
    if (isBuildPrecheckErrorExcerpt(text)) {
      return { cause: 'app', retryable: false, rule: 'build-precheck-error' };
    }
    if (matchesAny(text, PLATFORM_EXCERPT_PATTERNS)) {
      return { cause: 'platform', retryable: true, rule: 'build-platform-pattern' };
    }
    if (matchesAny(text, APP_EXCERPT_PATTERNS)) {
      return { cause: 'app', retryable: false, rule: 'build-app-pattern' };
    }
    return { cause: 'unknown', retryable: true, rule: 'build-unrecognised' };
  }
  if (failedStep === 'scan') return { cause: 'unknown', retryable: false, rule: 'scan' };
  return { cause: 'unknown', retryable: true, rule: 'derived-unknown' };
}

/**
 * The automatic retry policy for a review build that failed for a reason that is not the app's.
 * Attempt 1 is the build started at submit; attempts 2 and 3 are retries after these delays.
 */
export const REVIEW_BUILD_RETRY_DELAYS_MS: readonly number[] = [2 * 60 * 1000, 10 * 60 * 1000];

/** Builds of one request, the first included, before a platform failure goes to moderators. */
export const REVIEW_BUILD_MAX_ATTEMPTS = REVIEW_BUILD_RETRY_DELAYS_MS.length + 1;

export type ReviewBuildFailureOutcome =
  /** The app's own failure: the author sees it; moderators do not. */
  | { next: 'build-failed' }
  /** Retry automatically at `retryAt`, as attempt `attempt`. */
  | { next: 'retry'; attempt: number; retryAt: Date }
  /** Out of retries, or not retryable: moderators see it as build trouble. */
  | { next: 'needs-attention' };

/**
 * What follows failed attempt number `attempt` (1-based) of a request's review build. A request
 * a moderator started by hand is never retried: the moderator is looking at it and rebuilds it.
 */
export function reviewBuildFailureOutcome(args: {
  classification: ReviewBuildFailureClassification;
  attempt: number;
  automatic: boolean;
  now: Date;
}): ReviewBuildFailureOutcome {
  const { classification, now } = args;
  if (classification.cause === 'app') return { next: 'build-failed' };
  const attempt = Number.isInteger(args.attempt) && args.attempt >= 1 ? args.attempt : 1;
  if (!args.automatic || !classification.retryable || attempt >= REVIEW_BUILD_MAX_ATTEMPTS) {
    return { next: 'needs-attention' };
  }
  const delay = REVIEW_BUILD_RETRY_DELAYS_MS[attempt - 1];
  return { next: 'retry', attempt: attempt + 1, retryAt: new Date(now.getTime() + delay) };
}
