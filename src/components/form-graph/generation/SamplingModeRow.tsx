import { Checkbox, SegmentedControl, Stack, Text } from '@mantine/core';
import { useState } from 'react';
import type { SamplingMode } from '@civitai/shared/basemodel2/model';
import { openResourceSelectModal } from '~/components/Dialog/triggers/resource-select';
import { useResourceData } from '~/components/generation_v2/inputs/ResourceDataProvider';
import { ResourceSelectInput } from '~/components/generation_v2/inputs/ResourceSelectInput';
import {
  samplingModeLoraToAdd,
  type ResourcesSamplingModeMeta,
} from '~/shared/form-graph/generation/sampling-mode';
import type { ResourceData } from '~/shared/form-graph/generation/defs';
import type { GenerationResource } from '~/shared/types/generation.types';
import { samplingModeLoraLabel, samplingModeName } from '~/shared/utils/lora-sampling-mode';
import { asResourceValue } from '~/shared/utils/resource.utils';

/**
 * Switching Turbo on adds the checkpoint's remembered pick, else its default; if that can't be
 * generated with, the base model's default. With none usable, and for the other modes, it opens
 * the picker. The option is on once a LoRA is chosen.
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

  const pick = mode === 'turbo' ? samplingMode.turboPick : undefined;
  const { data: hydrated, isLoading } = useResourceData(pick?.id);
  const fallback = samplingMode.turboDefault;
  const needsFallback = !!pick && !isLoading && (!hydrated || hydrated.canGenerate === false);
  const { data: fallbackHydrated, isLoading: fallbackLoading } = useResourceData(
    needsFallback && fallback && fallback.id !== pick?.id ? fallback.id : undefined
  );
  const toAdd = pick
    ? samplingModeLoraToAdd({
        pick,
        hydrated,
        loading: isLoading || fallbackLoading,
        fallback,
        fallbackHydrated,
      })
    : undefined;
  const lora = toAdd && 'lora' in toAdd ? toAdd.lora : undefined;

  const choose = () =>
    openResourceSelectModal({
      title: `Choose a ${loraLabel}`,
      options,
      selectSource: 'generation',
      onSelect: (resource) => onChange(asResourceValue(resource) as ResourceData),
    });
  const switchOn = () => (lora ? onChange(lora) : choose());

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
        disabled={!enabled && (samplingMode.full || toAdd?.status === 'loading')}
        onChange={(e) => (e.currentTarget.checked ? switchOn() : onChange(undefined))}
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
      {enabled && toAdd?.status === 'fallback' && samplingMode.active?.id !== pick?.id && (
        <Text size="xs" c="yellow.6" className="px-3 pb-3">
          Your {loraLabel} isn&apos;t available right now, so {label} uses the default one.
        </Text>
      )}
    </Stack>
  );
}
