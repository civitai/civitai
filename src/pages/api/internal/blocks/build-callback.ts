import { createHmac, timingSafeEqual } from 'crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { Readable } from 'node:stream';
import { withAxiom } from '@civitai/next-axiom';
import { env } from '~/env/server';
import { dbWrite } from '~/server/db/client';
import { bustAppListingCatalogCache } from '~/server/services/blocks/app-listing.service';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import {
  isAppBlocksArtifactDigestEnabled,
  isAppBlocksPerAppObjectsEnabled,
  isAppBlocksPipelineEnabled,
} from '~/server/services/app-blocks-flag';
import { setCommitStatus } from '~/server/services/blocks/forgejo.service';
import { triggerApply, waitForApplyJob } from '~/server/services/blocks/apps-pipeline.service';
import { liveAppImageRef } from '~/server/services/blocks/app-block-image';
import { autogenerateScreenshotIfMissing } from '~/server/services/blocks/autogenerate-screenshot.service';
import {
  isSupersededRun,
  recordBuildAttempt,
} from '~/server/services/blocks/build-attempts.service';
import { buildFailureDeployDetail } from '~/server/services/blocks/build-failure-reason';
import { checkCallbackTimestamp } from '~/server/services/blocks/callback-timestamp';
import { deriveFailureClass, parseBuildSignals } from '~/server/services/blocks/build-signals';
import { markRequestDeployState } from '~/server/services/blocks/publish-request.service';
import { recordAppBlockBuildOutcome } from '~/server/prom/app-block-build.metrics';
import { recordArtifactDigestComparison } from '~/server/prom/app-block-artifact-digest.metrics';
import {
  recordCurrentArtifactDigest,
  recordShippedArtifactDigest,
} from '~/server/services/blocks/artifact-digest.service';
import {
  compareArtifactDigests,
  parseArtifactDigest,
  type ArtifactDigestComparison,
} from '~/shared/utils/app-artifact-digest';
import { DEPLOY_FAILURE_DETAIL } from '~/shared/constants/app-block-deploy.constants';

/**
 * POST /api/internal/blocks/build-callback
 *
 * Tekton PipelineRun finally task → civitai-web. Notified once the build
 * has either succeeded (image pushed to ghcr.io) or failed. We:
 *   1. Verify HMAC signature (BLOCK_BUILD_CALLBACK_SECRET).
 *   2. On success → create the apply Job in civitai-apps ns, which smoke-tests
 *      the image and publishes it to the shared static server (and, only while
 *      the `app-blocks-per-app-objects` rollback flag is on, also rolls the
 *      per-app Deployment); update app_blocks.current_version_deployed_at once
 *      that Job succeeds.
 *   3. On failure → write commit status failure to Forgejo so the
 *      developer sees the result in the repo view — skipped when a newer
 *      recorded run has superseded the sender (stale-run guard).
 */

// HMAC verification needs the exact bytes Tekton hashed; Next's bodyParser
// re-serializes JSON before our handler sees it, which can change byte
// ordering / whitespace / numeric encoding. Read the raw stream ourselves.
export const config = {
  api: { bodyParser: false },
};

const MAX_BODY_BYTES = 8 * 1024;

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
  slug?: string;
  sha?: string;
  appBlockId?: string;
  imageRef?: string;
  // "Succeeded" / "Failed" / "Cancelled" / ..., or "None" when the run failed
  // before its final publish step (the reported status is that step's).
  status?: string;
  // F5 — integer unix-epoch-SECONDS timestamp the signer stamps INSIDE the body
  // before the HMAC, so it is covered by the signature. Required; see
  // `checkCallbackTimestamp`.
  ts?: unknown;
  // OPTIONAL sanitized excerpt of WHY the build failed, emitted by the build
  // pipeline ONLY on a non-success outcome and only when a non-empty excerpt
  // exists. Absent on every success callback and on every callback from a
  // pipeline that predates the field, in which case the stored deploy_detail is
  // byte-identical to what shipped before (see `buildFailureDeployDetail`).
  //
  // Typed `unknown` ON PURPOSE: this is tenant-influenced build output. It is
  // only READ when it is a string, and its content is ALWAYS re-sanitized
  // server-side by `sanitizeBuildFailureReason` before being persisted — an HMAC
  // proves WHO sent the bytes, never that the bytes are safe.
  failureReason?: unknown;
  // OPTIONAL structured signals (`failedStep`, `pipelineStatus`, `failedReason`, `runId`).
  // Not typed here: `parseBuildSignals` reads them off the parsed body, validates each
  // one on its own, and drops (and logs) an invalid one without rejecting the callback.
  // OPTIONAL `sha256:<64 hex>` digest of the live build's output
  // (`~/shared/utils/app-artifact-digest`), sent only on a successful build that computed one.
  // Absent or malformed reads as "no digest"; it never fails the callback.
  artifactDigest?: unknown;
};

function safeEqualHex(a: string, b: string): boolean {
  const A = Buffer.from(a, 'hex');
  const B = Buffer.from(b, 'hex');
  if (A.length === 0 || A.length !== B.length) return false;
  return timingSafeEqual(A, B);
}

export function verifySignature(rawBody: Buffer, header: unknown): boolean {
  // F6 — dual-secret HMAC rotation window. Accept a signature that matches
  // EITHER the current secret OR an optional BLOCK_BUILD_CALLBACK_SECRET_NEXT.
  // To rotate with zero downtime: set _NEXT to the new secret, flip the Tekton
  // callback signer to the new secret, then move the new value into
  // BLOCK_BUILD_CALLBACK_SECRET and clear _NEXT. When _NEXT is unset this is
  // byte-identical to the prior single-secret behaviour (fail-closed: no secret
  // configured → false). Mirrors the BLOCK_TOKEN_PUBLIC_KEY_NEXT precedent.
  if (typeof header !== 'string' || header.length === 0) return false;
  const provided = header.replace(/^sha256=/, '');

  // Filter empty/undefined BEFORE createHmac so we never compute an empty-key
  // HMAC. No secret set at all → reject (fail-closed).
  const secrets = [env.BLOCK_BUILD_CALLBACK_SECRET, env.BLOCK_BUILD_CALLBACK_SECRET_NEXT].filter(
    (s): s is string => typeof s === 'string' && s.length > 0
  );
  if (secrets.length === 0) return false;

  // Compute every candidate comparison (no boolean short-circuit) so timing
  // doesn't leak which secret — current vs NEXT — was the matching one.
  let matched = false;
  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    if (safeEqualHex(provided, expected)) matched = true;
  }
  return matched;
}

const SLUG_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const APB_RE = /^apb_[0-9A-HJKMNP-TV-Z]{26}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * The canonical immutable image the pipeline pushes for a (slug, sha):
 * `ghcr.io/civitai/app-block-<slug>:<sha>`. Bind the callback's accepted
 * imageRef to its OWN slug/sha (L-CALLBACK) — a bare `app-block-` prefix
 * check would let a signature-valid callback for slug A carry
 * `app-block-<B>:<sha>` and deploy B's image onto A's row/Deployment, and
 * would also accept a mutable `:latest` tag.
 */
export function expectedImageRef(slug: string, sha: string): string {
  return liveAppImageRef(slug, sha);
}

// Replay guard (audit LOW). The payload's required signed `ts` (see
// `checkCallbackTimestamp`) rejects a replay outside its fixed window, but there is
// no nonce, so inside that window a captured signature-valid request could still be
// replayed to re-trigger the apply Job. Dedup the apply path on (appBlockId, sha) with the redis client's
// purpose-built atomic primitive `setNxKeepTtlWithEx` — a single Lua
// `SET NX` (+`EXPIRE`) that returns a typed `boolean` (true = newly set).
// Deliberately NOT `redis.set(..., {NX,EX})` + a return-value check: the top-
// level `set` returns 'OK'|null but `redis.packed.set` discards its result
// (returns void), so interpreting the return is a foot-gun (a refactor to the
// packed variant would silently turn the guard into a no-op). A boolean
// primitive removes that whole class of bug.
//
// TTL must outlast the WHOLE first attempt, not just the apply: the mark is set
// before `triggerApply` (two k8s calls, ~60s of 30s-timeouts each) and
// `waitForApplyJob` then runs APPLY_WATCH_TIMEOUT_MS (8m) — worst case ~9m. We use 10m so the
// key can't expire mid-apply and let a late duplicate re-trigger (which would
// delete + restart the in-flight Job). The longer TTL does NOT suppress
// legitimate retries because every failure path frees the slot explicitly: the
// watcher clears on a DEFINITIVE apply failure, and the `triggerApply` catch
// clears on a Job-creation failure. The TTL is only the backstop for the
// can't-clear cases (apply 'timeout' where the Job may still run, or a
// watcher-crash / pod-restart). Cross-window replay protection is the signed-`ts`
// freshness check, which, unlike this dedup, does not depend on Redis.
const APPLY_DEDUP_TTL_SECONDS = 10 * 60; // > worst-case first attempt (~60s trigger + 8m apply)

// How long the watcher waits for the apply Job. ONE attempt's slowest normal path is the smoke
// test (~85s) plus a required publish, which may take up to its own 240s deadline plus 15s of
// polling: ~5m40s, too close to the old 6m for a slow publish not to read as a timeout. A timeout
// tells the author the deploy failed while the Job may still finish and serve it.
// This budget covers one attempt, not the Job's retries: the Job retries a failed attempt
// (backoffLimit 2), so a slow first attempt followed by a successful second one can still end
// past it and be reported as timed out while its publish serves the new version. With the
// per-app rollback flag on, the per-app rollout adds up to 180s to an attempt as well.
// Must stay below APPLY_DEDUP_TTL_SECONDS minus the trigger time.
const APPLY_WATCH_TIMEOUT_MS = 8 * 60 * 1000;
function applyDedupKey(appBlockId: string, sha: string): string {
  // Reuse the block rate-limit key family.
  return `${REDIS_KEYS.BLOCKS.TOKEN_RATE_LIMIT}:apply:${appBlockId}:${sha}`;
}
async function markApplyTriggered(appBlockId: string, sha: string): Promise<boolean> {
  try {
    // true = newly set (first time → apply); false = key already present (replay).
    return await redis.setNxKeepTtlWithEx(
      applyDedupKey(appBlockId, sha) as never,
      '1',
      APPLY_DEDUP_TTL_SECONDS
    );
  } catch {
    // Fail OPEN: a Redis outage here must not block a real deploy.
    // The HMAC secret + imageRef↔slug/sha binding already bound the blast
    // radius, so losing replay-dedup during an outage is the lesser evil.
    return true;
  }
}
async function clearApplyMark(appBlockId: string, sha: string): Promise<void> {
  // Free the dedup slot after a definitive apply failure so a same-sha retry
  // isn't suppressed within the TTL window. Best-effort; the TTL is the backstop.
  try {
    await redis.del(applyDedupKey(appBlockId, sha) as never);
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

  // Kill switch: honour the PIPELINE flag like the sibling webhook
  // (git-push). When the pipeline is dark, no legitimate
  // build callback should fire — refuse so the apply/deploy chain can't run
  // independent of the flag. Decision 1: gated on the dedicated global
  // `app-blocks-pipeline-enabled` flag (NOT the mod-segmented user flag), so the
  // pipeline can run for mod-approved blocks without enabling the user feature.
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
  if (!body.slug || !SLUG_RE.test(body.slug)) {
    res.status(400).json({ error: 'Invalid slug' });
    return;
  }
  if (!body.sha || !SHA_RE.test(body.sha)) {
    res.status(400).json({ error: 'Invalid sha' });
    return;
  }
  if (!body.appBlockId || !APB_RE.test(body.appBlockId)) {
    res.status(400).json({ error: 'Invalid appBlockId' });
    return;
  }
  // Bind the accepted imageRef to THIS callback's own slug + sha (L-CALLBACK).
  if (!body.imageRef || body.imageRef !== expectedImageRef(body.slug, body.sha)) {
    res.status(400).json({ error: 'imageRef does not match slug/sha' });
    return;
  }

  // F5 — replay freshness on the (now HMAC-verified) `ts`; a body without one is
  // rejected. Unlike the redis apply dedup below, this does not fail open when
  // Redis is down and is not limited to one dedup window.
  const tsCheck = checkCallbackTimestamp(body.ts);
  if (!tsCheck.ok) {
    // eslint-disable-next-line no-console
    console.warn(
      `[build-callback] rejecting replayed/stale callback for ${body.slug}@${body.sha.slice(
        0,
        8
      )}: ${tsCheck.reason}`
    );
    res.status(401).json({ error: 'Stale or invalid timestamp' });
    return;
  }

  const { signals, dropped } = parseBuildSignals(body as Record<string, unknown>);
  if (dropped.length > 0) {
    // eslint-disable-next-line no-console
    console.warn(
      `[build-callback] dropped invalid optional field(s) ${dropped.join(', ')} for ${
        body.slug
      }@${body.sha.slice(0, 8)}`
    );
  }

  const succeeded = (body.status ?? '').toLowerCase() === 'succeeded';

  if (!succeeded) {
    // Derived only from a REPORTED step. Without one (an older pipeline) the class stays
    // unset on the attempt row, so the UI keeps its text fallback instead of being told
    // `unknown` by a row that simply has no signal.
    const failureClass = signals.failedStep
      ? deriveFailureClass(signals.failedStep, signals.failedReason)
      : null;
    const attempt = {
      mode: 'build' as const,
      status: 'failed' as const,
      slug: body.slug,
      sha: body.sha,
      runId: signals.runId,
      failedStep: signals.failedStep,
      failedReason: signals.failedReason,
      failureClass,
    };

    // Stale-run guard. Failure callbacks are re-sent until one gets a 2xx, so one can land
    // after a moderator has re-triggered the build. A failure from the OLDER run must not
    // flip the newer run's `building` to `failed`, nor mark the commit red under it; it is
    // logged and acknowledged, and writes nothing. Enforce-if-present: no `runId`, or no
    // recorded trigger for it, proceeds exactly as before (see `isSupersededRun`).
    if (
      await isSupersededRun({ mode: 'build', slug: body.slug, sha: body.sha, runId: signals.runId })
    ) {
      // eslint-disable-next-line no-console
      console.warn(
        `[build-callback] ignoring a failure from a superseded run for ${
          body.slug
        }@${body.sha.slice(0, 8)}`
      );
      res.status(200).json({ ok: true, applied: false, reason: 'superseded run' });
      return;
    }

    await safe(setCommitStatus, {
      slug: body.slug,
      sha: body.sha,
      state: 'failure',
      context: 'civitai/build',
      description: `Build ${body.status ?? 'failed'}`,
    });
    // Surface the REAL reason to the app author. `buildFailureDeployDetail`
    // returns exactly the previous `Build <status>` string when there is no
    // usable excerpt (absent field, non-string, or empty after sanitization), so
    // an OLD pipeline against this handler is byte-identical to today.
    await markRequestDeployState(
      body.slug,
      body.sha,
      'failed',
      buildFailureDeployDetail(body.status, body.failureReason)
    );
    // After the deploy_state write, and best-effort: a missing attempts table (its
    // migration is applied by hand) costs the history row, never the state above.
    await recordBuildAttempt(attempt);
    // Counted only once the failure is APPLIED: a superseded run's late report is ignored,
    // and must not move a failure-rate alert.
    recordAppBlockBuildOutcome({
      mode: 'build',
      outcome: 'failed',
      failedStep: signals.failedStep ?? 'unreported',
      failureClass: failureClass ?? 'unknown',
    });
    // Response body unchanged — Tekton consumes nothing beyond `ok`.
    res.status(200).json({ ok: true, applied: false, reason: 'build failed' });
    return;
  }

  // Replay guard: only run the apply path once per (appBlockId, sha) per
  // window. A replayed success callback short-circuits here before triggering
  // another apply Job or touching commit status.
  if (!(await markApplyTriggered(body.appBlockId, body.sha))) {
    res
      .status(200)
      .json({ ok: true, applied: false, reason: 'duplicate callback (replay-guarded)' });
    return;
  }

  // Build succeeded — flip commit status to success on build, then start
  // the apply phase and pend commit status on deploy.
  await safe(setCommitStatus, {
    slug: body.slug,
    sha: body.sha,
    state: 'success',
    context: 'civitai/build',
    description: 'Build OK',
  });
  await safe(setCommitStatus, {
    slug: body.slug,
    sha: body.sha,
    state: 'pending',
    context: 'civitai/deploy',
    description: 'Applying to civitai-apps',
  });
  await markRequestDeployState(body.slug, body.sha, 'deploying');
  const liveDigest = await recordLiveBuildDigest(body);
  await recordBuildAttempt({
    mode: 'build',
    status: 'succeeded',
    slug: body.slug,
    sha: body.sha,
    runId: signals.runId,
    failedStep: signals.failedStep,
  });
  recordAppBlockBuildOutcome({
    mode: 'build',
    outcome: 'succeeded',
    failedStep: 'none',
    failureClass: 'none',
  });

  let applyJob: { name: string };
  try {
    applyJob = await triggerApply({
      slug: body.slug,
      sha: body.sha,
      appBlockId: body.appBlockId,
      imageRef: body.imageRef,
      perAppObjects: await isAppBlocksPerAppObjectsEnabled(),
    });
  } catch (e) {
    // Job creation failed — no watcher will run to clear the dedup mark, so
    // free it here or a transient k8s hiccup would wedge same-sha retries for
    // the full TTL (symmetrical with the watcher's clear-on-failed).
    await clearApplyMark(body.appBlockId, body.sha);
    await safe(setCommitStatus, {
      slug: body.slug,
      sha: body.sha,
      state: 'failure',
      context: 'civitai/deploy',
      description: `Apply trigger failed: ${String(e).slice(0, 80)}`,
    });
    recordApplyFailure();
    await markRequestDeployState(
      body.slug,
      body.sha,
      'failed',
      DEPLOY_FAILURE_DETAIL.couldNotStart
    );
    res.status(500).json({ error: 'Apply trigger failed', detail: String(e).slice(0, 240) });
    return;
  }

  // gotcha #39 fix (2026-05-30): defer the
  // `app_blocks.current_version_deployed_at` write until the apply Job
  // actually succeeds. The Job succeeds only once the smoke test passed and
  // the build is published to the shared static server (its current pointer
  // flipped), which is what serves the app, so `live` below means served.
  // The previous shape wrote it the moment the Job was created — which
  // meant a failed apply (smoke step / network policy / image perms) left
  // the column saying "deployed at <now>"
  // while the live Deployment was still on the previous image. Now the
  // column reflects "what's actually serving" rather than "what built."
  //
  // We respond 200 to Tekton immediately (the build callback's job was
  // to hand off to the apply chain — Tekton doesn't care about apply
  // outcome) and let the async watch update the DB row + commit status
  // in the background. Pod restart loses the watch handle, but the next
  // build for the same slug will re-create the Job which re-runs the
  // watch — the column self-heals on the next successful build.
  res.status(200).json({ ok: true, applied: true, jobName: applyJob.name });

  void watchApplyJobAndRecord({
    appBlockId: body.appBlockId,
    slug: body.slug,
    sha: body.sha,
    jobName: applyJob.name,
    ...(liveDigest !== undefined ? { artifactDigest: liveDigest } : {}),
  });
});

/**
 * ARTIFACT DIGEST, SHADOW (flag `app-blocks-artifact-digest`): the live build's output digest is
 * stored on the approved request it deploys and compared with that request's approved-digest
 * shadow (the reviewed digest approve saw; non-binding). The result is counted
 * (`app-block-artifact-digest.metrics`) and logged, and is derivable at any time from the two stored
 * digests. MEASURED ONLY: the deploy goes ahead whatever the comparison says.
 *
 * Returns what the deploy watcher records as the app's current digest once the deploy succeeds:
 * the digest, or `null` when the flag is on and this build reported none (so the previous
 * version's digest is cleared, never left standing for the new one). `undefined` when the flag is
 * off or anything failed: the watcher then writes nothing. Never throws.
 */
export async function recordLiveBuildDigest(body: {
  slug?: string;
  sha?: string;
  artifactDigest?: unknown;
}): Promise<string | null | undefined> {
  if (!body.slug || !body.sha) return undefined;
  const digest = parseArtifactDigest(body.artifactDigest);
  try {
    if (!(await isAppBlocksArtifactDigestEnabled())) return undefined;
    if (!digest) return null;
    const stored = await recordShippedArtifactDigest(dbWrite, {
      slug: body.slug,
      sha: body.sha,
      digest,
    });
    if (stored !== 'not-recorded') {
      const result: ArtifactDigestComparison = compareArtifactDigests(
        stored.approvedShadow,
        digest
      );
      recordArtifactDigestComparison(result);
      // eslint-disable-next-line no-console
      console.info(
        `[build-callback] artifact digest (shadow) slug=${body.slug} sha=${body.sha.slice(
          0,
          12
        )} result=${result}`
      );
    }
  } catch {
    // never let the shadow measurement touch the deploy
    return undefined;
  }
  return digest;
}

/**
 * Fire-and-forget watcher: poll the apply Job until terminal, then
 * update `app_blocks.current_version_deployed_at` (on success) + flip
 * the Forgejo commit status. Errors are logged + swallowed; the user-
 * facing response has already shipped.
 */
async function watchApplyJobAndRecord(args: {
  appBlockId: string;
  slug: string;
  sha: string;
  jobName: string;
  /** The live build's output digest (flag on and reported), recorded once the deploy succeeds. */
  /** What to record as the app's current digest (see `recordLiveBuildDigest`); absent: nothing. */
  artifactDigest?: string | null;
}): Promise<void> {
  try {
    const outcome = await waitForApplyJob(args.jobName, { timeoutMs: APPLY_WATCH_TIMEOUT_MS });
    if (outcome === 'succeeded') {
      await dbWrite.appBlock.update({
        where: { id: args.appBlockId },
        data: { currentVersionDeployedAt: new Date() },
      });
      // 🔴 Catalog bust: `currentVersionDeployedAt` IS the onsite DEPLOY GATE in
      // `listAvailableListings` (`al.kind <> 'onsite' OR ab.current_version_deployed_at IS
      // NOT NULL`). This is the ONE non-tRPC writer of it, so without a bust here a
      // freshly-deployed onsite app stays INVISIBLE in the store for the whole TTL —
      // the deploy succeeds and the app simply is not there.
      await bustAppListingCatalogCache().catch(() => undefined);

      await markRequestDeployState(args.slug, args.sha, 'live');
      if (args.artifactDigest !== undefined) {
        await recordCurrentArtifactDigest(dbWrite, args.appBlockId, args.artifactDigest);
      }
      // This publish wrote the app's live pointer, so it is no longer taken down; a delist that
      // landed while it ran is taken down again (flag-gated inside; never throws).
      void import('~/server/services/blocks/live-unpublish.service')
        .then((m) => m.afterLiveDeploy(args.slug))
        .catch(() => undefined);
      await safe(setCommitStatus, {
        slug: args.slug,
        sha: args.sha,
        state: 'success',
        context: 'civitai/deploy',
        description: 'Deployed to civitai-apps',
      });
      // F-E E5 autogen — DISABLED (no-op). It captured the standalone
      // `https://<slug>.<APPS_DOMAIN>` URL, but App Blocks only render when
      // EMBEDDED in the host (they wait for a `BLOCK_INIT` postMessage that never
      // comes standalone), so every capture was a useless "waiting for host"
      // loading skeleton. `autogenerateScreenshotIfMissing` short-circuits while
      // `BLOCK_SCREENSHOT_AUTOGEN_ENABLED` is false; the wiring is kept so a
      // future in-host `/apps/run/<slug>` capture can re-enable it. Real
      // screenshots come from creator/dev upload. Best-effort + fire-and-forget.
      void safe(autogenerateScreenshotIfMissing, args.appBlockId, args.slug);
    } else {
      // Failure or timeout — leave the existing currentVersionDeployedAt
      // alone (it correctly reflects the LAST successful deploy, not the
      // failed/in-flight one). On a DEFINITIVE failure, free the replay-dedup
      // slot so a same-sha retry isn't suppressed within the TTL window; on a
      // 'timeout' leave it (the Job may still be running — let the TTL release
      // it rather than race a re-trigger against an in-flight apply).
      if (outcome === 'failed') {
        await clearApplyMark(args.appBlockId, args.sha);
      }
      const deployDetail =
        outcome === 'timeout' ? DEPLOY_FAILURE_DETAIL.timedOut : DEPLOY_FAILURE_DETAIL.failed;
      recordApplyFailure();
      // Flip commit status so the dev sees red.
      await safe(setCommitStatus, {
        slug: args.slug,
        sha: args.sha,
        state: 'failure',
        context: 'civitai/deploy',
        description: deployDetail,
      });
      await markRequestDeployState(args.slug, args.sha, 'failed', deployDetail);
      // eslint-disable-next-line no-console
      console.warn(
        `[build-callback] apply Job ${args.jobName} ended ${outcome}; current_version_deployed_at not updated`
      );
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `[build-callback] watchApplyJob crashed for ${args.jobName}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/** The image built but the civitai-side deploy did not finish: a platform-class failure. */
function recordApplyFailure(): void {
  recordAppBlockBuildOutcome({
    mode: 'build',
    outcome: 'failed',
    failedStep: 'apply',
    failureClass: deriveFailureClass('apply'),
  });
}

// Wrap a side-effect with a try/catch that logs but doesn't bubble.
async function safe<T extends (...args: any[]) => Promise<any>>(fn: T, ...args: Parameters<T>) {
  try {
    await fn(...args);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[build-callback] side-effect failed:', String(e).slice(0, 240));
  }
}
