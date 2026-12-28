import type { GroupProps } from '@mantine/core';
import { ActionIcon, Button, Group } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { IconExclamationMark } from '@tabler/icons-react';

import { SortFilter } from '~/components/Filters';
import classes from '~/components/Filters/FeedFilters/FeedFilters.module.scss';
import { DumbModelFiltersDropdown } from '~/components/Model/Infinite/ModelFiltersDropdown';
import { useModelBrowseFilters, useModelQueryParams } from '~/components/Model/model.utils';
import type { ModelSort } from '~/server/common/enums';
import type { PeriodMode } from '~/server/schema/base.schema';
import { FollowedFilter } from '~/components/Filters/FollowedFilter';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { SearchSortMenu } from '~/components/Search/SearchSortLock';
import { useModelSearchSort } from '~/components/Model/model.utils';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

export function ModelFeedFilters({ ...groupProps }: GroupProps) {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const { set, ...queryFilters } = useModelQueryParams();
  const { filters, setFilters } = useModelBrowseFilters();
  const { favorites, query } = queryFilters;
  const semanticSearch = !!query && features.modelFeedSearch;
  const { searchSort, setSearchSort, sorts } = useModelSearchSort();
  // The semantic search filters by period; the keyword search and favorites ignore it.
  const periodMode = (query && !semanticSearch) || favorites ? ('stats' as PeriodMode) : undefined;
  if (periodMode) queryFilters.periodMode = periodMode;

  return (
    <Group className={classes.filtersWrapper} gap={4} wrap="nowrap" {...groupProps}>
      {periodMode && (
        <Popover>
          <Popover.Target>
            <LegacyActionIcon
              variant="filled"
              color="blue"
              radius="xl"
              size={36}
              mr={4}
              aria-label="Period filter disabled"
            >
              <IconExclamationMark size={20} strokeWidth={3} />
            </LegacyActionIcon>
          </Popover.Target>
          <Popover.Dropdown maw={300}>
            {`To ensure that you see all possible results, we've disabled the period filter.`}
            <Button mt="xs" size="xs" fullWidth onClick={() => set({ query: undefined })}>
              Clear Search
            </Button>
          </Popover.Dropdown>
        </Popover>
      )}
      {currentUser && <FollowedFilter type="models" variant="button" />}
      {semanticSearch ? (
        <SearchSortMenu
          sorts={sorts.map((value) => ({ value, label: value }))}
          value={searchSort}
          onChange={setSearchSort}
        />
      ) : (
        <SortFilter
          type="models"
          value={filters.sort}
          onChange={(sort) => setFilters({ sort: sort as ModelSort })}
        />
      )}
      <DumbModelFiltersDropdown
        w="100%"
        size="compact-sm"
        isFeed
        showPublishedRange
        showTagFilter
        filters={filters}
        setFilters={setFilters}
      />
    </Group>
  );
}
