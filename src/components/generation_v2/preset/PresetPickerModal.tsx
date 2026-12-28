import { useMemo, useState } from 'react';
import {
  Badge,
  Group,
  Loader,
  Modal,
  ScrollArea,
  Select,
  Stack,
  Text,
  UnstyledButton,
} from '@mantine/core';

import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { applyPreset } from '~/components/generation_v2/preset/applyPreset';
import { constants } from '~/server/common/constants';
import { getSurface, getSurfaces } from '@civitai/shared/basemodel2';
import { presetSurfaceOf } from '~/shared/form-graph/generation/base-model';
import {
  getDefaultBaseModelForWorkflow,
  getWorkflowsFor,
} from '~/shared/generation/config/workflow-availability';
import { useGenerationPresetStore, type PresetValues } from '~/store/generation-preset.store';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

const SYSTEM_USER_ID = constants.system.user.id;

export function PresetPickerModal() {
  const dialog = useDialogContext();
  const currentSurface = useGenerationPresetStore((s) => s.bridge.surface);

  // The surfaces the base model picker offers: one of their base models has a workflow of its own.
  const surfaceItems = useMemo(
    () =>
      getSurfaces().filter((surface) =>
        surface.baseModels.some((b) =>
          getWorkflowsFor(b).some((w) => getDefaultBaseModelForWorkflow(w.id))
        )
      ),
    []
  );

  const [selectedSurface, setSelectedSurface] = useState<string | null>(
    () => useGenerationPresetStore.getState().bridge.surface
  );

  const selectData = useMemo(
    () => surfaceItems.map((item) => ({ value: item.key, label: item.name })),
    [surfaceItems]
  );

  // `getAvailable` returns the user's own presets plus curated system presets.
  // System presets sort first because the server orders by `userId asc`.
  const presetsQuery = trpc.generationPreset.getAvailable.useQuery();
  const presets = useMemo(() => presetsQuery.data ?? [], [presetsQuery.data]);

  const filteredPresets = useMemo(() => {
    if (!selectedSurface) return presets;
    return presets.filter((p) => presetSurfaceOf(p) === selectedSurface);
  }, [presets, selectedSurface]);

  const handleLoad = (preset: {
    id: number;
    name: string;
    userId: number;
    values: PresetValues;
  }) => {
    applyPreset(preset)
      .then(() => dialog.onClose())
      .catch((err: Error) => showErrorNotification({ title: 'Failed to load preset', error: err }));
  };

  return (
    <Modal
      opened={dialog.opened}
      closeOnEscape={dialog.closeOnEscape}
      onClose={dialog.onClose}
      title="Presets"
      size="md"
      zIndex={dialog.zIndex}
    >
      <Stack gap="sm">
        <Group gap="xs" align="center" wrap="nowrap">
          <Text size="sm" fw={500} className="shrink-0">
            Filter by base model
          </Text>
          <Select
            placeholder="All base models"
            data={selectData}
            value={selectedSurface}
            onChange={setSelectedSurface}
            searchable
            clearable
            comboboxProps={{ withinPortal: true }}
            className="flex-1"
          />
        </Group>

        {presetsQuery.isLoading ? (
          <Group justify="center" py="lg">
            <Loader />
          </Group>
        ) : filteredPresets.length === 0 ? (
          <Text size="sm" c="dimmed" ta="center" py="lg">
            {presets.length === 0
              ? "You haven't saved any presets yet."
              : 'No presets match the selected filters.'}
          </Text>
        ) : (
          <ScrollArea.Autosize mah={400}>
            <Stack gap="xs">
              {filteredPresets.map((p) => {
                const isSystem = p.userId === SYSTEM_USER_ID;
                return (
                  <UnstyledButton
                    key={p.id}
                    onClick={() =>
                      handleLoad({
                        id: p.id,
                        name: p.name,
                        userId: p.userId,
                        values: p.values as PresetValues,
                      })
                    }
                    className="rounded border border-gray-3 px-3 py-2 hover:bg-gray-0 dark:border-dark-4 dark:hover:bg-dark-6"
                  >
                    <Group justify="space-between" wrap="nowrap" gap="sm">
                      <div className="min-w-0 flex-1">
                        <Group gap={6} wrap="nowrap" align="center">
                          <Text size="sm" fw={500} lineClamp={1}>
                            {p.name}
                          </Text>
                          {isSystem && (
                            <Badge size="xs" color="blue" variant="filled">
                              System
                            </Badge>
                          )}
                        </Group>
                        {p.description && (
                          <Text size="xs" c="dimmed" lineClamp={1}>
                            {p.description}
                          </Text>
                        )}
                      </div>
                      <Badge
                        size="xs"
                        variant={presetSurfaceOf(p) === currentSurface ? 'light' : 'outline'}
                        color={presetSurfaceOf(p) === currentSurface ? 'blue' : 'gray'}
                      >
                        {getSurface(presetSurfaceOf(p))?.name ?? p.ecosystem}
                      </Badge>
                    </Group>
                  </UnstyledButton>
                );
              })}
            </Stack>
          </ScrollArea.Autosize>
        )}
      </Stack>
    </Modal>
  );
}
