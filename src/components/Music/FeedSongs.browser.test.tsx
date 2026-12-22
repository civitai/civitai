import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import type * as BrowsingLevelProvider from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as RoutedDialogLinkModule from '~/components/Dialog/RoutedDialogLink';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import type * as Trpc from '~/utils/trpc';

const feed = vi.hoisted(() => ({
  images: [] as unknown[],
  music: true,
  /** The `enabled` of each `image.getSongGenreTags` read. */
  genreReads: [] as (boolean | undefined)[],
}));
/** Each genre's mirror tag id, as `image.getSongGenreTags` serves it. */
const genreTags = vi.hoisted(() => ({ Pop: 11, Synthwave: 29 }));

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ music: feed.music }),
}));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof Trpc>();
  const { withSongCoversStub } = await import('../MusicPlayer/__tests__/song-covers-trpc-stub');
  const stubbed = withSongCoversStub(actual.trpc);
  const image = {
    ...stubbed.image,
    getSongGenreTags: {
      useQuery: (_input: unknown, options?: { enabled?: boolean }) => {
        feed.genreReads.push(options?.enabled);
        return { data: options?.enabled === false ? undefined : genreTags };
      },
    },
  };
  const trpc = new Proxy(stubbed, {
    get: (target, key) => (key === 'image' ? image : Reflect.get(target, key)),
  });
  return { ...actual, trpc };
});
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelProvider>()),
  useBrowsingLevelDebounced: () => 1,
}));
// The feed's loaded items, as `ImagesInfinite` hands them to its cards.
vi.mock('~/components/Image/Providers/ImagesProvider', () => ({
  ImagesProvider: ({ children }: { children: ReactNode }) => children,
  useImagesContext: () => ({ getImages: () => feed.images }),
}));
vi.mock('~/components/Music/SongContextMenu', () => ({
  SongContextMenu: () => null,
}));
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<typeof RoutedDialogLinkModule>()),
  RoutedDialogLink: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

import { FeedSongsProvider, SongListNameProvider } from '~/components/Music/FeedSongList';
import { songCovers, songPlays } from '~/components/MusicPlayer/__tests__/song-covers-trpc-stub';
import { SongCard } from '~/components/Music/SongCard';
import { SONG_ROW_HEIGHT, SongRow } from '~/components/Music/SongRow';
import { songTrack } from '~/components/MusicPlayer/PostSong';
import { MUSIC_PLAYER_RESUME_KEY, resumeMusicPlayer } from '~/store/music-player-resume';
import type { MusicList } from '~/store/music-player.store';
import { useMusicPlayerStore, useMusicPlayheadStore } from '~/store/music-player.store';

/** A feed song whose genre is Synthwave: the feed item carries that genre's tag id. */
const song = (id: number, title: string, tagIds = [genreTags.Synthwave]) =>
  ({
    id,
    url: `song-${id}.mp3`,
    type: 'audio',
    metadata: { title, duration: 185 },
    tagIds,
    user: { id: 100 + id, username: `artist${id}` },
    stats: { likeCountAllTime: 3, commentCountAllTime: 1 },
  } as unknown as ImagesInfiniteModel);
const image = { id: 50, url: 'pic.png', type: 'image', user: { id: 9 } } as ImagesInfiniteModel;
const songs = [song(1, 'Midnight Arcade'), song(2, 'Palm Static'), song(3, 'Chrome Heart')];

const playFromList = vi.fn<(list: MusicList) => void>();
const realPlayFromList = useMusicPlayerStore.getState().playFromList;

beforeEach(() => {
  useMusicPlayerStore.getState().close();
  feed.music = true;
  songCovers.reset();
  songPlays.reset();
  useMusicPlayheadStore.setState({ currentTime: 0, duration: 0 });
  playFromList.mockReset();
  playFromList.mockImplementation((list) => realPlayFromList(list));
  useMusicPlayerStore.setState({ playFromList });
  // A mixed feed: the image between the songs is not part of the list.
  feed.images = [songs[0], image, songs[1], songs[2]];
});

async function playSecondSong() {
  await page.getByRole('button', { name: 'Play Palm Static' }).click();
  // The next page arrives after the click.
  feed.images = [...feed.images, song(4, 'Rain on Shibuya')];
}

function expectPlayedFrom(name: string) {
  expect(playFromList).toHaveBeenCalledTimes(1);
  expect(playFromList).toHaveBeenCalledWith({ name, tracks: songs.map(songTrack), index: 1 });
  expect(useMusicPlayerStore.getState().list.map((t) => t.title)).toEqual(['Chrome Heart']);
}

/** A song whose creator wears a badge and an avatar decoration. */
const dressedSong = () =>
  ({
    ...song(5, 'Dressed Up'),
    user: {
      id: 105,
      username: 'dressed',
      cosmetics: [
        { cosmetic: { id: 5, type: 'Badge', name: 'Gold badge', data: { url: 'badge.png' } } },
        { cosmetic: { id: 6, type: 'ProfileDecoration', name: 'Halo', data: { url: 'halo.png' } } },
      ],
    },
  } as unknown as ImagesInfiniteModel);
async function expectDressedByline() {
  await expect.element(page.getByRole('img', { name: 'Gold badge' })).toBeInTheDocument();
  expect(document.querySelector('img[src*="halo.png"]')).not.toBeNull();
  expect(
    page
      .getByRole('link', { name: /dressed/ })
      .element()
      .getAttribute('href')
  ).toBe('/user/dressed/music');
}
const GLOW_FRAME = {
  data: { cssFrame: 'linear-gradient(135deg, #f5d36b, #b8860b)', glow: true },
};
/** The element on top at the centre of `el`. */
const topAt = (el: Element) => {
  const box = el.getBoundingClientRect();
  return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
};

describe('songs in a feed fill Up next from the feed', () => {
  test('card view: the 2nd song plays with the loaded songs after it', async () => {
    await renderWithProviders(
      <SongListNameProvider name="All music">
        {songs.map((s) => (
          <SongCard key={s.id} data={s} height={360} />
        ))}
      </SongListNameProvider>
    );
    await playSecondSong();
    expectPlayedFrom('All music');
  });

  test('list view: the 2nd row plays with the loaded songs after it', async () => {
    await renderWithProviders(
      <SongListNameProvider name="Synthwave">
        {songs.map((s, i) => (
          <SongRow key={s.id} data={s} index={i} />
        ))}
      </SongListNameProvider>
    );
    await playSecondSong();
    expectPlayedFrom('Synthwave');
  });

  test('a song in a feed with no list name plays from "Images"', async () => {
    await renderWithProviders(<SongCard data={songs[1]} height={360} />);
    await playSecondSong();
    expectPlayedFrom('Images');
  });
});

describe('a song the player already has', () => {
  // What a reload leaves: the last song loaded paused at its saved spot, with no list.
  async function reloadWithSavedSong(saved: ImagesInfiniteModel, positionSec: number) {
    const storage = new Map([
      [MUSIC_PLAYER_RESUME_KEY, JSON.stringify({ track: songTrack(saved), positionSec })],
    ]);
    await resumeMusicPlayer({
      store: useMusicPlayerStore,
      fetchSong: async () => saved as never,
      storage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => void storage.set(key, value),
        removeItem: (key) => void storage.delete(key),
      },
    });
    // The audio element reports the restored spot once it loads.
    useMusicPlayheadStore.setState({ currentTime: positionSec });
  }

  const renderCollection = () =>
    renderWithProviders(
      <SongListNameProvider name="T8a e2e mix">
        {songs.map((s) => (
          <SongCard key={s.id} data={s} height={360} />
        ))}
      </SongListNameProvider>
    );

  test('restored after a reload, it plays from the list it is pressed in, where it was', async () => {
    feed.images = songs;
    await reloadWithSavedSong(songs[1], 42);
    expect(useMusicPlayerStore.getState().current?.id).toBe(2);
    await renderCollection();
    await page.getByRole('button', { name: 'Play Palm Static' }).click();
    const player = useMusicPlayerStore.getState();
    expect(player.playing).toBe(true);
    expect(player.listName).toBe('T8a e2e mix');
    expect(player.list.map((t) => t.title)).toEqual(['Chrome Heart']);
    expect(player.playback?.startAtSec).toBe(42);
  });

  test('left paused by a different list, it plays from this list, where it was', async () => {
    feed.images = songs;
    realPlayFromList({
      name: 'Rising this week',
      tracks: [songs[1], song(9, 'Elsewhere')].map(songTrack),
      index: 0,
    });
    useMusicPlayerStore.getState().pause();
    useMusicPlayheadStore.setState({ currentTime: 17 });
    await renderCollection();
    await page.getByRole('button', { name: 'Play Palm Static' }).click();
    const player = useMusicPlayerStore.getState();
    expect(player.playing).toBe(true);
    expect(player.listName).toBe('T8a e2e mix');
    expect(player.list.map((t) => t.title)).toEqual(['Chrome Heart']);
    expect(player.playback?.startAtSec).toBe(17);
  });

  test('pressed again in the same list, it pauses and resumes without restarting the list', async () => {
    feed.images = songs;
    await renderCollection();
    await page.getByRole('button', { name: 'Play Palm Static' }).click();
    await page.getByRole('button', { name: 'Pause Palm Static' }).click();
    expect(useMusicPlayerStore.getState().playing).toBe(false);
    await page.getByRole('button', { name: 'Play Palm Static' }).click();
    expect(useMusicPlayerStore.getState().playing).toBe(true);
    expect(playFromList).toHaveBeenCalledTimes(1);
  });
});

describe('the Song Card', () => {
  test('shows the title, creator, genre and length', async () => {
    await renderWithProviders(
      <FeedSongsProvider images={songs}>
        <SongCard data={songs[0]} height={360} />
      </FeedSongsProvider>
    );
    await expect.element(page.getByText('Midnight Arcade')).toBeInTheDocument();
    await expect.element(page.getByRole('link', { name: 'artist1' })).toBeInTheDocument();
    await expect.element(page.getByText('Synthwave')).toBeInTheDocument();
    await expect.element(page.getByText('3:05')).toBeInTheDocument();
  });

  test("shows the creator's avatar decoration and badge, linked to their music", async () => {
    await renderWithProviders(<SongCard data={dressedSong()} height={360} />);
    await expectDressedByline();
  });

  test('a content frame wraps the card at its height, every row still inside it', async () => {
    const framed = {
      ...song(6, 'Framed'),
      cosmetic: { data: { cssFrame: 'linear-gradient(135deg, #f5d36b, #b8860b)' } },
    } as unknown as ImagesInfiniteModel;
    await renderWithProviders(<SongCard data={framed} height={360} />);
    await expect.element(page.getByText('Framed')).toBeInTheDocument();

    const frame = document.querySelector<HTMLElement>('[data-padded-frame]');
    expect(frame?.getBoundingClientRect().height).toBe(360);
    const card = frame!.lastElementChild!.getBoundingClientRect();
    expect(card.height).toBeLessThan(360);
    // Its corners follow the frame's 6px inner edge, leaving no gap of frame at them.
    expect(getComputedStyle(frame!.lastElementChild!).borderTopLeftRadius).toBe('6px');
    const comments = page.getByLabelText('1 comments').element().getBoundingClientRect();
    expect(comments.bottom).toBeLessThanOrEqual(card.bottom);
  });

  test('a glowing frame stays behind the card: its title shows and takes the click', async () => {
    const glowing = {
      ...song(7, 'Glowing'),
      cosmetic: GLOW_FRAME,
    } as unknown as ImagesInfiniteModel;
    await renderWithProviders(<SongCard data={glowing} height={360} />);
    const title = page.getByText('Glowing');
    await expect.element(title).toBeInTheDocument();

    expect(title.element().contains(topAt(title.element()))).toBe(true);
  });

  // A moderator's or a scanner's row can give a song a second genre tag.
  test('with two genre tags, shows the genre that comes first in the list', async () => {
    const twoGenres = song(4, 'Two Genres', [genreTags.Synthwave, 7, genreTags.Pop]);
    await renderWithProviders(
      <FeedSongsProvider images={[twoGenres]}>
        <SongCard data={twoGenres} height={360} />
      </FeedSongsProvider>
    );
    await expect.element(page.getByText('Pop')).toBeInTheDocument();
    expect(page.getByText('Synthwave').elements()).toHaveLength(0);
  });

  test('shows the play count, read once for the whole feed', async () => {
    songPlays.served = { 1: 9700, 2: 4 };
    await renderWithProviders(
      <FeedSongsProvider images={songs}>
        {songs.map((s) => (
          <SongCard key={s.id} data={s} height={360} />
        ))}
      </FeedSongsProvider>
    );
    await expect.element(page.getByLabelText('9700 plays')).toHaveTextContent('9.7k');
    await expect.element(page.getByLabelText('4 plays')).toBeInTheDocument();
    // Song 3 has no answer: no count rather than a made-up 0.
    expect(page.getByLabelText(/plays$/).elements()).toHaveLength(2);
    expect(songPlays.requests).toEqual([[1, 2, 3]]);
  });

  test('counts every reaction, as post cards do', async () => {
    const reacted = {
      ...songs[0],
      stats: {
        likeCountAllTime: 3,
        heartCountAllTime: 2,
        laughCountAllTime: 1,
        cryCountAllTime: 4,
        commentCountAllTime: 1,
      },
    } as ImagesInfiniteModel;
    await renderWithProviders(<SongCard data={reacted} height={360} />);
    await expect.element(page.getByLabelText('10 reactions')).toHaveTextContent('10');
  });
});

describe('the Song Card play button', () => {
  const opacity = (name: string) =>
    getComputedStyle(page.getByRole('button', { name }).element()).opacity;

  test('on a pointer that hovers, shows only while the card is hovered', async () => {
    await renderWithProviders(<SongCard data={songs[0]} height={360} />);
    await expect.poll(() => opacity('Play Midnight Arcade')).toBe('0');
    // The badge's overlay takes no pointer events; the hover lands on the cover under it.
    await page.getByText('3:05').hover({ force: true });
    await expect.poll(() => opacity('Play Midnight Arcade')).toBe('1');
  });

  test('stays shown while its song plays, and hides again once it is paused', async () => {
    useMusicPlayerStore.setState({ current: songTrack(songs[0]), playing: true });
    await renderWithProviders(
      <>
        <button type="button">elsewhere</button>
        <SongCard data={songs[0]} height={360} />
      </>
    );
    // An earlier test can leave the pointer where this card renders.
    await page.getByRole('button', { name: 'elsewhere' }).hover();
    await expect.poll(() => opacity('Pause Midnight Arcade')).toBe('1');
    useMusicPlayerStore.setState({ playing: false });
    await expect.poll(() => opacity('Play Midnight Arcade')).toBe('0');
  });
});

describe('the Song Row', () => {
  test('shows the reaction and comment counts', async () => {
    await renderWithProviders(<SongRow data={songs[0]} index={0} />);
    await expect.element(page.getByLabelText('3 reactions')).toHaveTextContent('3');
    await expect.element(page.getByLabelText('1 comments')).toHaveTextContent('1');
  });

  test('shows the play count', async () => {
    songPlays.served = { 1: 12400 };
    await renderWithProviders(<SongRow data={songs[0]} index={0} />);
    await expect.element(page.getByLabelText('12400 plays')).toHaveTextContent('12.4k');
  });

  test('shows the genre its tag ids name', async () => {
    await renderWithProviders(
      <FeedSongsProvider images={songs}>
        <SongRow data={songs[0]} index={0} />
      </FeedSongsProvider>
    );
    await expect.element(page.getByText('Synthwave')).toBeInTheDocument();
  });

  test('with the music flag off, reads no genre map and shows no genre', async () => {
    feed.music = false;
    feed.genreReads = [];
    await renderWithProviders(
      <FeedSongsProvider images={songs}>
        <SongRow data={songs[0]} index={0} />
      </FeedSongsProvider>
    );
    await expect.element(page.getByText('Midnight Arcade')).toBeInTheDocument();
    expect(feed.genreReads.length).toBeGreaterThan(0);
    expect(feed.genreReads.every((enabled) => enabled === false)).toBe(true);
    expect(page.getByText('Synthwave').elements()).toHaveLength(0);
  });

  test('with the music flag off, reads no play count', async () => {
    feed.music = false;
    songPlays.served = { 1: 12400 };
    await renderWithProviders(<SongRow data={songs[0]} index={0} />);
    await expect.element(page.getByText('Midnight Arcade')).toBeInTheDocument();
    // The server refuses both reads without the flag, so neither is sent. A row outside a feed reads
    // its cover in a batch that leaves 80ms after it mounts; wait well past that before looking.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(songCovers.requests.flat()).toEqual([]);
    expect(songPlays.requests).toEqual([]);
    expect(page.getByLabelText(/plays$/).elements()).toHaveLength(0);
  });

  test("shows the creator's avatar decoration and badge, linked to their music", async () => {
    await renderWithProviders(<SongRow data={dressedSong()} index={0} />);
    await expectDressedByline();
  });

  test('a content frame wraps the row inside its slot, the title still on top', async () => {
    const framed = {
      ...song(8, 'Framed Row'),
      cosmetic: GLOW_FRAME,
    } as unknown as ImagesInfiniteModel;
    await renderWithProviders(<SongRow data={framed} index={0} />);
    const title = page.getByText('Framed Row');
    await expect.element(title).toBeInTheDocument();

    const frame = document.querySelector<HTMLElement>('[data-padded-frame]')!;
    const slot = frame.parentElement!.getBoundingClientRect();
    expect(slot.height).toBe(SONG_ROW_HEIGHT);
    // Clear of the rows above and below.
    expect(frame.getBoundingClientRect().top).toBeGreaterThan(slot.top);
    expect(frame.getBoundingClientRect().bottom).toBeLessThan(slot.bottom);
    expect(title.element().contains(topAt(title.element()))).toBe(true);
  });

  test('a framed row lines its title up with an unframed row above it', async () => {
    const framed = {
      ...song(8, 'Framed Row'),
      cosmetic: GLOW_FRAME,
    } as unknown as ImagesInfiniteModel;
    await renderWithProviders(
      <div style={{ width: 600 }}>
        <SongRow data={song(9, 'Plain Row')} index={0} />
        <SongRow data={framed} index={1} />
      </div>
    );
    await expect.element(page.getByText('Framed Row')).toBeInTheDocument();
    const left = (text: string) => page.getByText(text).element().getBoundingClientRect().left;
    expect(left('Framed Row')).toBe(left('Plain Row'));
  });
});
