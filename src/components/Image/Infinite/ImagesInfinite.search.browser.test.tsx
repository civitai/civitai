import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { useRouter } from 'next/router';
import { act, useSyncExternalStore } from 'react';
import {
  Context as BrowsingSettingsContext,
  createContentSettingsStore,
} from '~/providers/BrowserSettingsProvider';
import type * as BrowsingLevel from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as FeedSearch from '~/components/Image/Infinite/useImageFeedSearch';
import type * as ImageUtils from '~/components/Image/image.utils';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type * as Filters from '~/providers/FiltersProvider';
import type * as TrpcReactQuery from '@trpc/react-query';
import type * as Masonry from '~/components/MasonryColumns/MasonryColumnsVirtual';
import type * as Trpc from '~/utils/trpc';
import { ImagesInfiniteContent } from '~/components/Image/Infinite/ImagesInfinite';
import type { SearchUpload } from '~/components/Search/ImageSearchUpload/search-upload.store';
import { useSearchUploadStore } from '~/components/Search/ImageSearchUpload/search-upload.store';
import { imageSearchUploadSearchSchema } from '~/server/schema/semantic-image-search.schema';
import { MediaType } from '~/shared/utils/prisma/enums';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';

// The sources the feed chooses between (the plain feed and the two search procedures); what each
// hands back is the fixture, and which one the feed renders and enables is what is under test.
type SearchCall = { procedure: 'search' | 'searchVideos'; input: unknown; enabled: boolean };
const state = vi.hoisted(() => ({
  searchFails: false,
  refusal: undefined as string | undefined,
  searchCalls: [] as SearchCall[],
  hiddenImageIds: [] as number[],
  feedEnabled: [] as (boolean | undefined)[],
  feedIncludes: [] as (string[] | undefined)[],
  features: {} as Record<string, boolean>,
  periodWrites: [] as unknown[],
  feedIds: [1, 2, 3],
  feedExtra: {} as Record<string, unknown>,
}));

// The saved feed filters: a store the fake `useFiltersContext` reads and writes, so a write lands
// in the next render as it does in the app.
const savedFilters = vi.hoisted(() => {
  let snapshot: { period?: string } = {};
  const listeners = new Set<() => void>();
  return {
    get: () => snapshot,
    set(patch: { period?: string }) {
      snapshot = { ...snapshot, ...patch };
      listeners.forEach((listener) => listener());
    },
    reset(period?: string) {
      snapshot = { period };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});
const useSavedFilters = () => useSyncExternalStore(savedFilters.subscribe, savedFilters.get);
const useUrlQuery = () =>
  useRouter().query as { query?: string; period?: string; similarTo?: string };

const result = (ids: number[], extra: Record<string, unknown> = {}) => ({
  images: ids.map((id) => ({ id, width: 100, height: 100 })),
  fetchNextPage: vi.fn(),
  refetch: vi.fn(),
  hasNextPage: false,
  isRefetching: false,
  isFetching: false,
  isError: false,
  ...extra,
});

// The real `useSemanticImageFeed` runs (its hidden-preference step is faked, see `useFeedImageItems`),
// so which procedure it enables is what the feed decided.
// Hoisted: the `~/utils/trpc` factory calls it.
const searchProcedure = vi.hoisted(() => (procedure: SearchCall['procedure']) => ({
  useInfiniteQuery: (input: unknown, options: { enabled?: boolean }) => {
    const enabled = !!options.enabled;
    state.searchCalls.push({ procedure, input, enabled });
    if (!enabled) return { ...result([]), data: undefined };
    const { images, ...rest } = state.searchFails
      ? result([], { isError: true })
      : result([101, 102]);
    return { ...rest, data: { pages: [{ items: images }] } };
  },
}));

// `imageSearchUpload.search`: what the feed asked it, and the tRPC error code it answers with.
const uploadSearch = vi.hoisted(() => ({
  calls: [] as { input: unknown; enabled: boolean }[],
  errorCode: undefined as string | undefined,
  refused: false,
}));
const uploadProcedure = vi.hoisted(() => ({
  useInfiniteQuery: (input: unknown, options: { enabled?: boolean }) => {
    const enabled = !!options.enabled;
    uploadSearch.calls.push({ input, enabled });
    if (!enabled) return { ...result([]), data: undefined };
    if (uploadSearch.errorCode)
      return {
        ...result([], { isError: true, error: { data: { code: uploadSearch.errorCode } } }),
        data: undefined,
      };
    if (uploadSearch.refused)
      return { ...result([]), data: { pages: [{ items: [], refused: true }] } };
    const { images, ...rest } = result([201, 202]);
    return { ...rest, data: { pages: [{ items: images }] } };
  },
}));

vi.mock('~/components/Image/Infinite/useImageFeedSearch', async (importOriginal) => ({
  ...(await importOriginal<typeof FeedSearch>()),
  useImageFeedSearchQuery: () => useUrlQuery().query,
}));
vi.mock('~/components/Image/image.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageUtils>()),
  useImageFilters: () => ({ ...useSavedFilters(), ...useUrlQuery() }),
  // The real filter needs `HiddenPreferencesProvider`, which this harness doesn't mount; its rules
  // are `useFeedImageItems.test.ts`'s. This stand-in hides `hiddenImageIds`, so a search that
  // skips the filter shows them.
  useFeedImageItems: (pages: { items: { id: number }[] }[] | undefined) => ({
    items: (pages?.flatMap((page) => page.items) ?? []).filter(
      (item) => !state.hiddenImageIds.includes(item.id)
    ),
  }),
  useQueryImages: (filters: { include?: string[] }, options: { enabled?: boolean }) => {
    state.feedEnabled.push(options.enabled);
    if (options.enabled) state.feedIncludes.push(filters.include);
    return {
      ...result(state.feedIds, state.feedExtra),
      debugRetryActive: false,
      debugDelayMs: 0,
    };
  },
}));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({
    'semanticImageSearch.search': searchProcedure('search'),
    'semanticImageSearch.searchVideos': searchProcedure('searchVideos'),
    'imageSearchUpload.search': uploadProcedure,
  }),
}));
// The proxy has no procedure definitions to key on; the feed only uses the key to cancel.
vi.mock('@trpc/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcReactQuery>()),
  getQueryKey: () => ['stub'],
}));
vi.mock('~/components/Search/useSearchRefusal', () => ({
  useSearchRefusal: () => ({ refusal: state.refusal }),
}));
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => state.features,
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevel>()),
  useBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/providers/FiltersProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof Filters>()),
  useFiltersContext: (selector: (store: unknown) => unknown) =>
    selector({
      images: useSavedFilters(),
      setImageFilters: (patch: { period?: string }) => {
        state.periodWrites.push(patch);
        savedFilters.set(patch);
      },
    }),
}));
vi.mock('~/components/MasonryColumns/MasonryColumnsVirtual', async (importOriginal) => ({
  ...(await importOriginal<typeof Masonry>()),
  MasonryColumnsVirtual: ({ data }: { data: { id: number }[] }) => (
    <ul>
      {data.map((item) => (
        <li key={item.id}>image {item.id}</li>
      ))}
    </ul>
  ),
}));

// The searches the feed ran: only the enabled procedure's calls, newest last.
const searches = () => state.searchCalls.filter((call) => call.enabled);
const lastSearchInput = () => searches().at(-1)?.input;

const MODERATOR = { id: 990000001, isModerator: true };
const UPLOAD_ID = '6f1c2a4e-1d2b-4c3d-9e8f-0a1b2c3d4e5f';
const UPLOAD_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/blob-1?sig=s';
const base = { id: 1, userId: MODERATOR.id, fileName: 'fox.png', previewUrl: '' };
const ready: SearchUpload = { ...base, step: 'ready', uploadId: UPLOAD_ID, url: UPLOAD_URL };
const dropped = (upload: SearchUpload) => useSearchUploadStore.setState({ upload });
const uploadSearches = () => uploadSearch.calls.filter((call) => call.enabled);

describe('ImagesInfinite with a search', () => {
  beforeEach(() => {
    state.searchFails = false;
    state.refusal = undefined;
    state.searchCalls = [];
    state.hiddenImageIds = [];
    state.feedEnabled = [];
    state.feedIncludes = [];
    state.features = {};
    state.periodWrites = [];
    state.feedExtra = {};
    savedFilters.reset();
    localStorage.clear();
    const router = useRouter();
    const previousPath = router.pathname;
    router.query = { query: 'red dragon' };
    return () => {
      router.pathname = previousPath;
      useSearchUploadStore.setState({ upload: null });
    };
  });

  test('shows the matches and keeps the plain feed switched off', async () => {
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(lastSearchInput()).toMatchObject({ query: 'red dragon' });
    expect(page.getByText('image 1', { exact: true }).query()).toBeNull();
    expect(state.feedEnabled.at(-1)).toBe(false);
  });

  test.each(['feed', 'search', 'upload search'] as const)(
    'only requests creator avatars when opted in on the %s',
    async (mode) => {
      useRouter().query = mode === 'search' ? { query: 'red dragon' } : {};
      if (mode === 'upload search') {
        useRouter().pathname = '/images';
        state.features = { feedSearch: true, moreLikeThis: true, imageSearchUpload: true };
        uploadSearch.calls = [];
        dropped(ready);
      }
      const store = createContentSettingsStore({
        browsingLevel: 1,
        domain: 'blue',
        showNsfw: false,
        blurNsfw: true,
        disableHidden: true,
        allowAds: true,
        autoplayGifs: true,
        showEventCosmetics: true,
        eventPointPops: 'active',
        preferredBaseModels: [],
      });
      const avatarRequested = () => {
        if (mode === 'feed') return state.feedIncludes.at(-1)?.includes('profilePictures') === true;
        if (mode === 'upload search')
          return (
            imageSearchUploadSearchSchema.parse(uploadSearches().at(-1)?.input)
              .includeProfilePictures === true
          );
        return (
          (lastSearchInput() as { includeProfilePictures?: boolean } | undefined)
            ?.includeProfilePictures === true
        );
      };

      renderWithProviders(
        <BrowsingSettingsContext.Provider value={store}>
          <ImagesInfiniteContent
            searchable
            creatorAttribution
            filters={{ types: [MediaType.image] }}
          />
        </BrowsingSettingsContext.Provider>,
        mode === 'upload search' ? { user: MODERATOR } : undefined
      );
      const resultId = { feed: 1, search: 101, 'upload search': 201 }[mode];
      await expect.element(page.getByText(`image ${resultId}`, { exact: true })).toBeVisible();
      expect(avatarRequested()).toBe(false);

      await act(() => store.getState().setState({ showGalleryCreators: true }));
      expect(avatarRequested()).toBe(true);

      await act(() => store.getState().setState({ showGalleryCreators: false }));
      expect(avatarRequested()).toBe(false);
    }
  );

  test("the viewer's hidden images stay out of the matches", async () => {
    state.hiddenImageIds = [102];
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(page.getByText('image 102').query()).toBeNull();
  });

  // Videos are their own index: the videos feed searches it, and only with its flag.
  test.each([
    ['videos', true, true],
    ['videos', false, false],
    ['images', true, false],
  ] as const)(
    'a %s feed with semanticVideoSearch %s searches the video index: %s',
    async (filterType, flagOn, videos) => {
      state.features = { semanticVideoSearch: flagOn };
      renderWithProviders(<ImagesInfiniteContent searchable filterType={filterType} />);

      await expect.element(page.getByText('image 101')).toBeVisible();
      const procedure = videos ? 'searchVideos' : 'search';
      expect(new Set(searches().map((call) => call.procedure))).toEqual(new Set([procedure]));
      expect(lastSearchInput()).toMatchObject({ query: 'red dragon' });
    }
  );

  test('shows the images like ?similarTo= and keeps the plain feed switched off', async () => {
    state.features = { feedSearch: true, moreLikeThis: true };
    useRouter().query = { similarTo: '42' };
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    await expect.element(page.getByRole('link', { name: 'this image' })).toBeVisible();
    expect(lastSearchInput()).toMatchObject({ imageId: 42, query: undefined });
    expect(state.feedEnabled.at(-1)).toBe(false);
  });

  test('ignores ?similarTo= without feedSearch', async () => {
    useRouter().query = { similarTo: '42' };
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
    expect(searches()).toEqual([]);
  });

  test('ignores ?similarTo= without moreLikeThis', async () => {
    state.features = { feedSearch: true };
    useRouter().query = { similarTo: '42' };
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
    expect(searches()).toEqual([]);
  });

  test('a refused query never falls back to ?similarTo=', async () => {
    state.features = { feedSearch: true, moreLikeThis: true };
    state.refusal = 'illegal';
    useRouter().query = { query: 'bad words', similarTo: '42' };
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('Warning')).toBeVisible();
    expect(state.searchCalls.length).toBeGreaterThan(0);
    expect(searches()).toEqual([]);
  });

  test('a typed query replaces ?similarTo=', async () => {
    state.features = { feedSearch: true, moreLikeThis: true };
    useRouter().query = { query: 'red dragon', similarTo: '42' };
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(lastSearchInput()).toMatchObject({ query: 'red dragon', imageId: undefined });
  });

  const postedAfters = () =>
    searches().map((call) => (call.input as { postedAfter?: Date }).postedAfter);

  test("starts over all time, not the feed's saved week, and gives the week back on clear", async () => {
    savedFilters.reset('Week');
    const screen = await renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(postedAfters().length).toBeGreaterThan(0);
    expect(postedAfters().every((postedAfter) => postedAfter === undefined)).toBe(true);
    expect(state.periodWrites).toEqual([{ period: 'AllTime' }]);

    useRouter().query = {};
    await screen.rerender(<ImagesInfiniteContent searchable />);
    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
    expect(state.periodWrites).toEqual([{ period: 'AllTime' }, { period: 'Week' }]);
  });

  test('keeps a period picked during the search when it is cleared', async () => {
    savedFilters.reset('Week');
    const screen = await renderWithProviders(<ImagesInfiniteContent searchable />);
    await expect.element(page.getByText('image 101')).toBeVisible();

    savedFilters.set({ period: 'Month' });
    useRouter().query = {};
    await screen.rerender(<ImagesInfiniteContent searchable />);
    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
    expect(state.periodWrites).toEqual([{ period: 'AllTime' }]);
  });

  test('a period on the URL outranks the reset', async () => {
    savedFilters.reset('Week');
    useRouter().query = { query: 'red dragon', period: 'Month' };
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(postedAfters().length).toBeGreaterThan(0);
    expect(postedAfters().every((postedAfter) => postedAfter instanceof Date)).toBe(true);
  });

  test('falls back to the plain feed, with a retry, when the search fails', async () => {
    state.searchFails = true;
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Retry search' })).toBeVisible();
    expect(state.feedEnabled.at(-1)).toBe(true);
  });

  test('a refused query from the URL shows the warning and searches nothing', async () => {
    state.refusal = 'illegal';
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('Warning')).toBeVisible();
    expect(state.searchCalls.length).toBeGreaterThan(0);
    expect(searches()).toEqual([]);
    expect(state.feedEnabled.at(-1)).toBe(false);
  });

  test('ignores ?searchSort=newest without the Newest sort flag', async () => {
    useRouter().query = { query: 'red dragon', searchSort: 'newest' };
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(lastSearchInput()).toMatchObject({ query: 'red dragon', sort: undefined });
  });

  test('asks for newest first with the Newest sort flag on', async () => {
    state.features = { imageSearchNewestSort: true };
    useRouter().query = { query: 'red dragon', searchSort: 'newest' };
    renderWithProviders(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(lastSearchInput()).toMatchObject({ query: 'red dragon', sort: 'newest' });
  });
});

describe('ImagesInfinite with an image dropped to search', () => {
  const renderFeed = () =>
    renderWithProviders(<ImagesInfiniteContent searchable />, { user: MODERATOR });

  beforeEach(() => {
    state.searchCalls = [];
    state.feedEnabled = [];
    state.hiddenImageIds = [];
    state.refusal = undefined;
    state.features = { feedSearch: true, moreLikeThis: true, imageSearchUpload: true };
    uploadSearch.calls = [];
    uploadSearch.errorCode = undefined;
    uploadSearch.refused = false;
    savedFilters.reset();
    localStorage.clear();
    const router = useRouter();
    router.pathname = '/images';
    router.query = {};
    return () => {
      router.pathname = '/';
      useSearchUploadStore.setState({ upload: null });
    };
  });

  test('answers from the upload search alone, with the feed filters, and shows the image', async () => {
    useRouter().query = { baseModels: ['SDXL 1.0'] };
    dropped(ready);
    renderFeed();

    await expect.element(page.getByText('image 201')).toBeVisible();
    await expect.element(page.getByRole('img', { name: 'Your image' })).toBeVisible();
    expect(uploadSearches().at(-1)?.input).toEqual({
      uploadId: UPLOAD_ID,
      uploadUrl: UPLOAD_URL,
      browsingLevel: 1,
      limit: 50,
      baseModels: ['SDXL 1.0'],
    });
    // Neither semantic search runs, nor is it ever handed the upload.
    expect(searches()).toEqual([]);
    expect(JSON.stringify(state.searchCalls)).not.toContain(UPLOAD_ID);
    expect(JSON.stringify(state.searchCalls)).not.toContain('blob-1');
    expect(state.feedEnabled.at(-1)).toBe(false);
    expect(document.body.textContent).not.toContain('Started from');
  });

  test('while the upload is checked, shows that and not the plain feed', async () => {
    dropped({ ...ready, step: 'checking' });
    renderFeed();

    await expect.element(page.getByText('Checking your image…')).toBeVisible();
    expect(uploadSearches()).toEqual([]);
    expect(state.feedEnabled.at(-1)).toBe(false);
    expect(page.getByText('image 1', { exact: true }).query()).toBeNull();
  });

  test('another feed sharing this component ignores the upload', async () => {
    useRouter().pathname = '/user/[username]/images';
    dropped(ready);
    renderFeed();

    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
    expect(uploadSearches()).toEqual([]);
    expect(page.getByRole('img', { name: 'Your image' }).query()).toBeNull();
  });

  test('an upload dropped by someone else signed in on this tab is ignored and cleared', async () => {
    dropped({ ...ready, userId: 990000002 });
    renderFeed();

    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
    expect(uploadSearches()).toEqual([]);
    await vi.waitFor(() => expect(useSearchUploadStore.getState().upload).toBeNull());
  });

  test('a typed query clears the upload and is searched instead', async () => {
    dropped(ready);
    const screen = await renderFeed();
    await expect.element(page.getByText('image 201')).toBeVisible();

    useRouter().query = { query: 'red dragon' };
    await screen.rerender(<ImagesInfiniteContent searchable />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(useSearchUploadStore.getState().upload).toBeNull();
    expect(lastSearchInput()).toMatchObject({ query: 'red dragon' });
  });

  test('a feed opened on a query clears the upload and searches the query', async () => {
    dropped(ready);
    useRouter().query = { query: 'red dragon' };
    renderFeed();

    await expect.element(page.getByText('image 101')).toBeVisible();
    await vi.waitFor(() => expect(useSearchUploadStore.getState().upload).toBeNull());
    expect(lastSearchInput()).toMatchObject({ query: 'red dragon' });
  });

  test('a feed opened on "more like this" clears the upload', async () => {
    dropped(ready);
    useRouter().query = { similarTo: '42' };
    renderFeed();

    await expect.element(page.getByText('image 101')).toBeVisible();
    await vi.waitFor(() => expect(useSearchUploadStore.getState().upload).toBeNull());
    expect(lastSearchInput()).toMatchObject({ imageId: 42 });
  });

  test('removing the image clears the upload', async () => {
    dropped(ready);
    renderFeed();
    await page.getByRole('button', { name: 'Remove image' }).click();

    await vi.waitFor(() => expect(useSearchUploadStore.getState().upload).toBeNull());
    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
  });

  // Each by its tRPC error code, falling back to the plain feed under the message.
  test.each([
    ['TOO_MANY_REQUESTS', 'A search is already running, or you have reached a limit.'],
    ['NOT_FOUND', 'This upload has expired. Drop the image again'],
    ['PRECONDITION_FAILED', 'This upload has expired. Drop the image again'],
    ['INTERNAL_SERVER_ERROR', 'Search by image isn’t answering right now.'],
    ['FORBIDDEN', "This image can't be used for search."],
  ])('a search answering %s says: %s', async (code, message) => {
    uploadSearch.errorCode = code;
    dropped(ready);
    renderFeed();

    await expect.element(page.getByText(message, { exact: false })).toBeVisible();
    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
  });

  test('a search page the server refused reads as a refusal, not as no results', async () => {
    uploadSearch.refused = true;
    dropped(ready);
    renderFeed();

    await expect.element(page.getByText("This image can't be used for search.")).toBeVisible();
    expect(document.body.textContent).not.toContain('No images match this search');
  });

  test("a refused check shows the one-line refusal, never the server's text", async () => {
    dropped({ ...base, step: 'error', error: 'refused', message: 'Reason: flagged as X' });
    renderFeed();

    await expect.element(page.getByText("This image can't be used for search.")).toBeVisible();
    expect(document.body.textContent).not.toContain('flagged as X');
    expect(uploadSearches()).toEqual([]);
  });
});

describe('ImagesInfinite with pinned images', () => {
  const pinned = (ids: number[]) => ({
    images: ids.map((id) => ({ id, width: 100, height: 100 })) as never,
    header: <p>pinned header</p>,
  });
  const shown = () => [...document.querySelectorAll('li')].map((li) => li.textContent);

  beforeEach(() => {
    state.searchCalls = [];
    state.feedEnabled = [];
    state.features = {};
    state.feedIds = [1, 2, 3];
    savedFilters.reset();
    useRouter().query = {};
  });

  test('puts them ahead of the feed, once each', async () => {
    renderWithProviders(<ImagesInfiniteContent pinned={pinned([9, 2])} />);

    await expect.element(page.getByText('image 9')).toBeVisible();
    expect(shown()).toEqual(['image 9', 'image 2', 'image 1', 'image 3']);
    await expect.element(page.getByText('pinned header')).toBeVisible();
  });

  test('shows them when the feed itself is empty', async () => {
    state.feedIds = [];
    renderWithProviders(<ImagesInfiniteContent pinned={pinned([9])} />);

    await expect.element(page.getByText('image 9')).toBeVisible();
    expect(shown()).toEqual(['image 9']);
  });

  test('leaves them out of a search', async () => {
    useRouter().query = { query: 'red dragon' };
    renderWithProviders(<ImagesInfiniteContent searchable pinned={pinned([9])} />);

    await expect.element(page.getByText('image 101')).toBeVisible();
    expect(page.getByText('image 9').query()).toBeNull();
    expect(page.getByText('pinned header').query()).toBeNull();
  });
});

describe('ImagesInfinite before its first images', () => {
  beforeEach(() => {
    state.feedIds = [1, 2, 3];
    state.feedExtra = {};
    state.features = {};
    useRouter().query = {};
  });

  // A first page that has landed while the hidden preferences are still loading has nothing to
  // show yet. Drawing the grid then puts its load-more spinner on screen, where it fetches the
  // next page and jumps away once the images arrive.
  test('waits on a single spinner, not an empty grid, while hidden preferences load', async () => {
    state.feedIds = [];
    state.feedExtra = { hasNextPage: true, isFetching: false, isLoading: true };

    renderWithProviders(<ImagesInfiniteContent />);

    await expect.poll(() => document.querySelectorAll('.mantine-Loader-root').length).toBe(1);
    expect(document.querySelector('ul')).toBeNull();
  });

  test('draws the grid with its load-more spinner once the images are in', async () => {
    state.feedExtra = { hasNextPage: true };

    renderWithProviders(<ImagesInfiniteContent />);

    await expect.element(page.getByText('image 1', { exact: true })).toBeVisible();
    expect(document.querySelectorAll('.mantine-Loader-root')).toHaveLength(1);
  });
});
