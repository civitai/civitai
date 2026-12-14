// A song's detail opened with no feed behind it (a reload of a song opened from a user's music
// tab: the URL is `/images/<id>`) steps through the creator's songs; an image or video doesn't.
// Real tRPC hooks and providers over a scripted network.
import Router from 'next/router';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  BrowserRouterProvider,
  getBrowserRouter,
  useBrowserRouter,
} from '~/components/BrowserRouter/BrowserRouterProvider';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import {
  ImageDetailProvider,
  useImageDetailContext,
} from '~/components/Image/Detail/ImageDetailProvider';
import { parseImageQueryParams } from '~/components/Image/image.utils';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';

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

const state = {
  type: 'audio' as 'image' | 'video' | 'audio',
  music: true,
  // The creator's songs, page by page, newest first; a page's cursor is its index.
  pages: [[301, 302, 303]] as number[][],
  /** Every `image.getInfinite` input, in order. */
  feedInputs: [] as (Record<string, unknown> & { cursor?: number })[],
  /** The id of every `image.get` read. */
  imageRequests: [] as number[],
  mounts: 0,
};

/** The network: `image.get` and the creator's songs, page by page; no hidden preferences. */
function answer(path: string, input: unknown) {
  if (path === 'image.get') {
    const { id } = input as { id: number };
    state.imageRequests.push(id);
    return media(id, state.type);
  }
  if (path === 'image.getInfinite') {
    const feedInput = input as Record<string, unknown> & { cursor?: number };
    state.feedInputs.push(feedInput);
    const index = feedInput.cursor ?? 0;
    return {
      items: (state.pages[index] ?? []).map((id) => media(id, 'audio')),
      nextCursor: index + 1 < state.pages.length ? index + 1 : undefined,
    };
  }
  if (path === 'hiddenPreferences.getHidden') return {};
  return undefined;
}

/** Pages read past the first one. */
const pagesFetched = () => state.feedInputs.filter((input) => input.cursor != null).length;
/** Long enough for any further page a cascade would read to have been asked for. */
const quietWindow = () => new Promise((resolve) => setTimeout(resolve, 500));

/** Each Mantine loader that mounts: the detail's full-page loader is the only one here. */
let loadersMounted = 0;
new MutationObserver((mutations) => {
  for (const { addedNodes } of mutations)
    for (const node of addedNodes)
      if (node instanceof Element)
        loadersMounted += [node, ...node.querySelectorAll('*')].filter((el) =>
          el.classList.contains('mantine-Loader-root')
        ).length;
}).observe(document.body, { childList: true, subtree: true });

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
    // The app's staleTime: a newly mounted reader of a loaded key reads the cache.
    <ScriptedTrpcNetwork answer={answer} staleTime={Infinity}>
      <FeatureFlagsProvider flags={{ music: state.music } as FeatureAccess}>
        <BrowserSettingsProvider>
          <HiddenPreferencesProvider>
            <BrowserRouterProvider>
              <Detail route={route} />
            </BrowserRouterProvider>
          </HiddenPreferencesProvider>
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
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
    pages: [[301, 302, 303]],
    feedInputs: [],
    imageRequests: [],
    mounts: 0,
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
    expect(state.feedInputs.at(-1)).toMatchObject({
      userId: CREATOR,
      types: ['audio'],
      sort: 'Newest',
    });
  });

  test.each(['page', 'dialog'] as const)(
    'on the %s route, next goes to the following song with no loader, no refetch and the list kept',
    async (route) => {
      await renderReloaded(302, {}, route);
      await expect.element(items()).toHaveTextContent('301,302,303');
      // Mounted for the lone song, then once more when its creator's songs replace it, so the
      // carousel starts at the song's place among them; never again after that.
      expect(state.mounts).toBe(2);
      const requested = [...state.imageRequests];
      const listReads = state.feedInputs.length;
      const mounts = state.mounts;
      loadersMounted = 0;

      await page.getByRole('button', { name: 'Next' }).click();

      await expect.element(current()).toHaveTextContent('303');
      await expect.element(items()).toHaveTextContent('301,302,303');
      expect(loadersMounted).toBe(0);
      expect(state.imageRequests).toEqual(requested);
      expect(state.feedInputs).toHaveLength(listReads);
      // A dialog keeps its detail; the page mounts one per image, as it does for any image.
      if (route === 'dialog') expect(state.mounts).toBe(mounts);
      // The list rides in router state, as the next detail reads it, marked so a detail opened
      // from here leaves it behind.
      const { query = {} } = getBrowserRouter();
      expect(parseImageQueryParams(query)).toMatchObject({
        userId: CREATOR,
        types: ['audio'],
        sort: 'Newest',
      });
      expect(query).toMatchObject({ imageId: 303, creatorSongs: 1 });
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
    await quietWindow();
    expect(pagesFetched()).toBe(1);
  });

  test("a song not among its creator's first three pages stays on its own", async () => {
    state.pages = Array.from({ length: 30 }, (_, i) => [1000 + i]);
    await renderReloaded(302);
    await expect.poll(pagesFetched).toBe(2);
    await expect.element(items()).toHaveTextContent(/^302$/);
    await quietWindow();
    expect(pagesFetched()).toBe(2);
  });

  test('paging stops when a page brings no song it had not seen', async () => {
    state.pages = Array.from({ length: 30 }, () => [301]);
    await renderReloaded(302);
    await expect.poll(pagesFetched).toBe(1);
    await expect.element(items()).toHaveTextContent(/^302$/);
    await quietWindow();
    expect(pagesFetched()).toBe(1);
  });

  test.each(['image', 'video'] as const)(
    'an %s stays on its own, with no feed asked for',
    async (type) => {
      state.type = type;
      await renderReloaded(302);
      await expect.element(items()).toHaveTextContent(/^302$/);
      expect(state.feedInputs).toEqual([]);
    }
  );

  test('a song stays on its own while music is off', async () => {
    state.music = false;
    await renderReloaded(302);
    await expect.element(items()).toHaveTextContent(/^302$/);
    expect(state.feedInputs).toEqual([]);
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
