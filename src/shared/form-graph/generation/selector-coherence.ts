import type { RuleMap } from 'form-graph';
import { ecosystemByKey, getBaseModelsByEcosystemId } from '~/shared/constants/basemodel.constants';
import {
  getEcosystemsForWorkflow,
  getOutputTypeForWorkflow,
  workflowOptions,
} from '~/shared/generation/config/workflows';
import { resolveBaseModel } from '@civitai/shared/basemodel2';
import { familyKeyFor } from './base-model';
import { resolveCompatibleEcosystem } from './ecosystem-gates';

/**
 * The pure half of target-workflow selection: the workflow an
 * ecosystem lands on when the current one doesn't support it. Prefers a
 * workflow of the current output type, then the first compatible one in
 * picker order, then a media-type default.
 */
export function targetWorkflowForEcosystem(
  ecosystemKey: string,
  currentOutputType: string | undefined
): string {
  const targetEcosystemId = ecosystemByKey.get(ecosystemKey)?.id;

  const compatibleWorkflows = workflowOptions.filter((w) => {
    const ecosystemIds = getEcosystemsForWorkflow(w.id);
    return ecosystemIds.length > 0 && targetEcosystemId !== undefined
      ? ecosystemIds.includes(targetEcosystemId)
      : false;
  });

  if (currentOutputType) {
    const sameOutputType = compatibleWorkflows.find(
      (w) => getOutputTypeForWorkflow(w.id) === currentOutputType
    );
    if (sameOutputType) return sameOutputType.id;
  }
  if (compatibleWorkflows[0]) return compatibleWorkflows[0].id;

  const isVideoEcosystem =
    targetEcosystemId !== undefined &&
    getBaseModelsByEcosystemId(targetEcosystemId).some((m) =>
      Array.isArray(m.type) ? m.type.includes('video') : m.type === 'video'
    );
  return isVideoEcosystem ? 'txt2vid' : 'txt2img';
}

type SelectorState = { workflow?: string; baseModel?: string };

/** The family key of a selection, when it has an arm. */
function familyOf(baseModel: string | undefined): string | undefined {
  const family = familyKeyFor(baseModel);
  return family && ecosystemByKey.has(family) ? family : undefined;
}

/**
 * Selector coherence, owned by the GRAPH rather than UI handlers: a write
 * that would leave workflow/base model incompatible gets the other selector
 * retargeted in the SAME patch, before resolution — so the keyed ecosystem
 * branch can never see a value with no arm, whoever the writer is (picker,
 * preset, remix, handoff, test).
 *
 * Stored values always win when valid: each rule no-ops when the effective
 * pair is compatible (`resolveCompatibleEcosystem` returning the value
 * unchanged covers the wan-style workflow-group overrides too).
 *
 * Order matters: the base model rule runs first, so on a two-key write the
 * workflow rule sees the already-reconciled pair and stays out — the
 * base model gesture wins.
 */
/**
 * An ecosystem key written by older code and callers names a base model. Attached ahead of every
 * other rule, so a model rule in the same write sees the selection it names.
 */
export const legacySelectionRules: RuleMap<SelectorState> = {
  ecosystem: (value: string) => {
    const baseModel = resolveBaseModel(value);
    if (baseModel) return { baseModel };
  },
};

export const selectorCoherence: RuleMap<SelectorState> = {
  baseModel: (value: string, { next }) => {
    const family = familyOf(value);
    if (!family) return;
    const workflow = (next as SelectorState).workflow;
    if (workflow && resolveCompatibleEcosystem(workflow, family) === family) return;
    return {
      workflow: targetWorkflowForEcosystem(
        family,
        workflow ? getOutputTypeForWorkflow(workflow) : undefined
      ),
    };
  },
  workflow: (value: string, { state, next }) => {
    const ecosystem = familyOf((next as SelectorState).baseModel);
    if (!ecosystem) return;
    // Cross-output switches are handled by the per-output scoped buckets
    // (baseModel@image / baseModel@video remember the last choice); writing
    // here would clobber that memory with a stale value.
    if (getOutputTypeForWorkflow(value) !== (state as { output?: string }).output) return;
    // Standalone workflows have no base model field — a write would land at
    // the bare key and leak into every output type's fallback.
    if (getEcosystemsForWorkflow(value).length === 0) return;
    // Stickiness is the STORE's job now (adopted defaults — the displayed
    // value is already intent); this rule only redirects when the new
    // workflow genuinely can't serve the current ecosystem.
    const resolved = resolveCompatibleEcosystem(value, ecosystem);
    if (resolved !== ecosystem) return { baseModel: resolveBaseModel(resolved) };
  },
};
