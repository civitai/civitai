import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { ScanResultCode } from '@civitai/db-schema/enums';

/** Orchestrator `modelClamScan` statuses, lowercased, for a file the virus scan could not fully read. */
export const UNVERIFIED_CLAM_STATUSES = ['limitsexceeded', 'encrypted'];

/**
 * Pending model files the scan fallback should submit: never requested, or requested before
 * `requestedBefore`. Unattempted files first, then the longest-waiting, then by id.
 */
export async function modelFileIdsDueForScan(
  db: Kysely<DB>,
  { requestedBefore, limit }: { requestedBefore: Date; limit: number }
): Promise<number[]> {
  const rows = await db
    .selectFrom('ModelFile')
    .select('id')
    .where('virusScanResult', '=', ScanResultCode.Pending)
    // Training Data has its own scan (training-data-scan.service); the AIR scan cannot read it.
    .where('type', '<>', 'Training Data')
    .where((eb) => eb.or([eb('exists', 'is', null), eb('exists', '=', true)]))
    .where((eb) =>
      eb.or([eb('scanRequestedAt', 'is', null), eb('scanRequestedAt', '<', requestedBefore)])
    )
    // A file whose last virus scan came back unverified keeps its Pending verdict, and resubmitting
    // it gives the same answer, so it waits for a rescan instead. Status case is not trusted, as
    // everywhere else the site reads it. A row without a stored steps array (a new upload has none)
    // yields no elements and stays eligible.
    .where(
      sql<boolean>`NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof("rawScanResult" -> 'steps') = 'array'
            THEN "rawScanResult" -> 'steps' ELSE '[]'::jsonb END
        ) AS step
        WHERE step ->> '$type' = 'modelClamScan'
          AND lower(step -> 'output' ->> 'status') IN (${sql.join(UNVERIFIED_CLAM_STATUSES)})
      )`
    )
    // Fairness: without an explicit order a failing population larger than `limit` can fill every
    // batch and starve new uploads. NULLS FIRST is not Postgres's ASC default, and `id` breaks the
    // ties the batch's shared scanRequestedAt stamp creates, so the order is total.
    .orderBy('scanRequestedAt', (ob) => ob.asc().nullsFirst())
    .orderBy('id', 'asc')
    .limit(limit)
    .execute();
  return rows.map((row) => row.id);
}
