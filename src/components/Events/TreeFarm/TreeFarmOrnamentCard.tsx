import { Badge, Button, Text } from '@mantine/core';
import { IconCheck, IconGift } from '@tabler/icons-react';
import clsx from 'clsx';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import {
  EVENT_ITEM_PICTURE_RADIUS,
  EventItemCard,
} from '~/components/Events/ScoredEvent/EventItemCard';
import type { TreeFarmMyOrnament } from './tree-farm.types';

/** One of your ornaments, in the shape of a hat card: its art, whether it hung today, and Hang. */
export function TreeFarmOrnamentCard({
  ornament,
  canHang,
  resetLabel,
  onHang,
}: {
  ornament: TreeFarmMyOrnament;
  /** Whether a tree is open and the viewer may play. */
  canHang: boolean;
  /** When a hung ornament is ready again. */
  resetLabel: string;
  onHang: () => void;
}) {
  const { hungToday } = ornament;
  return (
    <EventItemCard
      testId="my-ornament"
      picture={
        <>
          <div
            className={clsx(
              'grid aspect-[4/5] w-full place-items-center bg-gray-1 dark:bg-dark-7',
              EVENT_ITEM_PICTURE_RADIUS
            )}
          >
            {ornament.url ? (
              <EdgeImage
                src={ornament.url}
                alt={ornament.name}
                options={{ height: 320, optimized: true }}
                className={clsx('h-[55%] w-auto', hungToday && 'opacity-50 grayscale')}
              />
            ) : (
              <IconGift size={48} className="text-dimmed" />
            )}
          </div>
          <Badge
            size="sm"
            variant={hungToday ? 'light' : 'filled'}
            color={hungToday ? 'gray' : 'green'}
            leftSection={hungToday ? <IconCheck size={12} /> : undefined}
            className="absolute right-2 top-2 shadow-md"
            data-testid="my-ornament-status"
          >
            {hungToday ? 'Hung today' : 'Ready'}
          </Badge>
          {!hungToday && (
            <Button
              size="compact-xs"
              radius="xl"
              color="red"
              disabled={!canHang}
              onClick={onHang}
              className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
            >
              Hang it
            </Button>
          )}
        </>
      }
    >
      <Text fw={700} size="sm" truncate>
        {ornament.name}
      </Text>
      <Text size="xs" c="dimmed" className="mt-auto" tt="capitalize">
        {hungToday ? `Ready again ${resetLabel}` : ornament.tier ?? 'Hangs once a day'}
      </Text>
    </EventItemCard>
  );
}
