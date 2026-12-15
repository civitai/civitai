import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { ScanResultCode } from '@civitai/db-schema/enums';

/** Orchestrator `modelClamScan` statuses, lowercased, for a file the virus scan could not fully read. */
export const UNVERIFIED_CLAM_STATUSES = ['limitsexceeded', 'encrypted'];

/** The stored scan has a `modelClamScan` step whose status says it could not read the whole file. */
const storedClamScanUnverified = sql<boolean>`EXISTS (
  SELECT 1 FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof("rawScanResult" -> 'steps') = 'array'
      THEN "rawScanResult" -> 'steps' ELSE '[]'::jsonb END
  ) AS step
  WHERE step ->> '$type' = 'modelClamScan'
    AND lower(step -> 'output' ->> 'status') IN (${sql.join(UNVERIFIED_CLAM_STATUSES)})
)`;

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
    // it gives the same answer, so it waits for a rescan instead. Status case is not trusted. A clean
    // step whose FOUND lines are all unverified is not matched: the full scan settles it at Error.
    .where(sql<boolean>`NOT ${storedClamScanUnverified}`)
    // NULLS FIRST is not Postgres's ASC default; `id` breaks the ties the batch's shared
    // scanRequestedAt stamp creates.
    .orderBy('scanRequestedAt', (ob) => ob.asc().nullsFirst())
    .orderBy('id', 'asc')
    .limit(limit)
    .execute();
  return rows.map((row) => row.id);
}

/**
 * Pending model files, not Training Data, with a Success pickle verdict and an unverified stored
 * virus scan: the candidates a size-limit re-derive judges from their stored `rawScanResult`.
 */
export async function unverifiedVirusScanCandidates(
  db: Kysely<DB>,
  { fileIds }: { fileIds?: number[] } = {}
) {
  let query = db
    .selectFrom('ModelFile')
    .select(['id', 'modelVersionId', 'rawScanResult'])
    .where('virusScanResult', '=', ScanResultCode.Pending)
    .where('pickleScanResult', '=', ScanResultCode.Success)
    .where('type', '<>', 'Training Data')
    .where(storedClamScanUnverified)
    .orderBy('id', 'asc');
  if (fileIds?.length) query = query.where('id', 'in', fileIds);
  return query.execute();
}
