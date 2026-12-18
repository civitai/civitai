import { useMemo, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { PrependScrollAnchor } from '~/components/ScrollArea/PrependScrollAnchor';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';

const ITEM_PX = 280;
const VIEWPORT_PX = 640;

function List({
  ids,
  anchored = true,
  browserAnchoring = true,
}: {
  ids: string[];
  anchored?: boolean;
  browserAnchoring?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const context = useMemo(() => ({ ref }), []);
  const items = ids.map((id) => (
    <div key={id} id={id} style={{ height: ITEM_PX, flexShrink: 0 }}>
      {id}
    </div>
  ));
  return (
    <ScrollAreaContext.Provider value={context}>
      <div
        ref={ref}
        data-testid="scroller"
        style={{
          height: VIEWPORT_PX,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          overflowAnchor: browserAnchoring ? 'auto' : 'none',
        }}
      >
        {anchored ? <PrependScrollAnchor itemIds={ids}>{items}</PrependScrollAnchor> : items}
      </div>
    </ScrollAreaContext.Provider>
  );
}

let shifts: number;
let observer: PerformanceObserver;
beforeEach(() => {
  shifts = 0;
  observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as (PerformanceEntry & {
      value: number;
      hadRecentInput: boolean;
    })[]) {
      if (!entry.hadRecentInput) shifts += entry.value;
    }
  });
  observer.observe({ type: 'layout-shift' });
});
afterEach(() => observer.disconnect());

const frames = (n: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) => (left ? requestAnimationFrame(() => step(left - 1)) : resolve());
    step(n);
  });

const scroller = () => page.getByTestId('scroller').element() as HTMLDivElement;
const topOf = (id: string) =>
  document.getElementById(id)!.getBoundingClientRect().top - scroller().getBoundingClientRect().top;

const OLD = ['wf-3', 'wf-2', 'wf-1', 'wf-0'];

describe('a list that gains items above the ones on screen', () => {
  test('at the top: no layout shift, and the new item is scrolled into view', async () => {
    const screen = await renderWithProviders(<List ids={OLD} />);
    await frames(3);
    shifts = 0;

    await screen.rerender(<List ids={['wf-4', ...OLD]} />);
    await expect.poll(() => scroller().scrollTop, { timeout: 3000 }).toBe(0);
    await frames(3);

    expect(topOf('wf-4')).toBe(0);
    expect(shifts).toBeLessThan(0.01);
  });

  test('CONTROL: without the anchor the same insertion is a layout shift', async () => {
    const screen = await renderWithProviders(<List ids={OLD} anchored={false} />);
    await frames(3);
    shifts = 0;

    await screen.rerender(<List ids={['wf-4', ...OLD]} anchored={false} />);
    await frames(3);

    expect(shifts).toBeGreaterThan(0.1);
  });

  // Safari has no scroll anchoring of its own, so here this component is all that holds the list.
  test('scrolled down, no browser anchoring: what is on screen stays put, no jump to the top', async () => {
    const screen = await renderWithProviders(<List ids={OLD} browserAnchoring={false} />);
    scroller().scrollTop = 350;
    await frames(3);
    const before = topOf('wf-1');
    shifts = 0;

    await screen.rerender(<List ids={['wf-5', 'wf-4', ...OLD]} browserAnchoring={false} />);
    // Longer than the at-top case takes to scroll back, so a scroll to the top would have landed.
    await new Promise((resolve) => setTimeout(resolve, 1000));

    expect(topOf('wf-1')).toBe(before);
    expect(scroller().scrollTop).toBe(350 + 2 * ITEM_PX);
    expect(shifts).toBeLessThan(0.01);
  });

  test('scrolled down, the browser anchors: the list is not moved twice', async () => {
    const screen = await renderWithProviders(<List ids={OLD} />);
    scroller().scrollTop = 350;
    await frames(3);
    const before = topOf('wf-1');

    await screen.rerender(<List ids={['wf-5', 'wf-4', ...OLD]} />);
    await frames(6);

    expect(topOf('wf-1')).toBe(before);
    expect(scroller().scrollTop).toBe(350 + 2 * ITEM_PX);
  });

  // Browser anchoring off, so any scroll left is this component's own.
  test('a replaced list (a new filter) is not scrolled', async () => {
    const screen = await renderWithProviders(<List ids={OLD} browserAnchoring={false} />);
    scroller().scrollTop = 100;
    await frames(3);

    await screen.rerender(<List ids={['wf-9', 'wf-1', 'wf-3']} browserAnchoring={false} />);
    await frames(6);

    expect(scroller().scrollTop).toBe(100);
  });
});
