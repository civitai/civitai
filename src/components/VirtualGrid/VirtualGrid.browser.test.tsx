import { useRef, useState } from 'react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { VirtualGrid } from './VirtualGrid';

const ITEM_HEIGHT = 20;
const SCROLLBAR = 17;

// Rigid like the badges the grid holds, so a row too wide overflows instead of squeezing.
function Cell({ data, width }: { data: number; width: number }) {
  return (
    <div data-testid="cell" style={{ width, height: ITEM_HEIGHT, flexShrink: 0 }}>
      item-{data}
    </div>
  );
}

const cells = () => document.querySelectorAll<HTMLElement>('[data-testid="cell"]');
const rect = (i: number) => cells()[i].getBoundingClientRect();
const scrollBox = () => {
  const box = cells()[0]?.parentElement?.parentElement?.parentElement;
  if (!box) throw new Error('no scroll box');
  return box;
};

const items = Array.from({ length: 10_000 }, (_, i) => i);

async function renderGrid(width = 640) {
  await renderWithProviders(
    <div style={{ width }} className="grid-under-test">
      {/* The test browser hides scrollbars; a border takes width from the box the same way. */}
      <style>{`.grid-under-test > div { border-right: ${SCROLLBAR}px solid transparent; }`}</style>
      <VirtualGrid
        items={items}
        render={Cell}
        getKey={(x) => x}
        columnWidth={140}
        maxColumnCount={4}
        gap={4}
        estimateRowHeight={ITEM_HEIGHT}
        maxHeight={250}
      />
    </div>
  );
  await expect.element(page.getByText('item-0', { exact: true })).toBeInTheDocument();
  // Column count follows the measured width, which lands after mount.
  await expect.poll(() => rect(3).top).toBe(rect(0).top);
}

describe('VirtualGrid', () => {
  test('mounts only the rows near the viewport', async () => {
    await renderGrid();
    expect(cells().length).toBeGreaterThan(0);
    expect(cells().length).toBeLessThan(200);
  });

  test('stretches cells to fill the row', async () => {
    await renderGrid();
    const rowWidth = rect(3).right - rect(0).left;
    expect(rowWidth).toBeLessThanOrEqual(scrollBox().clientWidth);
    expect(rowWidth).toBeGreaterThan(scrollBox().clientWidth - 4);
  });

  test('caps a row at maxColumnCount when more columns would fit', async () => {
    await renderGrid(1200);
    expect(rect(4).top).toBeGreaterThan(rect(0).top);
  });

  test('rows fit beside a scrollbar that takes width, so nothing scrolls sideways', async () => {
    await renderGrid();
    const box = scrollBox();
    expect(box.offsetWidth - box.clientWidth).toBeGreaterThanOrEqual(SCROLLBAR);
    expect(box.scrollWidth).toBe(box.clientWidth);
  });

  test('scrolling to the end mounts the last item', async () => {
    await renderGrid();
    const box = scrollBox();
    box.scrollTop = box.scrollHeight;
    await expect.element(page.getByText('item-9999', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText('item-0', { exact: true })).not.toBeInTheDocument();
  });
});

const HEADER = 600;

// The page's ScrollArea: positioned, so the grid can measure its offset within it.
function PageScroll({
  estimateRowHeight = ITEM_HEIGHT,
  mountLater = false,
}: {
  estimateRowHeight?: number | ((cellWidth: number) => number);
  /** Hold the grid back until the button is pressed, so the page can be scrolled first. */
  mountLater?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(!mountLater);
  return (
    <ScrollAreaContext.Provider value={{ ref }}>
      <button onClick={() => setMounted(true)}>mount grid</button>
      <div
        ref={ref}
        data-testid="page"
        // No scroll anchoring: it would jump past a grid mounted above the spacer.
        style={{ height: 400, overflowY: 'auto', position: 'relative', overflowAnchor: 'none' }}
      >
        <div style={{ height: HEADER }}>header</div>
        <div style={{ width: 640 }} data-testid="grid-slot">
          {mounted ? (
            <VirtualGrid
              items={items}
              render={Cell}
              getKey={(x) => x}
              columnWidth={140}
              maxColumnCount={4}
              gap={4}
              estimateRowHeight={estimateRowHeight}
            />
          ) : null}
        </div>
        {/* Keeps the page scrollable while the grid is absent or not yet measured. */}
        {mountLater && <div style={{ height: 100_000 }} />}
      </div>
    </ScrollAreaContext.Provider>
  );
}

describe('VirtualGrid without maxHeight (scrolls with the page)', () => {
  const pageBox = () => document.querySelector<HTMLElement>('[data-testid="page"]')!;
  const renderPage = async () => {
    await renderWithProviders(<PageScroll />);
    await expect.element(page.getByText('item-0', { exact: true })).toBeInTheDocument();
    await expect.poll(() => rect(3).top).toBe(rect(0).top);
  };

  test('starts below the content above it and mounts only the rows near the viewport', async () => {
    await renderPage();
    expect(rect(0).top - pageBox().getBoundingClientRect().top).toBe(HEADER);
    expect(cells().length).toBeLessThan(200);
  });

  test('scrolling the page to the end mounts the last item and drops the first', async () => {
    await renderPage();
    const box = pageBox();
    box.scrollTop = box.scrollHeight;
    await expect.element(page.getByText('item-9999', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText('item-0', { exact: true })).not.toBeInTheDocument();
  });

  test('a row scrolled into view sits where the page scrolled to, not offset by the header', async () => {
    await renderPage();
    const box = pageBox();
    box.scrollTop = HEADER + 50 * (ITEM_HEIGHT + 4);
    await expect.element(page.getByText('item-200', { exact: true })).toBeInTheDocument();
    const cell = [...cells()].find((c) => c.textContent === 'item-200')!;
    expect(cell.getBoundingClientRect().top - box.getBoundingClientRect().top).toBeCloseTo(0, -1);
  });

  test('mounted into a page already scrolled down, it renders the rows at that scroll position', async () => {
    await renderWithProviders(<PageScroll mountLater />);
    const box = pageBox();
    box.scrollTop = HEADER + 50 * (ITEM_HEIGHT + 4);
    await page.getByRole('button', { name: 'mount grid' }).click();
    await expect.element(page.getByText('item-200', { exact: true })).toBeInTheDocument();
    expect(box.scrollTop).toBe(HEADER + 50 * (ITEM_HEIGHT + 4));
    await expect.element(page.getByText('item-0', { exact: true })).not.toBeInTheDocument();
  });

  test('a function estimateRowHeight sizes the unmounted rows from the cell width', async () => {
    await renderWithProviders(<PageScroll estimateRowHeight={(w) => w} />);
    await expect.element(page.getByText('item-0', { exact: true })).toBeInTheDocument();
    await expect.poll(() => rect(3).top).toBe(rect(0).top);
    const cellWidth = cells()[0].getBoundingClientRect().width;
    const slot = document.querySelector<HTMLElement>('[data-testid="grid-slot"]')!;
    // 2,500 rows, nearly all unmounted: the total follows the estimate, not the 20px cells.
    expect(slot.offsetHeight).toBeGreaterThan(2400 * cellWidth);
  });
});
