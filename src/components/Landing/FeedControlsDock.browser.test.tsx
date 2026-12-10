import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import Router from 'next/router';
import { useRef } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import type * as Trpc from '~/utils/trpc';

// The site tabs read the viewer's settings over tRPC; nothing here is about them.
vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof Trpc>()), trpc: makeTrpcProxy({}) };
});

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
    <ScrollAreaContext.Provider value={{ ref }}>
      <div ref={ref} data-testid="scroller" style={{ height: 600, overflowY: 'auto' }}>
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
    </ScrollAreaContext.Provider>
  );
}

const subnavSort = () => page.getByRole('button', { name: 'Sort in subnav' });
const scroller = () => page.getByTestId('scroller').element() as HTMLDivElement;

test('the sub-nav shows the feed controls only while the inline ones are scrolled past', async () => {
  await renderWithProviders(<Layout dockFilters />);
  await expect.element(page.getByRole('button', { name: 'Sort inline' })).toBeInTheDocument();
  await expect.element(subnavSort()).not.toBeInTheDocument();

  scroller().scrollTop = 1200;
  await expect.element(subnavSort()).toBeVisible();

  scroller().scrollTop = 0;
  await expect.element(subnavSort()).not.toBeInTheDocument();
});

test('without dockFilters the sub-nav keeps its filters wherever the page is', async () => {
  await renderWithProviders(<Layout dockFilters={false} />);
  await expect.element(subnavSort()).toBeVisible();
});

// Navigating away while scrolled past unmounts the anchor; the next page must not inherit a docked bar.
test('the sub-nav drops the docked controls when the inline ones unmount', async () => {
  const screen = await renderWithProviders(<Layout dockFilters />);
  scroller().scrollTop = 1200;
  await expect.element(subnavSort()).toBeVisible();

  await screen.rerender(<Layout dockFilters anchored={false} />);
  await expect.element(subnavSort()).not.toBeInTheDocument();
});

// They dock while still inside the scroller: the sub-nav already covers them, so they would
// otherwise show nowhere.
test('the controls dock once half of them is under the sub-nav', async () => {
  await renderWithProviders(<Layout dockFilters />);
  const inline = page.getByRole('button', { name: 'Sort inline' });
  await expect.element(inline).toBeInTheDocument();
  const subnavBottom = document.querySelector('[data-subnav]')!.getBoundingClientRect().bottom;
  const { top, height } = inline.element().getBoundingClientRect();
  // Two pixels past half covered: their bottom still shows below the sub-nav.
  scroller().scrollTop = top + height / 2 - subnavBottom + 2;
  expect(inline.element().getBoundingClientRect().bottom).toBeGreaterThan(subnavBottom);

  await expect.element(subnavSort()).toBeVisible();
});
