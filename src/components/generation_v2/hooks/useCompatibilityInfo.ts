/**
 * useCompatibilityInfo
 *
 * Compatibility between workflows and the selected base model, for the soft indicators on
 * incompatible options and the switch a selection would trigger.
 */

import { useMemo } from 'react';
import { getBaseModel, getSurfaceBaseModels } from '@civitai/shared/basemodel2';
import { baseModelForSurface } from '~/store/surface-base-model.store';
import { targetWorkflowFor } from '~/shared/form-graph/generation/selector-coherence';
import {
  getOptionBaseModels,
  isStandaloneWorkflow,
  isWorkflowAvailableFor,
  optionOffers,
} from '~/shared/generation/config/workflow-availability';
import {
  getOutputTypeForWorkflow,
  workflowOptionById,
  workflowOptions,
} from '~/shared/generation/config/workflows';

export interface CompatibilityInfo {
  /**
   * Whether a workflow option suits the selected base model: a standalone workflow, one that
   * changes output type, or one the base model offers.
   */
  isWorkflowCompatible: (optionId: string) => boolean;
  /** Whether a surface offers the current workflow. */
  isSurfaceCompatible: (surfaceKey: string) => boolean;
  /** The workflow a surface would switch to. */
  getTargetWorkflowForSurface: (surfaceKey: string) => { id: string; label: string };
}

export function useCompatibilityInfo({
  workflow,
  baseModel,
}: {
  workflow: string | undefined;
  baseModel: string | undefined;
}): CompatibilityInfo {
  return useMemo(() => {
    const currentOutputType = workflow ? getOutputTypeForWorkflow(workflow) : undefined;
    const isListed = !!workflow && !isStandaloneWorkflow(workflow);

    const isWorkflowCompatible = (optionId: string) => {
      const option = workflowOptionById.get(optionId);
      if (!getOptionBaseModels(optionId) || !getBaseModel(baseModel)) return true;
      if (option && getOutputTypeForWorkflow(option.graphKey) !== currentOutputType) return true;
      return optionOffers(optionId, baseModel);
    };

    const isSurfaceCompatible = (surfaceKey: string) =>
      !isListed ||
      getSurfaceBaseModels(surfaceKey).some((b) => isWorkflowAvailableFor(workflow!, b));

    const getTargetWorkflowForSurface = (surfaceKey: string) => {
      const id = targetWorkflowFor(
        baseModelForSurface(surfaceKey, workflow) ?? surfaceKey,
        currentOutputType
      );
      return { id, label: workflowOptions.find((w) => w.id === id)?.label ?? id };
    };

    return { isWorkflowCompatible, isSurfaceCompatible, getTargetWorkflowForSurface };
  }, [workflow, baseModel]);
}
