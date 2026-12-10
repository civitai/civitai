import { Group, Stack, Text } from '@mantine/core';
import { IconAlertTriangle, IconArrowRight } from '@tabler/icons-react';
import { CosmeticThumb } from '~/components/CreatorShop/CosmeticThumb';
import { HISTORY_FIELD_LABELS } from '~/components/CreatorShop/review-history';
import type {
  CosmeticShopItemHistoryChange,
  CosmeticShopItemHistoryEntry,
} from '~/server/schema/cosmetic-shop.schema';
import { formatDate } from '~/utils/date-helpers';
import { numberWithCommas } from '~/utils/number-helpers';

const actionLabels: Record<string, string> = {
  approve: 'Approved & published',
  reject: 'Rejected',
  'request-changes': 'Requested changes',
  revert: 'Reverted to pending review',
};

const valueText = (value: CosmeticShopItemHistoryChange['from'], field: string) => {
  if (value === undefined || value === null || value === '') return 'none';
  if (typeof value === 'number')
    return field === 'price' || field === 'pricePerUse'
      ? `${numberWithCommas(value)} Buzz`
      : numberWithCommas(value);
  if (field === 'slug') return `:${value}:`;
  // Free text can be paragraphs long; the full value is on the item itself.
  return value.length > 60 ? `“${value.slice(0, 60)}…”` : `“${value}”`;
};

const changeText = (change: CosmeticShopItemHistoryChange) => {
  const label = HISTORY_FIELD_LABELS[change.field] ?? change.field;
  if (change.field === 'artwork') return 'Artwork replaced';
  return `${label} ${valueText(change.from, change.field)} → ${valueText(change.to, change.field)}`;
};

const headline = (entry: CosmeticShopItemHistoryEntry) => {
  switch (entry.kind) {
    case 'submitted':
      return 'Submitted for review';
    case 'edited':
      return 'Edited by the creator';
    case 'takedown':
      return 'Taken down';
    case 'refunded':
      return 'Buyers refunded';
    default:
      return (entry.action && actionLabels[entry.action]) ?? 'Reviewed';
  }
};

// Artwork swaps carry the pre-swap url, so the previous art can be shown beside
// the current one — the single most common thing a re-review needs to compare.
function ArtworkSwap({ change }: { change: CosmeticShopItemHistoryChange }) {
  return (
    <Group gap={8} align="center">
      <Stack gap={2} align="center">
        <CosmeticThumb data={{ url: change.from }} name="Previous artwork" />
        <Text size="xs" c="dimmed">
          Before
        </Text>
      </Stack>
      <IconArrowRight size={14} color="var(--mantine-color-dimmed)" />
      <Stack gap={2} align="center">
        <CosmeticThumb data={{ url: change.to }} name="Replacement artwork" />
        <Text size="xs" c="dimmed">
          After
        </Text>
      </Stack>
    </Group>
  );
}

function HistoryRow({ entry, actor }: { entry: CosmeticShopItemHistoryEntry; actor: string }) {
  const artworkChange = entry.changes?.find((c) => c.field === 'artwork' && (c.from || c.to));
  return (
    <Stack gap={2}>
      <Group gap={8} wrap="nowrap" align="baseline">
        <Text size="sm" fw={600} className="flex-1">
          {headline(entry)}
        </Text>
        <Text size="xs" c="dimmed" className="whitespace-nowrap">
          {formatDate(entry.at, 'MMM D, YYYY h:mm A')}
        </Text>
      </Group>
      <Text size="xs" c="dimmed">
        {actor}
      </Text>
      {entry.changes?.map((change, i) => (
        <Text key={`${change.field}-${i}`} size="sm" c="dimmed">
          {changeText(change)}
        </Text>
      ))}
      {!!artworkChange && <ArtworkSwap change={artworkChange} />}
      {!!entry.note && (
        <Text size="sm" c={entry.kind === 'edited' ? 'yellow' : 'dimmed'}>
          {entry.note}
        </Text>
      )}
    </Stack>
  );
}

/** Newest-first log of everything that happened to a shop item. */
export function HistoryCard({
  history,
  usernameOf,
}: {
  history?: CosmeticShopItemHistoryEntry[];
  usernameOf: (userId: number) => string;
}) {
  const entries = history ? [...history].reverse() : [];
  return (
    <Stack gap="sm">
      <Text fw={700}>History</Text>
      {entries.length ? (
        entries.map((entry, i) => (
          <HistoryRow key={`${entry.at}-${i}`} entry={entry} actor={usernameOf(entry.userId)} />
        ))
      ) : (
        <Group gap={9} align="center" wrap="nowrap">
          <IconAlertTriangle size={16} color="var(--mantine-color-yellow-5)" />
          <Text size="sm" c="dimmed">
            No history recorded — this item predates change tracking.
          </Text>
        </Group>
      )}
    </Stack>
  );
}
