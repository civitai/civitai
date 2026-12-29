import { useReducer, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { useRouter } from 'next/router';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import type * as BrowsingLevelProvider from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as ModelCardContext from '~/components/Cards/ModelCardContext';
import type * as ModelUtils from '~/components/Model/model.utils';
import type * as UseEngagedModelMembership from '~/hooks/useEngagedModelMembership';
import type * as UseIsMobile from '~/hooks/useIsMobile';
import type * as BrowserSettingsProvider from '~/providers/BrowserSettingsProvider';
import type * as FeatureFlagsProvider from '~/providers/FeatureFlagsProvider';
import { ModelFiltersDropdown } from '~/components/Model/Infinite/ModelFiltersDropdown';
import { ModelFeedFilters } from '~/components/Filters/FeedFilters/ModelFeedFilters';
import ModelsPage from '~/pages/models/index';
import { ModelsInfinite } from '~/components/Model/Infinite/ModelsInfinite';
import { FiltersProvider } from '~/providers/FiltersProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { IsClientProvider } from '~/providers/IsClientProvider';
import { CivitaiLinkProvider } from '~/components/CivitaiLink/CivitaiLinkProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { MasonryProvider } from '~/components/MasonryColumns/MasonryProvider';
import { ScrollAreaContext } from '~/components/ScrollArea/ScrollAreaContext';
import { AdsContext } from '~/components/Ads/AdsProvider';
import { IntersectionObserverProvider } from '~/components/IntersectionObserver/IntersectionObserverProvider';

/**
 * The /models toolbar and feed, mounted together the way SubNav and the page mount them: two
 * siblings that share only the router and the persisted filter store. The router is the
 * scaffold's shared singleton, taught to feed `replace` back into `query` so a write reaches the
 * next render. Only the data layer is faked: `useQueryModels` records the filters the feed would
 * request.
 */

const mocks = vi.hoisted(() => ({
  requested: [] as Record<string, unknown>[],
  versionRedirect: [] as (boolean | undefined)[],
  features: {} as Record<string, boolean>,
  /** What the feed's query answers; empty unless a test needs cards. */
  models: [] as unknown[],
  /** The page's `landingSeed` prop, as `_app` passes it on a seeded render. */
  landingSeed: undefined as { compact: boolean } | undefined,
}));

vi.mock('~/hooks/useIsMobile', async (importOriginal) => ({
  ...(await importOriginal<typeof UseIsMobile>()),
  useIsMobile: () => false,
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsProvider>()),
  useFeatureFlags: () => mocks.features,
}));
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettingsProvider>()),
  useBrowsingSettings: (select: (state: { showNsfw: boolean }) => unknown) =>
    select({ showNsfw: false }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelProvider>()),
  useBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/components/Cards/ModelCardContext', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelCardContext>()),
  ModelCardContextProvider: ({
    children,
    useModelVersionRedirect,
  }: {
    children: React.ReactNode;
    useModelVersionRedirect?: boolean;
  }) => {
    mocks.versionRedirect.push(useModelVersionRedirect);
    return <>{children}</>;
  },
  useModelSaleBadges: () => ({}),
}));
vi.mock('~/hooks/useEngagedModelMembership', async (importOriginal) => ({
  ...(await importOriginal<typeof UseEngagedModelMembership>()),
  useEngagedModelsPrefetch: vi.fn(),
}));
vi.mock('~/components/AppLayout/Page', () => ({ Page: (component: unknown) => component }));
vi.mock('~/components/AppLayout/FeedLayout', () => ({ FeedLayout: () => null }));
vi.mock('~/components/Meta/Meta', () => ({ Meta: () => null }));
vi.mock('~/components/Filters/FollowedFilter', () => ({ FollowedFilter: () => null }));
vi.mock('~/components/MasonryColumns/MasonryContainer', () => ({
  MasonryContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('~/components/Model/model.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelUtils>()),
  useQueryModels: (filters: Record<string, unknown>) => {
    mocks.requested.push(filters);
    return { models: mocks.models, fetchNextPage: vi.fn(), hasNextPage: false, isFetching: false };
  },
}));

// Not a real hook: the scaffold mocks `next/router` with `useRouter: () => router`, a singleton.
// eslint-disable-next-line react-hooks/rules-of-hooks
const router = useRouter() as unknown as {
  isReady: boolean;
  query: Record<string, unknown>;
  replace: ReturnType<typeof vi.fn>;
  pathname: string;
};

let rerenderToolbar: () => void = vi.fn();

function Toolbar() {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  rerenderToolbar = rerender;
  router.replace.mockImplementation(async (url: { query: Record<string, unknown> }) => {
    // A real navigation lands a tick later; in between the store already holds the new filters.
    await new Promise((resolve) => setTimeout(resolve, 0));
    router.query = url.query;
    rerender();
    return true;
  });
  return (
    <>
      <ModelFeedFilters />
      <ModelsPage landingSeed={mocks.landingSeed} />
    </>
  );
}

// The category chips above the feed, and the tags the menu's tag search finds.
const categoryTags = [
  { id: 10, name: 'anime', nsfwLevel: 1 },
  { id: 11, name: 'style', nsfwLevel: 1 },
];
const searchableTags = [
  { id: 1, name: 'cat ears' },
  { id: 2, name: 'cats' },
];
const answerTags = (path: string, input: unknown) => {
  if (path === 'hiddenPreferences.getHidden') return {};
  // The chips read the viewer-independent `tag.getCategories`; the menu's search reads `tag.getAll`.
  if (path === 'tag.getCategories') return { items: categoryTags };
  if (path !== 'tag.getAll') return undefined;
  const { categories, query = '' } = input as { categories?: boolean; query?: string };
  const items = categories
    ? categoryTags
    : searchableTags.filter((tag) => tag.name.startsWith(query));
  return { items, nextCursor: undefined };
};

// A new `visit` remounts the store, as a page load does, so it reads localStorage again.
const tree = (visit = 0) => (
  <ScriptedTrpcNetwork key={visit} answer={answerTags}>
    <HiddenPreferencesProvider>
      <IsClientProvider>
        <FiltersProvider>
          <Toolbar />
        </FiltersProvider>
      </IsClientProvider>
    </HiddenPreferencesProvider>
  </ScriptedTrpcNetwork>
);
const mount = async (viewer?: Parameters<typeof renderWithProviders>[1]) =>
  renderWithProviders(tree(), viewer);
const moderator = { user: { id: 4, isModerator: true } };

/** The filters the feed most recently asked the server for. */
const lastRequest = () => mocks.requested.at(-1) ?? {};

beforeEach(() => {
  localStorage.clear();
  mocks.requested.length = 0;
  mocks.versionRedirect.length = 0;
  mocks.features = { imageGeneration: true, canViewNsfw: true };
  mocks.models = [];
  mocks.landingSeed = undefined;
  router.query = {};
  router.isReady = true;
  router.pathname = '/models';
  router.replace.mockReset();
});
afterEach(() => localStorage.clear());

describe('/models filters and the address bar', () => {
  test('a filter picked in the menu is written to the URL and applied to the feed', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByText('LoRA', { exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.types).toEqual(['LORA']);
    expect(lastRequest().types).toEqual(['LORA']);
  });

  test('Download Available is written to the URL and applied to the feed', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByText('Download Available', { exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.downloadable).toBe(true);
    expect(lastRequest().downloadable).toBe(true);

    await userEvent.click(page.getByRole('button', { name: 'Filters', exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Clear all filters' }));

    await expect.poll(() => lastRequest().downloadable).toBeFalsy();
    expect(router.query.downloadable).toBeUndefined();
  });

  test('Download Disabled reaches the feed of a moderator, counts as a filter and stays out of the URL', async () => {
    await mount(moderator);

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByText('Download Disabled', { exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => lastRequest().downloadDisabled).toBe(true);
    await expect.element(page.getByText('1', { exact: true })).toBeVisible();
    expect(router.query.downloadDisabled).toBeUndefined();

    await userEvent.click(page.getByRole('button', { name: 'Filters', exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Clear all filters' }));

    await expect.poll(() => lastRequest().downloadDisabled).toBeFalsy();
  });

  test('Download Disabled is not offered to a viewer who is not a moderator (civitai#12969)', async () => {
    await mount({ user: { id: 5 } });

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));

    await expect.element(page.getByText('Download Available', { exact: true })).toBeVisible();
    await expect
      .element(page.getByText('Download Disabled', { exact: true }))
      .not.toBeInTheDocument();
  });

  test('a URL carrying filters loads filtered, and the URL is left as it was', async () => {
    // The stored filters differ on purpose: a bookmark must not inherit the visitor's own.
    localStorage.setItem(
      'model-filters',
      JSON.stringify({ types: ['Checkpoint'], checkpointType: 'Merge' })
    );
    router.query = { types: 'LORA', baseModels: ['SDXL 1.0'], downloadable: 'true' };

    await mount();

    await expect.poll(() => lastRequest().baseModels).toEqual(['SDXL 1.0']);
    expect(lastRequest().types).toEqual(['LORA']);
    expect(lastRequest().downloadable).toBe(true);
    // Not even on the first render, before the store has caught up with the URL.
    expect(mocks.requested.map((request) => request.checkpointType)).toEqual(
      mocks.requested.map(() => undefined)
    );
    expect(router.query).toEqual({ types: 'LORA', baseModels: ['SDXL 1.0'], downloadable: 'true' });
    // Nothing may have stripped the params, and the stored filters must not have leaked in.
    expect(router.replace).not.toHaveBeenCalled();
  });

  test('a bare /models still applies the stored filters', async () => {
    localStorage.setItem('model-filters', JSON.stringify({ types: ['Checkpoint'] }));

    await mount();

    await expect.poll(() => lastRequest().types).toEqual(['Checkpoint']);
  });

  test('stored filters are put in the address bar, so the page can be bookmarked as it stands', async () => {
    localStorage.setItem('model-filters', JSON.stringify({ types: ['Checkpoint'] }));

    await mount();

    await expect.poll(() => router.query.types).toEqual(['Checkpoint']);
  });

  test('the URL is not touched before the router has read it', async () => {
    // A statically served page has an empty `query` until hydration; writing the stored filters
    // over it would destroy the bookmark that is about to arrive.
    localStorage.setItem('model-filters', JSON.stringify({ types: ['Checkpoint'] }));
    router.isReady = false;
    await mount();
    // Effects have flushed once the render has been awaited.
    expect(router.replace).not.toHaveBeenCalled();

    router.isReady = true;
    router.query = { types: 'LORA' };
    rerenderToolbar();

    await expect.poll(() => lastRequest().types).toEqual(['LORA']);
    expect(router.replace).not.toHaveBeenCalled();
  });

  test('a published range picked in the menu is written to the URL and sent with the feed request', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.fill(page.getByLabelText('Published from'), '2024-12-01');
    await userEvent.fill(page.getByLabelText('Published to'), '2024-12-31');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.publishedFrom).toBe('2024-12-01');
    expect(router.query.publishedTo).toBe('2024-12-31');
    expect(lastRequest().publishedFrom).toBe('2024-12-01');
    expect(lastRequest().publishedTo).toBe('2024-12-31');
  });

  test('a URL carrying a published range loads with it, in the menu and in the request', async () => {
    router.query = { publishedFrom: '2024-12-01', publishedTo: '2024-12-31' };
    await mount();

    await expect.poll(() => lastRequest().publishedFrom).toBe('2024-12-01');
    expect(lastRequest().publishedTo).toBe('2024-12-31');
    expect(router.replace).not.toHaveBeenCalled();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await expect.element(page.getByLabelText('Published from')).toHaveValue('2024-12-01');
    await expect.element(page.getByLabelText('Published to')).toHaveValue('2024-12-31');
  });

  test('a junk date in the URL is dropped without taking the other filters with it', async () => {
    router.query = { types: 'LORA', publishedFrom: '2024-02-31' };
    await mount();

    await expect.poll(() => lastRequest().types).toEqual(['LORA']);
    expect(lastRequest().publishedFrom).toBeUndefined();
  });

  test('picking one end fills the other with the same day', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.fill(page.getByLabelText('Published from'), '2024-12-05');

    await expect.element(page.getByLabelText('Published to')).toHaveValue('2024-12-05');
  });

  test('a published range the server would refuse is not sent', async () => {
    router.query = { types: 'LORA', publishedFrom: '2024-01-01', publishedTo: '2024-12-31' };
    await mount();

    await expect.poll(() => lastRequest().types).toEqual(['LORA']);
    expect(mocks.requested.every((request) => request.publishedFrom === undefined)).toBe(true);
  });

  test('Clear all filters drops the published range too', async () => {
    router.query = { publishedFrom: '2024-12-01', publishedTo: '2024-12-31' };
    await mount();
    await expect.poll(() => lastRequest().publishedFrom).toBe('2024-12-01');

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByRole('button', { name: 'Clear all filters' }));

    await expect.poll(() => router.query.publishedFrom).toBeUndefined();
    await expect.poll(() => lastRequest().publishedFrom).toBeUndefined();
  });

  test('a published range picked in the menu does not come back on the next bare visit', async () => {
    const view = await mount();
    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.fill(page.getByLabelText('Published from'), '2024-12-01');
    await userEvent.click(page.getByText('LoRA', { exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));
    await expect.poll(() => router.query.types).toEqual(['LORA']);
    expect(router.query.publishedFrom).toBe('2024-12-01');
    expect(router.query.publishedTo).toBe('2024-12-01');

    // A fresh page load: the store is read back from localStorage, the URL is bare.
    router.query = {};
    mocks.requested.length = 0;
    await view.rerender(tree(1));

    await expect.poll(() => router.query.types).toEqual(['LORA']);
    expect(router.query.publishedFrom).toBeUndefined();
    expect(mocks.requested.map((request) => request.publishedFrom)).toEqual(
      mocks.requested.map(() => undefined)
    );
  });

  test('a published range left in the stored filters does not come back on a bare /models', async () => {
    localStorage.setItem(
      'model-filters',
      JSON.stringify({
        types: ['Checkpoint'],
        publishedFrom: '2026-11-26',
        publishedTo: '2026-11-26',
      })
    );

    await mount();

    await expect.poll(() => router.query.types).toEqual(['Checkpoint']);
    expect(router.query.publishedFrom).toBeUndefined();
    expect(mocks.requested.map((request) => request.publishedFrom)).toEqual(
      mocks.requested.map(() => undefined)
    );
  });

  test('a stored range alone is not shown, nor carried along by the next filter picked', async () => {
    localStorage.setItem(
      'model-filters',
      JSON.stringify({ publishedFrom: '2026-11-26', publishedTo: '2026-11-26' })
    );
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await expect.element(page.getByLabelText('Published from')).toHaveValue('');
    await userEvent.click(page.getByText('LoRA', { exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.types).toEqual(['LORA']);
    await expect.poll(() => lastRequest().types).toEqual(['LORA']);
    expect(router.query.publishedFrom).toBeUndefined();
    expect(lastRequest().publishedFrom).toBeUndefined();
  });

  test('a sort picked in the toolbar is written to the URL', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Hot' }));
    await userEvent.click(page.getByRole('menuitem', { name: 'Newest' }));

    await expect.poll(() => router.query.sort).toBe('Newest');
    expect(lastRequest().sort).toBe('Newest');
  });

  test('Clear all filters empties the URL and the stored filters alike', async () => {
    router.query = { types: 'LORA' };
    await mount();
    await expect.poll(() => lastRequest().types).toEqual(['LORA']);

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByRole('button', { name: 'Clear all filters' }));

    await expect.poll(() => router.query.types).toBeUndefined();
    await expect.poll(() => lastRequest().types).toBeUndefined();
    // Otherwise the next bare visit would bring the cleared filter back.
    expect(JSON.parse(localStorage.getItem('model-filters') ?? '{}').types).toBeUndefined();
  });

  test('On Sale picked in the menu is written to the URL and sent with the feed request', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByText('On Sale', { exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.onSale).toBe(true);
    expect(lastRequest().onSale).toBe(true);
  });

  test('?onSale=true loads with the chip on and the request carrying it, URL untouched', async () => {
    router.query = { onSale: 'true' };
    await mount();

    await expect.poll(() => lastRequest().onSale).toBe(true);
    expect(router.replace).not.toHaveBeenCalled();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await expect.element(page.getByRole('checkbox', { name: 'On Sale' })).toBeChecked();
  });

  test('On Sale and Hide Paid clear each other, so the feed never asks for the empty set', async () => {
    router.query = { onSale: 'true' };
    await mount();
    await expect.poll(() => lastRequest().onSale).toBe(true);

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByText('Hide Paid', { exact: true }));
    // Staged, not applied: the chips must already show the swap.
    await expect.element(page.getByRole('checkbox', { name: 'On Sale' })).not.toBeChecked();
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));
    await expect.poll(() => lastRequest().hidePaid).toBe(true);
    expect(lastRequest().onSale).toBeUndefined();

    await userEvent.click(page.getByRole('button', { name: 'Filters', exact: true }));
    await userEvent.click(page.getByText('On Sale', { exact: true }));
    await expect.element(page.getByRole('checkbox', { name: 'Hide Paid' })).not.toBeChecked();
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));
    await expect.poll(() => lastRequest().onSale).toBe(true);
    expect(lastRequest().hidePaid).toBeUndefined();
  });

  test('Clear all filters drops On Sale', async () => {
    router.query = { onSale: 'true' };
    await mount();
    await expect.poll(() => lastRequest().onSale).toBe(true);

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByRole('button', { name: 'Clear all filters' }));

    await expect.poll(() => router.query.onSale).toBeUndefined();
    await expect.poll(() => lastRequest().onSale).toBeUndefined();
  });

  test('a stored On Sale applies to a bare /models', async () => {
    localStorage.setItem('model-filters', JSON.stringify({ onSale: true }));

    await mount();

    await expect.poll(() => lastRequest().onSale).toBe(true);
  });

  test('a price range typed in the menu is written to the URL and sent with the feed request', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.fill(page.getByLabelText('Minimum price'), '100');
    await userEvent.fill(page.getByLabelText('Maximum price'), '500');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => lastRequest().priceMin).toBe(100);
    expect(lastRequest().priceMax).toBe(500);
    expect(String(router.query.priceMin)).toBe('100');
    expect(String(router.query.priceMax)).toBe('500');
  });

  // A minimum selects paid models and Hide Paid hides them: together the feed would be empty.
  test('a price clears Hide Paid, and Hide Paid clears the price', async () => {
    router.query = { hidePaid: 'true' };
    await mount();
    await expect.poll(() => lastRequest().hidePaid).toBe(true);

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.fill(page.getByLabelText('Minimum price'), '100');
    await expect.element(page.getByRole('checkbox', { name: 'Hide Paid' })).not.toBeChecked();
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));
    await expect.poll(() => lastRequest().priceMin).toBe(100);
    expect(lastRequest().hidePaid).toBeUndefined();

    await userEvent.click(page.getByRole('button', { name: 'Filters', exact: true }));
    await userEvent.click(page.getByText('Hide Paid', { exact: true }));
    await expect.element(page.getByLabelText('Minimum price')).toHaveValue('');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));
    await expect.poll(() => lastRequest().hidePaid).toBe(true);
    expect(lastRequest().priceMin).toBeUndefined();
  });

  test('Hide Free asks for paid models only and clears Hide Paid', async () => {
    router.query = { hidePaid: 'true' };
    await mount();
    await expect.poll(() => lastRequest().hidePaid).toBe(true);

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByText('Hide Free', { exact: true }));
    await expect.element(page.getByRole('checkbox', { name: 'Hide Free' })).toBeChecked();
    await expect.element(page.getByRole('checkbox', { name: 'Hide Paid' })).not.toBeChecked();
    await expect.element(page.getByLabelText('Minimum price')).toHaveValue('1');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));
    await expect.poll(() => lastRequest().priceMin).toBe(1);
    expect(lastRequest().hidePaid).toBeUndefined();
    expect(String(router.query.priceMin)).toBe('1');
  });

  // The chip stands for a minimum of 1 only, so it can't claim (or, unticked, wipe) a typed minimum.
  test('a typed minimum price above 1 leaves Hide Free unticked', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.fill(page.getByLabelText('Minimum price'), '100');
    await expect.element(page.getByLabelText('Minimum price')).toHaveValue('100');
    await expect.element(page.getByRole('checkbox', { name: 'Hide Free' })).not.toBeChecked();
  });

  test('a commercial use picked in the menu sends every license value it stands for', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByText('Run on generation services', { exact: true }));
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect
      .poll(() => [...((lastRequest().allowCommercialUse as string[]) ?? [])].sort())
      .toEqual(['Rent', 'RentCivit']);
  });

  // The URL's order is the visitor's, not the menu's.
  test('a URL carrying a commercial use loads with its chip picked, whatever the order', async () => {
    router.query = { allowCommercialUse: ['SellMerge', 'Sell'], allowNoCredit: 'true' };
    await mount();

    await expect.poll(() => lastRequest().allowNoCredit).toBe(true);
    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await expect
      .element(page.getByRole('radio', { name: 'Sell the model or merges' }))
      .toBeChecked();
    await expect.element(page.getByRole('checkbox', { name: 'No credit required' })).toBeChecked();
  });
});

// The same menu on the pages that keep their filters in the URL (user models) or lock Early Access on
// (Creator Shop storefront), where the /models toolbar above is not what is mounted.
describe('model filters menu outside the /models toolbar', () => {
  const mountMenu = (
    props: { hideEarlyAccess?: boolean } = {},
    viewer?: Parameters<typeof renderWithProviders>[1]
  ) =>
    renderWithProviders(
      <IsClientProvider>
        <FiltersProvider>
          <ModelFiltersDropdown filterMode="query" {...props} />
        </FiltersProvider>
      </IsClientProvider>,
      viewer
    );

  test('Clear all filters on a URL-driven page takes On Sale out of the URL', async () => {
    router.query = { onSale: 'true' };
    await mountMenu();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByRole('button', { name: 'Clear all filters' }));

    await expect.poll(() => router.replace.mock.calls.length).toBeGreaterThan(0);
    const written = router.replace.mock.calls.at(-1)?.[0] as { query: Record<string, unknown> };
    expect(written.query.onSale).toBeUndefined();
  });

  test('the menu offers On Sale where Early Access is not locked on', async () => {
    await mountMenu();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));

    await expect.element(page.getByText('On Sale', { exact: true })).toBeVisible();
  });

  // These pages read their filters from the URL, which does not carry it.
  test('a URL-driven page does not offer a moderator Download Disabled (civitai#12969)', async () => {
    await mountMenu({}, moderator);

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));

    await expect.element(page.getByText('Minor', { exact: true })).toBeVisible();
    await expect
      .element(page.getByText('Download Disabled', { exact: true }))
      .not.toBeInTheDocument();
  });

  test('the Creator Shop menu has no On Sale chip, like the other paid chips', async () => {
    await mountMenu({ hideEarlyAccess: true });

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));

    // Present chip first, so an absent On Sale is not just a menu that never opened.
    await expect.element(page.getByText('Featured', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Early Access', { exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByText('On Sale', { exact: true })).not.toBeInTheDocument();
  });
});

describe('the Hide Paid notice', () => {
  const notice = () =>
    page.getByText('Hiding paid models. Models with a free version show that version.');

  test('shows when Hide Paid was saved, and Show all turns it off', async () => {
    localStorage.setItem('model-filters', JSON.stringify({ hidePaid: true }));
    await mount();
    await expect.poll(() => lastRequest().hidePaid).toBe(true);
    await expect.element(notice()).toBeVisible();
    // Cards link to the free version they show.
    expect(mocks.versionRedirect.at(-1)).toBe(true);

    await userEvent.click(page.getByRole('button', { name: 'Show all' }));
    await expect.poll(() => lastRequest().hidePaid).toBeUndefined();
    await expect.element(notice()).not.toBeInTheDocument();
    expect(mocks.versionRedirect.at(-1)).toBe(false);
  });

  test('Show all also clears Hide Paid from the URL', async () => {
    router.query = { hidePaid: 'true' };
    await mount();
    await expect.element(notice()).toBeVisible();

    await userEvent.click(page.getByRole('button', { name: 'Show all' }));
    await expect.poll(() => router.query.hidePaid).toBeUndefined();
    await expect.poll(() => lastRequest().hidePaid).toBeUndefined();
    await expect.element(notice()).not.toBeInTheDocument();
  });

  test('is absent from an embedded feed whose filters are not the saved ones', async () => {
    renderWithProviders(
      <IsClientProvider>
        <FiltersProvider>
          <ModelsInfinite disableStoreFilters filters={{ hidePaid: true }} />
        </FiltersProvider>
      </IsClientProvider>
    );
    await expect.poll(() => lastRequest().hidePaid).toBe(true);
    await expect.element(notice()).not.toBeInTheDocument();
  });

  test('is absent when Hide Paid is off', async () => {
    await mount();
    await expect.poll(() => mocks.requested.length).toBeGreaterThan(0);
    await expect.element(notice()).not.toBeInTheDocument();
  });
});

describe('the models toolbar while the semantic search answers a query', () => {
  // The toolbar alone: the page would run the search itself.
  const mountToolbar = () =>
    renderWithProviders(
      <IsClientProvider>
        <FiltersProvider>
          <ModelFeedFilters />
        </FiltersProvider>
      </IsClientProvider>
    );
  const periodNotice = () => page.getByRole('button', { name: 'Period filter disabled' });

  beforeEach(() => {
    mocks.features = { modelFeedSearch: true, canViewNsfw: true };
    router.query = { query: 'anime' };
  });

  test('sorts by Best match until another sort is picked, which goes to its own URL param', async () => {
    await mountToolbar();
    await userEvent.click(page.getByRole('button', { name: 'Best match' }));
    await userEvent.click(page.getByRole('menuitem', { name: 'Most Liked' }));

    const written = router.replace.mock.calls.at(-1)?.[0];
    expect(written.query).toMatchObject({ query: 'anime', searchSort: 'Most Liked' });
    // The saved feed sort is not the search's.
    expect(written.query).not.toHaveProperty('sort');
  });

  test('shows the sort the URL holds', async () => {
    router.query = { query: 'anime', searchSort: 'Most Downloaded' };
    await mountToolbar();
    await expect.element(page.getByRole('button', { name: 'Most Downloaded' })).toBeVisible();
  });

  test('shows Best match for a sort it does not offer', async () => {
    router.query = { query: 'anime', searchSort: 'Bogus' };
    await mountToolbar();
    await expect.element(page.getByRole('button', { name: 'Best match' })).toBeVisible();
  });

  test('drops the period-disabled notice, which the keyword search keeps', async () => {
    await mountToolbar();
    await expect.element(page.getByRole('button', { name: 'Best match' })).toBeVisible();
    expect(periodNotice().query()).toBeNull();
  });

  test('control: without the flag the keyword search shows the period-disabled notice', async () => {
    mocks.features = { canViewNsfw: true };
    await mountToolbar();
    await expect.element(periodNotice()).toBeVisible();
  });
});

describe('the tag picker in the /models filters menu', () => {
  const tagInput = () => page.getByRole('textbox', { name: 'Tag' });
  const pickTag = async (search: string, name: string) => {
    await userEvent.fill(tagInput(), search);
    await userEvent.click(page.getByRole('option', { name, exact: true }));
  };
  const filterCount = () =>
    document.querySelector('.mantine-Indicator-indicator')?.textContent ?? null;
  /** The feed's request follows the URL by a render; it must arrive and then stay. */
  const expectFeedTag = async (tag: string | string[]) => {
    await expect.poll(() => lastRequest().tag).toEqual(tag);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(lastRequest().tag).toEqual(tag);
  };

  test('a tag picked in the menu goes in the URL, counts as a filter and reaches the feed', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await pickTag('cat', 'cat ears');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.tag).toBe('cat ears');
    await expectFeedTag('cat ears');
    expect(filterCount()).toBe('1');
    // URL only, like the category chips: the next bare visit does not inherit it.
    expect(localStorage.getItem('model-filters') ?? '').not.toContain('cat ears');
  });

  test('Clear all filters drops the tag', async () => {
    router.query = { tag: 'cats' };
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await userEvent.click(page.getByRole('button', { name: 'Clear all filters' }));

    await expect.poll(() => router.replace.mock.calls.length).toBeGreaterThan(0);
    await expect.poll(() => router.query.tag).toBeUndefined();
  });

  test('two picked tags both go in the URL and reach the feed, each counted', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await pickTag('cat', 'cat ears');
    await pickTag('cat', 'cats');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.tag).toEqual(['cat ears', 'cats']);
    await expectFeedTag(['cat ears', 'cats']);
    expect(filterCount()).toBe('2');
  });

  test('the tags a URL holds show in the picker, and a picked one adds to them', async () => {
    router.query = { tag: ['cat ears', 'anime'] };
    await mount();
    await expectFeedTag(['cat ears', 'anime']);

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await pickTag('cats', 'cats');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.tag).toEqual(['cat ears', 'anime', 'cats']);
  });

  test('a category chip and then the picker leave both tags', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'anime', exact: true }));
    await expect.poll(() => router.query.tag).toBe('anime');
    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await pickTag('cat', 'cats');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));

    await expect.poll(() => router.query.tag).toEqual(['anime', 'cats']);
    await expectFeedTag(['anime', 'cats']);
  });

  test('the picker and then a category chip leave one tag, the chip', async () => {
    await mount();

    await userEvent.click(page.getByRole('button', { name: 'Filters' }));
    await pickTag('cat', 'cats');
    await userEvent.click(page.getByRole('button', { name: 'Apply filters' }));
    await expect.poll(() => router.query.tag).toBe('cats');
    await userEvent.click(page.getByRole('button', { name: 'style', exact: true }));

    await expect.poll(() => router.query.tag).toBe('style');
    await expectFeedTag('style');
  });
});

/**
 * The feed's first row loads at high priority (#12543) unless a seeded landing sits above it: then
 * the landing's two seeded images are the page's priority ones and the feed is below the fold.
 */
/** The cards' own providers, which the toolbar tests never reach (this file stubs the page's masonry
 * container to a plain div): no ads, a scroll area for the virtual grid, a measured container. */
function FeedFrame({ children }: { children: React.ReactElement }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <AdsContext.Provider value={{ adsEnabled: false, adTagAllowed: false, useDirectAds: false }}>
      <ScrollAreaContext.Provider value={{ ref: scrollRef as React.RefObject<HTMLDivElement> }}>
        <ContainerProvider containerName="main" style={{ width: 1400 }}>
          <div ref={scrollRef} style={{ height: 900, width: 1400, overflowY: 'auto' }}>
            <MasonryProvider style={{ width: 1400 }}>
              <IntersectionObserverProvider>
                <CivitaiLinkProvider>{children}</CivitaiLinkProvider>
              </IntersectionObserverProvider>
            </MasonryProvider>
          </div>
        </ContainerProvider>
      </ScrollAreaContext.Provider>
    </AdsContext.Provider>
  );
}

describe('the feed first row under the landing', () => {
  const feedModel = (id: number) => ({
    id,
    name: `Feed model ${id}`,
    type: 'LORA',
    nsfw: false,
    nsfwLevel: 1,
    poi: false,
    minor: false,
    availability: 'Public',
    mode: null,
    earlyAccessDeadline: null,
    hasActivePaidAccess: false,
    canGenerate: false,
    rank: null,
    hashes: [],
    tags: [],
    cosmetic: null,
    user: { id: 2, username: 'someone', image: null, deletedAt: null, cosmetics: [] },
    version: { id: id * 10, baseModel: 'SDXL 1.0', trainingStatus: null },
    images: [
      {
        id: id * 100,
        url: LOADABLE_IMAGE_DATA_URI,
        type: 'image',
        name: `feed-${id}.jpeg`,
        metadata: null,
        nsfwLevel: 1,
        userId: 2,
        width: 450,
        height: 600,
        hash: null,
        tags: [],
      },
    ],
  });
  const feedPriority = () =>
    Array.from(document.querySelectorAll<HTMLImageElement>('img'))
      .filter((img) => img.alt.startsWith('feed-'))
      .map((img) => img.getAttribute('fetchpriority'));

  beforeEach(() => {
    mocks.models = [feedModel(1), feedModel(2)];
  });

  test.each([
    ['without the landing', {}, undefined, 'high'],
    ['under an unseeded landing', { modelsLanding: true }, undefined, 'high'],
    ['under a seeded landing', { modelsLanding: true }, { compact: false }, null],
  ] as const)('%s, the first feed image priority is %j', async (_, flags, seed, expected) => {
    mocks.features = { ...mocks.features, ...flags };
    mocks.landingSeed = seed;
    renderWithProviders(<FeedFrame>{tree()}</FeedFrame>);
    await expect.poll(() => feedPriority().length).toBeGreaterThan(0);
    expect(feedPriority()[0]).toBe(expected);
  });
});
