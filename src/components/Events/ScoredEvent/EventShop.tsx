import { Button } from '@mantine/core';
import { IconShoppingBag } from '@tabler/icons-react';
import { useEffect, type ReactNode } from 'react';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { MysteryBoxCard, MysteryBoxPackCard } from '~/components/MysteryBox/MysteryBoxCard';
import { MysteryBoxCatalogCard } from '~/components/MysteryBox/MysteryBoxCatalogCard';
import {
  useEventMysteryBoxCatalog,
  useEventMysteryBoxes,
} from '~/components/MysteryBox/useEventMysteryBoxes';
import { NextLink } from '~/components/NextLink/NextLink';

/**
 * The shop section of an event page: the event's mystery box and its pack. Boxes the viewer holds
 * always get the box card; otherwise the catalog card, which is empty for a viewer who hid boxes.
 */
export function EventShop({
  event,
  id,
  color,
  boxColor = 'var(--mantine-color-violet-5)',
  title = 'Ornament shop',
  subtitle,
  notice,
  children,
}: {
  event: string;
  /** Anchor for deep links and jump buttons. */
  id?: string;
  color: string;
  boxColor?: string;
  title?: string;
  /** `boxListed`: a box card renders below. The server lists none in some regions or states. */
  subtitle: (boxListed: boolean) => string;
  /** Rendered above everything for sale. */
  notice?: ReactNode;
  /** Rendered under the box: the event's other items for sale. */
  children?: ReactNode;
}) {
  const boxes = useEventMysteryBoxes(event);
  // Event pages render client-side behind an access check, so the browser's own jump to `#id` on
  // load finds nothing.
  useEffect(() => {
    if (id && window.location.hash === `#${id}`) document.getElementById(id)?.scrollIntoView();
  }, [id]);
  const catalog = useEventMysteryBoxCatalog(event, boxes.length === 0);
  return (
    <section id={id} className="flex scroll-mt-20 flex-col gap-4" aria-label={title}>
      <EventSectionHeading
        icon={IconShoppingBag}
        color={color}
        title={title}
        subtitle={subtitle(boxes.length > 0 || catalog.length > 0)}
      >
        <Button component={NextLink} href="/shop" variant="subtle" size="compact-sm">
          Open the shop
        </Button>
      </EventSectionHeading>
      {notice}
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
