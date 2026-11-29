import { Autocomplete, Badge, Card, Loader, Portal, Stack, Text } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { IconSearch, IconX } from '@tabler/icons-react';
import { uniqBy } from 'lodash-es';
import { useMemo, useRef, useState } from 'react';
import { VirtualGrid } from '~/components/VirtualGrid/VirtualGrid';
import { useHiddenPreferencesData, useToggleHiddenPreferences } from '~/hooks/hidden-preferences';
import { getTagDisplayName, hiddenTagLabel } from '~/libs/tags';
import { TagSort } from '~/server/common/enums';
import { trpc } from '~/utils/trpc';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { SettingsSection } from '~/components/Account/SettingsLayout';

export function HiddenTagsSection({
  withTitle = true,
  flat,
}: {
  withTitle?: boolean;
  flat?: boolean;
}) {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const [debouncedSearch] = useDebouncedValue(search, 300);

  const tags = useHiddenPreferencesData().hiddenTags;
  const hiddenTags = useMemo(() => {
    const uniqueTags = uniqBy(
      tags.filter((x) => x.hidden && !x.parentId),
      'id'
    );

    return uniqueTags;
  }, [tags]);

  const { data, isLoading } = trpc.tag.getAll.useQuery({
    // entityType: ['Model'],
    query: debouncedSearch.toLowerCase().trim(),
    sort: TagSort.MostHidden,
    includeModerationAliases: true,
  });
  const modelTags =
    data?.items
      .filter((x) => !hiddenTags.some((y) => y.id === x.id))
      .map(({ id, name }) => ({ id, name, value: hiddenTagLabel(name) })) ?? [];

  const toggleHiddenMutation = useToggleHiddenPreferences();

  const handleToggleBlockedTag = async (tag: { id: number; name: string }) => {
    await toggleHiddenMutation.mutateAsync({ kind: 'tag', data: [tag] });
    setSearch('');
  };

  const searchField = (
    <Autocomplete
      name="tag"
      ref={searchInputRef}
      placeholder="Search tags to hide"
      data={modelTags}
      value={search}
      onChange={setSearch}
      leftSection={isLoading ? <Loader size="xs" /> : <IconSearch size={14} />}
      onOptionSubmit={(value: string) => {
        const record = modelTags.find((x) => x.value === value);
        if (!record) return;
        handleToggleBlockedTag({ id: record.id, name: record.name });
        searchInputRef.current?.focus();
      }}
      limit={10}
    />
  );

  if (flat)
    return (
      <SettingsSection
        title="Hidden tags"
        description="Content with these tags is hidden from you."
      >
        <div className="flex flex-col gap-3">
          {searchField}
          <VirtualGrid
            items={hiddenTags}
            render={TagBadge}
            getKey={getId}
            maxHeight={250}
            gap={4}
            columnWidth={140}
            maxColumnCount={4}
            estimateRowHeight={20}
          />
        </div>
      </SettingsSection>
    );

  return (
    <Card withBorder>
      {withTitle && (
        <Card.Section withBorder inheritPadding py="xs">
          <Text fw={500}>Hidden Tags</Text>
        </Card.Section>
      )}
      <Card.Section withBorder style={{ marginTop: -1 }}>
        <Autocomplete
          name="tag"
          ref={searchInputRef}
          placeholder="Search tags to hide"
          data={modelTags}
          value={search}
          onChange={setSearch}
          leftSection={isLoading ? <Loader size="xs" /> : <IconSearch size={14} />}
          onOptionSubmit={(value: string) => {
            const record = modelTags.find((x) => x.value === value);
            if (!record) return;
            handleToggleBlockedTag({ id: record.id, name: record.name });
            searchInputRef.current?.focus();
          }}
          variant="unstyled"
          style={{
            zIndex: 400,
          }}
          limit={10}
        />
      </Card.Section>
      <Card.Section inheritPadding py="md">
        <Stack gap={5}>
          <VirtualGrid
            items={hiddenTags}
            render={TagBadge}
            getKey={getId}
            maxHeight={250}
            gap={4}
            columnWidth={140}
            maxColumnCount={4}
            estimateRowHeight={20}
          />
          <Text c="dimmed" size="xs">
            {`We'll hide content with these tags throughout the site.`}
          </Text>
        </Stack>
      </Card.Section>
    </Card>
  );
}

function TagBadge({ data, width }: { data: { id: number; name: string }; width: number }) {
  const toggleHiddenMutation = useToggleHiddenPreferences();

  const handleToggleBlocked = async (tag: { id: number; name: string }) => {
    await toggleHiddenMutation.mutateAsync({ kind: 'tag', data: [tag] });
  };

  return (
    <Badge
      key={data.id}
      style={{ paddingRight: 3 }}
      w={width}
      rightSection={
        <LegacyActionIcon
          size="xs"
          color="blue"
          radius="xl"
          variant="transparent"
          onClick={() => handleToggleBlocked(data)}
        >
          <IconX size={10} />
        </LegacyActionIcon>
      }
    >
      {data.name ? chipLabel(data.name) : '[deleted]'}
    </Badge>
  );
}

const getId = ({ id }: { id: number }) => id;
const chipLabel = (name: string) =>
  hiddenTagLabel(name) !== name ? hiddenTagLabel(name) : getTagDisplayName(name);
