/**
 * CompatibilityConfirmModal
 *
 * A confirmation modal shown when the user picks a workflow the selected base model doesn't
 * offer: it lists the surfaces that do.
 */

import { useState, useMemo } from 'react';
import { Badge, Button, Modal, Paper, Stack, Text } from '@mantine/core';
import clsx from 'clsx';

import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { workflowOptionById } from '~/shared/generation/config/workflows';
import { isWorkflowAvailableFor } from '~/shared/generation/config/workflow-availability';
import {
  getGenerationSettings,
  getSurface,
  getSurfaceKeyFor,
  getSurfaces,
} from '@civitai/shared/basemodel2';
import { baseModelForSurface } from '~/store/surface-base-model.store';
import { ResourceItemContent } from '~/components/generation_v2/inputs/ResourceItemContent';
import { ResidencyBatchProvider } from '~/components/ResourceLoad/ResourceResidency';
import { getLastUsedCheckpointIdFor } from '~/components/Generation/form-helpers';
import { useResourceDataStore } from '~/store/resource-data.store';

// =============================================================================
// Types
// =============================================================================

export type PendingChange = {
  value: string;
  /** Workflow option ID (e.g., 'img2vid#0' for aliases) */
  optionId: string;
  currentBaseModel: string;
  /** Surfaces offering the selected workflow */
  compatibleSurfaces: string[];
  /** Pre-selected base model (from last-used or default) */
  defaultBaseModel: string;
  /** Whether the current base model is incompatible with the selected workflow */
  incompatible?: boolean;
};

export interface CompatibilityConfirmModalProps {
  pendingChange: PendingChange;
  onConfirm: (baseModel?: string) => void;
}

type SurfaceOption = { key: string; label: string; baseModel: string };

function getSurfaceOptions(
  surfaces: string[],
  defaultBaseModel: string,
  workflow: string
): SurfaceOption[] {
  const preferred = getSurfaceKeyFor(defaultBaseModel);
  const options = surfaces.flatMap((key) => {
    const surface = getSurface(key);
    const baseModel = key === preferred ? defaultBaseModel : baseModelForSurface(key, workflow);
    return surface && baseModel ? [{ key, label: surface.name, baseModel }] : [];
  });
  return [
    ...options.filter((o) => o.key === preferred),
    ...options.filter((o) => o.key !== preferred),
  ];
}

// =============================================================================
// Dialog Store Component (used internally)
// =============================================================================

function CompatibilityConfirmModalContent({
  pendingChange,
  onConfirm,
}: CompatibilityConfirmModalProps) {
  const dialog = useDialogContext();

  const options = useMemo(
    () =>
      getSurfaceOptions(
        pendingChange.compatibleSurfaces,
        pendingChange.defaultBaseModel,
        pendingChange.value
      ),
    [pendingChange]
  );

  // Read from the global resource cache — resources are pre-fetched at GenerationTabs mount
  const storeResources = useResourceDataStore((state) => state.resources);

  // Version ID to show per surface: the last-used one once loaded, else the default
  const versionIdByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const option of options) {
      const lastUsedId = getLastUsedCheckpointIdFor(option.key);
      const defaultId = getGenerationSettings(option.baseModel)?.defaultVersionId;
      if (lastUsedId && storeResources.has(lastUsedId)) map.set(option.key, lastUsedId);
      else if (defaultId) map.set(option.key, defaultId);
    }
    return map;
  }, [options, storeResources]);

  const [selectedKey, setSelectedKey] = useState(() => options[0]?.key ?? '');

  // Use optionId for alias-aware lookup like "First/Last Frame"
  const workflowLabel =
    workflowOptionById.get(pendingChange.optionId)?.label ?? pendingChange.value;
  const currentLabel =
    getSurface(getSurfaceKeyFor(pendingChange.currentBaseModel) ?? '')?.name ??
    pendingChange.currentBaseModel;

  const handleConfirm = () => {
    onConfirm(options.find((o) => o.key === selectedKey)?.baseModel);
    dialog.onClose();
  };

  return (
    <Modal
      {...dialog}
      onClose={dialog.onClose}
      title={pendingChange.incompatible ? 'Change base model?' : 'Select base model'}
      size="sm"
      centered
      styles={{ content: { maxHeight: '85vh', display: 'flex', flexDirection: 'column' } }}
      classNames={{ body: 'p-0' }}
    >
      <Stack gap="md" pb="xs" px="md">
        {pendingChange.incompatible && (
          <Text size="sm">
            <strong>{workflowLabel}</strong> is not available for <strong>{currentLabel}</strong>.
            Select a compatible base model:
          </Text>
        )}

        <ResidencyBatchProvider modelVersionIds={[...versionIdByKey.values()]}>
          <Stack gap="xs">
            {options.map((option) => {
              const versionId = versionIdByKey.get(option.key);
              const resource = versionId ? storeResources.get(versionId) : undefined;
              const sharedClasses = clsx(
                'cursor-pointer rounded-sm border border-solid',
                selectedKey === option.key
                  ? 'border-blue-5 bg-blue-1 dark:bg-blue-9/20'
                  : 'border-gray-3 hover:bg-gray-0 dark:border-dark-4 dark:hover:bg-dark-6'
              );

              return (
                <Paper
                  key={option.key}
                  p={resource ? 'xs' : 'sm'}
                  className={sharedClasses}
                  onClick={() => setSelectedKey(option.key)}
                >
                  {resource ? (
                    <ResourceItemContent
                      resource={resource}
                      showLink={false}
                      showStrength={false}
                      actions={
                        <Badge size="xs" variant="light" color="gray" className="shrink-0">
                          {option.label}
                        </Badge>
                      }
                    />
                  ) : (
                    <Text size="sm" fw={500}>
                      {option.label}
                    </Text>
                  )}
                </Paper>
              );
            })}
          </Stack>
        </ResidencyBatchProvider>
      </Stack>

      <Paper className="sticky bottom-0 flex justify-end gap-3 p-3">
        <Button variant="default" onClick={dialog.onClose}>
          Cancel
        </Button>
        <Button onClick={handleConfirm}>Continue</Button>
      </Paper>
    </Modal>
  );
}

// =============================================================================
// Trigger Function
// =============================================================================

/**
 * Opens the compatibility confirmation modal via dialogStore.
 * This ensures proper z-index stacking when opened from other modals.
 *
 * With a single compatible surface there is nothing to choose, so it confirms directly.
 */
export function openCompatibilityConfirmModal(props: CompatibilityConfirmModalProps) {
  const { pendingChange, onConfirm } = props;

  if (pendingChange.compatibleSurfaces.length === 1) {
    onConfirm(pendingChange.defaultBaseModel);
    return;
  }

  dialogStore.trigger({
    id: 'compatibility-confirm',
    component: CompatibilityConfirmModalContent,
    props,
  });
}

/**
 * Builds the PendingChange for a workflow: the surfaces offering it, and a default base model.
 *
 * @param workflowId - The target workflow graph key
 * @param currentBaseModel - The selected base model, which doesn't offer it
 * @param optionId - Workflow option ID (e.g., 'img2vid#0' for aliases). Defaults to workflowId.
 * @param defaultBaseModel - Override the default. If omitted, the first compatible surface's.
 */
export function buildWorkflowPendingChange({
  workflowId,
  currentBaseModel,
  optionId,
  defaultBaseModel,
}: {
  workflowId: string;
  currentBaseModel: string;
  optionId?: string;
  defaultBaseModel?: string;
}): PendingChange {
  const compatibleSurfaces = getSurfaces()
    .filter((s) => s.baseModels.some((b) => isWorkflowAvailableFor(workflowId, b)))
    .map((s) => s.key);
  return {
    value: workflowId,
    optionId: optionId ?? workflowId,
    currentBaseModel,
    compatibleSurfaces,
    defaultBaseModel:
      defaultBaseModel ??
      (compatibleSurfaces[0] && baseModelForSurface(compatibleSurfaces[0], workflowId)) ??
      '',
  };
}
