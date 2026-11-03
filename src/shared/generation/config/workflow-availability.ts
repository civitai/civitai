/**
 * Which workflows a base model offers, over workflow-base-models.ts. Keyed by base model key,
 * these replace the ecosystem-keyed availability functions in workflows.ts as the generator
 * moves onto base models (docs/catalogue-integration-plan.md, step 7).
 */
import { catalogue, getBaseModel } from '@civitai/shared/basemodel2';
import { workflowBaseModelIds } from './workflow-base-models';
import {
  workflowConfigByKey,
  workflowGroups,
  workflowOptions,
  type WorkflowOption,
} from './workflows';

/** The workflow's own list and its aliases'; undefined for a standalone workflow. */
function listFor(workflowId: string): number[] | undefined {
  const lists = Object.entries(workflowBaseModelIds)
    .filter(([id]) => id === workflowId || id.startsWith(`${workflowId}#`))
    .flatMap(([, ids]) => ids);
  return lists.length ? lists : undefined;
}

/** Replaces `isWorkflowAvailable`. A standalone workflow is available to every base model. */
export function isWorkflowAvailableFor(workflowId: string, baseModelKey: string): boolean {
  if (!workflowConfigByKey.get(workflowId)) return false;
  const list = listFor(workflowId);
  const b = getBaseModel(baseModelKey);
  return !list || (!!b && list.includes(b.id));
}

/** The workflow options a base model offers. Replaces `getWorkflowsForEcosystem`. */
export function getWorkflowsFor(baseModelKey: string, modelVersionId?: number): WorkflowOption[] {
  const b = getBaseModel(baseModelKey);
  return workflowOptions.filter((w) => {
    if (workflowConfigByKey.get(w.graphKey)?.hidden) return false;
    const list = workflowBaseModelIds[w.id];
    if (!list) return true;
    if (!b || !list.includes(b.id)) return false;
    return !(modelVersionId && w.excludeModelVersionIds?.includes(modelVersionId));
  });
}

/** The base model a workflow opens on: its list's first. Replaces `getDefaultEcosystemForWorkflow`. */
export function getDefaultBaseModelForWorkflow(workflowId: string): string | undefined {
  const id = listFor(workflowId)?.[0];
  return id === undefined ? undefined : catalogue.baseModel(id).key;
}

/**
 * The segmented control's modes for a workflow on a base model, where it has two or more.
 * Replaces `getWorkflowModes`.
 */
export function getWorkflowModesFor(
  workflowId: string,
  baseModelKey: string,
  modelVersionId?: number
): { label: string; value: string; description?: string }[] {
  const resolvedId = workflowConfigByKey.get(workflowId)?.variantOf ?? workflowId;
  const group = workflowGroups.find((g) => g.workflows.includes(resolvedId));
  const b = getBaseModel(baseModelKey);
  if (!group || !b) return [];
  const modes = group.workflows
    .filter((w) => isWorkflowAvailableFor(w, baseModelKey))
    .filter(
      (w) =>
        !modelVersionId ||
        !workflowConfigByKey.get(w)?.excludeModelVersionIds?.includes(modelVersionId)
    )
    .map((w) => {
      const config = workflowConfigByKey.get(w);
      return {
        label: config?.modeLabel ?? config?.label ?? w,
        value: w,
        description: config?.description,
      };
    });
  return modes.length > 1 ? modes : [];
}
