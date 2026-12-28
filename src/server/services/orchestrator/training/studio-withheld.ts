import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { lockedTrainingWorkflowIds } from '~/server/services/weights-lock.service';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

export const studioWithheldWorkflowIdsSql = (userId: number, workflowIds: string[]) => Prisma.sql`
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
    OR mode::text = 'TakenDown'
    OR (status::text = 'Deleted' AND ("deletedBy" IS NULL OR "deletedBy" <> ${userId}))
`;

/**
 * Which of `workflowIds` trained a model of `userId`'s that is taken down or deleted by anyone but its
 * owner, or trained a weights-locked version whoever owns it now: the Training Studio withholds those
 * runs' epochs. `lockedOnly` (moderators) answers the lock alone, which binds moderators too.
 * Resolved from the model rows, never from the workflow's own metadata, which its owner can rewrite.
 * If the locked set can't be read, every run asked about is withheld.
 */
export async function studioWithheldWorkflowIds(
  userId: number,
  workflowIds: string[],
  opts: { lockedOnly?: boolean } = {}
): Promise<string[]> {
  if (workflowIds.length === 0) return [];
  const locked = await studioLockedWorkflowIds(workflowIds);
  if (opts.lockedOnly) return locked;
  const rows = await dbWrite.$queryRaw<{ workflowId: string }[]>(
    studioWithheldWorkflowIdsSql(userId, workflowIds)
  );
  return [...new Set([...locked, ...rows.map((r) => r.workflowId)])];
}

/** Which of `workflowIds` trained a weights-locked version, whoever owns it now; all of them if that can't be read. */
export async function studioLockedWorkflowIds(workflowIds: string[]): Promise<string[]> {
  try {
    return await lockedTrainingWorkflowIds(workflowIds);
  } catch (e) {
    logToAxiom({
      name: 'weights-locked-workflows-unavailable',
      type: 'error',
      message: (e as Error).message,
    });
    return workflowIds;
  }
}
