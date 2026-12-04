import { Button } from '@mantine/core';
import { IconShoppingBag } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { MysteryBoxCard, MysteryBoxPackCard } from '~/components/MysteryBox/MysteryBoxCard';
import { MysteryBoxCatalogCard } from '~/components/MysteryBox/MysteryBoxCatalogCard';
import {
  useEventMysteryBoxCatalog,
  useEventMysteryBoxes,
} from '~/components/MysteryBox/useEventMysteryBoxes';
import { useMysteryBoxesShown } from '~/components/MysteryBox/useMysteryBoxesShown';
import { NextLink } from '~/components/NextLink/NextLink';

/**
 * The shop section of an event page: the event's mystery box and its pack. Boxes the viewer holds
 * always get the box card; otherwise the catalog card, which is empty for a viewer who hid boxes.
 */
export function EventShop({
  event,
  color,
  boxColor = 'var(--mantine-color-violet-5)',
  title = 'Ornament shop',
  subtitle,
  children,
}: {
  event: string;
  color: string;
  boxColor?: string;
  title?: string;
  subtitle: (boxesShown: boolean) => string;
  /** Rendered under the box: the event's other items for sale. */
  children?: ReactNode;
}) {
  const boxes = useEventMysteryBoxes(event);
  const catalog = useEventMysteryBoxCatalog(event, boxes.length === 0);
  const boxesShown = useMysteryBoxesShown();
  return (
    <section className="flex flex-col gap-4" aria-label={title}>
      <EventSectionHeading
        icon={IconShoppingBag}
        color={color}
        title={title}
        subtitle={subtitle(boxesShown)}
      >
        <Button component={NextLink} href="/shop" variant="subtle" size="compact-sm">
          Open the shop
        </Button>
      </EventSectionHeading>
      {boxes.length > 0
        ? boxes.map((view) => (
            <div key={view.boxDefinitionId} className="flex flex-col gap-4">
              <MysteryBoxCard source={{ event }} view={view} color={boxColor} />
              <MysteryBoxPackCard source={{ event }} view={view} color={boxColor} />
            </div>
          ))
        : catalog.map((box) => (
            <MysteryBoxCatalogCard key={box.boxDefinitionId} box={box} signedInNote={null} />
          ))}
      {children}
    </section>
  );
}
