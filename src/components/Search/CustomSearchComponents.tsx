import type {
  ConfigureProps,
  RangeInputProps,
  RefinementListProps,
  SearchBoxProps,
  SortByProps,
} from 'react-instantsearch';
import {
  useClearRefinements,
  useConfigure,
  useRange,
  useCurrentRefinements,
  useRefinementList,
  useSearchBox,
  useSortBy,
} from 'react-instantsearch';
import type { ButtonProps, MultiSelectProps } from '@mantine/core';
import {
  Accordion,
  Box,
  Button,
  Chip,
  Code,
  Group,
  MultiSelect,
  Select,
  Text,
  TextInput,
  useComputedColorScheme,
  useMantineTheme,
} from '@mantine/core';
import { HoverCard } from '~/components/MantineOverlays';
import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { getHotkeyHandler, useDebouncedValue } from '@mantine/hooks';
import { useSearchFocusHotkeys } from '~/hooks/useSearchFocusHotkeys';
import { IconSearch, IconTrash } from '@tabler/icons-react';
import { getDisplayName } from '~/utils/string-helpers';
import type { RenderSearchComponentProps } from '~/components/AppLayout/AppHeader/AppHeader';
import { isImageSearchIndex } from '~/components/Search/semanticImageSearchClient';
import { uniqBy } from 'lodash-es';
import { DatePickerInput } from '@mantine/dates';
import dayjs from '~/shared/utils/dayjs';
import { TimeoutLoader } from './TimeoutLoader';
import { useBrowsingSettingsAddons } from '~/providers/BrowsingSettingsAddonsProvider';
import {
  BROWSING_LEVEL_ATTRIBUTE,
  BROWSING_LEVEL_MATCH,
} from '~/components/Search/search-index-filters';
import type { SearchIndexKey } from '~/components/Search/search.types';
import { getBlockedNsfwWords } from '~/utils/metadata/audit-base';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { buildBrowsingLevelFilters, joinFilterClauses } from './search-filters';
import styles from './CustomSearchComponents.module.scss';

// const useStyles = createStyles((theme) => ({
//   divider: {
//     flex: 1,
//     borderBottom: 0,
//     border: '1px solid',
//     borderColor: theme.colorScheme === 'dark' ? theme.colors.dark[5] : theme.colors.gray[3],
//   },
// }));

// const useSearchInputStyles = createStyles(() => ({
//   root: {
//     [containerQuery.smallerThan('md')]: {
//       height: '100%',
//     },
//   },
//   wrapper: {
//     [containerQuery.smallerThan('md')]: {
//       height: '100%',
//     },
//   },
//   input: {
//     [containerQuery.smallerThan('md')]: {
//       height: '100%',
//     },
//   },
// }));

export function SortBy({ title, ...props }: SortByProps & { title: string }) {
  const { options, refine, currentRefinement } = useSortBy(props);

  if (options.length === 0) {
    return null;
  }

  return (
    <Accordion defaultValue={title} variant="filled">
      <Accordion.Item value={title}>
        <Accordion.Control>
          <Group>
            <Text size="md" fw={500}>
              {title}
            </Text>
            <Box className={styles.divider} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <Select
            name="sort"
            data={options}
            value={currentRefinement}
            onChange={(value) => refine(value || options[0].value)}
          />
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}

export function SearchableMultiSelectRefinementList({
  title,
  renderOption,
  remoteSearch = true,
  lookupItems,
  ...props
}: RefinementListProps & {
  title: string;
  renderOption?: MultiSelectProps['renderOption'];
  /**
   * Query the facet index as the user types. Turn off for a short facet whose full list is already
   * loaded: the remote result replaces `items`, so an empty or failed one hides options the
   * MultiSelect's own client-side filter would still match.
   */
  remoteSearch?: boolean;
  /**
   * Finds values outside the current results (e.g. any username). The facet list only holds
   * values with hits for the current query, so a value found here can be selected and show zero
   * results instead of being unselectable. A failed lookup falls back to the facet values.
   */
  lookupItems?: (query: string) => Promise<string[]>;
}) {
  const { items, refine, searchForItems } = useRefinementList({ ...props });
  const [searchValue, setSearchValue] = useState('');
  const [debouncedSearchValue] = useDebouncedValue(searchValue, 300);
  // Facet `items` drop a refined value once the current query has no results for it, so the
  // selection is read from the refinement state, which keeps it.
  const { items: currentRefinements } = useCurrentRefinements({
    includedAttributes: [props.attribute],
  });
  const refinedItems = (currentRefinements[0]?.refinements ?? []).map((refinement) => ({
    label: refinement.label,
    value: String(refinement.value),
    isRefined: true,
    count: refinement.count ?? 0,
  })) as typeof items;

  // The facet index matches word prefixes only; keep the idle list so a remote miss doesn't hide
  // substring matches the MultiSelect would show.
  const [loadedItems, setLoadedItems] = useState<typeof items>([]);
  const isSearching = searchValue !== '' || debouncedSearchValue !== '';
  useEffect(() => {
    if (remoteSearch && !isSearching) setLoadedItems(items);
  }, [items, isSearching, remoteSearch]);

  const [lookedUp, setLookedUp] = useState<typeof items>([]);
  const selectableItems = uniqBy([...refinedItems, ...lookedUp, ...loadedItems, ...items], 'value');

  const onUpdateSelection = (updatedSelectedItems: string[]) => {
    const selected = new Set(refinedItems.map((item) => item.value));
    const toggled = updatedSelectedItems.find((value) => !selected.has(value));
    const removed = refinedItems.find((item) => !updatedSelectedItems.includes(item.value));
    const value = toggled ?? removed?.value;
    if (value && (removed || selectableItems.some((item) => item.value === value))) refine(value);
  };

  useEffect(() => {
    if (props.searchable && remoteSearch) {
      searchForItems(debouncedSearchValue);
    }
  }, [debouncedSearchValue]);

  useEffect(() => {
    if (!lookupItems) return;
    let cancelled = false;
    lookupItems(debouncedSearchValue)
      .then((values) => {
        if (cancelled) return;
        setLookedUp(
          values.map(
            (value) =>
              ({ label: value, value, isRefined: false, count: 0 } as (typeof items)[number])
          )
        );
      })
      .catch(() => {
        if (!cancelled) setLookedUp([]);
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedSearchValue]);

  const data = selectableItems.map((item) => ({
    label: item.label,
    value: item.value,
  }));

  return (
    <Accordion defaultValue={props.attribute} variant="filled">
      <Accordion.Item value={props.attribute}>
        <Accordion.Control>
          <Group>
            <Text size="md" fw={500}>
              {title}
            </Text>
            <Box className={styles.divider} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <MultiSelect
            data={data}
            value={refinedItems.map((item) => item.value)}
            onChange={onUpdateSelection}
            searchable
            searchValue={searchValue}
            onSearchChange={setSearchValue}
            placeholder={`Search ${title}`}
            renderOption={renderOption}
            nothingFoundMessage={
              <TimeoutLoader
                renderTimeout={() => (
                  <span>
                    {lookupItems
                      ? `No ${title.toLowerCase()} found`
                      : `Nothing to show. This filter only lists values that appear in results for your current search.`}
                  </span>
                )}
              />
            }
          />
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}

export function ChipRefinementList({ title, ...props }: RefinementListProps & { title: string }) {
  const { items, refine } = useRefinementList({ ...props });

  if (!items.length) {
    return null;
  }

  return (
    <Accordion defaultValue={props.attribute} variant="filled">
      <Accordion.Item value={props.attribute}>
        <Accordion.Control>
          <Group>
            <Text size="md" fw={500}>
              {title}
            </Text>{' '}
            <Box className={styles.divider} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <Group gap="xs">
            {items.map((item) => (
              <Chip
                size="sm"
                tt="capitalize"
                key={item.value}
                checked={item.isRefined}
                onClick={() => refine(item.value)}
              >
                <span>{getDisplayName(item.label, { splitNumbers: false })}</span>
              </Chip>
            ))}
          </Group>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}

export const ClearRefinements = ({ ...props }: ButtonProps) => {
  const { refine, canRefine } = useClearRefinements();

  if (!canRefine) {
    return null;
  }

  return (
    <Button
      rightSection={<IconTrash size={16} />}
      color="gray"
      variant="filled"
      size="md"
      style={{ flexShrink: 0 }}
      {...props}
      onClick={refine}
    >
      Reset all filters
    </Button>
  );
};

export const BrowsingLevelFilter = ({
  indexKey,
  filters: _filters,
  ...props
}: {
  indexKey: SearchIndexKey;
  filters?: string[] | string;
} & Omit<ConfigureProps, 'filters'>) => {
  const { browsingLevel } = useBrowsingSettingsAddons();
  const attribute = BROWSING_LEVEL_ATTRIBUTE[indexKey];
  const match = BROWSING_LEVEL_MATCH[indexKey];

  const filters = useMemo(
    () => buildBrowsingLevelFilters({ attribute, browsingLevel, match, filters: _filters }),
    [browsingLevel, attribute, match, _filters]
  );

  return <ApplyCustomFilter filters={filters} {...props} />;
};

// function getBlockedPromptFilters(search: string) {
//   const matches = getPossibleBlockedNsfwWords(search);
//   return { filters: matches.map((w) => `NOT prompt CONTAINS ${w}`).join(' AND ') };
// }

export const CustomSearchBox = forwardRef<
  { focus: () => void },
  SearchBoxProps &
    RenderSearchComponentProps & {
      /** Search on Enter or on blur, never as the user types — for an index where each search is costly. */
      submitOnly?: boolean;
    }
>(({ isMobile, onSearchDone, submitOnly, ...props }, ref) => {
  const currentUser = useCurrentUser();
  const { query, refine } = useSearchBox({ ...props });
  const [search, setSearch] = useState(query);
  // const config = useConfigure(getBlockedPromptFilters(query));
  const [debouncedSearch] = useDebouncedValue(search, 300);
  const inputRef = useRef<HTMLInputElement>(null);
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');

  const blurInput = () => inputRef.current?.blur();
  const focusInput = () => inputRef.current?.focus();

  useImperativeHandle(ref, () => ({
    focus: focusInput,
  }));

  const refineSearch = (text: string) => {
    const canSearch = currentUser?.isModerator || !getBlockedNsfwWords(text).length;
    if (text !== query && canSearch) refine(text);
  };

  // On mobile the box sits in the header's search overlay, and the blur is what closes it and
  // searches, so Enter there leaves through the blur.
  const submitSearch = () => {
    if (isMobile) blurInput();
    else refineSearch(search);
  };

  useEffect(() => {
    if (!submitOnly) refineSearch(debouncedSearch);
  }, [debouncedSearch]);

  useEffect(() => {
    // If another search box is active somewhere, ensures we keep these 2 the same.
    if (query !== search) {
      setSearch(query);
    }
  }, [query]);

  useSearchFocusHotkeys(focusInput);

  return (
    <TextInput
      {...props}
      classNames={styles}
      variant={isMobile ? 'filled' : undefined}
      leftSection={<IconSearch size={20} />}
      onChange={(e) => setSearch(e.target.value)}
      value={search}
      placeholder="Search..."
      onBlur={(e) => {
        if (submitOnly) refineSearch(search);
        onSearchDone?.(e);
      }}
      onSubmit={onSearchDone}
      ref={inputRef}
      onKeyDown={getHotkeyHandler([
        ['esc', blurInput],
        ...(submitOnly ? [['Enter', submitSearch] as [string, () => void]] : []),
      ])}
      rightSection={
        !isMobile && (
          <HoverCard withArrow width={300} shadow="sm" openDelay={500}>
            <HoverCard.Target>
              <Text
                fw="bold"
                style={{
                  border: `1px solid ${
                    colorScheme === 'dark' ? theme.colors.dark[4] : theme.colors.gray[3]
                  }`,
                  borderRadius: theme.radius.sm,
                  backgroundColor:
                    colorScheme === 'dark' ? theme.colors.dark[7] : theme.colors.gray[0],
                  color: colorScheme === 'dark' ? theme.colors.gray[5] : theme.colors.gray[6],
                  textAlign: 'center',
                  width: 24,
                  userSelect: 'none',
                }}
              >
                /
              </Text>
            </HoverCard.Target>
            <HoverCard.Dropdown>
              <Text size="sm" c="yellow" fw={500}>
                Pro-tip: Quick search faster!
              </Text>
              <Text size="xs" lh={1.2}>
                Open the quick search without leaving your keyboard by tapping the <Code>/</Code>{' '}
                key from anywhere and just start typing.
              </Text>
            </HoverCard.Dropdown>
          </HoverCard>
        )
      }
    />
  );
});

CustomSearchBox.displayName = 'CustomSearchBox';

function renderSearchBox(props: RenderSearchComponentProps) {
  return <CustomSearchBox {...props} />;
}

function renderSubmitOnlySearchBox(props: RenderSearchComponentProps) {
  return <CustomSearchBox {...props} submitOnly />;
}

/** The search page's box for an index: an image search runs on submit only. */
export function searchBoxFor(indexName: string) {
  return isImageSearchIndex(indexName) ? renderSubmitOnlySearchBox : renderSearchBox;
}

export function DateRangeRefinement({ title, ...props }: RangeInputProps & { title: string }) {
  const { start: active, range, refine } = useRange({ ...props });

  const startDate = active[0] && active[0] !== -Infinity ? new Date(active[0]) : null;
  const endDate = active[1] && active[1] !== Infinity ? new Date(active[1]) : null;
  const maxDate = range.max ? new Date(range.max) : undefined;
  const minDate = range.min ? new Date(range.min) : undefined;

  const onSetDate = (type: 'start' | 'end', date?: Date | null) => {
    if (type === 'start') {
      // Seems tricky, but for some reason, if you don't specify the end here, it breaks :shrug:
      // looks like a bug in the algolia react-instantsearch library.
      const end = active[1] === Infinity ? range.max : active[1];
      refine([date ? Math.max(date.getTime(), range.min ?? -Infinity) : undefined, end]);
    } else {
      const start = active[0] === -Infinity ? range.min : active[0];
      refine([start, date ? Math.min(date.getTime(), range.max ?? Infinity) : undefined]);
    }
  };

  return (
    <Accordion defaultValue={props.attribute} variant="filled">
      <Accordion.Item value={props.attribute}>
        <Accordion.Control>
          <Group>
            <Text size="md" fw={500}>
              {title}
            </Text>
            <Box className={styles.divider} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel>
          <DatePickerInput
            label="From"
            name="start"
            placeholder="Start date"
            clearable
            clearButtonProps={{ 'aria-label': 'Clear start date' }}
            value={startDate}
            onChange={(date) => {
              onSetDate('start', date);
            }}
            minDate={minDate}
            maxDate={endDate ? dayjs(endDate).subtract(1, 'day').toDate() : maxDate}
          />
          <DatePickerInput
            label="To"
            name="end"
            placeholder="End date"
            clearable
            clearButtonProps={{ 'aria-label': 'Clear end date' }}
            value={endDate}
            onChange={(date) => {
              onSetDate('end', date);
            }}
            minDate={startDate ? dayjs(startDate).add(1, 'day').toDate() : minDate}
            maxDate={maxDate}
          />
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}

export const ApplyCustomFilter = ({
  filters: _filters,
  ...props
}: { filters?: string[] | string } & Omit<ConfigureProps, 'filters'>) => {
  const filters = useMemo(() => joinFilterClauses(_filters), [_filters]);

  useConfigure({ ...props, filters });

  return null;
};
