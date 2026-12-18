import { Button, useComputedColorScheme } from '@mantine/core';
import React, { useMemo, useState } from 'react';
import type { MasonryRenderItemProps } from '~/components/MasonryColumns/masonry.types';
import { useCreateAdFeed } from '~/components/Ads/ads.utils';
import { useAdsContext } from '~/components/Ads/AdsProvider';
import { useMasonryContext } from '~/components/MasonryColumns/MasonryProvider';
import { Text } from '@mantine/core';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { IconCaretRightFilled } from '@tabler/icons-react';
import Image from 'next/image';
import { AdFeed } from '~/components/Ads/AdPlacements';
import { TwCard } from '~/components/TwCard/TwCard';
import { AdUnitRenderable } from '~/components/Ads/AdUnitRenderable';
import classes from './MasonryGrid.module.scss';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import { useIsMobile } from '~/hooks/useIsMobile';

type Props<TData> = {
  data: TData[];
  render: React.ComponentType<MasonryRenderItemProps<TData>>;
  itemId?: (data: TData) => string | number;
  empty?: React.ReactNode;
  withAds?: boolean;
  /**
   * Mark the first row `priority` (see `MasonryRenderItemProps`), as `MasonryGridVirtual` does.
   * Opt-in: only a page whose first row is on screen at first paint should ask.
   */
  firstRowPriority?: boolean;
};

export function MasonryGrid<TData>({
  data,
  render: RenderComponent,
  itemId,
  empty = null,
  withAds,
  firstRowPriority,
}: Props<TData>) {
  const colorScheme = useComputedColorScheme('dark');
  const { columnCount, columnWidth, columnGap, rowGap, maxSingleColumnWidth } = useMasonryContext();

  const { adsEnabled, useDirectAds } = useAdsContext();
  const browsingLevel = useBrowsingLevelDebounced();
  const isMobile = useIsMobile();
  // Programmatic ads (civitai.com) render on all devices; direct ads (civitai.red) are mobile-only.
  const adsReallyAreEnabled =
    adsEnabled && getIsSafeBrowsingLevel(browsingLevel) && withAds && (!useDirectAds || isMobile);
  const createAdFeed = useCreateAdFeed();
  const items = useMemo(
    () =>
      createAdFeed({
        data,
        columnCount,
        options: adsReallyAreEnabled
          ? [
              {
                width: 300,
                height: 250,
                AdUnit: AdFeed,
              },
            ]
          : undefined,
      }),
    [columnCount, data, adsReallyAreEnabled]
  );
  const generation = useReplacementGeneration(itemId ? data.map(itemId) : undefined);

  return items.length ? (
    <div
      className={classes.grid}
      style={{
        gridTemplateColumns:
          columnCount === 1
            ? `minmax(${columnWidth}px, ${maxSingleColumnWidth}px)`
            : `repeat(${columnCount}, ${columnWidth}px)`,
        columnGap,
        rowGap,
      }}
    >
      {items.map((item, index) => {
        // Ads keep their slot keys: `createAdFeed` keeps their positions for a column count, so a
        // new result set does not move them, and remounting one would request a new ad.
        const key =
          item.type === 'data' ? `${generation}:${itemId?.(item.data) ?? index}` : `ad_${index}`;

        return item.type === 'data' ? (
          <RenderComponent
            key={key}
            index={index}
            data={item.data}
            width={columnWidth}
            height={columnWidth}
            // The first row is the grid's first `columnCount` cells, ads included.
            priority={!!firstRowPriority && index < columnCount}
          />
        ) : (
          <AdUnitRenderable key={key}>
            <TwCard className="mx-auto min-w-80 justify-between gap-2 border p-2 shadow">
              <div className="flex flex-col items-center  gap-2">
                <Image
                  src={`/images/logo_${colorScheme}_mode.png`}
                  alt="Civitai logo"
                  height={30}
                  width={142}
                />
                <Text>Become a Member to turn off ads today.</Text>
                <Button
                  component={Link}
                  href="/pricing"
                  size="compact-sm"
                  color="green"
                  variant="outline"
                  className="w-24"
                >
                  <Text fw={500}>Do It</Text>
                  <IconCaretRightFilled size={16} />
                </Button>
              </div>

              <div>
                <item.data.AdUnit />
              </div>
            </TwCard>
          </AdUnitRenderable>
        );
      })}
    </div>
  ) : (
    <div style={{ height: columnWidth }}>{empty}</div>
  );
}

/**
 * Counts the times the list was replaced rather than extended, for the cards' keys.
 *
 * When a search's filter, sort or query changes, the old hits stay on screen until the new ones
 * arrive. A card whose id is in both sets would keep its node and move to its new cell, and the
 * browser scores that move as a layout shift: it lands after the response, outside the 500ms input
 * exemption. A new generation gives every card a new key, so the new results paint as new nodes,
 * which are not shifts. Loading the next page only appends, keeps the generation, and leaves the
 * cards on screen untouched.
 */
function useReplacementGeneration(ids: (string | number)[] | undefined) {
  const [state, setState] = useState({ ids, generation: 0 });
  if (ids && state.ids && ids.join(',') !== state.ids.join(',')) {
    const extended = state.ids.length <= ids.length && state.ids.every((id, i) => ids[i] === id);
    // Updating state while rendering is React's pattern for deriving from the previous render:
    // it re-renders before committing, so the stale keys never reach the DOM.
    setState({ ids, generation: extended ? state.generation : state.generation + 1 });
    return extended ? state.generation : state.generation + 1;
  }
  return state.generation;
}
