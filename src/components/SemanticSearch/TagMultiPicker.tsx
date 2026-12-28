import type { MultiSelectProps } from '@mantine/core';
import { MultiSelect } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useState } from 'react';
import { TagSort } from '~/server/common/enums';
import type { TagTarget } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

export type PickedTag = { id: number; name: string };

export function TagMultiPicker({
  label,
  'aria-label': ariaLabel,
  placeholder,
  value,
  onChange,
  comboboxProps,
  single,
  maxValues = 20,
  target,
}: {
  label?: string;
  'aria-label'?: string;
  placeholder: string;
  value: PickedTag[];
  onChange: (tags: PickedTag[]) => void;
  comboboxProps?: MultiSelectProps['comboboxProps'];
  /** One tag at a time: picking another replaces it. */
  single?: boolean;
  maxValues?: number;
  /** Search the tags used on this kind of content, most used first. */
  target?: TagTarget;
}) {
  const [search, setSearch] = useState('');
  const [debouncedSearch] = useDebouncedValue(search, 300);
  const { data } = trpc.tag.getAll.useQuery(
    {
      query: debouncedSearch.trim().toLowerCase(),
      ...(target ? { entityType: [target] } : { sort: TagSort.MostImages }),
      limit: 20,
    },
    { enabled: debouncedSearch.trim().length > 1 }
  );

  const known = new Map(value.map((t) => [String(t.id), t]));
  for (const t of data?.items ?? []) {
    // A picked tag can carry a stand-in id (a name from the URL); list it once, not twice.
    if (value.some((v) => v.name === t.name)) continue;
    known.set(String(t.id), { id: t.id, name: t.name });
  }

  return (
    <MultiSelect
      label={label}
      aria-label={ariaLabel}
      placeholder={placeholder}
      data={[...known.values()].map((t) => ({ value: String(t.id), label: t.name }))}
      value={value.map((t) => String(t.id))}
      onChange={(ids) =>
        onChange((single ? ids.slice(-1) : ids).map((id) => known.get(id)).filter((t) => !!t))
      }
      searchValue={search}
      onSearchChange={setSearch}
      searchable
      clearable
      maxValues={single ? undefined : maxValues}
      comboboxProps={comboboxProps}
    />
  );
}
