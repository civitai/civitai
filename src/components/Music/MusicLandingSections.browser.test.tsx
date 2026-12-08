import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import type * as RoutedDialogLinkModule from '~/components/Dialog/RoutedDialogLink';
import type * as HiddenPreferences from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type { SongSpotlightItem } from '~/server/schema/landing-spotlight.schema';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import type * as Trpc from '~/utils/trpc';

const server = vi.hoisted(() => ({
  music: true,
  rising: [] as number[],
  risingReads: [] as { enabled?: boolean }[],
  spotlight: [] as SongSpotlightItem[],
  spotlightReads: [] as { enabled?: boolean }[],
  // What the image feed serves: a song left out stands for one the viewer may not see.
  catalog: [] as unknown[],
  imageReads: [] as { filters: { ids?: number[]; tags?: number[] }; enabled?: boolean }[],
}));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ music: server.music }),
}));
vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof Trpc>();
  const { withSongCoversStub } = await import('../MusicPlayer/__tests__/song-covers-trpc-stub');
  const stubbed = withSongCoversStub(actual.trpc);
  const getRisingSongs = {
    useQuery: (_input: unknown, options?: { enabled?: boolean }) => {
      server.risingReads.push({ enabled: options?.enabled });
      return { data: options?.enabled === false ? undefined : server.rising };
    },
  };
  const getSpotlightSongs = {
    useQuery: (_input: unknown, options?: { enabled?: boolean }) => {
      server.spotlightReads.push({ enabled: options?.enabled });
      return { data: options?.enabled === false ? undefined : server.spotlight };
    },
  };
  // One answer per (catalog, filters), so a re-render gets the same page back as React Query would.
  const pages = new WeakMap<unknown[], Map<string, { items: unknown[] }>>();
  const getInfinite = {
    useQuery: (filters: { ids?: number[]; tags?: number[] }, options?: { enabled?: boolean }) => {
      server.imageReads.push({ filters, enabled: options?.enabled });
      if (options?.enabled === false) return { data: undefined, isLoading: false };
      const byFilters = pages.get(server.catalog) ?? new Map<string, { items: unknown[] }>();
      pages.set(server.catalog, byFilters);
      const key = JSON.stringify([filters.ids, filters.tags]);
      if (!byFilters.has(key))
        byFilters.set(key, {
          // In id order, as the database returns them, not in the order asked.
          items: (server.catalog as { id: number; tagIds: number[] }[])
            .filter((image) => filters.ids?.includes(image.id))
            .filter(
              (image) => !filters.tags?.length || filters.tags.some((t) => image.tagIds.includes(t))
            )
            .sort((a, b) => a.id - b.id),
        });
      return { data: byFilters.get(key), isLoading: false };
    },
  };
  const trpc = new Proxy(stubbed, {
    get: (target, key) =>
      key === 'image'
        ? { ...Reflect.get(target, key), getRisingSongs, getSpotlightSongs, getInfinite }
        : Reflect.get(target, key),
  });
  return { ...actual, trpc };
});
// The viewer's hidden preferences have their own tests; here nothing is hidden.
vi.mock('~/components/HiddenPreferences/useApplyHiddenPreferences', async (importOriginal) => ({
  ...(await importOriginal<typeof HiddenPreferences>()),
  useApplyHiddenPreferences: ({ data }: { data?: unknown[] }) => ({
    items: data ?? [],
    loadingPreferences: false,
    hiddenCount: 0,
  }),
}));
vi.mock('~/components/Image/Providers/ImagesProvider', async () => {
  const React = await import('react');
  const Context = React.createContext<{ getImages: () => unknown[] | undefined } | null>(null);
  return {
    ImagesProvider: ({ images, children }: { images: unknown[]; children: ReactNode }) => (
      <Context.Provider value={{ getImages: () => images }}>{children}</Context.Provider>
    ),
    useImagesContext: () => React.useContext(Context) ?? { getImages: () => undefined },
  };
});
vi.mock('~/components/Music/SongContextMenu', () => ({
  SongContextMenu: () => null,
}));
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<typeof RoutedDialogLinkModule>()),
  RoutedDialogLink: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { RecentlyPlayedSection, RisingSection } from '~/components/Music/MusicLandingSections';
import { MusicSpotlight } from '~/components/Music/MusicSpotlight';
import { songTrack } from '~/components/MusicPlayer/PostSong';
import type { MusicList } from '~/store/music-player.store';
import { useMusicPlayerStore } from '~/store/music-player.store';

const SYNTHWAVE = 29;
const song = (id: number, tagIds: number[] = []) =>
  ({
    id,
    url: `song-${id}.mp3`,
    type: 'audio',
    tagIds,
    metadata: { title: `Song ${id}`, duration: 185 },
    user: { id: 100 + id, username: `artist${id}` },
    stats: { likeCountAllTime: 0, commentCountAllTime: 0 },
  } as unknown as ImagesInfiniteModel);
const catalog = Array.from({ length: 40 }, (_, i) => song(i + 1, i % 2 ? [SYNTHWAVE] : []));
const byId = (id: number) => catalog[id - 1];

const renderSections = (ui: ReactNode) =>
  renderWithProviders(<SignedOutSessionProvider>{ui}</SignedOutSessionProvider>);

const playFromList = vi.fn<(list: MusicList) => void>();

const heading = (name: string) => page.getByRole('heading', { name, level: 2 });
// Hidden ones included: a phone lays out only the first four Rising tiles.
const titles = () =>
  page
    .getByRole('button', { name: /^Play Song /, includeHidden: true })
    .elements()
    .map((el) => el.getAttribute('aria-label')?.replace('Play ', ''));

beforeEach(() => {
  server.music = true;
  server.rising = [];
  server.risingReads = [];
  server.spotlight = [];
  server.spotlightReads = [];
  server.catalog = catalog;
  server.imageReads = [];
  useMusicPlayerStore.getState().close();
  useMusicPlayerStore.setState({ recentlyPlayed: [], playFromList });
  playFromList.mockReset();
});

describe('Rising this week', () => {
  test('shows the most played songs in rank order, without the ones the viewer cannot see', async () => {
    // Song 9 is not served: removed, blocked or hidden for this viewer.
    server.rising = [3, 9, 1, 2];
    server.catalog = catalog.filter((s) => s.id !== 9);
    await renderSections(<RisingSection />);

    await expect.element(heading('Rising this week')).toBeVisible();
    expect(titles()).toEqual(['Song 3', 'Song 1', 'Song 2']);
    expect(server.imageReads.at(-1)?.filters.ids).toEqual([3, 9, 1, 2]);
  });

  test('shows the top 7', async () => {
    server.rising = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
    await renderSections(<RisingSection />);

    await expect.element(heading('Rising this week')).toBeVisible();
    expect(titles()).toEqual([
      'Song 10',
      'Song 9',
      'Song 8',
      'Song 7',
      'Song 6',
      'Song 5',
      'Song 4',
    ]);
  });

  test('with a genre picked, lists that genre only', async () => {
    server.rising = [4, 1, 2, 3];
    await renderSections(<RisingSection tags={[SYNTHWAVE]} />);

    await expect.element(heading('Rising this week')).toBeVisible();
    expect(titles()).toEqual(['Song 4', 'Song 2']);
  });

  test('without a genre reads only the top 25 ids', async () => {
    server.rising = Array.from({ length: 40 }, (_, i) => 40 - i);
    await renderSections(<RisingSection />);
    await expect.element(heading('Rising this week')).toBeVisible();
    expect(server.imageReads.at(-1)?.filters.ids).toEqual(server.rising.slice(0, 25));
  });

  test('with a genre picked reads every id, since the genre filters after', async () => {
    server.rising = Array.from({ length: 40 }, (_, i) => 40 - i);
    await renderSections(<RisingSection tags={[SYNTHWAVE]} />);
    await expect.element(heading('Rising this week')).toBeVisible();
    expect(server.imageReads.at(-1)?.filters.ids).toEqual(server.rising);
    expect(titles()).toHaveLength(7);
  });

  test('is hidden when no song was played this week', async () => {
    await renderSections(<RisingSection />);
    expect(page.getByRole('heading').elements()).toHaveLength(0);
  });

  test('the 2nd song plays with the songs after it as Up next, "Rising this week"', async () => {
    server.rising = [3, 1, 2];
    await renderSections(<RisingSection />);
    await page.getByRole('button', { name: 'Play Song 1' }).click();

    expect(playFromList).toHaveBeenCalledTimes(1);
    expect(playFromList).toHaveBeenCalledWith({
      name: 'Rising this week',
      tracks: [3, 1, 2].map((id) => songTrack(byId(id))),
      index: 1,
    });
  });
});

describe('Recently played', () => {
  test("shows this browser's last songs, newest first", async () => {
    useMusicPlayerStore.setState({ recentlyPlayed: [5, 2, 7] });
    await renderSections(<RecentlyPlayedSection />);

    await expect.element(heading('Recently played')).toBeVisible();
    expect(titles()).toEqual(['Song 5', 'Song 2', 'Song 7']);
  });

  test('drops a song the image feed no longer serves (removed)', async () => {
    useMusicPlayerStore.setState({ recentlyPlayed: [5, 2, 7] });
    server.catalog = catalog.filter((s) => s.id !== 2);
    await renderSections(<RecentlyPlayedSection />);

    await expect.element(heading('Recently played')).toBeVisible();
    expect(titles()).toEqual(['Song 5', 'Song 7']);
  });

  test('is hidden when nothing was played', async () => {
    await renderSections(<RecentlyPlayedSection />);
    expect(page.getByRole('heading').elements()).toHaveLength(0);
  });

  test('the 2nd song plays with the songs after it as Up next, "Recently played"', async () => {
    useMusicPlayerStore.setState({ recentlyPlayed: [5, 2, 7] });
    await renderSections(<RecentlyPlayedSection />);
    await page.getByRole('button', { name: 'Play Song 2' }).click();

    expect(playFromList).toHaveBeenCalledTimes(1);
    expect(playFromList).toHaveBeenCalledWith({
      name: 'Recently played',
      tracks: [5, 2, 7].map((id) => songTrack(byId(id))),
      index: 1,
    });
  });

  test('keeps its order on screen when a card is played (the played song moves up next visit)', async () => {
    useMusicPlayerStore.setState({ recentlyPlayed: [5, 2, 7] });
    // As the player does: the started song moves to the front of recently played.
    playFromList.mockImplementation(({ tracks, index }) => {
      const id = tracks[index].id;
      useMusicPlayerStore.setState((s) => ({
        recentlyPlayed: [id, ...s.recentlyPlayed.filter((other) => other !== id)],
      }));
    });
    await renderSections(<RecentlyPlayedSection />);
    await page.getByRole('button', { name: 'Play Song 2' }).click();

    expect(useMusicPlayerStore.getState().recentlyPlayed).toEqual([2, 5, 7]);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(titles()).toEqual(['Song 5', 'Song 2', 'Song 7']);
  });
});

describe('with the music flag off', () => {
  test('neither section reads anything', async () => {
    server.music = false;
    server.rising = [1];
    useMusicPlayerStore.setState({ recentlyPlayed: [1] });
    await renderSections(
      <>
        <RecentlyPlayedSection />
        <RisingSection />
      </>
    );

    expect(page.getByRole('heading').elements()).toHaveLength(0);
    // Both sections asked, so the checks below cannot pass on no reads at all.
    expect(server.risingReads.length).toBeGreaterThan(0);
    expect(server.imageReads.length).toBeGreaterThan(0);
    expect(server.risingReads.every((read) => read.enabled === false)).toBe(true);
    expect(server.imageReads.every((read) => read.enabled === false)).toBe(true);
  });
});

describe('Featured (MusicSpotlight)', () => {
  const row = (id: number, songId: number): SongSpotlightItem => ({
    id,
    title: `Pick ${id}`,
    hook: `Hook ${id}`,
    songId,
  });
  const renderHero = () => renderSections(<MusicSpotlight />);
  // The strip's thumbnails, in order: on /music they show at every width.
  const thumbLabels = () =>
    page
      .getByRole('button', { name: /^Show Pick / })
      .elements()
      .map((el) => el.getAttribute('aria-label'));

  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  test('shows the rows in order with their own titles, without a song the viewer cannot see', async () => {
    // Song 9 is not served: removed, blocked or hidden for this viewer.
    server.spotlight = [row(1, 3), row(2, 9), row(3, 1), row(4, 2)];
    server.catalog = catalog.filter((s) => s.id !== 9);
    await renderHero();

    await expect.element(page.getByRole('region', { name: 'Featured' })).toBeInTheDocument();
    await expect.element(page.getByRole('heading', { name: 'Pick 1' })).toBeVisible();
    await expect.element(page.getByText('Hook 1')).toBeVisible();
    expect(thumbLabels()).toEqual(['Show Pick 1', 'Show Pick 3', 'Show Pick 4']);
    // One hero at a time on desktop too, not a grid of tiles.
    expect(page.getByRole('heading', { name: /^Pick / }).elements()).toHaveLength(1);
  });

  test("the picked song plays from the hero's songs, in the hero's order", async () => {
    server.spotlight = [row(1, 3), row(2, 1), row(3, 2)];
    await renderHero();
    await page.getByRole('button', { name: 'Show Pick 2' }).click();
    await page.getByRole('button', { name: 'Play Pick 2' }).click();

    expect(playFromList).toHaveBeenCalledWith({
      name: 'Featured',
      tracks: [3, 1, 2].map((id) => songTrack(byId(id))),
      index: 1,
    });
  });

  test('is hidden when nothing is featured, and reads nothing with music off', async () => {
    await renderHero();
    expect(page.getByRole('region', { name: 'Featured' }).elements()).toHaveLength(0);

    server.music = false;
    server.spotlight = [row(1, 3)];
    await renderHero();
    expect(server.spotlightReads.at(-1)?.enabled).toBe(false);
    expect(page.getByRole('region', { name: 'Featured' }).elements()).toHaveLength(0);
  });
});
