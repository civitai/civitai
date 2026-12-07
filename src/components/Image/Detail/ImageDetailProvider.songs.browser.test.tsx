// A song's detail opened with no feed behind it (a reload of a song opened from a user's music
// tab: the URL is `/images/<id>`) steps through the creator's songs; an image or video doesn't.
import Router from 'next/router';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as TrpcModule from '~/utils/trpc';
import { BrowserRouterProvider } from '~/components/BrowserRouter/BrowserRouterProvider';
import {
  ImageDetailProvider,
  useImageDetailContext,
} from '~/components/Image/Detail/ImageDetailProvider';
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

const state = vi.hoisted(() => ({
  type: 'audio' as 'image' | 'video' | 'audio',
  music: true,
  feedInputs: [] as { input: Record<string, unknown>; enabled?: boolean }[],
}));
const CREATOR_SONGS = [301, 302, 303];

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({
    'image.get': {
      useQuery: ({ id }: { id: number }, options?: { enabled?: boolean }) => ({
        data: options?.enabled === false ? undefined : media(id, state.type),
        isLoading: false,
        isInitialLoading: false,
      }),
    },
    'image.getInfinite': {
      useInfiniteQuery: (input: Record<string, unknown>, options?: { enabled?: boolean }) => {
        state.feedInputs.push({ input, enabled: options?.enabled });
        const enabled = options?.enabled !== false;
        return {
          data: enabled
            ? {
                pages: [
                  { items: CREATOR_SONGS.map((id) => media(id, 'audio')), nextCursor: undefined },
                ],
              }
            : undefined,
          isLoading: false,
          isInitialLoading: false,
          isFetching: false,
          hasNextPage: false,
          isFetchingNextPage: false,
          fetchNextPage: vi.fn(),
          refetch: vi.fn(),
        };
      },
    },
  }),
}));
vi.mock('~/components/PageLoader/PageLoader', () => ({ PageLoader: () => null }));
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
  const { items, index, active, comments } = useImageDetailContext();
  const ids = items.map((item) => (item.type === 'image' ? item.image.id : `text-${item.text.id}`));
  return (
    <>
      <output data-testid="items">{ids.join(',')}</output>
      <output data-testid="current">{String(ids[index])}</output>
      <output data-testid="opened">{`active=${active} comments=${comments}`}</output>
    </>
  );
}

function renderReloaded(imageId: number, extra: Record<string, string> = {}) {
  const search = new URLSearchParams(extra).toString();
  Object.assign(Router, {
    query: { imageId: String(imageId), ...extra },
    asPath: `/images/${imageId}${search ? `?${search}` : ''}`,
    pathname: '/images/[imageId]',
  });
  return renderWithProviders(
    <BrowserRouterProvider>
      <ImageDetailProvider imageId={imageId} filters={{}}>
        <Shown />
      </ImageDetailProvider>
    </BrowserRouterProvider>
  );
}

beforeEach(() => {
  state.type = 'audio';
  state.music = true;
  state.feedInputs = [];
});

describe('a detail with no feed behind it', () => {
  test("a song steps through its creator's songs, newest first, from where it is", async () => {
    await renderReloaded(302);
    await expect.element(page.getByTestId('items')).toHaveTextContent('301,302,303');
    await expect.element(page.getByTestId('current')).toHaveTextContent('302');
    const asked = state.feedInputs.filter((f) => f.enabled !== false).map((f) => f.input);
    expect(asked.at(-1)).toMatchObject({ userId: CREATOR, types: ['audio'], sort: 'Newest' });
  });

  test.each(['image', 'video'] as const)(
    'an %s stays on its own, with no feed asked for',
    async (type) => {
      state.type = type;
      await renderReloaded(302);
      await expect.element(page.getByTestId('items')).toHaveTextContent(/^302$/);
      expect(state.feedInputs.filter((f) => f.enabled !== false)).toEqual([]);
    }
  );

  test('a song stays on its own while music is off', async () => {
    state.music = false;
    await renderReloaded(302);
    await expect.element(page.getByTestId('items')).toHaveTextContent(/^302$/);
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
