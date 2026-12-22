import { Button, Group, Text, TextInput, Title, UnstyledButton } from '@mantine/core';
import { IconArrowsSort, IconSearch, IconX } from '@tabler/icons-react';
import clsx from 'clsx';
import {
  ActiveRefinementChips,
  activeChipClass,
  ReviewFiltersButton,
  type QueueRefinements,
} from '~/components/CreatorShop/Review/ReviewFilters';
import { statusTabs } from '~/components/CreatorShop/Review/review.constants';
import type { StatusFilter } from '~/components/CreatorShop/Submit/review-queue-query';
import {
  reviewQueueTypeOptions,
  type ReviewQueueFilterType,
} from '~/components/CreatorShop/Submit/submit.constants';
import type { ReviewQueueSort } from '~/server/schema/creator-shop.schema';
import { numberWithCommas } from '~/utils/number-helpers';

const pillClass = (on: boolean) =>
  clsx(
    'flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[13px]',
    on
      ? 'border-blue-6 bg-blue-1 text-blue-9 dark:bg-blue-9/30 dark:text-blue-2'
      : 'border-gray-3 dark:border-dark-4'
  );

export function ReviewTopBar({
  status,
  onStatusChange,
  types,
  onTypesChange,
  sort,
  onSortChange,
  totalItems,
  statusCounts,
  typeCounts,
  search,
  onSearchChange,
  refinements,
  onRefinementsChange,
  creator,
  onClearCreator,
}: {
  status: StatusFilter;
  onStatusChange: (status: StatusFilter) => void;
  types: ReviewQueueFilterType[];
  onTypesChange: (types: ReviewQueueFilterType[]) => void;
  sort: ReviewQueueSort;
  onSortChange: (sort: ReviewQueueSort) => void;
  totalItems: number;
  statusCounts?: Partial<Record<StatusFilter, number>>;
  typeCounts?: Partial<Record<ReviewQueueFilterType | 'all', number>>;
  search: string;
  onSearchChange: (search: string) => void;
  refinements: QueueRefinements;
  onRefinementsChange: (value: QueueRefinements) => void;
  creator?: { username: string } | null;
  onClearCreator?: () => void;
}) {
  const toggleType = (type: ReviewQueueFilterType) =>
    onTypesChange(types.includes(type) ? types.filter((t) => t !== type) : [...types, type]);

  return (
    <div className="border-b border-gray-3 dark:border-dark-4">
      <Group
        gap="xs"
        px="lg"
        py={6}
        wrap="wrap"
        className="border-b border-gray-3 dark:border-dark-4"
      >
        <Title order={1} className="whitespace-nowrap text-base font-bold">
          Creator Shop review
        </Title>
        <Group gap={2} wrap="wrap" role="tablist">
          {statusTabs.map((tab) => {
            const on = tab.value === status;
            const count = statusCounts?.[tab.value] ?? (on ? totalItems : undefined);
            return (
              <UnstyledButton
                key={tab.value}
                role="tab"
                aria-selected={on}
                onClick={() => onStatusChange(tab.value)}
                className={clsx(
                  'flex min-h-10 items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 font-semibold',
                  on
                    ? 'border-blue-5 text-gray-9 dark:text-white'
                    : 'border-transparent text-gray-6 dark:text-dark-1'
                )}
              >
                {tab.label}
                {count != null && (
                  <span
                    className={clsx(
                      'rounded-full px-1.5 text-xs',
                      on
                        ? 'bg-blue-1 text-blue-9 dark:bg-blue-9/40 dark:text-blue-1'
                        : 'bg-gray-2 dark:bg-dark-5'
                    )}
                  >
                    {numberWithCommas(count)}
                  </span>
                )}
              </UnstyledButton>
            );
          })}
        </Group>
        <div className="flex flex-[1_1_380px] justify-end gap-2">
          <ReviewFiltersButton value={refinements} onChange={onRefinementsChange} />
          <TextInput
            type="search"
            aria-label="Search the review queue"
            placeholder="Search name, description, tag, @creator or item ID"
            leftSection={<IconSearch size={16} />}
            value={search}
            onChange={(event) => onSearchChange(event.currentTarget.value)}
            className="w-full max-w-[380px]"
          />
        </div>
      </Group>
      <Group gap={8} px="lg" py={6} wrap="wrap">
        <UnstyledButton
          aria-pressed={!types.length}
          onClick={() => onTypesChange([])}
          className={pillClass(!types.length)}
        >
          All types
          {typeCounts?.all != null && <span className="opacity-70">{typeCounts.all}</span>}
        </UnstyledButton>
        {reviewQueueTypeOptions.map((option) => {
          const value = option.value as ReviewQueueFilterType;
          const on = types.includes(value);
          return (
            <UnstyledButton
              key={value}
              aria-pressed={on}
              onClick={() => toggleType(value)}
              className={pillClass(on)}
            >
              {option.label}
              {typeCounts?.[value] != null && (
                <span className="opacity-70">{typeCounts[value]}</span>
              )}
            </UnstyledButton>
          );
        })}
        {!!creator && (
          <UnstyledButton
            aria-label={`Remove filter: @${creator.username}`}
            onClick={onClearCreator}
            className={activeChipClass}
          >
            @{creator.username}
            <IconX size={11} stroke={3} />
          </UnstyledButton>
        )}
        <ActiveRefinementChips value={refinements} onChange={onRefinementsChange} />
        <span className="flex-1" />
        <Text size="sm" c="dimmed">
          {numberWithCommas(totalItems)} {totalItems === 1 ? 'item' : 'items'}
        </Text>
        <Button
          size="compact-sm"
          variant="default"
          leftSection={<IconArrowsSort size={14} />}
          onClick={() => onSortChange(sort === 'oldest' ? 'newest' : 'oldest')}
        >
          {sort === 'oldest' ? 'Oldest first' : 'Newest first'}
        </Button>
      </Group>
    </div>
  );
}
