import type { RuleMap } from 'form-graph';
import { getBaseModelMediaType, resolveBaseModel } from '@civitai/shared/basemodel2';
import {
  getDefaultBaseModelForWorkflow,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import { getOutputTypeForWorkflow, workflowOptions } from '~/shared/generation/config/workflows';
import { resolveCompatibleBaseModel } from './surface-gates';

/** A workflow with a base model list, not a standalone one (upscale, background removal, …). */
const isListed = (workflow: string) => getDefaultBaseModelForWorkflow(workflow) !== undefined;

/**
 * The pure half of target-workflow selection: the workflow a base model lands on when the current
 * one doesn't offer it. Prefers a workflow of the current output type, then the first it offers in
 * picker order, then a media-type default.
 */
export function targetWorkflowFor(
  baseModel: string,
  currentOutputType: string | undefined
): string {
  const offered = workflowOptions.filter(
    (w) => isListed(w.id) && isWorkflowAvailableFor(w.id, baseModel)
  );
  if (currentOutputType) {
    const sameOutputType = offered.find(
      (w) => getOutputTypeForWorkflow(w.id) === currentOutputType
    );
    if (sameOutputType) return sameOutputType.id;
  }
  if (offered[0]) return offered[0].id;
  return getBaseModelMediaType(baseModel) === 'video' ? 'txt2vid' : 'txt2img';
}

type SelectorState = { workflow?: string; baseModel?: string };

/**
 * Selector coherence, owned by the GRAPH rather than UI handlers: a write
 * that would leave workflow/base model incompatible gets the other selector
 * retargeted in the SAME patch, before resolution — so the keyed surface
 * branch can never see a value with no arm, whoever the writer is (picker,
 * preset, remix, handoff, test).
 *
 * Stored values always win when valid: each rule no-ops when the pair is compatible.
 *
 * Order matters: the base model rule runs first, so on a two-key write the
 * workflow rule sees the already-reconciled pair and stays out — the
 * base model gesture wins.
 */
export const selectorCoherence: RuleMap<SelectorState> = {
  // An older ecosystem key written as `baseModel` is read as its base model here too; the field's
  // `correct` rewrites the value itself.
  baseModel: (value: string, { next }) => {
    const baseModel = resolveBaseModel(value);
    if (!baseModel) return;
    const workflow = (next as SelectorState).workflow;
    if (workflow && isWorkflowAvailableFor(workflow, baseModel)) return;
    return {
      workflow: targetWorkflowFor(
        baseModel,
        workflow ? getOutputTypeForWorkflow(workflow) : undefined
      ),
    };
  },
  workflow: (value: string, { state, next }) => {
    const baseModel = resolveBaseModel((next as SelectorState).baseModel);
    if (!baseModel) return;
    // Cross-output switches are handled by the per-output scoped buckets
    // (baseModel@image / baseModel@video remember the last choice); writing
    // here would clobber that memory with a stale value.
    if (getOutputTypeForWorkflow(value) !== (state as { output?: string }).output) return;
    // Standalone workflows have no base model field — a write would land at
    // the bare key and leak into every output type's fallback.
    if (!isListed(value)) return;
    // Stickiness is the STORE's job now (adopted defaults — the displayed
    // value is already intent); this rule only redirects when the new
    // workflow genuinely can't serve the current base model.
    const resolved = resolveCompatibleBaseModel(value, baseModel, []);
    if (resolved !== baseModel) return { baseModel: resolved };
  },
};
