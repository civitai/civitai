import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

type Counts = { missingTriggers: string[]; missingRows: number; extraRows: number };

/**
 * The readiness gate for the image gate's reads through "CsamReportListedImage": false, logged, while a trigger that
 * keeps the table is absent or not ENABLE ALWAYS, or the table differs from what the reports list. This role may not
 * read "CsamReport", so it calls `csam_report_listing_check()` (migration 20280108130000), which answers counts and
 * trigger names only. An error (the function or table missing) also reads as not ready.
 */
export async function csamReportListingReady(db: Kysely<DB>): Promise<boolean> {
  try {
    const { rows } = await sql<Counts>`SELECT * FROM csam_report_listing_check()`.execute(db);
    const check = rows[0];
    const problems = !check
      ? ['the check returned no row']
      : [
          check.missingTriggers.length &&
            `triggers absent or not ENABLE ALWAYS: ${check.missingTriggers.join(', ')}`,
          check.missingRows && `${check.missingRows} reports with listings missing`,
          check.extraRows && `${check.extraRows} reports with listings no report has`,
        ].filter(Boolean);
    if (problems.length)
      console.error(
        `[knights] not ready: CsamReportListedImage out of step: ${problems.join('; ')}`
      );
    return problems.length === 0;
  } catch (error) {
    console.error('[knights] not ready: the CsamReport listing check failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
