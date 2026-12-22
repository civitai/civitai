import { Badge, Button, Input, UnstyledButton } from '@mantine/core';
import { Menu, Tooltip } from '~/components/MantineOverlays';
import { showNotification } from '@mantine/notifications';
import { IconSparkles } from '@tabler/icons-react';
import clsx from 'clsx';
import { ChoiceGroup } from '~/libs/form/components/ChoiceGroup';
import { choiceIdleClass } from '~/libs/form/components/choice-styles';
import { useCallback, useEffect, useMemo } from 'react';
import type { ReactNode } from 'react';
import { GenerationSetupModel } from '~/components/generation_v2/GenerationLayout';
import type { ResourceSelectInputProps } from '~/components/generation_v2/inputs/ResourceSelectInput';
import { ResourceSelectInput } from '~/components/generation_v2/inputs/ResourceSelectInput';

import { asResourceValue } from '~/shared/utils/resource.utils';
import { openResourceSelectModal } from '~/components/Dialog/triggers/resource-select';
import type { PromptEnhanceImage } from '~/components/Generation/PromptEnhance/promptEnhanceStore';
import { triggerPromptEnhance } from '~/components/Generation/PromptEnhance/triggerPromptEnhance';
import { InfoPopover } from '~/components/InfoPopover/InfoPopover';
import { useResourceDataContext } from '~/components/generation_v2/inputs/ResourceDataProvider';
import {
  getAllVersionIds,
  type VersionGroup,
  type VersionOption,
} from '~/shared/form-graph/generation/checkpoint';
import type { ResourceData } from '~/shared/generation/values';
import type { SnippetsValue } from '~/shared/form-graph/generation/defs';
import type { GenerationResource } from '~/shared/types/generation.types';
import { trpc } from '~/utils/trpc';

import type { GenerationStore } from './store';

/**
 * Helpers ported from generation_v2's GenerationForm-local components, on the
 * form-graph store. Same rendering, different state source.
 */

export function ControllerLabel({
  label,
  info,
  required,
}: {
  label: React.ReactNode;
  info?: string;
  required?: boolean;
}) {
  if (!info) return <Input.Label required={required}>{label}</Input.Label>;
  return (
    <div className="flex items-center gap-1">
      <Input.Label>{label}</Input.Label>
      <InfoPopover size="xs" iconProps={{ size: 14 }}>
        {info}
      </InfoPopover>
      {required && <span className="text-red-5">*</span>}
    </div>
  );
}

/** A prompt label with the Enhance button on its right, shown once the prompt has text. */
export function PromptLabel({
  store,
  prompt,
  ...labelProps
}: React.ComponentProps<typeof ControllerLabel> & {
  store: GenerationStore;
  prompt: string | undefined;
}) {
  return (
    <div className="flex w-full items-center justify-between gap-2">
      <ControllerLabel {...labelProps} />
      {prompt && (
        <Button
          variant="subtle"
          size="compact-xs"
          leftSection={<IconSparkles size={14} />}
          onClick={() => {
            const snap = store.getSnapshot().state as {
              baseModel?: string;
              negativePrompt?: string;
              resources?: ResourceData[];
              snippets?: SnippetsValue;
              images?: PromptEnhanceImage[];
            };
            triggerPromptEnhance(
              {
                prompt,
                negativePrompt: snap.negativePrompt,
                // The enhancement API's `ecosystem`: the server reads a base model there too.
                ecosystem: snap.baseModel ?? '',
                resources: snap.resources,
                snippetTargets: snap.snippets?.targets,
                images: snap.images,
              },
              (workflow) => store.set({ workflow })
            );
          }}
        >
          Enhance
        </Button>
      )}
    </div>
  );
}

/** Path through a VersionGroup tree matching a model ID, root to leaf. */
function findModelPath(group: VersionGroup, modelId: number): VersionOption[] | null {
  for (const opt of group.options) {
    if (opt.children) {
      const subPath = findModelPath(opt.children, modelId);
      if (subPath) return [opt, ...subPath];
    } else if (opt.value === modelId) {
      return [opt];
    }
  }
  return null;
}

function VersionLevelDropdown({
  group,
  selectedValue,
  onChange,
}: {
  group: VersionGroup;
  selectedValue: number | undefined;
  onChange: (id: number) => void;
}) {
  const selected = group.options.find((o) => o.value === selectedValue);
  return (
    <Menu position="bottom-start" withinPortal>
      <Tooltip label={group.label} position="top" withArrow disabled={!group.label}>
        <Menu.Target>
          <UnstyledButton
            className={clsx(
              'flex items-center gap-1.5 rounded-md px-3 py-2 text-xs font-semibold',
              choiceIdleClass
            )}
          >
            {selected?.label ?? group.label ?? 'Version'}
          </UnstyledButton>
        </Menu.Target>
      </Tooltip>
      <Menu.Dropdown>
        {group.options.map((option) => (
          <Menu.Item
            key={option.value}
            onClick={() => onChange(option.value)}
            className={clsx(selectedValue === option.value && 'bg-blue-5/10 dark:bg-blue-8/20')}
          >
            {option.label}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}

const isVersionNew = (o: VersionOption) => !!o.newUntil && Date.now() < o.newUntil.getTime();

/**
 * Hierarchical version selector — parent levels as compact dropdowns, leaf as
 * a button group. Registers every version id with ResourceDataProvider for
 * batch hydration.
 */
export function VersionGroupSelector({
  versions,
  modelId,
  onChange,
}: {
  versions: VersionGroup;
  modelId: number | undefined;
  onChange: (value: { id: number }) => void;
}) {
  const allIds = useMemo(() => getAllVersionIds(versions), [versions]);
  const { registerResourceId, unregisterResourceId, getResourceData } = useResourceDataContext();

  useEffect(() => {
    if (allIds.size === 0) return;
    allIds.forEach(registerResourceId);
    return () => {
      allIds.forEach(unregisterResourceId);
    };
  }, [allIds, registerResourceId, unregisterResourceId]);

  const handleChange = useCallback(
    (id: number) => {
      const resourceData = getResourceData(id);
      onChange(resourceData ? asResourceValue(resourceData) : { id });
    },
    [getResourceData, onChange]
  );

  if (!modelId || allIds.size <= 1) return null;

  // A model outside the group (a swapped-in checkpoint) leaves nothing selected but keeps the
  // selector, so the way back to an official version stays on screen.
  const path = findModelPath(versions, modelId);

  const levels: Array<{ group: VersionGroup; selectedValue: number | undefined }> = [];
  let currentGroup: VersionGroup | undefined = versions;
  let pathIdx = 0;
  while (currentGroup && currentGroup.options.length > 0) {
    const selected: VersionOption | undefined = path?.[pathIdx];
    levels.push({ group: currentGroup, selectedValue: selected?.value });
    currentGroup = selected?.children;
    pathIdx++;
  }

  const last = levels[levels.length - 1];
  const leaf = last && !last.group.options.some((o) => o.children) ? last : undefined;
  const parentLevels = leaf ? levels.slice(0, -1) : levels;

  return (
    <div className="flex items-center gap-1">
      {parentLevels.map((level, i) => (
        <VersionLevelDropdown
          key={level.group.label ?? i}
          group={level.group}
          selectedValue={level.selectedValue}
          onChange={handleChange}
        />
      ))}
      {leaf && (
        <ChoiceGroup
          className="flex-1"
          dynamicColumns={6}
          value={leaf.selectedValue?.toString() ?? ''}
          onChange={(v) => handleChange(Number(v))}
          data={leaf.group.options.map((o) => ({
            label: isVersionNew(o) ? (
              <span className="inline-flex items-center gap-1">
                {o.label}
                <Badge size="xs" color="green" variant="filled" radius="sm">
                  New
                </Badge>
              </span>
            ) : (
              o.label
            ),
            value: o.value.toString(),
          }))}
        />
      )}
    </div>
  );
}

/** The wildcard-set add/remove flow, against the form-graph store. */
export function useWildcardHandlers(store: GenerationStore) {
  const loadFromModelVersion = trpc.wildcardSet.loadFromModelVersion.useMutation();

  const readSnippets = () => (store.getSnapshot().state as { snippets?: SnippetsValue }).snippets;

  const removeWildcardSet = useCallback(
    (id: number) => {
      const current = readSnippets();
      if (!current) return;
      store.set({
        snippets: { ...current, wildcardSetIds: current.wildcardSetIds.filter((x) => x !== id) },
      });
    },
    [store] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const addWildcardSet = useCallback(() => {
    const addOne = async (resource: GenerationResource) => {
      try {
        const result = await loadFromModelVersion.mutateAsync({ modelVersionId: resource.id });
        const current = readSnippets() ?? {
          wildcardSetIds: [],
          mode: 'random' as const,
          batchCount: 1,
          targets: {},
        };
        if (current.wildcardSetIds.includes(result.wildcardSetId)) return;
        store.set({
          snippets: {
            ...current,
            wildcardSetIds: [...current.wildcardSetIds, result.wildcardSetId],
          },
        });
        if (result.invalidated) {
          showNotification({
            title: 'Wildcard set added with warnings',
            message: result.reason ?? 'The set was added but its content is currently invalidated.',
            color: 'yellow',
          });
        }
      } catch (e) {
        showNotification({
          title: 'Could not add wildcard set',
          message: e instanceof Error ? e.message : String(e),
          color: 'red',
        });
      }
    };

    openResourceSelectModal({
      title: 'Add wildcard set',
      selectSource: 'addResource',
      options: { resources: [{ type: 'Wildcards' }] },
      onSelect: addOne,
      // Sequential: keeps pick order, and each first pick imports the set server-side.
      onSelectMultiple: async (resources) => {
        for (const resource of resources) await addOne(resource);
      },
    });
  }, [store, loadFromModelVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  return { removeWildcardSet, addWildcardSet, isAdding: loadFromModelVersion.isPending };
}

/**
 * A form's model, with its version fields as `children` under it, drawn into the model card under
 * the ecosystem.
 */
export function ModelCardInput({
  children,
  ...props
}: ResourceSelectInputProps & { children?: ReactNode }) {
  return (
    <GenerationSetupModel>
      <ResourceSelectInput {...props} flush />
      <div className="flex flex-col gap-2 px-2 pb-2 empty:hidden">{children}</div>
    </GenerationSetupModel>
  );
}

/** A form's version field with no model (3D's engine version), in the model card under the ecosystem. */
export function ModelCardSection({ children }: { children: ReactNode }) {
  return (
    <GenerationSetupModel>
      <div className="flex flex-col gap-2 p-2 empty:hidden">{children}</div>
    </GenerationSetupModel>
  );
}
