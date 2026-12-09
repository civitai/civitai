import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { ScanResultCode } from '@civitai/db-schema/enums';

/** Orchestrator `modelClamScan` statuses for a file the virus scan could not fully read. */
const UNVERIFIED_CLAM_STATUSES = ['limitsExceeded', 'encrypted'] as const;

/** Steps arrays that hold a `modelClamScan` step with an unverified status, as jsonb containment patterns. */
const unverifiedClamSteps = UNVERIFIED_CLAM_STATUSES.map((status) =>
  JSON.stringify([{ $type: 'modelClamScan', output: { status } }])
);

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
    // it gives the same answer, so it waits for a rescan instead. COALESCE keeps every row without
    // a stored steps array (a new upload has none) eligible: containment on NULL is NULL.
    .where(
      sql<boolean>`NOT COALESCE(${sql.join(
        unverifiedClamSteps.map((steps) => sql`("rawScanResult" -> 'steps') @> ${steps}::jsonb`),
        sql` OR `
      )}, false)`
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
