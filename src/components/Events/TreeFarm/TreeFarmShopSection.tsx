import { memo } from 'react';
import { EventShop } from '~/components/Events/ScoredEvent/EventShop';
import { TreeFarmHangNotice } from './TreeFarmHangNotice';
import { TreeFarmOrnamentShelf } from './TreeFarmOrnamentShelf';
import { TREE_FARM_EVENT, TREE_FARM_TIER_COLOR } from './tree-farm.types';

// Memo on a prop-less component is deliberate: it stops page re-renders (line push, poll) here.
export const TreeFarmShopSection = memo(function TreeFarmShopSection() {
  return (
    <EventShop
      event={TREE_FARM_EVENT}
      id="shop"
      color="red"
      boxColor="var(--mantine-color-red-6)"
      subtitle={(boxListed) =>
        boxListed
          ? 'More ornaments to hang. Some only come from the Mystery Box.'
          : 'More ornaments to hang.'
      }
      notice={<TreeFarmHangNotice />}
    >
      <TreeFarmOrnamentShelf event={TREE_FARM_EVENT} color={TREE_FARM_TIER_COLOR} />
    </EventShop>
  );
});
