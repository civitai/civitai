import React, { useRef } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { MasonryGrid } from '~/components/MasonryColumns/MasonryGrid';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import type { MasonryRenderItemProps } from '~/components/MasonryColumns/masonry.types';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { AdsContext } from '~/components/Ads/AdsProvider';
import { renderWithProviders } from '../../../test/component-setup';

// Search results (/search/models) change in place when a filter, sort or query changes: the grid
// keeps showing the old hits until the new ones arrive, then re-renders. A card whose id is in both
// result sets kept its DOM node and moved to its new cell, which the browser scores as a layout
// shift: the response lands well after the click, outside the 500ms input exemption. Real-user data
// attributed most of the page's CLS to exactly those moving cards. These tests read the browser's
// own layout-shift entries rather than inferring movement from the markup.

const NO_ADS = { adsEnabled: false, adTagAllowed: false, useDirectAds: false };
const COLUMN_WIDTH = 200;
const COLUMNS = 3;
const ITEM_HEIGHT = 150;

type Item = { id: number };
const ids = (from: number, count: number): Item[] =>
  Array.from({ length: count }, (_, i) => ({ id: from + i }));

function Cell({ data }: MasonryRenderItemProps<Item>) {
  // Painted, so the browser tracks it as a shift source.
  return (
    <div
      data-testid="cell"
      data-id={data.id}
      style={{ height: ITEM_HEIGHT, background: 'rebeccapurple' }}
    />
  );
}

function Gallery({ data }: { data: Item[] }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <AdsContext.Provider value={NO_ADS}>
      <ScrollAreaContext.Provider value={{ ref: scrollRef as React.RefObject<HTMLDivElement> }}>
        <ContainerProvider containerName="main" style={{ width: 700 }}>
          <div ref={scrollRef} style={{ height: 600, width: 700, overflowY: 'auto' }}>
            <MasonryProvider
              columnWidth={COLUMN_WIDTH}
              maxColumnCount={COLUMNS}
              gap={16}
              style={{ width: 700 }}
            >
              <MasonryGrid data={data} render={Cell} itemId={(item) => item.id} />
            </MasonryProvider>
          </div>
        </ContainerProvider>
      </ScrollAreaContext.Provider>
    </AdsContext.Provider>
  );
}

const frames = (n = 2) =>
  new Promise<void>((resolve) => {
    const step = (left: number) =>
      left === 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
    step(n);
  });

/** Sum of the layout-shift scores the browser reports while `change` runs and paints. */
async function shiftDuring(change: () => void) {
  const entries: { value: number; hadRecentInput: boolean }[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      entries.push(entry as unknown as { value: number; hadRecentInput: boolean });
  });
  observer.observe({ type: 'layout-shift' });
  change();
  await frames(4);
  observer.takeRecords().forEach((entry) => entries.push(entry as never));
  observer.disconnect();
  // No input in these tests, so every entry would count toward CLS.
  expect(entries.every((entry) => !entry.hadRecentInput)).toBe(true);
  return entries.reduce((sum, entry) => sum + entry.value, 0);
}

const cell = (id: number) =>
  document.querySelector<HTMLElement>(`[data-testid="cell"][data-id="${id}"]`);

async function renderGrid(data: Item[]) {
  const screen = renderWithProviders(<Gallery data={data} />);
  await vi.waitFor(() => expect(cell(data[0].id)).not.toBeNull());
  await frames(4);
  return screen;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('MasonryGrid: replacing the results does not shift the cards', () => {
  // Three replacements of the same length, so a fix that only handles one shape, or tells a page
  // load from a replacement by length or by the first hit alone, cannot pass them all: new results
  // ahead of the old ones (a filter or query change), the same set in another order (a sort), and
  // the same top hit with new ones after it.
  test.each([
    ['new hits ahead of the old ones', [...ids(100, 3), ...ids(0, 27)], 0],
    ['the same hits re-sorted', [...ids(0, 30)].reverse(), 0],
    ['the same top hit, new ones after it', [...ids(0, 1), ...ids(100, 3), ...ids(1, 26)], 1],
  ])('%s: no layout shift', async (_, next, moved) => {
    const screen = await renderGrid(ids(0, 30));
    // Control for the instrument: the cards really would move. The replacement puts this card in
    // another cell.
    const before = cell(moved)!.getBoundingClientRect();
    const shift = await shiftDuring(() => screen.rerender(<Gallery data={next} />));
    const after = cell(moved)!.getBoundingClientRect();
    expect([after.left, after.top]).not.toEqual([before.left, before.top]);
    expect(shift).toBe(0);
  });

  test('instrument control: a card that moves under its own node is scored as a shift', async () => {
    await renderGrid(ids(0, 30));
    // Push the whole grid down from outside: same nodes, new place. If this read 0 the observer
    // would be wired to nothing and the zero above would mean nothing.
    const grid = cell(0)!.parentElement!;
    const shift = await shiftDuring(() => {
      grid.style.marginTop = '200px';
    });
    expect(shift).toBeGreaterThan(0);
  });

  test('loading the next page keeps the cards already shown', async () => {
    const first = ids(0, 30);
    const screen = await renderGrid(first);
    const node = cell(0);
    const shift = await shiftDuring(() =>
      screen.rerender(<Gallery data={[...first, ...ids(30, 30)]} />)
    );
    // The same node: infinite scroll must not remount (and re-fade, re-observe) what is on screen.
    expect(cell(0)).toBe(node);
    expect(shift).toBe(0);
  });
});
