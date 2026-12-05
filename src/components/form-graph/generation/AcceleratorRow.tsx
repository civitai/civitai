import { Checkbox, SegmentedControl, Stack } from '@mantine/core';
import { useState } from 'react';
import type { AcceleratorKind } from '@civitai/shared/basemodel2/model';
import { openResourceSelectModal } from '~/components/Dialog/triggers/resource-select';
import { ResourceSelectInput } from '~/components/generation_v2/inputs/ResourceSelectInput';
import type { ResourcesAcceleratorMeta } from '~/shared/form-graph/generation/accelerator';
import type { ResourceData } from '~/shared/form-graph/generation/defs';
import type { GenerationResource } from '~/shared/types/generation.types';
import { acceleratorLoraLabel, acceleratorName } from '~/shared/utils/lora-accelerator';
import { asResourceValue } from '~/shared/utils/resource.utils';

/**
 * Nothing is stored as a default: switching it on opens the picker, and the option is on once a
 * LoRA is chosen.
 */
export function AcceleratorRow({
  accelerator,
  onChange,
}: {
  accelerator: ResourcesAcceleratorMeta;
  onChange: (lora: ResourceData | undefined) => void;
}) {
  const kinds = accelerator.accelerators.map((a) => a.kind);
  const [chosen, setChosen] = useState<AcceleratorKind>(kinds[0]);
  const kind = accelerator.activeKind ?? (kinds.includes(chosen) ? chosen : kinds[0]);
  const label = kinds.length === 1 ? acceleratorName(kinds[0]) : 'Accelerator';
  const loraLabel = acceleratorLoraLabel(kind);
  const options = { ...accelerator.options, acceleratorOnly: kind };
  const enabled = !!accelerator.active;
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
          accelerator.full
            ? `Remove a resource to make room for ${label}`
            : 'Fewer steps for faster, cheaper images, at some cost to quality'
        }
        checked={enabled}
        disabled={!enabled && accelerator.full}
        onChange={(e) => (e.currentTarget.checked ? choose() : onChange(undefined))}
      />
      {kinds.length > 1 && !enabled && (
        <SegmentedControl
          className="mx-3 mb-3"
          size="xs"
          data={kinds.map((k) => ({ value: k, label: acceleratorName(k) }))}
          value={kind}
          onChange={(value) => setChosen(value as AcceleratorKind)}
        />
      )}
      {enabled && (
        <ResourceSelectInput
          flush
          value={accelerator.active as GenerationResource}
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
