// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import EngagementPage from '../../routes/(app)/analytics/engagement/+page.svelte';
import { hotRankPicks } from '$lib/stores/hot-rank-picks';
import { LocalState } from '$lib/state/local-state.svelte';

vi.mock('svelte', async () => {
  const { createRequire } = await import('node:module');
  const { dirname, join } = await import('node:path');
  const pkg = createRequire(import.meta.url).resolve('svelte/package.json');
  return import(/* @vite-ignore */ join(dirname(pkg), 'src/index-client.js'));
});
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({
  goto: async () => undefined,
  invalidateAll: async () => undefined,
}));
vi.mock('$app/state', () => ({ page: { url: new URL('http://cs.test/analytics/engagement') } }));
vi.mock('$lib/model-url', () => ({ modelUrl: () => '#' }));
vi.mock(
  '$lib/components/AnalyticsHeader.svelte',
  async () => import('../../test/stubs/EmptyStub.svelte')
);
vi.mock(
  '$lib/components/Pagination.svelte',
  async () => import('../../test/stubs/EmptyStub.svelte')
);
vi.mock('@civitai/ui/components/ui/chart/index.js', async () => ({
  Chart: (await import('../../test/stubs/ChartStub.svelte')).default,
}));
vi.mock('@civitai/ui/components/ui/multi-combobox/index.js', async () => ({
  MultiCombobox: (await import('../../test/stubs/MultiComboboxStub.svelte')).default,
}));

const model = (modelId: number) => ({
  modelId,
  name: `Model ${modelId}`,
  comments: 0,
  upvotes: 1,
  downvotes: 0,
});
const loadData = () =>
  ({
    engagement: [1, 2, 3, 4, 5, 6, 7].map(model),
    hotRanks: {
      day: '2026-12-08',
      days: ['2026-12-07', '2026-12-08'],
      // Models 1-5 are the five best ranked, so they are the default picks; 7 has no history.
      ranks: { 1: 10, 2: 20, 3: 30, 4: 40, 5: 50, 6: 600, 7: 700 },
      history: { 1: [1, 1], 2: [1, 1], 3: [1, 1], 4: [1, 1], 5: [1, 1], 6: [9, 9] },
    },
    hotRankAsOf: 'Dec 8',
    tableSort: null,
  }) as never;

let app: ReturnType<typeof mount> | undefined;
const open = async () => {
  app = mount(EngagementPage, { target: document.body, props: { data: loadData() } });
  flushSync();
};
const close = () => {
  if (app) unmount(app);
  app = undefined;
  document.body.innerHTML = '';
};
const charted = () =>
  [...document.querySelectorAll('[data-testid="chart"] li')].map((li) => li.textContent);
const toggle = async (label: string) => {
  document.querySelector<HTMLButtonElement>(`[data-option="${label}"]`)!.click();
  await tick();
  flushSync();
};

// What a freshly loaded page would read: a new store over the same localStorage, not the in-memory singleton.
const storedPicks = () => new LocalState<number[] | null>('hot-rank-picks', null).value;

beforeEach(() => {
  localStorage.clear();
  hotRankPicks.set(null);
});
afterEach(close);

describe('Hot rank chart picks', () => {
  it('opens on the default picks', async () => {
    await open();
    expect(charted()).toEqual(['Model 1', 'Model 2', 'Model 3', 'Model 4', 'Model 5']);
  });

  it('keeps the picked models after a reload', async () => {
    await open();
    await toggle('Model 1');
    await toggle('Model 6');
    expect(charted()).toEqual(['Model 2', 'Model 3', 'Model 4', 'Model 5', 'Model 6']);
    expect(storedPicks()).toEqual([2, 3, 4, 5, 6]);

    close();
    await open();

    expect(charted()).toEqual(['Model 2', 'Model 3', 'Model 4', 'Model 5', 'Model 6']);
  });

  it('stays cleared after a reload when the creator removed every pick', async () => {
    await open();
    for (const id of [1, 2, 3, 4, 5]) await toggle(`Model ${id}`);
    expect(storedPicks()).toEqual([]);

    close();
    await open();

    expect(charted()).toEqual([]);
  });
});
