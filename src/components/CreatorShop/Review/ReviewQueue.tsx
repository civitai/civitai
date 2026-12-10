import { ActionIcon, Badge, Button, Group, Text, ThemeIcon, UnstyledButton } from '@mantine/core';
import {
  IconChevronLeft,
  IconChevronRight,
  IconChevronsLeft,
  IconChevronsRight,
  IconPackage,
} from '@tabler/icons-react';
import clsx from 'clsx';
import type { RefObject } from 'react';
import { CosmeticThumb } from '~/components/CreatorShop/CosmeticThumb';
import {
  itemTypeLabel,
  reviewKindOf,
  statusMeta,
  type ReviewQueueItem,
} from '~/components/CreatorShop/Review/review.constants';
import { priorReviewFromHistory } from '~/components/CreatorShop/review-history';
import type { CosmeticShopItemMeta } from '~/server/schema/cosmetic-shop.schema';
import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';
import { daysFromNow } from '~/utils/date-helpers';
import { numberWithCommas } from '~/utils/number-helpers';

function QueueRow({
  item,
  active,
  showStatus,
  onSelect,
}: {
  item: ReviewQueueItem;
  active: boolean;
  showStatus: boolean;
  onSelect: () => void;
}) {
  const kind = reviewKindOf(item);
  const prior = priorReviewFromHistory(((item.meta ?? {}) as CosmeticShopItemMeta).history);
  const status = statusMeta(item.status);
  const creator = item.cosmetic?.creator?.username ?? item.addedBy?.username ?? 'unknown';
  const detail = [
    `@${creator}`,
    kind === 'badge' ? null : itemTypeLabel(item),
    daysFromNow(item.createdAt),
    ...item.eventTags,
  ].filter(Boolean);

  return (
    <UnstyledButton
      aria-pressed={active}
      onClick={onSelect}
      data-queue-item={item.id}
      className={clsx(
        'flex min-h-[62px] w-full items-center gap-2.5 border-b border-gray-3 px-3 py-2 text-left dark:border-dark-4',
        active && 'bg-blue-1 dark:bg-blue-9/25'
      )}
    >
      {item.cosmetic ? (
        <CosmeticThumb
          data={item.cosmetic.data}
          name={item.title}
          bare
          cover={kind === 'profileBackground' || kind === 'sidebarBackground'}
        />
      ) : (
        <ThemeIcon variant="light" color="gray" size={44} radius="md">
          <IconPackage size={22} />
        </ThemeIcon>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Text size="sm" fw={600} lineClamp={1}>
          {item.title}
        </Text>
        <Text size="xs" c="dimmed" lineClamp={1}>
          {detail.join(' · ')}
        </Text>
      </div>
      {showStatus ? (
        <Badge size="sm" variant="light" radius="sm" color={status.color}>
          {status.label}
        </Badge>
      ) : prior && item.status === CosmeticShopItemStatus.PendingReview ? (
        <Badge
          size="sm"
          variant="light"
          radius="sm"
          color={prior.artworkSwaps ? 'orange' : 'yellow'}
        >
          {prior.artworkSwaps ? 'New artwork' : 'Re-review'}
        </Badge>
      ) : item.status === CosmeticShopItemStatus.Published &&
        !!item.itemDefinition?.revisions.length ? (
        <Badge size="sm" variant="light" radius="sm" color="yellow">
          Edit waiting
        </Badge>
      ) : null}
    </UnstyledButton>
  );
}

function QueuePager({
  page,
  pageSize,
  totalItems,
  totalPages,
  onChange,
}: {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  onChange: (page: number) => void;
}) {
  if (totalPages <= 1) return null;
  const atStart = page <= 1;
  const atEnd = page >= totalPages;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(totalItems, page * pageSize);

  return (
    <Group
      gap={6}
      justify="center"
      wrap="nowrap"
      px="xs"
      py={8}
      className="border-t border-gray-3 dark:border-dark-4"
    >
      <ActionIcon
        variant="default"
        size={32}
        aria-label="First page"
        disabled={atStart}
        onClick={() => onChange(1)}
      >
        <IconChevronsLeft size={16} />
      </ActionIcon>
      <ActionIcon
        variant="default"
        size={32}
        aria-label="Previous page"
        disabled={atStart}
        onClick={() => onChange(page - 1)}
      >
        <IconChevronLeft size={16} />
      </ActionIcon>
      <Text size="sm" ta="center" miw={108}>
        {numberWithCommas(from)}–{numberWithCommas(to)} of {numberWithCommas(totalItems)}
      </Text>
      <ActionIcon
        variant="default"
        size={32}
        aria-label="Next page"
        disabled={atEnd}
        onClick={() => onChange(page + 1)}
      >
        <IconChevronRight size={16} />
      </ActionIcon>
      <ActionIcon
        variant="default"
        size={32}
        aria-label="Last page"
        disabled={atEnd}
        onClick={() => onChange(totalPages)}
      >
        <IconChevronsRight size={16} />
      </ActionIcon>
    </Group>
  );
}

export function ReviewQueue({
  items,
  selectedId,
  onSelect,
  showStatus,
  page,
  pageSize,
  totalItems,
  totalPages,
  onPageChange,
  viewportRef,
  isLoading,
  onClearFilters,
}: {
  items: ReviewQueueItem[];
  selectedId: number | null;
  onSelect: (id: number) => void;
  showStatus: boolean;
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  viewportRef: RefObject<HTMLDivElement | null>;
  isLoading: boolean;
  onClearFilters?: () => void;
}) {
  return (
    <div className="flex w-[300px] shrink-0 flex-col border-r border-gray-3 max-md:w-full max-md:border-r-0 dark:border-dark-4">
      <div ref={viewportRef} className="min-h-0 flex-1 overflow-y-auto">
        {items.map((item) => (
          <QueueRow
            key={item.id}
            item={item}
            active={item.id === selectedId}
            showStatus={showStatus}
            onSelect={() => onSelect(item.id)}
          />
        ))}
        {!isLoading && !items.length && (
          <div className="flex flex-col items-center gap-2.5 px-4 py-8 text-center">
            <Text c="dimmed">Nothing matches.</Text>
            {onClearFilters && (
              <Button variant="default" size="sm" onClick={onClearFilters}>
                Clear search and filters
              </Button>
            )}
          </div>
        )}
      </div>
      <QueuePager
        page={page}
        pageSize={pageSize}
        totalItems={totalItems}
        totalPages={totalPages}
        onChange={onPageChange}
      />
    </div>
  );
}
