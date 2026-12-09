import type { NextApiRequest, NextApiResponse } from 'next';
import type { Readable } from 'node:stream';
import { withAxiom } from '@civitai/next-axiom';
import { logToAxiom } from '~/server/logging/client';
import { isAppBlocksPipelineEnabled } from '~/server/services/app-blocks-flag';
import { stripImpersonationRecord } from '~/server/services/blocks/app-impersonation.logic';
import { verifyAgentCallbackToken } from '~/server/services/blocks/review-session';
import { agentReviewLaneFor } from '~/shared/constants/connect-agent-review.constants';
import {
  AGENT_REVIEW_SECTIONS,
  type AgentReviewSection,
} from '~/shared/constants/agent-review-section.constants';
import { checkCallbackTimestamp } from './review-build-callback';

/**
 * POST /api/internal/blocks/agent-report-callback  (AGENTIC MOD CODE-REVIEW, P1)
 *
 * The ephemeral review agent pod → civitai-web, once it has produced its report
 * (or definitively failed / hit the cost cap). Clones the review-build-callback
 * shape:
 *   1. Raw-body read with a small cap (bodyParser:false).
 *   2. AUTH via the PER-REVIEW bearer bound to publishRequestId — NOT the shared
 *      HMAC secret (that must never reach the agent pod).
 *   3. Pipeline kill-switch (503 when the global flag is dark).
 *   4. checkCallbackTimestamp replay-freshness window (enforce-if-present).
 *   5. UPDATE the report row WHERE publishRequestId matches AND status is still
 *      `running` (so a torn-down / decided review can't be overwritten — mirrors
 *      the review-build-callback's previewNoLongerActive guard).
 *
 * DARK: gated by the same global `app-blocks-pipeline-enabled` kill-switch as the
 * review-build path; with the feature's mod-visibility flag absent, no agent is
 * ever provisioned to call this in the first place.
 */

// Bearer auth binds the caller; we still read the raw body ourselves to enforce
// a hard size cap independent of Next's body parser.
export const config = {
  api: { bodyParser: false },
};

// Reports carry structured codeReview / securityAudit / scopeVerdicts JSON + a
// markdown summary — larger than the 8KB build callback, but still bounded.
const MAX_BODY_BYTES = 256 * 1024;
const MAX_SUMMARY_CHARS = 100 * 1024;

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

const PUBREQ_RE = /^pubreq_[0-9A-HJKMNP-TV-Z]{26}$/;
/** An OAuth-connect listing request (the agent review's connect lane). */
const LISTING_PUBREQ_RE = /^alpr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** Runner-reported statuses. All THREE are now valid persisted statuses (the
 *  report table's CHECK allows running|complete|failed|torn-down|cost-capped), so
 *  the runner's outcome — `cost-capped` included — is stored VERBATIM rather than
 *  collapsed onto `failed`; a summary marker still flags the cost-cap for the UI. */
const RUNNER_STATUSES = ['complete', 'failed', 'cost-capped'] as const;
type RunnerStatus = (typeof RUNNER_STATUSES)[number];

/**
 * 🔴 THE SECTION KEYS COME FROM THE SHARED LEDGER, so this type cannot list a different three
 * from the loop that reads it. `Partial<Record<AgentReviewSection, unknown>>` is the whole
 * section surface; everything else is spelled out.
 */
type CallbackBody = Partial<Record<AgentReviewSection, unknown>> & {
  publishRequestId?: string;
  status?: string;
  model?: unknown;
  summaryMd?: unknown;
  tokenUsage?: unknown;
  costUsd?: unknown;
  ts?: unknown;
};

function bearerFrom(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/** Map a runner status onto the persisted report status — now an IDENTITY: every
 *  runner status (complete|failed|cost-capped) is a valid persisted status, so
 *  `cost-capped` is stored verbatim (no longer collapsed onto `failed`). Kept as
 *  a named seam for the unit test + a single place to intercept if the persisted
 *  set ever diverges from the runner set again. */
export function persistedStatusFor(runner: RunnerStatus): 'complete' | 'failed' | 'cost-capped' {
  return runner;
}

/** Build the report UPDATE `data` from a validated body. Only provided fields are
 *  set (undefined = leave existing). Pure + exported so the field mapping is
 *  unit-tested without the DB. */
export function buildReportUpdate(body: CallbackBody): Record<string, unknown> {
  const runner = body.status as RunnerStatus;
  const data: Record<string, unknown> = {
    status: persistedStatusFor(runner),
    completedAt: new Date(),
  };
  if (typeof body.model === 'string') data.model = body.model.slice(0, 200);
  // 🔴 LOOPED OVER THE SHARED LEDGER, NOT THREE HAND-SPELLED `if`s. This was the fourth copy
  // of the section set, and the one whose divergence is silent ON WRITE: a fourth analysis
  // added to the schema, the service and the renderer but missed here would have its results
  // dropped by the callback with nothing to show for it. The ledger lives in
  // `~/shared/constants/agent-review-section.constants` and now genuinely has every consumer.
  //
  // Semantics are unchanged and deliberately so: only a PRESENT, NON-NULL field is written,
  // which is what lets a targeted re-run's carry-forward survive a callback that reports on
  // one section (`startAgentReview` step (d') depends on exactly this).
  for (const section of AGENT_REVIEW_SECTIONS) {
    const value = body[section];
    if (value !== undefined && value !== null) data[section] = value;
  }
  // The impersonation record is written by civitai's own check after this callback, never by
  // the runner: a bundle that got the agent to emit one must not fake a completed check.
  if (data.securityAudit !== undefined)
    data.securityAudit = stripImpersonationRecord(data.securityAudit);
  if (body.tokenUsage !== undefined && body.tokenUsage !== null) data.tokenUsage = body.tokenUsage;
  if (typeof body.costUsd === 'number' && Number.isFinite(body.costUsd) && body.costUsd >= 0)
    data.costUsd = body.costUsd;

  let summary = typeof body.summaryMd === 'string' ? body.summaryMd : '';
  if (runner === 'cost-capped') {
    // Preserve the cost-cap signal that the persisted `failed` status loses.
    summary = `> ⚠️ Review stopped at the cost cap.\n\n${summary}`;
  }
  if (summary) data.summaryMd = summary.slice(0, MAX_SUMMARY_CHARS);

  return data;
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

  let body: CallbackBody;
  try {
    body = JSON.parse(rawBody.toString('utf8')) as CallbackBody;
  } catch {
    res.status(400).json({ error: 'Invalid JSON' });
    return;
  }

  if (
    !body.publishRequestId ||
    !(PUBREQ_RE.test(body.publishRequestId) || LISTING_PUBREQ_RE.test(body.publishRequestId))
  ) {
    res.status(400).json({ error: 'Invalid publishRequestId' });
    return;
  }

  // AUTH: the per-review bearer bound to THIS publishRequestId. Never the shared
  // HMAC secret.
  const token = bearerFrom(req.headers['authorization']);
  if (!verifyAgentCallbackToken(token, body.publishRequestId).ok) {
    res.status(401).json({ error: 'Bad or missing bearer' });
    return;
  }

  // Pipeline kill-switch — same global flag the build callbacks use.
  if (!(await isAppBlocksPipelineEnabled())) {
    res.status(503).json({ error: 'Apps are not enabled' });
    return;
  }

  // Replay-freshness (enforce-if-present). The bearer's short TTL is the primary
  // replay bound; this tightens it when the runner stamps a `ts`.
  const tsCheck = checkCallbackTimestamp(body.ts);
  if (!tsCheck.ok) {
    res.status(401).json({ error: 'Stale or invalid timestamp' });
    return;
  }

  if (!body.status || !RUNNER_STATUSES.includes(body.status as RunnerStatus)) {
    res.status(400).json({ error: 'status must be one of complete|failed|cost-capped' });
    return;
  }

  const data = buildReportUpdate(body);

  // CONNECT LANE: a report for a request a moderator has already decided is not stored. Its row is
  // marked torn-down and its staged ZIP deleted (the decision's own teardown may have raced a slow
  // start). What Civitai checked itself lives in its own table and is never written here.
  if (agentReviewLaneFor(body.publishRequestId) === 'connect') {
    const { isConnectRequestStillPending, abandonDecidedConnectReview } = await import(
      '~/server/services/blocks/connect-agent-review.service'
    );
    let pending: boolean;
    try {
      pending = await isConnectRequestStillPending(body.publishRequestId);
    } catch (e) {
      res.status(500).json({ error: 'Request read failed', detail: String(e).slice(0, 240) });
      return;
    }
    if (!pending) {
      await abandonDecidedConnectReview(body.publishRequestId);
      res.status(200).json({
        ok: true,
        applied: false,
        reason: 'the submission was decided before this report arrived',
      });
      return;
    }
  }

  // UPDATE the running report row for this review. `updateMany` + the
  // status='running' guard means a torn-down / decided / already-reported review
  // is a no-op (count 0) — never resurrected, never double-written.
  let updated: number;
  try {
    const { dbWrite } = await import('~/server/db/client');
    const result = await dbWrite.appReviewAgentReport.updateMany({
      where: { publishRequestId: body.publishRequestId, status: 'running' },
      data,
    });
    updated = result.count;
  } catch (e) {
    res.status(500).json({ error: 'Report write failed', detail: String(e).slice(0, 240) });
    return;
  }

  if (updated === 0) {
    res.status(200).json({
      ok: true,
      applied: false,
      reason: 'no running report for this review (torn down, decided, or already reported)',
    });
    return;
  }

  res.status(200).json({ ok: true, applied: true });

  const publishRequestId = body.publishRequestId;
  const onsite = agentReviewLaneFor(publishRequestId) !== 'connect';

  // On-site only, like the impersonation check below (a connect listing request is not an
  // AppBlockPublishRequest).
  if (onsite) {
    // A request already decided (a moderator re-run after approval) has no later decision to tear
    // its agent down, so the report landing is the last chance to. Skipped while a newer run is
    // `running`: the teardown is request-scoped. A failure here must not skip the checks below.
    try {
      const { dbRead, dbWrite } = await import('~/server/db/client');
      const request = await dbRead.appBlockPublishRequest.findUnique({
        where: { id: publishRequestId },
        select: { status: true },
      });
      if (request && request.status !== 'pending') {
        // primary: a run started moments ago must be seen, or the teardown takes it down too.
        const newerRun = await dbWrite.appReviewAgentReport.findFirst({
          where: { publishRequestId, status: 'running' },
          select: { id: true },
        });
        if (!newerRun) {
          const { teardownAgentReviewForRequest } = await import(
            '~/server/services/blocks/publish-request.service'
          );
          await teardownAgentReviewForRequest(publishRequestId);
        }
      }
    } catch (err) {
      logToAxiom({
        name: 'agent-report-teardown-failed',
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        payload: { publishRequestId },
      });
    }
  }

  // Two checks after the response, so the agent pod is not held open by more model calls. They
  // run side by side and neither can delay, fail or skip the other (each also never throws):
  //   - the release-notes check, both lanes (see the function);
  //   - the IMPERSONATION check (name, branding, listing art), on-site only: it reads an
  //     AppBlockPublishRequest, which a connect listing request is not. It writes into the
  //     report's security audit.
  await Promise.allSettled([
    checkReleaseNotesAfterReport(publishRequestId),
    onsite
      ? import('~/server/services/blocks/app-impersonation-check.service').then((m) =>
          m.runImpersonationCheckForRequest(publishRequestId)
        )
      : Promise.resolve(),
  ]);
});

/**
 * The agent review's release-notes section: compare the version's notes with what its diff
 * changed and store the result against the report that just landed (`runReleaseNotesCheck`, gated
 * on `app-release-notes`). After the response, like the impersonation check; never throws.
 */
async function checkReleaseNotesAfterReport(publishRequestId: string): Promise<void> {
  try {
    const [{ dbWrite }, notes] = await Promise.all([
      import('~/server/db/client'),
      import('~/server/services/blocks/app-release-notes.service'),
    ]);
    // primary: the report row was written just above.
    const report = await dbWrite.appReviewAgentReport.findFirst({
      where: { publishRequestId },
      orderBy: { startedAt: 'desc' },
      select: { id: true },
    });
    if (!report) return;
    await notes.runReleaseNotesCheck({
      db: dbWrite,
      publishRequestId,
      reportId: report.id,
      loadDiff:
        notes.releaseNotesKindFor(publishRequestId) === 'listing'
          ? () => notes.loadListingReleaseNotesDiff(dbWrite, publishRequestId)
          : async () =>
              (
                await import('~/server/services/blocks/publish-request.service')
              ).loadBlockReleaseNotesDiff(publishRequestId),
    });
  } catch {
    // Best-effort: the report has landed; the panel shows no release-notes section.
  }
}
