import { Collapse, Group, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconAlertTriangle, IconChevronDown, IconScan } from '@tabler/icons-react';
import clsx from 'clsx';
import { useState } from 'react';
import { CheckRow, ChecksCard } from '~/components/CreatorShop/ChecksCard';
import { submissionFeeLabel } from '~/components/CreatorShop/creator-shop.constants';
import { FactRow } from '~/components/CreatorShop/Review/ReviewFacts';
import {
  reviewKindOf,
  type ReviewQueueItem,
} from '~/components/CreatorShop/Review/review.constants';
import { ShopSectionsPanel } from '~/components/CreatorShop/ShopSectionsPanel';
import type { CosmeticShopItemMeta } from '~/server/schema/cosmetic-shop.schema';
import { CosmeticShopItemStatus } from '~/shared/utils/prisma/enums';
import { formatDate } from '~/utils/date-helpers';

/**
 * What the review needs only now and then: the fee paid, the rights affirmation, the automated
 * checks and, once live, the shop sections the item sits in.
 */
export function ReviewMoreDetails({
  item,
  usernameOf,
}: {
  item: ReviewQueueItem;
  usernameOf: (userId: number) => string;
}) {
  const [open, setOpen] = useState(false);
  const kind = reviewKindOf(item);
  const isPack = kind === 'pack' || kind === 'mysteryPack';
  const meta = (item.meta ?? {}) as CosmeticShopItemMeta;
  const affirmation = meta.rightsAffirmation;
  const checks = meta.autoChecks ?? [];
  const failedChecks = checks.filter((c) => !c.passed).length;
  const isAnimated = !!(item.cosmetic?.data as { animated?: boolean } | null)?.animated;
  const published = item.status === CosmeticShopItemStatus.Published;

  const summary = [
    'Fee',
    !isPack || affirmation ? 'rights' : null,
    !isPack ? (failedChecks ? `checks (${failedChecks} failed)` : 'checks') : null,
    published ? 'shop sections' : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <div className="rounded-md border border-gray-3 dark:border-dark-4">
      <UnstyledButton
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2"
      >
        <Text size="sm" fw={700} className="flex-1">
          More details
          <Text span size="sm" c="dimmed" fw={400}>
            {' '}
            · {summary}
          </Text>
        </Text>
        {failedChecks > 0 && <IconAlertTriangle size={16} className="text-yellow-6" />}
        <IconChevronDown size={16} className={clsx('transition-transform', open && 'rotate-180')} />
      </UnstyledButton>
      <Collapse in={open}>
        <Stack gap="md" px="sm" pb="sm">
          <div className="flex flex-col gap-2">
            <FactRow label="Submission fee">{submissionFeeLabel(meta.submissionFee)}</FactRow>
            {!isPack && <FactRow label="Animated">{isAnimated ? 'Yes' : 'No'}</FactRow>}
            {(!isPack || !!affirmation) && (
              <FactRow label="Rights">
                {affirmation ? (
                  <Stack gap={2}>
                    <Text size="sm">“{affirmation.statement}”</Text>
                    <Text size="xs" c="dimmed">
                      {usernameOf(affirmation.userId)} ·{' '}
                      {formatDate(affirmation.affirmedAt, 'MMM D, YYYY h:mm A')} · v
                      {affirmation.version}
                    </Text>
                  </Stack>
                ) : (
                  <Text size="sm" c="dimmed">
                    Not recorded — submitted before this confirmation was required.
                  </Text>
                )}
              </FactRow>
            )}
          </div>
          {!isPack && (
            <ChecksCard
              icon={<IconScan size={15} color="var(--mantine-color-dimmed)" />}
              title="Automated checks"
            >
              {checks.length ? (
                checks.map((c, i) => (
                  <CheckRow
                    key={c.key}
                    state={c.passed ? 'pass' : 'fail'}
                    label={c.label}
                    detail={c.detail}
                    withBorder={i < checks.length - 1}
                  />
                ))
              ) : (
                <Group gap={9} px="md" py={9} align="center">
                  <IconAlertTriangle size={16} color="var(--mantine-color-yellow-5)" />
                  <Text size="sm" c="dimmed">
                    No automated checks were recorded for this submission.
                  </Text>
                </Group>
              )}
            </ChecksCard>
          )}
          {published && (
            <ShopSectionsPanel
              shopItemId={item.id}
              placeable={
                kind === 'mysteryPack'
                  ? 'Mystery packs are sold only through their own page.'
                  : true
              }
            />
          )}
        </Stack>
      </Collapse>
    </div>
  );
}
