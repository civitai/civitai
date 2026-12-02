import { Button } from '@mantine/core';
import { IconShoppingBag } from '@tabler/icons-react';
import { EventSectionHeading } from '~/components/Events/ScoredEvent/EventSectionHeading';
import { MysteryBoxCatalogCard } from '~/components/MysteryBox/MysteryBoxCatalogCard';
import { useEventMysteryBoxCatalog } from '~/components/MysteryBox/useEventMysteryBoxes';
import { useMysteryBoxesShown } from '~/components/MysteryBox/useMysteryBoxesShown';
import { NextLink } from '~/components/NextLink/NextLink';
import { TREE_FARM_EVENT } from './tree-farm.types';

export function TreeFarmShopSection() {
  const boxes = useEventMysteryBoxCatalog(TREE_FARM_EVENT);
  const boxesShown = useMysteryBoxesShown();
  return (
    <section className="flex flex-col gap-4" aria-label="Ornament shop">
      <EventSectionHeading
        icon={IconShoppingBag}
        color="red"
        title="Ornament shop"
        subtitle={
          boxesShown
            ? 'More ornaments to hang. Some only come from the Mystery Box.'
            : 'More ornaments to hang.'
        }
      >
        <Button component={NextLink} href="/shop" variant="subtle" size="compact-sm">
          Open the shop
        </Button>
      </EventSectionHeading>
      {boxes.map((box) => (
        <MysteryBoxCatalogCard key={box.boxDefinitionId} box={box} />
      ))}
    </section>
  );
}
