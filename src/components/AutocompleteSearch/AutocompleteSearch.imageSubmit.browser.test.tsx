import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';
import { page, userEvent } from 'vitest/browser';

// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

const state = vi.hoisted(() => ({
  semanticSearches: [] as unknown[],
  meiliQueries: [] as string[],
  pathname: '/images',
  // Flags set here win; any other is on, except `feedSearch`.
  features: {} as Record<string, boolean>,
  user: null as { id: number; isModerator?: boolean } | null,
  // The upload procedures the search bar's drop reaches, through the upload store.
  prepares: [] as unknown[],
  uploadStatus: 'ready',
}));

vi.mock('next/navigation', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, usePathname: () => state.pathname };
});
// The module builds a Meili client at IMPORT time; faked so it can never send.
vi.mock('@meilisearch/instant-meilisearch', () => ({
  instantMeiliSearch: () => ({
    search: async (requests: readonly { params?: { query?: string } }[]) => {
      for (const request of requests)
        if (request.params?.query) state.meiliQueries.push(request.params.query);
      return {
        results: requests.map((request) => ({
          hits: [],
          nbHits: 0,
          page: 0,
          nbPages: 0,
          hitsPerPage: 20,
          processingTimeMS: 0,
          query: request.params?.query ?? '',
          params: '',
          exhaustiveNbHits: true,
        })),
      };
    },
  }),
}));
// The semantic image search is the paid call this file guards.
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return {
    ...actual,
    trpc: makeTrpcProxy({}),
    trpcVanilla: new Proxy(actual.trpcVanilla as object, {
      get: (target, key) =>
        key === 'imageSearchUpload'
          ? {
              prepare: {
                mutate: async (input: unknown) => {
                  state.prepares.push(input);
                  return { uploadId: 'up-1' };
                },
              },
              status: { query: async () => ({ status: state.uploadStatus }) },
            }
          : key === 'semanticImageSearch'
          ? {
              search: {
                query: async (input: unknown) => {
                  state.semanticSearches.push(input);
                  return { items: [], latencyMs: 0 };
                },
              },
            }
          : Reflect.get(target, key),
    }),
  };
});
vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  // With the feed search off: the header opens the image search page rather than filtering a feed.
  return {
    ...actual,
    useFeatureFlags: () =>
      new Proxy(
        {},
        {
          get: (_, key) =>
            typeof key === 'string' && key in state.features
              ? state.features[key]
              : key !== 'feedSearch',
        }
      ),
  };
});
vi.mock('~/providers/BrowsingSettingsAddonsProvider', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    BrowsingSettingsAddonsProvider: (props: { children: ReactNode }) => props.children,
    useBrowsingSettingsAddons: () => ({ settings: {} }),
  };
});
vi.mock('~/hooks/useCurrentUser', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, useCurrentUser: () => state.user };
});
vi.mock('~/components/TrackView/track.utils', () => ({
  useTrackEvent: () => ({ trackSearch: async () => null, trackAction: async () => null }),
}));
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', () => ({
  useApplyHiddenPreferences: ({ data }: { data?: unknown[] }) => ({ items: data ?? [] }),
}));
vi.mock('~/hooks/useCheckProfanity', () => ({
  useCheckProfanity: () => ({ hasProfanity: false, matches: [] }),
}));

const { default: Router } = await import('next/router');
const { ContainerProvider } = await import('~/components/ContainerProvider/ContainerProvider');
const { AutocompleteSearch } = await import('~/components/AutocompleteSearch/AutocompleteSearch');
const { Configure, InstantSearch } = await import('react-instantsearch');
const { CustomSearchBox } = await import('~/components/Search/CustomSearchComponents');
const { withSemanticImageSearch } = await import('~/components/Search/semanticImageSearchClient');
const { Notifications } = await import('@mantine/notifications');
const { clearSearchUpload, SEARCH_UPLOAD_MAX_BYTES, useSearchUploadStore } = await import(
  '~/components/Search/ImageSearchUpload/search-upload.store'
);
const { SEARCH_UPLOAD_DROP_NOTICES } = await import(
  '~/components/Search/ImageSearchUpload/SearchUploadDropNotice'
);

const push = vi.mocked(Router.push);
const SEARCH_PAGE_URL = /^\/search\/images\?query=rainy(\+|%20)neon(\+|%20)street$/;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  state.semanticSearches = [];
  state.meiliQueries = [];
  state.pathname = '/images';
  state.features = {};
  state.user = null;
  state.prepares = [];
  state.uploadStatus = 'ready';
  push.mockClear();
});

async function typeInHeader() {
  renderWithProviders(
    <ContainerProvider containerName="main">
      <div style={{ width: 640, padding: 16 }}>
        <AutocompleteSearch />
      </div>
    </ContainerProvider>
  );
  await expect
    .element(page.getByRole('textbox', { name: 'Search category' }))
    .toHaveValue('Images');

  const input = page.getByPlaceholder('Search Civitai');
  await userEvent.click(input);
  await userEvent.type(input, 'rainy neon street');
  // Past the 300 ms debounce: a per-keystroke search would have gone out by now.
  await pause(700);
  expect(state.semanticSearches).toEqual([]);
  await expect.element(page.getByText('Search images for “rainy neon street”')).toBeVisible();
}

describe('AutocompleteSearch on the Images target', () => {
  test('runs no semantic search while typing; Enter opens the search page', async () => {
    await typeInHeader();

    await userEvent.keyboard('{Enter}');
    await expect.poll(() => push.mock.calls.length).toBe(1);
    expect(push.mock.calls[0][0]).toMatch(SEARCH_PAGE_URL);
    await pause(700);
    expect(state.semanticSearches).toEqual([]);
  });

  test('clicking the search row opens the search page', async () => {
    await typeInHeader();

    await userEvent.click(page.getByText('Search images for “rainy neon street”'));
    await expect.poll(() => push.mock.calls.length).toBe(1);
    expect(push.mock.calls[0][0]).toMatch(SEARCH_PAGE_URL);
  });

  // The control: a box that does query images reaches the recorder above, so its empty list means
  // no search went out rather than that the fake never sees one.
  test('the recorder sees a semantic image search', async () => {
    const meiliStub = { search: async () => ({ results: [] }) };
    renderWithProviders(
      <InstantSearch
        searchClient={withSemanticImageSearch(meiliStub as never)}
        indexName="images_v6"
      >
        <Configure hitsPerPage={20} />
        <CustomSearchBox isMobile />
      </InstantSearch>
    );
    await userEvent.click(page.getByPlaceholder('Search...'));
    await userEvent.type(page.getByPlaceholder('Search...'), 'rainy neon street');
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => state.semanticSearches.length).toBeGreaterThan(0);
  });
});

// The control for the header: off the Images target the dropdown still queries as the user types,
// so `submitOnly` is scoped to images rather than switched on for every target.
test('AutocompleteSearch on the Models target queries as the user types', async () => {
  state.pathname = '/models';
  renderWithProviders(
    <ContainerProvider containerName="main">
      <div style={{ width: 640, padding: 16 }}>
        <AutocompleteSearch />
      </div>
    </ContainerProvider>
  );
  await expect
    .element(page.getByRole('textbox', { name: 'Search category' }))
    .toHaveValue('Models');

  const input = page.getByPlaceholder('Search Civitai');
  await userEvent.click(input);
  await userEvent.type(input, 'rainy neon street');
  await expect.poll(() => state.meiliQueries).toContain('rainy neon street');
});

// The phone header passes `onClear`, which closes its search bar. Reaching the category selector
// blurs the search input, and that blur must not close the bar before a category is picked.
describe('AutocompleteSearch in the phone header', () => {
  const renderPhone = (onClear: () => void) =>
    renderWithProviders(
      <ContainerProvider containerName="main">
        {/* The selector's phone rules are container queries; this harness has no Tailwind
            `@container` class, so the query container is set here. */}
        <div style={{ width: 360, containerType: 'inline-size' }}>
          <AutocompleteSearch variant="filled" onClear={onClear} onSubmit={onClear} />
        </div>
      </ContainerProvider>
    );
  const category = () => page.getByRole('textbox', { name: 'Search category' });

  test('offers the categories, and picking one keeps the search open on that target', async () => {
    state.pathname = '/models';
    const onClear = vi.fn();
    renderPhone(onClear);
    await expect.element(category()).toBeVisible();

    await userEvent.click(page.getByPlaceholder('Search Civitai'));
    await userEvent.click(category());
    await userEvent.click(page.getByRole('option', { name: 'Users' }));

    await expect.element(category()).toHaveValue('Users');
    await expect.element(page.getByPlaceholder('Search Civitai')).toBeVisible();
    expect(onClear).not.toHaveBeenCalled();

    // Back to the search box is still inside the search; anywhere else after that closes it.
    await userEvent.click(page.getByPlaceholder('Search Civitai'));
    expect(onClear).not.toHaveBeenCalled();
    await userEvent.click(category());
    await userEvent.keyboard('{Escape}');
    await userEvent.click(document.body);
    await expect.poll(() => onClear.mock.calls.length).toBe(1);
  });

  // The control: leaving the search for anything else still closes it.
  test('blurring the search input elsewhere still closes it', async () => {
    state.pathname = '/models';
    const onClear = vi.fn();
    renderPhone(onClear);
    await userEvent.click(page.getByPlaceholder('Search Civitai'));
    await userEvent.click(document.body);
    await expect.poll(() => onClear.mock.calls.length).toBe(1);
  });
});

// A file dropped on the bar, from any target, searches the images feed with it.
describe('AutocompleteSearch with a file dropped on it', () => {
  const PRESIGN_PATH = '/api/orchestrator/getConsumerBlobUploadUrl';
  const BLOB_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/blob-1?sig=s';
  const MODERATOR = { id: 990000001, isModerator: true };

  class BlobStoreXhr extends EventTarget {
    status = 0;
    responseText = '';
    readonly upload = new EventTarget();
    open = () => undefined;
    setRequestHeader = () => undefined;
    getResponseHeader() {
      return null;
    }
    abort = () => undefined;
    send() {
      setTimeout(() => {
        this.status = 200;
        this.responseText = JSON.stringify({ id: 'blob-1', url: BLOB_URL });
        this.upload.dispatchEvent(new Event('load'));
        this.dispatchEvent(new Event('loadend'));
      });
    }
  }

  beforeEach(() => {
    state.pathname = '/models';
    state.features = { feedSearch: true };
    state.user = MODERATOR;
    const realFetch = window.fetch.bind(window);
    vi.spyOn(window, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(PRESIGN_PATH))
        return Promise.resolve(Response.json({ uploadUrl: 'https://blobs.test/upload' }));
      return realFetch(input, init);
    });
    vi.stubGlobal('XMLHttpRequest', BlobStoreXhr);
  });
  afterEach(() => {
    clearSearchUpload();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderBar() {
    renderWithProviders(
      <ContainerProvider containerName="main">
        <Notifications />
        <div style={{ width: 640, padding: 16 }}>
          <AutocompleteSearch />
        </div>
      </ContainerProvider>
    );
    await expect
      .element(page.getByRole('textbox', { name: 'Search category' }))
      .toHaveValue('Models');
  }

  const image = (name: string, type = 'image/png') =>
    new File([new Uint8Array([137, 80, 78, 71])], name, { type });
  function drop(...files: File[]) {
    const data = new DataTransfer();
    for (const file of files) data.items.add(file);
    const input = page.getByPlaceholder('Search Civitai').element();
    input.dispatchEvent(
      new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true })
    );
  }

  test("starts the upload as the uploader's own image and opens exactly /images", async () => {
    await renderBar();
    drop(image('fox.png'));

    await expect.poll(() => push.mock.calls.length).toBe(1);
    expect(push.mock.calls[0]).toEqual(['/images']);
    await expect
      .poll(() => state.prepares)
      .toEqual([{ uploadUrl: BLOB_URL, source: { kind: 'none' } }]);
    await expect.poll(() => useSearchUploadStore.getState().upload?.step).toBe('ready');
    expect(useSearchUploadStore.getState().upload).toMatchObject({
      fileName: 'fox.png',
      userId: MODERATOR.id,
    });
    expect(state.semanticSearches).toEqual([]);
  });

  test('takes no file from someone who is not a moderator', async () => {
    state.user = { id: 990000002, isModerator: false };
    await renderBar();
    drop(image('fox.png'));

    await pause(300);
    expect(push).not.toHaveBeenCalled();
    expect(useSearchUploadStore.getState().upload).toBeNull();
  });

  test('takes no file without the upload flag', async () => {
    state.features = { feedSearch: true, imageSearchUpload: false };
    await renderBar();
    drop(image('fox.png'));

    await pause(300);
    expect(push).not.toHaveBeenCalled();
    expect(useSearchUploadStore.getState().upload).toBeNull();
  });

  test.each([
    ['a file of the wrong type', [image('fox.gif', 'image/gif')], SEARCH_UPLOAD_DROP_NOTICES.type],
    ['more than one file', [image('a.png'), image('b.png')], SEARCH_UPLOAD_DROP_NOTICES.count],
    [
      'a file too large',
      [new File([new Uint8Array(SEARCH_UPLOAD_MAX_BYTES + 1)], 'big.png', { type: 'image/png' })],
      SEARCH_UPLOAD_DROP_NOTICES.size,
    ],
  ])('says so for %s, and searches nothing', async (_, files, notice) => {
    await renderBar();
    drop(...files);

    await expect.element(page.getByText(notice)).toBeVisible();
    expect(push).not.toHaveBeenCalled();
    expect(useSearchUploadStore.getState().upload).toBeNull();
  });

  test('refuses a second drop while the first is still being checked', async () => {
    state.uploadStatus = 'pending';
    await renderBar();
    drop(image('first.png'));
    await expect.poll(() => useSearchUploadStore.getState().upload?.step).toBe('checking');

    drop(image('second.png'));
    await expect.element(page.getByText(SEARCH_UPLOAD_DROP_NOTICES.busy)).toBeVisible();
    expect(push).toHaveBeenCalledTimes(1);
    expect(useSearchUploadStore.getState().upload?.fileName).toBe('first.png');
    expect(state.prepares).toHaveLength(1);
  });
});
