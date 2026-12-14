import { Select } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useMemo, useState } from 'react';
import { trpc } from '~/utils/trpc';

const LISTING_SEARCH_LIMIT = 25;

/**
 * A moderator's searchable app picker over `appListings.listAllListingsForModeration` (name or
 * slug, server-side). `valueField` picks what an option's value is: the listing id, or the
 * backing `AppBlock.id` (on-site listings only; an off-site listing has no block).
 */
export function ModAppPicker({
  value,
  onChange,
  valueField,
  disabled = false,
  label = 'App',
  placeholder,
  clearable = false,
  w = 240,
  testId,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  valueField: 'listingId' | 'appBlockId';
  disabled?: boolean;
  label?: string;
  placeholder?: string;
  clearable?: boolean;
  w?: number;
  testId?: string;
}) {
  const [search, setSearch] = useState('');
  const [debouncedSearch] = useDebouncedValue(search.trim(), 300);
  const byBlock = valueField === 'appBlockId';
  const listings = trpc.appListings.listAllListingsForModeration.useQuery(
    {
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
      limit: LISTING_SEARCH_LIMIT,
      ...(byBlock ? { kind: 'onsite' as const } : {}),
    },
    { retry: false, enabled: !disabled }
  );
  const data = useMemo(() => {
    const options: { value: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const l of listings.data?.items ?? []) {
      const optionValue = byBlock ? l.appBlockId : l.id;
      if (!optionValue || seen.has(optionValue)) continue;
      seen.add(optionValue);
      options.push({ value: optionValue, label: l.name });
    }
    // A deep-linked app may not be in the current search page; keep it selectable.
    if (value && !seen.has(value)) options.unshift({ value, label: value });
    return options;
  }, [listings.data, value, byBlock]);

  return (
    <Select
      label={label}
      placeholder={placeholder}
      searchable
      clearable={clearable}
      disabled={disabled}
      data={data}
      value={value}
      onChange={onChange}
      searchValue={search}
      onSearchChange={setSearch}
      nothingFoundMessage={listings.isFetching ? 'Searching…' : 'No apps found'}
      w={w}
      data-testid={testId}
    />
  );
}
