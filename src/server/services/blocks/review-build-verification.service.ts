import {
  BUILD_STEP_LABELS,
  isBuildPipelineStep,
} from '~/shared/constants/app-block-build.constants';
import type { StoredReviewPreviewState } from '~/shared/constants/app-review-preview.constants';
import {
  classifyReviewBuildFailure,
  REVIEW_BUILD_MAX_ATTEMPTS,
  reviewBuildFailureOutcome,
  type ReviewBuildFailureClassification,
  type ReviewBuildFailureSource,
} from './review-build-failure';
import type { ReviewBuildFailureRecord, ReviewPreviewDetail } from './publish-request.service';

/**
 * THE BUILD GATE'S WRITES for a failed review build (`~/shared/constants/app-review-build-gate`):
 * classify the failure once (`review-build-failure`), then put the request where that leaves it.
 *
 * | outcome           | stored state           | author             | moderators           |
 * |-------------------|------------------------|--------------------|----------------------|
 * | the app's fault   | `preview-build-failed` | sees the error     | not in the queue     |
 * | retry             | `preview-retrying`     | "checking build"   | not in the queue     |
 * | not checked       | `preview-failed`       | "checking build"   | in the queue, alerted|
 *
 * A request whose build already passed (`verifiedSha`) stays verified whatever a later rebuild
 * does: the gate reads the passed build first.
 */

/** What every failed-build write needs. */
export type SettleFailedReviewBuildArgs = {
  publishRequestId: string;
  /** The detail the failed build was running under (its sha, host, actor, attempt, verification). */
  baseDetail: ReviewPreviewDetail;
  source: ReviewBuildFailureSource;
  /** The write's guard (see markReviewPreviewState). */
  guard: {
    requireActivePreview?: boolean;
    expectedSha?: string;
    expectedState?: StoredReviewPreviewState;
  };
  now?: Date;
};

export type SettledFailedReviewBuild = {
  state: 'preview-build-failed' | 'preview-retrying' | 'preview-failed';
  classification: ReviewBuildFailureClassification;
  /** Rows written: 0 when the guard matched nothing, -1 when the write failed. */
  marked: number;
};

/** The moderator-facing one-line summary of a failed review build. */
export function reviewBuildFailureSummary(args: {
  classification: ReviewBuildFailureClassification;
  failedStep?: string;
  state: SettledFailedReviewBuild['state'];
  attempt: number;
}): string {
  const where = isBuildPipelineStep(args.failedStep)
    ? ` at ${BUILD_STEP_LABELS[args.failedStep]}`
    : args.classification.rule === 'stalled'
    ? ' (no result: the build stalled)'
    : args.classification.rule === 'start'
    ? ' to start'
    : '';
  switch (args.state) {
    case 'preview-build-failed':
      return `Review build failed${where}: a problem in the app. The developer is shown the error.`;
    case 'preview-retrying':
      return `Review build failed${where} (not the app's fault); retrying automatically (attempt ${args.attempt} of ${REVIEW_BUILD_MAX_ATTEMPTS}).`;
    case 'preview-failed':
      return `Review build failed${where} and could not be checked (${args.classification.cause} cause, attempt ${args.attempt}). Rebuild the preview.`;
  }
}

/**
 * Record a failed review build: classify it, then write `preview-build-failed`, `preview-retrying`
 * or `preview-failed` under `guard`. Alerts moderators when the request becomes visible to them.
 * Never throws (each write is best-effort, like markReviewPreviewState).
 */
export async function settleFailedReviewBuild(
  args: SettleFailedReviewBuildArgs
): Promise<SettledFailedReviewBuild> {
  const now = args.now ?? new Date();
  const classification = classifyReviewBuildFailure(args.source);
  const attempt =
    Number.isInteger(args.baseDetail.attempt) && (args.baseDetail.attempt as number) >= 1
      ? (args.baseDetail.attempt as number)
      : 1;
  const outcome = reviewBuildFailureOutcome({
    classification,
    attempt,
    automatic: args.baseDetail.actor !== 'moderator',
    now,
  });
  const failedStep = args.source.kind === 'callback' ? args.source.failedStep : undefined;
  const excerpt = args.source.kind === 'callback' ? args.source.excerpt : undefined;
  const buildFailure: ReviewBuildFailureRecord = {
    cause: classification.cause,
    rule: classification.rule,
    ...(failedStep && failedStep !== 'none' ? { failedStep } : {}),
    ...(excerpt ? { excerpt } : {}),
    attempt,
    at: now.toISOString(),
  };
  const state: SettledFailedReviewBuild['state'] =
    outcome.next === 'build-failed'
      ? 'preview-build-failed'
      : outcome.next === 'retry'
      ? 'preview-retrying'
      : 'preview-failed';
  // An earlier `error` (a start or trigger message) is kept only when this write has nothing
  // better: the summary names the step and the outcome.
  const summary = reviewBuildFailureSummary({
    classification,
    failedStep,
    state,
    attempt: outcome.next === 'retry' ? outcome.attempt : attempt,
  });
  const detail: ReviewPreviewDetail = {
    ...args.baseDetail,
    buildFailure,
    error:
      args.source.kind === 'start' && args.baseDetail.error
        ? `${summary} ${args.baseDetail.error}`.slice(0, 480)
        : summary,
    ...(outcome.next === 'retry'
      ? { attempt: outcome.attempt, retryAt: outcome.retryAt.toISOString() }
      : { retryAt: undefined }),
  };
  const { markReviewPreviewState } = await import('./publish-request.service');
  const marked = await markReviewPreviewState(args.publishRequestId, state, detail, args.guard);

  // The request reaches moderators only now, and only if its build had not passed before (a
  // verified request was already in their queue and alerted).
  if (marked > 0 && state === 'preview-failed' && !args.baseDetail.verifiedSha) {
    void import('./review-autodeploy.service')
      .then((m) => m.notifyModsOfReviewableRequest(args.publishRequestId, 'build-not-checked'))
      .catch(() => undefined);
  }
  return { state, classification, marked };
}

/** Builds one maintenance pass handles per kind (the job runs every minute). */
const MAINTENANCE_BATCH = 50;

/**
 * A review build still `preview-building` past the build-slot window never reported back (its
 * callback was lost, the run was deleted). Fail it as a platform failure, so it is retried or
 * shown to moderators rather than waiting unverified forever. The write requires the row to still
 * be `preview-building` with the same detail, so a callback landing meanwhile wins. Never throws.
 */
export async function failStalledReviewBuilds(now: Date = new Date()): Promise<number> {
  try {
    const [{ dbRead }, { REVIEW_BUILD_SLOT_STALE_MS }, { parseReviewDetail }] = await Promise.all([
      import('~/server/db/client'),
      import('./review-autodeploy.service'),
      import('./publish-request.service'),
    ]);
    const rows = await dbRead.appBlockPublishRequest.findMany({
      where: {
        status: 'pending',
        deployState: 'preview-building',
        deployUpdatedAt: { lt: new Date(now.getTime() - REVIEW_BUILD_SLOT_STALE_MS) },
      },
      orderBy: { deployUpdatedAt: 'asc' },
      take: MAINTENANCE_BATCH,
      select: { id: true, deployDetail: true },
    });
    let failed = 0;
    for (const row of rows) {
      const baseDetail = parseReviewDetail(row.deployDetail);
      const settled = await settleFailedReviewBuild({
        publishRequestId: row.id,
        baseDetail,
        source: { kind: 'stalled' },
        guard: {
          expectedState: 'preview-building',
          ...(baseDetail.sha ? { expectedSha: baseDetail.sha } : {}),
        },
        now,
      });
      if (settled.marked > 0) failed++;
    }
    return failed;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[failStalledReviewBuilds] failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return 0;
  }
}

/**
 * Due automatic retries (`preview-retrying` past `retryAt`) go back on the build queue, keeping
 * their attempt number; the queue drain starts them under the platform-wide build cap. A retry
 * charges nothing to the author's daily allowance: the failure was not theirs. Never throws.
 */
export async function queueDueReviewRetries(now: Date = new Date()): Promise<number> {
  try {
    const [{ dbRead, dbWrite }, { parseReviewDetail }] = await Promise.all([
      import('~/server/db/client'),
      import('./publish-request.service'),
    ]);
    const rows = await dbRead.appBlockPublishRequest.findMany({
      where: { status: 'pending', deployState: 'preview-retrying' },
      orderBy: { deployUpdatedAt: 'asc' },
      take: MAINTENANCE_BATCH,
      select: { id: true, deployDetail: true, deployUpdatedAt: true },
    });
    let queued = 0;
    for (const row of rows) {
      const detail = parseReviewDetail(row.deployDetail);
      const due = detail.retryAt ? Date.parse(detail.retryAt) : NaN;
      if (Number.isFinite(due) && due > now.getTime()) continue;
      const { count } = await dbWrite.appBlockPublishRequest.updateMany({
        // The row as read: a moderator's rebuild or teardown meanwhile wins.
        where: {
          id: row.id,
          status: 'pending',
          deployState: 'preview-retrying',
          deployUpdatedAt: row.deployUpdatedAt,
        },
        data: {
          deployState: 'preview-queued',
          deployDetail: JSON.stringify({
            actor: 'system',
            queuedAt: now.toISOString(),
            attempt: detail.attempt,
            // The failure that caused the retry stays readable while it waits.
            ...(detail.buildFailure ? { buildFailure: detail.buildFailure } : {}),
          }),
          deployUpdatedAt: now,
        },
      });
      queued += count;
    }
    return queued;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[queueDueReviewRetries] failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return 0;
  }
}
