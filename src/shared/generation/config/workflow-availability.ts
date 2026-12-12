/**
 * Which workflows a base model offers, over workflow-base-models.ts. Keyed by base model key,
 * these replace the ecosystem-keyed availability functions in workflows.ts as the generator
 * moves onto base models (docs/catalogue-integration-plan.md, step 7).
 */
import {
  catalogue,
  getBaseModel,
  getSurfaceBaseModels,
  resolveBaseModel,
} from '@civitai/shared/basemodel2';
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

/** A workflow every base model offers: neither it nor an alias of it lists base models. */
export function isStandaloneWorkflow(workflowId: string): boolean {
  return listFor(workflowId) === undefined;
}

/** The base models one workflow option lists, in its order; undefined for a standalone option. */
export function getOptionBaseModels(optionId: string): string[] | undefined {
  return workflowBaseModelIds[optionId]?.map((id) => catalogue.baseModel(id).key);
}

/** The base models a workflow lists, in its order (its default first); none for a standalone one. */
export function getBaseModelsForWorkflow(workflowId: string): string[] {
  return (listFor(workflowId) ?? []).map((id) => catalogue.baseModel(id).key);
}

/** Replaces `isWorkflowAvailable`. A standalone workflow is available to every base model. */
export function isWorkflowAvailableFor(workflowId: string, baseModelKey: string): boolean {
  if (!workflowConfigByKey.get(workflowId)) return false;
  const list = listFor(workflowId);
  const b = getBaseModel(baseModelKey);
  return !list || (!!b && list.includes(b.id));
}

/**
 * The base model picking a surface selects: the user's last used there, else the surface's
 * default, else its first base model; each only where it offers the workflow. Falls back to the
 * default when none does.
 */
export function pickSurfaceBaseModel(
  surface: string,
  workflow?: string,
  lastUsed?: string
): string | undefined {
  const members = getSurfaceBaseModels(surface);
  const fallback = resolveBaseModel(surface);
  const listed = !!workflow && !isStandaloneWorkflow(workflow);
  return (
    [lastUsed, fallback, ...members].find(
      (b) => !!b && members.includes(b) && (!listed || isWorkflowAvailableFor(workflow!, b))
    ) ?? fallback
  );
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

/** Drops the workflow options every base model of which is hidden. */
export function filterWorkflowsByHiddenBaseModels<T extends { workflows: WorkflowOption[] }>(
  grouped: T[],
  hidden: ReadonlySet<string>
): T[] {
  if (hidden.size === 0) return grouped;
  return grouped.map((group) => ({
    ...group,
    workflows: group.workflows.filter((w) => {
      const ids = workflowBaseModelIds[w.id];
      return !ids || ids.some((id) => !hidden.has(catalogue.baseModel(id).key));
    }),
  }));
}

/** Whether a workflow option, an alias included, offers the base model. */
export function optionOffers(optionId: string, baseModelKey: string | undefined): boolean {
  const b = getBaseModel(baseModelKey);
  return !!b && !!workflowBaseModelIds[optionId]?.includes(b.id);
}

/**
 * A workflow's label for a base model: the option offering it, which can name the workflow
 * differently, else the workflow's own.
 */
export function getWorkflowLabelFor(
  graphKey: string,
  baseModelKey?: string,
  modelVersionId?: number
): string {
  const match = workflowOptions.find(
    (o) =>
      o.graphKey === graphKey &&
      optionOffers(o.id, baseModelKey) &&
      !(modelVersionId && o.excludeModelVersionIds?.includes(modelVersionId))
  );
  return match?.label ?? workflowConfigByKey.get(graphKey)?.label ?? graphKey;
}
