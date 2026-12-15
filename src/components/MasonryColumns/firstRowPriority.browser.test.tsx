import React, { useRef } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { MasonryColumnsVirtual } from '~/components/MasonryColumns/MasonryColumnsVirtual';
import { MasonryGridVirtual } from '~/components/MasonryColumns/MasonryGridVirtual';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import type { MasonryRenderItemProps } from '~/components/MasonryColumns/masonry.types';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { renderWithProviders } from '../../../test/component-setup';
import type * as AdsProvider from '~/components/Ads/AdsProvider';
import type * as AdsUtils from '~/components/Ads/ads.utils';
import type * as BrowsingLevelProvider from '~/components/BrowsingLevel/BrowsingLevelProvider';

// The grid, not the card, knows which cells are on screen when the feed first paints, so the grid
// marks them: `priority` on its first row and nowhere else, and only when the page opts in with
// `firstRowPriority`. A card passes it on to its image, which then loads at once and ahead of the
// rest. One priority image per column, never a whole feed — they all compete for bandwidth — and
// never on a grid whose page did not ask (search results, tag and hub pages, collections, …).

vi.mock('~/components/Ads/AdsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof AdsProvider>()),
  useAdsContext: () => ({ adsEnabled: false, useDirectAds: false }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelProvider>()),
  useBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/components/Ads/ads.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof AdsUtils>()),
  useCreateAdFeed: () => (args: { data: unknown[] }) =>
    args.data.map((item) => ({ type: 'data' as const, data: item })),
}));

// 3 columns of 200px fit the 700px gallery (gap 16): 3*200 + 2*16 = 632.
const COLUMN_WIDTH = 200;
const COLUMNS = 3;
const ITEM_HEIGHT = 150;

type Item = { id: number };
const items: Item[] = Array.from({ length: 30 }, (_, i) => ({ id: i }));

function Cell({ data, priority }: MasonryRenderItemProps<Item>) {
  return (
    <div
      data-testid="cell"
      data-id={data.id}
      data-priority={priority === true ? 'yes' : 'no'}
      style={{ height: ITEM_HEIGHT }}
    />
  );
}

function Gallery({ children }: { children: React.ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <ScrollAreaContext.Provider value={{ ref: scrollRef as React.RefObject<HTMLDivElement> }}>
      <ContainerProvider containerName="main" style={{ width: 700 }}>
        <div ref={scrollRef} style={{ height: 600, width: 700, overflowY: 'auto' }}>
          <MasonryProvider
            columnWidth={COLUMN_WIDTH}
            maxColumnCount={COLUMNS}
            gap={16}
            style={{ width: 700 }}
          >
            {children}
          </MasonryProvider>
        </div>
      </ContainerProvider>
    </ScrollAreaContext.Provider>
  );
}

/** Rendered cell ids, split by whether the grid marked them priority. */
function cellsByPriority() {
  const cells = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="cell"]'));
  const ids = (flag: string) =>
    cells
      .filter((cell) => cell.dataset.priority === flag)
      .map((cell) => Number(cell.dataset.id))
      .sort((a, b) => a - b);
  return { priority: ids('yes'), rest: ids('no') };
}

describe('MasonryGridVirtual (the models feed)', () => {
  function renderGrid(firstRowPriority?: boolean) {
    renderWithProviders(
      <Gallery>
        <MasonryGridVirtual
          data={items}
          render={Cell}
          itemId={(item) => item.id}
          firstRowPriority={firstRowPriority}
        />
      </Gallery>
    );
  }

  test('opted in: marks exactly the first row', async () => {
    renderGrid(true);
    await vi.waitFor(() => expect(cellsByPriority().rest.length).toBeGreaterThan(0));
    const { priority, rest } = cellsByPriority();
    // Row-major: the first row is items 0..COLUMNS-1.
    expect(priority).toEqual([0, 1, 2]);
    expect(Math.min(...rest)).toBe(COLUMNS);
  });

  test('not opted in: marks nothing', async () => {
    renderGrid();
    await vi.waitFor(() => expect(cellsByPriority().rest.length).toBeGreaterThan(0));
    // The same cells rendered, the first row among them, and none of them priority.
    expect(cellsByPriority().rest.slice(0, COLUMNS)).toEqual([0, 1, 2]);
    expect(cellsByPriority().priority).toEqual([]);
  });
});

describe('MasonryColumnsVirtual (the posts feed, profile image tabs)', () => {
  function renderColumns(firstRowPriority?: boolean) {
    renderWithProviders(
      <Gallery>
        <MasonryColumnsVirtual
          data={items}
          render={Cell}
          imageDimensions={() => ({ width: COLUMN_WIDTH, height: ITEM_HEIGHT })}
          itemId={(item) => item.id}
          firstRowPriority={firstRowPriority}
        />
      </Gallery>
    );
  }
  const columns = () =>
    Array.from(document.querySelectorAll('div.mx-auto.flex.justify-center.gap-4 > div'));

  test('opted in: marks the top cell of each column', async () => {
    renderColumns(true);
    await vi.waitFor(() => expect(cellsByPriority().rest.length).toBeGreaterThan(0));
    expect(cellsByPriority().priority).toHaveLength(COLUMNS);
    expect(columns()).toHaveLength(COLUMNS);
    for (const column of columns()) {
      const tops = Array.from(column.querySelectorAll<HTMLElement>('[data-testid="cell"]'))
        .map((cell) => ({ id: cell.dataset.priority, top: cell.getBoundingClientRect().top }))
        .sort((a, b) => a.top - b.top);
      expect(tops.map((cell) => cell.id)).toEqual(['yes', ...tops.slice(1).map(() => 'no')]);
    }
  });

  test('not opted in: marks nothing', async () => {
    renderColumns();
    await vi.waitFor(() => expect(cellsByPriority().rest.length).toBeGreaterThan(0));
    expect(columns()).toHaveLength(COLUMNS);
    expect(cellsByPriority().priority).toEqual([]);
  });
});
