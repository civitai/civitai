import type { PrismaClient } from '@prisma/client';
import type { ModelType } from '~/shared/utils/prisma/enums';
import type { Hold } from './maintenance-rescan.lib';

type Db = Pick<PrismaClient, '$queryRaw'>;

export type RunFileRow = {
  id: number;
  type: string;
  url: string;
  exists: boolean | null;
  modelVersionId: number;
  baseModel: string;
  versionStatus: string;
  modelId: number;
  modelType: ModelType;
  modelStatus: string;
  ownerId: number;
};

/** The files of the run, never a held version's: the version hold is applied here, the file hold in JS. */
export const selectRunFiles = (db: Db, fileIds: number[], heldVersionIds: number[]) =>
  db.$queryRaw<RunFileRow[]>`
    SELECT mf.id, mf.type, mf.url, mf.exists, mv.id AS "modelVersionId", mv."baseModel",
      mv.status AS "versionStatus", m.id AS "modelId", m.type AS "modelType",
      m.status AS "modelStatus", m."userId" AS "ownerId"
    FROM "ModelFile" mf
    JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE mf.id = ANY(${fileIds}::int[])
      AND mf."modelVersionId" <> ALL(${heldVersionIds}::int[])`;

export async function countHeldVersionFiles(db: Db, fileIds: number[], heldVersionIds: number[]) {
  const [{ count }] = await db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM "ModelFile"
    WHERE id = ANY(${fileIds}::int[]) AND "modelVersionId" = ANY(${heldVersionIds}::int[])`;
  return count;
}

/** Hold ids with no row in their table: most likely a typo, or a file id listed as a version. */
export async function unmatchedHoldIds(db: Db, hold: Hold): Promise<Hold> {
  const versions = await db.$queryRaw<{ id: number }[]>`
    SELECT h.id FROM unnest(${hold.versionIds}::int[]) AS h(id)
    WHERE NOT EXISTS (SELECT 1 FROM "ModelVersion" mv WHERE mv.id = h.id)`;
  const files = await db.$queryRaw<{ id: number }[]>`
    SELECT h.id FROM unnest(${hold.fileIds}::int[]) AS h(id)
    WHERE NOT EXISTS (SELECT 1 FROM "ModelFile" mf WHERE mf.id = h.id)`;
  return { versionIds: versions.map((r) => r.id), fileIds: files.map((r) => r.id) };
}
