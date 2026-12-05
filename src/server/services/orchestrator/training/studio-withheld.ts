import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

export const studioWithheldWorkflowIdsSql = (
  userId: number,
  workflowIds: string[],
  { lockedOnly = false }: { lockedOnly?: boolean } = {}
) => Prisma.sql`
  WITH linked AS (
    SELECT m.meta->>'trainingStudioWorkflowId' AS "workflowId", m.status, m.mode, m."deletedBy",
      EXISTS (
        SELECT 1 FROM "ModelVersion" lv
        WHERE lv."modelId" = m.id AND (lv.flags & ${ModelVersionFlag.WeightsLocked}) <> 0
      ) AS locked
    FROM "Model" m
    WHERE m."userId" = ${userId}
      AND m.meta->>'trainingStudioWorkflowId' = ANY(${workflowIds}::text[])
    UNION ALL
    SELECT mv.meta->>'trainingWorkflowId', m.status, m.mode, m."deletedBy",
      (mv.flags & ${ModelVersionFlag.WeightsLocked}) <> 0
    FROM "Model" m JOIN "ModelVersion" mv ON mv."modelId" = m.id
    WHERE m."userId" = ${userId}
      AND mv.meta->>'trainingWorkflowId' = ANY(${workflowIds}::text[])
    UNION ALL
    SELECT mv.meta->>'trainingStudioWorkflowId', m.status, m.mode, m."deletedBy",
      (mv.flags & ${ModelVersionFlag.WeightsLocked}) <> 0
    FROM "Model" m JOIN "ModelVersion" mv ON mv."modelId" = m.id
    WHERE m."userId" = ${userId}
      AND mv.meta->>'trainingStudioWorkflowId' = ANY(${workflowIds}::text[])
    UNION ALL
    SELECT mf.metadata->'trainingResults'->>'workflowId', m.status, m.mode, m."deletedBy",
      (mv.flags & ${ModelVersionFlag.WeightsLocked}) <> 0
    FROM "Model" m
    JOIN "ModelVersion" mv ON mv."modelId" = m.id
    JOIN "ModelFile" mf ON mf."modelVersionId" = mv.id AND mf.type = 'Training Data'
    WHERE m."userId" = ${userId}
      AND mf.metadata->'trainingResults'->>'workflowId' = ANY(${workflowIds}::text[])
  )
  SELECT DISTINCT "workflowId" FROM linked
  WHERE locked
    OR (
      NOT ${lockedOnly}::boolean
      AND (
        mode::text = 'TakenDown'
        OR (status::text = 'Deleted' AND ("deletedBy" IS NULL OR "deletedBy" <> ${userId}))
      )
    )
`;

/**
 * Which of `workflowIds` trained a model of `userId`'s that is taken down, deleted by anyone but
 * its owner, or has a weights-locked version: the Training Studio withholds those runs' epochs.
 * `lockedOnly` (moderators) answers the lock alone, which binds moderators too. Resolved from the
 * model rows, never from the workflow's own metadata, which its owner can rewrite.
 */
export async function studioWithheldWorkflowIds(
  userId: number,
  workflowIds: string[],
  opts: { lockedOnly?: boolean } = {}
): Promise<string[]> {
  if (workflowIds.length === 0) return [];
  const rows = await dbWrite.$queryRaw<{ workflowId: string }[]>(
    studioWithheldWorkflowIdsSql(userId, workflowIds, opts)
  );
  return rows.map((r) => r.workflowId);
}
