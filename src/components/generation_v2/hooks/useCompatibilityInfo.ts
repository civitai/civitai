/**
 * useCompatibilityInfo
 *
 * Compatibility between workflows and the selected base model, for the soft indicators on
 * incompatible options and the switch a selection would trigger.
 */

import { useMemo } from 'react';
import { getBaseModel, getSurfaceBaseModels, resolveBaseModel } from '@civitai/shared/basemodel2';
import { targetWorkflowFor } from '~/shared/form-graph/generation/selector-coherence';
import {
  getDefaultBaseModelForWorkflow,
  isWorkflowAvailableFor,
} from '~/shared/generation/config/workflow-availability';
import { workflowBaseModelIds } from '~/shared/generation/config/workflow-base-models';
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
    const isListed = !!workflow && getDefaultBaseModelForWorkflow(workflow) !== undefined;
    const baseModelId = getBaseModel(baseModel)?.id;

    const isWorkflowCompatible = (optionId: string) => {
      const option = workflowOptionById.get(optionId);
      const list = workflowBaseModelIds[optionId];
      if (!list || baseModelId === undefined) return true;
      if (option && getOutputTypeForWorkflow(option.graphKey) !== currentOutputType) return true;
      return list.includes(baseModelId);
    };

    const isSurfaceCompatible = (surfaceKey: string) =>
      !isListed ||
      getSurfaceBaseModels(surfaceKey).some((b) => isWorkflowAvailableFor(workflow!, b));

    const getTargetWorkflowForSurface = (surfaceKey: string) => {
      const id = targetWorkflowFor(resolveBaseModel(surfaceKey) ?? surfaceKey, currentOutputType);
      return { id, label: workflowOptions.find((w) => w.id === id)?.label ?? id };
    };

    return { isWorkflowCompatible, isSurfaceCompatible, getTargetWorkflowForSurface };
  }, [workflow, baseModel]);
}
