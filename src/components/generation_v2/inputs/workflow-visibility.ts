import { useMemo } from 'react';

import { useGenerationConfig } from '~/components/ImageGeneration/GenerationForm/generation.utils';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import {
  filterWorkflowsByFeatureFlags,
  getAllWorkflowsGrouped,
} from '~/shared/generation/config/workflows';
import { filterWorkflowsByHiddenBaseModels } from '~/shared/generation/config/workflow-availability';
import { mergeGateStates, rulesToStates, type GateItemState } from '~/shared/generation/gates';

/**
 * Who may see which workflow. Mirrors the server-side resolver, so a gate rule
 * or a feature flag cannot be honoured in the picker and ignored on submit.
 */

/**
 * Workflows grouped by output category, with the two list-level filters
 * applied: options whose base models are ALL hidden by a gate rule, and
 * options behind a feature flag this user does not have.
 */
export function useAvailableWorkflowGroups() {
  const { gateRules } = useGenerationConfig();
  const features = useFeatureFlags();

  return useMemo(() => {
    const hiddenBaseModels = new Set<string>();
    for (const [key, rule] of rulesToStates(gateRules).baseModels)
      if (rule.state === 'hidden') hiddenBaseModels.add(key);

    return filterWorkflowsByFeatureFlags(
      filterWorkflowsByHiddenBaseModels(getAllWorkflowsGrouped(), hiddenBaseModels),
      features as unknown as Record<string, boolean | undefined>
    );
  }, [gateRules, features]);
}

/**
 * Per-workflow gate state, keyed by graphKey. Mirrors the workflow node's
 * resolver so client and server agree: `hidden` keys drop out of the list
 * entirely, the rest carry a state a row renders as a badge or an upsell.
 */
export function useWorkflowGateStates() {
  const { gateRules } = useGenerationConfig();

  return useMemo(() => {
    const { hidden, states } = mergeGateStates(undefined, rulesToStates(gateRules).workflows);
    return {
      hiddenSet: new Set(hidden),
      stateMap: new Map<string, GateItemState>(states.map((s) => [s.key, s])),
    };
  }, [gateRules]);
}
