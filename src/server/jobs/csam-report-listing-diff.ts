import { notifyModAlert } from '~/server/common/mod-alert';
import { csamReportListingStateNow } from '~/server/jobs/csam-report-listing-check';
import { createJob, getJobDate } from '~/server/jobs/job';
import { logToAxiom } from '~/server/logging/client';

const HEARTBEAT_KEY = 'csam-report-listing-diff';
const STALE_AFTER_MINUTES = 30;

type DiffOptions = { now?: Date; notify?: typeof notifyModAlert };

/** Every 10 minutes: alert the moderator channel while the listing table and the reports disagree. */
export async function runCsamReportListingDiff({
  now = new Date(),
  notify = notifyModAlert,
}: DiffOptions = {}) {
  const state = await csamReportListingStateNow();
  if (state) {
    logToAxiom({ type: 'error', name: 'csam-report-listing-diff', message: state.problem });
    // The moderator channel gets counts only; the report ids are in this run's csam-report-listing-diff log entry.
    const alert = await notify(
      '🚨 CSAM report listings out of step',
      `${
        state.alert
      } (run ${now.toISOString()}). Report ids: the csam-report-listing-diff error in the server ` +
        `log for this run, or csam_report_listing_check() and the listing table on the replica.`
    );
    return { inStep: false as const, alert };
  }
  const [, set] = await getJobDate(HEARTBEAT_KEY);
  await set();
  return { inStep: true as const };
}

/** Hourly: alert when the diff has not finished in step recently, so a run that stopped happening is seen. */
export async function checkCsamReportListingDiffHeartbeat({
  now = new Date(),
  notify = notifyModAlert,
}: DiffOptions = {}) {
  const [date] = await getJobDate(HEARTBEAT_KEY);
  const ageMinutes = (now.getTime() - date.getTime()) / 60_000;
  if (ageMinutes <= STALE_AFTER_MINUTES) return { fresh: true as const };
  const message =
    `The CsamReport listing diff (every 10 min) has not finished in step ` +
    `${
      date.getTime() ? `since ${date.toISOString()}` : 'yet'
    }: it is not running, it errors, or the ` +
    `listings are out of step.`;
  logToAxiom({ type: 'error', name: 'csam-report-listing-diff-heartbeat', message });
  const alert = await notify('🚨 CSAM report listing diff stalled', message);
  return { fresh: false as const, alert };
}

export const csamReportListingDiffJob = createJob(
  'csam-report-listing-diff',
  '*/10 * * * *',
  () => runCsamReportListingDiff()
);

export const csamReportListingDiffHeartbeatJob = createJob(
  'csam-report-listing-diff-heartbeat',
  '25 * * * *',
  () => checkCsamReportListingDiffHeartbeat()
);
