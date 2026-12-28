import { createHmac, timingSafeEqual } from 'crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { Readable } from 'node:stream';
import { withAxiom } from '@civitai/next-axiom';
import { env } from '~/env/server';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import {
  isAppBlocksArtifactDigestEnabled,
  isAppBlocksPipelineEnabled,
  isAppBlocksReviewSharedServerEnabled,
} from '~/server/services/app-blocks-flag';
import { recordReviewedArtifactDigest } from '~/server/services/blocks/artifact-digest.service';
import { appendBuildDigest, parseArtifactDigest } from '~/shared/utils/app-artifact-digest';
import {
  triggerApplyReview,
  triggerReviewUnpublish,
  waitForApplyJob,
  waitForReviewHostReachable,
} from '~/server/services/blocks/apps-pipeline.service';
import {
  isSupersededRun,
  recordBuildAttempt,
} from '~/server/services/blocks/build-attempts.service';
import { deriveFailureClass, parseBuildSignals } from '~/server/services/blocks/build-signals';
import { checkCallbackTimestamp } from '~/server/services/blocks/callback-timestamp';
import { redactBuildFailureExcerpt } from '~/server/services/blocks/build-failure-reason';
import { settleFailedReviewBuild } from '~/server/services/blocks/review-autodeploy.service';
import {
  markReviewPreviewState,
  parseReviewDetail,
  releaseSettledBuildSlot,
} from '~/server/services/blocks/publish-request.service';
import { recordAppBlockBuildOutcome } from '~/server/prom/app-block-build.metrics';
import {
  bootCheckFailureExcerpt,
  internalHosts,
  evaluateReviewBootCheck,
  syncBootCheckHold,
} from '~/server/services/blocks/review-boot-check.service';
import {
  BUILD_STEP_LABELS,
  isBuildPipelineStep,
} from '~/shared/constants/app-block-build.constants';

/**
 * POST /api/internal/blocks/review-build-callback  (MOD REVIEW SANDBOX, #2831)
 *
 * The review Tekton PipelineRun's finally task → civitai-web, once the REVIEW
 * build has succeeded (image pushed, or preview published directly) or failed. Mirrors the
 * production build-callback exactly:
 *   1. Verify HMAC signature (BLOCK_BUILD_CALLBACK_SECRET, with the optional
 *      _NEXT rotation secret).
 *   2. Honour the pipeline kill-switch flag (503 when dark).
 *   3. Bind the accepted imageRef to the REVIEW image (app-block-review-<slug>:<sha>).
 *   4. On success → create the review apply Job, advance the pending request's
 *      preview state to deploying then live (after the Job succeeds). A body with
 *      `directPublish: true` (the build already published the preview to the shared
 *      static server) skips the apply Job and goes straight to the reachability probe.
 *   5. On failure → flip the preview state to failed, unless a newer run for the
 *      same sha has superseded the sender (stale-run guard). A failed direct publish also
 *      unpublishes its sha (it may have published before failing).
 *
 * An additive parallel lane for review previews only.
 */

// HMAC needs the exact bytes Tekton hashed — read the raw stream ourselves.
export const config = {
  api: { bodyParser: false },
};

const MAX_BODY_BYTES = 8 * 1024;

/** The recorded reason on a passed review build in a build-only environment (PR previews). */
export const REVIEW_BUILD_ONLY_PASSED =
  'review build passed; this environment builds review previews but does not serve them';

async function readRawBody(req: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('payload too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

type CallbackBody = {
  mode?: string;
  slug?: string;
  sha?: string;
  publishRequestId?: string;
  imageRef?: string;
  status?: string;
  ts?: unknown;
  // `true` only from a review build that published the preview itself (no image, no apply Job).
  directPublish?: unknown;
  // OPTIONAL build-log excerpt of a FAILED build (the same field, and the same extractor, as the
  // production build-callback). App-produced text: only read when it is a string, and always
  // re-sanitized and redacted here (`redactBuildFailureExcerpt`) before it is stored or shown.
  failureReason?: unknown;
  // OPTIONAL structured signals, read and validated by `parseBuildSignals` (same contract
  // as the production build-callback; an invalid one is dropped, never fatal).
  // OPTIONAL `sha256:<64 hex>` digest of the built output (`~/shared/utils/app-artifact-digest`),
  // sent only on a successful build that computed one. Absent or malformed reads as "no digest";
  // it never fails the callback.
  artifactDigest?: unknown;
};

function safeEqualHex(a: string, b: string): boolean {
  const A = Buffer.from(a, 'hex');
  const B = Buffer.from(b, 'hex');
  if (A.length === 0 || A.length !== B.length) return false;
  return timingSafeEqual(A, B);
}

/** Dual-secret HMAC verify (current + optional _NEXT), no short-circuit so
 *  timing can't leak which secret matched. Identical contract to the production
 *  build-callback's verifySignature. */
export function verifySignature(rawBody: Buffer, header: unknown): boolean {
  if (typeof header !== 'string' || header.length === 0) return false;
  const provided = header.replace(/^sha256=/, '');
  const secrets = [env.BLOCK_BUILD_CALLBACK_SECRET, env.BLOCK_BUILD_CALLBACK_SECRET_NEXT].filter(
    (s): s is string => typeof s === 'string' && s.length > 0
  );
  if (secrets.length === 0) return false;
  let matched = false;
  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    if (safeEqualHex(provided, expected)) matched = true;
  }
  return matched;
}

const SLUG_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const PUBREQ_RE = /^pubreq_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The review image the review pipeline pushes for a (slug, sha). DISTINCT from
 *  the production `app-block-<slug>` image so a review build can never deploy a
 *  production image, and vice versa. */
export function expectedReviewImageRef(slug: string, sha: string): string {
  return `ghcr.io/civitai/app-block-review-${slug}:${sha}`;
}

// Replay guard parity with the production build-callback (#2831). A captured
// signature-valid review callback could be replayed to re-run the review apply
// Job (which deletes + restarts the in-flight review Deployment). Dedup the
// review apply path on (publishRequestId, sha) with the redis client's atomic
// `setNxKeepTtlWithEx` primitive (a single Lua SET NX + EXPIRE returning a typed
// boolean — true = newly set). Keyed on publishRequestId (not appBlockId — a
// PENDING request has no appBlockId yet) + the review sha. Complementary to the
// required HMAC-bound `ts` freshness check: the `ts` window bounds replay
// without Redis; this dedups concurrent/duplicate authentic callbacks for the
// same review.
//
// TTL must outlast the whole first attempt: the mark is set before
// triggerApplyReview (two k8s calls, ~60s of 30s-timeouts) and waitForApplyJob
// runs a 6m budget — worst case ~7m. 10m so the key can't expire mid-apply.
// Legitimate same-sha retries are NOT suppressed: the apply-trigger catch frees
// the slot on a Job-creation failure, and the watcher frees it on a definitive
// apply failure; the TTL is only the backstop for the can't-clear cases
// (apply 'timeout' where the Job may still run, or a watcher-crash/pod-restart).
const REVIEW_APPLY_DEDUP_TTL_SECONDS = 10 * 60;
function reviewApplyDedupKey(publishRequestId: string, sha: string): string {
  // Reuse the block rate-limit key family (same convention as the production
  // build-callback's apply dedup key).
  return `${REDIS_KEYS.BLOCKS.TOKEN_RATE_LIMIT}:review-apply:${publishRequestId}:${sha}`;
}
async function markReviewApplyTriggered(publishRequestId: string, sha: string): Promise<boolean> {
  try {
    // true = newly set (first time → apply); false = key already present (replay).
    return await redis.setNxKeepTtlWithEx(
      reviewApplyDedupKey(publishRequestId, sha) as never,
      '1',
      REVIEW_APPLY_DEDUP_TTL_SECONDS
    );
  } catch {
    // Fail OPEN (mirrors the production build-callback): a Redis incident must
    // not block a real review preview. The HMAC secret + imageRef↔slug/sha
    // binding + the `ts` window already bound the blast radius.
    return true;
  }
}
async function clearReviewApplyMark(publishRequestId: string, sha: string): Promise<void> {
  // Free the dedup slot after a definitive apply failure so a same-sha retry
  // isn't suppressed within the TTL window. Best-effort; the TTL is the backstop.
  try {
    await redis.del(reviewApplyDedupKey(publishRequestId, sha) as never);
  } catch {
    // swallow — the TTL will release the slot regardless.
  }
}

export default withAxiom(async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(req);
  } catch {
    res.status(413).json({ error: 'Payload too large' });
    return;
  }

  if (!verifySignature(rawBody, req.headers['x-appblocks-signature'])) {
    res.status(401).json({ error: 'Bad signature' });
    return;
  }

  // Pipeline kill-switch — same global flag the production build-callback uses.
  if (!(await isAppBlocksPipelineEnabled())) {
    res.status(503).json({ error: 'Apps are not enabled' });
    return;
  }

  let body: CallbackBody;
  try {
    body = JSON.parse(rawBody.toString('utf8')) as CallbackBody;
  } catch {
    res.status(400).json({ error: 'Invalid JSON' });
    return;
  }

  if (body.mode !== 'review') {
    res.status(400).json({ error: 'mode must be "review"' });
    return;
  }
  if (!body.slug || !SLUG_RE.test(body.slug)) {
    res.status(400).json({ error: 'Invalid slug' });
    return;
  }
  if (!body.sha || !SHA_RE.test(body.sha)) {
    res.status(400).json({ error: 'Invalid sha' });
    return;
  }
  if (!body.publishRequestId || !PUBREQ_RE.test(body.publishRequestId)) {
    res.status(400).json({ error: 'Invalid publishRequestId' });
    return;
  }
  // Bind the accepted imageRef to the REVIEW image for THIS slug + sha.
  if (!body.imageRef || body.imageRef !== expectedReviewImageRef(body.slug, body.sha)) {
    res.status(400).json({ error: 'imageRef does not match review slug/sha' });
    return;
  }

  const tsCheck = checkCallbackTimestamp(body.ts);
  if (!tsCheck.ok) {
    res.status(401).json({ error: 'Stale or invalid timestamp' });
    return;
  }

  // Preserve the sha/host/url detail already on the row (previewRequest stamped
  // it) so the failure/deploy updates don't drop the URL the UI shows. Read it
  // best-effort; on any error fall back to a minimal detail.
  let baseDetail = { sha: body.sha } as ReturnType<typeof parseReviewDetail>;
  // If the preview is no longer active by the time the build finishes, do NOT
  // resurrect it. A mod can TEAR DOWN a preview mid-build (teardownPreview clears
  // deployState→null but leaves status='pending'), or the request may have been
  // approved/rejected. Without this guard the success callback would re-write
  // preview-live AND re-create the review Deployment/Service/IngressRoute in k8s
  // (silently refilling a cap slot with a detail-less zombie). Abort only on a
  // POSITIVE read; an unreadable row falls through to existing behavior (the
  // markReviewPreviewState requireActivePreview guard below is the backstop).
  let previewNoLongerActive = false;
  try {
    const { dbRead } = await import('~/server/db/client');
    const row = await dbRead.appBlockPublishRequest.findUnique({
      where: { id: body.publishRequestId },
      select: { deployDetail: true, status: true, deployState: true },
    });
    baseDetail = { ...parseReviewDetail(row?.deployDetail), sha: body.sha };
    if (row && !(row.status === 'pending' && (row.deployState ?? '').startsWith('preview-'))) {
      previewNoLongerActive = true;
    }
  } catch {
    /* fall back to the minimal detail */
  }

  // The build published the preview itself (see CallbackBody.directPublish): on success there is
  // no apply Job to run, and the preview is ALREADY on the shared server.
  const directPublish = body.directPublish === true;
  const reportedSucceeded = (body.status ?? '').toLowerCase() === 'succeeded';

  const { signals, dropped } = parseBuildSignals(body as Record<string, unknown>);
  if (dropped.length > 0) {
    // eslint-disable-next-line no-console
    console.warn(
      `[review-build-callback] dropped invalid optional field(s) ${dropped.join(', ')} for ${
        body.publishRequestId
      }`
    );
  }

  if (previewNoLongerActive) {
    // A direct publish put this preview on the shared server after its row stopped being an
    // active preview (a FAILED one may have published before failing), and that teardown's
    // unpublish may have run before it landed: unpublish it for this sha. Best-effort and
    // idempotent. A failure from a superseded run does not (a newer run of the same sha may have
    // published). Fire-and-forget like the other watchers here: the unpublish creates a k8s Job
    // (calls with long timeouts) and must not hold the build callback's short request window.
    if (
      directPublish &&
      (reportedSucceeded ||
        !(await isSupersededRun({
          mode: 'review',
          slug: body.slug,
          sha: body.sha,
          runId: signals.runId,
        })))
    ) {
      void triggerReviewUnpublish({
        slug: body.slug,
        sha: body.sha,
        publishRequestId: body.publishRequestId,
      }).catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(
          `[review-build-callback] orphaned direct-publish unpublish failed for ${
            body.publishRequestId
          }: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }
    // This build is over, so the build slot its (torn-down, superseded or decided) row still
    // holds is released now, and the queue moves on.
    await releaseSettledBuildSlot(body.publishRequestId, { sha: body.sha });
    reviewBuildSettled(body.publishRequestId, false);
    res.status(200).json({
      ok: true,
      applied: false,
      reason: 'preview no longer active (torn down or decided)',
    });
    return;
  }

  if (!reportedSucceeded) {
    const failureClass = signals.failedStep
      ? deriveFailureClass(signals.failedStep, signals.failedReason)
      : null;
    const attempt = {
      mode: 'review' as const,
      status: 'failed' as const,
      publishRequestId: body.publishRequestId,
      slug: body.slug,
      sha: body.sha,
      runId: signals.runId,
      failedStep: signals.failedStep,
      failedReason: signals.failedReason,
      failureClass,
    };
    // Stale-run guard, as in the production callback: a "Rebuild preview" of the same sha
    // starts a new run, and a late failure from the old one must not flip it to failed.
    if (
      await isSupersededRun({
        mode: 'review',
        slug: body.slug,
        sha: body.sha,
        runId: signals.runId,
      })
    ) {
      // eslint-disable-next-line no-console
      console.warn(
        `[review-build-callback] ignoring a failure from a superseded run for ${body.publishRequestId}`
      );
      res.status(200).json({ ok: true, applied: false, reason: 'superseded run' });
      return;
    }
    // THE BUILD GATE: classify the failure (app / platform / unknown) and put the request where
    // that leaves it — the app's fault goes to the author, anything else is retried or shown to
    // moderators (review-autodeploy.service). Never the author's fault without evidence.
    const settled = await settleFailedReviewBuild({
      publishRequestId: body.publishRequestId,
      baseDetail: {
        ...baseDetail,
        // A failure is never a build-only pass, whatever an earlier run of this sha recorded.
        buildOnly: undefined,
        // A direct build may have published its meta to the shared server before it failed:
        // record that, so a different-sha rebuild and a teardown unpublish it the shared way.
        ...(directPublish ? { sharedServer: true } : {}),
        // Kept for older readers: the step and the pipeline-derived class, as before.
        error: reviewBuildFailureError(body.status, signals.failedStep, failureClass),
      },
      source: {
        kind: 'callback',
        failedStep: signals.failedStep,
        failedReason: signals.failedReason,
        excerpt: redactBuildFailureExcerpt(body.failureReason, { hosts: internalHosts() }),
      },
      guard: { requireActivePreview: true },
    });
    // The build publishes files + meta BEFORE this callback, so a failed direct build may have
    // left its preview on the shared server: unpublish this sha. Only past the stale-run guard
    // above (a newer run of the same sha may have published the preview being reviewed), and
    // fire-and-forget like the orphan branch: best-effort, idempotent, logged on error.
    if (directPublish) {
      void triggerReviewUnpublish({
        slug: body.slug,
        sha: body.sha,
        publishRequestId: body.publishRequestId,
      }).catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(
          `[review-build-callback] failed direct-publish unpublish failed for ${
            body.publishRequestId
          }: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }
    await recordBuildAttempt(attempt);
    // Counted only once the failure is APPLIED: a superseded run's late report is history,
    // not a build outcome, and must not move a failure-rate alert.
    recordAppBlockBuildOutcome({
      mode: 'review',
      outcome: 'failed',
      failedStep: signals.failedStep ?? 'unreported',
      failureClass: failureClass ?? 'unknown',
    });
    // The agent review waits for a request moderators will see: not for the app's own failure,
    // and not while an automatic retry is coming.
    reviewBuildSettled(body.publishRequestId, false, {
      startAgentReview: settled.state === 'preview-failed',
    });
    res.status(200).json({
      ok: true,
      applied: false,
      reason: 'review build failed',
      outcome: settled.state,
    });
    return;
  }

  // Replay guard (#2831, parity with the production build-callback): only run the
  // review apply path once per (publishRequestId, sha) per window. A replayed
  // success callback short-circuits here before re-triggering the review apply Job
  // (which would delete + restart the in-flight review Deployment).
  if (!(await markReviewApplyTriggered(body.publishRequestId, body.sha))) {
    res
      .status(200)
      .json({ ok: true, applied: false, reason: 'duplicate callback (replay-guarded)' });
    return;
  }

  // BUILD-ONLY environment (APPS_REVIEW_BUILD_ONLY, PR previews): the build passed and is recorded;
  // nothing is deployed. No apply Job (it would land in the production apps namespace) and no
  // `preview-deploying`, which would hold a build slot until it went stale. The row ends
  // `preview-failed` with `buildOnly: true`, so nothing reads it as a live preview.
  if (env.APPS_REVIEW_BUILD_ONLY) {
    const markedBuildOnly = await markReviewPreviewState(
      body.publishRequestId,
      'preview-failed',
      // sharedServer: false — nothing was published, so a teardown must not unpublish.
      {
        ...baseDetail,
        ...passedBuild(baseDetail, body.sha),
        sharedServer: false,
        buildOnly: true,
        error: REVIEW_BUILD_ONLY_PASSED,
      },
      { requireActivePreview: true }
    );
    // A passed build: reviewable from now on (the build gate), so moderators are alerted, once.
    if (!baseDetail.verifiedSha && markedBuildOnly > 0) notifyReviewable(body.publishRequestId);
    // The replay mark guards an apply Job, and there is none here: free it, or a same-sha
    // rebuild within its TTL would have its own success swallowed as a duplicate and keep its
    // slot until stale.
    await clearReviewApplyMark(body.publishRequestId, body.sha);
    await recordBuildAttempt({
      mode: 'review',
      status: 'succeeded',
      publishRequestId: body.publishRequestId,
      slug: body.slug,
      sha: body.sha,
      runId: signals.runId,
      failedStep: signals.failedStep,
    });
    recordAppBlockBuildOutcome({
      mode: 'review',
      outcome: 'succeeded',
      failedStep: 'none',
      failureClass: 'none',
    });
    reviewBuildSettled(body.publishRequestId, false);
    res.status(200).json({ ok: true, applied: false, buildOnly: true });
    return;
  }

  // Read once per build, so the apply Job and the reachability probe agree on the serving path.
  // Recorded on the detail from here on, so a later teardown unpublishes the way it was served.
  // A direct publish is on the shared server whatever the flag says now.
  const sharedServer = directPublish
    ? true
    : await isAppBlocksReviewSharedServerEnabled().catch(() => false);
  // THE BUILD GATE: the build passed, so this request is verified from here on, whatever happens
  // to its preview (the watchers below spread this detail, so a failed deploy keeps it).
  const firstPass = !baseDetail.verifiedSha;
  baseDetail = {
    ...baseDetail,
    sharedServer,
    ...passedBuild(baseDetail, body.sha),
    ...(await recordPassedBuildDigest(body, baseDetail)),
  };

  const markedDeploying = await markReviewPreviewState(
    body.publishRequestId,
    'preview-deploying',
    baseDetail,
    { requireActivePreview: true }
  );
  // Reviewable from now on: the moderator alert that used to fire at submit fires here, once.
  if (firstPass && markedDeploying > 0) notifyReviewable(body.publishRequestId);
  await recordBuildAttempt({
    mode: 'review',
    status: 'succeeded',
    publishRequestId: body.publishRequestId,
    slug: body.slug,
    sha: body.sha,
    runId: signals.runId,
    failedStep: signals.failedStep,
  });
  recordAppBlockBuildOutcome({
    mode: 'review',
    outcome: 'succeeded',
    failedStep: 'none',
    failureClass: 'none',
  });

  if (directPublish) {
    // Nothing to apply: respond to Tekton, then probe + mark live/failed in the background.
    res.status(200).json({ ok: true, applied: true, directPublish: true });
    void watchDirectPublishedReview({
      publishRequestId: body.publishRequestId,
      slug: body.slug,
      sha: body.sha,
      baseDetail,
    });
    return;
  }

  let applyJob: { name: string };
  try {
    applyJob = await triggerApplyReview({
      slug: body.slug,
      sha: body.sha,
      publishRequestId: body.publishRequestId,
      imageRef: body.imageRef,
      sharedServer,
    });
  } catch (e) {
    // Job creation failed — no watcher will run to free the dedup mark, so free
    // it here or a transient k8s hiccup would wedge same-sha retries for the full
    // TTL (symmetrical with the watcher's clear-on-failed below).
    await clearReviewApplyMark(body.publishRequestId, body.sha);
    recordReviewApplyFailure();
    await markReviewPreviewState(
      body.publishRequestId,
      'preview-failed',
      { ...baseDetail, error: `review apply trigger failed: ${String(e).slice(0, 80)}` },
      { requireActivePreview: true }
    );
    reviewBuildSettled(body.publishRequestId, false);
    res.status(500).json({ error: 'Review apply trigger failed', detail: String(e).slice(0, 240) });
    return;
  }

  // Respond 200 to Tekton immediately; watch the apply Job async + flip the
  // preview state to live/failed in the background (same shape as the production
  // build-callback's fire-and-forget watcher).
  res.status(200).json({ ok: true, applied: true, jobName: applyJob.name });

  void watchReviewApplyJob({
    publishRequestId: body.publishRequestId,
    slug: body.slug,
    sha: body.sha,
    jobName: applyJob.name,
    baseDetail,
    sharedServer,
  });
});

type ReviewWatchArgs = {
  publishRequestId: string;
  /** The app, for unpublishing a preview nobody is looking at any more (see below). */
  slug?: string;
  sha: string;
  baseDetail: ReturnType<typeof parseReviewDetail>;
  /** What to do once the build stops holding a slot. Injectable for the watcher's tests. */
  onSettled?: (
    publishRequestId: string,
    live: boolean,
    opts?: { startAgentReview?: boolean }
  ) => void;
  /** The preview was published to the shared static server (probe it there). */
  sharedServer?: boolean;
  /** The build published the preview itself: no apply Job (or its smoke test) ran. */
  directPublish?: boolean;
};

/** The helpers every watcher write shares; see watchReviewApplyJob for why each exists. */
function reviewWatchContext(args: ReviewWatchArgs) {
  // A row torn down, withdrawn, superseded or decided while this apply ran still holds its build
  // slot (its build callback already ran, so nothing else would release it before the stale
  // window): release it before the queue moves on. A no-op for the active preview just marked.
  const onSettled = args.onSettled ?? reviewBuildSettled;
  const settled = async (id: string, live: boolean, opts?: { startAgentReview?: boolean }) => {
    try {
      await releaseSettledBuildSlot(id, {
        sha: args.sha,
        buildStartedAt: args.baseDetail.buildStartedAt,
      });
    } catch {
      /* never throws; the stale window is the backstop */
    }
    if (opts) onSettled(id, live, opts);
    else onSettled(id, live);
  };
  // Every write below is a WATCHER advancing write — it must only ever touch the
  // preview THIS watcher owns. The reachability wait can keep this watcher alive
  // for a few minutes, so a mod could tear down this preview and re-preview a new
  // build (different sha) within that window. Sha-scope all of them so a
  // superseded watcher's late write can't clobber the newer preview (see
  // markReviewPreviewState's expectedSha guard).
  const guard = { requireActivePreview: true as const, expectedSha: args.sha };
  // The apply Job published this sha to the shared server, but its row is no longer this active
  // preview (torn down, withdrawn, superseded or decided while it ran). That teardown's unpublish
  // may have run BEFORE this publish landed, and the row no longer carries the sha to retry it: so
  // unpublish it now, for the sha this watcher knows. Idempotent.
  const unpublishOrphan = async () => {
    if (args.sharedServer !== true) return;
    if (!args.slug) {
      // eslint-disable-next-line no-console
      console.warn(
        `[review-build-callback] no slug to unpublish the orphaned preview of ${args.publishRequestId}`
      );
      return;
    }
    try {
      await triggerReviewUnpublish({
        slug: args.slug,
        sha: args.sha,
        publishRequestId: args.publishRequestId,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[review-build-callback] orphaned preview unpublish failed for ${args.publishRequestId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  };
  return { settled, guard, unpublishOrphan };
}

/**
 * The preview is published (the apply Job succeeded, or the build published it directly): mark it
 * live once its host answers, else failed. Shared by both watchers below.
 */
async function settlePublishedReview(
  args: ReviewWatchArgs,
  ctx: ReturnType<typeof reviewWatchContext>
): Promise<void> {
  const { settled, guard, unpublishOrphan } = ctx;
  // The preview is published (apply lane: the Job succeeded) — but the
  // preview's PUBLIC host DNS record is created lazily and can lag the deploy
  // by up to ~a minute before it resolves publicly. Marking the preview "live" the instant the Job
  // finishes races that propagation, so the mod clicks through and hits
  // ERR_NAME_NOT_RESOLVED. Gate "live" on a real reachability probe: stay on
  // "deploying…" until the host actually answers, so the link is never dead.
  const host = args.baseDetail.host;
  const reachable = host
    ? await waitForReviewHostReachable(host, { sharedServer: args.sharedServer === true })
    : true;
  const boot = reachable
    ? await evaluateReviewBootCheck({
        publishRequestId: args.publishRequestId,
        slug: args.slug,
        host,
        url: args.baseDetail.url,
        sha: args.sha,
      })
    : null;
  // Only the build whose guarded write matched (it owns the active preview) may clear the hold.
  const syncHold = async (marked: number) => {
    if (boot && marked > 0)
      await syncBootCheckHold(args.publishRequestId, boot, { expectedSha: args.sha });
  };
  if (reachable && boot && !boot.live) {
    // An ENFORCED boot check found the app never sends BLOCK_READY: the APP's own failure under
    // the build gate, so the author is shown the browser error and moderators never see the
    // request in their queue (`preview-build-failed`, through the one classifier). Not an apply
    // failure (the deploy worked) and not counted as one; the replay mark is freed so a same-sha
    // rebuild is not swallowed as a duplicate.
    await clearReviewApplyMark(args.publishRequestId, args.sha);
    // The build's pass is dropped: a build whose app never loads is not a passed build, so the
    // gate must not read this request as verified (it reads `verifiedSha` before the state).
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- dropped on purpose (see above)
    const { verifiedSha, verifiedAt, ...unverified } = args.baseDetail;
    const failed = await settleFailedReviewBuild({
      publishRequestId: args.publishRequestId,
      baseDetail: { ...unverified, bootCheck: boot.bootCheck },
      source: {
        kind: 'boot-check',
        excerpt: bootCheckFailureExcerpt(boot.bootCheck, { hosts: internalHosts() }),
      },
      guard,
    });
    // No hold is placed: the gate refuses Approve (`syncBootCheckHold`).
    if (failed.marked === 0) await unpublishOrphan();
    // Like any app build failure: no agent review is spent on a request moderators will not see.
    await settled(args.publishRequestId, false, { startAgentReview: false });
  } else if (reachable) {
    const marked = await markReviewPreviewState(
      args.publishRequestId,
      'preview-live',
      boot ? { ...args.baseDetail, bootCheck: boot.bootCheck } : args.baseDetail,
      guard
    );
    await syncHold(marked);
    // Live only if THIS preview was still the active one: a torn-down or superseded preview
    // (the guard matched no row) must not start an agent review, and is unpublished.
    if (marked === 0) await unpublishOrphan();
    await settled(args.publishRequestId, marked > 0);
  } else {
    // The host never answered within the budget. Do NOT mark it live — that's the whole point.
    // Free the replay-dedup slot (mirror the failed branch below) so a same-sha rebuild isn't
    // suppressed within the TTL window.
    await clearReviewApplyMark(args.publishRequestId, args.sha);
    // A direct publish ran no apply Job, so this is not an apply failure and is not counted as
    // one (its build was already counted as succeeded). On the apply lane it is.
    if (!args.directPublish) recordReviewApplyFailure();
    const marked = await markReviewPreviewState(
      args.publishRequestId,
      'preview-failed',
      {
        ...args.baseDetail,
        // Apply lane: its existing text (the Job's own smoke test already passed).
        // Direct lane: no Job and no smoke test ran, and the shared route needs no new DNS record,
        // so a page that never answers points at the build itself.
        error: args.directPublish
          ? 'Preview published, but it never answered through the review gate (its page at / must return 200). The build may be broken: check it, then rebuild.'
          : 'Preview deployed but its host did not become reachable in time (DNS propagation). Rebuild to retry.',
      },
      guard
    );
    // Published for a row that is no longer this preview: unpublish it.
    if (marked === 0) await unpublishOrphan();
    await settled(args.publishRequestId, false);
  }
}

// Exported for the watcher unit tests (the handler returns 200 to Tekton before
// this runs fire-and-forget, so it can't be observed through the HTTP response).
export async function watchReviewApplyJob(
  args: ReviewWatchArgs & {
    jobName: string;
  }
): Promise<void> {
  const ctx = reviewWatchContext(args);
  try {
    const outcome = await waitForApplyJob(args.jobName);
    if (outcome === 'succeeded') {
      await settlePublishedReview(args, ctx);
    } else {
      // On a DEFINITIVE failure free the replay-dedup slot so a same-sha retry
      // isn't suppressed within the TTL window; on a 'timeout' leave it (the Job
      // may still be running — let the TTL release it rather than race a
      // re-trigger against an in-flight apply). Mirrors the production callback.
      if (outcome === 'failed') {
        await clearReviewApplyMark(args.publishRequestId, args.sha);
      }
      recordReviewApplyFailure();
      await markReviewPreviewState(
        args.publishRequestId,
        'preview-failed',
        {
          ...args.baseDetail,
          error: outcome === 'timeout' ? 'review deploy timed out' : 'review deploy failed',
        },
        ctx.guard
      );
      await ctx.settled(args.publishRequestId, false);
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `[review-build-callback] watch crashed for ${args.jobName}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * A DIRECT publish (`directPublish: true`): the build already published the preview to the shared
 * static server, so there is no apply Job to wait for, and no apply-Job smoke test runs. Probe the
 * shared route (a 200 for its page at /) and mark it live/failed as after a successful apply Job,
 * with its own failure text and no apply-failure count. Exported for the watcher unit tests.
 */
export async function watchDirectPublishedReview(
  args: Omit<ReviewWatchArgs, 'sharedServer' | 'directPublish'>
): Promise<void> {
  const shared: ReviewWatchArgs = { ...args, sharedServer: true, directPublish: true };
  try {
    await settlePublishedReview(shared, reviewWatchContext(shared));
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `[review-build-callback] direct-publish watch crashed for ${args.publishRequestId}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * The moderator-visible `error` for a failed review build.
 *
 * With a reported step it names the step and the derived class: structured values, never
 * build-log bytes. Without one it is byte-identical to the text before the step signal
 * existed, so an older pipeline changes nothing.
 */
export function reviewBuildFailureError(
  status: string | undefined,
  failedStep: string | undefined,
  failureClass: string | null
): string {
  if (isBuildPipelineStep(failedStep) && failureClass) {
    return `review build failed at ${BUILD_STEP_LABELS[failedStep]} (${failureClass})`;
  }
  return `review build ${String(status ?? 'failed').slice(0, 60)}`;
}

/**
 * A review build stopped holding a build slot: start the next queued one and, when it went live,
 * possibly the agent review (review-autodeploy.service). Fire-and-forget, never rejects.
 */
function reviewBuildSettled(
  publishRequestId: string,
  live: boolean,
  opts: { startAgentReview?: boolean } = {}
): void {
  void import('~/server/services/blocks/review-autodeploy.service')
    .then((m) => m.onReviewBuildSettled({ publishRequestId, live, ...opts }))
    .catch(() => undefined);
}

/**
 * The build gate's record of a passed review build: the commit it built, and when. An earlier pass
 * of this request is kept as it was (its first pass is the one recorded).
 */
export function passedBuild(
  baseDetail: { verifiedSha?: string; verifiedAt?: string },
  sha: string
): { verifiedSha: string; verifiedAt: string } {
  if (baseDetail.verifiedSha && baseDetail.verifiedAt) {
    return { verifiedSha: baseDetail.verifiedSha, verifiedAt: baseDetail.verifiedAt };
  }
  return { verifiedSha: sha, verifiedAt: new Date().toISOString() };
}

/**
 * ARTIFACT DIGEST, record only (flag `app-blocks-artifact-digest`): a passed build that reported
 * the digest of its output becomes the request's reviewed digest, and is appended to the detail's
 * bounded history, which flags two builds of the same commit that produced different output (a
 * warning; nothing is blocked). Returns the detail fields to merge: none when the flag is off or
 * the build sent no valid digest, so the detail is then exactly what it was before. Never throws.
 */
export async function recordPassedBuildDigest(
  body: { publishRequestId?: string; slug?: string; sha?: string; artifactDigest?: unknown },
  baseDetail: { buildDigests?: unknown; nondeterministicBuild?: unknown }
): Promise<ReturnType<typeof appendBuildDigest> | Record<string, never>> {
  const digest = parseArtifactDigest(body.artifactDigest);
  if (!digest || !body.publishRequestId || !body.slug || !body.sha) return {};
  try {
    if (!(await isAppBlocksArtifactDigestEnabled())) return {};
    const { dbWrite } = await import('~/server/db/client');
    const previous = await recordReviewedArtifactDigest(dbWrite, {
      publishRequestId: body.publishRequestId,
      // Bound to the callback's own app: a request of another slug records nothing.
      slug: body.slug,
      sha: body.sha,
      digest,
    });
    return appendBuildDigest(
      baseDetail,
      { sha: body.sha, digest, at: new Date().toISOString() },
      previous === 'not-recorded' ? null : previous
    );
  } catch {
    return {};
  }
}

/** The request just became reviewable: alert moderators (review-autodeploy.service). */
function notifyReviewable(publishRequestId: string): void {
  void import('~/server/services/blocks/review-autodeploy.service')
    .then((m) => m.notifyModsOfReviewableRequest(publishRequestId, 'build-passed'))
    .catch(() => undefined);
}

/** The review image built but its deploy did not go live: a platform-class failure. */
function recordReviewApplyFailure(): void {
  recordAppBlockBuildOutcome({
    mode: 'review',
    outcome: 'failed',
    failedStep: 'apply',
    failureClass: deriveFailureClass('apply'),
  });
}
