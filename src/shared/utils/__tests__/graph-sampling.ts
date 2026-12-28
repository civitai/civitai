import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';
import {
  getDefaultBaseModelForWorkflow,
  getWorkflowsFor,
} from '~/shared/generation/config/workflow-availability';
import type { Sampling } from '../../../../packages/civitai-shared/src/catalogue/explicit/model';
import {
  getBaseModel,
  getGenerationSettings,
  getSurfaceFor,
  isSupported,
} from '../../../../packages/civitai-shared/src/basemodel2';

const EXT = {
  limits: { maxQuantity: 8, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
} as unknown as GenerationCtx;

/**
 * The steps and CFG sliders the generator shows for a checkpoint of this base model, or
 * null where it shows neither (or offers no workflow to show them in, as Ideogram 4.0). Undefined
 * where the base model does not generate. A version id reads a version filed under it instead of
 * the default (a few-step build's).
 */
export function samplingFromGraph(
  baseModelName: string,
  versionId?: number
): Sampling | null | undefined {
  if (!getBaseModel(baseModelName) || !isSupported(baseModelName, 'generation')) return undefined;
  const flows = getWorkflowsFor(baseModelName).filter((w) => getDefaultBaseModelForWorkflow(w.id));
  if (!flows.length) return null;
  // The graphs pick sliders by version id: the base model's declared default where it has one.
  const modelId =
    versionId ??
    getGenerationSettings(baseModelName)?.defaultVersionId ??
    getGenerationSettings(getSurfaceFor(baseModelName)?.defaultBaseModel ?? '')?.defaultVersionId ??
    1;
  const storeFor = (graphKey: string) => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({
      workflow: graphKey,
      baseModel: baseModelName,
      model: { id: modelId, baseModel: baseModelName, model: { id: 1, type: 'Checkpoint' } },
      prompt: 'x',
    } as never);
    return store;
  };
  // A workflow may swap the checkpoint for another (Fibo 2.0's text to image takes Edit Turbo back
  // to Dev), so the sliders are read where the checkpoint stays.
  const keepsModel = (store: ReturnType<typeof storeFor>) =>
    (store.getField('model')?.value as { id?: number } | undefined)?.id === modelId;
  const stores = flows.map((w) => storeFor(w.graphKey));
  const store = stores.find(keepsModel) ?? stores[0];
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
