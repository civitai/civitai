import React from 'react';
import { describe, expect, test, vi } from 'vitest';
import { nextLayout, renderAtViewport } from '../../../test/geometry-setup';
import { MasonryContainer } from '~/components/MasonryColumns/MasonryContainer';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';

// The masonry grid is laid out twice: the server render sizes it with the stylesheet's container
// queries alone, and after hydration the provider's measured width is written inline on top. Any
// width where the two disagree moves the whole grid once the page becomes interactive, which
// real-user layout-shift data reports as the largest shift source on the feed pages.

const queries = () => document.querySelector<HTMLElement>('[data-testid="feed"]')!.parentElement!;

async function renderFeed(width: number) {
  await renderAtViewport(
    <div style={{ width }}>
      <MasonryProvider columnWidth={320}>
        <MasonryContainer>
          <div data-testid="feed" style={{ height: 400 }} />
        </MasonryContainer>
      </MasonryProvider>
    </div>,
    { width: width + 100, height: 900 }
  );
  // The provider's first measurement lands in a layout effect, later ones through a 100ms-debounced
  // ResizeObserver: wait until the inline width is on AND unchanged across a full debounce period,
  // so a late follow-up cannot be read as the settled state (no fixed sleep).
  await vi.waitFor(
    async () => {
      const first = queries().style.width;
      expect(first).not.toBe('');
      await new Promise((r) => setTimeout(r, 150));
      expect(queries().style.width).toBe(first);
    },
    { timeout: 5000, interval: 0 }
  );
  await nextLayout();
}

const rect = (el: Element) => {
  const r = el.getBoundingClientRect();
  return { left: Math.round(r.left), width: Math.round(r.width) };
};

/** Where the grid sits with the inline width taken off: what the server render paints. */
async function serverRenderedRect(el: HTMLElement) {
  const inline = el.style.width;
  el.style.width = '';
  await nextLayout();
  const before = rect(el);
  el.style.width = inline;
  await nextLayout();
  return before;
}

describe('MasonryContainer: hydration does not move the grid', () => {
  // Outer width -> the grid's left edge and width. The container pads 16px each side, and the
  // container queries size the grid from what is inside that padding. 1340 and 1010 lie in the
  // 32px band per column count where the padded and unpadded boxes fit different column counts;
  // 1440 and 1920 fit the same count either way (controls).
  test.each([
    [1340, { left: 174, width: 992 }],
    [1010, { left: 177, width: 656 }],
    [1440, { left: 56, width: 1328 }],
    [1920, { left: 128, width: 1664 }],
  ])('at %ipx the settled grid is where the server render put it', async (width, expected) => {
    await renderFeed(width);
    const el = queries();
    const settled = rect(el);
    expect(settled).toEqual(expected);
    expect(await serverRenderedRect(el)).toEqual(expected);
  });
});
