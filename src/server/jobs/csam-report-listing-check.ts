import {
  CSAM_REPORT_LISTING_CHECK_SQL,
  csamReportListingAlert,
  csamReportListingProblem,
  type CsamReportListingCheck,
} from '@civitai/shared/csam-report-listing';
import { dbWrite } from '~/server/db/client';

/**
 * Why "CsamReportListedImage" cannot be trusted right now, or `null` when it can: `problem` names the reports (for the
 * server log and a refused job's error), `alert` only counts them (for the moderator channel). A check that cannot run
 * (the table or the expansion function missing) is a problem too, so callers fail closed. Never image ids.
 */
export async function csamReportListingStateNow(): Promise<{
  problem: string;
  alert: string;
} | null> {
  try {
    const [check] = await dbWrite.$queryRawUnsafe<CsamReportListingCheck[]>(
      CSAM_REPORT_LISTING_CHECK_SQL
    );
    if (!check) {
      const problem = 'the CsamReport listing check returned no row';
      return { problem, alert: problem };
    }
    const problem = csamReportListingProblem(check);
    const alert = csamReportListingAlert(check);
    return problem && alert ? { problem, alert } : null;
  } catch (e) {
    return {
      problem: `the CsamReport listing check failed: ${e instanceof Error ? e.message : String(e)}`,
      alert: 'the CsamReport listing check failed',
    };
  }
}

export async function csamReportListingProblemNow(): Promise<string | null> {
  return (await csamReportListingStateNow())?.problem ?? null;
}
