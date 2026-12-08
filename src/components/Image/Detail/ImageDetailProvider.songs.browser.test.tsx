// A song's detail opened with no feed behind it (a reload of a song opened from a user's music
// tab: the URL is `/images/<id>`) steps through the creator's songs; an image or video doesn't.
import Router from 'next/router';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as TrpcModule from '~/utils/trpc';
import {
  BrowserRouterProvider,
  getBrowserRouter,
  useBrowserRouter,
} from '~/components/BrowserRouter/BrowserRouterProvider';
import {
  ImageDetailProvider,
  useImageDetailContext,
} from '~/components/Image/Detail/ImageDetailProvider';
import { parseImageQueryParams } from '~/components/Image/image.utils';
import { renderWithProviders } from '../../../../test/component-setup';

const CREATOR = 9;
const media = (id: number, type: 'image' | 'video' | 'audio') => ({
  id,
  nsfwLevel: 1,
  url: `media-${id}`,
  height: 10,
  width: 10,
  type,
  name: null,
  user: { id: CREATOR, username: 'neonwave' },
  poi: false,
  minor: false,
  tagIds: [] as number[],
});

/**
 * React Query as the provider meets it: a first read of a key loads for a moment, a read of a key
 * already loaded answers at once (from any mount), and a disabled read still returns cached data.
 */
const state = vi.hoisted(() => ({
  type: 'audio' as 'image' | 'video' | 'audio',
  music: true,
  feedInputs: [] as { input: Record<string, unknown>; enabled?: boolean }[],
  // The creator's songs, page by page, newest first.
  pages: [[301, 302, 303]] as number[][],
  pagesFetched: 0,
  imageRequests: [] as number[],
  loaderRenders: 0,
  mounts: 0,
  loadedPages: new Map<string, number>(),
  loadedImages: new Set<number>(),
  pending: new Set<string>(),
}));

/** A query key as React Query hashes it: sorted keys, undefined values left out. */
const hashKey = (input: Record<string, unknown>) =>
  JSON.stringify(
    Object.keys(input)
      .sort()
      .filter((key) => input[key] !== undefined)
      .map((key) => [key, input[key]])
  );

/** Starts a first load of `key`; `done` runs once it has loaded. */
function load(key: string, done: () => void) {
  if (state.pending.has(key)) return;
  state.pending.add(key);
  setTimeout(() => {
    state.pending.delete(key);
    done();
  }, 20);
}

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({
    'image.get': {
      useQuery: ({ id }: { id: number }, options?: { enabled?: boolean }) => {
        const [, rerender] = useState(0);
        const enabled = options?.enabled !== false;
        const cached = state.loadedImages.has(id);
        if (enabled && !cached) {
          if (!state.pending.has(`image:${id}`)) state.imageRequests.push(id);
          load(`image:${id}`, () => {
            state.loadedImages.add(id);
            rerender((n) => n + 1);
          });
        }
        return {
          data: cached ? media(id, state.type) : undefined,
          isLoading: !cached,
          isInitialLoading: enabled && !cached,
        };
      },
    },
    'image.getInfinite': {
      useInfiniteQuery: (input: Record<string, unknown>, options?: { enabled?: boolean }) => {
        const [, rerender] = useState(0);
        state.feedInputs.push({ input, enabled: options?.enabled });
        const enabled = options?.enabled !== false;
        const key = hashKey(input);
        const loaded = state.loadedPages.get(key);
        if (enabled && loaded === undefined)
          load(key, () => {
            state.loadedPages.set(key, 1);
            rerender((n) => n + 1);
          });
        return {
          data:
            loaded === undefined
              ? undefined
              : {
                  pages: state.pages.slice(0, loaded).map((ids) => ({
                    items: ids.map((id) => media(id, 'audio')),
                    nextCursor: undefined,
                  })),
                },
          isLoading: loaded === undefined,
          isInitialLoading: enabled && loaded === undefined,
          isFetching: false,
          hasNextPage: loaded !== undefined && loaded < state.pages.length,
          isFetchingNextPage: false,
          fetchNextPage: () => {
            state.pagesFetched++;
            state.loadedPages.set(key, (state.loadedPages.get(key) ?? 1) + 1);
            rerender((n) => n + 1);
          },
          refetch: vi.fn(),
        };
      },
    },
  }),
}));
vi.mock('~/components/PageLoader/PageLoader', () => ({
  PageLoader: () => {
    state.loaderRenders++;
    return null;
  },
}));
vi.mock('~/providers/FeatureFlagsProvider', async (o) => ({
  ...(await o<object>()),
  useFeatureFlags: () => ({ music: state.music }),
}));
vi.mock('~/components/HiddenPreferences/HiddenPreferencesProvider', async (o) => ({
  ...(await o<object>()),
  useHiddenPreferencesContext: () => ({
    hiddenUsers: new Map(),
    hiddenTags: new Map(),
    hiddenImages: new Map(),
    hiddenModels: new Map(),
    blockedUsers: new Map(),
    moderatedTags: [],
    systemHiddenTags: new Map(),
    isLoading: false,
    hiddenLoading: false,
  }),
}));
vi.mock('~/hooks/hidden-preferences', async (o) => ({
  ...(await o<object>()),
  useHiddenPreferencesData: () => ({ blockedUsers: [] }),
}));
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (o) => ({
  ...(await o<object>()),
  useBrowsingLevelDebounced: () => 1,
}));
vi.mock('~/components/Collections/collection.utils', async (o) => ({
  ...(await o<object>()),
  useCollection: () => ({ collection: undefined, isLoading: false }),
}));

function Shown() {
  const { items, index, active, comments, navigateTo } = useImageDetailContext();
  useEffect(() => {
    state.mounts++;
  }, []);
  const ids = items.map((item) => (item.type === 'image' ? item.image.id : `text-${item.text.id}`));
  return (
    <>
      <output data-testid="items">{ids.join(',')}</output>
      <output data-testid="current">{String(ids[index])}</output>
      <output data-testid="opened">{`active=${active} comments=${comments}`}</output>
      <button type="button" onClick={() => navigateTo(index + 1)}>
        Next
      </button>
    </>
  );
}

/**
 * The detail as its two routes mount it, filters read from the router: `/images/[imageId]` mounts
 * a provider per image (`ImageDetailPage`), a dialog keeps one across steps (`ImageDetailModal`).
 */
function Detail({ route }: { route: 'page' | 'dialog' }) {
  const { query } = useBrowserRouter();
  if (!query.imageId) return null;
  return (
    <ImageDetailProvider
      key={route === 'page' ? String(query.imageId) : undefined}
      imageId={Number(query.imageId)}
      filters={parseImageQueryParams(query)}
    >
      <Shown />
    </ImageDetailProvider>
  );
}

async function renderReloaded(
  imageId: number,
  extra: Record<string, string> = {},
  route: 'page' | 'dialog' = 'page'
) {
  const search = new URLSearchParams(extra).toString();
  Object.assign(Router, {
    query: { imageId: String(imageId), ...extra },
    asPath: `/images/${imageId}${search ? `?${search}` : ''}`,
    pathname: '/images/[imageId]',
  });
  const result = await renderWithProviders(
    <BrowserRouterProvider>
      <Detail route={route} />
    </BrowserRouterProvider>
  );
  // the router provider listens for route changes from an effect
  await new Promise((resolve) => setTimeout(resolve, 50));
  getBrowserRouter().replace({ query: { imageId, ...extra } }, `/images/${imageId}`);
  return result;
}

beforeEach(() => {
  Object.assign(state, {
    type: 'audio',
    music: true,
    feedInputs: [],
    pages: [[301, 302, 303]],
    pagesFetched: 0,
    imageRequests: [],
    loaderRenders: 0,
    mounts: 0,
    loadedPages: new Map(),
    loadedImages: new Set(),
    pending: new Set(),
  });
});
afterEach(() => {
  getBrowserRouter().replace({ query: {} }, '/');
});

const items = () => page.getByTestId('items');
const current = () => page.getByTestId('current');

describe('a detail with no feed behind it', () => {
  test("a song steps through its creator's songs, newest first, from where it is", async () => {
    await renderReloaded(302);
    await expect.element(items()).toHaveTextContent('301,302,303');
    await expect.element(current()).toHaveTextContent('302');
    const asked = state.feedInputs.filter((f) => f.enabled !== false).map((f) => f.input);
    expect(asked.at(-1)).toMatchObject({ userId: CREATOR, types: ['audio'], sort: 'Newest' });
  });

  test.each(['page', 'dialog'] as const)(
    'on the %s route, next goes to the following song with no loader, no refetch and the list kept',
    async (route) => {
      await renderReloaded(302, {}, route);
      await expect.element(items()).toHaveTextContent('301,302,303');
      const requested = [...state.imageRequests];
      const mounts = state.mounts;
      state.loaderRenders = 0;

      await page.getByRole('button', { name: 'Next' }).click();

      await expect.element(current()).toHaveTextContent('303');
      await expect.element(items()).toHaveTextContent('301,302,303');
      expect(state.loaderRenders).toBe(0);
      expect(state.imageRequests).toEqual(requested);
      // The list rides in router state, as the next detail reads it, marked so a detail opened
      // from here leaves it behind.
      const { query } = getBrowserRouter();
      expect(parseImageQueryParams(query)).toMatchObject({
        userId: CREATOR,
        types: ['audio'],
        sort: 'Newest',
      });
      expect(query).toMatchObject({ imageId: 303, creatorSongs: 1 });
      // A dialog keeps its detail; the page mounts one per image, as it does for any image.
      if (route === 'dialog') expect(state.mounts).toBe(mounts);
    }
  );

  test("a song past the first page of its creator's songs pages on until it is found", async () => {
    state.pages = [
      [301, 302, 303],
      [304, 305],
      [306, 307],
    ];
    await renderReloaded(305);
    await expect.element(items()).toHaveTextContent('301,302,303,304,305');
    await expect.element(current()).toHaveTextContent('305');
    expect(state.pagesFetched).toBe(1);
  });

  test("a song not among its creator's first three pages stays on its own", async () => {
    state.pages = Array.from({ length: 30 }, (_, i) => [1000 + i]);
    await renderReloaded(302);
    await expect.poll(() => state.pagesFetched).toBe(2);
    await expect.element(items()).toHaveTextContent(/^302$/);
    expect(state.pagesFetched).toBe(2);
  });

  test('paging stops when a page brings no song it had not seen', async () => {
    state.pages = Array.from({ length: 30 }, () => [301]);
    await renderReloaded(302);
    await expect.poll(() => state.pagesFetched).toBe(1);
    await expect.element(items()).toHaveTextContent(/^302$/);
    expect(state.pagesFetched).toBe(1);
  });

  test.each(['image', 'video'] as const)(
    'an %s stays on its own, with no feed asked for',
    async (type) => {
      state.type = type;
      await renderReloaded(302);
      await expect.element(items()).toHaveTextContent(/^302$/);
      expect(state.feedInputs.filter((f) => f.enabled !== false)).toEqual([]);
    }
  );

  test('a song stays on its own while music is off', async () => {
    state.music = false;
    await renderReloaded(302);
    await expect.element(items()).toHaveTextContent(/^302$/);
    expect(state.feedInputs.filter((f) => f.enabled !== false)).toEqual([]);
  });
});

describe('a link to the comments', () => {
  test('opens the info sheet and tells the detail to land on the Discussion', async () => {
    state.type = 'image';
    await renderReloaded(302, { comments: '1' });
    await expect.element(page.getByTestId('opened')).toHaveTextContent('active=true comments=true');
  });

  test('without one, the sheet stays down', async () => {
    state.type = 'image';
    await renderReloaded(302);
    await expect
      .element(page.getByTestId('opened'))
      .toHaveTextContent('active=false comments=false');
  });
});
