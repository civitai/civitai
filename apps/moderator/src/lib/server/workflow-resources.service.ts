import { modelVersionUrl } from '$lib/entity-url';
import { civitaiLinkUrl } from './civitai-url';
import { resolveModelVersions } from './model-versions.queries';
import type { GeneratedWorkflow } from './user-workflows.service';

/** A failed lookup leaves the resources unnamed rather than failing the page: the ids are still there
 *  to act on. */
export async function nameWorkflowResources(
  workflows: GeneratedWorkflow[]
): Promise<GeneratedWorkflow[]> {
  const ids = workflows.flatMap((w) =>
    w.resources.map((r) => r.versionId).filter((id) => id !== null)
  );
  if (ids.length === 0) return workflows;
  const byId = await resolveModelVersions(ids);
  const base = civitaiLinkUrl();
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
          url: modelVersionUrl(base, row.modelId, row.modelVersionId),
        },
      };
    }),
  }));
}
