import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import Router from 'next/router';
import { useRef } from 'react';
import { beforeEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { SubNav2 } from '~/components/AppLayout/SubNav';
import { FeedControlsAnchor } from '~/components/Landing/FeedControlsDock';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';

beforeEach(() => {
  Router.query = {};
  Router.pathname = '/music';
});

function Layout({ dockFilters, anchored = true }: { dockFilters: boolean; anchored?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    // The site tabs read the viewer's settings over tRPC; left unanswered, nothing here is about them.
    <ScrollAreaContext.Provider value={{ ref }}>
      <ScriptedTrpcNetwork answer={() => undefined}>
        {/* The app's page is a size container; the sub-nav's phone row keys on it. */}
        <div
          ref={ref}
          className="@container"
          data-testid="scroller"
          style={{ height: 600, overflowY: 'auto' }}
        >
          <div data-subnav="" className="sticky top-0">
            <SubNav2 filters={<button>Sort in subnav</button>} dockFilters={dockFilters} />
          </div>
          <div style={{ height: 800 }}>Landing sections</div>
          {anchored && (
            <FeedControlsAnchor>
              <button>Sort inline</button>
            </FeedControlsAnchor>
          )}
          <div style={{ height: 3000 }}>Feed</div>
        </div>
      </ScriptedTrpcNetwork>
    </ScrollAreaContext.Provider>
  );
}

// Signed in, so the sub-nav has its gear and holds the docked copy's row.
const signedIn = { user: { id: 1 } };

const subnavSort = () => page.getByRole('button', { name: 'Sort in subnav', includeHidden: true });
const scroller = () => page.getByTestId('scroller').element() as HTMLDivElement;

test('the sub-nav shows the feed controls only while the inline ones are scrolled past', async () => {
  await renderWithProviders(<Layout dockFilters />, signedIn);
  await expect.element(page.getByRole('button', { name: 'Sort inline' })).toBeInTheDocument();
  await expect.element(subnavSort()).not.toBeVisible();

  scroller().scrollTop = 1200;
  await expect.element(subnavSort()).toBeVisible();

  scroller().scrollTop = 0;
  await expect.element(subnavSort()).not.toBeVisible();
});

test('without dockFilters the sub-nav keeps its filters wherever the page is', async () => {
  await renderWithProviders(<Layout dockFilters={false} />, signedIn);
  await expect.element(subnavSort()).toBeVisible();
});

// Navigating away while scrolled past unmounts the anchor; the next page must not inherit a docked bar.
test('the sub-nav drops the docked controls when the inline ones unmount', async () => {
  const screen = await renderWithProviders(<Layout dockFilters />, signedIn);
  scroller().scrollTop = 1200;
  await expect.element(subnavSort()).toBeVisible();

  await screen.rerender(<Layout dockFilters anchored={false} />);
  await expect.element(subnavSort()).not.toBeVisible();
});

// They dock while still inside the scroller: the sub-nav already covers them, so they would
// otherwise show nowhere.
test('the controls dock once half of them is under the sub-nav', async () => {
  await renderWithProviders(<Layout dockFilters />, signedIn);
  const inline = page.getByRole('button', { name: 'Sort inline' });
  await expect.element(inline).toBeInTheDocument();
  const subnavBottom = document.querySelector('[data-subnav]')!.getBoundingClientRect().bottom;
  const { top, height } = inline.element().getBoundingClientRect();
  // Two pixels past half covered: their bottom still shows below the sub-nav.
  scroller().scrollTop = top + height / 2 - subnavBottom + 2;
  expect(inline.element().getBoundingClientRect().bottom).toBeGreaterThan(subnavBottom);

  await expect.element(subnavSort()).toBeVisible();
});

// Safari has no scroll anchoring: a bar that grew a row as the controls docked jumped the feed.
test('on a phone the sub-nav keeps its height as the controls dock and undock', async () => {
  await page.viewport(390, 844);
  await renderWithProviders(<Layout dockFilters />, signedIn);
  const bar = () => document.querySelector<HTMLElement>('[data-subnav]')!.offsetHeight;
  await expect.element(subnavSort()).not.toBeVisible();
  const undocked = bar();

  scroller().scrollTop = 1200;
  await expect.element(subnavSort()).toBeVisible();
  expect(bar()).toBe(undocked);
});

test('on desktop the undocked copy takes no room beside the tabs', async () => {
  await page.viewport(1280, 900);
  await renderWithProviders(<Layout dockFilters />, signedIn);
  await expect.element(subnavSort()).not.toBeVisible();
  expect(subnavSort().element().getBoundingClientRect().width).toBe(0);
});

// Signed out there is no gear, so a reserved row would be an empty strip under the tabs.
test('on a phone, signed out, the sub-nav reserves no empty row before docking', async () => {
  await page.viewport(390, 844);
  const first = await renderWithProviders(<Layout dockFilters={false} anchored={false} />);
  const withControls = document.querySelector<HTMLElement>('[data-subnav]')!.offsetHeight;
  first.unmount();
  await renderWithProviders(<Layout dockFilters />);
  await expect.element(subnavSort()).not.toBeInTheDocument();
  expect(document.querySelector<HTMLElement>('[data-subnav]')!.offsetHeight).toBeLessThan(
    withControls
  );
});
