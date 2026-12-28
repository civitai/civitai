import type { AgentReviewImpersonationState } from '~/shared/utils/agent-review-approve-gate';
import semver from 'semver';
import type { AppReviewAgentReport } from '@prisma/client';
import { dbRead } from '~/server/db/client';
import {
  agentReportImpersonationSql,
  agentReportSectionsOkSql,
  agentReportSeveritiesSql,
} from '~/server/services/blocks/agent-report-sql';
import {
  agentReviewLaneFor,
  type ConnectCivitaiChecksView,
} from '~/shared/constants/connect-agent-review.constants';
import type { ReleaseNotesCheckView } from '~/shared/constants/release-notes-check.constants';

// App Blocks — agentic mod code-review report (P0 read/lookup layer).
//
// DARK/INERT: these are plain service functions read by NOTHING in the running
// image — no tRPC router, no REST handler, no job calls them in P0. They exist so
// the later provisioning / UI / chat phases have a stable read seam. Applying the
// migration + shipping this file is therefore a no-op at runtime.

/**
 * Canonical agent-run lifecycle. Mirrored by the CHECK constraint in the
 * migration .sql (Prisma can't express a CHECK). `complete` is the only status
 * whose report is a valid "prior" link — a `running`/`failed`/`torn-down` report
 * is never used as the diff base.
 */
export const APP_REVIEW_AGENT_REPORT_STATUSES = [
  'running',
  'complete',
  'failed',
  'torn-down',
  // The runner's cost-cap outcome — persisted verbatim (the callback no longer
  // collapses it onto `failed`). Like failed/torn-down it is NOT a valid prior
  // link (only `complete` reports seed the diff chain).
  'cost-capped',
] as const;
export type AppReviewAgentReportStatus = (typeof APP_REVIEW_AGENT_REPORT_STATUSES)[number];

/**
 * The agent report for a given review (publish request), or null. If a review
 * was re-run and has more than one report, the most recently started one wins —
 * unless `reportId` names one of them. A `reportId` belonging to another request
 * finds nothing: the lookup is always scoped to `publishRequestId`.
 */
export async function getAgentReport(
  publishRequestId: string,
  reportId?: string
): Promise<AgentReportWithChecks | null> {
  if (!publishRequestId) return null;
  const report = await dbRead.appReviewAgentReport.findFirst({
    where: reportId ? { publishRequestId, id: reportId } : { publishRequestId },
    orderBy: { startedAt: 'desc' },
  });
  if (!report) return null;
  // Both lanes: Civitai's own release-notes check, when one was stored for this report.
  const { getReleaseNotesCheck } = await import('./app-release-notes.service');
  const releaseNotesCheck = await getReleaseNotesCheck(dbRead, report.id);
  const withNotes = releaseNotesCheck ? { ...report, releaseNotesCheck } : report;
  // Connect lane: the "Checked by Civitai" view, from its own server-written table (never from
  // the runner's sections) with the stale flag.
  if (agentReviewLaneFor(publishRequestId) !== 'connect') return withNotes;
  const { getConnectChecksView } = await import('./connect-agent-review.service');
  return { ...withNotes, civitaiChecks: await getConnectChecksView(report.id, publishRequestId) };
}

/** How many runs the report picker lists for one request, newest first. */
export const AGENT_REPORT_LIST_LIMIT = 50;

/**
 * Every run for a review (publish request), newest first, in the report picker's shape: enough
 * to tell the runs apart (model, status, when, cost), and what the approve gate reads.
 */
export async function listAgentReports(publishRequestId: string): Promise<AgentReportListItem[]> {
  if (!publishRequestId) return [];
  const rows = await dbRead.$queryRaw<
    (Omit<AgentReportListItem, 'costUsd'> & { costUsd: unknown })[]
  >`
    SELECT r.id, r.model, r.status, r.started_at AS "startedAt", r.completed_at AS "completedAt",
           r.cost_usd AS "costUsd", ${agentReportSectionsOkSql} AS "sectionsOk",
           ${agentReportSeveritiesSql} AS "severities",
           ${agentReportImpersonationSql} AS "impersonation"
    FROM app_review_agent_reports r
    WHERE r.publish_request_id = ${publishRequestId}
    ORDER BY r.started_at DESC
    LIMIT ${AGENT_REPORT_LIST_LIMIT}`;
  return rows.map((r) => ({ ...r, costUsd: r.costUsd == null ? null : Number(r.costUsd) }));
}

export type AgentReportListItem = {
  id: string;
  model: string | null;
  status: string;
  startedAt: Date;
  completedAt: Date | null;
  costUsd: number | null;
  sectionsOk: boolean;
  severities: (string | null)[];
  impersonation: AgentReviewImpersonationState | null;
};

/** A report row, plus (connect lane only) what Civitai checked itself. */
export type AgentReportWithChecks = AppReviewAgentReport & {
  civitaiChecks?: ConnectCivitaiChecksView | null;
  /** Both lanes: Civitai's release-notes check of this report's version, when one ran. */
  releaseNotesCheck?: ReleaseNotesCheckView | null;
};

export type GetPriorAgentReportArgs = {
  /** The stable app key (= blockId). Present on every publish request, so a
   *  first-version review keys + chains correctly. */
  slug: string;
  /** The version being reviewed now; the prior report must be strictly older. */
  version: string;
};

/**
 * The most recent `status='complete'` report for the SAME app (identified by its
 * stable `slug`) whose version is strictly semver-OLDER than `version` — i.e. the
 * prior link in the chain the next review diffs against. Returns null when the
 * app has no earlier complete report.
 *
 * "Most recent" is resolved on the VERSION axis (the greatest version still
 * older than the target), which is the authoritative ordering for the chain;
 * ties (same version re-reviewed) break on `startedAt` desc. The DB does NOT
 * drive this selection: the `(slug, version)` index only narrows rows to one
 * app; `status='complete'` is a WHERE filter and the semver ordering is applied
 * IN-APP (the `version` column is lexically, not semver-, ordered, so the
 * ordering can't be pushed into SQL correctly). Only a handful of versions exist
 * per app, and the fetch is recency-bounded (see the `take` below), so the
 * candidate set stays small.
 */
export async function getPriorAgentReport(
  args: GetPriorAgentReportArgs
): Promise<AppReviewAgentReport | null> {
  const { slug, version } = args;

  if (!slug) {
    // Fail fast on a missing app key — a report cannot chain without one.
    throw new Error('getPriorAgentReport requires a non-empty slug');
  }
  if (!semver.valid(version)) {
    throw new Error(`getPriorAgentReport: invalid semver version "${version}"`);
  }

  // `kind: 'onsite'`: a connect-listing report (kind 'external') is keyed by the listing slug
  // with a placeholder version, and must never become an on-site app's diff base.
  const where = { slug, status: 'complete' as const, kind: 'onsite' as const };

  // Recency-bounded superset of the semver answer: take the N most recently
  // started complete reports. The true semver-latest-older report is always
  // within the most-recent slice for any real app (only a handful of versions
  // exist), so bounding by recency keeps the in-app semver sort below correct
  // while capping the fetch for a pathologically re-reviewed app.
  const candidates = await dbRead.appReviewAgentReport.findMany({
    where,
    orderBy: { startedAt: 'desc' },
    take: 100,
  });

  const prior = candidates
    // Only reports strictly older (by semver) than the version under review.
    .filter((r) => {
      const v = semver.valid(r.version);
      return v != null && semver.lt(v, version);
    })
    // Greatest version first; same-version re-reviews break on startedAt desc.
    .sort((a, b) => {
      const byVersion = semver.rcompare(a.version, b.version);
      if (byVersion !== 0) return byVersion;
      return b.startedAt.getTime() - a.startedAt.getTime();
    });

  return prior[0] ?? null;
}
