import type { ComboboxProps } from '@mantine/core';
import {
  Anchor,
  Badge,
  CloseButton,
  Group,
  MultiSelect,
  Paper,
  Stack,
  TagsInput,
  Text,
} from '@mantine/core';
import { useMemo } from 'react';
import { getBaseModelName, getBaseModelSelectData } from '@civitai/shared/basemodel2';
import { NextLink } from '~/components/NextLink/NextLink';
import { ecosystemByKey, ecosystems } from '~/shared/constants/basemodel.constants';
import { workflowConfigByKey } from '~/shared/generation/config/workflows';
import { chunkIds } from '~/utils/array-helpers';
import { trpc } from '~/utils/trpc';

/** Parse a TagsInput value (strings) into positive integers; returns the bad entries separately. */
export function parseIds(values: string[] | undefined): { ids: number[]; invalid: string[] } {
  const ids: number[] = [];
  const invalid: string[] = [];
  for (const raw of values ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const n = Number(trimmed);
    if (Number.isInteger(n) && n > 0) ids.push(n);
    else invalid.push(raw);
  }
  return { ids: Array.from(new Set(ids)), invalid };
}

/** Strip empty / whitespace-only entries and dedupe — keeps free-form keys as-is. */
export function normalizeKeys(values: string[] | undefined): string[] {
  return Array.from(
    new Set((values ?? []).map((v) => v.trim()).filter((v): v is string => v.length > 0))
  );
}

type Targets = {
  baseModels?: string[];
  ecosystems: string[];
  workflows: string[];
  modelVersionIds: (string | number)[];
};

// getModelVersionsByIdsInput caps `ids` at 50.
const VERSION_LOOKUP_CHUNK = 50;

function useVersionDetails(ids: number[]) {
  const fingerprint = ids.join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- ids is rebuilt each render; compare by value
  const chunks = useMemo(() => chunkIds(ids, VERSION_LOOKUP_CHUNK), [fingerprint]);
  const queries = trpc.useQueries((t) =>
    chunks.map((chunk) => t.modelVersion.getVersionsByIds({ ids: chunk }))
  );
  const byId = new Map(queries.flatMap((q) => q.data ?? []).map((v) => [v.id, v]));
  return {
    byId,
    isLoading: queries.some((q) => q.isLoading),
    isError: queries.some((q) => q.isError),
  };
}

/** Each version as a one-line card: base model, model name (linked), version name. */
function VersionList({ ids, onRemove }: { ids: number[]; onRemove?: (id: number) => void }) {
  const { byId, isLoading, isError } = useVersionDetails(ids);

  return (
    <div className="flex min-w-0 flex-1 flex-wrap gap-1">
      {ids.map((id) => {
        const version = byId.get(id);
        return (
          <Paper
            key={id}
            withBorder
            radius="sm"
            px={6}
            py={2}
            className="flex min-w-0 max-w-full items-center gap-1.5"
          >
            {version ? (
              <>
                <Badge size="xs" variant="light" tt="none" fw={500} className="shrink-0">
                  {version.baseModel}
                </Badge>
                <Anchor
                  component={NextLink}
                  href={`/models/${version.modelId}?modelVersionId=${id}`}
                  target="_blank"
                  size="xs"
                  fw={600}
                  className="min-w-0 truncate"
                >
                  {version.modelName}
                </Anchor>
                <Text size="xs" c="dimmed" truncate="end" className="min-w-0">
                  {version.name}
                </Text>
              </>
            ) : (
              <Text size="xs" c={isLoading || isError ? 'dimmed' : 'red'}>
                {isLoading ? 'Loading…' : isError ? 'Lookup failed' : 'Version not found'}
              </Text>
            )}
            <Text size="xs" c="dimmed" className="shrink-0">
              #{id}
            </Text>
            {onRemove && (
              <CloseButton
                size="xs"
                className="-mr-1 shrink-0"
                aria-label={`Remove version ${id}`}
                onClick={() => onRemove(id)}
              />
            )}
          </Paper>
        );
      })}
    </div>
  );
}

const targetBadges = (values: string[]) =>
  values.map((value) => (
    <Badge key={value} size="sm" variant="default" tt="none" fw={500}>
      {value}
    </Badge>
  ));

/** Every target, grouped by kind and named, for a read-only card. */
export function TargetDetails({
  baseModels = [],
  ecosystems,
  workflows,
  modelVersionIds,
  emptyText,
}: Targets & { emptyText: string }) {
  const groups = [
    {
      label: 'Base models',
      count: baseModels.length,
      content: targetBadges(baseModels.map(getBaseModelName)),
    },
    {
      label: 'Ecosystems',
      count: ecosystems.length,
      content: targetBadges(ecosystems.map((key) => ecosystemByKey.get(key)?.displayName ?? key)),
    },
    {
      label: 'Workflows',
      count: workflows.length,
      content: targetBadges(workflows.map((key) => workflowConfigByKey.get(key)?.label ?? key)),
    },
    {
      label: 'Versions',
      count: modelVersionIds.length,
      content: <VersionList ids={modelVersionIds.map(Number)} />,
    },
  ].filter((group) => group.count);

  if (!groups.length)
    return (
      <Text size="xs" c="dimmed" fs="italic">
        {emptyText}
      </Text>
    );

  return (
    <Stack gap={4}>
      {groups.map((group) => (
        <Group key={group.label} gap={4} wrap="wrap" align="flex-start">
          <Text size="xs" c="dimmed" w={72} className="shrink-0">
            {group.label}
          </Text>
          {group.content}
        </Group>
      ))}
    </Stack>
  );
}

const ECOSYSTEM_SUGGESTIONS = [...ecosystems]
  .sort((a, b) => a.sortOrder - b.sortOrder)
  .map((e) => e.key);

const renderEcosystemOption = ({ option }: { option: { value: string } }) => {
  const eco = ecosystemByKey.get(option.value);
  if (!eco) return option.value;
  return (
    <span>
      <Text span fw={500}>
        {eco.displayName}
      </Text>{' '}
      <Text span c="dimmed" size="xs">
        ({option.value})
      </Text>
    </span>
  );
};

/**
 * Workflow options by name (stored by key). A key already saved but no longer in
 * the config stays listed, so it remains visible and removable.
 */
function useWorkflowOptions(attachedKeys: string[]) {
  const fingerprint = attachedKeys.join(',');
  return useMemo(() => {
    const labelByKey = new Map<string, string>();
    for (const [key, config] of workflowConfigByKey) labelByKey.set(key, config.label ?? key);
    for (const key of attachedKeys) if (!labelByKey.has(key)) labelByKey.set(key, key);
    return [...labelByKey.entries()]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- attachedKeys is rebuilt each render; compare by value
  }, [fingerprint]);
}

export type TargetValues = {
  /** Set to pick base models in place of ecosystems. */
  baseModels?: string[];
  ecosystems: string[];
  workflows: string[];
  modelVersionIds: string[];
};

/** Base model options by surface; a key already saved but no longer listed stays, to be removed. */
function useBaseModelOptions(attachedKeys: string[]) {
  const fingerprint = attachedKeys.join(',');
  return useMemo(() => {
    const groups = getBaseModelSelectData();
    const listed = new Set(groups.flatMap((g) => g.items.map((i) => i.value)));
    const unlisted = attachedKeys.filter((key) => !listed.has(key));
    return unlisted.length
      ? [
          ...groups,
          { group: 'Not listed', items: unlisted.map((value) => ({ value, label: value })) },
        ]
      : groups;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- attachedKeys is rebuilt each render; compare by value
  }, [fingerprint]);
}

export function TargetInputs({
  value,
  onChange,
  versionIdsDescription,
  comboboxProps,
}: {
  value: TargetValues;
  onChange: (patch: Partial<TargetValues>) => void;
  versionIdsDescription?: string;
  comboboxProps?: ComboboxProps;
}) {
  const workflowOptions = useWorkflowOptions(value.workflows);
  const baseModelOptions = useBaseModelOptions(value.baseModels ?? []);
  const versionIds = parseIds(value.modelVersionIds).ids;

  return (
    <>
      {value.baseModels ? (
        <MultiSelect
          label="Base models"
          placeholder="Pick a base model…"
          data={baseModelOptions}
          value={value.baseModels}
          onChange={(v) => onChange({ baseModels: v })}
          searchable
          clearable
          comboboxProps={comboboxProps}
        />
      ) : (
        <TagsInput
          label="Ecosystems"
          placeholder="Pick or type an ecosystem key…"
          data={ECOSYSTEM_SUGGESTIONS}
          renderOption={renderEcosystemOption}
          value={value.ecosystems}
          onChange={(v) => onChange({ ecosystems: v })}
          splitChars={[',', ' ']}
          acceptValueOnBlur
          clearable
          comboboxProps={comboboxProps}
        />
      )}
      <MultiSelect
        label="Workflows"
        placeholder="Pick a workflow…"
        data={workflowOptions}
        value={value.workflows}
        onChange={(v) => onChange({ workflows: v })}
        searchable
        clearable
        comboboxProps={comboboxProps}
      />
      <TagsInput
        label="Model version IDs"
        description={versionIdsDescription}
        placeholder="e.g. 12345"
        value={value.modelVersionIds}
        onChange={(v) => onChange({ modelVersionIds: v })}
        splitChars={[',', ' ']}
        clearable
      />
      {versionIds.length > 0 && (
        <VersionList
          ids={versionIds}
          onRemove={(id) =>
            onChange({
              modelVersionIds: value.modelVersionIds.filter((raw) => Number(raw.trim()) !== id),
            })
          }
        />
      )}
    </>
  );
}
