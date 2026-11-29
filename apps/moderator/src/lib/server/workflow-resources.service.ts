import { modelVersionUrl } from '$lib/entity-url';
import { civitaiLinkUrl } from './civitai-url';
import { dbRead } from './db';
import type { GeneratedWorkflow } from './user-workflows.service';

/**
 * Names the resources of every workflow on one page with a single query. The workflow stores only
 * version ids, so without this a moderator reads a list of numbers. A failed lookup leaves the
 * resources unnamed rather than failing the page: the ids are still there to act on.
 */
export async function nameWorkflowResources(
  workflows: GeneratedWorkflow[]
): Promise<GeneratedWorkflow[]> {
  const ids = [
    ...new Set(
      workflows.flatMap((w) => w.resources.map((r) => r.versionId).filter((id) => id !== null))
    ),
  ];
  if (ids.length === 0) return workflows;

  let rows: { id: number; versionName: string; modelId: number; modelName: string }[];
  try {
    rows = await dbRead
      .selectFrom('ModelVersion as mv')
      .innerJoin('Model as m', 'm.id', 'mv.modelId')
      .select(['mv.id', 'mv.name as versionName', 'm.id as modelId', 'm.name as modelName'])
      .where('mv.id', 'in', ids)
      .execute();
  } catch (e) {
    console.error('[user-workflows] resource name lookup failed', e);
    return workflows;
  }

  const base = civitaiLinkUrl();
  const byId = new Map(rows.map((r) => [r.id, r]));
  return workflows.map((w) => ({
    ...w,
    resources: w.resources.map((r) => {
      const row = r.versionId === null ? undefined : byId.get(r.versionId);
      if (!row) return r;
      return {
        ...r,
        model: {
          id: row.modelId,
          name: row.modelName,
          versionName: row.versionName,
          url: modelVersionUrl(base, row.modelId, row.id),
        },
      };
    }),
  }));
}
