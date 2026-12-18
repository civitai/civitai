import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import Router from 'next/router';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type * as Trpc from '~/utils/trpc';
import type { SpotlightCardItem } from '~/server/schema/landing-spotlight-card.schema';

const genreTags = vi.hoisted(() => ({ Pop: 11, Synthwave: 29 }));
const landing = vi.hoisted(() => ({
  rising: [] as number[],
  imageReads: [] as { ids?: number[]; tags?: number[] }[],
  searchInputs: [] as { query: string; sort: string; tagIds?: number[] }[],
  searchIds: [] as number[],
  searchMore: false,
  searchError: null as unknown,
  hydrationFails: false,
  user: null as { id: number; username: string } | null,
  hidden: [] as string[],
  /** Leave the viewer's settings unanswered, as before they load. */
  settingsPending: false,
  risingQueried: false,
  spotlightQueried: false,
  /** The cards `landingSpotlight.getCards` answers. */
  cards: [] as SpotlightCardItem[],
}));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ music: true }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof Trpc>();
  const { withSongCoversStub } = await import('../MusicPlayer/__tests__/song-covers-trpc-stub');
  const stubbed = withSongCoversStub(actual.trpc);
  const image = {
    ...stubbed.image,
    getSongGenreTags: { useQuery: () => ({ data: genreTags, isLoading: false }) },
    getRisingSongs: {
      useQuery: () => {
        landing.risingQueried = true;
        return { data: landing.rising };
      },
    },
    searchSongs: {
      useInfiniteQuery: (
        input: { query: string; sort: string; tagIds?: number[] },
        options: { enabled?: boolean }
      ) => {
        if (options.enabled) landing.searchInputs.push(input);
        return {
          data: { pages: [{ ids: landing.searchIds }] },
          error: landing.searchError,
          isLoading: false,
          hasNextPage: landing.searchMore,
        };
      },
    },
  };
  const user = {
    ...stubbed.user,
    getSettings: {
      useQuery: (_input: unknown, options?: { enabled?: boolean }) =>
        options?.enabled === false || landing.settingsPending
          ? { data: undefined, isSuccess: false }
          : { data: { musicLanding: { hidden: landing.hidden } }, isSuccess: true },
    },
  };
  const landingSpotlight = {
    getCards: {
      useQuery: () => {
        landing.spotlightQueried = true;
        return { data: landing.cards };
      },
    },
  };
  const trpc = new Proxy(stubbed, {
    get: (target, key) =>
      key === 'image'
        ? image
        : key === 'user'
        ? user
        : key === 'landingSpotlight'
        ? landingSpotlight
        : Reflect.get(target, key),
  });
  return { ...actual, trpc };
});
// The feed itself is `ImagesInfinite`; this probe shows what the page asks it for.
vi.mock('~/components/Image/Infinite/ImagesInfinite', () => ({
  default: ({
    filters,
    filterType,
    listItem,
    songListName,
    emptyState,
  }: {
    filters: { types?: string[]; tags?: number[]; period?: string; baseModels?: string[] };
    filterType?: string;
    listItem?: unknown;
    songListName?: string;
    emptyState?: React.ReactNode;
  }) => (
    <div
      data-testid="feed"
      data-filter-type={filterType}
      data-period={filters.period}
      data-base-models={filters.baseModels?.join(',') ?? ''}
      data-types={filters.types?.join(',')}
      data-tags={filters.tags?.join(',') ?? ''}
      data-view={listItem ? 'list' : 'card'}
      data-list-name={songListName}
    >
      <div data-testid="feed-empty">{emptyState}</div>
    </div>
  ),
}));
// The landing sections' songs, read by id through the image feed.
vi.mock('~/components/Music/useSongList', () => ({
  useSongList: (filters: { ids?: number[]; tags?: number[] }) => {
    landing.imageReads.push(filters);
    if (landing.hydrationFails) return { songs: [], isLoading: false, isError: true };
    return {
      // The image feed answers by id, not in the order asked: sorted, as a real read can be.
      songs: [...(filters.ids ?? [])]
        .sort((a, b) => a - b)
        .map((id) => ({
          id,
          url: `song-${id}.mp3`,
          type: 'audio',
          metadata: { title: `Song ${id}`, duration: 120 },
          user: { id: 100 + id, username: `artist${id}` },
          stats: {},
        })),
      isLoading: false,
    };
  },
}));
vi.mock('~/components/Music/SongContextMenu', () => ({
  SongContextMenu: () => null,
}));
vi.mock('~/components/Image/Providers/ImagesProvider', () => ({
  ImagesProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useImagesContext: () => ({ getImages: () => undefined }),
}));
vi.mock('~/components/Filters/SortFilter', () => ({ SortFilter: () => null }));
vi.mock('~/components/Image/Filters/MediaFiltersDropdown', () => ({
  MediaFiltersDropdown: () => null,
}));
// A level no default produces, so a search input shows it came from the viewer's setting.
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/components/BrowsingLevel/BrowsingLevelProvider')>()),
  useBrowsingLevelDebounced: () => 3,
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => landing.user }));
vi.mock('~/components/Meta/Meta', () => ({ Meta: () => null }));
vi.mock('~/components/MasonryColumns/MasonryContainer', () => ({
  MasonryContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('~/components/Filters/useSortAvailability', () => ({
  useSortAvailability: () => ({ isModerator: false, canViewNsfw: false, showNsfw: false }),
}));

import { MusicFeedPage } from '~/components/Music/MusicFeedPage';
import { RecentlyPlayedTracking } from '~/components/Music/RecentlyPlayedTracking';
import { FiltersProvider, getInitialLocalStorageValues } from '~/providers/FiltersProvider';
import { useGenerationGraphStore } from '~/store/generation-graph.store';
import { useGenerationPanelStore } from '~/store/generation-panel.store';
import { useMusicPlayerStore } from '~/store/music-player.store';
import { Context, createContentSettingsStore } from '~/providers/BrowserSettingsProvider';
import { SEARCH_POLICY_MESSAGE } from '~/shared/constants/search-refusal.constants';

const render = () =>
  renderWithProviders(
    <FiltersProvider>
      <MusicFeedPage />
    </FiltersProvider>
  );
const chip = (name: string) => page.getByRole('button', { name, exact: true });
const pickView = (name: string) => page.getByRole('radio', { name }).click();
const lastReplace = () => vi.mocked(Router.replace).mock.calls.at(-1)?.[0] as { query: object };

beforeEach(() => {
  landing.rising = [];
  landing.imageReads = [];
  landing.searchInputs = [];
  landing.searchIds = [];
  landing.searchMore = false;
  landing.searchError = null;
  landing.hydrationFails = false;
  landing.user = null;
  landing.hidden = [];
  landing.settingsPending = false;
  landing.risingQueried = false;
  landing.spotlightQueried = false;
  landing.cards = [];
  useMusicPlayerStore.setState({ recentlyPlayed: [], recordsRecentlyPlayed: true });
  localStorage.clear();
  Router.query = {};
  Router.pathname = '/music';
  vi.mocked(Router.replace).mockClear();
});

afterEach(() => {
  Router.query = {};
  Router.pathname = '/';
});

describe('the /music page', () => {
  // /models width: the model card columns, with the song columns fitted into them.
  test('at desktop width, lays out as wide as /models, with Recently played on the song columns', async () => {
    await page.viewport(1440, 900);
    useMusicPlayerStore.setState({ recentlyPlayed: [4, 5] });
    await render();
    await expect.element(page.getByRole('heading', { name: 'Recently played' })).toBeVisible();
    const width = () =>
      page
        .getByText('Song 4')
        .element()
        .closest<HTMLElement>('[style*="width"]')
        ?.getBoundingClientRect().width;
    // Four 320px model columns and gaps (1328) hold six song columns of 208.
    await expect.poll(width).toBe(208);
  });

  // /music keeps its own saved filters ("music-filters"), apart from /images ("image-filters").
  test('reads its own saved filters, never those saved on /images', async () => {
    localStorage.setItem(
      'image-filters',
      JSON.stringify({ period: 'AllTime', baseModels: ['SDXL 1.0'] })
    );
    localStorage.setItem('music-filters', JSON.stringify({ period: 'Month' }));
    await render();

    const feed = page.getByTestId('feed');
    await expect.element(feed).toHaveAttribute('data-filter-type', 'music');
    await expect.element(feed).toHaveAttribute('data-period', 'Month');
    await expect.element(feed).toHaveAttribute('data-base-models', '');
    await expect.element(feed).toHaveAttribute('data-types', 'audio');
  });

  test('saves songs as its media type by default', () => {
    expect(getInitialLocalStorageValues({ isRed: false }).music.types).toEqual(['audio']);
  });

  test('names the page for screen readers only, then the genre chips and the audio feed named "All music"', async () => {
    await render();
    const heading = page.getByRole('heading', { name: 'Music', level: 1 });
    await expect.element(heading).toBeInTheDocument();
    // Named for screen readers, drawn as nothing.
    expect(heading.element().getBoundingClientRect().height).toBeLessThanOrEqual(1);
    await expect.element(chip('Pop')).toBeInTheDocument();
    await expect.element(page.getByRole('heading', { name: 'All music' })).toBeVisible();
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-types', 'audio');
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-list-name', 'All music');
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-tags', '');
  });
});

describe('the landing sections', () => {
  const headings = () =>
    page
      .getByRole('heading')
      .elements()
      .map((el) => el.textContent);

  test('come in order: title, Recently played, Rising this week, All music', async () => {
    useMusicPlayerStore.setState({ recentlyPlayed: [4] });
    landing.rising = [7];
    await render();
    await expect.element(page.getByRole('heading', { name: 'Rising this week' })).toBeVisible();
    expect(headings()).toEqual(['Music', 'Recently played', 'Rising this week', 'All music']);
    // The chips sit just above All music, the only list they filter.
    const chips = chip('Pop').element();
    const rising = page.getByRole('heading', { name: 'Rising this week' }).element();
    const allMusic = page.getByRole('heading', { name: 'All music' }).element();
    expect(rising.compareDocumentPosition(chips) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(chips.compareDocumentPosition(allMusic) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('a first-time visitor with no plays this week sees only the feed', async () => {
    await render();
    await expect.element(page.getByRole('heading', { name: 'All music' })).toBeVisible();
    expect(headings()).toEqual(['Music', 'All music']);
  });

  test('a picked genre filters All music only, not Rising', async () => {
    Router.query = { tags: '29' };
    landing.rising = [7];
    await render();
    await expect.element(page.getByRole('heading', { name: 'Rising this week' })).toBeVisible();
    expect(landing.imageReads.find((read) => read.ids?.includes(7))?.tags).toBeUndefined();
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-tags', '29');
  });
});

describe('the Featured hero', () => {
  const card: SpotlightCardItem = {
    id: 3,
    title: 'Music is live',
    color: 'indigo',
    hook: 'Make a song in the generator',
    href: '/music',
    buttons: [{ label: 'Make a song', href: '/generate' }],
    badges: [{ label: 'Beta', color: 'orange' }],
    songId: null,
    cover: {
      id: 9,
      url: 'cover',
      type: 'image',
      width: 512,
      height: 512,
      hash: null,
      metadata: null,
    },
  };

  // The card covers read the viewer's content settings, which the app provides above the page.
  const settings = createContentSettingsStore({ autoplayGifs: false } as Parameters<
    typeof createContentSettingsStore
  >[0]);
  const renderWithSettings = () =>
    renderWithProviders(
      <Context.Provider value={settings}>
        <FiltersProvider>
          <MusicFeedPage />
        </FiltersProvider>
      </Context.Provider>
    );

  test('with a live card, shows the card', async () => {
    landing.cards = [card];
    await renderWithSettings();
    await expect.element(page.getByRole('heading', { name: 'Music is live' })).toBeVisible();
    await expect.element(page.getByText('Beta')).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'Make a song' }))
      .toHaveAttribute('href', '/generate');
  });

  test('a card that names a song plays it from a button on its cover', async () => {
    landing.cards = [{ ...card, songId: 11 }];
    await renderWithSettings();
    await page.getByRole('button', { name: 'Play Music is live' }).click();
    // Which list it queues is not checked: this file stubs ImagesProvider, which the list reads.
    await expect.poll(() => useMusicPlayerStore.getState().current?.id).toBe(11);
  });

  test('a card with no song shows no play button', async () => {
    landing.cards = [card];
    await renderWithSettings();
    await expect.element(page.getByRole('heading', { name: 'Music is live' })).toBeVisible();
    expect(page.getByRole('button', { name: /^Play / }).elements()).toHaveLength(0);
  });

  test('a card whose song does not load shows no play button', async () => {
    landing.cards = [{ ...card, songId: 11 }];
    landing.hydrationFails = true;
    await renderWithSettings();
    await expect.element(page.getByRole('heading', { name: 'Music is live' })).toBeVisible();
    expect(page.getByRole('button', { name: 'Play Music is live' }).elements()).toHaveLength(0);
  });

  test('with no live card, shows no hero', async () => {
    await render();
    await expect.element(page.getByRole('heading', { name: 'All music' })).toBeVisible();
    expect(landing.spotlightQueried).toBe(true);
    expect(document.querySelector('[data-testid="spotlight-hero"]')).toBeNull();
  });
});

// The /music gear (docs/features/music.md, Customize this page).
describe('sections hidden from the gear', () => {
  const recentHeading = () => page.getByRole('heading', { name: 'Recently played' });
  const risingHeading = () => page.getByRole('heading', { name: 'Rising this week' });

  beforeEach(() => {
    landing.user = { id: 1, username: 'me' };
    useMusicPlayerStore.setState({ recentlyPlayed: [4] });
    landing.rising = [7];
  });

  test('a hidden section is neither shown nor fetched; the others are', async () => {
    landing.hidden = ['rising'];
    await render();
    await expect.element(recentHeading()).toBeVisible();
    expect(risingHeading().elements()).toHaveLength(0);
    expect(landing.risingQueried).toBe(false);
    expect(landing.spotlightQueried).toBe(true);
  });

  test('a hidden Recently played does not read its songs', async () => {
    landing.hidden = ['recent'];
    await render();
    await expect.element(risingHeading()).toBeVisible();
    expect(recentHeading().elements()).toHaveLength(0);
    expect(landing.imageReads.some((read) => read.ids?.includes(4))).toBe(false);
  });

  test('no section shows or is fetched before the settings arrive', async () => {
    landing.settingsPending = true;
    await render();
    await expect.element(page.getByTestId('feed')).toBeInTheDocument();
    expect(recentHeading().elements()).toHaveLength(0);
    expect(landing.risingQueried).toBe(false);
    expect(landing.spotlightQueried).toBe(false);
    expect(landing.imageReads).toEqual([]);
  });

  const track = {
    id: 5,
    url: 'song-5.mp3',
    title: 'Song 5',
    durationSec: 120,
    creator: { id: 105, username: 'artist5' },
  };

  test('a hidden Recently played stops recording plays', async () => {
    landing.hidden = ['recent'];
    useMusicPlayerStore.setState({ recentlyPlayed: [] });
    await renderWithProviders(<RecentlyPlayedTracking />);
    await expect.poll(() => useMusicPlayerStore.getState().recordsRecentlyPlayed).toBe(false);
    useMusicPlayerStore.getState().playTrack(track);
    expect(useMusicPlayerStore.getState().recentlyPlayed).toEqual([]);
  });

  test('a shown Recently played records plays', async () => {
    useMusicPlayerStore.setState({ recentlyPlayed: [], recordsRecentlyPlayed: false });
    await renderWithProviders(<RecentlyPlayedTracking />);
    await expect.poll(() => useMusicPlayerStore.getState().recordsRecentlyPlayed).toBe(true);
    useMusicPlayerStore.getState().playTrack(track);
    expect(useMusicPlayerStore.getState().recentlyPlayed).toEqual([5]);
  });
});

describe('the genre chips', () => {
  test('selecting a genre filters by its tag id, and All clears it', async () => {
    await render();
    await chip('Synthwave').click();
    expect(lastReplace().query).toEqual({ tags: [29] });

    await chip('All').click();
    expect(lastReplace().query).toEqual({});
  });

  test('a genre picked by link lights its chip and names the list after it', async () => {
    Router.query = { tags: '29' };
    await render();
    await expect.element(chip('Synthwave')).toHaveAttribute('data-active', 'true');
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-list-name', 'Synthwave');
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-tags', '29');
  });

  test('an empty genre asks for a song in it and opens the music generator', async () => {
    Router.query = { tags: '29' };
    await render();
    const empty = page.getByTestId('feed-empty');
    await expect
      .element(
        empty.getByText(
          'Be the first to make one. A song shows up here once its genre is Synthwave.'
        )
      )
      .toBeVisible();
    await expect.element(empty.getByText('No Synthwave songs in this period')).toBeVisible();
    await empty.getByRole('button', { name: 'Generate music' }).click();
    expect(useGenerationPanelStore.getState().opened).toBe(true);
    expect(useGenerationGraphStore.getState().data).toMatchObject({
      params: { workflow: 'txt2music' },
    });
  });

  test('over all time, an empty genre says it has no songs yet', async () => {
    Router.query = { tags: '29' };
    localStorage.setItem('music-filters', JSON.stringify({ period: 'AllTime' }));
    await render();
    await expect
      .element(page.getByTestId('feed-empty').getByText('No Synthwave songs yet'))
      .toBeVisible();
  });

  test("All music keeps the feed's own empty state", async () => {
    await render();
    await expect.element(page.getByTestId('feed-empty')).toBeEmptyDOMElement();
  });

  test('a ?tags= link that is not a genre lights no chip and can still be cleared', async () => {
    Router.query = { tags: '999' };
    await render();
    await expect.element(chip('All')).toBeInTheDocument();
    for (const name of ['All', 'Pop', 'Synthwave'])
      expect(chip(name).element().getAttribute('data-active')).toBeNull();
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-list-name', 'All music');

    await chip('All').click();
    expect(lastReplace().query).toEqual({});
  });
});

// `?query=` from the search bar (docs/features/music.md, Top search bar).
describe('the /music page searched', () => {
  test('shows the matches in rank order in place of the landing sections and the feed', async () => {
    landing.rising = [7];
    landing.searchIds = [3, 1, 2];
    Router.query = { query: ' night drive ' };
    await render();

    await expect.element(page.getByText('Results for “night drive”')).toBeVisible();
    await expect.element(page.getByText('Song 3')).toBeVisible();
    const titles = page
      .getByText(/^Song \d$/)
      .elements()
      .map((el) => el.textContent);
    expect(titles).toEqual(['Song 3', 'Song 1', 'Song 2']);
    expect(landing.searchInputs.at(-1)).toMatchObject({ query: 'night drive', sort: 'relevance' });
    expect(page.getByText('Rising this week').elements()).toHaveLength(0);
    expect(page.getByTestId('feed').elements()).toHaveLength(0);
  });

  test('the genre chips sit just above the results and filter them', async () => {
    landing.searchIds = [3];
    Router.query = { query: 'night drive', tags: '29' };
    await render();
    const results = page.getByRole('heading', { name: 'Results for “night drive”' });
    await expect.element(results).toBeVisible();
    const chips = chip('Synthwave').element();
    expect(
      chips.compareDocumentPosition(results.element()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(landing.searchInputs.at(-1)).toMatchObject({ tagIds: [29] });
  });

  test('without a query the landing sections and the feed show, and nothing is searched', async () => {
    landing.rising = [7];
    await render();
    await expect.element(page.getByText('Rising this week')).toBeVisible();
    await expect.element(page.getByTestId('feed')).toBeInTheDocument();
    expect(landing.searchInputs).toEqual([]);
  });

  // The image feed reads at most 200 ids at once (image.getInfinite).
  test('loads no more than 200 results, and offers no more past them', async () => {
    landing.searchIds = Array.from({ length: 250 }, (_, i) => i + 1);
    landing.searchMore = true;
    Router.query = { query: 'night drive' };
    await render();
    await expect.element(page.getByText('Song 1', { exact: true })).toBeVisible();
    expect(landing.imageReads.at(-1)?.ids).toHaveLength(200);
    expect(page.getByRole('button', { name: 'Load more' }).elements()).toHaveLength(0);
  });

  test('offers more results below the cap', async () => {
    landing.searchIds = [3, 1, 2];
    landing.searchMore = true;
    Router.query = { query: 'night drive' };
    await render();
    await expect.element(page.getByRole('button', { name: 'Load more' })).toBeVisible();
  });

  test('a failed read of the matches shows an error, not "no songs"', async () => {
    landing.searchIds = [3];
    landing.hydrationFails = true;
    Router.query = { query: 'night drive' };
    await render();
    await expect
      .element(page.getByText('Search is unavailable right now, try again.'))
      .toBeVisible();
    expect(page.getByText('No songs match your search').elements()).toHaveLength(0);
  });

  test('a query the server refuses shows the search policy message, not results', async () => {
    landing.searchIds = [3];
    landing.searchError = {
      message: 'search_refused',
      data: { code: 'UNPROCESSABLE_CONTENT' },
    };
    Router.query = { query: 'something refused' };
    await render();
    await expect.element(page.getByText(SEARCH_POLICY_MESSAGE.title)).toBeVisible();
    expect(page.getByText('Song 3').elements()).toHaveLength(0);
  });
});

describe('the /music page sorted by Most Played', () => {
  test('lists the songs index’s most played songs for the period and genre, in its order', async () => {
    localStorage.setItem('music-filters', JSON.stringify({ sort: 'Most Played', period: 'Month' }));
    landing.searchIds = [3, 1, 2];
    Router.query = { tags: '29' };
    await render();

    await expect.element(page.getByText('Song 3')).toBeVisible();
    const titles = page
      .getByText(/^Song \d$/)
      .elements()
      .map((el) => el.textContent);
    expect(titles).toEqual(['Song 3', 'Song 1', 'Song 2']);
    expect(landing.searchInputs.at(-1)).toMatchObject({
      sort: 'mostPlayed',
      period: 'Month',
      tagIds: [29],
      browsingLevel: 3,
    });
    expect(page.getByTestId('feed').elements()).toHaveLength(0);
    await expect.element(page.getByRole('heading', { name: 'Synthwave' })).toBeVisible();
  });

  test('says when a genre has no songs in the period', async () => {
    localStorage.setItem('music-filters', JSON.stringify({ sort: 'Most Played', period: 'Week' }));
    Router.query = { tags: '29' };
    await render();

    await expect.element(page.getByText('No Synthwave songs in this period')).toBeVisible();
  });

  test('says when there are no songs in the period', async () => {
    localStorage.setItem('music-filters', JSON.stringify({ sort: 'Most Played', period: 'Week' }));
    await render();

    await expect.element(page.getByText('No songs in this period')).toBeVisible();
  });

  test('any other sort stays on the image feed', async () => {
    localStorage.setItem('music-filters', JSON.stringify({ sort: 'Most Comments' }));
    await render();

    await expect.element(page.getByTestId('feed')).toBeInTheDocument();
    expect(landing.searchInputs).toHaveLength(0);
  });
});

describe('the card / list view toggle', () => {
  test('switches the feed between cards and rows and is remembered after a remount', async () => {
    const first = await render();
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-view', 'card');
    await pickView('List view');
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-view', 'list');

    first.unmount();
    await render();
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-view', 'list');

    await pickView('Card view');
    await expect.element(page.getByTestId('feed')).toHaveAttribute('data-view', 'card');
  });
});
