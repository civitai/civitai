import { Prisma, type PrismaClient } from '@prisma/client';
import type { ModelType } from '~/shared/utils/prisma/enums';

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
        OR (mf."rawScanResult"->'steps'->1->>'$type' = 'modelPickleScan'
          AND (mf."rawScanResult"->'steps'->1->'output'->>'status' = 'parseError'
            OR (mf."rawScanResult"->'steps'->1->'output'->>'status' LIKE 'skipped%'
              AND mf."rawScanResult"->'steps'->1->'output'->>'status' NOT IN ('skippedSafetensors', 'skippedGguf'))
            OR (mf."rawScanResult"->'steps'->1->'output'->>'status' = 'clean'
              ${includeZip ? Prisma.empty : Prisma.sql`AND lower(mf.name) NOT LIKE '%.zip'`}
              AND coalesce(mf."rawScanResult"->'steps'->1->'output'->>'scannedFileCount', '0') = '0'
              AND coalesce(mf."rawScanResult"->'steps'->1->'output'->>'output', '') NOT SIMILAR TO '%Scanned files: [1-9]%')))
      )
      AND mf.exists IS NOT FALSE
      AND (mf."scanRequestedAt" IS NULL OR mf."scanRequestedAt" < ${inFlightSince})
      ${fileIds?.length ? Prisma.sql`AND mf.id IN (${Prisma.join(fileIds)})` : Prisma.empty}
    ORDER BY mf.id
    LIMIT ${page}`;
}
