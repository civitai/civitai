import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import {
  getOutputTypeForWorkflow,
  getWorkflowsForEcosystem,
  workflowOptions,
} from '~/shared/generation/config/workflows';
import {
  baseModelRecords,
  ecosystems,
  ecosystemSettings,
  getEcosystemSupport,
} from '~/shared/constants/basemodel.constants';
import type {
  OutputType,
  Sampling,
} from '../../../../packages/civitai-shared/src/catalogue/explicit/model';
import { getGenerationSettings } from '../../../../packages/civitai-shared/src/basemodel2';

const EXT = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
} as unknown as GenerationCtx;

/**
 * The steps and CFG sliders the generator shows today for a checkpoint of this base model, or
 * null where it shows neither. Undefined where the base model does not generate. A version id
 * reads a version filed under it instead of the default (a few-step build's).
 */
export function samplingFromGraph(
  baseModelName: string,
  versionId?: number
): Sampling | null | undefined {
  const b = baseModelRecords.find((r) => r.name === baseModelName);
  if (!b || b.disabled || !getEcosystemSupport(b.ecosystemId, 'generation')) return undefined;
  const eco = ecosystems.find((e) => e.id === b.ecosystemId)!;
  const flows = [eco.id, eco.parentEcosystemId]
    .filter((id): id is number => !!id)
    .flatMap((id) => getWorkflowsForEcosystem(id))
    .filter((w) => w.ecosystemIds.length);
  const flow = flows[0];
  if (!flow) return undefined;
  // The graphs pick sliders by version id: the base model's declared default where it has one.
  const modelId =
    versionId ??
    getGenerationSettings(b.name)?.defaultVersionId ??
    ecosystemSettings.find((s) => s.ecosystemId === b.ecosystemId)?.defaults?.model?.id ??
    1;
  const store = generationHub.createStore({ ext: EXT });
  store.set({
    workflow: flow.graphKey,
    ecosystem: eco.key,
    model: { id: modelId, baseModel: b.name, model: { id: 1, type: 'Checkpoint' } },
    prompt: 'x',
  } as never);
  const read = (key: 'steps' | 'cfgScale') => {
    const f = store.getField(key) as
      | { value: number; meta?: { min?: number; max?: number; step?: number } }
      | undefined;
    if (f?.meta?.min === undefined || f.meta.max === undefined) return undefined;
    return { min: f.meta.min, max: f.meta.max, default: f.value, step: f.meta.step ?? 1 };
  };
  const cfgScale = read('cfgScale');
  const steps = read('steps');
  if (!cfgScale && !steps) return null;
  return { ...(cfgScale && { cfgScale }), ...(steps && { steps }) };
}

/** The ecosystem key each output type's hub opens on, with nothing chosen yet. */
export function defaultsFromGraph(): Record<OutputType, string> {
  const read = (workflow: string) => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({ workflow, prompt: 'x' } as never);
    return (store.getField('ecosystem') as { value: string }).value;
  };
  const types: OutputType[] = ['image', 'video', 'audio', 'model3d'];
  return Object.fromEntries(
    types.map((type) => {
      const workflow = workflowOptions.find(
        (o) => o.ecosystemIds.length && getOutputTypeForWorkflow(o.graphKey) === type
      )!.graphKey;
      return [type, read(workflow)];
    })
  ) as Record<OutputType, string>;
}
