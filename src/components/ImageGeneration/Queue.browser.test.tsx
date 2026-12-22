import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

// What the Queue reads when every workflow on the pages loaded so far was an app run (filtered out
// on the server), and the cursor says there is more behind them.
const h = vi.hoisted(() => ({
  hasNextPage: true,
  fetchNextPage: vi.fn(async () => undefined),
  data: [] as unknown[],
}));
vi.mock('~/components/ImageGeneration/GeneratedRequestsProvider', () => ({
  useGeneratedRequestsContext: () => ({
    data: h.data,
    markerTags: [],
    isLoading: false,
    isFetching: false,
    isRefetching: false,
    isError: false,
    error: null,
    hasNextPage: h.hasNextPage,
    fetchNextPage: h.fetchNextPage,
  }),
  useOutputPostState: () => undefined,
  useGenerationDisputesContext: () => null,
}));
vi.mock('~/providers/FiltersProvider', () => ({
  useFiltersContext: <T,>(selector: (state: { generation: object }) => T) =>
    selector({ generation: {} }),
}));

import { Feed } from '~/components/ImageGeneration/Feed';
import { Queue } from '~/components/ImageGeneration/Queue';
import { ScrollArea } from '~/components/ScrollArea/ScrollArea';
import { WorkflowData } from '~/shared/orchestrator/workflow-data';

afterEach(() => {
  h.data = [];
});

describe('Queue with an empty page and more behind it', () => {
  test('keeps loading pages instead of saying the queue is empty', async () => {
    h.hasNextPage = true;
    h.fetchNextPage.mockClear();
    renderWithProviders(<Queue />);

    // The loader waits 1.5 s before its first load, then re-arms 0.5 s after each one.
    await expect
      .poll(() => h.fetchNextPage.mock.calls.length, { timeout: 5000 })
      .toBeGreaterThan(1);
    expect(page.getByText('The queue is empty').query()).toBeNull();
  });

  test('CONTROL: with nothing behind it, the empty state shows', async () => {
    h.hasNextPage = false;
    h.fetchNextPage.mockClear();
    renderWithProviders(<Queue />);

    await expect.element(page.getByText('The queue is empty')).toBeVisible();
    expect(h.fetchNextPage).not.toHaveBeenCalled();
  });
});

describe('Feed with an empty page and more behind it', () => {
  test('keeps loading pages', async () => {
    h.hasNextPage = true;
    h.fetchNextPage.mockClear();
    renderWithProviders(<Feed />);

    await expect
      .poll(() => h.fetchNextPage.mock.calls.length, { timeout: 5000 })
      .toBeGreaterThan(1);
  });
});

function workflow(n: number) {
  return new WorkflowData(
    {
      id: `wf-${n}`,
      status: 'succeeded',
      createdAt: '2026-12-08T20:47:51.663Z',
      transactions: [],
      tags: [],
      metadata: { params: { workflow: 'txt2img', prompt: `a lighthouse at dusk, take ${n}` } },
      steps: [{ $type: 'textToImage', name: '$0', status: 'succeeded', metadata: {}, output: [] }],
    } as never,
    { domain: { green: false } } as never
  );
}

const frames = (n: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) => (left ? requestAnimationFrame(() => step(left - 1)) : resolve());
    step(n);
  });

describe('Queue gaining a just-submitted generation', () => {
  const tree = () => (
    <ScriptedTrpcNetwork answer={() => undefined}>
      <ScrollArea data-testid="queue-scroller" style={{ height: 480, overflowY: 'auto' }}>
        <Queue />
      </ScrollArea>
    </ScriptedTrpcNetwork>
  );

  test('does not push the cards on screen down: no layout shift', async () => {
    h.hasNextPage = false;
    h.data = [7, 6, 5, 4, 3, 2, 1, 0].map(workflow);
    const screen = await renderWithProviders(tree());
    await expect.element(page.getByText('a lighthouse at dusk, take 7')).toBeVisible();
    await frames(3);

    let shifts = 0;
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as (PerformanceEntry & {
        value: number;
        hadRecentInput: boolean;
      })[]) {
        if (!entry.hadRecentInput) shifts += entry.value;
      }
    });
    observer.observe({ type: 'layout-shift' });

    h.data = [8, 7, 6, 5, 4, 3, 2, 1, 0].map(workflow);
    await screen.rerender(tree());
    const scroller = page.getByTestId('queue-scroller').element() as HTMLElement;
    await expect.poll(() => scroller.scrollTop, { timeout: 3000 }).toBe(0);
    await frames(3);
    observer.disconnect();

    await expect.element(page.getByText('a lighthouse at dusk, take 8')).toBeInViewport();
    expect(shifts).toBeLessThan(0.01);
  });
});
