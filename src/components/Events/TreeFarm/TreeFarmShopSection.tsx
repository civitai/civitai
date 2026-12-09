import { memo } from 'react';
import { EventShop } from '~/components/Events/ScoredEvent/EventShop';
import { TreeFarmOrnamentShelf } from './TreeFarmOrnamentShelf';
import { TREE_FARM_EVENT, TREE_FARM_TIER_COLOR } from './tree-farm.types';

// Memoized: a page-level re-render (a line push, a poll) would otherwise redraw every shop tile.
export const TreeFarmShopSection = memo(function TreeFarmShopSection() {
  return (
    <EventShop
      event={TREE_FARM_EVENT}
      color="red"
      boxColor="var(--mantine-color-red-6)"
      subtitle={(boxesShown) =>
        boxesShown
          ? 'More ornaments to hang. Some only come from the Mystery Box.'
          : 'More ornaments to hang.'
      }
    >
      <TreeFarmOrnamentShelf event={TREE_FARM_EVENT} color={TREE_FARM_TIER_COLOR} />
    </EventShop>
  );
});
