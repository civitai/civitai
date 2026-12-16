import React, { useRef } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { MasonryColumnsVirtual } from '~/components/MasonryColumns/MasonryColumnsVirtual';
import { MasonryGrid } from '~/components/MasonryColumns/MasonryGrid';
import { MasonryGridVirtual } from '~/components/MasonryColumns/MasonryGridVirtual';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import type { MasonryRenderItemProps } from '~/components/MasonryColumns/masonry.types';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { AdsContext } from '~/components/Ads/AdsProvider';
import { renderWithProviders } from '../../../test/component-setup';

// A grid marks its first row `priority` only when the page opts in with `firstRowPriority`, and
// marks nothing otherwise. See `MasonryRenderItemProps.priority`.

// No ads: the grid then lays out only the feed's own items.
const NO_ADS = { adsEnabled: false, adTagAllowed: false, useDirectAds: false };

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

function Gallery({ children, columns = COLUMNS }: { children: React.ReactNode; columns?: number }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <AdsContext.Provider value={NO_ADS}>
      <ScrollAreaContext.Provider value={{ ref: scrollRef as React.RefObject<HTMLDivElement> }}>
        <ContainerProvider containerName="main" style={{ width: 700 }}>
          <div ref={scrollRef} style={{ height: 600, width: 700, overflowY: 'auto' }}>
            <MasonryProvider
              columnWidth={COLUMN_WIDTH}
              maxColumnCount={columns}
              gap={16}
              style={{ width: 700 }}
            >
              {children}
            </MasonryProvider>
          </div>
        </ContainerProvider>
      </ScrollAreaContext.Provider>
    </AdsContext.Provider>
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

describe('MasonryGrid (search results)', () => {
  function renderGrid(columns: number, firstRowPriority?: boolean) {
    renderWithProviders(
      <Gallery columns={columns}>
        <MasonryGrid
          data={items}
          render={Cell}
          itemId={(item) => item.id}
          firstRowPriority={firstRowPriority}
        />
      </Gallery>
    );
  }

  // Two column counts, so a first row of a fixed size cannot pass for both.
  test.each([
    [2, [0, 1]],
    [3, [0, 1, 2]],
  ])('opted in at %i columns: marks exactly the first row', async (columns, firstRow) => {
    renderGrid(columns, true);
    await vi.waitFor(() => expect(cellsByPriority().rest.length).toBeGreaterThan(0));
    const { priority, rest } = cellsByPriority();
    expect(priority).toEqual(firstRow);
    expect(Math.min(...rest)).toBe(columns);
  });

  test('not opted in: marks nothing', async () => {
    renderGrid(COLUMNS);
    await vi.waitFor(() => expect(cellsByPriority().rest.length).toBeGreaterThan(0));
    // Every cell rendered (the grid is not virtualized), none of them priority.
    expect(cellsByPriority().rest).toEqual(items.map((item) => item.id));
    expect(cellsByPriority().priority).toEqual([]);
  });
});
