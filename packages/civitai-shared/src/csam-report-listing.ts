/**
 * Whether "CsamReportListedImage" (held-media.ts reads it as the CsamReport listings) can be trusted: every trigger
 * that keeps it is present and ENABLE ALWAYS, and it holds exactly what the reports list. A reader of the listings
 * runs this before serving (Knights readiness) or before a job that reads them (the job runner), and the scheduled
 * diff runs it every few minutes.
 */

export const CSAM_REPORT_LISTING_TRIGGERS = [
  { table: 'CsamReport', name: 'CsamReport_sync_listed_images' },
  { table: 'CsamReport', name: 'CsamReport_sync_listed_images_update' },
  { table: 'CsamReportListedImage', name: 'CsamReportListedImage_refuse_direct' },
  { table: 'CsamReportListedImage', name: 'CsamReportListedImage_refuse_truncate' },
] as const;

/** What the reports list, computed from "images" without reading the table: the live side of the comparison. */
const LIVE_LISTINGS_SQL = `SELECT r.id AS "reportId", x AS "imageId",
      CASE WHEN x ~ '^(0|-?[1-9][0-9]{0,17})$' THEN x::bigint END AS "imageIdNum"
    FROM "CsamReport" r, csam_report_image_listings(r.images) x`;

const TABLE_LISTINGS_SQL = `SELECT "reportId", "imageId", "imageIdNum" FROM "CsamReportListedImage"`;

/**
 * One read-only statement. `missingTriggers`: the triggers above that are absent or not ENABLE ALWAYS. `missingRows`:
 * the report ids with a listing the table lacks; `extraRows`: those with a table row no report lists. Report ids only,
 * never image ids, so the answer can be logged. Errors when the table or the expansion function is missing.
 */
export const CSAM_REPORT_LISTING_CHECK_SQL = `SELECT
  ARRAY(
    SELECT want.name FROM (VALUES ${CSAM_REPORT_LISTING_TRIGGERS.map(
      ({ table, name }) => `('${table}', '${name}')`
    ).join(', ')}) want(tbl, name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_trigger t
      WHERE t.tgname = want.name AND t.tgrelid = format('public.%I', want.tbl)::regclass AND t.tgenabled = 'A'
    )
    ORDER BY want.name
  ) AS "missingTriggers",
  ARRAY(
    SELECT DISTINCT m."reportId" FROM (${LIVE_LISTINGS_SQL} EXCEPT ${TABLE_LISTINGS_SQL}) m ORDER BY 1
  ) AS "missingRows",
  ARRAY(
    SELECT DISTINCT e."reportId" FROM (${TABLE_LISTINGS_SQL} EXCEPT ${LIVE_LISTINGS_SQL}) e ORDER BY 1
  ) AS "extraRows"`;

export type CsamReportListingCheck = {
  missingTriggers: string[];
  missingRows: number[];
  extraRows: number[];
};

/** Why the listing table cannot be trusted, or `null` when it can. */
export function csamReportListingProblem(check: CsamReportListingCheck): string | null {
  const problems = [
    check.missingTriggers.length &&
      `triggers absent or not ENABLE ALWAYS: ${check.missingTriggers.join(', ')}`,
    check.missingRows.length && `reports with listings missing: ${check.missingRows.join(', ')}`,
    check.extraRows.length && `reports with listings no report has: ${check.extraRows.join(', ')}`,
  ].filter(Boolean);
  return problems.length ? `CsamReportListedImage out of step: ${problems.join('; ')}` : null;
}

/**
 * `csamReportListingProblem` for a channel the whole moderator team reads: counts and trigger names only, never a
 * report id (report-level detail stays with the job's server log).
 */
export function csamReportListingAlert(check: CsamReportListingCheck): string | null {
  const problems = [
    check.missingTriggers.length &&
      `triggers absent or not ENABLE ALWAYS: ${check.missingTriggers.join(', ')}`,
    check.missingRows.length && `${check.missingRows.length} report(s) with listings missing`,
    check.extraRows.length && `${check.extraRows.length} report(s) with listings no report has`,
  ].filter(Boolean);
  return problems.length ? `CsamReportListedImage out of step: ${problems.join('; ')}` : null;
}
