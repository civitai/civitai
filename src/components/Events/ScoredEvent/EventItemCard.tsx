import { SimpleGrid, Stack } from '@mantine/core';
import type { CSSProperties, ReactNode } from 'react';
import { EVENT_CARD_SURFACE } from '~/components/Events/ScoredEvent/scored-event.utils';

// Not overflow-hidden: a worn hat sits on the picture's corner and reaches past the card, as on a
// feed card. The picture rounds its own top corners to the card's (8px less the 1px border).
const CARD = `flex flex-col rounded-lg border border-solid border-gray-3 dark:border-dark-4 ${EVENT_CARD_SURFACE}`;
export const EVENT_ITEM_PICTURE_RADIUS = 'rounded-t-[7px]';

/** The card every "your items" grid of an event shares: a picture, then a body of rows. */
export function EventItemCard({
  testId,
  picture,
  children,
}: {
  testId: string;
  /** Fills the card's top; the caller puts any floating action on it. */
  picture: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={CARD} data-testid={testId}>
      <div className="relative">{picture}</div>
      <Stack gap={8} p="sm" className="flex-1">
        {children}
      </Stack>
    </div>
  );
}

/** Equal rows, so a trailing "get another" card is an item card's size even alone on its row. */
export function EventItemGrid({
  testId,
  style,
  children,
}: {
  testId: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <SimpleGrid
      cols={{ base: 2, md: 3, lg: 4 }}
      spacing="md"
      style={{ gridAutoRows: '1fr', ...style }}
      data-testid={testId}
    >
      {children}
    </SimpleGrid>
  );
}
