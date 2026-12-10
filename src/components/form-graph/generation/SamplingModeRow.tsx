import { Checkbox, SegmentedControl, Stack } from '@mantine/core';
import { useState } from 'react';
import type { SamplingMode } from '@civitai/shared/basemodel2/model';
import { openResourceSelectModal } from '~/components/Dialog/triggers/resource-select';
import { ResourceSelectInput } from '~/components/generation_v2/inputs/ResourceSelectInput';
import type { ResourcesSamplingModeMeta } from '~/shared/form-graph/generation/sampling-mode';
import type { ResourceData } from '~/shared/form-graph/generation/defs';
import type { GenerationResource } from '~/shared/types/generation.types';
import { samplingModeLoraLabel, samplingModeName } from '~/shared/utils/lora-sampling-mode';
import { asResourceValue } from '~/shared/utils/resource.utils';

/**
 * Nothing is stored as a default: switching it on opens the picker, and the option is on once a
 * LoRA is chosen.
 */
export function SamplingModeRow({
  samplingMode,
  onChange,
}: {
  samplingMode: ResourcesSamplingModeMeta;
  onChange: (lora: ResourceData | undefined) => void;
}) {
  const modes = samplingMode.modes.map((m) => m.mode);
  const [chosen, setChosen] = useState<SamplingMode>(modes[0]);
  const mode = samplingMode.activeMode ?? (modes.includes(chosen) ? chosen : modes[0]);
  const label = modes.length === 1 ? samplingModeName(modes[0]) : 'Sampling mode';
  const loraLabel = samplingModeLoraLabel(mode);
  const options = { ...samplingMode.options, samplingModeOnly: mode };
  const enabled = !!samplingMode.active;
  const choose = () =>
    openResourceSelectModal({
      title: `Choose a ${loraLabel}`,
      options,
      selectSource: 'generation',
      onSelect: (resource) => onChange(asResourceValue(resource) as ResourceData),
    });
  return (
    <Stack gap={0} className="overflow-hidden rounded-md border border-gray-3 dark:border-dark-4">
      <Checkbox
        className="p-3"
        label={label}
        description={
          samplingMode.full
            ? `Remove a resource to make room for ${label}`
            : 'Fewer steps for faster, cheaper images, at some cost to quality'
        }
        checked={enabled}
        disabled={!enabled && samplingMode.full}
        onChange={(e) => (e.currentTarget.checked ? choose() : onChange(undefined))}
      />
      {modes.length > 1 && !enabled && (
        <SegmentedControl
          className="mx-3 mb-3"
          size="xs"
          data={modes.map((m) => ({ value: m, label: samplingModeName(m) }))}
          value={mode}
          onChange={(value) => setChosen(value as SamplingMode)}
        />
      )}
      {enabled && (
        <ResourceSelectInput
          flush
          value={samplingMode.active as GenerationResource}
          onChange={(next) => next && onChange(next as ResourceData)}
          buttonLabel={`Choose a ${loraLabel}`}
          modalTitle={`Choose a ${loraLabel}`}
          options={options}
          allowRemove={false}
          allowSwap
        />
      )}
    </Stack>
  );
}
