/**
 * THE SHELF'S EDGE ARROW OWNS ITS WHOLE STRIP, AND A SHELF REMEMBERS ITS PLACE.
 *
 * Geometry tier, not `component`: the strip is positioned and the row scrolls only with the real
 * Tailwind cascade, which the `component` tier does not load (see `test/geometry-setup.tsx`).
 * Cards are plain stand-ins that count clicks.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import { ShelfRow } from '~/components/Model/Landing/LandingShelf';
import { cascadeEvidence, nextLayout, renderAtViewport } from '../../../../test/geometry-setup';

const opened = vi.fn();

function Shelf({ scrollKey }: { scrollKey?: string }) {
  return (
    <div style={{ width: 800 }}>
      <ShelfRow scrollKey={scrollKey}>
        {Array.from({ length: 12 }, (_, i) => (
          <div key={i} role="listitem" className="h-[200px] w-[300px] shrink-0">
            <button type="button" className="size-full" onClick={() => opened(i)}>
              card {i}
            </button>
          </div>
        ))}
      </ShelfRow>
    </div>
  );
}

const desktop = { width: 1280, height: 800 };
const row = () => document.querySelector<HTMLElement>('[role="list"]')!;

afterEach(() => {
  opened.mockClear();
  sessionStorage.clear();
});

describe('ShelfRow', () => {
  test('the real cascade is loaded, else the assertions below are vacuous', async () => {
    await renderAtViewport(<Shelf />, desktop);
    expect(cascadeEvidence().tailwindFlexUtilityResolves).toBe(true);
    expect(getComputedStyle(row()).overflowX).toBe('auto');
  });

  test('a click in the arrow strip away from the circle scrolls the shelf and opens no card', async () => {
    await renderAtViewport(<Shelf />, desktop);
    await nextLayout();
    const next = page.getByRole('button', { name: 'Scroll right' });
    await expect.element(next).toBeVisible();
    expect(row().scrollLeft).toBe(0);

    // Inside the strip but off the 36px circle (which hugs the strip's outer edge, at mid-height): over a card.
    await next.click({ position: { x: 90, y: 160 } });

    await expect.poll(() => row().scrollLeft).toBeGreaterThan(0);
    expect(opened).not.toHaveBeenCalled();
  });

  test('a remounted shelf returns to where it was left, per shelf', async () => {
    await renderAtViewport(<Shelf scrollKey="hot" />, desktop);
    await nextLayout();
    row().scrollLeft = 640;
    await expect.poll(() => sessionStorage.getItem('shelf-scroll:hot')).toBe('640');
    cleanup();

    await renderAtViewport(<Shelf scrollKey="hot" />, desktop);
    await expect.poll(() => row().scrollLeft).toBe(640);
  });

  test('another shelf key starts at the beginning', async () => {
    sessionStorage.setItem('shelf-scroll:hot', '640');
    await renderAtViewport(<Shelf scrollKey="for-you" />, desktop);
    await nextLayout();
    expect(row().scrollLeft).toBe(0);
  });
});
