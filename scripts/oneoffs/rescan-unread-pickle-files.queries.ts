import { Prisma, type PrismaClient } from '@prisma/client';
import type { ModelType } from '~/shared/utils/prisma/enums';
import type { FileState } from './rescan-unread-pickle-files.lib';

type Db = Pick<PrismaClient, '$queryRaw'>;

// Safetensors and GGUF honestly read no pickle; 'null' is a file with no recorded format.
const PICKLE_CAPABLE_FORMATS = ['PickleTensor', 'pt', 'Diffusers', 'Other', 'null'];

export type Row = {
  id: number;
  name: string;
  type: string;
  url: string;
  sizeKB: number;
  modelVersionId: number;
  baseModel: string;
  modelId: number;
  modelType: ModelType;
  priorResult: 'parseError' | 'skipped' | 'clean' | 'scanned0';
};

/** The orchestrator's pickle step read nothing in `mf`: it skipped the format, could not parse it, or
 *  found no file to read. Keep in step with pickleUnreadReason in model-file-scan.service.ts. */
const STEP_READ_NOTHING = Prisma.sql`(mf."rawScanResult"->'steps'->1->>'$type' = 'modelPickleScan'
          AND (mf."rawScanResult"->'steps'->1->'output'->>'status' = 'parseError'
            OR (mf."rawScanResult"->'steps'->1->'output'->>'status' LIKE 'skipped%'
              AND mf."rawScanResult"->'steps'->1->'output'->>'status' NOT IN ('skippedSafetensors', 'skippedGguf'))
            OR (mf."rawScanResult"->'steps'->1->'output'->>'status' = 'clean'
              AND coalesce(mf."rawScanResult"->'steps'->1->'output'->>'scannedFileCount', '0') = '0'
              AND coalesce(mf."rawScanResult"->'steps'->1->'output'->>'output', '') NOT SIMILAR TO '%Scanned files: [1-9]%')))`;

/** One page of the files the run would rescan, by id after `afterId`. */
export function selectPage(
  db: Db,
  {
    afterId,
    fileTypes,
    fileIds,
    inFlightSince,
    includeZip = false,
    page,
  }: {
    afterId: number;
    fileTypes: string[];
    fileIds?: number[];
    inFlightSince: Date;
    includeZip?: boolean;
    page: number;
  }
) {
  return db.$queryRaw<Row[]>`
    SELECT mf.id, mf.name, mf.type, mf.url, mf."sizeKB", mv.id AS "modelVersionId", mv."baseModel",
      m.id AS "modelId", m.type AS "modelType",
      CASE WHEN mf."rawScanResult"->'steps'->1->>'$type' = 'modelPickleScan' THEN
        CASE mf."rawScanResult"->'steps'->1->'output'->>'status'
          WHEN 'parseError' THEN 'parseError' WHEN 'clean' THEN 'clean' ELSE 'skipped' END
        ELSE 'scanned0' END AS "priorResult"
    FROM "ModelFile" mf
    JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE mf.id > ${afterId}
      AND (mf.type IN (${Prisma.join(fileTypes)})
        ${
          includeZip
            ? Prisma.sql`OR (mf.type = 'Archive' AND lower(mf.name) LIKE '%.zip')`
            : Prisma.empty
        })
      AND mf."pickleScanResult" = 'Success'
      AND (
        (mf."rawScanResult"->>'picklescanOutput' LIKE '%Scanned files: 0%'
          AND coalesce(mf.metadata->>'format', 'null') IN (${Prisma.join(PICKLE_CAPABLE_FORMATS)}))
        OR (${STEP_READ_NOTHING}
          ${
            includeZip
              ? Prisma.empty
              : Prisma.sql`AND (mf."rawScanResult"->'steps'->1->'output'->>'status' <> 'clean'
            OR lower(mf.name) NOT LIKE '%.zip')`
          })
      )
      AND mf.exists IS NOT FALSE
      AND (mf."scanRequestedAt" IS NULL OR mf."scanRequestedAt" < ${inFlightSince})
      ${fileIds?.length ? Prisma.sql`AND mf.id IN (${Prisma.join(fileIds)})` : Prisma.empty}
    ORDER BY mf.id
    LIMIT ${page}`;
}

/** What each file's row says now, by id; a deleted file has no entry. */
export async function readStates(db: Db, fileIds: number[], page = 1000) {
  const states = new Map<number, FileState>();
  for (let i = 0; i < fileIds.length; i += page) {
    const rows = await db.$queryRaw<
      {
        id: number;
        pickle: string;
        virus: string;
        raw: string | null;
        unread: boolean;
        requested: Date | null;
      }[]
    >`
      SELECT mf.id, mf."pickleScanResult" AS pickle, mf."virusScanResult" AS virus,
        md5(mf."rawScanResult"::text) AS raw, coalesce(${STEP_READ_NOTHING}, false) AS unread,
        mf."scanRequestedAt" AS requested
      FROM "ModelFile" mf WHERE mf.id = ANY(${fileIds.slice(i, i + page)}::int[])`;
    for (const { id, requested, ...r } of rows)
      states.set(id, { ...r, scanRequestedAt: requested?.toISOString() ?? null });
  }
  return states;
}
